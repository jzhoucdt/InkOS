"""Media storage contracts and portable object names for the sync server."""

import base64
from dataclasses import dataclass, field
import hashlib
import os
import re
from typing import Protocol, runtime_checkable
from urllib.parse import quote

DEFAULT_PART_SIZE = 8 * 1024 * 1024
SHA256 = re.compile(r"[a-f0-9]{64}")


@dataclass(frozen=True)
class PresignedUpload:
    url: str
    expires_at: float
    required_headers: dict[str, str] = field(default_factory=dict)
    method: str = "PUT"
    direct: bool = True


@dataclass(frozen=True)
class PresignedPart:
    part_number: int
    url: str
    required_headers: dict[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class PresignedMultipartUpload:
    upload_id: str | None
    parts: list[PresignedPart]
    part_size: int
    expires_at: float
    direct: bool = True


@dataclass(frozen=True)
class PresignedDownload:
    url: str
    expires_at: float
    supports_range: bool = True
    direct: bool = True


@dataclass(frozen=True)
class ObjectMeta:
    size: int
    etag: str = ""
    sha256: str | None = None
    content_md5: str | None = None


@runtime_checkable
class MediaStorage(Protocol):
    """Blocking I/O. Call from sync handlers or a worker thread.

    A conditional write raises FileExistsError if another writer won.
    Missing objects and verification mismatches return None, transport errors propagate.
    Backends with server-side copy may also expose promote_verified(source_key,
    destination_key, meta, content_type). Verification can return metadata without
    a SHA-256 when the provider only exposes the size and object version.
    """

    backend: str

    def presign_upload(
        self, key: str, size: int, content_type: str, content_md5: str | None = None,
        forbid_overwrite: bool = True, ttl: int = 900,
    ) -> PresignedUpload: ...

    def presign_multipart_upload(
        self, key: str, size: int, content_type: str, part_size: int = DEFAULT_PART_SIZE, ttl: int = 900,
    ) -> PresignedMultipartUpload: ...

    def presign_download(
        self, key: str, ttl: int = 1800, filename: str | None = None, supports_range: bool = True,
    ) -> PresignedDownload: ...

    def verify_object(
        self, key: str, expected_size: int | None = None, expected_sha256: str | None = None,
    ) -> ObjectMeta | None: ...

    def put_bytes(
        self, key: str, data: bytes, content_type: str = "application/octet-stream",
        content_md5: str | None = None, forbid_overwrite: bool = False,
    ) -> None: ...

    def get_bytes(self, key: str) -> bytes | None: ...

    def delete(self, key: str) -> bool: ...


def validate_key(key: str) -> None:
    if "\\" in key or "\0" in key or any(part in {"", ".", ".."} for part in key.split("/")):
        raise ValueError("Invalid storage key")


def storage_prefix() -> str:
    default = "dev/inkos" if os.getenv("INKOS_ENV", "").lower() == "dev" else "inkos"
    prefix = (os.getenv("INKOS_STORAGE_KEY_PREFIX") or default).strip("/")
    validate_key(prefix)
    return prefix


def _segment(value: str) -> str:
    if value in {"", ".", ".."}:
        raise ValueError("Invalid storage key component")
    return quote(value, safe="")


def blob_key(sha256: str) -> str:
    if not SHA256.fullmatch(sha256):
        raise ValueError("Invalid blob SHA-256")
    return f"{storage_prefix()}/blobs/{sha256[:2]}/{sha256}"


def snapshot_key(doc_id: str, ops_namespace: str, cursor: int) -> str:
    return f"{storage_prefix()}/snapshots/{_segment(doc_id)}/{_segment(ops_namespace)}/{cursor}.json.gz"


def backup_key(owner: str, backup_id: str) -> str:
    return f"{storage_prefix()}/backups/{_segment(owner)}/{_segment(backup_id)}.inkos"


def thumbnail_key(sha256: str, batch_index: int | None = None) -> str:
    if not SHA256.fullmatch(sha256) or (batch_index is not None and batch_index < 0):
        raise ValueError("Invalid thumbnail key")
    name = "manifest.json" if batch_index is None else f"{batch_index:04d}.webp-pack"
    return f"{storage_prefix()}/thumbnails/{sha256}/{name}"


def converted_pdf_key(sha256: str) -> str:
    if not SHA256.fullmatch(sha256):
        raise ValueError("Invalid converted PDF SHA-256")
    return f"{storage_prefix()}/converted/pptx/{sha256[:2]}/{sha256}.pdf"


def share_bundle_chunk_key(share_id: str, digest: str, encoding: str = "gzip") -> str:
    if not SHA256.fullmatch(digest) or encoding not in {"identity", "gzip", "zstd"}:
        raise ValueError("Invalid share bundle chunk key")
    return f"{storage_prefix()}/share-bundles/{_segment(share_id)}/{digest}.{encoding}"


def share_bundle_manifest_key(share_id: str, kind: str, version_hash: str) -> str:
    if not SHA256.fullmatch(version_hash) or kind not in {"skeleton", "checkpoint"}:
        raise ValueError("Invalid share bundle manifest key")
    return f"{storage_prefix()}/share-bundles/{_segment(share_id)}/manifests/{kind}-{version_hash}.json"


def validate_content_md5(content_md5: str | None, data: bytes | None = None) -> None:
    if not content_md5 or len(base64.b64decode(content_md5, validate=True)) != 16:
        raise ValueError("Content-MD5 must be a base64 encoded MD5 digest")
    if data is not None and base64.b64encode(hashlib.md5(data).digest()).decode() != content_md5:
        raise ValueError("Content-MD5 mismatch")
