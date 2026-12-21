"""Public media adapters and runtime selection for the sync API and migration jobs."""

from importlib import import_module
import os
from pathlib import Path

from .base import (
    DEFAULT_PART_SIZE, MediaStorage, ObjectMeta, PresignedDownload, PresignedMultipartUpload,
    PresignedPart, PresignedUpload, backup_key, blob_key, converted_pdf_key, share_bundle_chunk_key,
    share_bundle_manifest_key, snapshot_key, storage_prefix, thumbnail_key, validate_content_md5,
)
from .dual_write import DualWriteStorage
from .local_disk import LocalDiskStorage
from .s3_storage import S3CompatibleStorage


def primary_storage(storage: MediaStorage | None) -> MediaStorage | None:
    if storage is None:
        return None
    return storage.primary if isinstance(storage, DualWriteStorage) else storage


def is_remote_storage(storage: MediaStorage | None) -> bool:
    primary = primary_storage(storage)
    return primary is not None and primary.backend != "local"


def create_storage(
    blob_dir: Path | str | None = None, snapshot_dir: Path | str | None = None,
) -> MediaStorage:
    """A custom factory takes no arguments and reads its own environment configuration."""
    backend = os.getenv("INKOS_MEDIA_STORAGE_BACKEND", "local").strip().lower()
    root = blob_dir or os.getenv("INKOS_BLOB_DIR") or Path(__file__).resolve().parents[2] / ".data" / "blobs"
    local = LocalDiskStorage(root, snapshot_dir or os.getenv("INKOS_SNAPSHOT_DIR"))
    if backend == "local":
        return local
    factory = os.getenv("INKOS_MEDIA_STORAGE_FACTORY")
    if backend == "custom" or (backend == "dual" and factory):
        module, separator, name = (factory or "").partition(":")
        if not separator or not module or not name:
            raise ValueError("INKOS_MEDIA_STORAGE_FACTORY must be module.path:callable")
        storage = getattr(import_module(module), name)()
        if not isinstance(storage, MediaStorage):
            raise TypeError("Custom factory must return a MediaStorage")
    elif backend in {"s3", "dual"}:
        storage = S3CompatibleStorage(
            os.getenv("INKOS_S3_ENDPOINT", ""),
            os.getenv("INKOS_S3_BUCKET", ""),
            os.getenv("INKOS_S3_ACCESS_KEY") or os.getenv("AWS_ACCESS_KEY_ID", ""),
            os.getenv("INKOS_S3_SECRET_KEY") or os.getenv("AWS_SECRET_ACCESS_KEY", ""),
            os.getenv("INKOS_S3_REGION") or os.getenv("AWS_REGION", "us-east-1"),
            session_token=os.getenv("INKOS_S3_SESSION_TOKEN") or os.getenv("AWS_SESSION_TOKEN"),
        )
    else:
        raise ValueError(f"Unknown INKOS_MEDIA_STORAGE_BACKEND {backend!r}")
    return DualWriteStorage(storage, local) if backend == "dual" else storage


__all__ = [
    "DEFAULT_PART_SIZE", "DualWriteStorage", "LocalDiskStorage", "MediaStorage", "ObjectMeta",
    "PresignedDownload", "PresignedMultipartUpload", "PresignedPart", "PresignedUpload",
    "S3CompatibleStorage", "backup_key", "blob_key", "converted_pdf_key", "create_storage",
    "is_remote_storage", "primary_storage", "share_bundle_chunk_key", "share_bundle_manifest_key",
    "snapshot_key", "storage_prefix", "thumbnail_key", "validate_content_md5",
]
