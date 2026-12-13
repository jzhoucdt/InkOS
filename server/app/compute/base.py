"""Request, result and provider contracts shared by the compute backends."""

from enum import Enum
from typing import Annotated, Any, Literal, Protocol

from pydantic import AnyHttpUrl, BaseModel, ConfigDict, Field, TypeAdapter, field_validator, model_validator
from pydantic.alias_generators import to_camel


class ComputeTaskType(str, Enum):
    OCR = "ocr"
    ASR = "asr"


class ComputeJobStatus(str, Enum):
    QUEUED = "queued"
    RUNNING = "running"
    SUCCEEDED = "succeeded"
    FAILED = "failed"


ProviderMode = Literal["auto", "local-gpu", "cloud-api"]
MediaURL = Annotated[str, Field(min_length=1, max_length=8192)]
_http_url = TypeAdapter(AnyHttpUrl)


class ComputeModel(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")


class ComputeRequest(ComputeModel):
    task_type: ComputeTaskType
    language: str | None = Field(default=None, min_length=1, max_length=32)

    @field_validator("image_url", "audio_url", check_fields=False)
    @classmethod
    def validate_url(cls, value: str | None) -> str | None:
        # Preserve the exact spelling of signed media URLs.
        if value is not None:
            _http_url.validate_python(value)
        return value


class OCRRequest(ComputeRequest):
    task_type: Literal[ComputeTaskType.OCR] = ComputeTaskType.OCR
    image_base64: str | None = Field(default=None, min_length=1, max_length=16 * 1024 * 1024)
    image_url: MediaURL | None = None
    cluster_id: str | None = Field(default=None, min_length=1, max_length=256)

    @model_validator(mode="after")
    def validate_source(self):
        if (self.image_base64 is None) == (self.image_url is None):
            raise ValueError("Provide exactly one of imageBase64 and imageUrl")
        return self


class ASRRequest(ComputeRequest):
    task_type: Literal[ComputeTaskType.ASR] = ComputeTaskType.ASR
    audio_url: MediaURL


class ComputeResult(ComputeModel):
    text: str
    metadata: dict[str, Any] = Field(default_factory=dict)


class JobReceipt(ComputeModel):
    job_id: str
    status: ComputeJobStatus = ComputeJobStatus.QUEUED
    task_type: ComputeTaskType
    requested_provider: ProviderMode


class ComputeJob(JobReceipt):
    owner: str = Field(exclude=True)
    provider_used: str | None = None
    fallback_from: str | None = None
    fallback_reason: str | None = None
    result: ComputeResult | None = None
    error: str | None = None
    created_at: int
    started_at: int | None = None
    finished_at: int | None = None


class ProviderHealth(str, Enum):
    AVAILABLE = "available"
    BUSY = "busy"
    UNAVAILABLE = "unavailable"


class ProviderUnavailableError(RuntimeError):
    """The provider cannot currently serve the request."""


class ProviderBusyError(RuntimeError):
    """All execution slots are in use."""


class ComputeProvider(Protocol):
    name: str

    def supports(self, task_type: ComputeTaskType) -> bool: ...

    def is_available(self) -> bool: ...

    async def run_ocr(self, request: OCRRequest) -> ComputeResult: ...

    async def run_asr(self, request: ASRRequest) -> ComputeResult: ...
