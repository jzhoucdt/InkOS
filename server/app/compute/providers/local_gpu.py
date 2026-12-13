"""HTTP adapter for an InkOS GPU worker serving POST /ocr and /asr."""

import asyncio
import math
import os

import httpx

from ...config import positive_int_env
from ..base import (
    ASRRequest, ComputeResult, ComputeTaskType, OCRRequest, ProviderBusyError, ProviderUnavailableError,
)


class LocalGPUProvider:
    name = "local-gpu"

    def __init__(self, *, transport: httpx.AsyncBaseTransport | None = None):
        self._url = os.getenv("INKOS_LOCAL_GPU_URL", "").strip().rstrip("/")
        self._key = os.getenv("INKOS_LOCAL_GPU_API_KEY", "").strip()
        self._enabled = os.getenv("INKOS_LOCAL_GPU_ENABLED", "true").strip().lower() in {"1", "true", "yes", "on"}
        self._timeout = float(os.getenv("INKOS_LOCAL_GPU_TIMEOUT_S", "60"))
        if not math.isfinite(self._timeout) or self._timeout <= 0:
            raise ValueError("INKOS_LOCAL_GPU_TIMEOUT_S must be a positive number")
        self._slots = asyncio.Semaphore(positive_int_env("INKOS_LOCAL_GPU_MAX_CONCURRENCY", 1))
        self._transport = transport

    def supports(self, task_type: ComputeTaskType) -> bool:
        return task_type in (ComputeTaskType.OCR, ComputeTaskType.ASR)

    def is_available(self) -> bool:
        return self._enabled and bool(self._url)

    async def run_ocr(self, request: OCRRequest) -> ComputeResult:
        return await self._run("ocr", request)

    async def run_asr(self, request: ASRRequest) -> ComputeResult:
        return await self._run("asr", request)

    async def _run(self, endpoint: str, request: OCRRequest | ASRRequest) -> ComputeResult:
        if not self.is_available():
            raise ProviderUnavailableError("Local GPU is disabled or has no worker URL")
        # An uncontended asyncio semaphore acquires without yielding. Overflow
        # immediately instead of waiting behind another GPU request.
        if self._slots.locked():
            raise ProviderBusyError("Local GPU is at capacity")
        async with self._slots:
            headers = {"Authorization": f"Bearer {self._key}"} if self._key else {}
            payload = request.model_dump(mode="json", by_alias=True, exclude_none=True, exclude={"task_type"})
            try:
                async with httpx.AsyncClient(
                    transport=self._transport, timeout=self._timeout, trust_env=False,
                ) as client:
                    response = await asyncio.wait_for(
                        client.post(f"{self._url}/{endpoint}", headers=headers, json=payload),
                        timeout=self._timeout,
                    )
            except (asyncio.TimeoutError, httpx.TimeoutException) as exc:
                raise ProviderUnavailableError("Local GPU timed out") from exc
            except (httpx.HTTPError, httpx.InvalidURL) as exc:
                raise ProviderUnavailableError("Local GPU is unreachable") from exc

        if response.status_code == 429:
            raise ProviderBusyError("Local GPU worker is busy")
        if response.is_server_error or response.status_code == 408:
            raise ProviderUnavailableError(f"Local GPU returned HTTP {response.status_code}")
        if not response.is_success:
            raise ValueError(f"Local GPU rejected the request (HTTP {response.status_code})")
        try:
            body = response.json()
            if not isinstance(body, dict):
                raise ValueError("Expected an object")
            if body.get("available") is False:
                raise ProviderUnavailableError("Local GPU worker is offline")
            return ComputeResult(text=body.get("text"), metadata=body.get("metadata", {}))
        except ValueError as exc:
            raise ProviderUnavailableError("Local GPU returned an invalid response") from exc
