"""Workspace-scoped public links and real-time collaboration."""

import asyncio
from collections import OrderedDict, deque
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
import hashlib
import hmac
from inspect import isawaitable
from ipaddress import IPv4Address, IPv6Address, ip_address
import json
import logging
import math
import re
import secrets
from threading import Lock
import time
from typing import Annotated, Any, Literal
from urllib.parse import urlsplit

from anyio import CancelScope
from fastapi import BackgroundTasks, Depends, FastAPI, HTTPException, Query, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, FiniteFloat, TypeAdapter, ValidationError, field_validator
from starlette.concurrency import run_in_threadpool
from starlette.middleware.errors import ServerErrorMiddleware

from .blob_transfer import SHA256_RE
from .collab_canvas import CanvasPrivacy, CanvasRuleError, canvas_authorship, canvas_privacy
from .config import (
    DEFAULT_ROOM_MAX_PARTICIPANTS,
    MAX_ROOM_MAX_PARTICIPANTS,
    MIN_ROOM_MAX_PARTICIPANTS,
    room_max_participants,
    trusted_proxy_networks,
)
from .db import SHARE_ANNOTATIONS, Database, SnapshotConflict, owner_digest, wire_operation
from .realtime_broker import InMemoryRealtimeBroker, ROOM_CHANNEL, RealtimeBroker
from .room_strokes import decode_room_stroke, encode_room_stroke, legacy_room_stroke
from .services.acl_service import PermissionDeniedError, UserIdentity
from .services.collab_policy import (
    can_fork_export, link_access, public_anon_share_allowed, public_anon_share_disabled_detail, share_role,
)


SHARE_TOKEN_HEADER = "X-InkOS-Share-Token"
SHARE_SESSION_HEADER = "X-InkOS-Share-Session"
_TOKEN_RE = re.compile(r"[A-Za-z0-9_-]{43}")
_CLIENT_ID_RE = re.compile(r"[A-Za-z0-9_-]{1,128}")
_COLOR_RE = re.compile(r"#[0-9a-fA-F]{6}")
_LOGGER = logging.getLogger(__name__)
_PALETTE = ("#527d9a", "#b47171", "#64866e", "#9279a3", "#ac8153", "#538d8b", "#9d755e", "#7880ae")
_BLOB_FIELDS = frozenset({"sha256", "sourceSha256", "blobSha256", "imageSha256", "imageBlobHash"})
_SESSION_TTL = 24 * 60 * 60
_MAX_FRAME_BYTES = 65_536
_MAX_PARTICIPANTS = DEFAULT_ROOM_MAX_PARTICIPANTS
_MAX_PENDING_MESSAGES = 512
_MAX_CATCHUP_OPS = _MAX_PENDING_MESSAGES // 2
_MAX_ADVERTISED_BLOBS = 256
_P2P_SIGNALS = ("p2p_have", "p2p_want", "p2p_offer", "p2p_answer", "p2p_ice")
_WINDOW_SECONDS = 60
_WINDOW_LIMIT = 20
_WINDOW_MAX_ENTRIES = 10_000
_PBKDF2_ITERATIONS = 600_000
_PRIVACY_HEADERS = {
    "X-Robots-Tag": "noindex, nofollow",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "private, no-store",
}


def _sanitize_avatar_url(value: str | None) -> str | None:
    """Accept only bounded HTTP(S) avatar URLs suitable for an image source."""
    if not isinstance(value, str) or len(value) > 2048:
        return None
    value = value.strip()
    if not value or len(value) > 2048:
        return None
    try:
        parsed = urlsplit(value)
    except ValueError:
        return None
    if parsed.scheme.lower() not in {"http", "https"} or not parsed.netloc:
        return None
    return value


def share_signed_url_ttl_seconds() -> int:
    """Return the short-lived TTL used for anonymous share blob redirects."""
    import os

    raw = os.getenv("INKOS_SHARE_SIGNED_URL_TTL_SECONDS")
    if raw is None:
        raw = os.getenv("SHARE_SIGNED_URL_TTL_SECONDS", "120")
    try:
        return max(1, min(120, int(raw)))
    except (TypeError, ValueError):
        return 120


def _public_anon_share_disabled():
    return HTTPException(403, public_anon_share_disabled_detail())

Id = Annotated[str, Field(min_length=1, max_length=512)]
Sha256 = Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]
Permission = Literal["view", "edit"]
Password = Annotated[str, Field(max_length=1024)]
ExpiryHours = Annotated[FiniteFloat, Field(ge=0, le=2_000_000_000_000)]


class ShareSettings(BaseModel):
    permission: Permission = "view"
    allowMathOcr: bool = False
    password: Password | None = None
    expiresInHours: ExpiryHours | None = None


class CreateShare(ShareSettings):
    workspaceId: Id


class PatchShare(ShareSettings):
    clearPassword: bool = False
    clearExpiry: bool = False


class UnlockShare(BaseModel):
    password: Password


def _now() -> int:
    return int(time.time())


_UNFILTERED = object()


def _frame_text(message: dict) -> str:
    return json.dumps(message, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


@dataclass(slots=True, frozen=True)
class _EncodedFrame:
    text: str
    byte_length: int
    message: dict[str, Any]

    def __getitem__(self, key: str) -> Any:
        return self.message[key]

    def get(self, key: str, default: Any = None) -> Any:
        return self.message.get(key, default)

    @property
    def fits(self) -> bool:
        return self.byte_length <= _MAX_FRAME_BYTES


def _encode_frame(message: dict[str, Any]) -> _EncodedFrame:
    text = _frame_text(message)
    return _EncodedFrame(text=text, byte_length=len(text.encode("utf-8")), message=message)


def _is_compact_stroke_op(message: dict[str, Any]) -> bool:
    if message.get("type") != "op":
        return False
    op = message.get("op")
    if not isinstance(op, dict):
        return False
    if op.get("collection") != "strokes" or op.get("action") != "put":
        return False
    value = op.get("value")
    return isinstance(value, dict) and isinstance(value.get("points"), dict)


def _frame_for_codec(
    message: dict[str, Any], compact_strokes: bool, cache: dict[bool, _EncodedFrame],
) -> _EncodedFrame:
    if not _is_compact_stroke_op(message):
        frame = cache.get(True)
        if frame is None:
            frame = _encode_frame(message)
            cache[True] = frame
            cache[False] = frame
        return frame
    frame = cache.get(compact_strokes)
    if frame is None:
        if compact_strokes:
            frame = _encode_frame(message)
        else:
            frame = _encode_frame({**message, "op": legacy_room_stroke(message["op"])})
        cache[compact_strokes] = frame
    return frame


def _fits_frame(message: dict) -> bool:
    return len(_frame_text(message).encode("utf-8")) <= _MAX_FRAME_BYTES


def _expiry(hours: float | None, now: int) -> int | None:
    return None if hours is None else now + math.ceil(hours * 3600)


def _active(share: dict | None) -> bool:
    return share is not None and share["revoked_at"] is None and (
        share["expires_at"] is None or share["expires_at"] > _now()
    )


def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def _password_digest(password: str, salt: bytes, algorithm: str) -> str:
    encoded = password.encode()
    if algorithm == "scrypt":
        digest = hashlib.scrypt(encoded, salt=salt, n=2**14, r=8, p=1)
    elif algorithm == "pbkdf2":
        digest = hashlib.pbkdf2_hmac("sha256", encoded, salt, _PBKDF2_ITERATIONS)
    else:
        raise ValueError("Unknown password hashing algorithm")
    return f"{algorithm}:{digest.hex()}"


def _password_fields(password: str | None) -> tuple[str | None, str | None]:
    if password is None:
        return None, None
    salt = secrets.token_bytes(16)
    try:
        digest = _password_digest(password, salt, "scrypt")
    except (AttributeError, NotImplementedError, ValueError):
        digest = _password_digest(password, salt, "pbkdf2")
    return salt.hex(), digest


def _verify_password(share: dict, password: str) -> bool:
    stored = share["password_hash"]
    if stored is None:
        return True
    try:
        digest = _password_digest(password, bytes.fromhex(share["password_salt"]), stored.split(":", 1)[0])
    except (AttributeError, NotImplementedError, ValueError):
        return False
    return hmac.compare_digest(digest, stored)


def _parse_ip(raw: str) -> IPv4Address | IPv6Address | None:
    try:
        addr = ip_address(raw.strip())
    except ValueError:
        return None
    if isinstance(addr, IPv6Address) and addr.ipv4_mapped is not None:
        return addr.ipv4_mapped
    return addr


def _client_ip(connection: Request | WebSocket) -> str:
    peer_host = connection.client.host if connection.client and connection.client.host else ""
    if not peer_host:
        return "unknown"
    peer_ip = _parse_ip(peer_host)
    trusted = trusted_proxy_networks()
    if peer_ip is None or not trusted or not any(peer_ip in net for net in trusted):
        return str(peer_ip) if peer_ip is not None else peer_host

    xff = connection.headers.get("x-forwarded-for")
    if xff is not None:
        if not xff.strip():
            return str(peer_ip)
        for hop in reversed(xff.split(",")):
            hop_ip = _parse_ip(hop)
            if hop_ip is None:
                return str(peer_ip)
            if not any(hop_ip in net for net in trusted):
                return str(hop_ip)
        return str(peer_ip)

    real_ip = _parse_ip(connection.headers.get("x-real-ip", ""))
    return str(real_ip) if real_ip is not None else str(peer_ip)


class SlidingWindow:
    def __init__(
        self,
        *,
        limit: int = _WINDOW_LIMIT,
        window_seconds: int = _WINDOW_SECONDS,
        max_entries: int = _WINDOW_MAX_ENTRIES,
    ):
        self._limit = limit
        self._window_seconds = window_seconds
        self._max_entries = max(1, max_entries)
        self._entries: OrderedDict[str, deque[float]] = OrderedDict()
        self._next_sweep = 0.0
        self._lock = Lock()

    def _sweep_expired(self, cutoff: float) -> None:
        expired = [k for k, hits in self._entries.items() if not hits or hits[-1] <= cutoff]
        for k in expired:
            del self._entries[k]

    def check(self, key: str, *, record: bool = False) -> None:
        with self._lock:
            now = time.monotonic()
            cutoff = now - self._window_seconds
            if now >= self._next_sweep:
                self._sweep_expired(cutoff)
                self._next_sweep = now + self._window_seconds
            hits = self._entries.get(key)
            if hits is not None:
                while hits and hits[0] <= cutoff:
                    hits.popleft()
                if len(hits) >= self._limit:
                    self._entries.move_to_end(key)
                    wait = max(1, math.ceil(hits[0] - cutoff))
                    raise HTTPException(429, "Too many requests", headers={"Retry-After": str(wait)})
            if record:
                if hits is None:
                    if len(self._entries) >= self._max_entries:
                        self._sweep_expired(cutoff)
                        while len(self._entries) >= self._max_entries:
                            self._entries.popitem(last=False)
                    hits = deque()
                    self._entries[key] = hits
                else:
                    self._entries.move_to_end(key)
                hits.append(now)
            elif hits is not None:
                if not hits:
                    del self._entries[key]
                else:
                    self._entries.move_to_end(key)


def _resources(document: dict) -> list[dict]:
    workspace = document.get("workspace")
    resources = workspace.get("resources") if isinstance(workspace, dict) and "resources" in workspace else document.get("resources")
    return [resource for resource in resources if isinstance(resource, dict)] if isinstance(resources, list) else []


def _references(value: Any, fields: frozenset[str]):
    pending = [value]
    while pending:
        item = pending.pop()
        if isinstance(item, dict):
            for key, child in item.items():
                if key in fields:
                    yield child
                if isinstance(child, (dict, list)):
                    pending.append(child)
        elif isinstance(item, list):
            pending.extend(item)


@dataclass(slots=True)
class WorkspaceScope:
    workspace: dict
    documents: dict[str, dict]
    blob_hashes: set[str]
    resource_targets: set[str]
    annotations: dict[str, list[dict]] = field(default_factory=dict)
    versions: dict[str, dict[str, dict]] = field(default_factory=dict)
    cursor: int = 0
    privacy: CanvasPrivacy = field(default_factory=CanvasPrivacy)
    blob_authors: dict[str, set[str]] = field(default_factory=dict)

    def allows_target(self, target: Any) -> bool:
        if not isinstance(target, str):
            return False
        if target in self.documents:
            return True
        prefix, sep, remainder = target.partition(":")
        if sep and prefix == "workspace-canvas":
            doc_id, canvas_sep, canvas_id = remainder.partition(":")
            return bool(canvas_sep and canvas_id and doc_id in self.documents) or target in self.resource_targets
        if sep and prefix in {"board", "pdf-scratch-doc", "pdf-page", "pdf-scratch-page", "docx-page"}:
            if prefix == "pdf-scratch-doc" and target in self.resource_targets:
                return True
            if prefix in {"pdf-page", "pdf-scratch-page", "docx-page"}:
                remainder, _, page = remainder.rpartition(":")
                if not page.isascii() or not page.isdecimal() or page.startswith("0"):
                    return False
            return remainder in self.documents
        return target in self.resource_targets


def resolve_workspace_scope(document_rows: list[dict], workspace_id: str) -> WorkspaceScope:
    documents = {
        doc["id"]: doc for doc in document_rows
        if doc.get("deleted") is not True and doc.get("trashedAt") is None
        and (doc["id"] == workspace_id or doc.get("parentWorkspaceId") == workspace_id)
    }
    workspace = documents.get(workspace_id)
    if workspace is None or workspace.get("parentWorkspaceId") is not None:
        raise HTTPException(404, "Workspace not found")
    resource_targets = {
        resource[key] for resource in _resources(workspace)
        if resource.get("docId") is None or (
            isinstance(resource["docId"], str) and resource["docId"] in documents
        )
        for key in ("id", "targetId", "legacyTargetId") if isinstance(resource.get(key), str)
    }
    hashes = {
        digest for doc in documents.values()
        if isinstance(digest := doc.get("sourceSha256"), str) and SHA256_RE.fullmatch(digest)
    }
    return WorkspaceScope(workspace, dict(sorted(documents.items())), hashes, resource_targets)


def load_workspace_annotations(db, run, owner, scope, *, blobs_only, pending_snapshots=None, viewer=None, privacy=None,
                               legacy_public=False, governed=False):
    privacy = privacy or canvas_privacy(db, run, owner, scope.workspace["id"])
    if blobs_only:
        winners = db.read_share_annotation_winners(run, owner, list(scope.documents), blobs_only=True,
                                                   workspace_id=scope.workspace["id"])
    else:
        winners = db.read_share_annotation_winners_from_snapshot(
            run, owner, scope.workspace["id"], list(scope.documents), pending_snapshots=pending_snapshots,
        )
    if not blobs_only:
        scope.annotations = {collection: [] for collection in SHARE_ANNOTATIONS}
        scope.versions = {collection: {} for collection in SHARE_ANNOTATIONS}
        scope.cursor = db.read_owner_cursor(run, owner, scope.workspace["id"])
    operations = [op for _, op in sorted(winners.items())]
    if governed:
        operations = canvas_authorship(db, run, owner, scope.workspace["id"], operations)
    for op in operations:
        op = privacy.filter_op(op, viewer)
        if op is None:
            continue
        collection = op["collection"]
        if not blobs_only:
            scope.versions[collection][op["entityId"]] = {
                "timestamp": op["timestamp"], "opId": op["opId"], "documentId": op["documentId"],
            }
        value = op.get("value")
        if op["action"] != "put" or not isinstance(value, dict) or value.get("deleted") is True:
            continue
        if not blobs_only:
            if legacy_public and "authorName" in value:
                value = {key: item for key, item in value.items() if key not in {"authorUserId", "authorName"}}
            scope.annotations[collection].append(value)
        if collection in {"images", "clips"}:
            hashes = {
                digest for digest in _references(value, _BLOB_FIELDS)
                if isinstance(digest, str) and SHA256_RE.fullmatch(digest)
            }
            scope.blob_hashes.update(hashes)
            authors = {author for author in (op.get("authorUserId"), value.get("authorUserId")) if isinstance(author, str)}
            for digest in hashes:
                scope.blob_authors.setdefault(digest, set()).update(authors)


def validate_share_operation(db, run, owner, scope: WorkspaceScope, op: dict, *, actor=None) -> bool:
    if op.get("documentId") not in scope.documents:
        return False
    collection, entity_id = op["collection"], op["entityId"]
    if collection == "documents":
        if entity_id not in scope.documents:
            return False
    elif collection not in SHARE_ANNOTATIONS:
        return False
    else:
        previous_document = db.read_share_entity_document(run, owner, collection, entity_id)
        if previous_document is not None and previous_document not in scope.documents:
            return False
    workspace_id = op.get("workspaceId")
    if workspace_id is not None and workspace_id != scope.workspace["id"]:
        return False
    value = op.get("value")
    if value is None:
        return True
    target_scope_value = value
    if collection == "spatialLinks":
        target_scope_value = dict(value)
        for endpoint in ("from", "to"):
            anchor = value.get(endpoint)
            if isinstance(anchor, dict) and anchor.get("kind") == "video-timestamp":
                # Resource anchors use doc:<workspace> instead of a canvas ID.
                if anchor.get("targetId") == f"doc:{scope.workspace['id']}" and anchor.get("docId") == scope.workspace["id"]:
                    target_scope_value[endpoint] = {key: item for key, item in anchor.items() if key != "targetId"}
                continue
            if not isinstance(anchor, dict) or anchor.get("kind") != "document":
                continue
            doc_id = anchor.get("docId")
            if not isinstance(doc_id, str) or not doc_id or anchor.get("targetId") != f"doc:{doc_id}":
                return False
            # The document anchor carries a reference, without granting access to its target.
            target_scope_value[endpoint] = {key: item for key, item in anchor.items() if key != "targetId"}
    if any(not scope.allows_target(target) for target in _references(target_scope_value, frozenset({"targetId", "legacyTargetId"}))):
        return False
    hashes = [digest for digest in _references(value, _BLOB_FIELDS) if digest is not None]
    if any(not isinstance(digest, str) or not SHA256_RE.fullmatch(digest) for digest in hashes):
        return False
    if not scope.blob_hashes.issuperset(hashes):
        visible = scope if actor is None else WorkspaceScope(scope.workspace, scope.documents, set(scope.blob_hashes), scope.resource_targets)
        load_workspace_annotations(db, run, owner, visible, blobs_only=True, viewer=actor)
        if not visible.blob_hashes.issuperset(hashes):
            if not actor or collection not in {"images", "clips"}:
                return False
            missing = set(hashes) - visible.blob_hashes
            identifiers, args = db._ids(missing)
            owned = {row["sha256"] for row in run(f"SELECT sha256 FROM blob_owners WHERE owner = ? AND sha256 IN ({identifiers})",
                                                  (actor, args))}
            if owned != missing:
                return False
    if collection == "documents":
        if any(resource.get("docId") is not None and (
            not isinstance(resource["docId"], str) or resource["docId"] not in scope.documents
        ) for resource in _resources(value)):
            return False
        parent = value.get("parentWorkspaceId")
        return parent is None or (isinstance(parent, str) and parent in scope.documents)
    if collection in {"docRefs", "pageFrames"} and (not isinstance(value.get("docId"), str) or not value["docId"]):
        return False
    fields = ("documentId", "workspaceId", "parentWorkspaceId") if collection in {"docRefs", "pageFrames"} else (
        "documentId", "docId", "workspaceId", "parentWorkspaceId"
    )
    return all(
        value.get(key) is None or (isinstance(value[key], str) and value[key] in scope.documents)
        for key in fields
    )


def _config(share: dict) -> dict:
    config = {
        "permission": share["permission"], "allowMathOcr": bool(share["allow_math_ocr"]),
        "expiresAt": share["expires_at"],
    }
    if share.get("link_access") is not None:
        config.update(link_access=share["link_access"], allow_fork_export=can_fork_export(share),
                      protect_owner_layer=bool(share["protect_owner_layer"]))
    return config


def _viewer_config(share, role):
    config = _config(share)
    if share.get("link_access") is not None:
        config["permission"] = "edit" if role in {"owner", "admin", "editor"} else "view"
        config["allow_fork_export"] = can_fork_export(share, role)
    return config


def _bootstrap_share(share: dict, participants: list[dict], role=None) -> dict:
    return {
        "id": share["id"], "workspaceId": share["workspace_id"], **(_viewer_config(share, role) if role else _config(share)),
        "hasPassword": share["password_hash"] is not None, "activeCount": len(participants),
    }


def build_workspace_bootstrap(scope: WorkspaceScope, share: dict, participants: list[dict], *, role=None) -> dict:
    return {
        "share": _bootstrap_share(share, participants, role),
        "cursor": scope.cursor, "workspace": scope.workspace, "documents": list(scope.documents.values()),
        **scope.annotations, "versions": scope.versions,
        "blobHashes": sorted(scope.blob_hashes), "participants": participants,
    }


def _share_bootstrap_response(scope: WorkspaceScope, share: dict, participants: list[dict], *, role=None) -> JSONResponse:
    return JSONResponse(build_workspace_bootstrap(scope, share, participants, role=role))


class Point(BaseModel):
    x: FiniteFloat
    y: FiniteFloat
    p: FiniteFloat | None = None
    t: FiniteFloat | None = None


class Viewport(BaseModel):
    x: FiniteFloat
    y: FiniteFloat
    zoom: FiniteFloat
    centerX: FiniteFloat | None = None
    centerY: FiniteFloat | None = None
    visibleWidth: FiniteFloat | None = Field(default=None, gt=0)
    visibleHeight: FiniteFloat | None = Field(default=None, gt=0)
    scrollY: FiniteFloat | None = None
    pageOffsetRatio: FiniteFloat | None = Field(default=None, ge=0, le=1)
    pageCenterXRatio: FiniteFloat | None = None
    visiblePageWidth: FiniteFloat | None = Field(default=None, gt=0)
    visiblePageHeight: FiniteFloat | None = Field(default=None, gt=0)
    paneId: Id | None = None


class Hello(BaseModel):
    type: Literal["hello"]
    nickname: str | None = Field(default=None, max_length=80)
    color: str | None = Field(default=None, max_length=7)
    activeTargetId: Id | None = None
    page: int | None = None
    viewport: Viewport | None = None
    avatarUrl: str | None = Field(default=None, max_length=2048)

    @field_validator("avatarUrl")
    @classmethod
    def validate_avatar_url(cls, value: str | None) -> str | None:
        if value is not None and _sanitize_avatar_url(value) is None:
            raise ValueError("avatarUrl must use http or https")
        return value


class Position(BaseModel):
    type: Literal["cursor"]
    targetId: Id
    x: FiniteFloat
    y: FiniteFloat
    tool: Id
    active: bool | None = None
    page: int | None = None
    ts: FiniteFloat


class Trail(BaseModel):
    targetId: Id
    strokeColor: Id
    size: FiniteFloat
    points: list[Point]
    ts: FiniteFloat


class StrokeLive(Trail):
    type: Literal["stroke-live"]
    strokeId: Id
    phase: Literal["start", "move", "end", "cancel"]
    tool: Id
    opacity: FiniteFloat
    layerId: Id | None = None


class Laser(Trail):
    type: Literal["laser"]
    trailId: Id


class ViewportUpdate(BaseModel):
    type: Literal["viewport"]
    activeTargetId: Id
    page: int | None = None
    viewport: Viewport
    ts: FiniteFloat


class ViewportRequest(BaseModel):
    type: Literal["viewport_request"]
    targetClientId: Id | None = None


class Spotlight(BaseModel):
    type: Literal["spotlight"]


class FollowState(BaseModel):
    type: Literal["follow_state"]
    followingClientId: Id | None


class PresentationState(BaseModel):
    type: Literal["presentation_state"]
    active: bool


_EPHEMERAL = TypeAdapter(Annotated[
    Hello | Position | StrokeLive | Laser | ViewportUpdate | ViewportRequest | Spotlight | FollowState | PresentationState,
    Field(discriminator="type"),
])


@dataclass(slots=True)
class _Participant:
    client_id: str
    nickname: str
    color: str
    role: str
    session_expires_at: int | None = None
    active_target_id: str | None = None
    page: int | None = None
    available_blobs: set[str] = field(default_factory=set)
    queue: asyncio.Queue = field(default_factory=lambda: asyncio.Queue(maxsize=_MAX_PENDING_MESSAGES))
    closing: bool = False
    compact_strokes: bool = False
    viewport: dict | None = None
    following_client_id: str | None = None
    user_id: str | None = None
    author_name: str | None = None
    via_token: bool = True
    avatar_url: str | None = None

    def identity(self) -> dict:
        identity = {"clientId": self.client_id, "nickname": self.nickname, "color": self.color}
        if self.avatar_url:
            identity["avatarUrl"] = self.avatar_url
        return identity

    def details(self, blob_hashes: set[str]) -> dict:
        return {
            **self.identity(), "role": self.role, "activeTargetId": self.active_target_id, "page": self.page,
            "availableBlobs": sorted(self.available_blobs & blob_hashes),
        }

    def snapshot(self, worker_id: str) -> dict[str, Any]:
        return {
            **self.identity(),
            "role": self.role,
            "workerId": worker_id,
            "activeTargetId": self.active_target_id,
            "page": self.page,
            "availableBlobs": sorted(self.available_blobs),
            "viewport": self.viewport,
            "followingClientId": self.following_client_id,
        }

    def _prepare_frame(self, message: dict | _EncodedFrame) -> _EncodedFrame:
        if isinstance(message, _EncodedFrame):
            return message
        if not self.compact_strokes and _is_compact_stroke_op(message):
            message = {**message, "op": legacy_room_stroke(message["op"])}
        return _encode_frame(message)

    def send(self, message: dict | _EncodedFrame) -> None:
        if not self.closing:
            if self.queue.full():
                self.close(4429)
            else:
                self.queue.put_nowait((self._prepare_frame(message), None))

    async def send_async(self, message: dict | _EncodedFrame, *, timeout: float = 10.0) -> None:
        if not self.closing:
            frame = self._prepare_frame(message)
            try:
                await asyncio.wait_for(self.queue.put((frame, None)), timeout=timeout)
            except TimeoutError:
                self.close(4429)

    def close(self, code: int, message: dict | _EncodedFrame | None = None) -> None:
        if not self.closing:
            self.closing = True
            self.available_blobs.clear()
            while not self.queue.empty():
                self.queue.get_nowait()
            frame = None if message is None else self._prepare_frame(message)
            self.queue.put_nowait((frame, code))


class _OpFrameCache:
    """Cache privacy-filtered, codec-specific frames across peers for one operation."""

    __slots__ = ("_op", "_privacy", "_client_id", "_cursor", "_filtered", "_events", "_frames")

    def __init__(self, op: dict[str, Any], privacy: CanvasPrivacy, *, client_id: str, cursor: int | None = None):
        self._op = op
        self._privacy = privacy
        self._client_id = client_id
        self._cursor = cursor
        self._filtered: dict[str | None, dict[str, Any] | None] = {}
        self._events: dict[Any, dict[str, Any]] = {}
        self._frames: dict[Any, dict[bool, _EncodedFrame]] = {}

    def frame_for(self, peer: _Participant) -> _EncodedFrame | None:
        viewer = peer.user_id
        if viewer not in self._filtered:
            self._filtered[viewer] = self._privacy.filter_op(self._op, viewer)
        rendered = self._filtered[viewer]
        if rendered is None:
            return None
        content_key = _UNFILTERED if rendered is self._op or rendered == self._op else viewer
        event = self._events.get(content_key)
        if event is None:
            encoded_op = encode_room_stroke(rendered)
            if self._cursor is not None:
                encoded_op = {**encoded_op, "cursor": self._cursor}
            event = {"type": "op", "clientId": self._client_id, "op": encoded_op}
            self._events[content_key] = event
        codec_cache = self._frames.setdefault(content_key, {})
        return _frame_for_codec(event, peer.compact_strokes, codec_cache)


@dataclass(slots=True)
class _RemotePeer:
    client_id: str
    nickname: str
    color: str
    role: str
    worker_id: str
    active_target_id: str | None = None
    page: int | None = None
    available_blobs: set[str] = field(default_factory=set)
    viewport: dict | None = None
    following_client_id: str | None = None
    avatar_url: str | None = None

    def details(self, blob_hashes: set[str] | None) -> dict:
        blobs = sorted(self.available_blobs & blob_hashes) if blob_hashes is not None else sorted(self.available_blobs)
        details = {
            "clientId": self.client_id,
            "nickname": self.nickname,
            "color": self.color,
            "role": self.role,
            "activeTargetId": self.active_target_id,
            "page": self.page,
            "availableBlobs": blobs,
        }
        if self.avatar_url:
            details["avatarUrl"] = self.avatar_url
        return details


@dataclass(slots=True)
class _Room:
    share: dict
    scope: WorkspaceScope
    cursor: int = 0
    peers: dict[str, _Participant] = field(default_factory=dict)
    checked_cursor: int = 0
    private_layers: dict[str, str] = field(default_factory=dict)
    private_strokes: dict[str, str] = field(default_factory=dict)
    presentation_mode: bool = False
    presenter_client_id: str | None = None
    hub: Any = None

    def _remote_peers(self) -> dict[str, _RemotePeer]:
        if self.hub is None:
            return {}
        return self.hub.remote_peers(self.share["id"])

    def participants(self, blob_hashes: set[str] | None = None) -> list[dict]:
        scope = self.scope.blob_hashes if blob_hashes is None else blob_hashes
        local = [peer.details(scope) for peer in self.peers.values() if not peer.closing]
        remote_map = self._remote_peers()
        if not remote_map:
            return local
        local_ids = {peer["clientId"] for peer in local}
        remote = [peer.details(scope) for client_id, peer in remote_map.items() if client_id not in local_ids]
        return local + remote

    def broadcast(
        self,
        message: dict | _EncodedFrame,
        *,
        except_peer: _Participant | None = None,
        except_client_id: str | None = None,
        viewer: str | None = None,
        relay: bool = True,
    ) -> None:
        excluded = except_peer.client_id if except_peer is not None else except_client_id
        cache: dict[bool, _EncodedFrame] | None = None if isinstance(message, _EncodedFrame) else {}
        for peer in self.peers.values():
            if (
                peer is except_peer
                or peer.closing
                or (excluded is not None and peer.client_id == excluded)
                or (viewer is not None and peer.user_id != viewer)
            ):
                continue
            frame = message if cache is None else _frame_for_codec(message, peer.compact_strokes, cache)
            peer.send(frame)
        if relay and self.hub is not None:
            payload = message.message if isinstance(message, _EncodedFrame) else message
            self.hub.publish_room_broadcast(
                self.share["id"], payload, except_client_id=excluded, viewer=viewer,
            )

    def request_viewport(self, requester: _Participant, target_id: str | None) -> None:
        for target in self.peers.values():
            if target is requester or target.closing or (target_id and target_id != target.client_id):
                continue
            if target.viewport:
                requester.send(target.viewport)
            target.send({
                "type": "viewport_request", "clientId": requester.client_id, "targetClientId": target.client_id,
            })
        remote_map = self._remote_peers()
        if remote_map and self.hub is not None:
            for remote in remote_map.values():
                if target_id and target_id != remote.client_id:
                    continue
                if remote.viewport:
                    requester.send(remote.viewport)
            if target_id is None or target_id in remote_map:
                self.hub.publish_viewport_request(self.share["id"], requester.client_id, target_id)

    def set_following(self, peer: _Participant, target_id: str | None) -> None:
        remote_map = self._remote_peers()
        target = self.peers.get(target_id) if target_id else None
        remote_target = remote_map.get(target_id) if (target_id and target is None) else None
        if target is peer or (target is None and remote_target is None) or (target is not None and target.closing):
            target_id = None
        else:
            # The room serializes requests. Break the older edge before publishing a new cycle.
            visited: set[str] = set()
            current = target if target is not None else remote_target
            while current is not None and current.following_client_id:
                next_id = current.following_client_id
                if next_id == peer.client_id:
                    if isinstance(current, _Participant):
                        self.set_following(current, None)
                    break
                if next_id in visited:
                    break
                visited.add(next_id)
                current = self.peers.get(next_id) or remote_map.get(next_id)
        peer.following_client_id = target_id
        if self.hub is not None:
            self.hub.publish_peer_upsert(self.share["id"], peer)
        self.broadcast({"type": "follow_state", "clientId": peer.client_id, "followingClientId": target_id})

    def presence(self) -> None:
        participants = self.participants()
        frame = _encode_frame({"type": "presence", "participants": participants})
        if frame.fits:
            self.broadcast(frame, relay=False)
            return
        # A full room can exceed one frame when several peers advertise large inventories.
        self.broadcast({"type": "presence", "participants": _presence_without_blobs(participants)}, relay=False)
        for participant in participants:
            if participant["availableBlobs"]:
                self.broadcast({
                    "type": "p2p_have", "fromPeerId": participant["clientId"],
                    "blobHashes": participant["availableBlobs"],
                }, relay=False)


def _presence_without_blobs(participants: list[dict]) -> list[dict]:
    return [{**participant, "availableBlobs": []} for participant in participants]


class ShareRoomHub:
    """Manage WebSocket membership and bounded outbound queues with optional multi-worker pub/sub."""

    def __init__(
        self,
        *,
        max_participants: int | None = None,
        broker: RealtimeBroker | None = None,
    ):
        if max_participants is None:
            self.max_participants = room_max_participants()
        else:
            if not (MIN_ROOM_MAX_PARTICIPANTS <= max_participants <= MAX_ROOM_MAX_PARTICIPANTS):
                raise ValueError(
                    f"max_participants must be between {MIN_ROOM_MAX_PARTICIPANTS} and {MAX_ROOM_MAX_PARTICIPANTS}"
                )
            self.max_participants = max_participants
        self.broker: RealtimeBroker = broker if broker is not None else InMemoryRealtimeBroker()
        self.rooms: dict[str, _Room] = {}
        self._remote_peers: dict[str, dict[str, _RemotePeer]] = {}
        self._room_presenters: dict[str, str] = {}
        self.on_commit = None
        self._unsubscribe_broker: Callable[[], None] | None = None
        if self.broker.is_shared:
            self._unsubscribe_broker = self.broker.subscribe(ROOM_CHANNEL, self._handle_broker_event)

    def remote_peers(self, share_id: str) -> dict[str, _RemotePeer]:
        return self._remote_peers.get(share_id, {})

    def total_participants(self, share_id: str) -> int:
        room = self.rooms.get(share_id)
        local_ids = {peer.client_id for peer in room.peers.values() if not peer.closing} if room is not None else set()
        remote_ids = set(self._remote_peers.get(share_id, ()))
        return len(local_ids | remote_ids)

    def publish_peer_upsert(self, share_id: str, peer: _Participant) -> None:
        if self.broker.is_shared:
            self.broker.publish_soon(ROOM_CHANNEL, {
                "kind": "peer_upsert",
                "shareId": share_id,
                "peer": peer.snapshot(self.broker.worker_id),
            })

    def publish_peer_leave(self, share_id: str, client_id: str) -> None:
        if self.broker.is_shared:
            self.broker.publish_soon(ROOM_CHANNEL, {
                "kind": "peer_leave",
                "shareId": share_id,
                "clientId": client_id,
                "workerId": self.broker.worker_id,
            })

    def publish_room_broadcast(
        self, share_id: str, message: dict, *, except_client_id: str | None = None, viewer: str | None = None,
    ) -> None:
        if self.broker.is_shared:
            self.broker.publish_soon(ROOM_CHANNEL, {
                "kind": "room_broadcast",
                "shareId": share_id,
                "message": message,
                "exceptClientId": except_client_id,
                "viewer": viewer,
            })

    def publish_room_direct(self, share_id: str, to_peer_id: str, message: dict) -> None:
        if self.broker.is_shared:
            self.broker.publish_soon(ROOM_CHANNEL, {
                "kind": "room_direct",
                "shareId": share_id,
                "toPeerId": to_peer_id,
                "message": message,
            })

    def publish_room_op(self, share_id: str, client_id: str, op: dict, cursor: int) -> None:
        if self.broker.is_shared:
            self.broker.publish_soon(ROOM_CHANNEL, {
                "kind": "room_op",
                "shareId": share_id,
                "clientId": client_id,
                "op": op,
                "cursor": cursor,
            })

    def publish_viewport_request(self, share_id: str, requester_id: str, target_id: str | None) -> None:
        if self.broker.is_shared:
            self.broker.publish_soon(ROOM_CHANNEL, {
                "kind": "room_viewport_request",
                "shareId": share_id,
                "requesterClientId": requester_id,
                "targetClientId": target_id,
            })

    def publish_disconnect_member(self, workspace_id: str, account: str) -> None:
        if self.broker.is_shared:
            self.broker.publish_soon(ROOM_CHANNEL, {
                "kind": "workspace_disconnect_member",
                "workspaceId": workspace_id,
                "account": account,
            })

    def on_shutdown(self) -> None:
        if self.broker.is_shared:
            self.broker.publish_soon(ROOM_CHANNEL, {
                "kind": "worker_leave",
                "workerId": self.broker.worker_id,
            })

    def _handle_broker_event(self, event: dict[str, Any]) -> None:
        kind = event.get("kind")
        if kind == "peer_upsert":
            share_id = event.get("shareId")
            raw = event.get("peer")
            if not isinstance(share_id, str) or not isinstance(raw, dict):
                return
            client_id = raw.get("clientId")
            worker_id = raw.get("workerId")
            if not isinstance(client_id, str) or not isinstance(worker_id, str):
                return
            remote = _RemotePeer(
                client_id=client_id,
                nickname=raw.get("nickname") if isinstance(raw.get("nickname"), str) else "",
                color=raw.get("color") if isinstance(raw.get("color"), str) else _PALETTE[0],
                role=raw.get("role") if isinstance(raw.get("role"), str) else "guest",
                worker_id=worker_id,
                active_target_id=raw.get("activeTargetId") if isinstance(raw.get("activeTargetId"), str) else None,
                page=raw.get("page") if isinstance(raw.get("page"), int) else None,
                available_blobs={
                    digest for digest in raw.get("availableBlobs", ()) if isinstance(digest, str)
                },
                viewport=raw.get("viewport") if isinstance(raw.get("viewport"), dict) else None,
                following_client_id=raw.get("followingClientId")
                if isinstance(raw.get("followingClientId"), str) else None,
                avatar_url=_sanitize_avatar_url(raw.get("avatarUrl")),
            )
            self._remote_peers.setdefault(share_id, {})[client_id] = remote
            room = self.rooms.get(share_id)
            if room is not None and room.peers:
                room.presence()
        elif kind == "peer_leave":
            share_id = event.get("shareId")
            client_id = event.get("clientId")
            if not isinstance(share_id, str) or not isinstance(client_id, str):
                return
            peers = self._remote_peers.get(share_id)
            if peers is not None:
                peers.pop(client_id, None)
                if not peers:
                    self._remote_peers.pop(share_id, None)
            if self._room_presenters.get(share_id) == client_id:
                self._room_presenters.pop(share_id, None)
            room = self.rooms.get(share_id)
            if room is not None and room.peers:
                for follower in room.peers.values():
                    if follower.following_client_id == client_id:
                        room.set_following(follower, None)
                room.presence()
        elif kind == "worker_leave":
            worker_id = event.get("workerId")
            if not isinstance(worker_id, str):
                return
            for share_id in list(self._remote_peers):
                peers = self._remote_peers[share_id]
                removed = [cid for cid, peer in peers.items() if peer.worker_id == worker_id]
                for cid in removed:
                    peers.pop(cid, None)
                if not peers:
                    self._remote_peers.pop(share_id, None)
                if removed:
                    if self._room_presenters.get(share_id) in removed:
                        self._room_presenters.pop(share_id, None)
                    room = self.rooms.get(share_id)
                    if room is not None and room.peers:
                        if room.presenter_client_id in removed:
                            room.presentation_mode = False
                            room.presenter_client_id = None
                            room.broadcast(
                                {"type": "presentation_state", "active": False, "presenterClientId": None},
                                relay=False,
                            )
                        room.presence()
        elif kind == "room_broadcast":
            share_id = event.get("shareId")
            message = event.get("message")
            if not isinstance(share_id, str) or not isinstance(message, dict):
                return
            room = self.rooms.get(share_id)
            if message.get("type") == "presentation_state":
                active = bool(message.get("active"))
                presenter_id = message.get("presenterClientId")
                if active and isinstance(presenter_id, str):
                    self._room_presenters[share_id] = presenter_id
                    if room is not None:
                        room.presentation_mode = True
                        room.presenter_client_id = presenter_id
                else:
                    self._room_presenters.pop(share_id, None)
                    if room is not None:
                        room.presentation_mode = False
                        room.presenter_client_id = None
            if room is not None and room.peers:
                except_id = event.get("exceptClientId")
                viewer = event.get("viewer")
                room.broadcast(
                    message,
                    except_client_id=except_id if isinstance(except_id, str) else None,
                    viewer=viewer if isinstance(viewer, str) else None,
                    relay=False,
                )
        elif kind == "room_direct":
            share_id = event.get("shareId")
            to_peer_id = event.get("toPeerId")
            message = event.get("message")
            if not isinstance(share_id, str) or not isinstance(to_peer_id, str) or not isinstance(message, dict):
                return
            room = self.rooms.get(share_id)
            if room is not None:
                target = room.peers.get(to_peer_id)
                if target is not None and not target.closing:
                    target.send(message)
        elif kind == "room_op":
            share_id = event.get("shareId")
            client_id = event.get("clientId")
            op = event.get("op")
            cursor = event.get("cursor")
            if (not isinstance(share_id, str) or not isinstance(client_id, str)
                    or not isinstance(op, dict) or not isinstance(cursor, int)):
                return
            room = self.rooms.get(share_id)
            if room is None or not room.peers:
                return
            if cursor > room.cursor:
                room.cursor = cursor
            privacy = room.scope.privacy if room.scope is not None else CanvasPrivacy()
            for target in room.peers.values():
                if target.closing or target.client_id == client_id:
                    continue
                rendered = privacy.filter_op(op, target.user_id)
                if rendered is None:
                    continue
                rendered = encode_room_stroke(rendered)
                outbound = {"type": "op", "clientId": client_id, "op": {**rendered, "cursor": cursor}}
                if _fits_frame(outbound):
                    target.send(outbound)
        elif kind == "room_viewport_request":
            share_id = event.get("shareId")
            requester_id = event.get("requesterClientId")
            target_id = event.get("targetClientId")
            if not isinstance(share_id, str) or not isinstance(requester_id, str):
                return
            room = self.rooms.get(share_id)
            if room is None:
                return
            for target in room.peers.values():
                if target.closing or target.client_id == requester_id:
                    continue
                if isinstance(target_id, str) and target_id != target.client_id:
                    continue
                if target.viewport:
                    self.publish_room_direct(share_id, requester_id, target.viewport)
                target.send({
                    "type": "viewport_request", "clientId": requester_id, "targetClientId": target.client_id,
                })
        elif kind == "room_configure":
            share = event.get("share")
            if isinstance(share, dict) and isinstance(share.get("id"), str):
                self.configure(share, relay=False)
        elif kind == "room_close":
            share_id = event.get("shareId")
            reason = event.get("reason")
            code = event.get("code", 4410)
            if isinstance(share_id, str) and isinstance(reason, str) and isinstance(code, int):
                self.close(share_id, reason, code=code, relay=False)
        elif kind == "workspace_disconnect_member":
            workspace_id = event.get("workspaceId")
            account = event.get("account")
            if not isinstance(workspace_id, str) or not isinstance(account, str):
                return
            for room in tuple(self.rooms.values()):
                if room.share["workspace_id"] == workspace_id:
                    for peer in room.peers.values():
                        if peer.user_id == account:
                            peer.close(4403, {"type": "room-closed", "reason": "member_removed"})

    def broadcast_batch(self, owner, operations):
        if self.on_commit:
            self.on_commit(owner, operations)

    def participants(self, share_id: str, blob_hashes: set[str] | None = None) -> list[dict]:
        room = self.rooms.get(share_id)
        if room is not None:
            return room.participants(blob_hashes)
        remote_map = self._remote_peers.get(share_id)
        if remote_map:
            return [peer.details(blob_hashes) for peer in remote_map.values()]
        return []

    def join(
        self, websocket: WebSocket, share: dict, scope: WorkspaceScope, role: str, session_expires_at: int | None,
        *, latest_cursor: int, catch_up_truncated: bool = False, account=None, author_name=None,
        avatar_url: str | None = None, via_token=True,
    ) -> tuple[_Room, _Participant]:
        room = self.rooms.get(share["id"])
        if room is None:
            room = self.rooms[share["id"]] = _Room(share, scope, scope.cursor, hub=self)
            presenter_id = self._room_presenters.get(share["id"])
            if presenter_id is not None:
                room.presentation_mode = True
                room.presenter_client_id = presenter_id
        if self.total_participants(share["id"]) >= self.max_participants:
            raise HTTPException(429, "Room is full")
        room.share, room.scope = share, scope
        remote_map = self._remote_peers.get(share["id"], {})
        client_id = websocket.query_params.get("clientId", "")
        if not _CLIENT_ID_RE.fullmatch(client_id) or client_id in room.peers or client_id in remote_map:
            client_id = "c_" + secrets.token_urlsafe(12)
        nickname = websocket.query_params.get("nickname", "").strip()[:80] or role.capitalize()
        color = websocket.query_params.get("color", "")
        if not _COLOR_RE.fullmatch(color):
            used = {peer.color for peer in room.peers.values()} | {peer.color for peer in remote_map.values()}
            total = len(room.peers) + len(remote_map)
            color = next((color for color in _PALETTE if color not in used), _PALETTE[total % len(_PALETTE)])
        peer = room.peers[client_id] = _Participant(client_id, nickname, color, role, session_expires_at)
        peer.user_id, peer.author_name, peer.avatar_url, peer.via_token = account, author_name, avatar_url, via_token
        peer.compact_strokes = websocket.query_params.get("strokeCodec") == "d1"
        online = [other for other in room.peers.values() if not other.closing]
        viewports = {p.client_id: p.viewport for p in online if p.viewport}
        follow_states = {p.client_id: p.following_client_id for p in online if p.following_client_id}
        for remote in remote_map.values():
            if remote.viewport and remote.client_id not in viewports:
                viewports[remote.client_id] = remote.viewport
            if remote.following_client_id and remote.client_id not in follow_states:
                follow_states[remote.client_id] = remote.following_client_id
        message = {
            "type": "welcome", **peer.identity(), "role": role, "shareId": share["id"],
            "workspaceId": share["workspace_id"], "cursor": latest_cursor,
            **_viewer_config(share, role), "participants": room.participants(),
            "viewports": viewports,
            "followStates": follow_states,
            "presentationMode": room.presentation_mode,
            "presenterClientId": room.presenter_client_id,
        }
        if catch_up_truncated:
            message["catchUpTruncated"] = True
        if peer.compact_strokes:
            message["strokeCodec"] = "d1"
        frame = _encode_frame(message)
        if not frame.fits:
            message["participants"] = _presence_without_blobs(message["participants"])
            frame = _encode_frame(message)
        overflow = []
        if not frame.fits:
            overflow = list(message["viewports"].values())
            message["viewports"] = {}
            frame = _encode_frame(message)
        with_scope = {**message, "blobHashes": sorted(scope.blob_hashes)}
        with_scope_frame = _encode_frame(with_scope)
        if with_scope_frame.fits:
            frame = with_scope_frame
        peer.send(frame)
        room.presence()
        self.publish_peer_upsert(share["id"], peer)
        for viewport in overflow:
            peer.send(viewport)
        return room, peer

    def leave(self, room: _Room, peer: _Participant) -> None:
        peer.available_blobs.clear()
        peer.viewport = None
        room.peers.pop(peer.client_id, None)
        if self.rooms.get(room.share["id"]) is room:
            if room.presenter_client_id == peer.client_id:
                room.presentation_mode = False
                room.presenter_client_id = None
                self._room_presenters.pop(room.share["id"], None)
                if room.peers:
                    room.broadcast({"type": "presentation_state", "active": False, "presenterClientId": None})
                else:
                    self.publish_room_broadcast(
                        room.share["id"],
                        {"type": "presentation_state", "active": False, "presenterClientId": None},
                    )
            if room.peers:
                if peer.following_client_id:
                    room.set_following(peer, None)
                for follower in room.peers.values():
                    if follower.following_client_id == peer.client_id:
                        room.set_following(follower, None)
                room.presence()
            else:
                del self.rooms[room.share["id"]]
        self.publish_peer_leave(room.share["id"], peer.client_id)

    def configure(self, share: dict, *, relay: bool = True) -> None:
        room = self.rooms.get(share["id"])
        if room is not None:
            old = room.share
            room.share = share
            frame = _encode_frame({"type": "room-config", **_config(share)}) if room.peers else None
            for peer in room.peers.values():
                if not _active(share):
                    peer.close(4404, frame)
                elif peer.role == "guest" and _credentials_changed(old, share):
                    peer.close(4401, frame)
                else:
                    peer.send(frame)
        if relay and self.broker.is_shared:
            self.broker.publish_soon(ROOM_CHANNEL, {"kind": "room_configure", "share": share})

    def close(self, share_id: str, reason: str, *, code: int = 4410, relay: bool = True) -> None:
        self._remote_peers.pop(share_id, None)
        self._room_presenters.pop(share_id, None)
        room = self.rooms.pop(share_id, None)
        if room is not None:
            frame = _encode_frame({"type": "room-closed", "reason": reason}) if code == 4410 and room.peers else None
            for peer in room.peers.values():
                peer.close(code, frame)
        if relay and self.broker.is_shared:
            self.broker.publish_soon(ROOM_CHANNEL, {
                "kind": "room_close", "shareId": share_id, "reason": reason, "code": code,
            })


def _credentials_changed(old: dict, new: dict) -> bool:
    return old["password_hash"] != new["password_hash"] or (
        new["password_hash"] is not None and old["expires_at"] != new["expires_at"]
    )


@dataclass(slots=True)
class _RoomLock:
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    users: int = 0


class ShareService:
    def __init__(self, db: Database, hub=None, sync_service=None):
        self.db = db
        self.hub = hub if hub is not None else ShareRoomHub()
        self.sync_service = sync_service
        self.event_loop = None
        if isinstance(self.hub, ShareRoomHub):
            self.hub.on_commit = self.notify_commit
        self._failed_auth = SlidingWindow()
        self._failed_token_auth = SlidingWindow()
        self._ocr_requests = SlidingWindow()
        self._session_key = secrets.token_bytes(32)
        self._room_locks: dict[str, _RoomLock] = {}
        self._http_generation = 0
        self._catch_up_tasks: dict[str, asyncio.Task] = {}
        self._catch_up_dirty: set[str] = set()

    @asynccontextmanager
    async def _room_changes(self, share_id: str) -> AsyncIterator[None]:
        # Count waiters before yielding to the event loop, including during handoff.
        entry = self._room_locks.get(share_id)
        if entry is None:
            entry = self._room_locks[share_id] = _RoomLock()
        entry.users += 1
        try:
            async with entry.lock:
                yield
        finally:
            entry.users -= 1
            if not entry.users:
                del self._room_locks[share_id]

    def scope(self, share: dict, *, bootstrap=False, blobs=True, watermark=False, viewer=None) -> WorkspaceScope:
        owner = share["owner"]
        pending_snapshots = []
        with self.db.transaction(consistent_read=bootstrap or blobs or watermark) as run:
            documents = self.db.read_workspace_documents(
                run, owner, share["workspace_id"], postgres=self.db.postgres,
            )
            all_document_ids = {doc["id"] for doc in documents if doc.get("deleted") is not True}
            privacy = canvas_privacy(self.db, run, owner, share["workspace_id"], documents=documents)
            if privacy.has_private:
                documents = privacy.filter_snapshot({"documents": documents}, viewer)["documents"]
            scope = resolve_workspace_scope(documents, share["workspace_id"])
            scope.privacy = privacy
            if bootstrap or blobs:
                load_workspace_annotations(
                    self.db, run, owner, scope, blobs_only=not bootstrap,
                    pending_snapshots=(pending_snapshots if {doc["id"] for doc in documents} == all_document_ids else None),
                    viewer=viewer, privacy=privacy, legacy_public=viewer is None and share.get("link_access") is None,
                    governed=share.get("link_access") is not None,
                )
            if watermark and not bootstrap:
                scope.cursor = self.db.read_owner_cursor(run, owner, share["workspace_id"])
        for payload in pending_snapshots:
            snapshot_id = f"bundle-{owner_digest(share['workspace_id'])}-{payload['cursor']}"
            try:
                self.db.put_workspace_snapshot(
                    owner, share["workspace_id"], snapshot_id, int(time.time() * 1000),
                    payload, kind="bundle", label="", summary=None,
                )
            except SnapshotConflict:
                _LOGGER.warning("Share workspace checkpoint conflicted for workspace %s at cursor %s",
                                share["workspace_id"], payload["cursor"])
                self.db._schedule_workspace_bundle_refresh(owner, share["workspace_id"], bundle=payload)
            except Exception:
                _LOGGER.exception("Failed to persist share workspace checkpoint for workspace %s",
                                  share["workspace_id"])
        return scope

    def _read_catch_up(self, share: dict, scope: WorkspaceScope, since: int, until: int | None = None):
        namespace = share["workspace_id"] if self.db.get_acl_node("workspace", share["workspace_id"]) else None
        operations, has_more = self.db.read_operations(
            share["owner"], since, _MAX_CATCHUP_OPS, until=until, namespace_id=namespace,
        )
        if any(op["collection"] == "documents" for op in operations):
            scope = self.scope(share)
        valid_ops = []
        with self.db.transaction() as run:
            privacy = canvas_privacy(self.db, run, share["owner"], share["workspace_id"])
            scope.privacy = privacy
            if share.get("link_access") is not None:
                operations = canvas_authorship(self.db, run, share["owner"], share["workspace_id"], operations)
            for op in operations:
                actor = op.get("authorUserId") if share.get("link_access") is not None else None
                if validate_share_operation(self.db, run, share["owner"], scope, op, actor=actor):
                    valid_ops.append(op)
        return valid_ops, operations[-1]["cursor"] if operations else since, has_more, scope

    @staticmethod
    def _room_privacy(room, privacy):
        room.private_layers = privacy.private_layers
        room.private_strokes = {entity_id: owner for (collection, entity_id), owner in privacy.private_entities.items()
                                if collection == "strokes"}

    async def _catch_up_room(self, room: _Room, until: int | None = None) -> None:
        while True:
            try:
                operations, cursor, has_more, scope = await run_in_threadpool(
                    self._read_catch_up, room.share, room.scope, room.cursor, until,
                )
            except HTTPException as exc:
                if exc.status_code == 404:
                    return
                raise
            room.scope = scope
            privacy = scope.privacy if scope is not None else CanvasPrivacy()
            self._room_privacy(room, privacy)
            for op in operations:
                frames = _OpFrameCache(op, privacy, client_id="http")
                for peer in tuple(room.peers.values()):
                    if peer.closing:
                        continue
                    frame = frames.frame_for(peer)
                    if frame is not None:
                        peer.send(frame)
            room.cursor = cursor
            if not has_more:
                return

    async def _catch_up_peer(self, room: _Room, peer: _Participant, since: int) -> None:
        target_cursor = room.cursor
        while since < target_cursor and not peer.closing:
            operations, cursor, has_more, scope = await run_in_threadpool(
                self._read_catch_up, room.share, room.scope, since, target_cursor,
            )
            privacy = scope.privacy
            for op in operations:
                if peer.closing:
                    return
                frame = _OpFrameCache(op, privacy, client_id="http").frame_for(peer)
                if frame is not None:
                    peer.send(frame)
            if not has_more or cursor == since:
                return
            since = cursor

    async def persist_http_operations(self, owner: str, operations: list[dict]) -> list[int]:
        if self.sync_service is not None:
            return await run_in_threadpool(self.sync_service.apply_batch, operations, UserIdentity(owner))
        cursors = await run_in_threadpool(self.db.append_operations, owner, operations, warm_bundles=True)
        await self.catch_up_http(owner, operations)
        return cursors

    def _schedule_room_catch_up(self, share_id: str, loop: asyncio.AbstractEventLoop) -> None:
        existing = self._catch_up_tasks.get(share_id)
        if existing is not None and not existing.done():
            self._catch_up_dirty.add(share_id)
            return
        task = loop.create_task(self._run_room_catch_up(share_id))
        self._catch_up_tasks[share_id] = task
        task.add_done_callback(lambda done_task, sid=share_id: self._on_catch_up_done(sid, done_task))

    async def _run_room_catch_up(self, share_id: str) -> None:
        try:
            while True:
                self._catch_up_dirty.discard(share_id)
                async with self._room_changes(share_id):
                    room = self.hub.rooms.get(share_id)
                    if room is None or not room.peers:
                        return
                    await self._catch_up_room(room)
                if share_id not in self._catch_up_dirty:
                    return
        finally:
            if self._catch_up_tasks.get(share_id) is asyncio.current_task():
                del self._catch_up_tasks[share_id]

    def _on_catch_up_done(self, share_id: str, task: asyncio.Task) -> None:
        if self._catch_up_tasks.get(share_id) is task:
            del self._catch_up_tasks[share_id]
        if task.cancelled():
            return
        exc = task.exception()
        if exc is not None:
            _LOGGER.exception("Background room catch-up failed for share %s", share_id, exc_info=exc)
        if share_id in self._catch_up_dirty:
            loop = self.event_loop
            if loop is not None and loop.is_running() and share_id not in self._catch_up_tasks:
                self._schedule_room_catch_up(share_id, loop)

    def _schedule_catch_up_http(self, owner, operations) -> None:
        loop = self.event_loop
        if loop is None or not loop.is_running():
            return
        self._http_generation += 1
        document_ids = {doc_id for op in operations if (doc_id := op.get("documentId"))}
        structural = any(op.get("collection") == "documents" for op in operations)
        for room in tuple(self.hub.rooms.values()):
            if not room.peers:
                continue
            share_id = room.share["id"]
            if (
                (structural and room.share["owner"] == owner)
                or not document_ids.isdisjoint(room.scope.documents)
                or (room.share["owner"] == owner and share_id in self._catch_up_tasks)
            ):
                self._schedule_room_catch_up(share_id, loop)

    async def shutdown(self) -> None:
        self.event_loop = None
        self._catch_up_dirty.clear()
        tasks = list(self._catch_up_tasks.values())
        self._catch_up_tasks.clear()
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

    def notify_commit(self, owner, operations):
        # MCP may run in a different worker pool from the ASGI application.
        loop = self.event_loop
        if not loop or not loop.is_running():
            return
        try:
            caller = asyncio.get_running_loop()
        except RuntimeError:
            caller = None
        if caller is loop:
            self._schedule_catch_up_http(owner, operations)
        else:
            try:
                loop.call_soon_threadsafe(self._schedule_catch_up_http, owner, operations)
            except RuntimeError:
                return

    async def disconnect_member(self, workspace_id, account):
        for share_id, room in tuple(getattr(self.hub, "rooms", {}).items()):
            if room.share["workspace_id"] == workspace_id:
                async with self._room_changes(share_id):
                    for peer in room.peers.values():
                        if peer.user_id == account:
                            peer.close(4403, {"type": "room-closed", "reason": "member_removed"})
        if isinstance(self.hub, ShareRoomHub):
            self.hub.publish_disconnect_member(workspace_id, account)

    async def configure_workspace_share(self, share):
        if not hasattr(self.hub, "rooms"):
            return
        current = await run_in_threadpool(self.db.current_workspace_share, share["owner"], share["workspace_id"])
        if current is None or current["id"] != share["id"]:
            return
        share = current
        await self.close_workspace_rooms(share["owner"], share["workspace_id"], except_share_id=share["id"])
        async with self._room_changes(share["id"]):
            room = self.hub.rooms.get(share["id"])
            if room is None:
                return
            current = await run_in_threadpool(self.db.current_workspace_share, share["owner"], share["workspace_id"])
            if current is None or current["id"] != share["id"]:
                return
            share = current
            old = room.share
            room.share = share
            closed_frame: _EncodedFrame | None = None
            config_frames: dict[str, _EncodedFrame] = {}
            for peer in room.peers.values():
                role = await run_in_threadpool(self._role, share, peer.user_id)
                if (not _active(share) and role != "owner") or role is None:
                    if closed_frame is None:
                        closed_frame = _encode_frame({"type": "room-closed", "reason": "link_closed"})
                    peer.close(4404, closed_frame)
                elif peer.via_token and role != "owner" and _credentials_changed(old, share):
                    peer.close(4401)
                else:
                    peer.role = role
                    config_frame = config_frames.get(role)
                    if config_frame is None:
                        config_frame = config_frames[role] = _encode_frame(
                            {"type": "room-config", **_viewer_config(share, role)},
                        )
                    peer.send(config_frame)

    async def close_workspace_rooms(self, owner, workspace_id, *, except_share_id=None):
        for share_id, room in tuple(getattr(self.hub, "rooms", {}).items()):
            if share_id != except_share_id and room.share["owner"] == owner and room.share["workspace_id"] == workspace_id:
                async with self._room_changes(share_id):
                    if except_share_id is not None:
                        current = await run_in_threadpool(self.db.current_workspace_share, owner, workspace_id)
                        if current is None or current["id"] != except_share_id:
                            return
                    self.hub.close(share_id, "revoked")

    def _mcp_changes(self, since):
        with self.db.transaction() as run:
            head = self.db._sync_head(run)
            if head <= since:
                return head, set()
            rows = run("""SELECT DISTINCT owner, namespace_id FROM operations
                          WHERE cursor > ? AND cursor <= ? AND via = 'mcp'""", (since, head))
            return head, {(row["owner"], row["namespace_id"]) for row in rows}

    async def catch_up_external_mcp(self):
        """Standalone stdio and HTTP workers commit outside the in-process hub."""
        rooms = [room for room in self.hub.rooms.values() if room.peers and _active(room.share)]
        if not rooms:
            return
        since = min(max(room.checked_cursor, room.cursor) for room in rooms)
        head, changes = await run_in_threadpool(self._mcp_changes, since)
        for room in rooms:
            share = room.share
            if head <= max(room.checked_cursor, room.cursor):
                continue
            if any(owner == share["owner"] or namespace == share["workspace_id"] for owner, namespace in changes):
                async with self._room_changes(share["id"]):
                    if self.hub.rooms.get(share["id"]) is room and room.cursor < head:
                        await self._catch_up_room(room, until=head)
            room.checked_cursor = head

    async def catch_up_http(self, owner, operations):
        self._http_generation += 1

        async def catch_up(room: _Room) -> None:
            share_id = room.share["id"]
            async with self._room_changes(share_id):
                if self.hub.rooms.get(share_id) is room and room.peers:
                    await self._catch_up_room(room)

        document_ids = {doc_id for op in operations if (doc_id := op.get("documentId"))}
        structural = any(op["collection"] == "documents" for op in operations)
        await asyncio.gather(*(
            catch_up(room) for room in self.hub.rooms.values()
            if room.peers and ((structural and room.share["owner"] == owner)
                               or not document_ids.isdisjoint(room.scope.documents))
        ))

    def summary(self, share: dict) -> dict:
        participants = self.hub.participants(share["id"])
        summary = {
            "id": share["id"], "workspaceId": share["workspace_id"], **_config(share),
            "hasPassword": share["password_hash"] is not None, "createdAt": share["created_at"],
            "updatedAt": share["updated_at"], "revoked": share["revoked_at"] is not None,
            "activeCount": len(participants), "participants": participants,
        }
        hours = share["expires_in_hours"]
        if hours is not None or share["expires_at"] is None:
            summary["expiresInHours"] = hours
        return summary

    def lookup_token(self, connection: Request | WebSocket, token: str) -> dict:
        client_ip = _client_ip(connection)
        self._failed_auth.check(client_ip)
        digest = _token_hash(token) if _TOKEN_RE.fullmatch(token) else ""
        share = self.db.get_share_by_token_hash(digest) if digest else None
        if not _active(share) or not hmac.compare_digest(digest, share["token_hash"]):
            self._failed_auth.check(client_ip, record=True)
            raise HTTPException(404, "Share not found")
        return share

    def _role(self, share, account, *, run=None):
        role = share_role(self.db, share, account, run=run)
        if role and share.get("link_access") is None and role != "owner":
            return "guest"
        return role

    def _require_role(self, share, account, *, run=None):
        if account is None and link_access(share) == "public_view" and not public_anon_share_allowed():
            raise _public_anon_share_disabled()
        if role := self._role(share, account, run=run):
            return role
        if account is None and share.get("link_access") in {"auth_view", "auth_edit"}:
            raise HTTPException(
                401,
                "Authentication required",
                headers={"X-InkOS-Error-Code": "LOGIN_REQUIRED"},
            )
        if account is None and share.get("link_access") == "invited_only":
            raise HTTPException(
                403,
                "Authentication required",
                headers={"X-InkOS-Error-Code": "LOGIN_REQUIRED"},
            )
        raise HTTPException(403, "This share is unavailable to this account")

    def _signature(self, share: dict, until: int) -> str:
        binding = json.dumps([share["id"], share["token_hash"], share["password_hash"], share["expires_at"], until])
        return hmac.digest(self._session_key, binding.encode(), "sha256").hex()

    def _session_valid(self, share: dict, session: str | None) -> bool:
        if not session or len(session) > 90:
            return False
        until, sep, signature = session.partition(".")
        if not sep or not until.isascii() or not until.isdecimal() or not SHA256_RE.fullmatch(signature):
            return False
        expires = int(until)
        return expires > _now() and hmac.compare_digest(signature, self._signature(share, expires))

    def unlocked(self, share: dict, session: str | None, account: str | None = None) -> bool:
        return (
            share["password_hash"] is None or account == share["owner"] or self._session_valid(share, session)
        )

    def unlock(self, request: Request, token: str, password: str) -> dict:
        share = self.lookup_token(request, token)
        self._require_role(share, request.app.state.resolve_explicit_owner(request))
        client_ip = _client_ip(request)
        token_key = share["token_hash"]
        self._failed_token_auth.check(token_key)
        if not _verify_password(share, password):
            self._failed_auth.check(client_ip, record=True)
            self._failed_token_auth.check(token_key, record=True)
            raise HTTPException(401, "Incorrect share password")
        self._failed_auth.check(client_ip)
        self.scope(share, blobs=False)
        until = _now() + _SESSION_TTL
        if share["expires_at"] is not None:
            until = min(until, share["expires_at"])
        return {"sessionToken": f"{until}.{self._signature(share, until)}", "expiresAt": until}

    def authorize_share(self, request: Request, *, token: str | None = None) -> dict:
        if token is None:
            request.state.share_authenticated = True
            token = request.headers.get(SHARE_TOKEN_HEADER, "")
        account = request.app.state.resolve_explicit_owner(request)
        share = self.authorize_fork_link(request, token, account)
        request.state.share_viewer = account
        request.state.share_policy = share
        return share

    def authorize_fork_link(self, request, token, account, *, password=None, session=None):
        share = self.lookup_token(request, token)
        if account is None and link_access(share) == "public_view" and not public_anon_share_allowed():
            raise _public_anon_share_disabled()
        self._require_role(share, account)
        session = session or request.headers.get(SHARE_SESSION_HEADER)
        if not self.unlocked(share, session, account):
            if password is None:
                raise HTTPException(401, "Share password required")
            client_ip = _client_ip(request)
            token_key = share["token_hash"]
            self._failed_token_auth.check(token_key)
            if not _verify_password(share, password):
                self._failed_auth.check(client_ip, record=True)
                self._failed_token_auth.check(token_key, record=True)
                raise HTTPException(401, "Incorrect share password")
        return share

    def share_blob_owner(self, share: dict, sha256: str, *, viewer=None):
        owner = share["owner"]
        with self.db.transaction(consistent_read=True) as run:
            documents = self.db.read_workspace_documents(run, owner, share["workspace_id"], postgres=self.db.postgres)
            privacy = canvas_privacy(self.db, run, owner, share["workspace_id"], documents=documents)
            documents = privacy.filter_snapshot({"documents": documents}, viewer)["documents"]
            scope = resolve_workspace_scope(documents, share["workspace_id"])
            if sha256 not in scope.blob_hashes:
                load_workspace_annotations(self.db, run, owner, scope, blobs_only=True, viewer=viewer, privacy=privacy,
                                           governed=share.get("link_access") is not None)
            if sha256 not in scope.blob_hashes:
                return None
            authors = scope.blob_authors.get(sha256)
            if not authors:
                return owner
            candidates, args = self.db._ids({owner, *authors})
            row = run(f"""SELECT owner FROM blob_owners WHERE sha256 = ? AND owner IN ({candidates})
                          ORDER BY CASE WHEN owner = ? THEN 0 ELSE 1 END, owner LIMIT 1""",
                      (sha256, args, owner)).fetchone()
            return row["owner"] if row else None

    def authorize_share_blob(self, request: Request, sha256: str, *, token: str | None = None) -> dict:
        share = self.authorize_share(request, token=token)
        blob_owner = self.share_blob_owner(share, sha256, viewer=request.state.share_viewer)
        if not blob_owner:
            raise HTTPException(404, "Blob not found")
        return {**share, "blob_owner": blob_owner}

    def authorize_share_ocr(self, request: Request) -> dict:
        share = self.authorize_share(request)
        if not share["allow_math_ocr"]:
            raise HTTPException(403, "OCR and math evaluation are disabled for this share")
        if request.method != "GET":
            self._ocr_requests.check(share["id"], record=True)
        self.scope(share, blobs=False)
        return share

    @staticmethod
    def apply_share_privacy_headers(response: Response) -> None:
        response.headers.update(_PRIVACY_HEADERS)

    async def _write_socket(self, websocket: WebSocket, room: _Room, peer: _Participant) -> None:
        while True:
            timeout = None
            if not peer.closing:
                deadlines = (room.share["expires_at"], peer.session_expires_at)
                expiry = min((deadline for deadline in deadlines if deadline is not None), default=None)
                if expiry is not None:
                    remaining = expiry - time.time()
                    if remaining <= 0:
                        peer.close(4404 if not _active(room.share) else 4401)
                    else:
                        timeout = remaining
            try:
                message, code = await asyncio.wait_for(peer.queue.get(), timeout=timeout)
            except TimeoutError:
                continue
            if message is not None:
                frame = message if isinstance(message, _EncodedFrame) else peer._prepare_frame(message)
                if not frame.fits:
                    await websocket.close(1009)
                    return
                await asyncio.wait_for(websocket.send_text(frame.text), timeout=10)
            if code is not None:
                await websocket.close(code)
                return

    def _persist(self, room: _Room, peer: _Participant, op: dict) -> int:
        def validate(run, share):
            if not _active(share) or not hmac.compare_digest(share["token_hash"], room.share["token_hash"]):
                raise HTTPException(404, "Share no longer active")
            role = self._require_role(share, peer.user_id, run=run)
            if role != "owner" and _credentials_changed(room.share, share):
                raise HTTPException(401, "Share credentials changed")
            if role not in {"owner", "admin", "editor"} and not (role == "guest" and share["permission"] == "edit"):
                raise HTTPException(403, "This share is read-only")
            if peer.user_id is None and (op.get("value") or {}).get("layers"):
                if any(isinstance(layer, dict) and layer.get("visibility") == "private" for layer in op["value"]["layers"]):
                    raise HTTPException(403, "Sign in to create private canvas layers")
            owner = share["owner"]
            scope = resolve_workspace_scope(self.db.read_workspace_documents(run, owner), share["workspace_id"])
            actor = peer.user_id if share.get("link_access") is not None else None
            if not validate_share_operation(self.db, run, owner, scope, op, actor=actor):
                raise HTTPException(403, "Operation is outside the shared workspace")

        publications = []
        user = peer.user_id or f"guest:{peer.client_id}"
        cursor = self.sync_service.apply_batch(
            [op], UserIdentity(user, via="room", author_name=peer.author_name or peer.nickname), validate=validate,
            share_id=room.share["id"], room_share=room.share, publish=False, pending_publications=publications,
        )[0]
        operations, _ = publications[0]
        stored = next(item for item in operations if item["opId"] == op["opId"])
        op.update(stored)
        return cursor

    async def _operation(self, room: _Room, peer: _Participant, message: dict, operation_model) -> None:
        raw = message.get("op")
        op_id = raw.get("opId") if isinstance(raw, dict) else None
        try:
            op = wire_operation(operation_model.model_validate(raw).model_dump(exclude_unset=True))
            broadcast = {"type": "op", "clientId": peer.client_id, "op": {**op, "cursor": 2**63 - 1}}
            if len(_frame_text(broadcast).encode("utf-8")) > _MAX_FRAME_BYTES:
                self._socket_error(peer, "invalid-op", "Operation exceeds the room frame size limit", op_id)
                return
            try:
                op = decode_room_stroke(op)
            except ValueError:
                self._socket_error(peer, "invalid-op", "Invalid stroke points", op_id)
                return
            async with self._room_changes(room.share["id"]):
                if peer.closing:
                    return
                cursor = await run_in_threadpool(self._persist, room, peer, op)
                # HTTP commits can interleave with the write. Deliver their cursors
                # first without replaying this WebSocket operation to its author.
                if cursor > room.cursor + 1:
                    await self._catch_up_room(room, until=cursor - 1)
                if op["collection"] == "documents" or "privateOwnerUserId" in op:
                    try:
                        room.scope = await run_in_threadpool(self.scope, room.share)
                        self._room_privacy(room, room.scope.privacy)
                    except HTTPException as exc:
                        if exc.status_code != 404:
                            raise
                peer.send({"type": "op-ack", "opId": op["opId"], "cursor": cursor})
                if cursor > room.cursor:
                    room.cursor = cursor
                    privacy = room.scope.privacy if room.scope is not None else CanvasPrivacy()
                    frames = _OpFrameCache(op, privacy, client_id=peer.client_id, cursor=cursor)
                    for target in room.peers.values():
                        if target is peer or target.closing:
                            continue
                        frame = frames.frame_for(target)
                        if frame is not None and frame.fits:
                            target.send(frame)
                    if isinstance(self.hub, ShareRoomHub):
                        self.hub.publish_room_op(room.share["id"], peer.client_id, op, cursor)
        except ValidationError:
            self._socket_error(peer, "invalid-op", "Invalid sync operation", op_id)
        except CanvasRuleError as exc:
            self._socket_error(peer, exc.code, str(exc), op_id)
        except PermissionDeniedError:
            self._socket_error(peer, "forbidden", "Access denied", op_id)
        except HTTPException as exc:
            self._socket_error(peer, "forbidden", exc.detail, op_id)
        except ValueError:
            self._socket_error(peer, "conflict", "Operation ID already has a different payload", op_id)

    @staticmethod
    def _socket_error(peer: _Participant, code: str, detail: str, op_id: Any = None) -> None:
        error = {"type": "error", "code": code, "detail": detail}
        if isinstance(op_id, str) and 0 < len(op_id) <= 512:
            error["opId"] = op_id
        peer.send(error)

    def _ephemeral(self, room: _Room, peer: _Participant, message: dict) -> None:
        try:
            parsed = _EPHEMERAL.validate_python(message)
        except ValidationError:
            self._socket_error(peer, "invalid-message", "Invalid room message")
            return
        if isinstance(parsed, ViewportRequest):
            room.request_viewport(peer, parsed.targetClientId)
            return
        if isinstance(parsed, FollowState):
            room.set_following(peer, parsed.followingClientId)
            return
        if isinstance(parsed, PresentationState):
            if parsed.active:
                room.presentation_mode = True
                room.presenter_client_id = peer.client_id
                if peer.following_client_id:
                    room.set_following(peer, None)
                event = {
                    "type": "presentation_state", "active": True,
                    "presenterClientId": peer.client_id, "presenterName": peer.nickname,
                    "presenterColor": peer.color,
                }
                if peer.avatar_url:
                    event["presenterAvatarUrl"] = peer.avatar_url
                if peer.viewport:
                    event["viewport"] = peer.viewport
                room.broadcast(event)
            else:
                if peer.client_id != room.presenter_client_id and peer.role != "owner":
                    self._socket_error(peer, "forbidden", "Only the presenter or owner can stop presentation")
                    return
                room.presentation_mode = False
                room.presenter_client_id = None
                room.broadcast({"type": "presentation_state", "active": False, "presenterClientId": None})
            return
        if isinstance(parsed, Spotlight):
            event = {
                "type": "spotlight", "clientId": peer.client_id, "userName": peer.nickname,
                "color": peer.color, "timestamp": int(time.time() * 1000),
            }
            if peer.viewport:
                event["viewport"] = peer.viewport
            room.broadcast(event, except_peer=peer)
            return
        if parsed.type in {"stroke-live", "laser"} and _viewer_config(room.share, peer.role)["permission"] != "edit" and peer.role != "owner":
            self._socket_error(peer, "forbidden", "This share is read-only")
            return
        target = parsed.activeTargetId if isinstance(parsed, (Hello, ViewportUpdate)) else parsed.targetId
        if target is not None and not room.scope.allows_target(target):
            self._socket_error(peer, "forbidden", "Target is outside the shared workspace")
            return
        if isinstance(parsed, (Hello, ViewportUpdate)):
            if "activeTargetId" in parsed.model_fields_set:
                if peer.active_target_id != parsed.activeTargetId:
                    peer.viewport = None
                peer.active_target_id = parsed.activeTargetId
            if "page" in parsed.model_fields_set:
                peer.page = parsed.page
        if isinstance(parsed, Hello):
            if parsed.nickname and parsed.nickname.strip():
                peer.nickname = parsed.nickname.strip()
            if parsed.color and _COLOR_RE.fullmatch(parsed.color):
                peer.color = parsed.color
            if parsed.avatarUrl and peer.avatar_url is None:
                peer.avatar_url = _sanitize_avatar_url(parsed.avatarUrl)
            if parsed.viewport and peer.active_target_id:
                peer.viewport = {
                    "type": "viewport", **peer.identity(), "activeTargetId": peer.active_target_id,
                    "viewport": parsed.viewport.model_dump(exclude_none=True), "ts": int(time.time() * 1000),
                }
                if peer.page is not None:
                    peer.viewport["page"] = peer.page
            elif peer.viewport:
                peer.viewport = {**peer.viewport, **peer.identity()}
            room.presence()
            if isinstance(self.hub, ShareRoomHub):
                self.hub.publish_peer_upsert(room.share["id"], peer)
        else:
            broadcast = {**parsed.model_dump(exclude_none=True), **peer.identity()}
            frame = _encode_frame(broadcast)
            if not frame.fits:
                self._socket_error(peer, "invalid-message", "Message exceeds the room frame size limit")
                return
            if isinstance(parsed, ViewportUpdate):
                peer.viewport = broadcast
                if isinstance(self.hub, ShareRoomHub):
                    self.hub.publish_peer_upsert(room.share["id"], peer)
            viewer = None
            if isinstance(parsed, StrokeLive):
                viewer = room.private_layers.get(parsed.layerId, room.private_strokes.get(parsed.strokeId))
                if viewer is not None and (not viewer or viewer != peer.user_id):
                    self._socket_error(peer, "PRIVATE_LAYER_FORBIDDEN", "Private layers belong to their author")
                    return
                if viewer is None and parsed.layerId is None and peer.user_id in room.private_layers.values():
                    viewer = peer.user_id
            room.broadcast(frame, except_peer=peer, viewer=viewer)

    async def _p2p(self, room: _Room, peer: _Participant, message: dict) -> None:
        kind = message["type"]
        blob_hash = message.get("blobHash")
        hashes = message.get("blobHashes") if kind == "p2p_have" else [blob_hash]
        forbidden_detail = "Blob hash is not in shared workspace"
        if not isinstance(hashes, list) or len(hashes) > _MAX_ADVERTISED_BLOBS or any(
            not isinstance(digest, str) or not SHA256_RE.fullmatch(digest) for digest in hashes
        ):
            self._socket_error(peer, "forbidden_blob", forbidden_detail)
            return

        async with self._room_changes(room.share["id"]):
            if peer.closing:
                return
            try:
                scope = await run_in_threadpool(self.scope, room.share)
            except HTTPException as exc:
                if exc.status_code != 404:
                    raise
                self._socket_error(peer, "forbidden_blob", forbidden_detail)
                return
            if peer.closing:
                return
            if not scope.blob_hashes.issuperset(hashes):
                self._socket_error(peer, "forbidden_blob", forbidden_detail)
                return
            room.scope = scope

            if kind == "p2p_have":
                peer.available_blobs = set(hashes)
                if isinstance(self.hub, ShareRoomHub):
                    self.hub.publish_peer_upsert(room.share["id"], peer)
                room.broadcast({
                    "type": kind, "fromPeerId": peer.client_id, "blobHashes": sorted(hashes),
                }, except_peer=peer)
            elif kind == "p2p_want":
                request = {"blobHash": blob_hash}
                if "requestId" in message:
                    if not isinstance(message["requestId"], str):
                        self._socket_error(peer, "invalid-message", "Invalid P2P request ID")
                        return
                    request["requestId"] = message["requestId"]
                peers = [candidate.client_id for candidate in room.peers.values()
                         if candidate is not peer and not candidate.closing and blob_hash in candidate.available_blobs]
                if isinstance(self.hub, ShareRoomHub):
                    for remote in self.hub.remote_peers(room.share["id"]).values():
                        if remote.client_id not in room.peers and blob_hash in remote.available_blobs:
                            peers.append(remote.client_id)
                reply_frame = _encode_frame({"type": "p2p_peers", **request, "peerIds": peers})
                broadcast_frame = _encode_frame({"type": kind, **request, "fromPeerId": peer.client_id})
                if not reply_frame.fits or not broadcast_frame.fits:
                    self._socket_error(peer, "invalid-message", "Message exceeds the room frame size limit")
                    return
                peer.send(reply_frame)
                room.broadcast(broadcast_frame, except_peer=peer)
            else:
                to_id = message.get("toPeerId")
                target = room.peers.get(to_id) if isinstance(to_id, str) else None
                remote_target = (
                    self.hub.remote_peers(room.share["id"]).get(to_id)
                    if isinstance(to_id, str) and target is None and isinstance(self.hub, ShareRoomHub)
                    else None
                )
                if (target is None and remote_target is None) or target is peer or (target is not None and target.closing):
                    self._socket_error(peer, "peer_not_found", "Peer is not connected to this room")
                    return
                transfer_id = message.get("transferId")
                if not isinstance(transfer_id, str):
                    self._socket_error(peer, "invalid-message", "Invalid P2P transfer ID")
                    return
                relay_frame = _encode_frame({
                    "type": kind, "fromPeerId": peer.client_id, "toPeerId": to_id,
                    "transferId": transfer_id, "blobHash": blob_hash,
                    **{key: message[key] for key in ("sdp", "candidate") if key in message},
                })
                if not relay_frame.fits:
                    self._socket_error(peer, "invalid-message", "Message exceeds the room frame size limit")
                    return
                if target is not None:
                    target.send(relay_frame)
                else:
                    self.hub.publish_room_direct(room.share["id"], to_id, relay_frame.message)

    async def _read_socket(self, websocket: WebSocket, room: _Room, peer: _Participant, operation_model) -> None:
        while not peer.closing:
            packet = await websocket.receive()
            if peer.closing or packet["type"] == "websocket.disconnect":
                return
            if not _active(room.share):
                self.hub.close(room.share["id"], "expired", code=4404)
                return
            try:
                payload = packet.get("text")
                if payload is None:
                    raise ValueError
                if len(payload.encode("utf-8")) > _MAX_FRAME_BYTES:
                    peer.close(1009)
                    return
                message = json.loads(payload)
                if not isinstance(message, dict):
                    raise ValueError
                # Reject non-finite numbers and escaped lone surrogates before relaying JSON.
                _frame_text(message).encode("utf-8")
            except (ValueError, RecursionError):
                self._socket_error(peer, "invalid-message", "Expected a JSON object")
                continue
            kind = message.get("type")
            if kind == "ping":
                # A ping acts as a room-delivery barrier for commit notifications
                # already scheduled from worker threads.
                await asyncio.sleep(0)
                catch_up = self._catch_up_tasks.get(room.share["id"])
                if catch_up is not None:
                    try:
                        await asyncio.shield(catch_up)
                    except Exception:
                        pass
                peer.send({"type": "pong"})
            elif kind == "op":
                await self._operation(room, peer, message, operation_model)
            elif kind in _P2P_SIGNALS:
                await self._p2p(room, peer, message)
            else:
                self._ephemeral(room, peer, message)

    async def connect(
        self, websocket: WebSocket, *, share_id: str | None, token: str | None, resolve_ws_owner, operation_model,
    ) -> None:
        headers = [(key.lower().encode("ascii"), value.encode("ascii")) for key, value in _PRIVACY_HEADERS.items()]
        await websocket.accept(headers=headers if token is not None else None)
        room = peer = reader = writer = None
        try:
            account = await run_in_threadpool(resolve_ws_owner, websocket)
            if isawaitable(account):
                account = await account
            if token is not None:
                share_id = (await run_in_threadpool(self.lookup_token, websocket, token))["id"]
            elif account is None:
                raise HTTPException(401, "Owner authentication required")
            if share_id is None:
                raise HTTPException(404, "Share not found")
            async with self._room_changes(share_id):
                role = "owner"
                session_expires_at = None
                # Recheck credentials under the canonical lock after a possible rotation.
                share = await run_in_threadpool(self.db.get_share_by_id, share_id)
                if not _active(share):
                    raise HTTPException(404, "Share not found")
                if token is not None:
                    if not hmac.compare_digest(_token_hash(token), share["token_hash"]):
                        raise HTTPException(404, "Share not found")
                    if account is None and link_access(share) == "public_view" and not public_anon_share_allowed():
                        raise _public_anon_share_disabled()
                    role = await run_in_threadpool(self._require_role, share, account)
                    session = websocket.query_params.get("session") or websocket.headers.get(SHARE_SESSION_HEADER)
                    if not self.unlocked(share, session, account):
                        raise HTTPException(401, "Share password required")
                    if role != "owner" and share["password_hash"] is not None:
                        session_expires_at = int(session.partition(".")[0])
                elif share["owner"] != account:
                    raise HTTPException(404, "Share not found")
                http_generation = self._http_generation
                scope = await run_in_threadpool(self.scope, share, watermark=True)
                latest_cursor = scope.cursor
                raw_cursor = websocket.query_params.get("cursor")
                requested_cursor = None
                if raw_cursor is not None and raw_cursor.isascii() and raw_cursor.isdecimal():
                    parsed_cursor = int(raw_cursor)
                    if parsed_cursor <= 9_007_199_254_740_991:
                        requested_cursor = parsed_cursor
                if requested_cursor is None:
                    requested_cursor = latest_cursor
                window = await run_in_threadpool(self.db.read_cursor_window, share["owner"])
                max_catchup_ops = min(_MAX_CATCHUP_OPS, _MAX_PENDING_MESSAGES // 2)
                truncated = requested_cursor < latest_cursor and (
                    (requested_cursor > 0 and requested_cursor < window["oldestRetainedCursor"])
                    or latest_cursor - requested_cursor > max_catchup_ops
                )
                existing_room = self.hub.rooms.get(share["id"])
                if existing_room is not None:
                    await self._catch_up_room(existing_room)
                # The room-change lock excludes all persisted broadcasts during replay.
                # Advance a new room to the snapshot head, then replay only to this peer.
                scope.cursor = latest_cursor
                access = getattr(websocket.state, "account_access", None)
                author_name = getattr(access, "display_name", None)
                avatar_url = None
                if account and not author_name and share.get("link_access") is not None:
                    author_name = await run_in_threadpool(self._member_name, account)
                if account:
                    avatar_url = await run_in_threadpool(self._member_avatar, account)
                if avatar_url is None:
                    avatar_url = _sanitize_avatar_url(websocket.query_params.get("avatarUrl"))
                room, peer = self.hub.join(
                    websocket, share, scope, role, session_expires_at, latest_cursor=latest_cursor,
                    catch_up_truncated=truncated, account=account, author_name=author_name, avatar_url=avatar_url,
                    via_token=token is not None,
                )
                self._room_privacy(room, scope.privacy)
                writer = asyncio.create_task(self._write_socket(websocket, room, peer))
                if share.get("link_access") is not None:
                    initial = await run_in_threadpool(self.scope, share, bootstrap=True, viewer=account)
                    state = build_workspace_bootstrap(initial, share, room.participants(), role=role)
                    event = {"type": "room_state", **state}
                    frame = _encode_frame(event)
                    if not frame.fits:
                        frame = _encode_frame({"type": "room_state", "cursor": initial.cursor, "bootstrapRequired": True})
                    peer.send(frame)
                if not truncated:
                    await self._catch_up_peer(room, peer, requested_cursor)
                if existing_room is None and http_generation != self._http_generation:
                    # HTTP writes between the watermark read and first join had
                    # no room to notify. Later writes enqueue behind this lock.
                    await self._catch_up_room(room)
            reader = asyncio.create_task(self._read_socket(websocket, room, peer, operation_model))
            done, _ = await asyncio.wait((reader, writer), return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                task.result()
            if peer.closing and writer not in done:
                await writer
        except HTTPException as exc:
            await websocket.close({401: 4401, 403: 4403, 404: 4404, 429: 4429}.get(exc.status_code, 4404))
        except (WebSocketDisconnect, TimeoutError, OSError):
            pass
        finally:
            if room is not None and peer is not None:
                self.hub.leave(room, peer)
            tasks = [task for task in (reader, writer) if task is not None]
            for task in tasks:
                task.cancel()
            with CancelScope(shield=True):
                await asyncio.gather(*tasks, return_exceptions=True)

    def _member_name(self, account):
        with self.db.transaction() as run:
            profile = self.db.collaboration_profile(run, account)
            return profile["display_name"] if profile else None

    def _member_avatar(self, account):
        with self.db.transaction() as run:
            profile = self.db.collaboration_profile(run, account)
            return _sanitize_avatar_url(profile.get("avatar_url")) if profile else None



def register_share_routes(
    app: FastAPI, db: Database, owner, *, resolve_ws_owner, blob_response: Callable, operation_model,
    hub=None, sync_service=None,
) -> ShareService:
    from .share_bundle import ShareBundleStore, build_share_chunk_response, negotiate_share_encoding

    service = app.state.share_service = ShareService(db, hub, sync_service)
    bundles = ShareBundleStore(service)

    # Wrap the send callable so even handled errors and streaming responses carry the headers.
    class SharePrivacyMiddleware:
        def __init__(self, app):
            self.app = app
            self.share_app = ServerErrorMiddleware(app)

        async def __call__(self, scope, receive, send):
            if scope["type"] != "http":
                await self.app(scope, receive, send)
                return
            request = Request(scope)
            path = request.url.path
            public = path.startswith(("/api/share/", "/s/"))
            with_share_header = SHARE_TOKEN_HEADER in request.headers and (
                path.startswith(("/api/blobs/", "/api/compute/"))
                or path in {"/api/ocr", "/api/math/eval", "/api/internal/edge-auth"}
            )
            if not (public or with_share_header):
                await self.app(scope, receive, send)
                return

            async def add_headers(message):
                if message["type"] == "http.response.start" and (
                    public or getattr(request.state, "share_authenticated", True)
                ):
                    response = Response()
                    response.raw_headers = list(message.get("headers", ()))
                    cache_control = response.headers.get("Cache-Control")
                    service.apply_share_privacy_headers(response)
                    if getattr(request.state, "share_bundle_immutable", False) and cache_control:
                        response.headers["Cache-Control"] = cache_control
                    message = {**message, "headers": response.raw_headers}
                await send(message)

            await self.share_app(scope, receive, add_headers)

    app.add_middleware(SharePrivacyMiddleware)

    @app.post("/api/shares", status_code=201)
    async def create_share(body: CreateShare, account: Annotated[str, Depends(owner)]):
        if not public_anon_share_allowed():
            raise _public_anon_share_disabled()
        salt, digest = await run_in_threadpool(_password_fields, body.password)
        token = secrets.token_urlsafe(32)
        now = _now()
        # The DB transaction serializes replacement and returns revoked room IDs.
        try:
            share, replaced = await run_in_threadpool(
                db.create_share, "share_" + secrets.token_urlsafe(16), account, body.workspaceId, _token_hash(token),
                permission=body.permission, allow_math_ocr=body.allowMathOcr, password_salt=salt,
                password_hash=digest, expires_at=_expiry(body.expiresInHours, now), expires_in_hours=body.expiresInHours, now=now,
                validate=lambda documents: resolve_workspace_scope(documents, body.workspaceId),
            )
        except PermissionError as exc:
            raise HTTPException(403, str(exc)) from exc
        for share_id in replaced:
            async with service._room_changes(share_id):
                service.hub.close(share_id, "revoked")
        return {"share": service.summary(share), "token": token, "sharePath": f"/s/{token}"}

    @app.get("/api/shares")
    async def list_shares(account: Annotated[str, Depends(owner)], workspaceId: Id | None = None):
        shares = await run_in_threadpool(db.list_shares, account, workspaceId)
        current = next((service.summary(share) for share in shares if _active(share)), None)
        return {"share": current, "shares": [service.summary(share) for share in shares]}

    @app.patch("/api/shares/{share_id}")
    async def patch_share(share_id: Id, body: PatchShare, account: Annotated[str, Depends(owner)]):
        fields = body.model_fields_set
        changes = {}
        if "permission" in fields:
            changes["permission"] = body.permission
        if "allowMathOcr" in fields:
            changes["allow_math_ocr"] = body.allowMathOcr
        if "password" in fields or body.clearPassword:
            changes["password_salt"], changes["password_hash"] = await run_in_threadpool(
                _password_fields, None if body.clearPassword else body.password,
            )
        async with service._room_changes(share_id):
            now = _now()
            if "expiresInHours" in fields or body.clearExpiry:
                hours = None if body.clearExpiry else body.expiresInHours
                changes.update(expires_in_hours=hours, expires_at=_expiry(hours, now))
            try:
                share = await run_in_threadpool(db.update_share, account, share_id, now=now, **changes)
            except PermissionError as exc:
                raise HTTPException(403, str(exc)) from exc
            if share is None:
                raise HTTPException(404, "Share not found")
            service.hub.configure(share)
            return {"share": service.summary(share)}

    @app.post("/api/shares/{share_id}/rotate")
    async def rotate_share(share_id: Id, account: Annotated[str, Depends(owner)]):
        token = secrets.token_urlsafe(32)
        async with service._room_changes(share_id):
            share = await run_in_threadpool(db.rotate_share_token, account, share_id, _token_hash(token), token=token)
            if share is None:
                raise HTTPException(404, "Share not found")
            service.hub.close(share_id, "rotated")
            return {"share": service.summary(share), "token": token, "sharePath": f"/s/{token}"}

    @app.delete("/api/shares/{share_id}")
    async def revoke_share(share_id: Id, account: Annotated[str, Depends(owner)]):
        async with service._room_changes(share_id):
            if await run_in_threadpool(db.revoke_share, account, share_id) is None:
                raise HTTPException(404, "Share not found")
            service.hub.close(share_id, "revoked")
            return {"ok": True, "id": share_id}

    public_access = [Depends(app.state.authorize_explicit_request)]

    @app.get("/api/share/{token}/info", dependencies=public_access)
    async def share_info(token: str, request: Request, background: BackgroundTasks, prepareBundle: bool = False):
        share = await run_in_threadpool(service.lookup_token, request, token)
        account = await run_in_threadpool(app.state.resolve_explicit_owner, request)
        role = await run_in_threadpool(service._require_role, share, account)
        unlocked = service.unlocked(share, request.headers.get(SHARE_SESSION_HEADER), account)
        needs_blobs = unlocked and any(
            peer["availableBlobs"] for peer in service.hub.participants(share["id"])
        )
        scope = await run_in_threadpool(service.scope, share, blobs=needs_blobs)
        participants = service.hub.participants(share["id"], scope.blob_hashes if unlocked else set())
        if prepareBundle and unlocked:
            background.add_task(bundles.prewarm, share, account)
        if not unlocked and share.get("link_access") is not None:
            participants = []
        return {
            "shareId": share["id"], "workspaceId": share["workspace_id"], **_viewer_config(share, role),
            "title": scope.workspace.get("title", "") if unlocked or share.get("link_access") is None else "",
            "requiresPassword": share["password_hash"] is not None,
            "unlocked": unlocked,
            "activeCount": len(participants), "participants": participants,
        }

    @app.post("/api/share/{token}/unlock", dependencies=public_access)
    def unlock_share(token: str, request: Request, body: UnlockShare):
        return service.unlock(request, token, body.password)

    @app.get("/api/share/{token}/bootstrap", dependencies=public_access)
    async def share_bootstrap(token: str, request: Request):
        share = await run_in_threadpool(service.authorize_share, request, token=token)
        scope = await run_in_threadpool(service.scope, share, bootstrap=True, viewer=request.state.share_viewer)
        role = await run_in_threadpool(service._role, share, request.state.share_viewer)
        participants = service.hub.participants(share["id"], scope.blob_hashes)
        return await run_in_threadpool(_share_bootstrap_response, scope, share, participants, role=role)

    @app.get("/api/share/{token}/skeleton", dependencies=public_access)
    async def share_skeleton(token: str, request: Request):
        share = await run_in_threadpool(service.authorize_share, request, token=token)
        viewer = request.state.share_viewer
        role = await run_in_threadpool(service._role, share, viewer)
        return await bundles.get_or_build_skeleton(
            share, lambda blob_hashes: service.hub.participants(share["id"], blob_hashes), role=role, viewer=viewer,
        )

    @app.get("/api/share/{token}/bundle", dependencies=public_access)
    async def share_bundle(
        token: str, request: Request,
        since: Annotated[int, Query(ge=0, le=9_007_199_254_740_991)] = 0,
        encoding: Literal["identity", "gzip", "zstd"] | None = None,
    ):
        share = await run_in_threadpool(service.authorize_share, request, token=token)
        selected = negotiate_share_encoding(",".join(request.headers.getlist("accept-encoding")), encoding)
        return await run_in_threadpool(
            bundles.manifest, share, since, selected, service.hub.participants(share["id"]),
            request.state.share_viewer,
        )

    @app.head("/api/share/{token}/bundle/chunk/{sha256}", dependencies=public_access)
    @app.get("/api/share/{token}/bundle/chunk/{sha256}", dependencies=public_access)
    def share_bundle_chunk(
        token: str, sha256: str, request: Request, encoding: Literal["identity", "gzip", "zstd"] | None = None,
    ):
        share = service.authorize_share(request, token=token)
        viewer = request.state.share_viewer
        selected = negotiate_share_encoding(",".join(request.headers.getlist("accept-encoding")), encoding)
        compressed_gzip = selected == "gzip"
        data = (bundles.chunk_gzip(share, sha256, viewer) if compressed_gzip
                else bundles.chunk(share, sha256, viewer))
        private = viewer is not None or share.get("link_access") is not None or share["password_hash"] is not None
        return build_share_chunk_response(
            request, sha256, data, selected, private=private, compressed_gzip=compressed_gzip,
        )

    @app.head("/api/share/{token}/blobs/{sha256}", dependencies=public_access)
    @app.get("/api/share/{token}/blobs/{sha256}", dependencies=public_access)
    def share_blob(token: str, sha256: Sha256, request: Request, redirect: bool = False):
        share = service.authorize_share_blob(request, sha256, token=token)
        if redirect and request.method == "GET":
            transfer = getattr(blob_response, "__self__", None)
            download = getattr(transfer, "download", None)
            if download is not None:
                signed = download(share["blob_owner"], sha256, share_signed_url_ttl_seconds(), "share")
                if signed.get("direct"):
                    from fastapi.responses import RedirectResponse

                    return RedirectResponse(
                        signed["url"], status_code=302,
                        headers={"ETag": f'"{sha256}"', "Accept-Ranges": "bytes", "Cache-Control": "private, no-store"},
                    )
        return blob_response(sha256, request, share["blob_owner"], head_only=request.method == "HEAD")

    @app.websocket("/api/share/{token}/ws")
    async def public_ws(websocket: WebSocket, token: str):
        await service.connect(
            websocket, token=token, share_id=None, resolve_ws_owner=resolve_ws_owner, operation_model=operation_model,
        )

    @app.websocket("/api/shares/{share_id}/ws")
    async def owner_ws(websocket: WebSocket, share_id: str):
        await service.connect(
            websocket, token=None, share_id=share_id, resolve_ws_owner=resolve_ws_owner, operation_model=operation_model,
        )

    return service
