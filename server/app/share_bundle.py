"""Prebuild share checkpoints and publish share-scoped, content-addressed chunks."""

from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass
from functools import lru_cache
from hashlib import sha256
import gzip
import json
import logging
import os
from threading import Lock
import time

from fastapi import HTTPException, Request, Response
from starlette.concurrency import run_in_threadpool

from .blob_transfer import SHA256_RE, build_blob_response
from .stroke_codec import compact_stroke_value
from .collab_canvas import canvas_authorship, canvas_privacy
from .db import SHARE_ANNOTATIONS
from .share_rooms import (
    SHARE_SESSION_HEADER, ShareService, WorkspaceScope, _bootstrap_share, build_workspace_bootstrap,
    validate_share_operation,
)
from .storage import (
    MediaStorage, PresignedDownload, S3CompatibleStorage, is_remote_storage, primary_storage,
    share_bundle_chunk_key, share_bundle_manifest_key,
)


SHARE_BUNDLE_CHUNK_BYTES = 1024 * 1024
SHARE_BUNDLE_CHECKPOINT_SECONDS = 5 * 60
SHARE_BUNDLE_PUBLICATION_SECONDS = 15 * 60
def _positive_int_env(name: str, default: int) -> int:
    try:
        value = int(os.environ.get(name, ""))
    except (TypeError, ValueError):
        return default
    return value if value > 0 else default


SHARE_BUNDLE_CACHE_BYTES = _positive_int_env("INKOS_SHARE_BUNDLE_CACHE_BYTES", 128 * 1024 * 1024)
SHARE_BUNDLE_MAX_RAW_BYTES = _positive_int_env("INKOS_SHARE_BUNDLE_MAX_RAW_BYTES", 512 * 1024 * 1024)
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
    raw_size: int
    compressed_size: int
    offloaded: bool = False

    @property
    def size(self) -> int:
        """Compressed bytes retained in memory, for cache accounting."""
        return self.compressed_size

    def has_chunk(self, digest: str) -> bool:
        return digest in self.chunks or (self.offloaded and digest in self.hashes)


def split_share_bundle(data: bytes) -> ChunkSet:
    hashes = []
    chunks = {}
    raw_size = 0
    compressed_size = 0
    for start in range(0, len(data), SHARE_BUNDLE_CHUNK_BYTES):
        chunk = data[start:start + SHARE_BUNDLE_CHUNK_BYTES]
        digest = sha256(chunk).hexdigest()
        compressed = gzip.compress(chunk, compresslevel=5, mtime=0)
        hashes.append(digest)
        chunks[digest] = compressed
        raw_size += len(chunk)
        compressed_size += len(compressed)
    return ChunkSet(tuple(hashes), chunks, raw_size, compressed_size)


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


def build_share_chunk_response(request: Request, digest: str, data: bytes, encoding: str, *, private=False,
                               compressed_gzip=False) -> Response:
    if encoding == "zstd":
        if compressed_gzip:
            data = gzip.decompress(data)
        data = _zstandard().ZstdCompressor().compress(data)
    elif encoding == "gzip":
        if not compressed_gzip:
            data = gzip.compress(data, compresslevel=5, mtime=0)
    elif compressed_gzip:
        data = gzip.decompress(data)
    representation = digest if encoding == "identity" else f"{digest}-{encoding}"
    response = build_blob_response(
        request, representation, memory_bytes=data, head_only=request.method == "HEAD",
    )
    response.headers["Vary"] = _VARY
    if response.status_code in (200, 206):
        response.headers["Cache-Control"] = "private, no-store" if private else SHARE_BUNDLE_IMMUTABLE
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
    privacy: tuple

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
            "snapshotBytes": snapshot.raw_size,
            "opBytes": self.ops.raw_size,
            "encoding": encoding,
            "chunkBytes": SHARE_BUNDLE_CHUNK_BYTES,
            "createdAt": int(self.created_at * 1000),
        }


@dataclass(frozen=True, slots=True)
class _SkeletonPublication:
    manifest: dict
    blob_hashes: set[str]
    cursor: int
    docs_version: int
    documents: dict[str, dict]
    privacy: tuple
    chunks: dict[str, bytes]
    created_at: float
    size: int
    offloaded_chunks: frozenset[str] = frozenset()

    def has_chunk(self, digest: str) -> bool:
        return digest in self.chunks or digest in self.offloaded_chunks


def _active_target(workspace: dict, documents: dict[str, dict], target_ids: set[str]) -> str | None:
    """Choose the most recently focused canvas when metadata exposes one."""
    reading_state = workspace.get("readingState")
    if isinstance(reading_state, dict):
        for field in ("activeTargetId", "targetId", "focusTarget"):
            target_id = reading_state.get(field)
            if isinstance(target_id, str) and target_id in target_ids:
                return target_id
    for field in ("activeTargetId", "focusTarget"):
        target_id = workspace.get(field)
        if isinstance(target_id, str) and target_id in target_ids:
            return target_id

    def active_dock_tab(node):
        if not isinstance(node, dict):
            return None
        if node.get("type") == "group":
            active_id = node.get("activeTabId")
            return next(
                (tab for tab in node.get("tabs", ()) if isinstance(tab, dict) and tab.get("id") == active_id), None,
            )
        for child in node.get("children", ()):
            tab = active_dock_tab(child)
            if tab is not None:
                return tab
        return None

    tab = active_dock_tab(workspace.get("dockRoot"))
    if tab is not None:
        doc_id = tab.get("docId") or tab.get("resourceId")
        document = documents.get(doc_id) if isinstance(doc_id, str) else None
        if document is not None and tab.get("kind") in {"pdf", "docx"}:
            page = tab.get("pinnedPageNumber") or tab.get("pinnedPage")
            if not isinstance(page, int) or isinstance(page, bool) or page < 1:
                page = document.get("readingState", {}).get("page", 1)
            if not isinstance(page, int) or isinstance(page, bool) or page < 1:
                page = 1
            return f"{tab['kind']}-page:{doc_id}:{page}"
        if tab.get("kind") == "canvas":
            return f"board:{workspace['id']}"

    active_doc = None
    if isinstance(reading_state, dict):
        active_doc = reading_state.get("docId") or reading_state.get("documentId")
    active_doc = active_doc if isinstance(active_doc, str) and active_doc in documents else None
    pdf_docs = [doc for doc in documents.values() if doc.get("kind") == "pdf"]
    selected = next((doc for doc in pdf_docs if doc.get("id") == active_doc), None)
    selected = selected or (pdf_docs[0] if pdf_docs else None)
    if selected:
        page = selected.get("readingState", {}).get("page", 1)
        return f"pdf-page:{selected['id']}:{page if isinstance(page, int) and page > 0 else 1}"
    board_target = f"board:{workspace['id']}"
    if board_target in target_ids or not target_ids:
        return board_target
    return sorted(target_ids)[0]


def _share_key(share: dict, viewer=None) -> tuple:
    return tuple(share.get(field) for field in (
        "id", "token_hash", "permission", "allow_math_ocr", "password_hash", "expires_at",
        "link_access", "allow_fork_export", "protect_owner_layer",
    )) + (viewer,)


def _privacy_key(scope):
    return tuple(sorted(scope.privacy.private_layers.items())), tuple(sorted(scope.privacy.private_entities.items()))


def _remember(entries: OrderedDict, key: tuple, entry) -> None:
    entries[key] = entry
    entries.move_to_end(key)
    size = sum(item.size for item in entries.values())
    while len(entries) > SHARE_BUNDLE_CACHE_ENTRIES or size > SHARE_BUNDLE_CACHE_BYTES:
        _, discarded = entries.popitem(last=False)
        size -= discarded.size


def _put_immutable(store: MediaStorage, key: str, data: bytes, content_type: str = "application/octet-stream") -> None:
    try:
        store.put_bytes(key, data, content_type=content_type, forbid_overwrite=True)
    except FileExistsError:
        pass


def _skeleton_version_hash(share_key: tuple, cursor: int, docs_version: int, documents: dict, privacy: tuple) -> str:
    payload = [
        list(share_key),
        cursor,
        docs_version,
        sorted(documents.items()),
        [list(item) for item in privacy],
    ]
    return sha256(_json_bytes(payload)).hexdigest()


class ShareBundleStore:
    """Bound the checkpoints and published manifests retained by one process."""

    def __init__(self, service: ShareService, media_storage: MediaStorage | None = None):
        self.service = service
        self.media_storage = media_storage
        self._remote = primary_storage(media_storage) if is_remote_storage(media_storage) else None
        self._lock = Lock()
        self._build_locks = tuple(Lock() for _ in range(32))
        self._checkpoints: OrderedDict[tuple, _Checkpoint] = OrderedDict()
        self._publications: OrderedDict[tuple, _Publication] = OrderedDict()
        self._skeletons: OrderedDict[tuple, _SkeletonPublication] = OrderedDict()

    def _offload_chunk_set(self, share_id: str, chunk_set: ChunkSet) -> ChunkSet:
        if self._remote is None:
            return chunk_set
        for digest, data in chunk_set.chunks.items():
            _put_immutable(self._remote, share_bundle_chunk_key(share_id, digest, "gzip"), data)
        return ChunkSet(chunk_set.hashes, {}, chunk_set.raw_size, 0, offloaded=True)

    def _build_skeleton(self, share: dict, scope: WorkspaceScope, docs_version: int) -> _SkeletonPublication:
        """Build target-first chunks and the share manifest's workspace data."""
        collections = {name: [] for name in ("strokes", "notes", "clips", "images", "docRefs", "pageFrames")}
        grouped: dict[str, dict[str, list[dict]]] = {}
        entity_count = 0
        for collection in collections:
            for value in scope.annotations.get(collection, ()):
                if not isinstance(value, dict):
                    continue
                target_id = value.get("targetId")
                if not isinstance(target_id, str) or not target_id:
                    target_id = f"board:{scope.workspace['id']}"
                target = grouped.setdefault(target_id, {name: [] for name in collections})
                target[collection].append(compact_stroke_value(value) if collection == "strokes" else value)
                entity_count += 1

        initial_target = _active_target(scope.workspace, scope.documents, set(grouped))
        if initial_target is not None and initial_target not in grouped:
            grouped[initial_target] = {name: [] for name in collections}
        ordered_targets = sorted(grouped)
        if initial_target in grouped:
            ordered_targets.remove(initial_target)
            ordered_targets.insert(0, initial_target)

        target_entries = []
        chunk_data: dict[str, bytes] = {}
        for target_id in ordered_targets:
            raw = _json_bytes({"targetId": target_id, **grouped[target_id]})
            chunks = split_share_bundle(raw)
            chunk_data.update(chunks.chunks)
            target_entries.append({
                "targetId": target_id,
                "chunks": list(chunks.hashes),
                "bytes": chunks.raw_size,
                "entityCount": sum(len(items) for items in grouped[target_id].values()),
            })

        meta = {
            "spatialLinks": scope.annotations.get("spatialLinks", []),
            "versions": scope.versions,
            "blobHashes": sorted(scope.blob_hashes),
        }
        meta_chunks = split_share_bundle(_json_bytes(meta))
        chunk_data.update(meta_chunks.chunks)
        current_time = time.time()
        manifest = {
            "cursor": scope.cursor,
            "workspace": scope.workspace,
            "documents": list(scope.documents.values()),
            "allowedResourceIds": None,
            "blobHashes": meta["blobHashes"],
            "initialTargetId": initial_target,
            "totalEntities": entity_count + len(meta["spatialLinks"]),
            "bundle": {
                "shareId": share["id"],
                "workspaceId": share["workspace_id"],
                "cursor": scope.cursor,
                "encoding": "gzip",
                "chunkBytes": SHARE_BUNDLE_CHUNK_BYTES,
                "createdAt": int(current_time * 1000),
                "targets": target_entries,
                "metaChunks": list(meta_chunks.hashes),
                "metaBytes": meta_chunks.raw_size,
                "opChunks": [],
                "opBytes": 0,
            },
        }
        return _SkeletonPublication(
            manifest=manifest,
            blob_hashes=scope.blob_hashes,
            cursor=scope.cursor,
            docs_version=docs_version,
            documents=scope.documents,
            privacy=_privacy_key(scope),
            chunks=chunk_data,
            created_at=current_time,
            size=sum(len(chunk) for chunk in chunk_data.values()),
        )

    def _get_or_build_skeleton(self, share: dict, viewer=None) -> _SkeletonPublication:
        key = _share_key(share, viewer)
        with self._build_locks[hash(key) % len(self._build_locks)]:
            docs_version = self.service.db.documents_version(share["owner"])
            basis = self.service.scope(share, blobs=False, watermark=True, viewer=viewer)
            privacy = _privacy_key(basis)
            now = time.time()
            with self._lock:
                for skeleton_key, previous in reversed(self._skeletons.items()):
                    if (
                        skeleton_key[0] == key and previous.cursor == basis.cursor
                        and previous.docs_version == docs_version and previous.documents == basis.documents
                        and previous.privacy == privacy and now - previous.created_at < SHARE_BUNDLE_CHECKPOINT_SECONDS
                    ):
                        self._skeletons.move_to_end(skeleton_key)
                        return previous

            version_hash = None
            if self._remote is not None:
                version_hash = _skeleton_version_hash(key, basis.cursor, docs_version, basis.documents, privacy)
                manifest_key = share_bundle_manifest_key(share["id"], "skeleton", version_hash)
                cached_bytes = self._remote.get_bytes(manifest_key)
                if cached_bytes is not None:
                    try:
                        cached = json.loads(cached_bytes.decode("utf-8"))
                        publication = _SkeletonPublication(
                            manifest=cached["manifest"],
                            blob_hashes=set(cached["blobHashes"]),
                            cursor=basis.cursor,
                            docs_version=docs_version,
                            documents=basis.documents,
                            privacy=privacy,
                            chunks={},
                            created_at=now,
                            size=len(cached_bytes),
                            offloaded_chunks=frozenset(cached["chunkHashes"]),
                        )
                    except (KeyError, TypeError, ValueError):
                        publication = None
                    if publication is not None:
                        with self._lock:
                            _remember(self._skeletons, (key, publication.cursor, publication.created_at), publication)
                        return publication

            scope = self.service.scope(share, bootstrap=True, viewer=viewer)
            publication = self._build_skeleton(share, scope, docs_version)
            if self._remote is not None:
                for digest, data in publication.chunks.items():
                    _put_immutable(self._remote, share_bundle_chunk_key(share["id"], digest, "gzip"), data)
                chunk_hashes = frozenset(publication.chunks)
                cached_payload = _json_bytes({
                    "manifest": publication.manifest,
                    "blobHashes": sorted(publication.blob_hashes),
                    "chunkHashes": sorted(chunk_hashes),
                })
                final_version = _skeleton_version_hash(
                    key, publication.cursor, docs_version, publication.documents, publication.privacy,
                )
                _put_immutable(
                    self._remote,
                    share_bundle_manifest_key(share["id"], "skeleton", final_version),
                    cached_payload,
                    "application/json",
                )
                publication = _SkeletonPublication(
                    manifest=publication.manifest,
                    blob_hashes=publication.blob_hashes,
                    cursor=publication.cursor,
                    docs_version=publication.docs_version,
                    documents=publication.documents,
                    privacy=publication.privacy,
                    chunks={},
                    created_at=publication.created_at,
                    size=len(cached_payload),
                    offloaded_chunks=chunk_hashes,
                )
            elif publication.size > SHARE_BUNDLE_CACHE_BYTES:
                raise HTTPException(503, "Share skeleton exceeds the chunk cache budget")
            with self._lock:
                # Keep earlier publications available to clients still loading their chunks.
                _remember(self._skeletons, (key, publication.cursor, publication.created_at), publication)
            return publication

    async def get_or_build_skeleton(
        self, share: dict, participants_fn: Callable[[set[str]], list[dict]], role=None, viewer=None,
    ) -> dict:
        publication = await run_in_threadpool(self._get_or_build_skeleton, share, viewer)
        participants = participants_fn(publication.blob_hashes)
        return {
            "share": _bootstrap_share(share, participants, role),
            **publication.manifest,
            "participants": participants,
        }

    def _checkpoint(self, share: dict, participants: list[dict], basis: WorkspaceScope, viewer=None) -> _Checkpoint:
        key = _share_key(share, viewer)
        with self._build_locks[hash(key) % len(self._build_locks)]:
            with self._lock:
                previous = self._checkpoints.get(key)
                if (
                    previous is not None and previous.cursor == basis.cursor and previous.documents == basis.documents
                    and previous.privacy == _privacy_key(basis)
                    and time.time() - previous.created_at < SHARE_BUNDLE_CHECKPOINT_SECONDS
                ):
                    self._checkpoints.move_to_end(key)
                    return previous
            docs_version = self.service.db.documents_version(share["owner"])
            scope = self.service.scope(share, bootstrap=True, **({"viewer": viewer} if viewer else {}))
            participants = [
                {**peer, "availableBlobs": [digest for digest in peer["availableBlobs"] if digest in scope.blob_hashes]}
                for peer in participants
            ]
            snapshot = split_share_bundle(_json_bytes(build_workspace_bootstrap(scope, share, participants)))
            if (snapshot.raw_size > SHARE_BUNDLE_MAX_RAW_BYTES
                    or (self._remote is None and snapshot.compressed_size > SHARE_BUNDLE_CACHE_BYTES)):
                raise HTTPException(503, "Share bundle exceeds the checkpoint cache budget")
            snapshot = self._offload_chunk_set(share["id"], snapshot)
            checkpoint = _Checkpoint(scope.cursor, docs_version, scope.documents, snapshot, time.time(), _privacy_key(scope))
            with self._lock:
                _remember(self._checkpoints, key, checkpoint)
            return checkpoint

    def prewarm(self, share: dict, viewer=None) -> None:
        try:
            self._get_or_build_skeleton(share, viewer)
        except Exception as exc:
            # The info response has already been sent. A later request can use bootstrap.
            _LOGGER.warning("Share bundle prewarm failed (%s)", type(exc).__name__)

    def _tail(self, share: dict, scope: WorkspaceScope, cursor: int, viewer=None) -> bytes | None:
        if cursor == scope.cursor:
            return b""
        db, owner = self.service.db, share["owner"]
        namespace = share["workspace_id"] if db.get_acl_node("workspace", share["workspace_id"]) else None
        operations, has_more = db.read_operations(owner, cursor, SHARE_BUNDLE_TAIL_LIMIT, max_bytes=SHARE_BUNDLE_TAIL_BYTES,
                                                 namespace_id=namespace)
        if has_more and operations[-1]["cursor"] < scope.cursor:
            return None
        tail = bytearray()
        with db.transaction(consistent_read=True) as run:
            privacy = canvas_privacy(db, run, owner, share["workspace_id"])
            if share.get("link_access") is not None:
                operations = canvas_authorship(db, run, owner, share["workspace_id"], operations)
            for op in operations:
                if op["cursor"] > scope.cursor:
                    break
                if op["documentId"] not in scope.documents or op["collection"] not in SHARE_ANNOTATIONS:
                    continue
                op = privacy.filter_op(op, viewer)
                if op is None:
                    continue
                actor = op.get("authorUserId") if share.get("link_access") is not None else None
                if not validate_share_operation(db, run, owner, scope, op, actor=actor):
                    # A fresh canonical snapshot also preserves legacy annotation shapes.
                    return None
                tail.extend(_json_bytes(op))
                tail.append(10)  # NDJSON on the wire, including a final newline.
                if len(tail) > SHARE_BUNDLE_TAIL_BYTES:
                    return None
        return bytes(tail)

    def manifest(self, share: dict, since: int, encoding: str, participants: list[dict], viewer=None) -> dict:
        key = _share_key(share, viewer)
        scope = self.service.scope(share, blobs=False, watermark=True, **({"viewer": viewer} if viewer else {}))
        with self._lock:
            checkpoint = self._checkpoints.get(key)
            if checkpoint is not None:
                self._checkpoints.move_to_end(key)
        if checkpoint is not None and (
            checkpoint.snapshot.raw_size > SHARE_BUNDLE_MAX_RAW_BYTES
            or checkpoint.snapshot.compressed_size > SHARE_BUNDLE_CACHE_BYTES
        ):
            raise HTTPException(503, "Share bundle exceeds the checkpoint cache budget")
        tail = None
        if (
            checkpoint is not None and checkpoint.documents == scope.documents
            and checkpoint.privacy == _privacy_key(scope)
            and min(since, scope.cursor) <= checkpoint.cursor <= scope.cursor
            and time.time() - checkpoint.created_at < SHARE_BUNDLE_CHECKPOINT_SECONDS
        ):
            publication_key = (key, id(checkpoint), scope.cursor)
            with self._lock:
                previous = self._publications.get(publication_key)
                if previous is not None and time.time() - previous.created_at < SHARE_BUNDLE_PUBLICATION_SECONDS:
                    if (previous.checkpoint.snapshot.raw_size > SHARE_BUNDLE_MAX_RAW_BYTES
                            or previous.ops.raw_size > SHARE_BUNDLE_MAX_RAW_BYTES
                            or previous.size > SHARE_BUNDLE_CACHE_BYTES):
                        raise HTTPException(503, "Share bundle exceeds the checkpoint cache budget")
                    self._publications.move_to_end(publication_key)
                    return previous.manifest(share, encoding)
            # Tail validation may resolve blob references against the current share.
            tail = self._tail(share, scope, checkpoint.cursor, viewer)
        if (tail is None or len(tail) > SHARE_BUNDLE_MAX_RAW_BYTES
                or checkpoint.snapshot.raw_size > SHARE_BUNDLE_MAX_RAW_BYTES
                or checkpoint.snapshot.compressed_size > SHARE_BUNDLE_CACHE_BYTES
                or checkpoint.snapshot.compressed_size + len(tail) > SHARE_BUNDLE_CACHE_BYTES):
            checkpoint = self._checkpoint(share, participants, scope, viewer)
            through, tail = checkpoint.cursor, b""
        else:
            through = scope.cursor
        ops_chunks = self._offload_chunk_set(share["id"], split_share_bundle(tail))
        publication = _Publication(checkpoint, through, ops_chunks, time.time())
        if (checkpoint.snapshot.raw_size > SHARE_BUNDLE_MAX_RAW_BYTES
                or publication.ops.raw_size > SHARE_BUNDLE_MAX_RAW_BYTES
                or publication.size > SHARE_BUNDLE_CACHE_BYTES):
            raise HTTPException(503, "Share bundle exceeds the checkpoint cache budget")
        with self._lock:
            _remember(self._publications, (key, id(checkpoint), through), publication)
        return publication.manifest(share, encoding)

    def _authorize_chunk(self, share: dict, digest: str, viewer=None) -> bytes | None:
        if not SHA256_RE.fullmatch(digest):
            raise HTTPException(404, "Share chunk not found")
        key = _share_key(share, viewer)
        now = time.time()
        # Match an issued manifest, and confirm its documents still belong to the share.
        with self._lock:
            matches = [
                publication for (share_key, _, _), publication in reversed(self._publications.items())
                if share_key == key and now - publication.created_at < SHARE_BUNDLE_PUBLICATION_SECONDS
                and (publication.checkpoint.snapshot.has_chunk(digest) or publication.ops.has_chunk(digest))
            ]
            skeletons = [
                publication for (share_key, _, _), publication in reversed(self._skeletons.items())
                if share_key == key and now - publication.created_at < SHARE_BUNDLE_PUBLICATION_SECONDS
                and publication.has_chunk(digest)
            ]
        if matches:
            docs_version = self.service.db.documents_version(share["owner"])
            scope = None
            for publication in matches:
                unchanged = publication.checkpoint.docs_version == docs_version
                if unchanged and (viewer is None or not any(publication.checkpoint.privacy)):
                    return publication.checkpoint.snapshot.chunks.get(digest) or publication.ops.chunks.get(digest)
                if scope is None:
                    scope = self.service.scope(share, blobs=False, **({"viewer": viewer} if viewer else {}))
                if (publication.checkpoint.privacy == _privacy_key(scope)
                        and publication.checkpoint.documents.keys() <= scope.documents.keys()):
                    return publication.checkpoint.snapshot.chunks.get(digest) or publication.ops.chunks.get(digest)
        if skeletons:
            docs_version = self.service.db.documents_version(share["owner"])
            scope = None
            for publication in skeletons:
                unchanged = publication.docs_version == docs_version
                if unchanged and (viewer is None or not any(publication.privacy)):
                    return publication.chunks.get(digest)
                if scope is None:
                    scope = self.service.scope(share, blobs=False, **({"viewer": viewer} if viewer else {}))
                if (publication.privacy == _privacy_key(scope)
                        and publication.documents.keys() <= scope.documents.keys()):
                    return publication.chunks.get(digest)
        raise HTTPException(404, "Share chunk not found")

    def _chunk(self, share: dict, digest: str, viewer=None) -> bytes:
        memory_gzip = self._authorize_chunk(share, digest, viewer)
        if memory_gzip is not None:
            return memory_gzip
        if self._remote is not None:
            data = self._remote.get_bytes(share_bundle_chunk_key(share["id"], digest, "gzip"))
            if data is not None:
                return data
        raise HTTPException(404, "Share chunk not found")

    def presign_chunk(
        self, share: dict, digest: str, encoding: str, viewer=None, *, ttl: int = 1800,
    ) -> PresignedDownload | None:
        memory_gzip = self._authorize_chunk(share, digest, viewer)
        if self._remote is None:
            return None
        target_key = share_bundle_chunk_key(share["id"], digest, encoding)
        if encoding == "gzip":
            if memory_gzip is not None and self._remote.verify_object(target_key) is None:
                _put_immutable(self._remote, target_key, memory_gzip)
        else:
            if self._remote.verify_object(target_key) is None:
                gz_data = (
                    memory_gzip
                    if memory_gzip is not None
                    else self._remote.get_bytes(share_bundle_chunk_key(share["id"], digest, "gzip"))
                )
                if gz_data is None:
                    raise HTTPException(404, "Share chunk not found")
                raw = gzip.decompress(gz_data)
                encoded = _zstandard().ZstdCompressor().compress(raw) if encoding == "zstd" else raw
                _put_immutable(self._remote, target_key, encoded)
        if isinstance(self._remote, S3CompatibleStorage) and encoding in ("gzip", "zstd"):
            signed = self._remote.presign_download(target_key, ttl=ttl, supports_range=True, content_encoding=encoding)
        else:
            signed = self._remote.presign_download(target_key, ttl=ttl, supports_range=True)
        return signed if signed.direct else None

    def chunk_gzip(self, share: dict, digest: str, viewer=None) -> bytes:
        return self._chunk(share, digest, viewer)

    def chunk(self, share: dict, digest: str, viewer=None) -> bytes:
        return gzip.decompress(self.chunk_gzip(share, digest, viewer))
