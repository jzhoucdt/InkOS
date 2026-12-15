"""Streaming responses and temporary storage for content-addressed blobs."""

from collections import OrderedDict
from collections.abc import AsyncIterable, Callable, Iterator
from dataclasses import asdict
import hashlib
import json
import logging
import os
from pathlib import Path
import re
import secrets
import shutil
import tempfile
import threading
import time
from typing import Any

import httpx
from anyio import CancelScope
from fastapi import HTTPException, Request, Response
from fastapi.responses import StreamingResponse
from starlette.concurrency import run_in_threadpool

from .storage import (
    DualWriteStorage, LocalDiskStorage, MediaStorage, blob_key, storage_prefix, validate_content_md5,
)

logger = logging.getLogger(__name__)

MAX_BLOB_BYTES = 500 * 1024 * 1024
DEFAULT_STREAM_CHUNK_BYTES = 64 * 1024
MAX_CHUNK_BYTES = 64 * 1024 * 1024
MAX_UPLOAD_CHUNKS = 10_000
DEFAULT_UPLOAD_TTL_SECONDS = 24 * 3600
COMPLETED_UPLOAD_TTL_SECONDS = 30 * 60
MAX_COMPLETED_UPLOADS = 2048
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")

_BYTE_RANGE_RE = re.compile(r"bytes=([0-9]*)-([0-9]*)", re.IGNORECASE | re.ASCII)
_UPLOAD_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")


class InvalidRangeError(Exception):
    def __init__(self, total_size: int):
        self.total_size = total_size
        super().__init__(f"Invalid byte range for an object of {total_size} bytes")


def parse_byte_range(range_header: str, total_size: int) -> tuple[int, int]:
    """Return inclusive offsets for a single satisfiable HTTP byte range."""
    match = _BYTE_RANGE_RE.fullmatch(range_header.strip(" \t"))
    if match is None or total_size <= 0:
        raise InvalidRangeError(total_size)

    def bounded_number(digits: str) -> int:
        # Values above the object size need no integer conversion, even for very long headers.
        significant = digits.lstrip("0")
        if len(significant) > len(str(total_size)):
            return total_size
        return min(int(significant or "0"), total_size)

    first, last = match.groups()
    if not first:
        suffix = bounded_number(last)
        if suffix == 0:
            raise InvalidRangeError(total_size)
        return total_size - suffix, total_size - 1

    start = bounded_number(first)
    end = min(bounded_number(last), total_size - 1) if last else total_size - 1
    if start > end:
        raise InvalidRangeError(total_size)
    return start, end


def stream_file_range(
    path: Path, start: int, end: int, chunk_size: int = DEFAULT_STREAM_CHUNK_BYTES,
) -> Iterator[bytes]:
    if chunk_size <= 0:
        raise ValueError("Chunk size must be positive")
    with path.open("rb") as file:
        file.seek(start)
        remaining = end - start + 1
        while remaining > 0:
            chunk = file.read(min(chunk_size, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
            yield chunk


def _stream_memory_range(data: bytes, start: int, end: int) -> Iterator[bytes]:
    view = memoryview(data)
    for offset in range(start, end + 1, DEFAULT_STREAM_CHUNK_BYTES):
        yield bytes(view[offset:min(offset + DEFAULT_STREAM_CHUNK_BYTES, end + 1)])


def build_blob_response(
    request: Request,
    sha256: str,
    *,
    file_path: Path | None = None,
    memory_bytes: bytes | None = None,
    total_size: int | None = None,
    read_range: Callable[[int, int], bytes | None] | None = None,
    head_only: bool = False,
    content_type: str = "application/octet-stream",
) -> Response:
    if file_path is not None:
        total_size = file_path.stat().st_size
    elif memory_bytes is not None:
        total_size = len(memory_bytes)
    elif total_size is None:
        raise ValueError("A blob file or blob bytes are required")

    headers = {
        "Accept-Ranges": "bytes",
        "ETag": f'"{sha256}"',
        "Cache-Control": "private, max-age=31536000, immutable",
    }
    if head_only:
        headers["Content-Length"] = str(total_size)
        return Response(media_type=content_type, headers=headers)

    range_headers = request.headers.getlist("range")
    if range_headers:
        try:
            start, end = parse_byte_range(",".join(range_headers), total_size)
        except InvalidRangeError:
            headers["Content-Range"] = f"bytes */{total_size}"
            return Response(status_code=416, headers=headers)
        headers["Content-Range"] = f"bytes {start}-{end}/{total_size}"
        headers["Content-Length"] = str(end - start + 1)
        if read_range is not None:
            data = read_range(start, end)
            if data is None:
                raise HTTPException(404, "Blob not found")
            if len(data) != end - start + 1:
                raise HTTPException(502, "Invalid storage range response")
            return Response(data, status_code=206, media_type=content_type, headers=headers)
        stream = (
            stream_file_range(file_path, start, end) if file_path is not None
            else _stream_memory_range(memory_bytes, start, end)
        )
        return StreamingResponse(stream, status_code=206, media_type=content_type, headers=headers)

    headers["Content-Length"] = str(total_size)
    if file_path is not None and total_size:
        return StreamingResponse(
            stream_file_range(file_path, 0, total_size - 1), media_type=content_type, headers=headers,
        )
    return Response(memory_bytes if file_path is None else b"", media_type=content_type, headers=headers)


def publish_blob_file(source: Path, destination: Path) -> None:
    """Publish a staged file on the same filesystem without replacing a blob."""
    if source.resolve() == destination.resolve():
        return
    try:
        if os.name == "nt":
            # Windows rename fails when the destination already exists.
            source.rename(destination)
        else:
            source.chmod(0o600)
            os.link(source, destination)
    except FileExistsError:
        pass
    finally:
        source.unlink(missing_ok=True)


async def _receive_upload(
    chunk_iter: AsyncIterable[bytes],
    target_dir: Path,
    *,
    size_limit: int,
    size_limit_detail: str,
    expected_size: int | None = None,
    sha256: str | None = None,
) -> tuple[Path, int]:
    temporary = tempfile.NamedTemporaryFile(mode="wb", dir=target_dir, prefix=".upload-", delete=False)
    path = Path(temporary.name)
    digest = hashlib.sha256() if sha256 is not None else None
    size = 0

    def write(chunk: bytes) -> None:
        temporary.write(chunk)
        if digest is not None:
            digest.update(chunk)

    try:
        with temporary:
            async for chunk in chunk_iter:
                size += len(chunk)
                if size > size_limit:
                    raise HTTPException(413, size_limit_detail)
                if chunk:
                    await run_in_threadpool(write, chunk)
        if expected_size is not None and size != expected_size:
            raise HTTPException(400, f"Chunk must contain exactly {expected_size} bytes (received {size})")
        if digest is not None and digest.hexdigest() != sha256:
            raise HTTPException(422, "Request body does not match the SHA-256 digest")
        return path, size
    except BaseException:
        path.unlink(missing_ok=True)
        raise


async def receive_blob_file(
    chunk_iter: AsyncIterable[bytes],
    target_dir: Path,
    sha256: str,
    *,
    max_blob_bytes: int = MAX_BLOB_BYTES,
) -> Path:
    """Stage and verify a blob. The caller owns the returned temporary file."""
    path, _ = await _receive_upload(
        chunk_iter, target_dir, size_limit=max_blob_bytes,
        size_limit_detail="Blob upload exceeds the size limit", sha256=sha256,
    )
    return path


class BlobTransfer:
    """Authorize reads and publish verified uploads into the shared object pool."""

    def __init__(self, db, storage: MediaStorage, blob_dir: Path):
        self.db = db
        self.storage = storage
        self.primary = storage.primary if isinstance(storage, DualWriteStorage) else storage
        if isinstance(storage, DualWriteStorage):
            self.local = storage.legacy
        elif isinstance(storage, LocalDiskStorage) and storage.backend == "local":
            self.local = storage
        else:
            self.local = LocalDiskStorage(blob_dir)

    def _location(self, owner, digest):
        row = self.db.owned_blob(owner, digest)
        if row is None:
            raise HTTPException(404, "Blob not found")
        backend = row["storage_backend"] or "local"
        store = self.local if backend == "local" else self.primary
        if store.backend != backend:
            raise HTTPException(503, "Blob storage unavailable")
        key = row["storage_key"] or blob_key(digest)
        size = row["size"]
        if size is None:
            if backend == "local" and store.path_for(key).is_file():
                size = store.path_for(key).stat().st_size
            else:
                meta = store.verify_object(key)
                if meta is None:
                    raise HTTPException(404, "Blob not found")
                size = meta.size
        return store, key, size

    def cleanup_expired(self):
        # Allow in-flight object verification to finish after the URL expires.
        cutoff = int(time.time()) - 3600
        with self.db.transaction() as run:
            expired = run(
                """SELECT session_id, storage_key, upload_id FROM blob_uploads
                   WHERE expires_at <= ? AND storage_backend = ? ORDER BY expires_at LIMIT 500""",
                (cutoff, self.primary.backend),
            ).fetchall()
        for row in expired:
            key = row["storage_key"]
            try:
                if row["upload_id"] and hasattr(self.primary, "abort_multipart_upload"):
                    self.primary.abort_multipart_upload(key, row["upload_id"])
                self.primary.delete(key)
            except Exception:
                logger.warning("Failed to remove expired blob upload")
                continue
            with self.db.transaction(write=True) as run:
                run("DELETE FROM blob_uploads WHERE session_id = ?", (row["session_id"],))

    def response(self, digest, request, owner, *, head_only=False):
        store, key, size = self._location(owner, digest)
        if head_only:
            return build_blob_response(request, digest, total_size=size, head_only=True)
        if store.backend == "local":
            path = store.path_for(key)
            if path.is_file():
                return build_blob_response(request, digest, file_path=path)
            data = self.db.get_blob(owner, digest)
        elif request.headers.getlist("range") and hasattr(store, "get_range"):
            return build_blob_response(
                request, digest, total_size=size, read_range=lambda start, end: store.get_range(key, start, end),
            )
        else:
            data = store.get_bytes(key)
        if data is None:
            raise HTTPException(404, "Blob not found")
        return build_blob_response(request, digest, memory_bytes=data)

    def download(self, owner, digest, ttl, purpose):
        store, key, size = self._location(owner, digest)
        signed = store.presign_download(key, ttl=ttl, supports_range=True)
        return {**asdict(signed), "size": size, "storage_backend": store.backend, "purpose": purpose}

    def _publish_bytes(self, key, digest, data, content_type, content_md5=None):
        try:
            self.primary.put_bytes(key, data, content_type=content_type, content_md5=content_md5,
                                   forbid_overwrite=True)
        except FileExistsError:
            self._verified(self.primary, key, len(data), digest)

    def store_file(self, owner, digest, source):
        key = blob_key(digest)
        size = source.stat().st_size
        if self.primary.backend == "local":
            destination = self.primary.path_for(key)
            destination.parent.mkdir(parents=True, exist_ok=True)
            publish_blob_file(source, destination)
        else:
            self._publish_bytes(key, digest, source.read_bytes(), "application/octet-stream")
        return self.db.put_blob_owner(owner, digest, size=size, backend=self.primary.backend, key=key)

    def presign(self, owner, digest, body):
        if self.db.existing_blobs(owner, [digest]):
            return {"already_exists": True}
        multipart = body.size > body.multipart_threshold
        if self.primary.backend == "local" or (not multipart and not body.content_md5):
            return {"already_exists": False, "mode": "proxy", "direct": False,
                    "method": "PUT", "url": f"/api/blobs/{digest}"}

        # A shared canonical key would make a failed conditional PUT an existence
        # oracle, and verification of that key alone would let a stranger claim it.
        session = secrets.token_urlsafe(24)
        key = f"{storage_prefix()}/uploads/{session}/{digest}"
        if multipart:
            if not hasattr(self.primary, "complete_multipart_upload"):
                raise HTTPException(503, "Multipart completion unavailable")
            signed = self.primary.presign_multipart_upload(key, body.size, body.content_type)
        else:
            try:
                validate_content_md5(body.content_md5)
            except ValueError as exc:
                raise HTTPException(400, "Invalid Content-MD5") from exc
            signed = self.primary.presign_upload(key, body.size, body.content_type,
                                                 content_md5=body.content_md5, forbid_overwrite=True)
            headers = {name.lower(): value for name, value in signed.required_headers.items()}
            if signed.direct and (headers.get("content-md5") != body.content_md5
                                  or headers.get("x-oss-forbid-overwrite") != "true"):
                raise HTTPException(502, "Storage omitted required upload headers")
        if not signed.direct:
            return {"already_exists": False, "mode": "proxy", "direct": False,
                    "method": "PUT", "url": f"/api/blobs/{digest}"}
        self.db.record_blob_upload(
            owner, digest, session, body.size, self.primary.backend, key, body.content_type,
            None if multipart else body.content_md5, signed.upload_id if multipart else None, signed.expires_at,
        )
        return {**asdict(signed), "session_id": session, "already_exists": False,
                "mode": "multipart" if multipart else "single"}

    @staticmethod
    def _verified(store, key, size, digest):
        meta = store.verify_object(key, expected_size=size, expected_sha256=digest)
        if meta is None or meta.size != size or (meta.sha256 and meta.sha256 != digest):
            raise HTTPException(409, "Object verification failed")
        return meta

    def commit(self, owner, digest, body):
        pending = self.db.pending_blob_upload(owner, digest, body.session_id)
        if pending is None:
            # Idempotent retries can only verify an object already bound to this owner.
            store, key, _ = self._location(owner, digest)
            self._verified(store, key, body.size, digest)
            return {"status": "ok", "sha256": digest, "stored": False}
        if pending["size"] != body.size or pending["storage_backend"] != self.primary.backend:
            raise HTTPException(409, "Upload session mismatch")
        source = pending["storage_key"]
        if pending["upload_id"]:
            if body.upload_id and body.upload_id != pending["upload_id"]:
                raise HTTPException(409, "Multipart upload mismatch")
            # Completion may have succeeded before a client or worker disconnected.
            if self.primary.verify_object(source) is None:
                if not body.parts:
                    raise HTTPException(400, "Missing uploaded parts")
                try:
                    self.primary.complete_multipart_upload(
                        source, pending["upload_id"], [part.model_dump() for part in body.parts],
                    )
                except (FileExistsError, ValueError, httpx.HTTPStatusError) as exc:
                    if self.primary.verify_object(source) is None:
                        raise HTTPException(409, "Multipart completion failed") from exc
        meta = self._verified(self.primary, source, body.size, digest)
        if pending["content_md5"] and meta.content_md5 and pending["content_md5"] != meta.content_md5:
            raise HTTPException(409, "Content-MD5 mismatch")
        key = blob_key(digest)
        promote = getattr(self.storage, "promote_verified", None)
        if callable(promote):
            try:
                promote(source, key, meta, pending["content_type"])
            except httpx.HTTPStatusError as exc:
                if exc.response.status_code in (404, 409, 412):
                    raise HTTPException(409, "Uploaded object changed") from exc
                raise HTTPException(502, "Storage copy failed") from exc
            except FileExistsError:
                self._verified(self.primary, key, body.size, digest)
        else:
            data = self.primary.get_bytes(source)
            if data is None or len(data) != body.size or hashlib.sha256(data).hexdigest() != digest:
                raise HTTPException(409, "Uploaded object changed")
            if pending["content_md5"]:
                try:
                    validate_content_md5(pending["content_md5"], data)
                except ValueError as exc:
                    raise HTTPException(409, "Content-MD5 mismatch") from exc
            self._publish_bytes(key, digest, data, pending["content_type"], pending["content_md5"])
        stored = self.db.put_blob_owner(owner, digest, size=body.size, backend=self.primary.backend,
                                        key=key, session_id=pending["session_id"])
        try:
            self.primary.delete(source)
        except Exception:
            logger.warning("Failed to remove staged blob after commit")
        return {"status": "ok", "sha256": digest, "stored": stored}


class ChunkedUploadStore:
    """Manage on-disk, owner-scoped sessions with atomic metadata and chunk writes."""

    def __init__(
        self,
        upload_root: Path,
        max_blob_bytes: int = MAX_BLOB_BYTES,
        ttl_seconds: float = DEFAULT_UPLOAD_TTL_SECONDS,
    ):
        self.upload_root = upload_root
        self.max_blob_bytes = max_blob_bytes
        self.ttl_seconds = ttl_seconds
        self._lock = threading.Lock()
        self._active_writes: dict[str, int] = {}
        self._completing: set[str] = set()
        self._completion_events: dict[str, threading.Event] = {}
        self._completed: OrderedDict[str, tuple[float, str, dict[str, Any]]] = OrderedDict()

    def _blob_path(self, sha256: str) -> Path:
        return self.upload_root.parent / sha256

    def _cleanup_completed(self, now: float) -> None:
        while self._completed:
            upload_id, (completed_at, _, _) = next(iter(self._completed.items()))
            if now - completed_at <= COMPLETED_UPLOAD_TTL_SECONDS and len(self._completed) <= MAX_COMPLETED_UPLOADS:
                break
            self._completed.pop(upload_id, None)

    def _remember_completed(self, upload_id: str, account: str, result: dict[str, Any]) -> None:
        now = time.time()
        self._cleanup_completed(now)
        self._completed.pop(upload_id, None)
        self._completed[upload_id] = (now, account, dict(result))
        self._cleanup_completed(now)

    def _completed_result(self, upload_id: str, sha256: str, *, size: int = 0) -> dict[str, Any]:
        return {
            "uploadId": upload_id,
            "sha256": sha256,
            "size": size,
            "stored": False,
            "status": "completed",
            "exists": True,
            "alreadyExists": True,
        }

    def _lookup_completed(self, account: str, upload_id: str) -> dict[str, Any] | None:
        now = time.time()
        self._cleanup_completed(now)
        entry = self._completed.get(upload_id)
        if entry is not None and entry[1] == account:
            result = entry[2]
            return {**result, "stored": False, "exists": True, "alreadyExists": True}
        return None

    def _session_dirs(self) -> Iterator[Path]:
        if self.upload_root.is_dir():
            for path in self.upload_root.iterdir():
                if _UPLOAD_ID_RE.fullmatch(path.name) and not path.is_symlink() and path.is_dir():
                    yield path

    @staticmethod
    def _read_meta(session_dir: Path) -> dict[str, Any] | None:
        try:
            with (session_dir / "meta.json").open(encoding="utf-8") as file:
                meta = json.load(file)
        except (FileNotFoundError, NotADirectoryError, UnicodeDecodeError, json.JSONDecodeError):
            return None
        if isinstance(meta, dict) and isinstance(meta.get("updatedAt"), (int, float)):
            return meta
        return None

    @staticmethod
    def _write_meta(session_dir: Path, meta: dict[str, Any]) -> None:
        temporary = tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=session_dir, prefix=".meta-", delete=False,
        )
        temporary_path = Path(temporary.name)
        try:
            with temporary:
                json.dump(meta, temporary)
            os.replace(temporary_path, session_dir / "meta.json")
        finally:
            temporary_path.unlink(missing_ok=True)

    @staticmethod
    def _uploaded_chunks(session_dir: Path) -> list[int]:
        indices = []
        with os.scandir(session_dir / "chunks") as entries:
            for entry in entries:
                index, suffix = os.path.splitext(entry.name)
                if (
                    suffix == ".part" and index.isascii() and index.isdecimal()
                    and entry.is_file(follow_symlinks=False)
                ):
                    indices.append(int(index))
        return sorted(indices)

    def _is_expired(self, meta: dict[str, Any], now: float) -> bool:
        return now - meta["updatedAt"] > self.ttl_seconds

    def _cleanup_expired(self, now: float) -> int:
        removed = 0
        sessions = list(self._session_dirs())
        for session_dir in sessions:
            if session_dir.name in self._active_writes or session_dir.name in self._completing:
                continue
            meta = self._read_meta(session_dir)
            if meta is not None and self._is_expired(meta, now):
                shutil.rmtree(session_dir)
                removed += 1
        return removed

    def cleanup_expired(self, now: float | None = None) -> int:
        with self._lock:
            return self._cleanup_expired(time.time() if now is None else now)

    def _get_session(self, account: str, upload_id: str) -> tuple[Path, dict[str, Any]]:
        if not _UPLOAD_ID_RE.fullmatch(upload_id):
            raise HTTPException(404, "Upload session not found")
        session_dir = self.upload_root / upload_id
        meta = None if session_dir.is_symlink() else self._read_meta(session_dir)
        if (
            meta is None or meta.get("uploadId") != upload_id or meta.get("account") != account
            or self._is_expired(meta, time.time())
        ):
            raise HTTPException(404, "Upload session not found")
        return session_dir, meta

    def get_upload_sha256(self, account: str, upload_id: str) -> str:
        """Look up the digest of a session owned by the caller."""
        with self._lock:
            completed = self._lookup_completed(account, upload_id)
            if completed is not None:
                return completed["sha256"]
            _, meta = self._get_session(account, upload_id)
            return meta["sha256"]

    def init_upload(
        self, account: str, sha256: str, total_size: int, chunk_size: int, content_type: str,
        *, blob_exists: bool,
    ) -> dict:
        with self._lock:
            now = time.time()
            self._cleanup_expired(now)
            if not SHA256_RE.fullmatch(sha256):
                raise HTTPException(422, "Invalid SHA-256 digest")
            if not 0 <= total_size <= self.max_blob_bytes:
                raise HTTPException(422, "Total size exceeds the supported blob size range")
            if not 1 <= chunk_size <= MAX_CHUNK_BYTES:
                raise HTTPException(422, "Chunk size exceeds the supported range")
            total_chunks = (total_size + chunk_size - 1) // chunk_size
            if total_chunks > MAX_UPLOAD_CHUNKS:
                raise HTTPException(422, "Too many upload chunks")
            if blob_exists:
                return {"status": "exists", "sha256": sha256}

            for session_dir in self._session_dirs():
                meta = self._read_meta(session_dir)
                if (
                    meta is not None and not self._is_expired(meta, now) and meta.get("account") == account
                    and meta.get("sha256") == sha256 and meta.get("totalSize") == total_size
                ):
                    return {
                        "uploadId": session_dir.name, "chunkSize": meta["chunkSize"],
                        "uploadedChunks": self._uploaded_chunks(session_dir), "status": "uploading",
                    }

            upload_id = secrets.token_urlsafe(18)
            session_dir = self.upload_root / upload_id
            session_dir.mkdir(parents=True, mode=0o700)
            try:
                (session_dir / "chunks").mkdir()
                self._write_meta(session_dir, {
                    "account": account, "sha256": sha256, "uploadId": upload_id, "totalSize": total_size,
                    "chunkSize": chunk_size, "totalChunks": total_chunks, "contentType": content_type,
                    "updatedAt": now,
                })
            except BaseException:
                shutil.rmtree(session_dir)
                raise
            return {"uploadId": upload_id, "chunkSize": chunk_size, "uploadedChunks": [], "status": "uploading"}

    @staticmethod
    def expected_chunk_size(total_size: int, chunk_size: int, index: int) -> int:
        start = index * chunk_size
        if index < 0 or chunk_size <= 0 or start >= total_size:
            raise HTTPException(400, "Upload chunk index is out of bounds")
        return min(chunk_size, total_size - start)

    def _begin_chunk(
        self, account: str, upload_id: str, index: int, blob_owned: Callable[[str], bool],
    ) -> tuple[Path, dict[str, Any], int] | dict[str, Any]:
        with self._lock:
            completed = self._lookup_completed(account, upload_id)
            if completed is not None:
                return {**completed, "index": index, "uploadedChunks": [], "size": 0}
            session_dir, meta = self._get_session(account, upload_id)
            expected_size = self.expected_chunk_size(meta["totalSize"], meta["chunkSize"], index)
            if self._blob_path(meta["sha256"]).is_file() and blob_owned(meta["sha256"]):
                return {
                    **self._completed_result(upload_id, meta["sha256"], size=meta["totalSize"]),
                    "index": index, "uploadedChunks": [],
                }
            if upload_id in self._completing:
                return self._completion_events[upload_id]
            self._active_writes[upload_id] = self._active_writes.get(upload_id, 0) + 1
            return session_dir, meta, expected_size

    def _commit_chunk(
        self, session_dir: Path, meta: dict[str, Any], index: int, temporary_path: Path,
    ) -> list[int]:
        with self._lock:
            meta["updatedAt"] = time.time()
            self._write_meta(session_dir, meta)
            os.replace(temporary_path, session_dir / "chunks" / f"{index}.part")
            return self._uploaded_chunks(session_dir)

    def _finish_chunk(self, upload_id: str, temporary_path: Path | None) -> None:
        try:
            if temporary_path is not None:
                temporary_path.unlink(missing_ok=True)
        finally:
            with self._lock:
                self._active_writes[upload_id] -= 1
                if not self._active_writes[upload_id]:
                    del self._active_writes[upload_id]

    async def put_chunk(
        self, account: str, upload_id: str, index: int, chunk_iter: AsyncIterable[bytes],
        *, blob_owned: Callable[[str], bool] = lambda _sha: False,
    ) -> dict:
        with CancelScope(shield=True):
            begun = await run_in_threadpool(self._begin_chunk, account, upload_id, index, blob_owned)
        if isinstance(begun, threading.Event):
            if not await run_in_threadpool(begun.wait, 30):
                raise HTTPException(409, "Upload completion is still in progress")
            return await self.put_chunk(account, upload_id, index, chunk_iter, blob_owned=blob_owned)
        if isinstance(begun, dict):
            begun["alreadyExists"] = True
            return begun
        session_dir, meta, expected_size = begun
        temporary_path = None
        try:
            temporary_path, size = await _receive_upload(
                chunk_iter, session_dir, size_limit=expected_size, expected_size=expected_size,
                size_limit_detail=f"Chunk exceeds the expected size of {expected_size} bytes",
            )
            uploaded = await run_in_threadpool(self._commit_chunk, session_dir, meta, index, temporary_path)
            return {"uploadId": upload_id, "index": index, "size": size, "uploadedChunks": uploaded}
        finally:
            with CancelScope(shield=True):
                await run_in_threadpool(self._finish_chunk, upload_id, temporary_path)

    def complete_upload(
        self, account: str, upload_id: str, *, target_dir: Path, on_complete: Callable[[Path, int], bool],
        blob_owned: Callable[[str], bool] = lambda _sha: False,
    ) -> dict:
        wait_event = None
        with self._lock:
            completed = self._lookup_completed(account, upload_id)
            if completed is not None:
                return completed
            session_dir, meta = self._get_session(account, upload_id)
            path = self._blob_path(meta["sha256"])
            if path.is_file() and blob_owned(meta["sha256"]):
                result = self._completed_result(upload_id, meta["sha256"], size=path.stat().st_size)
                if upload_id not in self._active_writes and upload_id not in self._completing:
                    self._remember_completed(upload_id, account, result)
                    shutil.rmtree(session_dir, ignore_errors=True)
                return result
            indices = range(meta["totalChunks"])
            uploaded = set(self._uploaded_chunks(session_dir))
            missing = [index for index in indices if index not in uploaded]
            if missing:
                raise HTTPException(409, detail={"message": "Missing upload chunks", "missingChunks": missing})
            if upload_id in self._active_writes or upload_id in self._completing:
                wait_event = self._completion_events.get(upload_id)
                if wait_event is None:
                    raise HTTPException(409, "Upload is being modified")
            if wait_event is None:
                self._completing.add(upload_id)
                self._completion_events[upload_id] = threading.Event()

        if wait_event is not None:
            wait_event.wait(timeout=30)
            with self._lock:
                completed = self._lookup_completed(account, upload_id)
                if completed is not None:
                    completed["alreadyExists"] = True
                    return completed
            raise HTTPException(409, "Upload completion is still in progress")

        temporary_path = None
        digest = hashlib.sha256()
        size = 0
        total_size, sha256 = meta["totalSize"], meta["sha256"]
        mismatch = HTTPException(422, "Assembled upload does not match the SHA-256 digest")
        try:
            target_dir.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(mode="wb", dir=target_dir, prefix=".upload-", delete=False) as assembled:
                temporary_path = Path(assembled.name)
                for index in indices:
                    with (session_dir / "chunks" / f"{index}.part").open("rb") as chunk_file:
                        while chunk := chunk_file.read(DEFAULT_STREAM_CHUNK_BYTES):
                            size += len(chunk)
                            if size > total_size:
                                raise mismatch
                            digest.update(chunk)
                            assembled.write(chunk)
            if size != total_size or digest.hexdigest() != sha256:
                raise mismatch
            stored = on_complete(temporary_path, total_size)
            result = {"sha256": sha256, "stored": stored, "size": size, "status": "completed"}
            with self._lock:
                self._remember_completed(upload_id, account, result)
                shutil.rmtree(session_dir)
            return result
        finally:
            try:
                if temporary_path is not None:
                    temporary_path.unlink(missing_ok=True)
            finally:
                with self._lock:
                    self._completing.remove(upload_id)
                    event = self._completion_events.pop(upload_id, None)
                    if event is not None:
                        event.set()
