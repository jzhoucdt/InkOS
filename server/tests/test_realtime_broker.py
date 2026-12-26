"""Tests for configurable room caps, multi-worker guardrails, and realtime broker fanout."""

from __future__ import annotations

import asyncio
from collections import defaultdict
from contextlib import ExitStack
import hashlib
import logging
from types import SimpleNamespace
from typing import Any

from fastapi import HTTPException
from fastapi.testclient import TestClient
import pytest
from starlette.websockets import WebSocketDisconnect

from server.app import config, share_rooms
from server.app.db import Database
from server.app.main import create_app
from server.app.p2p_signaling import P2PSignalingHub, PresenceMessage, SignalMessage
from server.app.realtime_broker import (
    InMemoryRealtimeBroker,
    ROOM_CHANNEL,
    RedisRealtimeBroker,
    build_realtime_broker_from_env,
)


class FakeRedisServer:
    """In-process Redis pub/sub router for deterministic multi-worker tests."""

    def __init__(self) -> None:
        self._subscribers: dict[str, set[FakeRedisPubSub]] = defaultdict(set)

    def client(self) -> FakeRedisClient:
        return FakeRedisClient(self)

    def subscribe(self, pubsub: FakeRedisPubSub, channels: tuple[str, ...]) -> None:
        for channel in channels:
            self._subscribers[channel].add(pubsub)

    def unsubscribe(self, pubsub: FakeRedisPubSub, channels: tuple[str, ...]) -> None:
        targets = channels or tuple(self._subscribers)
        for channel in targets:
            self._subscribers[channel].discard(pubsub)

    async def publish(self, channel: str, data: str) -> int:
        subscribers = tuple(self._subscribers.get(channel, ()))
        for subscriber in subscribers:
            await subscriber.enqueue({"type": "message", "channel": channel, "data": data})
        return len(subscribers)


class FakeRedisPubSub:
    def __init__(self, server: FakeRedisServer) -> None:
        self._server = server
        self._queue: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue()
        self._closed = False

    async def subscribe(self, *channels: str) -> None:
        self._server.subscribe(self, channels)

    async def unsubscribe(self, *channels: str) -> None:
        self._server.unsubscribe(self, channels)

    async def enqueue(self, message: dict[str, Any]) -> None:
        if not self._closed:
            await self._queue.put(message)

    async def listen(self):
        while not self._closed:
            item = await self._queue.get()
            if item is None:
                return
            yield item

    async def aclose(self) -> None:
        self._closed = True
        self._server.unsubscribe(self, ())
        await self._queue.put(None)


class FakeRedisClient:
    def __init__(self, server: FakeRedisServer) -> None:
        self._server = server

    def pubsub(self) -> FakeRedisPubSub:
        return FakeRedisPubSub(self._server)

    async def publish(self, channel: str, data: str) -> int:
        return await self._server.publish(channel, data)

    async def aclose(self) -> None:
        return None


def _fake_ws(client_id: str = "", nickname: str = "", color: str = "") -> Any:
    params = {}
    if client_id:
        params["clientId"] = client_id
    if nickname:
        params["nickname"] = nickname
    if color:
        params["color"] = color
    return SimpleNamespace(query_params=params)


def _sample_share(share_id: str = "share-1", workspace_id: str = "ws-1") -> dict[str, Any]:
    return {
        "id": share_id,
        "owner": "owner",
        "workspace_id": workspace_id,
        "permission": "edit",
        "allow_math_ocr": False,
        "password_hash": None,
        "password_salt": None,
        "expires_at": None,
        "expires_in_hours": None,
        "revoked_at": None,
        "token_hash": "0" * 64,
        "created_at": 1,
        "updated_at": 1,
    }


def _sample_scope(workspace_id: str = "ws-1", blobs: set[str] | None = None) -> share_rooms.WorkspaceScope:
    return share_rooms.WorkspaceScope(
        workspace={"id": workspace_id, "title": "Shared"},
        documents={workspace_id: {"id": workspace_id}},
        blob_hashes=set(blobs or ()),
        resource_targets=set(),
        cursor=1,
    )


def _drain_queue(peer: share_rooms._Participant) -> list[tuple[dict | None, int | None]]:
    items = []
    while not peer.queue.empty():
        frame, code = peer.queue.get_nowait()
        message = frame.message if isinstance(frame, share_rooms._EncodedFrame) else frame
        items.append((message, code))
    return items


async def _settle(brokers: tuple[RedisRealtimeBroker, ...]) -> None:
    for broker in brokers:
        await broker.flush()
    # Yield a few event-loop ticks so subscriber tasks process queued messages.
    for _ in range(5):
        await asyncio.sleep(0)


# --- 1. Configurable participant cap & worker config validation ---


def test_room_max_participants_config_defaults_and_bounds(monkeypatch):
    monkeypatch.delenv("INKOS_ROOM_MAX_PARTICIPANTS", raising=False)
    assert config.room_max_participants() == 32

    monkeypatch.setenv("INKOS_ROOM_MAX_PARTICIPANTS", "64")
    assert config.room_max_participants() == 64

    monkeypatch.setenv("INKOS_ROOM_MAX_PARTICIPANTS", str(config.MIN_ROOM_MAX_PARTICIPANTS))
    assert config.room_max_participants() == config.MIN_ROOM_MAX_PARTICIPANTS

    monkeypatch.setenv("INKOS_ROOM_MAX_PARTICIPANTS", str(config.MAX_ROOM_MAX_PARTICIPANTS))
    assert config.room_max_participants() == config.MAX_ROOM_MAX_PARTICIPANTS

    for invalid in ("0", "-5", str(config.MAX_ROOM_MAX_PARTICIPANTS + 1), "not-a-number"):
        monkeypatch.setenv("INKOS_ROOM_MAX_PARTICIPANTS", invalid)
        with pytest.raises(ValueError, match="INKOS_ROOM_MAX_PARTICIPANTS"):
            config.room_max_participants()

    with pytest.raises(ValueError, match="max_participants"):
        share_rooms.ShareRoomHub(max_participants=0)
    with pytest.raises(ValueError, match="max_participants"):
        share_rooms.ShareRoomHub(max_participants=config.MAX_ROOM_MAX_PARTICIPANTS + 1)


def test_configurable_room_participant_cap_end_to_end(tmp_path, monkeypatch):
    monkeypatch.setenv("INKOS_ROOM_MAX_PARTICIPANTS", "3")
    db = Database(f"sqlite:///{tmp_path / 'cap.sqlite3'}")
    accounts = {"owner-token": "owner"}
    app = create_app(db, require_auth=True, resolve_bearer=accounts.get, blob_dir=tmp_path / "blobs")
    assert app.state.room_hub.max_participants == 3

    with TestClient(app) as client:
        op = {
            "opId": "doc-ws-1",
            "documentId": "ws-cap",
            "collection": "documents",
            "entityId": "ws-cap",
            "action": "put",
            "timestamp": 1,
            "value": {"id": "ws-cap", "title": "Cap test", "kind": "workspace"},
        }
        assert client.post("/api/sync/ops", json={"operations": [op]}, headers={"Authorization": "Bearer owner-token"}).status_code == 200
        created = client.post("/api/shares", json={"workspaceId": "ws-cap"}, headers={"Authorization": "Bearer owner-token"})
        assert created.status_code == 201
        token = created.json()["token"]
        path = f"/api/share/{token}/ws"

        with ExitStack() as stack:
            peers = [stack.enter_context(client.websocket_connect(path)) for _ in range(3)]
            for ws in peers:
                msg = ws.receive_json()
                assert msg["type"] == "welcome"
            with client.websocket_connect(path) as rejected:
                with pytest.raises(WebSocketDisconnect) as exc:
                    rejected.receive_json()
                assert exc.value.code == 4429


def test_resolve_uvicorn_workers_guardrails(monkeypatch, caplog):
    monkeypatch.delenv("INKOS_UVICORN_WORKERS", raising=False)
    monkeypatch.delenv("INKOS_REALTIME_REDIS_URL", raising=False)
    with caplog.at_level(logging.WARNING):
        assert config.resolve_uvicorn_workers() == 1
    assert not caplog.records

    caplog.clear()
    monkeypatch.setenv("INKOS_UVICORN_WORKERS", "4")
    with caplog.at_level(logging.WARNING):
        assert config.resolve_uvicorn_workers() == 4
    assert len(caplog.records) == 1
    assert "INKOS_REALTIME_REDIS_URL" in caplog.records[0].message
    assert "sticky" in caplog.records[0].message.lower()

    caplog.clear()
    monkeypatch.setenv("INKOS_REALTIME_REDIS_URL", "redis://localhost:6379/0")
    with caplog.at_level(logging.WARNING):
        assert config.resolve_uvicorn_workers() == 4
    assert not caplog.records

    monkeypatch.setenv("INKOS_UVICORN_WORKERS", "0")
    with pytest.raises(ValueError, match="INKOS_UVICORN_WORKERS"):
        config.resolve_uvicorn_workers()


# --- 2. In-memory broker & env factory ---


def test_in_memory_broker_and_env_factory(monkeypatch):
    monkeypatch.delenv("INKOS_REALTIME_REDIS_URL", raising=False)
    broker = build_realtime_broker_from_env()
    assert isinstance(broker, InMemoryRealtimeBroker)
    assert broker.is_shared is False

    async def check():
        await broker.start()
        assert broker.publish_soon(ROOM_CHANNEL, {"kind": "noop"}) is None
        await broker.publish(ROOM_CHANNEL, {"kind": "noop"})
        await broker.close()

    asyncio.run(check())

    monkeypatch.setenv("INKOS_REALTIME_REDIS_URL", "redis://localhost:6379/0")
    redis_broker = build_realtime_broker_from_env()
    assert isinstance(redis_broker, RedisRealtimeBroker)
    assert redis_broker.is_shared is True
    assert redis_broker.redis_url == "redis://localhost:6379/0"


def test_redis_broker_missing_dependency_error(monkeypatch):
    import builtins

    real_import = builtins.__import__

    def fake_import(name, *args, **kwargs):
        if name == "redis.asyncio" or name == "redis":
            raise ImportError("No module named 'redis'")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", fake_import)
    broker = RedisRealtimeBroker(redis_url="redis://localhost:6379/0")

    async def check():
        with pytest.raises(RuntimeError, match="redis"):
            await broker.start()

    asyncio.run(check())


# --- 3. Cross-worker Redis pub/sub origin deduplication & fanout ---


def test_redis_broker_origin_worker_deduplication():
    async def check():
        server = FakeRedisServer()
        broker_a = RedisRealtimeBroker(worker_id="worker-a", redis_client=server.client())
        broker_b = RedisRealtimeBroker(worker_id="worker-b", redis_client=server.client())
        received_a: list[dict[str, Any]] = []
        received_b: list[dict[str, Any]] = []
        broker_a.subscribe(ROOM_CHANNEL, received_a.append)
        broker_b.subscribe(ROOM_CHANNEL, received_b.append)
        await broker_a.start()
        await broker_b.start()
        try:
            await broker_a.publish(ROOM_CHANNEL, {"kind": "ping", "seq": 1})
            await _settle((broker_a, broker_b))
            assert received_a == []
            assert received_b == [{"kind": "ping", "seq": 1}]
        finally:
            await broker_a.close()
            await broker_b.close()

    asyncio.run(check())


def test_cross_worker_room_presence_caps_broadcasts_and_lifecycle():
    async def check():
        server = FakeRedisServer()
        broker_a = RedisRealtimeBroker(worker_id="worker-a", redis_client=server.client())
        broker_b = RedisRealtimeBroker(worker_id="worker-b", redis_client=server.client())
        hub_a = share_rooms.ShareRoomHub(max_participants=2, broker=broker_a)
        hub_b = share_rooms.ShareRoomHub(max_participants=2, broker=broker_b)
        await broker_a.start()
        await broker_b.start()
        try:
            share = _sample_share()
            scope = _sample_scope()

            room_a, peer_a = hub_a.join(
                _fake_ws(client_id="peer-a", nickname="Alice"), share, scope, "owner", None, latest_cursor=1,
            )
            await _settle((broker_a, broker_b))

            # Worker B sees Alice's presence even before any local peer joins Worker B.
            assert [p["clientId"] for p in hub_b.participants(share["id"])] == ["peer-a"]

            room_b, peer_b = hub_b.join(
                _fake_ws(client_id="peer-b", nickname="Bob"), share, scope, "guest", None, latest_cursor=1,
            )
            await _settle((broker_a, broker_b))

            # Both workers report 2 participants across the cluster.
            assert {p["clientId"] for p in hub_a.participants(share["id"])} == {"peer-a", "peer-b"}
            assert {p["clientId"] for p in hub_b.participants(share["id"])} == {"peer-a", "peer-b"}

            # Cap of 2 is enforced on BOTH workers.
            with pytest.raises(HTTPException) as exc_a:
                hub_a.join(_fake_ws(client_id="peer-c"), share, scope, "guest", None, latest_cursor=1)
            assert exc_a.value.status_code == 429

            with pytest.raises(HTTPException) as exc_b:
                hub_b.join(_fake_ws(client_id="peer-c"), share, scope, "guest", None, latest_cursor=1)
            assert exc_b.value.status_code == 429

            # Drain join/welcome/presence messages.
            msgs_a = _drain_queue(peer_a)
            msgs_b = _drain_queue(peer_b)
            assert msgs_b[0][0]["type"] == "welcome"
            assert {p["clientId"] for p in msgs_b[0][0]["participants"]} == {"peer-a", "peer-b"}
            assert any(
                m and m.get("type") == "presence" and {p["clientId"] for p in m["participants"]} == {"peer-a", "peer-b"}
                for m, _ in msgs_a
            )

            # Ephemeral broadcast from Worker A reaches Worker B without duplicating on Worker A.
            cursor_event = {"type": "cursor", "clientId": "peer-a", "targetId": "ws-1", "x": 10, "y": 20, "tool": "pen", "ts": 1}
            room_a.broadcast(cursor_event, except_peer=peer_a)
            await _settle((broker_a, broker_b))
            assert _drain_queue(peer_a) == []
            assert _drain_queue(peer_b) == [(cursor_event, None)]

            # Room op fanout advances cursor and delivers op to Worker B.
            op = {
                "opId": "op-1",
                "documentId": "ws-1",
                "collection": "notes",
                "entityId": "note-1",
                "action": "put",
                "timestamp": 10,
                "value": {"id": "note-1", "text": "hello"},
            }
            hub_a.publish_room_op(share["id"], "peer-a", op, 5)
            await _settle((broker_a, broker_b))
            assert room_b.cursor == 5
            op_msgs_b = _drain_queue(peer_b)
            assert len(op_msgs_b) == 1
            assert op_msgs_b[0][0]["type"] == "op"
            assert op_msgs_b[0][0]["op"]["cursor"] == 5

            # Leave frees a slot across workers.
            hub_b.leave(room_b, peer_b)
            await _settle((broker_a, broker_b))
            assert [p["clientId"] for p in hub_a.participants(share["id"])] == ["peer-a"]
            room_b2, peer_b2 = hub_b.join(
                _fake_ws(client_id="peer-c", nickname="Carol"), share, scope, "guest", None, latest_cursor=5,
            )
            await _settle((broker_a, broker_b))
            _drain_queue(peer_b2)

            # Room close on Worker A closes peers on Worker B.
            hub_a.close(share["id"], "revoked")
            await _settle((broker_a, broker_b))
            closed_b = _drain_queue(peer_b2)
            assert closed_b == [({"type": "room-closed", "reason": "revoked"}, 4410)]
            assert share["id"] not in hub_b.rooms
        finally:
            await broker_a.close()
            await broker_b.close()

    asyncio.run(check())


def test_cross_worker_room_p2p_signaling_relay():
    async def check():
        server = FakeRedisServer()
        broker_a = RedisRealtimeBroker(worker_id="worker-a", redis_client=server.client())
        broker_b = RedisRealtimeBroker(worker_id="worker-b", redis_client=server.client())
        hub_a = share_rooms.ShareRoomHub(broker=broker_a)
        hub_b = share_rooms.ShareRoomHub(broker=broker_b)
        svc_a = share_rooms.ShareService(None, hub=hub_a)
        svc_b = share_rooms.ShareService(None, hub=hub_b)
        await broker_a.start()
        await broker_b.start()
        try:
            blob = hashlib.sha256(b"cross-worker-pdf").hexdigest()
            share = _sample_share()
            scope = _sample_scope(blobs={blob})
            svc_a.scope = lambda *_args, **_kwargs: scope
            svc_b.scope = lambda *_args, **_kwargs: scope

            room_a, peer_a = hub_a.join(_fake_ws(client_id="seed"), share, scope, "owner", None, latest_cursor=1)
            room_b, peer_b = hub_b.join(_fake_ws(client_id="leech"), share, scope, "guest", None, latest_cursor=1)
            await _settle((broker_a, broker_b))
            _drain_queue(peer_a)
            _drain_queue(peer_b)

            # Worker A advertises blob; Worker B discovers it via p2p_have and p2p_want.
            await svc_a._p2p(room_a, peer_a, {"type": "p2p_have", "blobHashes": [blob]})
            await _settle((broker_a, broker_b))
            b_msgs = [msg for msg, _ in _drain_queue(peer_b)]
            assert any(msg["type"] == "p2p_have" and msg["fromPeerId"] == "seed" for msg in b_msgs)

            await svc_b._p2p(room_b, peer_b, {"type": "p2p_want", "blobHash": blob, "requestId": "req-1"})
            await _settle((broker_a, broker_b))
            want_reply = [msg for msg, _ in _drain_queue(peer_b)]
            assert want_reply == [{"type": "p2p_peers", "blobHash": blob, "requestId": "req-1", "peerIds": ["seed"]}]
            a_msgs = [msg for msg, _ in _drain_queue(peer_a)]
            assert a_msgs == [{"type": "p2p_want", "blobHash": blob, "requestId": "req-1", "fromPeerId": "leech"}]

            # Targeted p2p_offer / p2p_answer / p2p_ice across workers.
            await svc_b._p2p(room_b, peer_b, {
                "type": "p2p_offer", "toPeerId": "seed", "transferId": "tx-1", "blobHash": blob,
                "sdp": {"type": "offer", "sdp": "v=0"},
            })
            await _settle((broker_a, broker_b))
            assert _drain_queue(peer_b) == []
            assert _drain_queue(peer_a) == [(
                {
                    "type": "p2p_offer", "fromPeerId": "leech", "toPeerId": "seed",
                    "transferId": "tx-1", "blobHash": blob, "sdp": {"type": "offer", "sdp": "v=0"},
                },
                None,
            )]

            await svc_a._p2p(room_a, peer_a, {
                "type": "p2p_answer", "toPeerId": "leech", "transferId": "tx-1", "blobHash": blob,
                "sdp": {"type": "answer", "sdp": "v=0"},
            })
            await svc_a._p2p(room_a, peer_a, {
                "type": "p2p_ice", "toPeerId": "leech", "transferId": "tx-1", "blobHash": blob,
                "candidate": {"candidate": "cand-1"},
            })
            await _settle((broker_a, broker_b))
            assert _drain_queue(peer_a) == []
            b_relayed = [msg for msg, _ in _drain_queue(peer_b)]
            assert [msg["type"] for msg in b_relayed] == ["p2p_answer", "p2p_ice"]
            assert b_relayed[0]["fromPeerId"] == "seed"
            assert b_relayed[1]["candidate"] == {"candidate": "cand-1"}
        finally:
            await broker_a.close()
            await broker_b.close()

    asyncio.run(check())


def test_cross_worker_p2p_signaling_hub_relay_and_deduplication():
    async def check():
        server = FakeRedisServer()
        broker_a = RedisRealtimeBroker(worker_id="worker-a", redis_client=server.client())
        broker_b = RedisRealtimeBroker(worker_id="worker-b", redis_client=server.client())
        hub_a = P2PSignalingHub(broker=broker_a)
        hub_b = P2PSignalingHub(broker=broker_b)
        await broker_a.start()
        await broker_b.start()
        try:
            blob = hashlib.sha256(b"p2p-blob").hexdigest()
            hub_a.presence("acct-1", PresenceMessage(deviceId="dev-a", label="Desktop", availableBlobs=[blob]))
            await _settle((broker_a, broker_b))

            # Worker B sees dev-a from Worker A and matches blob query.
            pres_b = hub_b.presence("acct-1", PresenceMessage(deviceId="dev-b", label="Tablet", queryBlob=blob))
            assert pres_b["matchingPeers"] == ["dev-a"]
            assert [p["deviceId"] for p in pres_b["peers"]] == ["dev-a"]
            await _settle((broker_a, broker_b))

            # Start a long-poll on Worker B for dev-b, then send an offer from Worker A.
            poll_task = asyncio.create_task(hub_b.poll("acct-1", "dev-b", timeout=5.0))
            await asyncio.sleep(0)
            sent = hub_a.signal("acct-1", SignalMessage(
                fromDeviceId="dev-a", toDeviceId="dev-b", type="offer", payload={"sdp": "offer-sdp"},
            ))
            assert sent["delivered"] == 1
            await _settle((broker_a, broker_b))

            received = await asyncio.wait_for(poll_task, timeout=2.0)
            assert len(received) == 1
            assert received[0]["messageId"] == sent["messageId"]
            assert received[0]["type"] == "offer"
            assert received[0]["payload"] == {"sdp": "offer-sdp"}

            # Verify no duplicate delivery on origin worker A when polling dev-b on Worker A.
            origin_inbox = await hub_a.poll("acct-1", "dev-b", timeout=0)
            assert len(origin_inbox) == 1
            assert origin_inbox[0]["messageId"] == sent["messageId"]

            # Reply answer + ice from Worker B to dev-a on Worker A.
            hub_b.signal("acct-1", SignalMessage(
                fromDeviceId="dev-b", toDeviceId="dev-a", type="answer", payload={"sdp": "answer-sdp"},
            ))
            hub_b.signal("acct-1", SignalMessage(
                fromDeviceId="dev-b", toDeviceId="dev-a", type="ice", payload={"candidate": "c1"},
            ))
            await _settle((broker_a, broker_b))

            dev_a_msgs = await hub_a.poll("acct-1", "dev-a", timeout=0)
            assert [m["type"] for m in dev_a_msgs] == ["answer", "ice"]
            assert dev_a_msgs[0]["payload"] == {"sdp": "answer-sdp"}
            assert dev_a_msgs[1]["payload"] == {"candidate": "c1"}
        finally:
            await broker_a.close()
            await broker_b.close()

    asyncio.run(check())


def test_cross_worker_avatar_and_presentation_state_lifecycle():
    async def check():
        server = FakeRedisServer()
        broker_a = RedisRealtimeBroker(worker_id="worker-a", redis_client=server.client())
        broker_b = RedisRealtimeBroker(worker_id="worker-b", redis_client=server.client())
        hub_a = share_rooms.ShareRoomHub(broker=broker_a)
        hub_b = share_rooms.ShareRoomHub(broker=broker_b)
        await broker_a.start()
        await broker_b.start()
        try:
            share = _sample_share()
            scope = _sample_scope()
            room_a, presenter = hub_a.join(
                _fake_ws(client_id="host", nickname="Host"),
                share, scope, "owner", None, latest_cursor=1,
                avatar_url="https://cdn.example/host.png",
            )
            await _settle((broker_a, broker_b))

            # Presenter starts presentation on Worker A before Worker B has any local peers.
            room_a.presentation_mode = True
            room_a.presenter_client_id = presenter.client_id
            room_a.broadcast({
                "type": "presentation_state",
                "active": True,
                "presenterClientId": presenter.client_id,
                "presenterName": presenter.nickname,
                "presenterColor": presenter.color,
                "presenterAvatarUrl": presenter.avatar_url,
            })
            await _settle((broker_a, broker_b))

            # Late joiner on Worker B receives active presentation state and presenter's avatarUrl.
            room_b, listener = hub_b.join(
                _fake_ws(client_id="guest", nickname="Guest"),
                share, scope, "guest", None, latest_cursor=1,
            )
            welcome_b = _drain_queue(listener)[0][0]
            assert welcome_b["type"] == "welcome"
            assert welcome_b["presentationMode"] is True
            assert welcome_b["presenterClientId"] == "host"
            host_entry = next(p for p in welcome_b["participants"] if p["clientId"] == "host")
            assert host_entry["avatarUrl"] == "https://cdn.example/host.png"
            await _settle((broker_a, broker_b))
            _drain_queue(listener)

            # Presenter disconnects as the only peer on Worker A; Worker B ends presentation.
            hub_a.leave(room_a, presenter)
            await _settle((broker_a, broker_b))

            events_b = [msg for msg, _ in _drain_queue(listener)]
            assert any(
                msg == {"type": "presentation_state", "active": False, "presenterClientId": None}
                for msg in events_b
            )
            assert room_b.presentation_mode is False
            assert room_b.presenter_client_id is None
        finally:
            await broker_a.close()
            await broker_b.close()

    asyncio.run(check())

