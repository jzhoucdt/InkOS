"""FastAPI endpoints for owner- and share-scoped compute jobs."""

from collections.abc import Callable
from hashlib import sha256
from typing import Annotated

from fastapi import Depends, FastAPI, HTTPException, Request

from ..share_rooms import SHARE_TOKEN_HEADER
from .base import ASRRequest, ComputeJob, JobReceipt, OCRRequest
from .queue import ComputeJobQueue


def register_compute_routes(
    app: FastAPI, queue: ComputeJobQueue, resolve_ocr_owner: Callable,
    owner: Callable, require_ocr_secret: Callable, *, authorize_ocr_submission: Callable,
) -> None:
    def principal(request: Request, account: str) -> str:
        if getattr(request.state, "share_authenticated", False):
            token = request.headers[SHARE_TOKEN_HEADER]
            return "share:" + sha256(token.encode()).hexdigest()
        return "owner:" + account

    @app.post("/api/compute/ocr", status_code=202, response_model=JobReceipt)
    async def ocr(body: OCRRequest, request: Request, account: Annotated[str, Depends(authorize_ocr_submission)]):
        return queue.enqueue(body, owner=principal(request, account))

    @app.post(
        "/api/compute/asr", status_code=202, response_model=JobReceipt,
        dependencies=[Depends(require_ocr_secret)],
    )
    async def asr(body: ASRRequest, account: Annotated[str, Depends(owner)]):
        return queue.enqueue(body, owner="owner:" + account)

    @app.get("/api/compute/jobs/{jobId}", response_model=ComputeJob)
    async def job_status(jobId: str, request: Request, account: Annotated[str, Depends(resolve_ocr_owner)]):
        job = queue.get_job(jobId, owner=principal(request, account))
        if job is None:
            raise HTTPException(404, "Compute job not found")
        return job
