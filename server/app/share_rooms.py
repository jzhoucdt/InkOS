"""Workspace-scoped public links and real-time collaboration."""

import asyncio
from collections import deque
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
import hashlib
import hmac
from inspect import isawaitable
from ipaddress import ip_address
import json
import math
import re
import secrets
from threading import Lock
import time
from typing import Annotated, Any, Literal

from anyio import CancelScope
from fastapi import BackgroundTasks, Depends, FastAPI, HTTPException, Query, Request, Response, WebSocket, WebSocketDisconnect
from pydantic import BaseModel, Field, FiniteFloat, TypeAdapter, ValidationError
from starlette.concurrency import run_in_threadpool
from starlette.middleware.errors import ServerErrorMiddleware

from .blob_transfer import SHA256_RE
from .db import SHARE_ANNOTATIONS, Database, wire_operation
from .room_strokes import decode_room_stroke, encode_room_stroke, legacy_room_stroke
from .services.acl_service import PermissionDeniedError, UserIdentity


SHARE_TOKEN_HEADER = "X-InkOS-Share-Token"
SHARE_SESSION_HEADER = "X-InkOS-Share-Session"
_TOKEN_RE = re.compile(r"[A-Za-z0-9_-]{43}")
_CLIENT_ID_RE = re.compile(r"[A-Za-z0-9_-]{1,128}")
_COLOR_RE = re.compile(r"#[0-9a-fA-F]{6}")
_PALETTE = ("#527d9a", "#b47171", "#64866e", "#9279a3", "#ac8153", "#538d8b", "#9d755e", "#7880ae")
_BLOB_FIELDS = frozenset({"sha256", "sourceSha256", "blobSha256"})
_SESSION_TTL = 24 * 60 * 60
_MAX_FRAME_BYTES = 65_536
_MAX_PARTICIPANTS = 32
_MAX_PENDING_MESSAGES = 512
_MAX_CATCHUP_OPS = 2000
_MAX_ADVERTISED_BLOBS = 256
_P2P_SIGNALS = ("p2p_have", "p2p_want", "p2p_offer", "p2p_answer", "p2p_ice")
_WINDOW_SECONDS = 60
_WINDOW_LIMIT = 20
_PBKDF2_ITERATIONS = 600_000
_PRIVACY_HEADERS = {
    "X-Robots-Tag": "noindex, nofollow",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "private, no-store",
}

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


def _frame_text(message: dict) -> str:
    return json.dumps(message, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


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


def _client_ip(connection: Request | WebSocket) -> str:
    for value in (
        connection.headers.get("x-real-ip", ""),
        connection.headers.get("x-forwarded-for", "").split(",", 1)[0],
        connection.client.host if connection.client else "",
    ):
        try:
            return str(ip_address(value.strip()))
        except ValueError:
            continue
    return connection.client.host if connection.client else "unknown"


class SlidingWindow:
    def __init__(self):
        self._entries: dict[str, deque[float]] = {}
        self._next_sweep = 0.0
        self._lock = Lock()

    def check(self, key: str, *, record: bool = False) -> None:
        with self._lock:
            now = time.monotonic()
            cutoff = now - _WINDOW_SECONDS
            if now >= self._next_sweep:
                self._entries = {key: hits for key, hits in self._entries.items() if hits[-1] > cutoff}
                self._next_sweep = now + _WINDOW_SECONDS
            hits = self._entries.get(key)
            if hits is not None:
                while hits and hits[0] <= cutoff:
                    hits.popleft()
                if len(hits) >= _WINDOW_LIMIT:
                    wait = max(1, math.ceil(hits[0] - cutoff))
                    raise HTTPException(429, "Too many requests", headers={"Retry-After": str(wait)})
            if record:
                self._entries.setdefault(key, deque()).append(now)
            elif hits is not None and not hits:
                del self._entries[key]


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


def load_workspace_annotations(db, run, owner, scope, *, blobs_only, pending_snapshots=None):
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
    for (collection, _), op in sorted(winners.items()):
        if not blobs_only:
            scope.versions[collection][op["entityId"]] = {
                "timestamp": op["timestamp"], "opId": op["opId"], "documentId": op["documentId"],
            }
        value = op.get("value")
        if op["action"] != "put" or not isinstance(value, dict) or value.get("deleted") is True:
            continue
        if not blobs_only:
            scope.annotations[collection].append(value)
        if collection in {"images", "clips"}:
            scope.blob_hashes.update(
                digest for digest in _references(value, _BLOB_FIELDS)
                if isinstance(digest, str) and SHA256_RE.fullmatch(digest)
            )


def validate_share_operation(db, run, owner, scope: WorkspaceScope, op: dict) -> bool:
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
        load_workspace_annotations(db, run, owner, scope, blobs_only=True)
        if not scope.blob_hashes.issuperset(hashes):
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
    return {
        "permission": share["permission"], "allowMathOcr": bool(share["allow_math_ocr"]),
        "expiresAt": share["expires_at"],
    }


def build_workspace_bootstrap(scope: WorkspaceScope, share: dict, participants: list[dict]) -> dict:
    return {
        "share": {
            "id": share["id"], "workspaceId": share["workspace_id"], **_config(share),
            "hasPassword": share["password_hash"] is not None, "activeCount": len(participants),
        },
        "cursor": scope.cursor, "workspace": scope.workspace, "documents": list(scope.documents.values()),
        **scope.annotations, "versions": scope.versions,
        "blobHashes": sorted(scope.blob_hashes), "participants": participants,
    }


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
    paneId: Id | None = None


class Hello(BaseModel):
    type: Literal["hello"]
    nickname: str | None = Field(default=None, max_length=80)
    color: str | None = Field(default=None, max_length=7)
    activeTargetId: Id | None = None
    page: int | None = None
    viewport: Viewport | None = None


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


_EPHEMERAL = TypeAdapter(Annotated[
    Hello | Position | StrokeLive | Laser | ViewportUpdate | ViewportRequest | Spotlight | FollowState,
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

    def identity(self) -> dict:
        return {"clientId": self.client_id, "nickname": self.nickname, "color": self.color}

    def details(self, blob_hashes: set[str]) -> dict:
        return {
            **self.identity(), "role": self.role, "activeTargetId": self.active_target_id, "page": self.page,
            "availableBlobs": sorted(self.available_blobs & blob_hashes),
        }

    def send(self, message: dict) -> None:
        if not self.closing:
            if self.queue.full():
                self.close(4429)
            else:
                self.queue.put_nowait((message, None))

    async def send_async(self, message: dict, *, timeout: float = 10.0) -> None:
        if not self.closing:
            try:
                await asyncio.wait_for(self.queue.put((message, None)), timeout=timeout)
            except TimeoutError:
                self.close(4429)

    def close(self, code: int, message: dict | None = None) -> None:
        if not self.closing:
            self.closing = True
            self.available_blobs.clear()
            while not self.queue.empty():
                self.queue.get_nowait()
            self.queue.put_nowait((message, code))


@dataclass(slots=True)
class _Room:
    share: dict
    scope: WorkspaceScope
    cursor: int = 0
    peers: dict[str, _Participant] = field(default_factory=dict)
    checked_cursor: int = 0

    def participants(self, blob_hashes: set[str] | None = None) -> list[dict]:
        scope = self.scope.blob_hashes if blob_hashes is None else blob_hashes
        return [peer.details(scope) for peer in self.peers.values() if not peer.closing]

    def broadcast(self, message: dict, *, except_peer: _Participant | None = None) -> None:
        for peer in self.peers.values():
            if peer is not except_peer:
                peer.send(message)

    def request_viewport(self, requester: _Participant, target_id: str | None) -> None:
        for target in self.peers.values():
            if target is requester or target.closing or (target_id and target_id != target.client_id):
                continue
            if target.viewport:
                requester.send(target.viewport)
            target.send({
                "type": "viewport_request", "clientId": requester.client_id, "targetClientId": target.client_id,
            })

    def set_following(self, peer: _Participant, target_id: str | None) -> None:
        target = self.peers.get(target_id) if target_id else None
        if target is peer or target is None or target.closing:
            target_id = None
        else:
            # The room serializes requests. Break the older edge before publishing a new cycle.
            while target.following_client_id:
                if target.following_client_id == peer.client_id:
                    self.set_following(target, None)
                    break
                target = self.peers[target.following_client_id]
        peer.following_client_id = target_id
        self.broadcast({"type": "follow_state", "clientId": peer.client_id, "followingClientId": target_id})

    def presence(self) -> None:
        participants = self.participants()
        message = {"type": "presence", "participants": participants}
        if _fits_frame(message):
            self.broadcast(message)
            return
        # A full room can exceed one frame when several peers advertise large inventories.
        self.broadcast({"type": "presence", "participants": _presence_without_blobs(participants)})
        for participant in participants:
            if participant["availableBlobs"]:
                self.broadcast({
                    "type": "p2p_have", "fromPeerId": participant["clientId"],
                    "blobHashes": participant["availableBlobs"],
                })


def _presence_without_blobs(participants: list[dict]) -> list[dict]:
    return [{**participant, "availableBlobs": []} for participant in participants]


class ShareRoomHub:
    """Manage WebSocket membership and bounded outbound queues on the app event loop."""

    def __init__(self):
        self.rooms: dict[str, _Room] = {}
        self.on_commit = None

    def broadcast_batch(self, owner, operations):
        if self.on_commit:
            self.on_commit(owner, operations)

    def participants(self, share_id: str, blob_hashes: set[str] | None = None) -> list[dict]:
        room = self.rooms.get(share_id)
        return room.participants(blob_hashes) if room else []

    def join(
        self, websocket: WebSocket, share: dict, scope: WorkspaceScope, role: str, session_expires_at: int | None,
        *, latest_cursor: int, catch_up_truncated: bool = False,
    ) -> tuple[_Room, _Participant]:
        room = self.rooms.get(share["id"])
        if room is None:
            room = self.rooms[share["id"]] = _Room(share, scope, scope.cursor)
        if len(room.peers) >= _MAX_PARTICIPANTS:
            raise HTTPException(429, "Room is full")
        room.share, room.scope = share, scope
        client_id = websocket.query_params.get("clientId", "")
        if not _CLIENT_ID_RE.fullmatch(client_id) or client_id in room.peers:
            client_id = "c_" + secrets.token_urlsafe(12)
        nickname = websocket.query_params.get("nickname", "").strip()[:80] or role.capitalize()
        color = websocket.query_params.get("color", "")
        if not _COLOR_RE.fullmatch(color):
            used = {peer.color for peer in room.peers.values()}
            color = next((color for color in _PALETTE if color not in used), _PALETTE[len(room.peers) % len(_PALETTE)])
        peer = room.peers[client_id] = _Participant(client_id, nickname, color, role, session_expires_at)
        peer.compact_strokes = websocket.query_params.get("strokeCodec") == "d1"
        online = [other for other in room.peers.values() if not other.closing]
        message = {
            "type": "welcome", **peer.identity(), "role": role, "shareId": share["id"],
            "workspaceId": share["workspace_id"], "cursor": latest_cursor,
            **_config(share), "participants": room.participants(),
            "viewports": {p.client_id: p.viewport for p in online if p.viewport},
            "followStates": {p.client_id: p.following_client_id for p in online if p.following_client_id},
        }
        if catch_up_truncated:
            message["catchUpTruncated"] = True
        if peer.compact_strokes:
            message["strokeCodec"] = "d1"
        if not _fits_frame(message):
            message["participants"] = _presence_without_blobs(message["participants"])
        overflow = []
        if not _fits_frame(message):
            overflow = list(message["viewports"].values())
            message["viewports"] = {}
        with_scope = {**message, "blobHashes": sorted(scope.blob_hashes)}
        if _fits_frame(with_scope):
            message = with_scope
        peer.send(message)
        room.presence()
        for viewport in overflow:
            peer.send(viewport)
        return room, peer

    def leave(self, room: _Room, peer: _Participant) -> None:
        peer.available_blobs.clear()
        peer.viewport = None
        room.peers.pop(peer.client_id, None)
        if self.rooms.get(room.share["id"]) is room:
            if room.peers:
                if peer.following_client_id:
                    room.set_following(peer, None)
                for follower in room.peers.values():
                    if follower.following_client_id == peer.client_id:
                        room.set_following(follower, None)
                room.presence()
            else:
                del self.rooms[room.share["id"]]

    def configure(self, share: dict) -> None:
        room = self.rooms.get(share["id"])
        if room is not None:
            old = room.share
            room.share = share
            message = {"type": "room-config", **_config(share)}
            for peer in room.peers.values():
                if not _active(share):
                    peer.close(4404, message)
                elif peer.role == "guest" and _credentials_changed(old, share):
                    peer.close(4401, message)
                else:
                    peer.send(message)

    def close(self, share_id: str, reason: str, *, code: int = 4410) -> None:
        room = self.rooms.pop(share_id, None)
        if room is not None:
            for peer in room.peers.values():
                peer.close(code, {"type": "room-closed", "reason": reason} if code == 4410 else None)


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
        self._ocr_requests = SlidingWindow()
        self._session_key = secrets.token_bytes(32)
        self._room_locks: dict[str, _RoomLock] = {}
        self._http_generation = 0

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

    def scope(self, share: dict, *, bootstrap=False, blobs=True, watermark=False) -> WorkspaceScope:
        owner = share["owner"]
        pending_snapshots = []
        with self.db.transaction(consistent_read=bootstrap or blobs or watermark) as run:
            documents = self.db.read_workspace_documents(
                run, owner, share["workspace_id"], postgres=self.db.postgres,
            )
            scope = resolve_workspace_scope(documents, share["workspace_id"])
            if bootstrap or blobs:
                load_workspace_annotations(
                    self.db, run, owner, scope, blobs_only=not bootstrap, pending_snapshots=pending_snapshots,
                )
            if watermark and not bootstrap:
                scope.cursor = self.db.read_owner_cursor(run, owner, share["workspace_id"])
        for payload in pending_snapshots:
            try:
                self.db.put_workspace_snapshot(
                    owner, share["workspace_id"], f"bundle-{payload['cursor']}", int(time.time() * 1000),
                    payload, kind="bundle", label="", summary=None,
                )
            except Exception:
                pass  # Persisting a checkpoint must never prevent a share read.
        return scope

    def _read_catch_up(self, share: dict, scope: WorkspaceScope, since: int, until: int | None = None):
        namespace = None
        workspace = share["workspace_id"]
        if self.sync_service and self.db.get_acl_node("workspace", workspace):
            role = self.sync_service.acl.resolve_effective_role(share["owner"], "workspace", workspace)
            if role in {"owner", "admin"}:
                namespace = workspace
        operations, has_more = self.db.read_operations(
            share["owner"], since, 1000, until=until, namespace_id=namespace,
        )
        if any(op["collection"] == "documents" for op in operations):
            scope = self.scope(share)
        valid_ops = []
        with self.db.transaction() as run:
            for op in operations:
                if validate_share_operation(self.db, run, share["owner"], scope, op):
                    valid_ops.append(encode_room_stroke(op))
        return valid_ops, operations[-1]["cursor"] if operations else since, has_more, scope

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
            for op in operations:
                for peer in tuple(room.peers.values()):
                    await peer.send_async({"type": "op", "clientId": "http", "op": op})
            room.cursor = cursor
            if not has_more:
                return

    async def _catch_up_peer(self, room: _Room, peer: _Participant, since: int) -> None:
        target_cursor = room.cursor
        while since < target_cursor and not peer.closing:
            operations, cursor, has_more, _ = await run_in_threadpool(
                self._read_catch_up, room.share, room.scope, since, target_cursor,
            )
            for op in operations:
                await peer.send_async({"type": "op", "clientId": "http", "op": op})
            if not has_more or cursor == since:
                return
            since = cursor

    async def persist_http_operations(self, owner: str, operations: list[dict]) -> list[int]:
        if self.sync_service is not None:
            return await run_in_threadpool(self.sync_service.apply_batch, operations, UserIdentity(owner))
        cursors = await run_in_threadpool(self.db.append_operations, owner, operations, warm_bundles=True)
        await self.catch_up_http(owner, operations)
        return cursors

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
            loop.create_task(self.catch_up_http(owner, operations))
        else:
            asyncio.run_coroutine_threadsafe(self.catch_up_http(owner, operations), loop).result()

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
        if not _verify_password(share, password):
            self._failed_auth.check(_client_ip(request), record=True)
            raise HTTPException(401, "Incorrect share password")
        self._failed_auth.check(_client_ip(request))
        self.scope(share, blobs=False)
        until = _now() + _SESSION_TTL
        if share["expires_at"] is not None:
            until = min(until, share["expires_at"])
        return {"sessionToken": f"{until}.{self._signature(share, until)}", "expiresAt": until}

    def authorize_share(self, request: Request, *, token: str | None = None) -> dict:
        if token is None:
            request.state.share_authenticated = True
            token = request.headers.get(SHARE_TOKEN_HEADER, "")
        share = self.lookup_token(request, token)
        account = None
        if request.url.path.startswith("/api/share/"):
            account = request.app.state.resolve_explicit_owner(request)
        if not self.unlocked(share, request.headers.get(SHARE_SESSION_HEADER), account):
            raise HTTPException(401, "Share password required")
        return share

    def share_blob_in_scope(self, share: dict, sha256: str) -> bool:
        owner = share["owner"]
        with self.db.transaction(consistent_read=True) as run:
            scope = resolve_workspace_scope(self.db.read_workspace_documents(run, owner), share["workspace_id"])
            if sha256 not in scope.blob_hashes:
                load_workspace_annotations(self.db, run, owner, scope, blobs_only=True)
            return sha256 in scope.blob_hashes

    def authorize_share_blob(self, request: Request, sha256: str, *, token: str | None = None) -> dict:
        share = self.authorize_share(request, token=token)
        if not self.share_blob_in_scope(share, sha256):
            raise HTTPException(404, "Blob not found")
        return share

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
                if message.get("type") == "op" and not peer.compact_strokes:
                    message = {**message, "op": legacy_room_stroke(message["op"])}
                text = _frame_text(message)
                if len(text.encode("utf-8")) > _MAX_FRAME_BYTES:
                    await websocket.close(1009)
                    return
                await asyncio.wait_for(websocket.send_text(text), timeout=10)
            if code is not None:
                await websocket.close(code)
                return

    def _persist(self, room: _Room, peer: _Participant, op: dict) -> int:
        def validate(run, share):
            if not _active(share) or not hmac.compare_digest(share["token_hash"], room.share["token_hash"]):
                raise HTTPException(404, "Share no longer active")
            if peer.role == "guest":
                if _credentials_changed(room.share, share):
                    raise HTTPException(401, "Share credentials changed")
                if share["permission"] != "edit":
                    raise HTTPException(403, "This share is read-only")
            owner = share["owner"]
            scope = resolve_workspace_scope(self.db.read_workspace_documents(run, owner), share["workspace_id"])
            if not validate_share_operation(self.db, run, owner, scope, op):
                raise HTTPException(403, "Operation is outside the shared workspace")

        return self.sync_service.apply_batch(
            [op], UserIdentity(room.share["owner"], via="room"), validate=validate,
            share_id=room.share["id"], publish=False,
        )[0]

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
                if op["collection"] == "documents":
                    try:
                        room.scope = await run_in_threadpool(self.scope, room.share)
                    except HTTPException as exc:
                        if exc.status_code != 404:
                            raise
                peer.send({"type": "op-ack", "opId": op["opId"], "cursor": cursor})
                if cursor > room.cursor:
                    room.cursor = cursor
                    broadcast["op"]["cursor"] = cursor
                    room.broadcast(broadcast, except_peer=peer)
        except ValidationError:
            self._socket_error(peer, "invalid-op", "Invalid sync operation", op_id)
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
        if isinstance(parsed, Spotlight):
            event = {
                "type": "spotlight", "clientId": peer.client_id, "userName": peer.nickname,
                "color": peer.color, "timestamp": int(time.time() * 1000),
            }
            if peer.viewport:
                event["viewport"] = peer.viewport
            room.broadcast(event, except_peer=peer)
            return
        if parsed.type in {"stroke-live", "laser"} and peer.role != "owner" and room.share["permission"] != "edit":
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
        else:
            broadcast = {**parsed.model_dump(exclude_none=True), **peer.identity()}
            if len(_frame_text(broadcast).encode("utf-8")) > _MAX_FRAME_BYTES:
                self._socket_error(peer, "invalid-message", "Message exceeds the room frame size limit")
                return
            if isinstance(parsed, ViewportUpdate):
                peer.viewport = broadcast
            room.broadcast(broadcast, except_peer=peer)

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
                reply = {"type": "p2p_peers", **request, "peerIds": peers}
                broadcast = {"type": kind, **request, "fromPeerId": peer.client_id}
                if not _fits_frame(reply) or not _fits_frame(broadcast):
                    self._socket_error(peer, "invalid-message", "Message exceeds the room frame size limit")
                    return
                peer.send(reply)
                room.broadcast(broadcast, except_peer=peer)
            else:
                to_id = message.get("toPeerId")
                target = room.peers.get(to_id) if isinstance(to_id, str) else None
                if target is None or target is peer or target.closing:
                    self._socket_error(peer, "peer_not_found", "Peer is not connected to this room")
                    return
                transfer_id = message.get("transferId")
                if not isinstance(transfer_id, str):
                    self._socket_error(peer, "invalid-message", "Invalid P2P transfer ID")
                    return
                relay = {
                    "type": kind, "fromPeerId": peer.client_id, "toPeerId": to_id,
                    "transferId": transfer_id, "blobHash": blob_hash,
                    **{key: message[key] for key in ("sdp", "candidate") if key in message},
                }
                if not _fits_frame(relay):
                    self._socket_error(peer, "invalid-message", "Message exceeds the room frame size limit")
                    return
                target.send(relay)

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
                    session = websocket.query_params.get("session") or websocket.headers.get(SHARE_SESSION_HEADER)
                    if not self.unlocked(share, session, account):
                        raise HTTPException(401, "Share password required")
                    if account != share["owner"]:
                        role = "guest"
                        if share["password_hash"] is not None:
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
                truncated = requested_cursor < latest_cursor and (
                    (requested_cursor > 0 and requested_cursor < window["oldestRetainedCursor"])
                    or latest_cursor - requested_cursor > _MAX_CATCHUP_OPS
                )
                existing_room = self.hub.rooms.get(share["id"])
                if existing_room is not None:
                    await self._catch_up_room(existing_room)
                # The room-change lock excludes all persisted broadcasts during replay.
                # Advance a new room to the snapshot head, then replay only to this peer.
                scope.cursor = latest_cursor
                room, peer = self.hub.join(
                    websocket, share, scope, role, session_expires_at, latest_cursor=latest_cursor,
                    catch_up_truncated=truncated,
                )
                writer = asyncio.create_task(self._write_socket(websocket, room, peer))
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
            await websocket.close({401: 4401, 404: 4404, 429: 4429}.get(exc.status_code, 4404))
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
        salt, digest = await run_in_threadpool(_password_fields, body.password)
        token = secrets.token_urlsafe(32)
        now = _now()
        # The DB transaction serializes replacement and returns revoked room IDs.
        share, replaced = await run_in_threadpool(
            db.create_share, "share_" + secrets.token_urlsafe(16), account, body.workspaceId, _token_hash(token),
            permission=body.permission, allow_math_ocr=body.allowMathOcr, password_salt=salt,
            password_hash=digest, expires_at=_expiry(body.expiresInHours, now), expires_in_hours=body.expiresInHours, now=now,
            validate=lambda documents: resolve_workspace_scope(documents, body.workspaceId),
        )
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
            share = await run_in_threadpool(db.update_share, account, share_id, now=now, **changes)
            if share is None:
                raise HTTPException(404, "Share not found")
            service.hub.configure(share)
            return {"share": service.summary(share)}

    @app.post("/api/shares/{share_id}/rotate")
    async def rotate_share(share_id: Id, account: Annotated[str, Depends(owner)]):
        token = secrets.token_urlsafe(32)
        async with service._room_changes(share_id):
            share = await run_in_threadpool(db.rotate_share_token, account, share_id, _token_hash(token))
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

    @app.get("/api/share/{token}/info")
    async def share_info(token: str, request: Request, background: BackgroundTasks, prepareBundle: bool = False):
        share = await run_in_threadpool(service.lookup_token, request, token)
        account = await run_in_threadpool(app.state.resolve_explicit_owner, request)
        unlocked = service.unlocked(share, request.headers.get(SHARE_SESSION_HEADER), account)
        needs_blobs = unlocked and any(
            peer["availableBlobs"] for peer in service.hub.participants(share["id"])
        )
        scope = await run_in_threadpool(service.scope, share, blobs=needs_blobs)
        participants = service.hub.participants(share["id"], scope.blob_hashes if unlocked else set())
        if prepareBundle and unlocked:
            background.add_task(bundles.prewarm, share, participants)
        return {
            "shareId": share["id"], "workspaceId": share["workspace_id"], **_config(share),
            "title": scope.workspace.get("title", ""), "requiresPassword": share["password_hash"] is not None,
            "unlocked": unlocked,
            "activeCount": len(participants), "participants": participants,
        }

    @app.post("/api/share/{token}/unlock")
    def unlock_share(token: str, request: Request, body: UnlockShare):
        return service.unlock(request, token, body.password)

    @app.get("/api/share/{token}/bootstrap")
    async def share_bootstrap(token: str, request: Request):
        share = await run_in_threadpool(service.authorize_share, request, token=token)
        scope = await run_in_threadpool(service.scope, share, bootstrap=True)
        return build_workspace_bootstrap(scope, share, service.hub.participants(share["id"], scope.blob_hashes))

    @app.get("/api/share/{token}/bundle")
    async def share_bundle(
        token: str, request: Request,
        since: Annotated[int, Query(ge=0, le=9_007_199_254_740_991)] = 0,
        encoding: Literal["identity", "gzip", "zstd"] | None = None,
    ):
        share = await run_in_threadpool(service.authorize_share, request, token=token)
        selected = negotiate_share_encoding(",".join(request.headers.getlist("accept-encoding")), encoding)
        return await run_in_threadpool(
            bundles.manifest, share, since, selected, service.hub.participants(share["id"]),
        )

    @app.head("/api/share/{token}/bundle/chunk/{sha256}")
    @app.get("/api/share/{token}/bundle/chunk/{sha256}")
    def share_bundle_chunk(
        token: str, sha256: str, request: Request, encoding: Literal["identity", "gzip", "zstd"] | None = None,
    ):
        share = service.authorize_share(request, token=token)
        data = bundles.chunk(share, sha256)
        selected = negotiate_share_encoding(",".join(request.headers.getlist("accept-encoding")), encoding)
        return build_share_chunk_response(request, sha256, data, selected)

    @app.head("/api/share/{token}/blobs/{sha256}")
    @app.get("/api/share/{token}/blobs/{sha256}")
    def share_blob(token: str, sha256: Sha256, request: Request):
        share = service.authorize_share_blob(request, sha256, token=token)
        return blob_response(sha256, request, share["owner"], head_only=request.method == "HEAD")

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
