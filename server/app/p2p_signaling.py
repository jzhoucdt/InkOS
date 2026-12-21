"""Account-scoped WebRTC signaling with optional multi-worker pub/sub fanout."""

import asyncio
from collections import deque
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from inspect import isawaitable, iscoroutinefunction
import json
import time
from typing import Annotated, Any, Literal
from uuid import uuid4

from anyio import create_task_group
from fastapi import Depends, FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from pydantic import BaseModel, Field, JsonValue, TypeAdapter, ValidationError
from starlette.concurrency import run_in_threadpool

from .realtime_broker import InMemoryRealtimeBroker, P2P_CHANNEL, RealtimeBroker

DeviceId = Annotated[str, Field(min_length=1, max_length=128)]
Sha256 = Annotated[str, Field(min_length=64, max_length=64, pattern=r"^[0-9a-f]{64}$")]
SignalType = Literal["blob-query", "blob-have", "offer", "answer", "ice"]
WebSocketOwner = Callable[[WebSocket], str | None | Awaitable[str | None]]
SIGNAL_SIZE_ERROR = "Signal payload exceeds 16 KiB limit"
_device_id_validator = TypeAdapter(DeviceId)


class PresenceMessage(BaseModel):
    deviceId: DeviceId
    label: str | None = Field(default=None, max_length=128)
    capabilities: list[str] = Field(default_factory=list)
    availableBlobs: list[Sha256] = Field(default_factory=list)
    queryBlob: Sha256 | None = None


class SignalMessage(BaseModel):
    fromDeviceId: DeviceId
    toDeviceId: DeviceId | None = None
    type: SignalType
    payload: JsonValue = Field(default_factory=dict)


@dataclass(slots=True)
class _Peer:
    label: str | None
    capabilities: list[str]
    available_blobs: frozenset[str]
    last_seen: float


@dataclass(slots=True)
class _Account:
    peers: dict[str, _Peer] = field(default_factory=dict)
    inboxes: dict[str, deque[tuple[float, dict[str, Any]]]] = field(default_factory=dict)


@dataclass(slots=True)
class _PollWaiters:
    event: asyncio.Event = field(default_factory=asyncio.Event)
    count: int = 0


class P2PSignalingHub:
    """Manage presence, queues, and waiting polls on one asyncio event loop."""

    def __init__(
        self,
        *,
        presence_ttl_seconds: float = 45.0,
        max_signal_bytes: int = 16 * 1024,
        max_queue_per_device: int = 128,
        max_devices_per_account: int = 64,
        max_available_blobs_per_device: int = 10_000,
        signal_ttl_seconds: float = 60.0,
        clock: Callable[[], float] = time.monotonic,
        broker: RealtimeBroker | None = None,
    ):
        self.presence_ttl_seconds = presence_ttl_seconds
        self.max_signal_bytes = max_signal_bytes
        self.max_queue_per_device = max_queue_per_device
        self.max_devices_per_account = max_devices_per_account
        self.max_available_blobs_per_device = max_available_blobs_per_device
        self.signal_ttl_seconds = signal_ttl_seconds
        self.clock = clock
        self.broker: RealtimeBroker = broker if broker is not None else InMemoryRealtimeBroker()
        self._accounts: dict[str, _Account] = {}
        self._waiters: dict[tuple[str, str], _PollWaiters] = {}
        self._next_sweep = float("-inf")
        self._unsubscribe_broker: Callable[[], None] | None = None
        if self.broker.is_shared:
            self._unsubscribe_broker = self.broker.subscribe(P2P_CHANNEL, self._handle_broker_event)

    def _handle_broker_event(self, event: dict[str, Any]) -> None:
        kind = event.get("kind")
        if kind == "p2p_presence":
            self._apply_remote_presence(event)
        elif kind == "p2p_signal":
            self._apply_remote_signal(event)

    def _apply_remote_presence(self, event: dict[str, Any]) -> None:
        account = event.get("account")
        device_id = event.get("deviceId")
        if not isinstance(account, str) or not isinstance(device_id, str):
            return
        now = self.clock()
        state = self._current_account(account, now)
        if state is None:
            state = _Account()
        peer = state.peers.get(device_id)
        if peer is None and len(state.peers) >= self.max_devices_per_account:
            return
        if peer is not None and event.get("preserveMetadata"):
            peer.last_seen = now
        else:
            label = event.get("label")
            capabilities = event.get("capabilities")
            available_blobs = event.get("availableBlobs")
            state.peers[device_id] = _Peer(
                label if isinstance(label, str) else None,
                [item for item in capabilities if isinstance(item, str)] if isinstance(capabilities, list) else [],
                frozenset(item for item in available_blobs if isinstance(item, str))
                if isinstance(available_blobs, list) else frozenset(),
                now,
            )
        self._accounts[account] = state

    def _apply_remote_signal(self, event: dict[str, Any]) -> None:
        account = event.get("account")
        message_id = event.get("messageId")
        message = event.get("message")
        recipients = event.get("recipients")
        if (not isinstance(account, str) or not isinstance(message_id, str)
                or not isinstance(message, dict) or not isinstance(recipients, list)):
            return
        now = self.clock()
        state = self._current_account(account, now)
        if state is None:
            state = _Account()
            self._accounts[account] = state
        for device_id in recipients:
            if not isinstance(device_id, str):
                continue
            queue = state.inboxes.get(device_id)
            if len(queue or ()) >= self.max_queue_per_device:
                continue
            if queue is not None and any(item.get("messageId") == message_id for _, item in queue):
                continue
            if queue is None:
                queue = state.inboxes[device_id] = deque()
            queue.append((now, {**message, "toDeviceId": device_id, "messageId": message_id}))
            waiters = self._waiters.get((account, device_id))
            if waiters is not None:
                waiters.event.set()

    def _prune_account(self, account: str, now: float) -> _Account | None:
        state = self._accounts.get(account)
        if state is None:
            return None
        for device_id, peer in list(state.peers.items()):
            if now - peer.last_seen > self.presence_ttl_seconds:
                del state.peers[device_id]
        for device_id, queue in list(state.inboxes.items()):
            while queue and now - queue[0][0] > self.signal_ttl_seconds:
                queue.popleft()
            if not queue:
                del state.inboxes[device_id]
        if not state.peers and not state.inboxes:
            del self._accounts[account]
            return None
        return state

    def _current_account(self, account: str, now: float) -> _Account | None:
        # Sweep idle accounts periodically on traffic, with no background task.
        if now >= self._next_sweep:
            for account_id in list(self._accounts):
                self._prune_account(account_id, now)
            self._next_sweep = now + max(1.0, min(self.presence_ttl_seconds, self.signal_ttl_seconds))
            return self._accounts.get(account)
        return self._prune_account(account, now)

    def _upsert_peer(self, account: str, body: PresenceMessage, *, preserve_metadata: bool = False) -> _Account:
        now = self.clock()
        state = self._current_account(account, now)
        if state is None:
            state = _Account()
        peer = state.peers.get(body.deviceId)
        if peer is None and len(state.peers) >= self.max_devices_per_account:
            raise HTTPException(429, "Account device limit reached")
        if peer is not None and preserve_metadata:
            peer.last_seen = now
        else:
            state.peers[body.deviceId] = _Peer(
                body.label, list(body.capabilities), frozenset(body.availableBlobs), now,
            )
        self._accounts[account] = state
        return state

    @staticmethod
    def _peer_list(state: _Account | None, device_id: str | None, has_blob: str | None) -> list[dict[str, Any]]:
        if state is None:
            return []
        return [
            {
                "deviceId": peer_id,
                "label": peer.label,
                "capabilities": list(peer.capabilities),
                "blobCount": len(peer.available_blobs),
                "lastSeenAt": peer.last_seen,
            }
            for peer_id, peer in state.peers.items()
            if peer_id != device_id and (has_blob is None or has_blob in peer.available_blobs)
        ]

    def presence(self, account: str, body: PresenceMessage) -> dict[str, Any]:
        if len(body.availableBlobs) > self.max_available_blobs_per_device:
            raise HTTPException(422, "Device advertises too many blobs")
        state = self._upsert_peer(account, body)
        if self.broker.is_shared:
            self.broker.publish_soon(P2P_CHANNEL, {
                "kind": "p2p_presence",
                "account": account,
                "deviceId": body.deviceId,
                "label": body.label,
                "capabilities": list(body.capabilities),
                "availableBlobs": list(body.availableBlobs),
                "preserveMetadata": False,
            })
        result = {
            "deviceId": body.deviceId,
            "ttlSeconds": self.presence_ttl_seconds,
            "peers": self._peer_list(state, body.deviceId, None),
        }
        if body.queryBlob is not None:
            result["matchingPeers"] = [
                peer_id for peer_id, peer in state.peers.items()
                if peer_id != body.deviceId and body.queryBlob in peer.available_blobs
            ]
        return result

    def peers(self, account: str, device_id: str | None = None, has_blob: str | None = None) -> list[dict[str, Any]]:
        return self._peer_list(self._current_account(account, self.clock()), device_id, has_blob)

    def connect(self, account: str, device_id: str) -> None:
        self._upsert_peer(account, PresenceMessage(deviceId=device_id), preserve_metadata=True)
        if self.broker.is_shared:
            self.broker.publish_soon(P2P_CHANNEL, {
                "kind": "p2p_presence",
                "account": account,
                "deviceId": device_id,
                "label": None,
                "capabilities": [],
                "availableBlobs": [],
                "preserveMetadata": True,
            })

    def signal(self, account: str, body: SignalMessage) -> dict[str, Any]:
        message = body.model_dump()
        try:
            serialized = json.dumps(message, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
            size = len(serialized.encode("utf-8"))
        except (ValueError, RecursionError) as exc:
            raise HTTPException(422, "Signal must contain valid JSON") from exc
        if size > self.max_signal_bytes:
            raise HTTPException(413, SIGNAL_SIZE_ERROR)

        target = body.toDeviceId
        broadcast = body.type == "blob-query" and target in (None, "*")
        if not broadcast and target in (None, "*"):
            raise HTTPException(422, "A recipient device is required for this signal type")

        now = self.clock()
        state = self._current_account(account, now)
        message_id = uuid4().hex
        recipients = []
        if state is not None:
            if broadcast:
                candidates = [device_id for device_id in state.peers if device_id != body.fromDeviceId]
            else:
                candidates = [target] if target in state.peers else []
            for device_id in candidates:
                queue = state.inboxes.get(device_id)
                if len(queue or ()) >= self.max_queue_per_device:
                    if broadcast:
                        continue
                    raise HTTPException(429, "Recipient signal queue is full")
                if queue is None:
                    queue = state.inboxes[device_id] = deque()
                queue.append((now, {**message, "toDeviceId": device_id, "messageId": message_id}))
                recipients.append(device_id)
                waiters = self._waiters.get((account, device_id))
                if waiters is not None:
                    waiters.event.set()
        if self.broker.is_shared and recipients:
            self.broker.publish_soon(P2P_CHANNEL, {
                "kind": "p2p_signal",
                "account": account,
                "messageId": message_id,
                "message": message,
                "recipients": list(recipients),
            })
        return {"delivered": len(recipients), "recipients": recipients, "messageId": message_id}

    def _drain(self, state: _Account | None, key: tuple[str, str]) -> list[dict[str, Any]]:
        waiters = self._waiters.get(key)
        if waiters is not None:
            waiters.event.clear()
        queue = state.inboxes.pop(key[1], ()) if state is not None else ()
        return [message for _, message in queue]

    async def poll(self, account: str, device_id: str, timeout: float = 15.0) -> list[dict[str, Any]]:
        timeout = min(30.0, max(0.0, timeout))
        now = self.clock()
        state = self._current_account(account, now)
        key = (account, device_id)
        if state is not None:
            peer = state.peers.get(device_id)
            if peer is not None:
                peer.last_seen = now
        messages = self._drain(state, key)
        if messages or timeout == 0:
            return messages

        waiters = self._waiters.get(key)
        if waiters is None:
            waiters = self._waiters[key] = _PollWaiters()
        waiters.count += 1
        try:
            await asyncio.wait_for(waiters.event.wait(), timeout)
        except asyncio.TimeoutError:
            pass
        finally:
            waiters.count -= 1
            if not waiters.count:
                del self._waiters[key]
        return self._drain(self._current_account(account, self.clock()), key)


def register_p2p_routes(
    app: FastAPI,
    owner_dep: Callable[..., str],
    *,
    resolve_ws_owner: WebSocketOwner | None = None,
) -> None:
    hub = getattr(app.state, "p2p_hub", None)
    if hub is None:
        hub = app.state.p2p_hub = P2PSignalingHub()

    @app.post("/api/p2p/presence")
    async def presence(body: PresenceMessage, account: str = Depends(owner_dep)):
        return hub.presence(account, body)

    @app.get("/api/p2p/peers")
    async def peers(deviceId: DeviceId | None = None, hasBlob: Sha256 | None = None, account: str = Depends(owner_dep)):
        return {"peers": hub.peers(account, deviceId, hasBlob)}

    @app.post("/api/p2p/signal")
    async def signal(body: SignalMessage, account: str = Depends(owner_dep)):
        return hub.signal(account, body)

    @app.get("/api/p2p/signal/poll")
    async def poll(deviceId: DeviceId, timeout: float = 15.0, account: str = Depends(owner_dep)):
        return {"messages": await hub.poll(account, deviceId, timeout)}

    if resolve_ws_owner is None:
        return

    @app.websocket("/api/p2p/ws")
    async def websocket_signaling(websocket: WebSocket):
        try:
            if iscoroutinefunction(resolve_ws_owner):
                account = await resolve_ws_owner(websocket)
            else:
                account = await run_in_threadpool(resolve_ws_owner, websocket)
                if isawaitable(account):
                    account = await account
        except HTTPException:
            account = None
        if not account:
            # Complete the handshake so clients can receive the application close code.
            await websocket.accept()
            await websocket.close(code=4401)
            return
        try:
            device_id = _device_id_validator.validate_python(websocket.query_params.get("deviceId"))
            hub.connect(account, device_id)
        except (ValidationError, HTTPException) as exc:
            await websocket.accept()
            await websocket.close(code=4400 if isinstance(exc, ValidationError) else 4429)
            return

        await websocket.accept()
        send_lock = asyncio.Lock()
        heartbeat = max(0.001, min(15.0, hub.presence_ttl_seconds / 2))

        async def receive_signals():
            while True:
                frame = await websocket.receive()
                if frame["type"] == "websocket.disconnect":
                    return
                try:
                    raw = frame.get("text")
                    if raw is None:
                        raise HTTPException(422, "Signal must be a JSON text frame")
                    if len(raw.encode("utf-8")) > hub.max_signal_bytes:
                        raise HTTPException(413, SIGNAL_SIZE_ERROR)
                    data = json.loads(raw)
                    if not isinstance(data, dict):
                        raise HTTPException(422, "Signal must be a JSON object")
                    if data.setdefault("fromDeviceId", device_id) != device_id:
                        raise HTTPException(422, "Signal sender must match the connected device")
                    result = hub.signal(account, SignalMessage.model_validate(data))
                except (ValueError, RecursionError):
                    result = {"status": 422, "detail": "Invalid signal frame"}
                except HTTPException as exc:
                    result = {"status": exc.status_code, "detail": exc.detail}
                async with send_lock:
                    await websocket.send_json(result)

        async with create_task_group() as group:
            async def send_signals():
                try:
                    while True:
                        messages = await hub.poll(account, device_id, heartbeat)
                        for message in messages:
                            async with send_lock:
                                await websocket.send_json(message)
                except (WebSocketDisconnect, OSError):
                    group.cancel_scope.cancel()

            group.start_soon(send_signals)
            try:
                await receive_signals()
            except (WebSocketDisconnect, OSError):
                pass
            finally:
                group.cancel_scope.cancel()
