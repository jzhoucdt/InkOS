"""Prebuild share checkpoints and publish share-scoped, content-addressed chunks."""

from collections import OrderedDict
from dataclasses import dataclass
from functools import lru_cache
from hashlib import sha256
import gzip
import json
import logging
from threading import Lock
import time

from fastapi import HTTPException, Request, Response

from .blob_transfer import SHA256_RE, build_blob_response
from .db import SHARE_ANNOTATIONS
from .share_rooms import (
    SHARE_SESSION_HEADER, ShareService, WorkspaceScope, build_workspace_bootstrap, validate_share_operation,
)


SHARE_BUNDLE_CHUNK_BYTES = 1024 * 1024
SHARE_BUNDLE_CHECKPOINT_SECONDS = 5 * 60
SHARE_BUNDLE_PUBLICATION_SECONDS = 15 * 60
SHARE_BUNDLE_CACHE_BYTES = 128 * 1024 * 1024  # Separate budgets for checkpoints and publications.
SHARE_BUNDLE_CACHE_ENTRIES = 64
SHARE_BUNDLE_TAIL_LIMIT = 2000
SHARE_BUNDLE_TAIL_BYTES = 4 * 1024 * 1024
SHARE_BUNDLE_IMMUTABLE = "public, max-age=31536000, immutable"
_VARY = f"Accept-Encoding, {SHARE_SESSION_HEADER}, Authorization, Cookie"
_LOGGER = logging.getLogger(__name__)


def _json_bytes(value) -> bytes:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


@dataclass(frozen=True, slots=True)
class ChunkSet:
    hashes: tuple[str, ...]
    chunks: dict[str, bytes]
    size: int


def split_share_bundle(data: bytes) -> ChunkSet:
    hashes = []
    chunks = {}
    for start in range(0, len(data), SHARE_BUNDLE_CHUNK_BYTES):
        chunk = data[start:start + SHARE_BUNDLE_CHUNK_BYTES]
        digest = sha256(chunk).hexdigest()
        hashes.append(digest)
        chunks[digest] = chunk
    return ChunkSet(tuple(hashes), chunks, len(data))


@lru_cache(maxsize=1)
def _zstandard():
    try:
        import zstandard
    except (ImportError, OSError):
        return None
    return zstandard


def negotiate_share_encoding(accept_encoding: str, requested: str | None = None) -> str:
    if requested in ("identity", "gzip"):
        return requested
    if requested == "zstd" and _zstandard() is not None:
        return "zstd"
    qualities = {}
    for item in accept_encoding.lower().split(","):
        coding, *params = item.split(";")
        quality = 1.0
        for param in params:
            name, _, value = param.partition("=")
            if name.strip() == "q":
                try:
                    quality = float(value)
                except ValueError:
                    quality = 0.0
        qualities[coding.strip()] = quality
    for coding in ("zstd", "gzip"):
        quality = qualities.get(coding, qualities.get("*", 0.0))
        if 0 < quality <= 1 and (coding != "zstd" or _zstandard() is not None):
            return coding
    return "identity"


def build_share_chunk_response(request: Request, digest: str, data: bytes, encoding: str) -> Response:
    if encoding == "zstd":
        data = _zstandard().ZstdCompressor().compress(data)
    elif encoding == "gzip":
        data = gzip.compress(data, compresslevel=5, mtime=0)
    representation = digest if encoding == "identity" else f"{digest}-{encoding}"
    response = build_blob_response(
        request, representation, memory_bytes=data, head_only=request.method == "HEAD",
    )
    response.headers["Vary"] = _VARY
    if response.status_code in (200, 206):
        response.headers["Cache-Control"] = SHARE_BUNDLE_IMMUTABLE
        if encoding in ("gzip", "zstd"):
            response.headers["Content-Encoding"] = encoding
        # Preserve this cache policy through the share privacy middleware.
        request.state.share_bundle_immutable = True
    return response


@dataclass(frozen=True, slots=True)
class _Checkpoint:
    cursor: int
    docs_version: int
    documents: dict[str, dict]
    snapshot: ChunkSet
    created_at: float

    @property
    def size(self) -> int:
        return self.snapshot.size


@dataclass(frozen=True, slots=True)
class _Publication:
    checkpoint: _Checkpoint
    cursor: int
    ops: ChunkSet
    created_at: float

    @property
    def size(self) -> int:
        return self.checkpoint.size + self.ops.size

    def manifest(self, share: dict, encoding: str) -> dict:
        snapshot = self.checkpoint.snapshot
        return {
            "shareId": share["id"],
            "workspaceId": share["workspace_id"],
            "cursor": self.cursor,
            "snapshotChunks": snapshot.hashes,
            "opChunks": self.ops.hashes,
            "snapshotBytes": snapshot.size,
            "opBytes": self.ops.size,
            "encoding": encoding,
            "chunkBytes": SHARE_BUNDLE_CHUNK_BYTES,
            "createdAt": int(self.created_at * 1000),
        }


def _share_key(share: dict) -> tuple:
    return tuple(share[field] for field in (
        "id", "token_hash", "permission", "allow_math_ocr", "password_hash", "expires_at",
    ))


def _remember(entries: OrderedDict, key: tuple, entry) -> None:
    entries[key] = entry
    entries.move_to_end(key)
    size = sum(item.size for item in entries.values())
    while len(entries) > SHARE_BUNDLE_CACHE_ENTRIES or size > SHARE_BUNDLE_CACHE_BYTES:
        _, discarded = entries.popitem(last=False)
        size -= discarded.size


class ShareBundleStore:
    """Bound the checkpoints and published manifests retained by one process."""

    def __init__(self, service: ShareService):
        self.service = service
        self._lock = Lock()
        self._build_locks = tuple(Lock() for _ in range(32))
        self._checkpoints: OrderedDict[tuple, _Checkpoint] = OrderedDict()
        self._publications: OrderedDict[tuple, _Publication] = OrderedDict()

    def _checkpoint(self, share: dict, participants: list[dict], basis: WorkspaceScope) -> _Checkpoint:
        key = _share_key(share)
        with self._build_locks[hash(key) % len(self._build_locks)]:
            with self._lock:
                previous = self._checkpoints.get(key)
                if (
                    previous is not None and previous.cursor == basis.cursor and previous.documents == basis.documents
                    and time.time() - previous.created_at < SHARE_BUNDLE_CHECKPOINT_SECONDS
                ):
                    self._checkpoints.move_to_end(key)
                    return previous
            docs_version = self.service.db.documents_version(share["owner"])
            scope = self.service.scope(share, bootstrap=True)
            participants = [
                {**peer, "availableBlobs": [digest for digest in peer["availableBlobs"] if digest in scope.blob_hashes]}
                for peer in participants
            ]
            snapshot = split_share_bundle(_json_bytes(build_workspace_bootstrap(scope, share, participants)))
            if snapshot.size > SHARE_BUNDLE_CACHE_BYTES:
                raise HTTPException(503, "Share bundle exceeds the checkpoint cache budget")
            checkpoint = _Checkpoint(scope.cursor, docs_version, scope.documents, snapshot, time.time())
            with self._lock:
                _remember(self._checkpoints, key, checkpoint)
            return checkpoint

    def prewarm(self, share: dict, participants: list[dict]) -> None:
        try:
            with self._lock:
                previous = self._checkpoints.get(_share_key(share))
                if previous is not None and time.time() - previous.created_at < SHARE_BUNDLE_CHECKPOINT_SECONDS:
                    return
            scope = self.service.scope(share, blobs=False, watermark=True)
            self._checkpoint(share, participants, scope)
        except Exception as exc:
            # The info response has already been sent. A later request can use bootstrap.
            _LOGGER.warning("Share bundle prewarm failed (%s)", type(exc).__name__)

    def _tail(self, share: dict, scope: WorkspaceScope, cursor: int) -> bytes | None:
        if cursor == scope.cursor:
            return b""
        db, owner = self.service.db, share["owner"]
        operations, has_more = db.read_operations(owner, cursor, SHARE_BUNDLE_TAIL_LIMIT, max_bytes=SHARE_BUNDLE_TAIL_BYTES)
        if has_more and operations[-1]["cursor"] < scope.cursor:
            return None
        tail = bytearray()
        with db.transaction(consistent_read=True) as run:
            for op in operations:
                if op["cursor"] > scope.cursor:
                    break
                if op["documentId"] not in scope.documents or op["collection"] not in SHARE_ANNOTATIONS:
                    continue
                if not validate_share_operation(db, run, owner, scope, op):
                    # A fresh canonical snapshot also preserves legacy annotation shapes.
                    return None
                tail.extend(_json_bytes(op))
                tail.append(10)  # NDJSON on the wire, including a final newline.
                if len(tail) > SHARE_BUNDLE_TAIL_BYTES:
                    return None
        return bytes(tail)

    def manifest(self, share: dict, since: int, encoding: str, participants: list[dict]) -> dict:
        key = _share_key(share)
        scope = self.service.scope(share, blobs=False, watermark=True)
        with self._lock:
            checkpoint = self._checkpoints.get(key)
            if checkpoint is not None:
                self._checkpoints.move_to_end(key)
        tail = None
        if (
            checkpoint is not None and checkpoint.documents == scope.documents
            and min(since, scope.cursor) <= checkpoint.cursor <= scope.cursor
            and time.time() - checkpoint.created_at < SHARE_BUNDLE_CHECKPOINT_SECONDS
        ):
            publication_key = (key, id(checkpoint), scope.cursor)
            with self._lock:
                previous = self._publications.get(publication_key)
                if previous is not None and time.time() - previous.created_at < SHARE_BUNDLE_PUBLICATION_SECONDS:
                    self._publications.move_to_end(publication_key)
                    return previous.manifest(share, encoding)
            # Tail validation may resolve blob references against the current share.
            tail = self._tail(share, scope, checkpoint.cursor)
        if tail is None or checkpoint.size + len(tail) > SHARE_BUNDLE_CACHE_BYTES:
            checkpoint = self._checkpoint(share, participants, scope)
            through, tail = checkpoint.cursor, b""
        else:
            through = scope.cursor
        publication = _Publication(checkpoint, through, split_share_bundle(tail), time.time())
        with self._lock:
            _remember(self._publications, (key, id(checkpoint), through), publication)
        return publication.manifest(share, encoding)

    def chunk(self, share: dict, digest: str) -> bytes:
        if not SHA256_RE.fullmatch(digest):
            raise HTTPException(404, "Share chunk not found")
        key = _share_key(share)
        now = time.time()
        # Match an issued manifest, and confirm its documents still belong to the share.
        with self._lock:
            matches = [
                publication for (share_key, _, _), publication in reversed(self._publications.items())
                if share_key == key and now - publication.created_at < SHARE_BUNDLE_PUBLICATION_SECONDS
                and (digest in publication.checkpoint.snapshot.chunks or digest in publication.ops.chunks)
            ]
        if matches:
            docs_version = self.service.db.documents_version(share["owner"])
            documents = None
            for publication in matches:
                unchanged = publication.checkpoint.docs_version == docs_version
                if not unchanged and documents is None:
                    documents = self.service.scope(share, blobs=False).documents.keys()
                if unchanged or publication.checkpoint.documents.keys() <= documents:
                    return publication.checkpoint.snapshot.chunks.get(digest) or publication.ops.chunks[digest]
        raise HTTPException(404, "Share chunk not found")
