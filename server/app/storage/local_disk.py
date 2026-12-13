"""Store blobs alongside existing flat files and serve them via authenticated routes."""

import hashlib
import os
from pathlib import Path
import tempfile
import time

from .base import (
    DEFAULT_PART_SIZE, SHA256, ObjectMeta, PresignedDownload, PresignedMultipartUpload,
    PresignedUpload, validate_content_md5, validate_key,
)


class LocalDiskStorage:
    backend = "local"

    def __init__(self, root: Path | str, snapshot_dir: Path | str | None = None):
        self.root = Path(root).resolve()
        self.snapshot_dir = Path(snapshot_dir).resolve() if snapshot_dir else self.root.parent / "snapshots"

    def path_for(self, key: str) -> Path:
        validate_key(key)
        parts = key.split("/")
        if ":" in key:
            raise ValueError("Invalid storage path")
        root = self.root
        # Only flatten canonical blob names. Staged uploads must never alias a published blob.
        if (len(parts) >= 3 and parts[-3] == "blobs" and SHA256.fullmatch(parts[-1])
                and parts[-2] == parts[-1][:2]):
            parts = parts[-1:]
        elif len(parts) >= 4 and parts[-4] == "snapshots":
            root, parts = self.snapshot_dir, parts[-3:]
        target = root.joinpath(*parts)
        if target.resolve() != target or not target.is_relative_to(root):
            raise ValueError("Invalid storage path")
        return target

    def presign_upload(self, key, size, content_type, content_md5=None, forbid_overwrite=True, ttl=900):
        return PresignedUpload(self._proxy_url(key), time.time() + ttl, direct=False)

    def presign_multipart_upload(self, key, size, content_type, part_size=DEFAULT_PART_SIZE, ttl=900):
        return PresignedMultipartUpload(None, [], part_size, time.time() + ttl, direct=False)

    def presign_download(self, key, ttl=1800, filename=None, supports_range=True):
        return PresignedDownload(self._proxy_url(key), time.time() + ttl, supports_range, direct=False)

    @staticmethod
    def _proxy_url(key: str) -> str:
        digest = key.rsplit("/", 1)[-1]
        return f"/api/blobs/{digest}" if SHA256.fullmatch(digest) else ""

    def put_bytes(self, key, data, content_type="application/octet-stream", content_md5=None, forbid_overwrite=False):
        if content_md5 is not None:
            validate_content_md5(content_md5, data)
        target = self.path_for(key)
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        stream = tempfile.NamedTemporaryFile(dir=target.parent, delete=False)
        temporary = Path(stream.name)
        try:
            with stream:
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
            if forbid_overwrite:
                os.link(temporary, target)
            else:
                os.replace(temporary, target)
        finally:
            temporary.unlink(missing_ok=True)

    def verify_object(self, key, expected_size=None, expected_sha256=None):
        try:
            with self.path_for(key).open("rb") as source:
                size = os.fstat(source.fileno()).st_size
                if expected_size is not None and size != expected_size:
                    return None
                digest = hashlib.sha256()
                for chunk in iter(lambda: source.read(1024 * 1024), b""):
                    digest.update(chunk)
        except FileNotFoundError:
            return None
        sha256 = digest.hexdigest()
        if expected_sha256 is not None and sha256 != expected_sha256:
            return None
        return ObjectMeta(size=size, etag=sha256, sha256=sha256)

    def get_bytes(self, key):
        try:
            return self.path_for(key).read_bytes()
        except FileNotFoundError:
            return None

    def get_range(self, key: str, start: int, end: int) -> bytes | None:
        if start < 0 or end < start:
            raise ValueError("Invalid byte range")
        try:
            with self.path_for(key).open("rb") as source:
                source.seek(start)
                return source.read(end - start + 1)
        except FileNotFoundError:
            return None

    def delete(self, key):
        try:
            self.path_for(key).unlink()
            return True
        except FileNotFoundError:
            return False
