"""DashScope compatible-mode vision OCR and native asynchronous file ASR."""

import asyncio
import math
import os
from urllib.parse import quote

import httpx

from ...env import get_env, get_env_float

from ..base import (
    ASRRequest, ComputeResult, ComputeTaskType, OCRRequest, ProviderBusyError, ProviderUnavailableError,
)


class CloudAPIProvider:
    name = "cloud-api"

    def __init__(self, *, transport: httpx.AsyncBaseTransport | None = None):
        self._key = (get_env("CLOUD_API_KEY", "") or "").strip() or os.getenv("DASHSCOPE_API_KEY", "").strip()
        self._asr_model = get_env("CLOUD_ASR_MODEL", "paraformer-v2") or "paraformer-v2"
        self._ocr_model = get_env("CLOUD_OCR_MODEL", "qwen-vl-ocr") or "qwen-vl-ocr"
        base = (get_env("CLOUD_API_BASE_URL", "https://dashscope.aliyuncs.com") or "https://dashscope.aliyuncs.com").strip().rstrip("/")
        # A gateway can mount the two DashScope APIs under a common prefix.
        root = base.removesuffix("/compatible-mode/v1").removesuffix("/api/v1")
        self._ocr_url = f"{root}/compatible-mode/v1/chat/completions"
        self._asr_base = f"{root}/api/v1"
        self._timeout = get_env_float("CLOUD_TIMEOUT_S", 120.0)
        if not math.isfinite(self._timeout) or self._timeout <= 0:
            raise ValueError("INKOS_CLOUD_TIMEOUT_S must be a positive number")
        self._transport = transport

    def supports(self, task_type: ComputeTaskType) -> bool:
        return task_type in (ComputeTaskType.OCR, ComputeTaskType.ASR)

    def is_available(self) -> bool:
        return bool(self._key)

    async def run_ocr(self, request: OCRRequest) -> ComputeResult:
        return await self._run(self._ocr, request)

    async def run_asr(self, request: ASRRequest) -> ComputeResult:
        return await self._run(self._asr, request)

    async def _run(self, operation, request) -> ComputeResult:
        if not self.is_available():
            raise ProviderUnavailableError("Missing cloud API key (INKOS_CLOUD_API_KEY or DASHSCOPE_API_KEY)")
        try:
            async with httpx.AsyncClient(
                transport=self._transport, timeout=self._timeout, trust_env=False,
            ) as client:
                return await asyncio.wait_for(operation(client, request), timeout=self._timeout)
        except (asyncio.TimeoutError, httpx.TimeoutException) as exc:
            raise ProviderUnavailableError("Cloud API timed out") from exc
        except (httpx.HTTPError, httpx.InvalidURL) as exc:
            raise ProviderUnavailableError("Cloud API is unreachable") from exc
        except (ValueError, TypeError, KeyError, IndexError, AttributeError) as exc:
            raise ProviderUnavailableError("Cloud API returned an invalid response") from exc

    @staticmethod
    def _json(response: httpx.Response) -> dict:
        if response.status_code == 429:
            raise ProviderBusyError("Cloud API is busy")
        if not response.is_success:
            raise ProviderUnavailableError(f"Cloud API returned HTTP {response.status_code}")
        return response.json()

    async def _ocr(self, client: httpx.AsyncClient, request: OCRRequest) -> ComputeResult:
        image = request.image_url or request.image_base64
        if request.image_base64 and not image.startswith("data:"):
            image = f"data:image/png;base64,{image}"
        prompt = "Read all the text in the image. Return only the transcription, preserving line breaks."
        if request.language:
            prompt += f" Language hint: {request.language}."
        content = [
            {"type": "image_url", "image_url": {"url": image}},
            {"type": "text", "text": prompt},
        ]
        response = await client.post(
            self._ocr_url,
            headers={"Authorization": f"Bearer {self._key}"},
            json={"model": self._ocr_model, "messages": [{"role": "user", "content": content}]},
        )
        text = self._json(response)["choices"][0]["message"]["content"]
        if isinstance(text, list):
            text = "\n".join(part["text"] for part in text)
        return ComputeResult(text=text, metadata={"model": self._ocr_model})

    async def _asr(self, client: httpx.AsyncClient, request: ASRRequest) -> ComputeResult:
        headers = {"Authorization": f"Bearer {self._key}"}
        payload = {"model": self._asr_model, "input": {"file_urls": [request.audio_url]}}
        if request.language:
            payload["parameters"] = {"language_hints": [request.language]}
        response = await client.post(
            f"{self._asr_base}/services/audio/asr/transcription",
            headers={**headers, "X-DashScope-Async": "enable"},
            json=payload,
        )
        output = self._json(response)["output"]
        task_id = output["task_id"]
        poll_url = f"{self._asr_base}/tasks/{quote(task_id, safe='')}"
        while output.get("task_status", "PENDING") in {"PENDING", "RUNNING"}:
            output = self._json(await client.get(poll_url, headers=headers))["output"]
            if output["task_status"] in {"PENDING", "RUNNING"}:
                await asyncio.sleep(1)
        if output["task_status"] != "SUCCEEDED":
            raise ProviderUnavailableError("Cloud ASR task failed")
        result = output["results"][0]
        if result.get("subtask_status", "SUCCEEDED") != "SUCCEEDED":
            raise ProviderUnavailableError("Cloud ASR transcription failed")

        # The signed download URL points to object storage, outside the API origin.
        transcript = self._json(await client.get(result["transcription_url"]))
        text = "\n".join(channel["text"] for channel in transcript["transcripts"])
        return ComputeResult(text=text, metadata={"model": self._asr_model, "taskId": task_id})
