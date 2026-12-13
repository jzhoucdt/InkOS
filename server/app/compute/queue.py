"""Local-first routing and process-local compute job lifecycle."""

import asyncio
from collections import deque
from collections.abc import Awaitable, Callable
import os
import time
from uuid import uuid4

from .base import (
    ASRRequest, ComputeJob, ComputeJobStatus, ComputeProvider, ComputeResult, OCRRequest,
    ProviderBusyError, ProviderMode, ProviderUnavailableError,
)
from .providers.cloud_api import CloudAPIProvider
from .providers.local_gpu import LocalGPUProvider

WriteBack = Callable[[ComputeJob], Awaitable[None]]


def _millis() -> int:
    return time.time_ns() // 1_000_000


class ComputeRouter:
    def __init__(
        self, local: ComputeProvider, cloud: ComputeProvider, *,
        mode: ProviderMode = "auto", overflow_to_cloud: bool = True,
    ):
        if mode not in {"auto", "local-gpu", "cloud-api"}:
            raise ValueError("INKOS_COMPUTE_PROVIDER must be auto, local-gpu or cloud-api")
        self.local = local
        self.cloud = cloud
        self.mode = mode
        self.overflow_to_cloud = overflow_to_cloud

    async def run(self, job: ComputeJob, request: OCRRequest | ASRRequest) -> ComputeResult:
        async def invoke(provider: ComputeProvider) -> ComputeResult:
            job.provider_used = provider.name
            if not provider.supports(request.task_type) or not provider.is_available():
                raise ProviderUnavailableError(f"{provider.name} is unavailable")
            if isinstance(request, OCRRequest):
                return await provider.run_ocr(request)
            return await provider.run_asr(request)

        if self.mode != "cloud-api":
            try:
                return await invoke(self.local)
            except (ProviderBusyError, ProviderUnavailableError) as exc:
                if not self.overflow_to_cloud:
                    raise
                job.fallback_from = self.local.name
                job.fallback_reason = "busy" if isinstance(exc, ProviderBusyError) else "unavailable"
        return await invoke(self.cloud)


class ComputeJobQueue:
    """Keep active tasks and the most recent completed jobs on one event loop."""

    def __init__(self, router: ComputeRouter, *, write_back: WriteBack | None = None):
        self.router = router
        self._write_back = write_back
        self._jobs: dict[str, ComputeJob] = {}
        self._tasks: dict[str, asyncio.Task] = {}
        self._completed: deque[str] = deque()
        self._closed = False

    def enqueue(self, request: OCRRequest | ASRRequest, *, owner: str) -> ComputeJob:
        if self._closed:
            raise RuntimeError("Compute queue is closed")
        job = ComputeJob(
            job_id=uuid4().hex, owner=owner, task_type=request.task_type,
            requested_provider=self.router.mode, created_at=_millis(),
        )
        self._jobs[job.job_id] = job
        task = asyncio.create_task(self._execute(job, request))
        self._tasks[job.job_id] = task
        task.add_done_callback(lambda _: self._finish(job))
        return job

    def get_job(self, job_id: str, *, owner: str) -> ComputeJob | None:
        job = self._jobs.get(job_id)
        return job if job and job.owner == owner else None

    async def _execute(self, job: ComputeJob, request: OCRRequest | ASRRequest) -> None:
        job.status = ComputeJobStatus.RUNNING
        job.started_at = _millis()
        try:
            result = await self.router.run(job, request)
            if self._write_back:
                # Publish success only after the result store accepts the job.
                await self._write_back(job.model_copy(update={
                    "result": result, "status": ComputeJobStatus.SUCCEEDED, "finished_at": _millis(),
                }))
            job.result = result
            job.status = ComputeJobStatus.SUCCEEDED
        except (ProviderUnavailableError, ProviderBusyError) as exc:
            job.error = str(exc)
            job.status = ComputeJobStatus.FAILED
        except Exception:
            # An arbitrary exception can contain signed media URLs or credentials.
            job.error = "Compute job failed"
            job.status = ComputeJobStatus.FAILED
        finally:
            job.finished_at = _millis()

    def _finish(self, job: ComputeJob) -> None:
        # A task cancelled before its first instruction never enters _execute.
        task = self._tasks.pop(job.job_id)
        if task.cancelled():
            job.status = ComputeJobStatus.FAILED
            job.error = "Compute queue closed"
            job.finished_at = _millis()
        self._completed.append(job.job_id)
        if len(self._completed) > 1024:
            del self._jobs[self._completed.popleft()]

    async def close(self) -> None:
        self._closed = True
        tasks = list(self._tasks.values())
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


def build_compute_queue_from_env(
    *, local: ComputeProvider | None = None, cloud: ComputeProvider | None = None,
    write_back: WriteBack | None = None,
) -> ComputeJobQueue:
    mode = os.getenv("INKOS_COMPUTE_PROVIDER", "auto").strip().lower()
    overflow = os.getenv("INKOS_COMPUTE_OVERFLOW_TO_CLOUD", "true").strip().lower()
    router = ComputeRouter(
        local or LocalGPUProvider(), cloud or CloudAPIProvider(),
        mode=mode, overflow_to_cloud=overflow in {"1", "true", "yes", "on"},
    )
    return ComputeJobQueue(router, write_back=write_back)
