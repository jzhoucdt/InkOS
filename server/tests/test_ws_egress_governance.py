import asyncio
import json
from types import SimpleNamespace

import pytest

from server.app import __main__ as server_main
from server.app import config, share_rooms
from server.app.main import Operation


def _make_share(share_id: str = "share-1", permission: str = "edit") -> dict:
    return {
        "id": share_id,
        "permission": permission,
        "allow_math_ocr": False,
        "expires_at": None,
        "revoked_at": None,
    }


def _make_scope(workspace_id: str = "ws-1"):
    doc = {"id": workspace_id, "kind": "workspace"}
    return share_rooms.WorkspaceScope(
        workspace=doc,
        documents={workspace_id: doc},
        blob_hashes=set(),
        resource_targets={f"board:{workspace_id}"},
    )


def _make_peer(client_id: str, *, role: str = "edit", user_id: str | None = None, compact: bool = True):
    peer = share_rooms._Participant(client_id, f"User-{client_id}", "#527d9a", role)
    peer.user_id = user_id
    peer.compact_strokes = compact
    return peer


def _drain_queue(peer: share_rooms._Participant) -> list[dict]:
    items = []
    while not peer.queue.empty():
        payload, _ = peer.queue.get_nowait()
        if payload is not None:
            if isinstance(payload, share_rooms._EncodedFrame):
                items.append(json.loads(payload.text))
            elif isinstance(payload, str):
                items.append(json.loads(payload))
            else:
                items.append(payload)
    return items


def test_broadcast_pre_serializes_once_per_codec_variant(monkeypatch):
    hub = share_rooms.ShareRoomHub()
    scope = _make_scope()
    peers = {f"p{i}": _make_peer(f"p{i}", compact=(i % 2 == 0)) for i in range(10)}
    room = share_rooms._Room(_make_share(), scope, peers=peers)

    calls = 0
    real_frame_text = share_rooms._frame_text

    def counted_frame_text(message):
        nonlocal calls
        calls += 1
        return real_frame_text(message)

    monkeypatch.setattr(share_rooms, "_frame_text", counted_frame_text)

    # Non-op broadcast should serialize exactly once for all 9 recipients.
    sent_bytes = hub.broadcast(
        room,
        {"type": "cursor", "clientId": "p0", "nickname": "User-p0", "color": "#527d9a",
         "targetId": "board:ws-1", "x": 10, "y": 20, "tool": "pen", "ts": 1},
        except_peer=peers["p0"],
    )
    assert sent_bytes > 0
    assert calls == 1
    for cid, peer in peers.items():
        if cid == "p0":
            assert peer.queue.empty()
        else:
            raw, code = peer.queue.get_nowait()
            assert code is None
            assert isinstance(raw, share_rooms._EncodedFrame)
            assert json.loads(raw.text)["type"] == "cursor"

    # Op broadcast across mixed compact/legacy peers should serialize at most once per variant (2 total).
    calls = 0
    op_msg = {
        "type": "op",
        "clientId": "p0",
        "op": share_rooms.encode_room_stroke({
            "opId": "op-1", "documentId": "ws-1", "collection": "strokes", "entityId": "s1",
            "timestamp": 1, "action": "put",
            "value": {"id": "s1", "targetId": "board:ws-1", "points": [{"x": 1.0, "y": 2.0, "pressure": 0.5}]},
        }),
    }
    hub.broadcast(room, op_msg, except_peer=peers["p0"])
    assert calls == 2


def test_write_socket_skips_re_serialization_for_pre_serialized_frames(monkeypatch):
    async def check():
        service = share_rooms.ShareService(None)
        room = share_rooms._Room({"id": "share-1", "expires_at": None}, _make_scope())
        peer = _make_peer("p1")
        room.peers["p1"] = peer

        sent_texts: list[str] = []

        class FakeWebSocket:
            async def send_text(self, text: str) -> None:
                sent_texts.append(text)

            async def close(self, code: int) -> None:
                pass

        pre_serialized = '{"type":"cursor","x":1,"y":2}'
        peer.send(pre_serialized)
        peer.close(1000)
        # Re-enqueue pre-serialized frame ahead of close sentinel
        peer.closing = False
        while not peer.queue.empty():
            peer.queue.get_nowait()
        peer.queue.put_nowait((pre_serialized, None))
        peer.queue.put_nowait((None, 1000))

        def fail_frame_text(_msg):
            raise AssertionError("_frame_text must not be called for pre-serialized strings")

        monkeypatch.setattr(share_rooms, "_frame_text", fail_frame_text)
        await service._write_socket(FakeWebSocket(), room, peer)
        assert sent_texts == [pre_serialized]

    asyncio.run(check())


def test_ephemeral_coalescing_keeps_latest_cursor_viewport_and_merges_stroke_and_laser():
    service = share_rooms.ShareService(None)
    scope = _make_scope()
    sender = _make_peer("sender", role="owner")
    viewer = _make_peer("viewer", role="guest")
    room = share_rooms._Room(
        _make_share(), scope,
        peers={"sender": sender, "viewer": viewer},
        egress_budget_bytes_per_sec=1_000_000,
    )

    # 5 cursor updates -> only newest (x=5) survives.
    for x in range(1, 6):
        service._ephemeral(room, sender, {
            "type": "cursor", "targetId": "board:ws-1", "x": x, "y": 10, "tool": "pen", "ts": x,
        })

    # 3 viewport updates -> only newest (x=30) survives.
    for x in (10, 20, 30):
        service._ephemeral(room, sender, {
            "type": "viewport", "activeTargetId": "board:ws-1",
            "viewport": {"x": x, "y": 0, "zoom": 1.5}, "ts": x,
        })

    # stroke-live: start + two moves + end -> start, 1 merged move, end.
    base_stroke = {
        "type": "stroke-live", "targetId": "board:ws-1", "strokeId": "s-1",
        "tool": "pen", "strokeColor": "#111111", "size": 2, "opacity": 1,
    }
    service._ephemeral(room, sender, {**base_stroke, "phase": "start", "points": [{"x": 0, "y": 0}], "ts": 100})
    service._ephemeral(room, sender, {**base_stroke, "phase": "move", "points": [{"x": 1, "y": 1}], "ts": 101})
    service._ephemeral(room, sender, {**base_stroke, "phase": "move", "points": [{"x": 2, "y": 2}, {"x": 3, "y": 3}], "ts": 102})
    service._ephemeral(room, sender, {**base_stroke, "phase": "end", "points": [{"x": 4, "y": 4}], "ts": 103})

    # laser: two frames on same trail -> merged points.
    base_laser = {"type": "laser", "targetId": "board:ws-1", "trailId": "t-1", "strokeColor": "#ff0000", "size": 4}
    service._ephemeral(room, sender, {**base_laser, "points": [{"x": 5, "y": 5}], "ts": 200})
    service._ephemeral(room, sender, {**base_laser, "points": [{"x": 6, "y": 6}], "ts": 201})

    # Nothing delivered before flush.
    assert viewer.queue.empty()

    room.flush_ephemeral(now=1.0)
    messages = _drain_queue(viewer)

    cursors = [m for m in messages if m["type"] == "cursor"]
    viewports = [m for m in messages if m["type"] == "viewport"]
    strokes = [m for m in messages if m["type"] == "stroke-live"]
    lasers = [m for m in messages if m["type"] == "laser"]

    assert len(cursors) == 1 and cursors[0]["x"] == 5
    assert len(viewports) == 1 and viewports[0]["viewport"]["x"] == 30
    assert [(s["phase"], len(s["points"])) for s in strokes] == [("start", 1), ("move", 3), ("end", 1)]
    assert [p["x"] for p in strokes[1]["points"]] == [1, 2, 3]
    assert len(lasers) == 1 and [p["x"] for p in lasers[0]["points"]] == [5, 6]


def test_egress_budget_priority_shedding_preserves_durable_ops():
    service = share_rooms.ShareService(None)
    scope = _make_scope()
    sender = _make_peer("sender", role="owner")
    viewer = _make_peer("viewer", role="guest")
    # Budget large enough for stroke-live + viewport (~500 bytes), but NOT cursor too.
    room = share_rooms._Room(
        _make_share(), scope,
        peers={"sender": sender, "viewer": viewer},
        egress_budget_bytes_per_sec=450,
    )

    service._ephemeral(room, sender, {
        "type": "cursor", "targetId": "board:ws-1", "x": 1, "y": 2, "tool": "pen", "ts": 1,
    })
    service._ephemeral(room, sender, {
        "type": "viewport", "activeTargetId": "board:ws-1",
        "viewport": {"x": 1, "y": 2, "zoom": 1}, "ts": 2,
    })
    service._ephemeral(room, sender, {
        "type": "stroke-live", "targetId": "board:ws-1", "strokeId": "s-1",
        "phase": "move", "tool": "pen", "strokeColor": "#111111", "size": 2, "opacity": 1,
        "points": [{"x": 1, "y": 2}], "ts": 3,
    })

    room.flush_ephemeral(now=10.0)
    first_batch = _drain_queue(viewer)
    first_types = [m["type"] for m in first_batch]
    # Highest priority stroke-live delivered; lowest priority cursor shed first.
    assert "stroke-live" in first_types
    assert "cursor" not in first_types
    assert room.shed_ephemeral_frames.get("cursor", 0) == 1

    # Now exhaust budget completely and verify durable frames (presence/follow_state/op) still deliver!
    room.egress_tokens = 0.0
    room.egress_last_ts = 10.0
    service._ephemeral(room, sender, {
        "type": "stroke-live", "targetId": "board:ws-1", "strokeId": "s-2",
        "phase": "move", "tool": "pen", "strokeColor": "#111111", "size": 2, "opacity": 1,
        "points": [{"x": 9, "y": 9}], "ts": 4,
    })
    room.flush_ephemeral(now=10.0)
    assert viewer.queue.empty()
    assert room.shed_ephemeral_frames.get("stroke-live", 0) == 1

    # Durable broadcast bypasses ephemeral budget completely.
    room.broadcast({"type": "presence", "participants": []})
    durable = _drain_queue(viewer)
    assert len(durable) == 1 and durable[0]["type"] == "presence"


def test_read_socket_rate_limits_excess_ephemeral_frames_but_preserves_ops_and_stroke_end():
    async def check():
        service = share_rooms.ShareService(None)
        scope = _make_scope()
        peer = _make_peer("fast", role="owner")
        peer.ephemeral_rate_limit = 10  # burst capacity = 10
        viewer = _make_peer("viewer", role="guest")
        room = share_rooms._Room(
            _make_share(),
            scope,
            peers={"fast": peer, "viewer": viewer},
            egress_budget_bytes_per_sec=1_000_000,
        )

        # Send 25 rapid cursor frames, then a stroke-live end, then a ping, then disconnect.
        packets = [
            {"type": "websocket.receive", "text": json.dumps({
                "type": "cursor", "targetId": "board:ws-1", "x": i, "y": 1, "tool": "pen", "ts": i,
            })}
            for i in range(25)
        ]
        packets.append({"type": "websocket.receive", "text": json.dumps({
            "type": "stroke-live", "targetId": "board:ws-1", "strokeId": "s-end", "phase": "end",
            "tool": "pen", "strokeColor": "#000000", "size": 2, "opacity": 1, "points": [], "ts": 99,
        })})
        packets.append({"type": "websocket.receive", "text": json.dumps({"type": "ping"})})
        packets.append({"type": "websocket.disconnect"})

        class FakeWebSocket:
            def __init__(self, items):
                self._iter = iter(items)

            async def receive(self):
                return next(self._iter)

        await service._read_socket(FakeWebSocket(packets), room, peer, Operation)
        assert peer.dropped_ephemeral_frames >= 10
        assert not peer.closing

        # Ping (durable control) must have produced a pong.
        peer_msgs = _drain_queue(peer)
        assert any(m["type"] == "pong" for m in peer_msgs)

        # Flush coalesced ephemeral frames: stroke-live end MUST have been accepted despite exhausted cursor burst.
        room.flush_ephemeral()
        viewer_msgs = _drain_queue(viewer)
        assert any(m["type"] == "stroke-live" and m["phase"] == "end" for m in viewer_msgs)
        room.stop_coalescing()

    asyncio.run(check())


def test_private_layer_stroke_live_remains_isolated_through_coalescing():
    service = share_rooms.ShareService(None)
    scope = _make_scope()
    alice_a = _make_peer("alice-a", role="owner", user_id="alice")
    alice_b = _make_peer("alice-b", role="owner", user_id="alice")
    bob = _make_peer("bob", role="editor", user_id="bob")
    room = share_rooms._Room(
        _make_share(), scope,
        peers={"alice-a": alice_a, "alice-b": alice_b, "bob": bob},
        private_layers={"priv-layer": "alice"},
        egress_budget_bytes_per_sec=1_000_000,
    )

    # Bob cannot write to Alice's private layer.
    service._ephemeral(room, bob, {
        "type": "stroke-live", "targetId": "board:ws-1", "strokeId": "s-bad", "layerId": "priv-layer",
        "phase": "start", "tool": "pen", "strokeColor": "#000000", "size": 2, "opacity": 1,
        "points": [{"x": 1, "y": 1}], "ts": 1,
    })
    assert _drain_queue(bob)[0]["code"] == "PRIVATE_LAYER_FORBIDDEN"

    # Alice's private stroke-live updates coalesce and only reach Alice's other device, never Bob.
    for idx in range(1, 4):
        service._ephemeral(room, alice_a, {
            "type": "stroke-live", "targetId": "board:ws-1", "strokeId": "s-priv", "layerId": "priv-layer",
            "phase": "move", "tool": "pen", "strokeColor": "#000000", "size": 2, "opacity": 1,
            "points": [{"x": idx, "y": idx}], "ts": idx,
        })
    room.flush_ephemeral()
    assert bob.queue.empty()
    alice_b_msgs = _drain_queue(alice_b)
    assert len(alice_b_msgs) == 1
    assert alice_b_msgs[0]["strokeId"] == "s-priv"
    assert [p["x"] for p in alice_b_msgs[0]["points"]] == [1, 2, 3]


def test_config_profiles_and_uvicorn_compression_tuning(monkeypatch):
    # Origin-only default
    monkeypatch.delenv("INKOS_MEDIA_STORAGE_BACKEND", raising=False)
    monkeypatch.delenv("INKOS_WS_ROOM_EGRESS_BYTES_PER_SEC", raising=False)
    origin_cap = config.ws_room_egress_bytes_per_sec()
    assert origin_cap == config.DEFAULT_WS_EGRESS_BYTES_PER_SEC_ORIGIN
    assert 0 < origin_cap < 375_000

    # R2/S3-enabled default
    monkeypatch.setenv("INKOS_MEDIA_STORAGE_BACKEND", "s3")
    r2_cap = config.ws_room_egress_bytes_per_sec()
    assert r2_cap == config.DEFAULT_WS_EGRESS_BYTES_PER_SEC_R2
    assert origin_cap < r2_cap < 375_000

    # Explicit override
    monkeypatch.setenv("INKOS_WS_ROOM_EGRESS_BYTES_PER_SEC", "200000")
    assert config.ws_room_egress_bytes_per_sec() == 200_000

    # Uvicorn kwargs enable wsproto + sliding-window permessage-deflate + 64KB max size
    monkeypatch.delenv("INKOS_WS_PER_MESSAGE_DEFLATE", raising=False)
    monkeypatch.delenv("INKOS_WS_MAX_SIZE", raising=False)
    kwargs = server_main.uvicorn_run_kwargs()
    assert kwargs["ws"] == "wsproto"
    assert kwargs["ws_per_message_deflate"] is True
    assert kwargs["ws_max_size"] == 65_536


def test_benchmark_10_drawer_and_32_person_rooms_stay_within_egress_budget():
    service = share_rooms.ShareService(None)
    scope = _make_scope()

    # 1) 10-drawer room at 120 Hz stylus input (client adaptive 66ms batching, no redundant cursor)
    peers_10 = {f"d{i}": _make_peer(f"d{i}", role="owner") for i in range(10)}
    room_10 = share_rooms._Room(
        _make_share("bench-10"), scope,
        peers=peers_10,
        egress_budget_bytes_per_sec=config.DEFAULT_WS_EGRESS_BYTES_PER_SEC_R2,
    )
    # Simulate 2 seconds in 50ms server ticks (40 ticks)
    t = 100.0
    room_10.egress_tokens = 0.0
    room_10.egress_last_ts = t
    for tick in range(40):
        t += 0.05
        # Each drawer flushes ~8 points every 66ms (~15 Hz -> 3 out of 4 ticks)
        if tick % 4 != 3:
            for i in range(10):
                pts = [{"x": round(tick * 10 + j, 1), "y": round(i * 5 + j, 1), "p": 0.5, "t": tick * 50 + j * 8}
                       for j in range(8)]
                service._ephemeral(room_10, peers_10[f"d{i}"], {
                    "type": "stroke-live", "targetId": "board:ws-1", "strokeId": f"s-{i}",
                    "phase": "move", "tool": "pen", "strokeColor": "#111111", "size": 2, "opacity": 1,
                    "points": pts, "ts": int(t * 1000),
                })
        room_10.flush_ephemeral(now=t)
        for p in peers_10.values():
            _drain_queue(p)
    avg_bytes_per_sec_10 = room_10.emitted_egress_bytes / 2.0
    assert avg_bytes_per_sec_10 < 250_000

    # 2) 32-person room: 8 active drawers + 24 viewers + durable op commits under origin-only budget
    peers_32 = {f"p{i}": _make_peer(f"p{i}", role="owner" if i < 8 else "guest") for i in range(32)}
    cap = config.DEFAULT_WS_EGRESS_BYTES_PER_SEC_ORIGIN
    room_32 = share_rooms._Room(
        _make_share("bench-32"), scope,
        peers=peers_32,
        egress_budget_bytes_per_sec=cap,
    )
    t = 200.0
    room_32.egress_tokens = 0.0
    room_32.egress_last_ts = t
    ephemeral_bytes = 0
    durable_ops_sent = 0
    durable_ops_received = 0
    for tick in range(40):
        t += 0.05
        for i in range(8):
            pts = [{"x": tick + j, "y": i + j, "p": 0.5, "t": tick * 50 + j * 8} for j in range(6)]
            service._ephemeral(room_32, peers_32[f"p{i}"], {
                "type": "stroke-live", "targetId": "board:ws-1", "strokeId": f"s32-{i}",
                "phase": "move", "tool": "pen", "strokeColor": "#111111", "size": 2, "opacity": 1,
                "points": pts, "ts": int(t * 1000),
            })
            service._ephemeral(room_32, peers_32[f"p{i}"], {
                "type": "cursor", "targetId": "board:ws-1", "x": tick, "y": i, "tool": "pen", "ts": int(t * 1000),
            })
        ephemeral_bytes += room_32.flush_ephemeral(now=t)
        # Every 10 ticks, a drawer commits a durable op.
        if tick % 10 == 9:
            author = peers_32[f"p{tick // 10}"]
            durable_ops_sent += 1
            room_32.broadcast({
                "type": "op", "clientId": author.client_id,
                "op": {"opId": f"op-{tick}", "collection": "strokes", "entityId": f"e-{tick}",
                       "documentId": "ws-1", "timestamp": tick, "action": "put",
                       "value": {"id": f"e-{tick}", "targetId": "board:ws-1", "points": [{"x": 1, "y": 2}]}},
            }, except_peer=author, now=t)
        for p in peers_32.values():
            assert not p.closing
            for msg in _drain_queue(p):
                if msg.get("type") == "op":
                    durable_ops_received += 1

    # Ephemeral egress stays at or below the configured room egress byte cap, and 100% of durable ops deliver.
    assert ephemeral_bytes / 2.0 <= cap
    assert durable_ops_received == durable_ops_sent * 31
    assert all(not p.closing for p in peers_32.values())
