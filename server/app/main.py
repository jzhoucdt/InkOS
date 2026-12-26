"""Run from the repository root with python -m server.app."""

import asyncio
import base64
from collections import defaultdict, deque
from collections.abc import Callable
from contextlib import AsyncExitStack, asynccontextmanager
from dataclasses import asdict
from functools import partial
import gzip
import hashlib
import hmac
import json
import logging
import os
from pathlib import Path
import re
import secrets
from shutil import rmtree
import subprocess
import sys
import tempfile
import time
from threading import Lock
from urllib.parse import urlsplit
import zlib
from typing import Annotated, Any, Literal
from uuid import uuid4
from weakref import finalize

import httpx
import orjson
from fastapi import Depends, FastAPI, Header, HTTPException, Path as PathParam, Query, Request, Response, WebSocket
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, model_validator
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool

try:
    from sidecar import ocr_worker
except ModuleNotFoundError as exc:
    if exc.name != "sidecar":
        raise
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from sidecar import ocr_worker

from . import pptx_converter
from .config import API_VERSION, SERVER_VERSION
from .access_guard import (
    AccessError, AccessGuard, AccessTransport, SlidingWindowRateLimiter, configured_max_upload_bytes, raw_user_id,
)
from .auth.captcha import register_captcha_routes
from .auth.oidc import register_oidc_routes
from .api.acl import register_acl_routes
from .api.collab import register_collab_routes
from .collab_canvas import CanvasRuleError, canvas_authorship, canvas_privacy
from .services.acl_service import AclService, PermissionDeniedError, TreeAclService, UserIdentity
from .services.collab_policy import can_fork_export, share_role
from .services.mcp_tokens import register_token_routes, verify_mcp_token
from .services.sync_service import ConflictError, SyncService, resolve_target, target_identity
from .blob_transfer import (
    DEFAULT_UPLOAD_TTL_SECONDS,
    MAX_BLOB_BYTES,
    BlobTransfer,
    ChunkedUploadStore,
    GuardedUploads,
    run_media_gc,
)
from .compute.queue import ComputeJobQueue, build_compute_queue_from_env
from .compute.router import register_compute_routes
from .db import SHARE_ANNOTATIONS, OperationConflictError, SNAPSHOT_COLLECTION, Database, SeatLimitError, SnapshotConflict
from .p2p_signaling import P2PSignalingHub, register_p2p_routes
from .share_rooms import SHARE_SESSION_HEADER, SHARE_TOKEN_HEADER, ShareRoomHub, register_share_routes
from .snapshot_json import CHUNK_SIZE, SnapshotPayload, copy_span, json_members
from .cloud_storage_db import serialized_blob_references
from .snapshot_store import InvalidSnapshotId, SnapshotStore, validate_snapshot_id
from .storage import (
    MediaStorage, backup_key, converted_pdf_key, create_storage, is_remote_storage, thumbnail_key,
    validate_content_md5,
)

Id = Annotated[str, Field(min_length=1, max_length=512)]
Sha256 = Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]


def _configured_blob_cap() -> int:
    if not any(os.getenv(name) for name in (
        "MAX_UPLOAD_BYTES", "INKOS_MAX_FILE_BYTES", "INKOS_DEFAULT_MAX_FILE_BYTES",
    )):
        return MAX_BLOB_BYTES
    return configured_max_upload_bytes()


Timestamp = Annotated[int, Field(ge=0, le=9_007_199_254_740_991)]
Collection = Literal[
    "documents", "folders", "strokes", "notes", "clips", "images", "docRefs", "pageFrames",
    "workspaces", "spatialLinks", "toolPresets", "workspaceSnapshots",
    "settings", "preferences", "sessionState",
]
TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60
MAX_OPERATIONS_PER_BATCH = 500
# 快照可能很大（gzip 9MB 对应原始 45–50MB）；解压上限防压缩炸弹。
MAX_SNAPSHOT_BODY_BYTES = 512 * 1024 * 1024
# Limit queued and active sync writes per owner in this process. The permanent
# oplog has no per-owner consumer acknowledgement that would make it a queue.
MAX_PENDING_OPERATIONS_PER_OWNER = 20_000
logger = logging.getLogger(__name__)


class Credentials(BaseModel):
    username: str = Field(min_length=1, max_length=128)
    password: str = Field(min_length=1, max_length=1024)


class BlobCheck(BaseModel):
    hashes: list[Sha256] = Field(max_length=800)


class BlobUpload(BaseModel):
    sha256: Sha256
    totalSize: int
    chunkSize: int
    contentType: str = "application/octet-stream"


class PresignBlob(BaseModel):
    size: int = Field(ge=0)
    content_type: str = Field(default="application/octet-stream", max_length=255, pattern=r"^[ -~]+$")
    content_md5: str | None = Field(default=None, max_length=64)
    filename: str | None = Field(default=None, max_length=512)
    multipart_threshold: int = Field(default=16 * 1024 * 1024, ge=0)
    supports_unsigned_multipart: bool = False


class BlobUploadUrl(PresignBlob):
    sha256: Sha256


class PresignObject(BaseModel):
    size: int = Field(ge=1)
    content_type: str = Field(default="application/octet-stream", max_length=255, pattern=r"^[ -~]+$")
    content_md5: str | None = Field(default=None, max_length=64)


class UploadedPart(BaseModel):
    part_number: int = Field(ge=1, le=10000)
    etag: str = Field(min_length=1, max_length=512)


class CommitBlob(BaseModel):
    size: int = Field(ge=0)
    session_id: str | None = Field(default=None, min_length=1, max_length=128)
    upload_id: str | None = Field(default=None, max_length=4096)
    parts: list[UploadedPart] = Field(default_factory=list, max_length=10000)


class TrashPurge(BaseModel):
    workspace_ids: list[str] | None = None
    all: bool = False


class PreferencesPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")

    inkos_startup_behavior: Literal["restore_last", "always_bookshelf"] | None = None
    inkos_default_sync_mode: Literal["cloud", "local"] | None = None


class OcrRequest(BaseModel):
    clusterId: str = Field(min_length=1, max_length=256)
    engine: Literal["rapidocr", "pix2text", "rapid-latex-ocr", "auto"] = "rapidocr"
    mode: Literal["auto", "formula", "text"] | None = None
    imageBase64: str = Field(min_length=1, max_length=ocr_worker.MAX_IMAGE_BASE64)
    evaluate: bool | None = None


class MathEvalRequest(BaseModel):
    latex: str = Field(max_length=16384)


class Operation(BaseModel):
    model_config = ConfigDict(extra="allow")

    opId: Id
    documentId: Id
    collection: Collection
    entityId: Id
    action: Literal["put", "delete", "patch"]
    value: dict[str, Any] | None = None
    timestamp: Timestamp
    baseVersion: Timestamp | None = None
    batchId: Id | None = None

    @model_validator(mode="after")
    def validate_value(self):
        if self.action == "put" and (self.value is None or self.value.get("id") != self.entityId):
            raise ValueError("A put operation must contain a value with the same entity ID")
        if self.action == "patch":
            if (self.collection != "strokes" or self.value is None
                    or self.value.get("id") != self.entityId
                    or "points" in self.value or "compactPoints" in self.value):
                raise ValueError("A stroke patch must contain metadata for the same stroke ID")
        if self.action == "delete" and self.value is not None:
            raise ValueError("A delete operation does not accept a value")
        return self


class OperationBatch(BaseModel):
    model_config = ConfigDict(extra="allow")

    operations: list[Operation] = Field(max_length=MAX_OPERATIONS_PER_BATCH)
    sessionState: dict[str, Any] | None = None


class RevertBatchRequest(BaseModel):
    skipModified: bool = True


class Snapshot(BaseModel):
    model_config = ConfigDict(extra="allow")

    id: Id | None = None
    createdAt: Timestamp | None = None
    state: dict[str, Any]


class WorkspaceSnapshot(BaseModel):
    id: str | None = None
    workspaceId: Id
    kind: Literal["auto", "manual", "safety", "bundle"] = "manual"
    label: str = ""
    createdAt: Timestamp | None = None
    summary: dict[str, Any] | None = None
    payload: dict[str, Any]


def millis():
    return time.time_ns() // 1_000_000


def _bootstrap_response(payload, accept_encoding, encoding):
    headers = {"Vary": "Accept-Encoding"}
    if encoding == "gzip" or _accepts_gzip(accept_encoding):
        headers["Content-Encoding"] = "gzip"
        return Response(
            gzip.compress(JSONResponse(payload).body, compresslevel=4, mtime=0),
            media_type="application/json", headers=headers,
        )
    return JSONResponse(payload, headers=headers)


def _accepts_gzip(accept_encoding: str) -> bool:
    qualities = {}
    for entry in accept_encoding.split(","):
        coding, *parameters = entry.strip().lower().split(";")
        quality = 1.0
        for parameter in parameters:
            name, _, value = parameter.strip().partition("=")
            if name.strip() == "q":
                try:
                    quality = float(value)
                except ValueError:
                    quality = 0.0
        qualities[coding.strip()] = quality
    return 0 < qualities.get("gzip", qualities.get("*", 0)) <= 1


def _compact_json_line(value):
    try:
        return orjson.dumps(value, option=orjson.OPT_APPEND_NEWLINE)
    except orjson.JSONEncodeError:
        return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + b"\n"


def password_digest(password, salt):
    return hashlib.scrypt(password.encode(), salt=salt, n=2**14, r=8, p=1)


def token_digest(token):
    return hashlib.sha256(token.encode()).hexdigest()


def recognize_ocr(body: OcrRequest):
    response = {"clusterId": body.clusterId, "engine": body.engine}
    try:
        result = ocr_worker.recognize(body.model_dump(exclude_none=True))
    except (ImportError, FileNotFoundError):
        # The worker may import Pillow before it validates the input.
        try:
            encoded = body.imageBase64.removeprefix("data:image/png;base64,")
            if not base64.b64decode(encoded, validate=True):
                raise ValueError("Empty base64 payload")
        except ValueError as exc:
            raise HTTPException(422, "Invalid OCR image base64") from exc
        response.update(text="", latex=None, available=False, detail="OCR backend dependency not installed")
        if body.evaluate is True:
            response.update(evalStatus="syntax_error", evalError="未识别到可求值的公式")
        return response
    except (ValueError, OSError, SyntaxError) as exc:
        raise HTTPException(422, "Invalid OCR image") from exc
    response.update(text=result["text"], latex=result.get("latex"), available=True)
    if body.evaluate is True:
        response.update(evalStatus=result["evalStatus"], evalError=result["evalError"])
    if "evaluated" in result:
        response["evaluated"] = result["evaluated"]
    return response


async def read_presentation_upload(
    request: Request, filename: str | None, *, limit: int | None = None,
) -> pptx_converter.PresentationUpload:
    if limit is None:
        limit = pptx_converter.max_upload_bytes()
    content_length = request.headers.get("Content-Length")
    too_large = HTTPException(413, "Presentation upload exceeds the size limit")
    if content_length is not None:
        try:
            size = int(content_length)
        except ValueError as exc:
            raise HTTPException(400, "Invalid Content-Length") from exc
        if size < 0:
            raise HTTPException(400, "Invalid Content-Length")
        if size > limit:
            raise too_large

    body = bytearray()
    async for chunk in request.stream():
        if len(chunk) > limit - len(body):
            raise too_large
        body.extend(chunk)
    try:
        return await run_in_threadpool(
            pptx_converter.parse_upload,
            bytes(body),
            content_type=request.headers.get("Content-Type"),
            filename=filename,
            x_filename=request.headers.get("X-Filename"),
            content_disposition=request.headers.get("Content-Disposition"),
        )
    except pptx_converter.UploadError as exc:
        raise HTTPException(422, str(exc)) from exc


def create_app(
    database: Database | None = None,
    *,
    require_auth: bool | None = None,
    resolve_bearer: Callable[[str], str | None] | None = None,
    ocr_secret: str | None = None,
    compute_queue: ComputeJobQueue | None = None,
    pptx_transport: httpx.AsyncBaseTransport | None = None,
    oidc_transport: httpx.BaseTransport | None = None,
    lifeos_id_transport: httpx.BaseTransport | None = None,
    access_transport: AccessTransport | None = None,
    baidu_transport: httpx.AsyncBaseTransport | httpx.BaseTransport | None = None,
    webdav_transport: httpx.AsyncBaseTransport | httpx.BaseTransport | None = None,
    access_cache_ttl_seconds: float | None = None,
    internal_service_token: str | None = None,
    member_lookup: Callable[[str], Any] | None = None,
    sso_cookie_name: str | None = None,
    ocr_clock: Callable[[], float] = time.monotonic,
    blob_dir: Path | None = None,
    media_storage: MediaStorage | None = None,
    snapshot_dir: Path | str | None = None,
    upload_ttl_seconds: float | None = None,
    p2p_hub: P2PSignalingHub | None = None,
    acl_service: AclService | None = None,
    sync_service_class=SyncService,
    room_hub_class=ShareRoomHub,
) -> FastAPI:
    db = database or getattr(acl_service, "db", None) or Database(snapshot_dir=snapshot_dir)
    acl = acl_service if acl_service is not None else TreeAclService(db, allow_unregistered=True)
    hub = room_hub_class()
    mcp_app = None
    mcp_session_manager = None
    try:
        from mcp.ink_mcp_http import create_mounted_mcp_app

        mcp_app = create_mounted_mcp_app(
            share_room_hub=hub, token_verifier=lambda raw_token: verify_mcp_token(raw_token, db, acl),
        )
        mcp_session_manager = mcp_app.state.session_manager
    except ImportError as exc:
        logger.warning("MCP HTTP support is unavailable because optional MCP dependencies could not be imported: %s", exc)
    sync = sync_service_class(db, acl, hub)
    if database is not None and snapshot_dir is not None:
        db.snapshot_store = SnapshotStore(snapshot_dir)
    temporary_blobs = False
    if blob_dir is None:
        configured_blob_dir = os.environ.get("INKOS_BLOB_DIR")
        if configured_blob_dir:
            blob_dir = Path(configured_blob_dir)
        elif db.postgres:
            blob_dir = Path(__file__).resolve().parents[1] / ".data" / "blobs"
        elif db.memory:
            blob_dir = Path(tempfile.mkdtemp(prefix="inkos-blobs-"))
            temporary_blobs = True
        else:
            blob_dir = Path(db.path).parent / "blobs"
    blob_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    db.blob_dir = blob_dir
    storage = media_storage or create_storage(blob_dir, db.snapshot_store.root)
    db.snapshot_store.media = storage
    blobs = BlobTransfer(db, storage, blob_dir)
    upload_store = ChunkedUploadStore(
        blob_dir / ".uploads",
        max_blob_bytes=_configured_blob_cap(),
        ttl_seconds=DEFAULT_UPLOAD_TTL_SECONDS if upload_ttl_seconds is None else upload_ttl_seconds,
    )
    if internal_service_token is None:
        internal_service_token = os.getenv("INTERNAL_SERVICE_TOKEN", "").strip()
    access_guard = AccessGuard(db, internal_token=internal_service_token, transport=access_transport,
                               ttl_seconds=access_cache_ttl_seconds)
    uploads = GuardedUploads(db, access_guard, upload_store, blob_dir)
    ocr_limiter = SlidingWindowRateLimiter(clock=ocr_clock)
    ocr_owner_exempt = os.getenv("INKOS_OCR_OWNER_EXEMPT", "true").lower() in {"1", "true", "yes"}
    collect = partial(
        run_media_gc, db, blobs,
        grace_hours=float(os.getenv("INKOS_MEDIA_GC_GRACE_HOURS", "24")),
        trash_retention_days=int(os.getenv("INKOS_TRASH_RETENTION_DAYS", "30")),
    )
    ocr_lock = asyncio.Lock()
    compute_queue = compute_queue or build_compute_queue_from_env()
    pptx_lock = asyncio.Lock()
    pending_operations: dict[str, int] = {}
    if require_auth is None:
        require_auth = os.environ.get("INKOS_REQUIRE_AUTH", "").lower() in {"1", "true", "yes"}
    if os.getenv("HOST", "127.0.0.1").strip().lower() not in {"127.0.0.1", "localhost", "::1"} and not require_auth:
        logger.warning("Security warning: server is listening beyond localhost while INKOS_REQUIRE_AUTH is disabled")
    if ocr_secret is None:
        ocr_secret = os.environ.get("INKOS_OCR_SECRET", "").strip()
    allowed_origins = [
        origin.strip()
        for origin in os.environ.get(
            "INKOS_ALLOWED_ORIGINS",
            "http://tauri.localhost,https://tauri.localhost,tauri://localhost,"
            "http://localhost:5173,http://127.0.0.1:5173",
        ).split(",")
        if origin.strip()
    ]

    async def collect_media(stop):
        while not stop.is_set():
            try:
                await asyncio.wait_for(stop.wait(), timeout=3600)
            except asyncio.TimeoutError:
                try:
                    await run_in_threadpool(collect)
                    await run_in_threadpool(upload_store.cleanup_expired)
                except Exception as exc:
                    logger.warning("Media cleanup failed: %s", type(exc).__name__)

    async def watch_mcp_writes(stop):
        while not stop.is_set():
            try:
                await asyncio.wait_for(stop.wait(), timeout=0.5)
            except asyncio.TimeoutError:
                try:
                    await share_service.catch_up_external_mcp()
                except Exception as exc:
                    logger.warning("MCP room catch-up failed: %s", type(exc).__name__)

    @asynccontextmanager
    async def lifespan(_app):
        try:
            blob_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
            db.initialize()
            share_service.event_loop = asyncio.get_running_loop()
            if os.environ.get("INKOS_OCR_PREWARM", "").lower() in {"1", "true", "yes"}:
                try:
                    await run_in_threadpool(ocr_worker.load_engine, ocr_worker.PRIMARY_FORMULA_ENGINE)
                except Exception as exc:
                    logger.warning("OCR prewarm failed: %s", exc)
            async with AsyncExitStack() as stack:
                if mcp_session_manager is not None:
                    await stack.enter_async_context(mcp_session_manager.run())
                stop = asyncio.Event()
                collector = asyncio.create_task(collect_media(stop))
                watcher = asyncio.create_task(watch_mcp_writes(stop)) if isinstance(hub, ShareRoomHub) else None
                try:
                    yield
                finally:
                    share_service.event_loop = None
                    stop.set()
                    if watcher:
                        await watcher
                    await share_service.shutdown()
                    await compute_queue.close()
                    await collector
        finally:
            db.close()
            if media_storage is None and hasattr(blobs.primary, "close"):
                blobs.primary.close()
            if temporary_blobs and blob_dir.exists():
                rmtree(blob_dir)

    app = FastAPI(title="InkOS Sync", lifespan=lifespan)
    app.state.db = db
    app.state.acl_service = acl
    app.state.sync_service = sync
    app.state.room_hub = hub
    app.state.verify_mcp_token = lambda raw_token: verify_mcp_token(raw_token, db, acl)
    auth_attempts: dict[str, deque[float]] = defaultdict(deque)
    auth_attempts_lock = Lock()

    def check_auth_rate_limit(request: Request) -> None:
        try:
            limit = max(1, int(os.getenv("INKOS_AUTH_RATE_LIMIT", "20")))
        except ValueError:
            limit = 20
        client_ip = request.client.host if request.client else "unknown"
        now = time.monotonic()
        with auth_attempts_lock:
            attempts = auth_attempts[client_ip]
            while attempts and attempts[0] <= now - 60:
                attempts.popleft()
            if len(attempts) >= limit:
                retry_after = max(1, int(attempts[0] + 60 - now + 0.999))
                raise HTTPException(429, {"code": "AUTH_RATE_LIMITED", "detail": "Too many authentication attempts"},
                                    headers={"Retry-After": str(retry_after)})
            attempts.append(now)

    @app.exception_handler(AccessError)
    async def access_error(_request, exc):
        return JSONResponse(exc.body, status_code=exc.status, headers=exc.headers)

    @app.exception_handler(PermissionDeniedError)
    async def permission_denied(request, exc):
        return JSONResponse({"detail": str(exc)}, status_code=403)

    @app.exception_handler(CanvasRuleError)
    async def canvas_rule_error(_request, exc):
        return JSONResponse({"code": exc.code, "detail": str(exc)}, status_code=403)

    @app.exception_handler(ConflictError)
    async def version_conflict(request, exc):
        return JSONResponse({"detail": {
            "code": "conflict", "entityId": exc.entity_id, "yourBase": exc.your_base,
            "currentCursor": exc.current_cursor, "conflictingAuthor": exc.conflicting_author,
        }}, status_code=409)
    if temporary_blobs:
        finalize(app, rmtree, blob_dir, ignore_errors=True)
    app.state.blob_dir = blob_dir
    app.state.compute_queue = compute_queue
    app.state.media_storage = storage
    app.state.snapshot_dir = db.snapshot_store.root
    app.state.upload_store = upload_store
    app.state.run_media_gc = collect
    app.state.access_guard = access_guard
    app.state.receive_guarded_blob = uploads.receive
    app.state.init_chunked_upload = uploads.init
    app.state.put_chunked_upload_part = uploads.put_chunk
    app.state.complete_chunked_upload = uploads.complete
    app.state.p2p_hub = p2p_hub if p2p_hub is not None else P2PSignalingHub()
    app.add_middleware(
        CORSMiddleware,
        allow_origins=allowed_origins,
        allow_origin_regex=r"https?://(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?",
        allow_methods=["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=[
            "Authorization", "Content-Type", "Range", "X-InkOS-OCR-Secret", "X-Filename",
            SHARE_TOKEN_HEADER, SHARE_SESSION_HEADER, "X-Client-Request-Id", "Content-Encoding",
            "X-Requested-With",
        ],
        expose_headers=[
            "X-InkOS-Converter", "X-InkOS-Error-Code", "Content-Disposition", "Accept-Ranges", "Content-Range", "ETag", "Retry-After",
        ],
    )

    def bearer_token(authorization: str | None) -> str | None:
        scheme, _, token = (authorization or "").partition(" ")
        return token if scheme.lower() == "bearer" and 0 < len(token) <= 4096 else None

    def resolve_session(token: str | None) -> str | None:
        if not token or len(token) > 4096:
            return None
        account_id = db.session_owner(token_digest(token), int(time.time()))
        if account_id is None and resolve_bearer is not None:
            return resolve_bearer(token)
        return account_id

    def resolve_explicit_owner(request: Request) -> str | None:
        authorization = request.headers.get("Authorization")
        if authorization is not None:
            return resolve_session(bearer_token(authorization))
        if sso_cookie_name and sso_cookie_name in request.cookies:
            return resolve_session(request.cookies[sso_cookie_name])
        return resolve_session(request.cookies.get("inkos_session"))

    def resolve_request_owner(request: Request) -> str:
        authorization = request.headers.get("Authorization")
        if authorization is None and sso_cookie_name and sso_cookie_name in request.cookies:
            account = resolve_session(request.cookies[sso_cookie_name])
            if account:
                return account
        if authorization is None and SHARE_TOKEN_HEADER in request.headers:
            authorization = ""
        return resolve_owner(authorization)

    async def owner(request: Request) -> str:
        account = await run_in_threadpool(resolve_request_owner, request)
        request.state.account_access = await access_guard.require(account)
        return account

    async def authenticated(request: Request) -> str:
        account = await run_in_threadpool(resolve_explicit_owner, request)
        if account is None:
            raise HTTPException(401, "Authentication required", headers={"WWW-Authenticate": "Bearer"})
        request.state.account_access = await access_guard.require(account)
        return account

    def resolve_owner(authorization: Annotated[str | None, Header()] = None) -> str:
        if authorization is None and not require_auth:
            return "local"
        account = resolve_session(bearer_token(authorization))
        if account:
            return account
        raise HTTPException(401, "A valid bearer token is required", headers={"WWW-Authenticate": "Bearer"})

    app.state.resolve_owner = resolve_owner
    app.state.resolve_request_owner = resolve_request_owner
    app.state.resolve_explicit_owner = resolve_explicit_owner
    app.state.authorize_request = owner

    app.state.allowed_origins = tuple(allowed_origins)

    def _origin(value: str | None) -> str | None:
        if not value or value.strip() == "null":
            return None
        try:
            parsed = urlsplit(value.strip())
            if not parsed.scheme or not parsed.hostname or parsed.username is not None or parsed.password is not None:
                return None
            scheme = parsed.scheme.lower()
            hostname = parsed.hostname.lower()
            port = parsed.port
        except ValueError:
            return None
        default_port = (scheme == "http" and port == 80) or (scheme == "https" and port == 443)
        host = f"[{hostname}]" if ":" in hostname else hostname
        return f"{scheme}://{host}" + (f":{port}" if port is not None and not default_port else "")

    def _trusted_browser_origin(value: str | None, request: Request) -> bool:
        candidate = _origin(value)
        if candidate is None:
            return False
        if candidate == _origin(str(request.base_url)):
            return True
        if candidate in {_origin(origin) for origin in allowed_origins}:
            return True
        return bool(re.fullmatch(r"https?://(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?", candidate))

    @app.middleware("http")
    async def cookie_csrf_protection(request: Request, call_next):
        state_changing = request.method.upper() in {"POST", "PUT", "PATCH", "DELETE"}
        authorization = request.headers.get("authorization", "")
        bearer_authenticated = authorization.partition(" ")[0].lower() == "bearer"
        has_session_cookie = bool(
            request.cookies.get("inkos_session")
            or (sso_cookie_name and request.cookies.get(sso_cookie_name))
        )
        if state_changing and has_session_cookie and not bearer_authenticated:
            if await run_in_threadpool(resolve_explicit_owner, request) is not None:
                origin = request.headers.get("origin")
                referer = request.headers.get("referer")
                fetch_site = request.headers.get("sec-fetch-site", "").strip().lower()
                invalid_origin = origin is not None and not _trusted_browser_origin(origin, request)
                invalid_referer = referer is not None and not _trusted_browser_origin(referer, request)
                cross_site = fetch_site == "cross-site"
                matching_origin = origin is not None and not invalid_origin
                matching_referer = referer is not None and not invalid_referer
                requested_with = bool(request.headers.get("x-requested-with", "").strip())
                fetch_with_header = fetch_site in {"same-origin", "same-site"} and requested_with
                if (invalid_origin or invalid_referer or cross_site
                        or not (matching_origin or matching_referer or fetch_with_header)):
                    return JSONResponse({
                        "code": "CSRF_ORIGIN_MISMATCH",
                        "detail": "Cookie-authenticated request origin is not trusted",
                    }, status_code=403)
        return await call_next(request)

    async def authorize_explicit_request(request: Request) -> None:
        account = await run_in_threadpool(resolve_explicit_owner, request)
        if account is not None:
            await access_guard.require(account)

    app.state.authorize_explicit_request = authorize_explicit_request

    def resolve_ws_owner(websocket: WebSocket) -> str | None:
        account = (
            resolve_session(bearer_token(websocket.headers.get("Authorization")))
            or resolve_session(websocket.query_params.get("token"))
            or resolve_session(websocket.cookies.get("inkos_session"))
            or resolve_session(websocket.cookies.get(sso_cookie_name) if sso_cookie_name else None)
        )
        if account or require_auth or not websocket.url.path.startswith("/api/shares/"):
            return account
        if "Authorization" not in websocket.headers and "token" not in websocket.query_params:
            return "local"
        return None

    async def resolve_share_ws_owner(websocket: WebSocket) -> str | None:
        account = await run_in_threadpool(resolve_ws_owner, websocket)
        if account:
            try:
                websocket.state.account_access = await access_guard.require(account)
            except AccessError as exc:
                raise HTTPException(exc.status, exc.body["detail"]) from exc
        return account

    async def resolve_p2p_ws_owner(websocket: WebSocket) -> str | None:
        authorization = websocket.headers.get("Authorization")
        token = bearer_token(authorization) if authorization is not None else websocket.query_params.get("token")
        account = await run_in_threadpool(resolve_session, token)
        if account:
            try:
                await access_guard.require(account)
            except AccessError:
                return None
        return account

    register_p2p_routes(app, owner, resolve_ws_owner=resolve_p2p_ws_owner)

    def owner_or_share(request: Request, authorize_share: Callable) -> str:
        try:
            account = resolve_request_owner(request)
        except HTTPException:
            if SHARE_TOKEN_HEADER not in request.headers:
                raise
            return authorize_share()["owner"]
        request.state.share_authenticated = False
        return account

    def resolve_ocr_owner(request: Request) -> str:
        return owner_or_share(request, lambda: share_service.authorize_share_ocr(request))

    app.state.resolve_ocr_owner = resolve_ocr_owner

    def require_ocr_secret(
        x_inkos_ocr_secret: Annotated[str | None, Header(alias="X-InkOS-OCR-Secret")] = None,
    ) -> None:
        if ocr_secret and not hmac.compare_digest(
            (x_inkos_ocr_secret or "").encode("utf-8"), ocr_secret.encode("utf-8"),
        ):
            raise HTTPException(403, "Invalid OCR secret")

    async def authorize_ocr(request: Request, *, recognize=True, require_secret=False, allow_internal=False) -> str:
        supplied = request.headers.get("X-InkOS-OCR-Secret")
        has_share = SHARE_TOKEN_HEADER in request.headers
        if require_secret and not has_share:
            require_ocr_secret(supplied)
        if (allow_internal and ocr_secret and not has_share
                and "Authorization" not in request.headers and "inkos_session" not in request.cookies
                and hmac.compare_digest((supplied or "").encode(), ocr_secret.encode())):
            return "local"
        account = await run_in_threadpool(resolve_ocr_owner, request)
        if require_secret and has_share and not request.state.share_authenticated:
            require_ocr_secret(supplied)
        access = await access_guard.require(account, ocr=recognize)
        if recognize and not request.state.share_authenticated and (access.role != "owner" or not ocr_owner_exempt):
            ocr_limiter.check(raw_user_id(account))
        return account

    async def resolve_core_ocr_owner(request: Request) -> str:
        return await authorize_ocr(request, require_secret=True, allow_internal=True)

    async def authorize_compute_job(request: Request) -> str:
        return await authorize_ocr(request, recognize=False, require_secret=True)

    async def authorize_compute_ocr(request: Request) -> str:
        return await authorize_ocr(request, require_secret=True)

    async def authorize_recognition(request: Request) -> str:
        return await authorize_ocr(request, allow_internal=True)

    app.state.authorize_ocr = authorize_recognition
    register_compute_routes(app, compute_queue, authorize_compute_job, owner, require_ocr_secret,
                            authorize_ocr_submission=authorize_compute_ocr)

    def issue_token(account_id):
        token = secrets.token_urlsafe(32)
        now = int(time.time())
        expires_at = now + TOKEN_TTL_SECONDS
        db.put_session(token_digest(token), account_id, expires_at, now)
        return {"access_token": token, "token_type": "bearer", "expires_at": expires_at}

    register_oidc_routes(app, db, issue_token, oidc_transport)
    register_captcha_routes(app, lifeos_id_transport)
    register_acl_routes(app, db, acl, owner)
    register_token_routes(app, db, acl, owner)
    register_collab_routes(app, db, acl, owner, authenticated, access_guard, member_lookup=member_lookup)
    from .integrations.routes import register_integration_routes
    register_integration_routes(app, db, owner, authenticated, access_guard,
                                baidu_transport=baidu_transport, webdav_transport=webdav_transport,
                                sso_cookie_name=sso_cookie_name)

    async def internal_actor(request: Request):
        token = bearer_token(request.headers.get("Authorization"))
        if not token:
            raise HTTPException(401, "Bearer token required")
        account = await run_in_threadpool(resolve_session, token)
        if account:
            await access_guard.require(account)
            return UserIdentity(account)
        try:
            identity = await run_in_threadpool(app.state.verify_mcp_token, token)
        except PermissionDeniedError as exc:
            raise HTTPException(401, "Invalid or expired token") from exc
        await access_guard.require(identity.user_id)
        return identity

    @app.post("/api/internal/sync/apply")
    def internal_apply(body: OperationBatch | Operation, actor: UserIdentity = Depends(internal_actor)):
        entries = body.operations if isinstance(body, OperationBatch) else [body]
        operations = [op.model_dump(exclude_unset=True, exclude={"cursor"}) for op in entries]
        try:
            return {"cursors": sync.apply_batch(operations, actor)}
        except OperationConflictError as exc:
            raise HTTPException(409, "Operation ID conflict") from exc

    @app.get("/health")
    @app.get("/api/health")
    def health():
        result = {"status": "ok", "server_version": SERVER_VERSION, "api_version": API_VERSION}
        canonical_origin = os.getenv("INKOS_CANONICAL_ORIGIN", "").strip()
        if canonical_origin:
            result["canonical_origin"] = canonical_origin
        return result

    @app.get("/api/auth/config")
    def auth_config():
        signup_mode = os.getenv("INKOS_SIGNUP_MODE", "open").strip().lower()
        if signup_mode not in {"open", "closed"}:
            signup_mode = "open"
        result = {
            "auth_mode": "password", "require_auth": bool(require_auth), "signup_mode": signup_mode,
            "needs_setup": db.count_accounts() == 0,
            "oidc_enabled": bool(os.getenv("OIDC_ISSUER", "").strip() and os.getenv("OIDC_CLIENT_ID", "").strip()),
            "server_version": SERVER_VERSION, "api_version": API_VERSION,
        }
        canonical_origin = os.getenv("INKOS_CANONICAL_ORIGIN", "").strip()
        if canonical_origin:
            result["canonical_origin"] = canonical_origin
        return result

    def require_internal_token(
        supplied: Annotated[str | None, Header(alias="X-Internal-Token")] = None,
    ) -> None:
        if not internal_service_token or not hmac.compare_digest(
            (supplied or "").encode(), internal_service_token.encode(),
        ):
            raise AccessError(403, "FORBIDDEN", "Invalid internal token")

    @app.get("/api/internal/storage/usage/{user_id}", dependencies=[Depends(require_internal_token)])
    def internal_storage_usage(user_id: Id):
        return db.internal_storage_usage(user_id)

    @app.post("/api/internal/users/{user_id}/purge-inkos", dependencies=[Depends(require_internal_token)])
    def purge_inkos(user_id: Id):
        def cleanup_upload(row):
            if row["storage_backend"] == "chunked":
                return
            try:
                blobs.delete_staged_upload(row)
            except Exception as exc:
                logger.warning("Staged blob cleanup failed: %s", type(exc).__name__)

        result = db.purge_inkos(user_id, cleanup_upload=cleanup_upload)
        raw_id = raw_user_id(user_id)
        for account in (raw_id, f"dailyos:{raw_id}"):
            upload_store.discard_account(account)
        access_guard.invalidate(raw_id)
        return result

    @app.get("/api/storage/summary")
    def storage_summary(request: Request, account: Annotated[str, Depends(owner)]):
        access = request.state.account_access
        summary = db.owner_storage_summary(account)
        return {
            "quota_bytes": access.quota_bytes,
            "unlimited": access.quota_bytes is None,
            "used_bytes": summary["inkos_used_bytes"] + access.dailyos_used_bytes,
            "dailyos_used_bytes": access.dailyos_used_bytes,
            "max_file_bytes": access_guard.max_file_bytes(access, _configured_blob_cap()),
            **summary,
        }

    @app.post("/api/workspaces/{workspace_id:path}/evict-cloud")
    async def evict_cloud(workspace_id: Id, account: Annotated[str, Depends(owner)]):
        result = await run_in_threadpool(db.evict_workspace, account, workspace_id)
        await share_service.close_workspace_rooms(account, workspace_id)
        access_guard.invalidate(account)
        return result

    @app.post("/api/trash/purge")
    async def purge_trash(body: TrashPurge, account: Annotated[str, Depends(owner)]):
        result = await run_in_threadpool(db.purge_trash, account, body.workspace_ids, all=body.all)
        for workspace in result["purged_workspace_ids"]:
            await share_service.close_workspace_rooms(account, workspace)
        access_guard.invalidate(account)
        return result

    @app.get("/api/preferences")
    def get_preferences(account: Annotated[str, Depends(owner)]):
        return db.get_preferences(account)

    @app.patch("/api/preferences")
    def patch_preferences(body: PreferencesPatch, account: Annotated[str, Depends(owner)]):
        result = db.patch_preferences(account, body.model_dump(exclude_none=True))
        access_guard.invalidate(account)
        return result

    @app.post("/api/auth/register", status_code=201)
    def register(credentials: Credentials, request: Request):
        check_auth_rate_limit(request)
        if len(credentials.password) < 8:
            raise HTTPException(422, "Password must be at least 8 characters")
        if os.getenv("INKOS_SIGNUP_MODE", "open").strip().lower() == "closed" and db.count_accounts() > 0:
            return JSONResponse({"code": "SIGNUP_DISABLED", "detail": "Registration is closed"}, status_code=403)
        username = credentials.username.strip().casefold()
        if not username:
            raise HTTPException(422, "A username is required")
        salt = secrets.token_bytes(16)
        account_id = uuid4().hex
        try:
            created = db.add_account(account_id, username, salt, password_digest(credentials.password, salt))
        except SeatLimitError as exc:
            raise HTTPException(403, {
                "code": "SEAT_LIMIT_REACHED", "detail": "Seat limit reached",
                "seat_limit": exc.seat_limit, "active_seats": exc.active_seats,
            }) from exc
        if not created:
            raise HTTPException(409, "Username already registered")
        return issue_token(account_id)

    @app.post("/api/auth/login")
    def login(credentials: Credentials, request: Request):
        check_auth_rate_limit(request)
        account = db.get_account(credentials.username.strip().casefold())
        digest = password_digest(credentials.password, account["salt"] if account else b"\0" * 16)
        if account is None or not hmac.compare_digest(account["password_hash"], digest):
            raise HTTPException(401, "Invalid username or password")
        return issue_token(account["id"])

    @app.post("/api/auth/change-password")
    def change_password(body: dict[str, Any], account: Annotated[str, Depends(authenticated)],
                        authorization: Annotated[str | None, Header()] = None):
        current_password = body.get("currentPassword", body.get("current_password"))
        new_password = body.get("newPassword", body.get("new_password"))
        if not isinstance(new_password, str) or len(new_password) < 8:
            raise HTTPException(422, "New password must be at least 8 characters")
        row = db.get_account_by_id(account)
        if (row is None or not isinstance(current_password, str)
                or not hmac.compare_digest(row["password_hash"], password_digest(current_password, row["salt"]))):
            raise HTTPException(401, "Current password is incorrect")
        token = bearer_token(authorization)
        salt = secrets.token_bytes(16)
        db.update_account_password(account, salt, password_digest(new_password, salt),
                                   keep_token_hash=token_digest(token) if token else None)
        return {"ok": True}

    @app.get("/api/auth/sessions")
    def auth_sessions(account: Annotated[str, Depends(authenticated)], authorization: Annotated[str | None, Header()] = None):
        current = bearer_token(authorization)
        current_hash = token_digest(current) if current else None
        return {"sessions": [{"tokenHash": row["token_hash"], "expiresAt": row["expires_at"],
                              "current": row["token_hash"] == current_hash}
                             for row in db.list_sessions(account, int(time.time()))]}

    @app.delete("/api/auth/sessions/{token_hash}")
    def revoke_auth_session(token_hash: str, account: Annotated[str, Depends(authenticated)]):
        if not db.delete_account_session(account, token_hash):
            raise HTTPException(404, "Session not found")
        return {"ok": True}

    @app.get("/api/auth/me")
    def me(account: Annotated[str, Depends(owner)]):
        row = db.get_account_by_id(account)
        username = row["username"] if row else account
        if isinstance(username, str) and (
            username.lower().startswith("dailyos:")
            or (not row and re.fullmatch(r"[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", username, re.I))
        ):
            username = None
        return {"accountId": account, "username": username}

    @app.post("/api/auth/logout")
    def logout(_account: Annotated[str, Depends(owner)], authorization: Annotated[str | None, Header()] = None):
        token = bearer_token(authorization)
        if token is not None:
            db.delete_session(token_digest(token))
        return {"ok": True}

    @app.post("/api/ocr")
    async def ocr(body: OcrRequest, _account: Annotated[str, Depends(resolve_core_ocr_owner)]):
        # The worker reuses model instances, which it normally calls serially.
        async with ocr_lock:
            return await run_in_threadpool(recognize_ocr, body)

    @app.get("/api/ocr/status", dependencies=[Depends(require_ocr_secret)])
    def ocr_status(_account: Annotated[str, Depends(owner)]):
        return ocr_worker.get_runtime_status()

    @app.get("/api/convert/capabilities", dependencies=[Depends(require_ocr_secret)])
    def convert_capabilities(_account: Annotated[str, Depends(owner)]):
        if pptx_converter.upstream_url():
            return {"pptx": True, "backend": "upstream"}
        engine = pptx_converter.detect_local_engine()
        return {"pptx": engine is not None, "backend": engine.backend if engine else "none"}

    async def presentation_pdf(pdf: bytes, upload: pptx_converter.PresentationUpload, backend: str) -> Response:
        if is_remote_storage(storage):
            def _offload_pdf():
                pdf_sha256 = hashlib.sha256(pdf).hexdigest()
                key = converted_pdf_key(pdf_sha256)
                try:
                    blobs.primary.put_bytes(key, pdf, content_type="application/pdf", forbid_overwrite=True)
                except FileExistsError:
                    pass
                return blobs.primary.presign_download(
                    key, ttl=1800, filename=f"{upload.stem}.pdf", supports_range=True,
                )

            signed = await run_in_threadpool(_offload_pdf)
            if signed.direct:
                return RedirectResponse(
                    signed.url,
                    status_code=303,
                    headers={
                        "X-InkOS-Converter": backend,
                        "Content-Disposition": upload.content_disposition,
                        "Cache-Control": "private, no-store",
                    },
                )
        return Response(
            content=pdf,
            media_type="application/pdf",
            headers={"X-InkOS-Converter": backend, "Content-Disposition": upload.content_disposition},
        )

    @app.post("/api/convert/pptx", dependencies=[Depends(require_ocr_secret)])
    async def convert_presentation(
        request: Request,
        _account: Annotated[str, Depends(owner)],
        filename: str | None = Query(default=None),
    ):
        upload = await read_presentation_upload(request, filename)
        timeout_s = pptx_converter.conversion_timeout()
        upstream_failure = None
        upstream_url = pptx_converter.upstream_url()
        if upstream_url:
            headers = {"Content-Type": upload.content_type, "X-Filename": upload.filename}
            upstream_secret = pptx_converter.upstream_secret()
            if upstream_secret:
                headers["X-InkOS-OCR-Secret"] = upstream_secret
            try:
                async with httpx.AsyncClient(timeout=timeout_s, trust_env=False, transport=pptx_transport) as client:
                    response = await asyncio.wait_for(
                        client.post(upstream_url, content=upload.data, headers=headers),
                        timeout=timeout_s,
                    )
            except (httpx.TimeoutException, asyncio.TimeoutError):
                upstream_failure = HTTPException(504, "Upstream presentation conversion timed out")
            except (httpx.HTTPError, httpx.InvalidURL):
                upstream_failure = HTTPException(502, "Upstream presentation conversion failed")
            else:
                if response.status_code == 200 and response.content.startswith(pptx_converter.PDF_MAGIC):
                    return await presentation_pdf(
                        response.content, upload, response.headers.get("X-InkOS-Converter") or "upstream",
                    )
                if response.status_code in (413, 422):
                    try:
                        error = response.json()
                    except ValueError:
                        error = {"detail": "Upstream converter rejected the presentation upload"}
                    return JSONResponse(status_code=response.status_code, content=error)
                if response.status_code != 501:
                    upstream_failure = HTTPException(502, "Upstream presentation conversion failed")

        engine = await run_in_threadpool(pptx_converter.detect_local_engine)
        if engine:
            try:
                async with pptx_lock:
                    pdf = await run_in_threadpool(pptx_converter.convert_local, upload, engine, timeout_s)
            except subprocess.TimeoutExpired as exc:
                raise HTTPException(504, "Presentation conversion timed out") from exc
            except pptx_converter.ConversionError as exc:
                raise HTTPException(502, "Local presentation conversion failed") from exc
            return await presentation_pdf(pdf, upload, engine.backend)

        if upstream_failure is not None:
            raise upstream_failure
        return JSONResponse(
            status_code=501,
            content={
                "detail": (
                    "PPTX converter is not configured on this server. Install LibreOffice or configure "
                    "INKOS_PPTX_CONVERTER_URL, or export to PDF directly."
                ),
                "code": "pptx_converter_unavailable",
            },
        )

    @app.post("/api/math/eval")
    def math_eval(body: MathEvalRequest, _account: Annotated[str, Depends(resolve_core_ocr_owner)]):
        return ocr_worker.evaluate_latex_detailed(body.latex)

    @app.post("/api/blobs/check")
    def check_blobs(body: BlobCheck, account: Annotated[str, Depends(owner)]):
        hashes = list(dict.fromkeys(body.hashes))
        existing = db.existing_blobs(account, hashes)
        return {"present": [key for key in hashes if key in existing], "missing": [key for key in hashes if key not in existing]}

    def plan_blob_upload(account, sha256, body, access):
        with db.blob_write(account, sha256):
            access_guard.check_upload(account, sha256, body.size, access, max_blob_bytes=_configured_blob_cap())
            return blobs.presign(account, sha256, body)

    @app.post("/api/blobs/upload-url")
    def blob_upload_url(body: BlobUploadUrl, request: Request, account: Annotated[str, Depends(owner)]):
        return plan_blob_upload(account, body.sha256, body, request.state.account_access)

    @app.post("/api/blobs/{sha256}/presign-upload")
    def presign_blob(sha256: Sha256, body: PresignBlob, request: Request, account: Annotated[str, Depends(owner)]):
        return plan_blob_upload(account, sha256, body, request.state.account_access)

    @app.post("/api/blobs/{sha256}/commit")
    def commit_blob(sha256: Sha256, body: CommitBlob, request: Request, account: Annotated[str, Depends(owner)]):
        result = blobs.commit(account, sha256, body, lambda: access_guard.check_upload(
            account, sha256, body.size, request.state.account_access, max_blob_bytes=_configured_blob_cap(),
        ))
        access_guard.invalidate(account)
        return result

    @app.put("/api/blobs/{sha256}")
    async def put_blob(sha256: Sha256, request: Request, account: Annotated[str, Depends(owner)]):
        return await uploads.receive(request, account, sha256, max_blob_bytes=_configured_blob_cap(),
                                     store_file=blobs.store_file)

    async def resolve_blob_owner(sha256: Sha256, request: Request) -> str:
        def find_owner():
            token = request.headers.get(SHARE_TOKEN_HEADER)
            try:
                account = resolve_request_owner(request)
            except HTTPException:
                if not token:
                    raise
            else:
                if not token or db.existing_blobs(account, (sha256,)):
                    request.state.share_authenticated = False
                    return account
            share = share_service.authorize_share_blob(request, sha256)
            return share.get("blob_owner", share["owner"])

        source = await run_in_threadpool(find_owner)
        if request.state.share_authenticated:
            await authorize_explicit_request(request)
        else:
            await access_guard.require(source)
        return source

    @app.get("/api/blobs/{sha256}/url")
    def blob_url(sha256: Sha256, request: Request, account: Annotated[str, Depends(resolve_blob_owner)],
                 ttl: Annotated[int, Query(ge=1, le=604800)] = 1800,
                 purpose: Literal["pdf_range", "export", "thumbnail"] = "pdf_range"):
        share = getattr(request.state, "share_policy", None)
        if purpose == "export" and share and share.get("link_access") is not None:
            role = share_role(db, share, request.state.share_viewer)
            if not can_fork_export(share, role):
                raise AccessError(403, "FORK_EXPORT_DISABLED", "Saving copies and exporting are disabled")
        return JSONResponse(blobs.download(account, sha256, ttl, purpose), headers={"Cache-Control": "private, no-store"})

    @app.head("/api/blobs/{sha256}")
    def head_blob(sha256: Sha256, request: Request, account: Annotated[str, Depends(resolve_blob_owner)]):
        if not db.existing_blobs(account, [sha256]):
            raise HTTPException(404, "Blob not found")
        return blobs.response(sha256, request, account, head_only=True)

    @app.get("/api/blobs/{sha256}")
    def get_blob(sha256: Sha256, request: Request, account: Annotated[str, Depends(resolve_blob_owner)]):
        return blobs.response(sha256, request, account)

    @app.post("/api/blobs/uploads")
    def init_blob_upload(body: BlobUpload, request: Request, account: Annotated[str, Depends(owner)]):
        return uploads.init(account, body, request.state.account_access, max_blob_bytes=_configured_blob_cap())

    @app.put("/api/blobs/uploads/{upload_id}/chunks/{index}")
    async def put_blob_chunk(upload_id: str, index: int, request: Request, account: Annotated[str, Depends(owner)]):
        return await uploads.put_chunk(account, upload_id, index, request.stream())

    @app.post("/api/blobs/uploads/{upload_id}/complete")
    def complete_blob_upload(upload_id: str, request: Request, account: Annotated[str, Depends(owner)]):
        return uploads.complete(account, upload_id, request.state.account_access, max_blob_bytes=_configured_blob_cap(),
                                store_file=blobs.store_file)

    async def _read_bounded_body(request: Request, max_bytes: int, empty_detail: str) -> bytes:
        declared = request.headers.get("content-length")
        if declared is not None:
            try:
                if int(declared) > max_bytes:
                    raise HTTPException(413, "Upload exceeds size limit")
            except ValueError:
                pass
        buf = bytearray()
        async for chunk in request.stream():
            buf.extend(chunk)
            if len(buf) > max_bytes:
                raise HTTPException(413, "Upload exceeds size limit")
        if not buf:
            raise HTTPException(400, empty_detail)
        return bytes(buf)

    def _presign_object_upload(key: str, body: PresignObject, proxy_url: str, extra: dict[str, Any]) -> dict[str, Any]:
        if body.size > _configured_blob_cap():
            raise HTTPException(413, "Upload exceeds size limit")
        if is_remote_storage(storage) and body.content_md5:
            try:
                validate_content_md5(body.content_md5)
            except ValueError as exc:
                raise HTTPException(400, "Invalid Content-MD5") from exc
            signed = storage.presign_upload(
                key, body.size, body.content_type, content_md5=body.content_md5, forbid_overwrite=False,
            )
            if signed.direct:
                return {**asdict(signed), "mode": "single", "storage_key": key, **extra}
        return {"direct": False, "mode": "proxy", "method": "PUT", "url": proxy_url, **extra}

    def _serve_stored_object(
        key: str,
        *,
        head_only: bool,
        media_type: str,
        not_found_detail: str,
        filename: str | None = None,
        local_cache_control: str = "private, no-store",
    ) -> Response:
        meta = storage.verify_object(key)
        if meta is None:
            raise HTTPException(404, not_found_detail)
        headers: dict[str, str] = {"Cache-Control": local_cache_control}
        if filename:
            headers["Content-Disposition"] = f'attachment; filename="{filename}"'
        if head_only:
            headers["Content-Length"] = str(meta.size)
            headers["Cache-Control"] = "private, no-store"
            return Response(media_type=media_type, headers=headers)
        signed = storage.presign_download(key, ttl=1800, filename=filename, supports_range=True)
        if signed.direct:
            return RedirectResponse(signed.url, status_code=302, headers={"Cache-Control": "private, no-store"})
        data = storage.get_bytes(key)
        if data is None:
            raise HTTPException(404, not_found_detail)
        return Response(content=data, media_type=media_type, headers=headers)

    async def _store_thumbnail(sha256: Sha256, batch_index: int | None, request: Request, account: str) -> dict[str, Any]:
        if not await run_in_threadpool(db.existing_blobs, account, [sha256]):
            raise HTTPException(404, "Blob not found")
        data = await _read_bounded_body(request, _configured_blob_cap(), "Thumbnail payload is empty")
        key = thumbnail_key(sha256, batch_index)
        content_type = "application/json" if batch_index is None else "application/octet-stream"
        await run_in_threadpool(storage.put_bytes, key, data, content_type)
        return {
            "stored": True,
            "sha256": sha256,
            "batchIndex": batch_index,
            "size": len(data),
            "storage_backend": storage.backend,
            "storage_key": key,
        }

    @app.put("/api/thumbnails/{sha256}/manifest")
    async def put_thumbnail_manifest(sha256: Sha256, request: Request, account: Annotated[str, Depends(owner)]):
        return await _store_thumbnail(sha256, None, request, account)

    @app.put("/api/thumbnails/{sha256}/batches/{batch_index}")
    async def put_thumbnail_batch(
        sha256: Sha256,
        batch_index: Annotated[int, PathParam(ge=0, le=9999)],
        request: Request,
        account: Annotated[str, Depends(owner)],
    ):
        return await _store_thumbnail(sha256, batch_index, request, account)

    @app.post("/api/thumbnails/{sha256}/manifest/presign-upload")
    def presign_thumbnail_manifest(sha256: Sha256, body: PresignObject, account: Annotated[str, Depends(owner)]):
        if not db.existing_blobs(account, [sha256]):
            raise HTTPException(404, "Blob not found")
        key = thumbnail_key(sha256, None)
        return _presign_object_upload(key, body, f"/api/thumbnails/{sha256}/manifest", {"sha256": sha256, "batchIndex": None})

    @app.post("/api/thumbnails/{sha256}/batches/{batch_index}/presign-upload")
    def presign_thumbnail_batch(
        sha256: Sha256,
        batch_index: Annotated[int, PathParam(ge=0, le=9999)],
        body: PresignObject,
        account: Annotated[str, Depends(owner)],
    ):
        if not db.existing_blobs(account, [sha256]):
            raise HTTPException(404, "Blob not found")
        key = thumbnail_key(sha256, batch_index)
        return _presign_object_upload(
            key, body, f"/api/thumbnails/{sha256}/batches/{batch_index}", {"sha256": sha256, "batchIndex": batch_index},
        )

    @app.head("/api/thumbnails/{sha256}/manifest")
    @app.get("/api/thumbnails/{sha256}/manifest")
    def get_thumbnail_manifest(sha256: Sha256, request: Request, account: Annotated[str, Depends(resolve_blob_owner)]):
        if not db.existing_blobs(account, [sha256]):
            raise HTTPException(404, "Thumbnail manifest not found")
        return _serve_stored_object(
            thumbnail_key(sha256, None),
            head_only=request.method == "HEAD",
            media_type="application/json",
            not_found_detail="Thumbnail manifest not found",
            local_cache_control="private, max-age=31536000, immutable",
        )

    @app.head("/api/thumbnails/{sha256}/batches/{batch_index}")
    @app.get("/api/thumbnails/{sha256}/batches/{batch_index}")
    def get_thumbnail_batch(
        sha256: Sha256,
        batch_index: Annotated[int, PathParam(ge=0, le=9999)],
        request: Request,
        account: Annotated[str, Depends(resolve_blob_owner)],
    ):
        if not db.existing_blobs(account, [sha256]):
            raise HTTPException(404, "Thumbnail batch not found")
        return _serve_stored_object(
            thumbnail_key(sha256, batch_index),
            head_only=request.method == "HEAD",
            media_type="application/octet-stream",
            not_found_detail="Thumbnail batch not found",
            local_cache_control="private, max-age=31536000, immutable",
        )

    @app.put("/api/backups/{backup_id}")
    async def put_backup(backup_id: str, request: Request, account: Annotated[str, Depends(owner)]):
        validate_snapshot_id(backup_id)
        data = await _read_bounded_body(request, _configured_blob_cap(), "Backup payload is empty")
        key = backup_key(account, backup_id)
        await run_in_threadpool(storage.put_bytes, key, data, "application/octet-stream")
        return {
            "stored": True,
            "backupId": backup_id,
            "size": len(data),
            "storage_backend": storage.backend,
            "storage_key": key,
        }

    @app.post("/api/backups/{backup_id}/presign-upload")
    def presign_backup_upload(backup_id: str, body: PresignObject, account: Annotated[str, Depends(owner)]):
        validate_snapshot_id(backup_id)
        key = backup_key(account, backup_id)
        return _presign_object_upload(key, body, f"/api/backups/{backup_id}", {"backupId": backup_id})

    @app.head("/api/backups/{backup_id}")
    @app.get("/api/backups/{backup_id}")
    def get_backup(backup_id: str, request: Request, account: Annotated[str, Depends(owner)]):
        validate_snapshot_id(backup_id)
        return _serve_stored_object(
            backup_key(account, backup_id),
            head_only=request.method == "HEAD",
            media_type="application/octet-stream",
            not_found_detail="Backup not found",
            filename=f"{backup_id}.inkos",
            local_cache_control="private, no-store",
        )

    @app.delete("/api/backups/{backup_id}")
    def delete_backup(backup_id: str, account: Annotated[str, Depends(owner)]):
        validate_snapshot_id(backup_id)
        if not storage.delete(backup_key(account, backup_id)):
            raise HTTPException(404, "Backup not found")
        return {"deleted": True, "backupId": backup_id}

    @app.get("/api/documents")
    def list_documents(account: Annotated[str, Depends(owner)]):
        return viewer_canvas(account).filter_snapshot(db.list_metadata(account), account)

    def viewer_canvas(source, workspace_id=None):
        with db.transaction(consistent_read=True) as run:
            return canvas_privacy(db, run, source, workspace_id)

    def workspace_reader(account, workspace_id):
        with db.transaction(consistent_read=True) as run:
            node = db.get_acl_node("workspace", workspace_id, run=run)
            if node is None:
                return account, None
            acl.assert_can_read(UserIdentity(account), "workspace", workspace_id, run=run)
            return db.workspace_owner(run, workspace_id, account), workspace_id

    def document_reader(account, doc_id):
        with db.transaction(consistent_read=True) as run:
            kind, key, workspace_id = resolve_target(db, run, {"collection": "documents", "entityId": doc_id})
            if workspace_id:
                acl.assert_can_read(UserIdentity(account), kind, key, run=run)
                return db.workspace_owner(run, workspace_id, account), workspace_id
            return account, None

    def put_metadata(account, collection, entity_id, body):
        action = "delete" if body.get("deleted") is True else "put"
        timestamp = body.get("updatedAt", millis())
        if type(timestamp) is not int or not 0 <= timestamp <= 9_007_199_254_740_991:
            raise HTTPException(422, "Invalid updatedAt timestamp")
        value = {**body, "id": entity_id} if action == "put" else None
        op = Operation(
            opId=uuid4().hex, documentId=entity_id, collection=collection, entityId=entity_id,
            action=action, value=value, timestamp=timestamp,
        )
        return {"cursor": sync.apply_operation(op.model_dump(exclude_none=True), UserIdentity(account))}

    @app.put("/api/documents/{doc_id}")
    def put_document(doc_id: Id, body: dict[str, Any], account: Annotated[str, Depends(owner)]):
        return put_metadata(account, "documents", doc_id, body)

    @app.put("/api/folders/{folder_id}")
    def put_folder(folder_id: Id, body: dict[str, Any], account: Annotated[str, Depends(owner)]):
        return put_metadata(account, "folders", folder_id, body)

    @app.post("/api/sync/ops")
    async def push_operations(
        body: OperationBatch,
        request: Request,
        account: Annotated[str, Depends(owner)],
        client_request_id: Annotated[str | None, Header(alias="X-Client-Request-Id")] = None,
    ):
        operations = [
            {"collection": entry.collection} if entry.collection == SNAPSHOT_COLLECTION
            else entry.model_dump(exclude_unset=True, exclude={"cursor"})
            for entry in body.operations
        ]
        count = sum(op["collection"] != SNAPSHOT_COLLECTION for op in operations)
        pending = pending_operations.get(account, 0) + count
        if pending > MAX_PENDING_OPERATIONS_PER_OWNER:
            raise HTTPException(
                429, {"code": "backpressure", "message": "Too many pending sync operations"},
                headers={"Retry-After": "1"},
            )
        # The reservation has no await between reading and updating the owner count.
        if count:
            pending_operations[account] = pending
        try:
            actor = UserIdentity(account, author_name=request.state.account_access.display_name)
            cursors = await run_in_threadpool(sync.apply_batch, operations, actor)
        except ConflictError:
            raise
        except ValueError as exc:
            if isinstance(exc, OperationConflictError):
                request_id = client_request_id if client_request_id and len(client_request_id) <= 128 else None
                logger.warning(
                    "sync operation conflict",
                    extra={
                        "ownerHash": hashlib.sha256(account.encode()).hexdigest()[:12],
                        "collection": exc.collection,
                        "action": exc.action,
                        "opIdHash": hashlib.sha256(exc.op_id.encode()).hexdigest()[:12],
                        "batchSize": len(body.operations),
                        "clientRequestId": request_id,
                        "conflictType": "opid_payload_mismatch",
                    },
                )
                raise HTTPException(
                    409,
                    {
                        "code": "conflict",
                        "conflictType": "opid_payload_mismatch",
                        "opId": exc.op_id,
                        "collection": exc.collection,
                        "action": exc.action,
                    },
                ) from exc
            raise HTTPException(409, {"code": "conflict", "message": str(exc)}) from exc
        finally:
            if count:
                remaining = pending_operations[account] - count
                if remaining:
                    pending_operations[account] = remaining
                else:
                    del pending_operations[account]
        result: dict[str, Any] = {"cursors": cursors}
        if body.sessionState is not None:
            result["sessionState"] = await run_in_threadpool(db.put_session_state, account, body.sessionState)
        return result

    @app.post("/api/sync/batches/{batch_id}/revert")
    def revert_batch(batch_id: Id, account: Annotated[str, Depends(owner)], body: RevertBatchRequest | None = None):
        return sync.revert_batch_detailed(batch_id, UserIdentity(account),
                                          skip_modified=body.skipModified if body else True)

    @app.get("/api/sync/cursor-window")
    def cursor_window(account: Annotated[str, Depends(owner)]):
        return db.read_cursor_window(account)

    @app.get("/api/sync/ops")
    def pull_operations(
        account: Annotated[str, Depends(owner)],
        since: Annotated[int, Query(ge=0, le=9_007_199_254_740_991)] = 0,
        limit: Annotated[int, Query(ge=1, le=2000)] = 1000,
        until: Annotated[int | None, Query(ge=0, le=9_007_199_254_740_991)] = None,
        workspaceId: Id | None = None,
    ):
        source, namespace = workspace_reader(account, workspaceId) if workspaceId else (account, None)
        window = db.read_cursor_window(source)
        # since = 0 表示全新设备/无本地状态，走全量拉取，不算过期；只有携带了
        # 非零本地游标又落到已保留区间之外时，才判为游标间隙并要求重放。
        if since > 0 and since < window["oldestRetainedCursor"]:
            raise HTTPException(
                409,
                {"code": "cursor_expired", **window},
            )
        if since > window["headCursor"]:
            raise HTTPException(
                409,
                {"code": "cursor_ahead", **window},
            )
        end = until
        if workspaceId is not None:
            end = min(until, window["headCursor"]) if until is not None else window["headCursor"]
        operations, has_more = db.read_operations(
            source, since, limit, until=end, workspace_id=workspaceId, namespace_id=namespace,
        )
        cursor = operations[-1]["cursor"] if operations else since
        if operations:
            with db.transaction(consistent_read=True) as run:
                privacy = canvas_privacy(db, run, source, workspaceId)
                share = db.current_workspace_share(source, workspaceId, run=run) if workspaceId else None
                if share and share.get("link_access") is not None:
                    operations = canvas_authorship(db, run, source, workspaceId, operations)
                target_cache: dict[tuple[str, str], tuple[str, str, str | None]] = {}
                role_cache: dict[tuple[str, str], str | None] = {}
                visible = []
                for op in operations:
                    target_key = target_identity(op)
                    resolved = target_cache.get(target_key)
                    if resolved is None:
                        resolved = resolve_target(db, run, op)
                        target_cache[target_key] = resolved
                    kind, key, _ = resolved
                    role_key = (kind, key)
                    if role_key not in role_cache:
                        role_cache[role_key] = acl.resolve_effective_role(account, kind, key, run=run)
                    if role_cache[role_key]:
                        if filtered := privacy.filter_op(op, account):
                            visible.append(filtered)
                operations = visible
        if end is not None and workspaceId is not None and not has_more:
            cursor = max(since, end)
        result = {
            "operations": operations,
            "cursor": cursor,
            "hasMore": has_more,
        }
        session_state = db.get_session_state(account)
        if session_state is not None:
            result["sessionState"] = session_state
        return JSONResponse(result)

    @app.get("/api/sync/bootstrap-metadata")
    def bootstrap_metadata(request: Request, account: Annotated[str, Depends(owner)], encoding: str | None = None):
        payload = viewer_canvas(account).filter_snapshot(db.read_bootstrap_metadata(account), account)
        return _bootstrap_response(payload, request.headers.get("accept-encoding", ""), encoding)

    @app.get("/api/sync/workspace/{workspace_id}")
    def read_workspace(workspace_id: Id, request: Request, account: Annotated[str, Depends(owner)],
                       mode: str = "bundle", encoding: str | None = None):
        source_owner, _ = workspace_reader(account, workspace_id)
        privacy = viewer_canvas(source_owner, workspace_id)
        if mode == "meta":
            metadata = db.workspace_snapshot_meta(source_owner, workspace_id, allow_raw=not privacy.has_private)
            if metadata is None:
                raise HTTPException(404, "Workspace not found")
            return JSONResponse(metadata, headers={"Cache-Control": "private, no-store"})
        accept_encoding = request.headers.get("accept-encoding", "")
        if mode == "snapshot" and not privacy.has_private and (encoding == "gzip" or _accepts_gzip(accept_encoding)):
            payload, path = db.read_workspace_bootstrap_raw(source_owner, workspace_id)
            if path is not None:
                try:
                    source = path.open("rb")
                except OSError:
                    # Snapshot pruning can race the metadata lookup.
                    payload = db.read_workspace_bootstrap(source_owner, workspace_id)
                else:
                    # Remove the closing braces and start the payload field. The
                    # on-disk gzip member already contains the complete JSON value.
                    prefix = JSONResponse(payload).body[:-2] + b',"payload":'

                    def gzip_members():
                        with source:
                            yield gzip.compress(prefix, compresslevel=4, mtime=0)
                            while chunk := source.read(64 * 1024):
                                yield chunk
                        yield gzip.compress(b"}}", compresslevel=4, mtime=0)

                    return StreamingResponse(
                        gzip_members(), media_type="application/json",
                        headers={"Content-Encoding": "gzip", "Vary": "Accept-Encoding"},
                        background=BackgroundTask(source.close),
                    )
        elif mode == "snapshot":
            payload = db.read_workspace_bootstrap(source_owner, workspace_id)
        else:
            payload = db.read_workspace_bundle(source_owner, workspace_id)
        if payload is None:
            raise HTTPException(404, "Workspace not found")
        return _bootstrap_response(privacy.filter_snapshot(payload, account), accept_encoding, encoding)

    @app.get("/api/sync/workspace/{workspace_id}/snapshots/{snapshot_id}/download")
    def download_snapshot(workspace_id: Id, snapshot_id: Id, account: Annotated[str, Depends(owner)]):
        source, _ = workspace_reader(account, workspace_id)
        try:
            data, checked_public = db.download_snapshot(source, workspace_id, snapshot_id, check_privacy=True)
        except FileNotFoundError:
            data = None
        if data is None:
            raise HTTPException(404, "Snapshot not found")
        privacy = viewer_canvas(source, workspace_id)
        if not checked_public or privacy.has_private:
            payload = json.loads(gzip.decompress(data))
            data = gzip.compress(_compact_json_line(privacy.filter_snapshot(payload, account)), mtime=0)
        return Response(data, media_type="application/gzip", headers={"Cache-Control": "private, no-store"})

    @app.get("/api/sync/workspace/{workspace_id}/stream")
    def stream_workspace(
        workspace_id: Id,
        request: Request,
        account: Annotated[str, Depends(owner)],
        focusTarget: str | None = None,
        cold: bool = False,
        batchSize: Annotated[int, Query(ge=50, le=2000)] = 400,
        encoding: str | None = None,
    ):
        source, namespace = workspace_reader(account, workspace_id)
        envelope = db.read_workspace_bootstrap(source, workspace_id)
        if envelope is None:
            raise HTTPException(404, "Workspace not found")
        privacy = viewer_canvas(source, workspace_id)
        envelope = privacy.filter_snapshot(envelope, account)
        head_cursor = envelope["cursor"]
        document_ids = envelope["documentIds"]
        mode = envelope["mode"]
        if mode == "snapshot":
            snapshot_cursor = envelope["snapshot"]["cursor"]
            payload = envelope["snapshot"]["payload"]
        else:
            snapshot_cursor = head_cursor
            payload = envelope
        effective_focus = focusTarget or f"board:{workspace_id}"
        active = {collection: payload.get(collection, []) for collection in SHARE_ANNOTATIONS}
        versions = payload.get("versions", {})
        total_items = sum(len(items) for items in active.values())
        headers = {
            "Cache-Control": "no-store", "X-Accel-Buffering": "no",
            "Vary": "Accept-Encoding",
        }
        use_gzip = encoding == "gzip" or _accepts_gzip(request.headers.get("accept-encoding", ""))
        if use_gzip:
            headers["Content-Encoding"] = "gzip"

        def frames():
            yield {"type": "meta", "workspaceId": workspace_id, "documentIds": document_ids,
                   "cursor": head_cursor, "snapshotCursor": snapshot_cursor,
                   "mode": mode, "focusTarget": effective_focus, "totalItems": total_items}
            priority_groups = (
                ("focus", SHARE_ANNOTATIONS[:-1]),
                ("background", SHARE_ANNOTATIONS),
            )
            for priority, names in priority_groups:
                for collection in names:
                    items = active[collection]
                    if collection != "spatialLinks":
                        items = [item for item in items
                                 if (item.get("targetId") == effective_focus) == (priority == "focus")]
                    item_versions = versions.get(collection, {})
                    if collection == "strokes" and priority == "focus":
                        items.sort(key=lambda item: item.get("updatedAt") or item.get("createdAt") or 0,
                                   reverse=True)
                    for start in range(0, len(items), batchSize):
                        batch = items[start:start + batchSize]
                        yield {"type": "batch", "priority": priority, "collection": collection,
                               "items": batch,
                               "versions": {item["id"]: item_versions[item["id"]]
                                            for item in batch if item["id"] in item_versions},
                               "deletes": []}
            if not cold:
                for collection in SHARE_ANNOTATIONS:
                    active_ids = {item["id"] for item in active[collection]}
                    tombstones = [(entity_id, version) for entity_id, version
                                  in versions.get(collection, {}).items() if entity_id not in active_ids]
                    for start in range(0, len(tombstones), batchSize):
                        chunk = tombstones[start:start + batchSize]
                        yield {"type": "batch", "priority": "background", "collection": collection,
                               "items": [], "versions": {},
                               "deletes": [{"entityId": entity_id,
                                            "documentId": version.get("documentId", workspace_id),
                                            "timestamp": version["timestamp"], "opId": version["opId"]}
                                           for entity_id, version in chunk]}
            if mode == "snapshot" and snapshot_cursor < head_cursor:
                cursor = snapshot_cursor
                scope = {"workspace_id": workspace_id}
                if namespace:
                    scope["namespace_id"] = namespace
                while cursor < head_cursor:
                    operations, has_more = db.read_operations(source, cursor, 1000, until=head_cursor, **scope)
                    if operations:
                        cursor = operations[-1]["cursor"]
                        visible = [filtered for op in operations if (filtered := privacy.filter_op(op, account))]
                        if visible:
                            yield {"type": "ops", "operations": visible}
                    if not has_more:
                        break
            yield {"type": "done", "cursor": head_cursor, "snapshotCursor": snapshot_cursor,
                   "deltaIncluded": True}

        def ndjson():
            compressor = zlib.compressobj(level=4, method=zlib.DEFLATED, wbits=16 + zlib.MAX_WBITS) if use_gzip else None
            for frame in frames():
                line = _compact_json_line(frame)
                if compressor:
                    yield compressor.compress(line) + compressor.flush(zlib.Z_SYNC_FLUSH)
                else:
                    yield line
            if compressor:
                yield compressor.flush(zlib.Z_FINISH)

        return StreamingResponse(ndjson(), media_type="application/x-ndjson; charset=utf-8", headers=headers)

    @app.get("/api/sync/session")
    def get_session_state(account: Annotated[str, Depends(owner)]):
        return {"sessionState": db.get_session_state(account)}

    @app.put("/api/sync/session")
    def put_session_state(body: dict[str, Any], account: Annotated[str, Depends(owner)]):
        return {"sessionState": db.put_session_state(account, body)}

    async def _read_snapshot_request(request: Request, output):
        encoding = (request.headers.get("content-encoding") or "").strip().lower()
        compressed = encoding in {"gzip", "x-gzip"}
        if not compressed and encoding not in {"", "identity"}:
            raise HTTPException(415, f"Unsupported Content-Encoding: {encoding}")
        inflater = None
        seen_member = False
        size = 0

        def write(chunk):
            nonlocal size
            size += len(chunk)
            if size > MAX_SNAPSHOT_BODY_BYTES:
                detail = "Snapshot body too large after decompression" if compressed else "Snapshot body too large"
                raise HTTPException(413, detail)
            output.write(chunk)

        async for chunk in request.stream():
            if not compressed:
                write(chunk)
                continue
            for offset in range(0, len(chunk), CHUNK_SIZE):
                pending = chunk[offset:offset + CHUNK_SIZE]
                while pending:
                    if inflater is None:
                        if seen_member:
                            pending = pending.lstrip(b"\0")
                            if not pending:
                                break
                        inflater = zlib.decompressobj(16 + zlib.MAX_WBITS)
                    try:
                        decoded = inflater.decompress(pending, min(CHUNK_SIZE, MAX_SNAPSHOT_BODY_BYTES - size + 1))
                    except zlib.error as exc:
                        raise HTTPException(400, "Invalid gzip snapshot body") from exc
                    write(decoded)
                    if inflater.eof:
                        seen_member = True
                        pending = inflater.unused_data
                        inflater = None
                    else:
                        pending = inflater.unconsumed_tail
        if compressed and (inflater is not None or not seen_member):
            raise HTTPException(400, "Invalid gzip snapshot body")
        output.flush()

    def _persist_snapshot(account: str, doc_id: str, source, response):
        with tempfile.TemporaryFile() as extras:
            spans = {}
            blob_refs = set()
            has_extras = False
            try:
                for key, key_span, span, first in json_members(
                    source, inspect=lambda data: blob_refs.update(serialized_blob_references(data)),
                ):
                    if key in ("id", "createdAt", "state"):
                        spans[key] = (span, first)
                    else:
                        if has_extras:
                            extras.write(b",")
                        copy_span(source, extras, *key_span)
                        extras.write(b":")
                        copy_span(source, extras, *span)
                        has_extras = True
                fields = [b'"state":{}'] if "state" in spans and spans["state"][1] == ord("{") else []
                for key in ("id", "createdAt"):
                    if key not in spans:
                        continue
                    (start, end), first = spans[key]
                    if first in b"{[":
                        raise ValueError(f"Invalid {key}")
                    if key == "id" and end - start > 512 * 12 + 2:
                        raise ValueError("Snapshot id exceeds 512 characters")
                    source.seek(start)
                    fields.append(b'"' + key.encode() + b'":' + source.read(end - start))
                body = Snapshot.model_validate_json(b"{" + b",".join(fields) + b"}")
            except ValueError as exc:
                raise HTTPException(422, f"Invalid snapshot payload: {exc}") from exc

            payload = SnapshotPayload(source, spans["state"][0], extras if has_extras else None, blob_refs)
            db.put_snapshot_stream(
                account, doc_id, body.id or uuid4().hex,
                body.createdAt if body.createdAt is not None else millis(), payload, response,
            )

    @app.post("/api/documents/{doc_id}/snapshots", status_code=201)
    async def save_snapshot(doc_id: Id, request: Request, account: Annotated[str, Depends(owner)]):
        response = tempfile.TemporaryFile()
        try:
            with tempfile.TemporaryFile() as source:
                await _read_snapshot_request(request, source)
                await run_in_threadpool(_persist_snapshot, account, doc_id, source, response)
            size = response.tell()
            response.seek(0)
        except BaseException:
            response.close()
            raise

        async def stream_response():
            with response:
                while chunk := await run_in_threadpool(response.read, CHUNK_SIZE):
                    yield chunk

        return StreamingResponse(
            stream_response(), status_code=201, media_type="application/json", headers={"Content-Length": str(size)},
            background=BackgroundTask(response.close),
        )

    @app.get("/api/documents/{doc_id}/snapshots")
    def list_snapshots(doc_id: Id, account: Annotated[str, Depends(owner)]):
        source, workspace = document_reader(account, doc_id)
        payload = {"snapshots": db.list_snapshots(source, doc_id)}
        return viewer_canvas(source, workspace).filter_snapshot(payload, account)

    @app.exception_handler(InvalidSnapshotId)
    async def invalid_snapshot_id(_request: Request, exc: InvalidSnapshotId):
        return JSONResponse({"detail": str(exc)}, status_code=400)

    @app.exception_handler(SnapshotConflict)
    async def snapshot_conflict(_request: Request, exc: SnapshotConflict):
        return JSONResponse({"detail": str(exc)}, status_code=409)

    @app.get("/api/snapshots")
    def list_workspace_snapshots(
        account: Annotated[str, Depends(owner)], workspaceId: str | None = None,
        docId: str | None = None, includePayload: bool = False,
    ):
        workspace = workspaceId or docId
        source, _ = workspace_reader(account, workspace) if workspace else (account, None)
        payload = {"snapshots": db.list_workspace_snapshots(source, workspace, include_payload=includePayload)}
        return viewer_canvas(source, workspace).filter_snapshot(payload, account)

    @app.post("/api/snapshots", status_code=201)
    def save_workspace_snapshot(body: WorkspaceSnapshot, account: Annotated[str, Depends(owner)]):
        return db.put_workspace_snapshot(
            account, body.workspaceId, body.id if body.id is not None else str(uuid4()),
            body.createdAt if body.createdAt is not None else millis(), body.payload,
            kind=body.kind, label=body.label, summary=body.summary,
        )

    @app.get("/api/snapshots/{snapshot_id:path}")
    def get_workspace_snapshot(
        snapshot_id: str, account: Annotated[str, Depends(owner)], workspaceId: str | None = None,
    ):
        source, _ = workspace_reader(account, workspaceId) if workspaceId else (account, None)
        snapshot = db.get_workspace_snapshot(source, snapshot_id, workspaceId)
        if snapshot is None:
            raise HTTPException(404, "Snapshot not found")
        return viewer_canvas(source, workspaceId or snapshot["workspaceId"]).filter_snapshot(snapshot, account)

    @app.delete("/api/snapshots/{snapshot_id:path}")
    def delete_workspace_snapshot(
        snapshot_id: str, account: Annotated[str, Depends(owner)], workspaceId: str | None = None,
    ):
        if not db.delete_workspace_snapshot(account, snapshot_id, workspaceId):
            raise HTTPException(404, "Snapshot not found")
        return {"deleted": True, "id": snapshot_id}

    share_service = register_share_routes(
        app, db, owner, resolve_ws_owner=resolve_share_ws_owner, blob_response=blobs.response, operation_model=Operation,
        hub=hub, sync_service=sync, media_storage=storage,
    )
    static_dir_value = os.environ.get("INKOS_STATIC_DIR", "").strip()
    if static_dir_value:
        static_root = Path(static_dir_value).resolve()
        static_index = static_root / "index.html"
        if static_root.is_dir() and static_index.is_file():
            @app.api_route("/{static_path:path}", methods=["GET", "HEAD"], include_in_schema=False)
            def serve_static(static_path: str, request: Request):
                request_path = request.url.path
                if (request_path == "/api" or request_path.startswith(("/api/", "/mcp", "/ws"))
                        or request_path == "/health"):
                    raise HTTPException(404, "Not found")
                relative_path = static_path.lstrip("/")
                candidate = (static_root / relative_path).resolve()
                try:
                    candidate.relative_to(static_root)
                except ValueError:
                    raise HTTPException(404, "Not found") from None
                if candidate.is_dir():
                    candidate = candidate / "index.html"
                if not candidate.is_file():
                    candidate = static_index
                return FileResponse(candidate)
    if mcp_app is not None:
        app.add_route("/mcp", mcp_app, methods=["GET", "POST", "DELETE"])
        app.mount("/mcp", mcp_app)
    return app


app = create_app()
