import asyncio
import base64
import hashlib
import json
import re
from contextlib import ExitStack, contextmanager
from types import SimpleNamespace

from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
import pytest

from server.app import share_rooms
from server.app.db import Database
from server.app.main import Operation, create_app


OWNER = {"Authorization": "Bearer owner-token"}
OTHER = {"Authorization": "Bearer other-token"}
WORKSPACE = "workspace-root"
SHARE_TOKEN = "X-InkOS-Share-Token"
SHARE_SESSION = "X-InkOS-Share-Session"
OPS = "/api/sync/ops"


def test_room_locks_isolate_rooms_and_keep_waiters_until_last_release():
    async def check():
        service = share_rooms.ShareService(None)
        acquired = []

        async def enter(key, name):
            async with service._room_changes(key):
                acquired.append(name)

        async with service._room_changes("a"):
            first = asyncio.create_task(enter("a", "first"))
            cancelled = asyncio.create_task(enter("a", "cancelled"))
            await asyncio.wait_for(enter("b", "other"), timeout=1)
            assert acquired == ["other"]
            assert set(service._room_locks) == {"a"}
            cancelled.cancel()
            with pytest.raises(asyncio.CancelledError):
                await cancelled
        # A new arrival during handoff must queue behind the original waiter.
        await enter("a", "last")
        await first
        assert acquired == ["other", "first", "last"]
        assert not service._room_locks

    asyncio.run(check())


def test_http_strokes_do_not_wait_for_an_unrelated_room(monkeypatch):
    async def check():
        db = SimpleNamespace(append_operations=lambda *args, **kwargs: [9])
        service = share_rooms.ShareService(db)
        caught_up = []

        async def catch_up(room):
            caught_up.append(room.share["id"])

        monkeypatch.setattr(service, "_catch_up_room", catch_up)
        for key in ("a", "b"):
            service.hub.rooms[key] = share_rooms._Room(
                {"owner": "owner", "id": key}, SimpleNamespace(documents={key: {}}), peers={"client": object()},
            )
        async with service._room_changes("a"):
            op = operation("strokes", "stroke", document_id="b")
            assert await asyncio.wait_for(service.persist_http_operations("owner", [op]), timeout=2) == [9]
            assert caught_up == ["b"]
        assert not service._room_locks

    asyncio.run(check())


def test_socket_write_delivers_interleaved_http_cursor_first(monkeypatch):
    async def check():
        service = share_rooms.ShareService(None)
        author = share_rooms._Participant("author", "A", "#123456", "owner")
        reader = share_rooms._Participant("reader", "B", "#123456", "guest")
        room = share_rooms._Room({"id": "one"}, None, cursor=1, peers={"author": author, "reader": reader})
        http = {**operation("strokes", "http"), "cursor": 2}
        ws = operation("strokes", "ws")

        def read(share, scope, since, until):
            assert (since, until) == (1, 2)
            return [http], 2, False, scope

        monkeypatch.setattr(service, "_read_catch_up", read)
        monkeypatch.setattr(service, "_persist", lambda *args: 3)
        await service._operation(room, author, {"op": ws}, Operation)
        assert room.cursor == 3
        assert reader.queue.get_nowait()[0]["op"] == http
        assert reader.queue.get_nowait()[0]["op"] == {**ws, "cursor": 3}
        assert author.queue.get_nowait()[0]["op"] == http
        assert author.queue.get_nowait()[0]["type"] == "op-ack"
        assert author.queue.empty() and reader.queue.empty()

    asyncio.run(check())


@pytest.fixture
def room_client(tmp_path):
    db = Database(f"sqlite:///{tmp_path / 'share.sqlite3'}")
    accounts = {"owner-token": "owner", "other-token": "other"}
    app = create_app(db, require_auth=True, resolve_bearer=accounts.get, blob_dir=tmp_path / "blobs")
    with TestClient(app) as client:
        seed_workspace(client)
        yield client, db


def operation(collection, entity_id, *, document_id=WORKSPACE, op_id=None, timestamp=100, value=None, action="put"):
    op = {
        "opId": op_id or f"{collection}-{entity_id}-{timestamp}", "documentId": document_id,
        "collection": collection, "entityId": entity_id, "timestamp": timestamp, "action": action,
    }
    if action == "put":
        op["value"] = {"id": entity_id, **(value or {})}
    return op


def push(client, *operations, headers=OWNER):
    response = client.post(OPS, json={"operations": operations}, headers=headers)
    assert response.status_code == 200, response.text
    return response.json()["cursors"]


def seed_workspace(client, *, workspace_id=WORKSPACE, headers=OWNER, **fields):
    root = operation("documents", workspace_id, document_id=workspace_id, timestamp=1, value={
        "title": "Shared field notes", "kind": "workspace", **fields,
    })
    push(client, root, headers=headers)


def create_share(client, *, headers=OWNER, **settings):
    response = client.post("/api/shares", json={"workspaceId": WORKSPACE, **settings}, headers=headers)
    assert response.status_code == 201, response.text
    return response.json()


def upload(client, data, *, headers=OWNER):
    digest = hashlib.sha256(data).hexdigest()
    response = client.put(f"/api/blobs/{digest}", content=data, headers=headers)
    assert response.status_code == 200, response.text
    return digest


def assert_private(response):
    assert response.headers["x-robots-tag"] == "noindex, nofollow"
    assert response.headers["referrer-policy"] == "no-referrer"


@pytest.fixture
def share_queries(room_client, monkeypatch):
    _, db = room_client
    transaction = db.transaction
    queries = []

    @contextmanager
    def traced_transaction(**options):
        with transaction(**options) as run:
            def trace(sql, params=(), **kwargs):
                result = run(sql, params, **kwargs)
                if re.search(r"\bFROM\s+operations\b", sql, re.IGNORECASE):
                    if kwargs.get("stream"):
                        # Run the exact SQL independently to inspect rows before application filtering.
                        matched = [json.loads(row["payload"])["opId"] for row in run(sql, params)]
                    else:
                        matched = None
                    queries.append((" ".join(sql.split()), params, matched))
                return result

            yield trace

    monkeypatch.setattr(db, "transaction", traced_transaction)
    return queries


@pytest.fixture
def large_unshared_operations(room_client):
    client, db = room_client
    seed_workspace(client, workspace_id="other-root")
    large = "x" * (2 * 1024 * 1024)
    stroke = operation("strokes", "foreign-stroke", document_id="other-root", value={"data": large})
    push(client, stroke)
    # The current sync API drops snapshots. Insert a legacy row as stored by older servers.
    snapshot = operation("workspaceSnapshots", "legacy-snapshot", value={"data": large})
    with db.transaction(write=True) as run:
        cursor = run("UPDATE sync_sequence SET cursor = cursor + 1 WHERE id = 1 RETURNING cursor").fetchone()["cursor"]
        run("INSERT INTO operations VALUES (?, ?, ?, ?)", (cursor, "owner", snapshot["opId"], json.dumps(snapshot)))


def test_share_management_reads_no_operations(room_client, large_unshared_operations, share_queries):
    client, _ = room_client
    push(client, operation("documents", "child", value={"parentWorkspaceId": WORKSPACE}),
         operation("documents", "trashed", value={"trashedAt": 50}),
         operation("documents", "deleted", action="delete"))
    created = create_share(client)
    replacement = create_share(client)
    assert created["share"]["id"] != replacement["share"]["id"]
    url = "/api/shares/" + replacement["share"]["id"]
    assert client.get("/api/shares", headers=OWNER).status_code == 200
    assert client.patch(url, json={"permission": "edit"}, headers=OWNER).status_code == 200
    assert client.delete(url, headers=OWNER).status_code == 200
    for workspace_id, headers in (("child", OWNER), ("trashed", OWNER), ("deleted", OWNER), (WORKSPACE, OTHER)):
        assert client.post("/api/shares", json={"workspaceId": workspace_id}, headers=headers).status_code == 404
    assert share_queries == []


def test_bootstrap_queries_only_workspace_annotations(room_client, large_unshared_operations, share_queries):
    client, _ = room_client
    child = "child"
    live = operation("strokes", "live-stroke", document_id=child)
    push(client, operation("documents", child, value={"parentWorkspaceId": WORKSPACE}), live,
         operation("strokes", "old-stroke", document_id=child, timestamp=1, action="delete"))
    token = create_share(client)["token"]
    response = client.get(f"/api/share/{token}/bootstrap")
    assert response.status_code == 200
    payload = response.json()
    assert payload["strokes"] == [live["value"]]
    assert payload["versions"]["strokes"] == {
        "live-stroke": {"timestamp": live["timestamp"], "opId": live["opId"], "documentId": child},
        "old-stroke": {"timestamp": 1, "opId": "strokes-old-stroke-1", "documentId": child},
    }
    annotation, cursor = share_queries
    sql, (owner, document_ids), matched = annotation
    assert owner == "owner" and set(json.loads(document_ids)) == {WORKSPACE, child}
    assert "json_extract(payload, '$.collection') IN ('strokes', 'notes', 'clips', 'images', 'docRefs', 'pageFrames', 'spatialLinks')" in sql
    assert "json_extract(payload, '$.documentId') IN" in sql
    assert set(matched) == {live["opId"], "strokes-old-stroke-1"}
    assert cursor[0] == "SELECT COALESCE(MAX(cursor), 0) AS cursor FROM operations WHERE owner = ?"


def test_share_bootstrap_strips_legacy_transcription_stroke_ids(room_client):
    client, database = room_client
    transcription = {
        "clusterId": "cluster-1",
        "text": "legacy text",
        "latex": "x^2",
        "bbox": {"x": 1, "y": 2, "width": 3, "height": 4},
        "source": "local-ocr",
        "updatedAt": 42,
        "strokeCount": 900,
        "strokeHash": "0123456789abcdef",
        "strokeIds": [f"stroke-{index:04d}" for index in range(900)],
    }
    stroke = operation("strokes", "legacy-stroke", value={"transcription": transcription})
    cursor, = push(client, stroke)
    with database.transaction(write=True) as run:
        run("UPDATE operations SET payload = ? WHERE cursor = ?", (json.dumps(stroke), cursor))
    token = create_share(client)["token"]

    returned = client.get(f"/api/share/{token}/bootstrap").json()["strokes"][0]["transcription"]
    assert "strokeIds" not in returned
    assert returned == {key: value for key, value in transcription.items() if key != "strokeIds"}


def test_shared_pdf_and_image_use_targeted_blob_queries(room_client, large_unshared_operations, share_queries):
    client, _ = room_client
    pdf = upload(client, b"shared PDF")
    image = upload(client, b"shared image")
    private = upload(client, b"private image")
    asset = operation("images", "live-image", value={"sha256": image})
    push(client, operation("documents", WORKSPACE, value={"sourceSha256": pdf}), asset,
         operation("images", "foreign-image", document_id="other-root", value={"sha256": private}))
    token = create_share(client)["token"]
    url = f"/api/share/{token}/blobs"
    assert client.get(f"{url}/{pdf}").content == b"shared PDF"
    assert share_queries == []
    assert client.get(f"{url}/{image}").content == b"shared image"
    assert client.get(f"{url}/{private}").status_code == 404
    assert len(share_queries) == 2
    for sql, (owner, document_ids), matched in share_queries:
        assert owner == "owner" and json.loads(document_ids) == [WORKSPACE]
        assert "json_extract(payload, '$.collection') IN ('images', 'clips')" in sql
        assert "json_extract(payload, '$.documentId') IN" in sql
        assert matched == [asset["opId"]]


def test_guest_entity_lookup_rejects_hijack_and_allows_legacy_canvas(
    room_client, large_unshared_operations, share_queries,
):
    client, _ = room_client
    target = "pdf-scratch-doc:legacy-global-canvas"
    push(client, operation("documents", WORKSPACE, value={"workspace": {"resources": [
        {"id": "global-canvas", "targetId": "current-global-canvas", "legacyTargetId": target},
    ]}}))
    token = create_share(client, permission="edit")["token"]
    with client.websocket_connect(f"/api/share/{token}/ws") as guest:
        assert welcome(guest)["role"] == "guest"
        share_queries.clear()
        hijack = operation("strokes", "foreign-stroke", timestamp=200)
        guest.send_json({"type": "op", "op": hijack})
        assert guest.receive_json()["code"] == "forbidden"
        legacy = operation("strokes", "guest-stroke", value={"targetId": target})
        guest.send_json({"type": "op", "op": legacy})
        assert guest.receive_json()["type"] == "op-ack"
    entity_lookups = [query for query in share_queries if len(query[1]) == 3 and query[1][1] == "strokes"]
    assert [query[1] for query in entity_lookups] == [
        ("owner", "strokes", "foreign-stroke"), ("owner", "strokes", "guest-stroke"),
    ]
    for sql, _, matched in entity_lookups:
        assert "json_extract(payload, '$.entityId') = ?" in sql
        assert sql.endswith("LIMIT 1") and matched is None


def test_share_lifecycle_stores_only_token_digest_and_checks_owner(room_client):
    client, db = room_client
    assert client.post("/api/shares", json={"workspaceId": WORKSPACE}).status_code == 401
    assert client.post("/api/shares", json={"workspaceId": WORKSPACE}, headers=OTHER).status_code == 404
    first = create_share(client)
    token = first["token"]
    summary = first["share"]
    assert first["sharePath"] == f"/s/{token}"
    assert re.fullmatch(r"[A-Za-z0-9_-]{43}", token)
    assert len(base64.urlsafe_b64decode(token + "=")) == 32
    assert {k: summary[k] for k in ("permission", "allowMathOcr", "hasPassword", "expiresAt", "activeCount")} == {
        "permission": "view", "allowMathOcr": False, "hasPassword": False, "expiresAt": None, "activeCount": 0,
    }
    row = db.get_share_by_id(summary["id"])
    assert row["token_hash"] == hashlib.sha256(token.encode()).hexdigest()
    assert token not in repr(row)

    path = f"/api/shares/{summary['id']}"
    assert client.get(f"/api/shares?workspaceId={WORKSPACE}", headers=OWNER).json() == {
        "share": summary, "shares": [summary],
    }
    assert client.get("/api/shares", headers=OTHER).json() == {"share": None, "shares": []}
    assert client.patch(path, json={"permission": "edit"}, headers=OTHER).status_code == 404
    assert client.post(f"{path}/rotate", headers=OTHER).status_code == 404
    assert client.delete(path, headers=OTHER).status_code == 404

    rotation = client.post(f"{path}/rotate", headers=OWNER)
    assert rotation.status_code == 200, rotation.text
    rotated = rotation.json()
    assert rotated["token"] != token
    assert rotated["share"]["id"] == summary["id"]
    assert db.get_share_by_token_hash(row["token_hash"]) is None
    old = client.get(f"/api/share/{token}/info")
    assert old.status_code == 404
    assert_private(old)

    replacement = create_share(client, permission="edit")
    assert replacement["share"]["id"] != summary["id"]
    assert client.get(f"/api/share/{rotated['token']}/info").status_code == 404
    listing = client.get("/api/shares", headers=OWNER)
    assert listing.json()["share"] == replacement["share"]
    assert len(listing.json()["shares"]) == 2
    assert all(issued not in listing.text for issued in (token, rotated["token"], replacement["token"]))
    assert next(share for share in listing.json()["shares"] if share["id"] == summary["id"])["revoked"]

    replacement_id = replacement["share"]["id"]
    revoked = client.delete(f"/api/shares/{replacement_id}", headers=OWNER)
    assert revoked.status_code == 200
    assert revoked.json() == {"ok": True, "id": replacement_id}
    assert client.get(f"/api/share/{replacement['token']}/info").status_code == 404
    assert client.get("/api/shares", headers=OWNER).json()["share"] is None


@pytest.mark.parametrize("hours", [1, 12, 720, 8760, 1.5])
def test_custom_share_duration_on_create_and_patch(room_client, monkeypatch, hours):
    client, _ = room_client
    now = 1_800_000_000
    monkeypatch.setattr(share_rooms, "_now", lambda: now)

    created = create_share(client, expiresInHours=hours)["share"]
    assert created["expiresAt"] == now + hours * 3600
    assert created["expiresInHours"] == hours

    now += 60
    path = f"/api/shares/{created['id']}"
    updated = client.patch(path, json={"expiresInHours": hours}, headers=OWNER)
    assert updated.status_code == 200, updated.text
    assert updated.json()["share"]["expiresAt"] == now + hours * 3600
    assert updated.json()["share"]["expiresInHours"] == hours

    now += 60
    permission = client.patch(path, json={"permission": "edit"}, headers=OWNER)
    assert permission.status_code == 200, permission.text
    assert permission.json()["share"]["updatedAt"] == now
    assert permission.json()["share"]["expiresInHours"] == hours
    rotated = client.post(f"{path}/rotate", headers=OWNER)
    assert rotated.status_code == 200, rotated.text
    assert rotated.json()["share"]["expiresInHours"] == hours

    cleared = client.patch(path, json={"clearExpiry": True}, headers=OWNER)
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["share"]["expiresAt"] is None
    assert cleared.json()["share"]["expiresInHours"] is None


def test_legacy_share_remains_valid_after_expiry_migration(room_client, monkeypatch):
    client, db = room_client
    now = 1_800_000_000
    monkeypatch.setattr(share_rooms, "_now", lambda: now)
    created = create_share(client, expiresInHours=12)["share"]
    with db.transaction(write=True) as run:
        run("ALTER TABLE workspace_shares DROP COLUMN expires_in_hours")
    db.initialize()

    response = client.get(f"/api/shares?workspaceId={WORKSPACE}", headers=OWNER)
    assert response.status_code == 200, response.text
    share = response.json()["share"]
    assert share["id"] == created["id"]
    assert share["expiresAt"] == now + 12 * 3600
    assert "expiresInHours" not in share


def test_password_unlock_sessions_are_scoped_and_invalidated(room_client, monkeypatch):
    client, db = room_client
    now = 1_800_000_000
    monkeypatch.setattr(share_rooms, "_now", lambda: now)
    created = create_share(client, password="initial phrase", expiresInHours=2)
    share_id = created["share"]["id"]
    row = db.get_share_by_id(share_id)
    assert len(bytes.fromhex(row["password_salt"])) == 16
    algorithm, encoded_digest = row["password_hash"].split(":", 1)
    assert algorithm in {"scrypt", "pbkdf2"}
    assert len(bytes.fromhex(encoded_digest)) >= 32
    assert "initial phrase" not in repr(row)

    public = f"/api/share/{created['token']}"
    bootstrap = f"{public}/bootstrap"
    info = client.get(f"{public}/info")
    assert info.json() == {
        "shareId": share_id, "workspaceId": WORKSPACE, "title": "Shared field notes", "permission": "view",
        "allowMathOcr": False, "requiresPassword": True, "unlocked": False,
        "expiresAt": now + 7200, "activeCount": 0, "participants": [],
    }
    assert_private(info)
    for headers in ({}, OTHER, {SHARE_SESSION: "invalid"}):
        locked = client.get(bootstrap, headers=headers)
        assert locked.status_code == 401
        assert_private(locked)
    assert client.get(bootstrap, headers=OWNER).status_code == 200

    unlock = f"{public}/unlock"
    wrong_password = client.post(unlock, json={"password": "wrong phrase"})
    assert wrong_password.status_code == 401
    assert_private(wrong_password)
    malformed = client.post(unlock, json={})
    assert malformed.status_code == 422
    assert_private(malformed)
    opened = client.post(unlock, json={"password": "initial phrase"})
    assert opened.status_code == 200
    assert_private(opened)
    assert opened.json()["expiresAt"] == now + 7200
    session = opened.json()["sessionToken"]
    assert client.get(bootstrap, headers={SHARE_SESSION: session}).status_code == 200
    assert client.get(f"{public}/info", headers={SHARE_SESSION: session}).json()["unlocked"] is True
    assert client.get(bootstrap, headers={SHARE_SESSION: session + "x"}).status_code == 401

    seed_workspace(client, workspace_id="second-workspace")
    second = create_share(client, workspaceId="second-workspace", password="initial phrase")
    assert db.get_share_by_id(second["share"]["id"])["password_salt"] != row["password_salt"]
    assert client.get(
        f"/api/share/{second['token']}/bootstrap", headers={SHARE_SESSION: session},
    ).status_code == 401

    management = f"/api/shares/{share_id}"
    changed = client.patch(management, json={"password": "new phrase"}, headers=OWNER)
    assert changed.status_code == 200
    assert client.get(bootstrap, headers={SHARE_SESSION: session}).status_code == 401
    assert client.post(unlock, json={"password": "initial phrase"}).status_code == 401
    session = client.post(unlock, json={"password": "new phrase"}).json()["sessionToken"]
    rotated = client.post(f"{management}/rotate", headers=OWNER).json()
    new_bootstrap = f"/api/share/{rotated['token']}/bootstrap"
    assert client.get(bootstrap, headers={SHARE_SESSION: session}).status_code == 404
    assert client.get(new_bootstrap, headers={SHARE_SESSION: session}).status_code == 401
    cleared = client.patch(management, json={"clearPassword": True, "clearExpiry": True}, headers=OWNER)
    assert cleared.status_code == 200
    assert cleared.json()["share"]["hasPassword"] is False
    assert cleared.json()["share"]["expiresAt"] is None
    assert client.get(new_bootstrap).status_code == 200


def test_password_storage_falls_back_to_pbkdf2(room_client, monkeypatch):
    client, db = room_client

    def unavailable(*args, **kwargs):
        raise NotImplementedError

    monkeypatch.setattr(share_rooms.hashlib, "scrypt", unavailable)
    created = create_share(client, password="portable password")
    assert db.get_share_by_id(created["share"]["id"])["password_hash"].startswith("pbkdf2:")
    unlock = f"/api/share/{created['token']}/unlock"
    assert client.post(unlock, json={"password": "wrong password"}).status_code == 401
    assert client.post(unlock, json={"password": "portable password"}).status_code == 200


def test_share_expiry_and_expiry_bound_session(room_client, monkeypatch):
    client, _ = room_client
    now = 1_800_000_000
    monkeypatch.setattr(share_rooms, "_now", lambda: now)
    created = create_share(client, password="password", expiresInHours=1)
    public = f"/api/share/{created['token']}"
    unlock = f"{public}/unlock"
    session = client.post(unlock, json={"password": "password"}).json()["sessionToken"]
    headers = {SHARE_SESSION: session}
    now += 3599
    assert client.get(f"{public}/bootstrap", headers=headers).status_code == 200
    now += 1
    for response in (
        client.get(f"{public}/info"), client.get(f"{public}/bootstrap", headers=headers),
        client.post(unlock, json={"password": "password"}),
    ):
        assert response.status_code == 404
        assert_private(response)
    assert client.get("/api/shares", headers=OWNER).json()["share"] is None
    renewed = client.patch(f"/api/shares/{created['share']['id']}", json={"clearExpiry": True}, headers=OWNER)
    assert renewed.status_code == 200
    assert client.get(f"{public}/bootstrap", headers=headers).status_code == 401
    assert client.post(unlock, json={"password": "password"}).status_code == 200


def test_invalid_tokens_and_wrong_passwords_share_sliding_ip_limit(tmp_path, monkeypatch):
    monkeypatch.setenv("INKOS_TRUSTED_PROXY_CIDRS", "10.0.0.0/8")
    tick = 100.0
    monkeypatch.setattr(share_rooms, "time", SimpleNamespace(monotonic=lambda: tick, time=lambda: 1_800_000_000))
    db = Database(f"sqlite:///{tmp_path / 'share.sqlite3'}")
    accounts = {"owner-token": "owner", "other-token": "other"}
    base_app = create_app(db, require_auth=True, resolve_bearer=accounts.get, blob_dir=tmp_path / "blobs")

    async def app(scope, receive, send):
        if scope["type"] in {"http", "websocket"}:
            scope = {**scope, "client": ("10.0.0.1", 50000)}
        await base_app(scope, receive, send)

    with TestClient(app) as client:
        seed_workspace(client)
        created = create_share(client, password="password")
        info = f"/api/share/{created['token']}/info"
        unlock = f"/api/share/{created['token']}/unlock"
        # Rightmost untrusted hop is selected when peer is in INKOS_TRUSTED_PROXY_CIDRS.
        first_ip = {"X-Real-IP": "198.51.100.99", "X-Forwarded-For": "198.51.100.20, 203.0.113.10, 10.0.0.2"}
        second_ip = {"X-Forwarded-For": "203.0.113.10, 192.0.2.30"}
        unknown = f"/api/share/{'a' * 43}/info"
        for _ in range(19):
            assert client.get(unknown, headers=first_ip).status_code == 404
        tick += 30
        assert client.post(unlock, json={"password": "wrong"}, headers=first_ip).status_code == 401
        limited = client.get(info, headers=first_ip)
        assert limited.status_code == 429
        assert limited.headers["retry-after"] == "30"
        assert_private(limited)
        assert client.get(info, headers=second_ip).status_code == 200
        assert client.get(info).status_code == 200
        tick += 30
        assert client.get(info, headers=first_ip).status_code == 200
        assert client.get(f"/s/{created['token']}").headers["referrer-policy"] == "no-referrer"


def test_spoofed_forwarding_headers_do_not_bypass_share_rate_limit(room_client, monkeypatch):
    monkeypatch.delenv("INKOS_TRUSTED_PROXY_CIDRS", raising=False)
    client, _ = room_client
    tick = 100.0
    monkeypatch.setattr(share_rooms, "time", SimpleNamespace(monotonic=lambda: tick, time=lambda: 1_800_000_000))
    created = create_share(client, password="password")
    unlock = f"/api/share/{created['token']}/unlock"
    for i in range(20):
        headers = {
            "X-Real-IP": f"203.0.113.{i + 1}",
            "X-Forwarded-For": f"198.51.100.{i + 1}",
        }
        assert client.post(unlock, json={"password": "wrong"}, headers=headers).status_code == 401
    limited = client.post(
        unlock,
        json={"password": "wrong"},
        headers={"X-Real-IP": "192.0.2.21", "X-Forwarded-For": "192.0.2.21"},
    )
    assert limited.status_code == 429
    assert_private(limited)


def test_client_ip_trusted_proxy_right_to_left_and_malformed_fallbacks(monkeypatch):
    def make_conn(host: str | None, headers: dict[str, str] | None = None):
        client = SimpleNamespace(host=host) if host is not None else None
        normalized = {k.lower(): v for k, v in (headers or {}).items()}
        return SimpleNamespace(client=client, headers=normalized)

    # Default: no trusted proxies configured; forwarding headers are ignored.
    monkeypatch.delenv("INKOS_TRUSTED_PROXY_CIDRS", raising=False)
    assert share_rooms._client_ip(make_conn("203.0.113.5", {
        "X-Real-IP": "198.51.100.1",
        "X-Forwarded-For": "198.51.100.2",
    })) == "203.0.113.5"
    assert share_rooms._client_ip(make_conn(None, {"X-Real-IP": "198.51.100.1"})) == "unknown"

    # Configured trusted proxy CIDRs (including malformed entry ignored safely).
    monkeypatch.setenv("INKOS_TRUSTED_PROXY_CIDRS", "10.0.0.0/8, 127.0.0.1, ::1, not-a-cidr")
    # Untrusted peer still ignores forwarding headers.
    assert share_rooms._client_ip(make_conn("198.51.100.5", {
        "X-Forwarded-For": "203.0.113.9",
        "X-Real-IP": "203.0.113.8",
    })) == "198.51.100.5"
    # Trusted peer walks X-Forwarded-For right-to-left and skips trusted hops.
    assert share_rooms._client_ip(make_conn("10.0.0.1", {
        "X-Forwarded-For": "192.0.2.1, 203.0.113.42, 10.0.0.2, 127.0.0.1",
        "X-Real-IP": "198.51.100.99",
    })) == "203.0.113.42"
    # IPv4-mapped IPv6 peer matches IPv4 CIDR.
    assert share_rooms._client_ip(make_conn("::ffff:127.0.0.1", {
        "X-Forwarded-For": "203.0.113.77",
    })) == "203.0.113.77"
    # X-Real-IP used only when X-Forwarded-For is absent.
    assert share_rooms._client_ip(make_conn("10.0.0.1", {
        "X-Real-IP": "203.0.113.55",
    })) == "203.0.113.55"
    # Malformed / non-IP header values fall back safely to connection.client.host.
    assert share_rooms._client_ip(make_conn("10.0.0.1", {
        "X-Forwarded-For": "203.0.113.10, not-an-ip",
        "X-Real-IP": "198.51.100.10",
    })) == "10.0.0.1"
    assert share_rooms._client_ip(make_conn("10.0.0.1", {
        "X-Forwarded-For": "   ",
        "X-Real-IP": "198.51.100.10",
    })) == "10.0.0.1"
    assert share_rooms._client_ip(make_conn("10.0.0.1", {
        "X-Real-IP": "garbage",
    })) == "10.0.0.1"
    assert share_rooms._client_ip(make_conn("10.0.0.1", {
        "X-Forwarded-For": "10.0.0.2, 127.0.0.1",
    })) == "10.0.0.1"


def test_sliding_window_enforces_max_entries_with_lru_eviction(monkeypatch):
    tick = 100.0
    monkeypatch.setattr(share_rooms, "time", SimpleNamespace(monotonic=lambda: tick, time=lambda: 1_800_000_000))
    window = share_rooms.SlidingWindow(limit=2, window_seconds=60, max_entries=3)
    window.check("k1", record=True)
    window.check("k2", record=True)
    window.check("k3", record=True)
    assert list(window._entries.keys()) == ["k1", "k2", "k3"]
    # Accessing k1 refreshes its LRU position so k2 becomes the oldest.
    window.check("k1")
    window.check("k4", record=True)
    assert len(window._entries) == 3
    assert list(window._entries.keys()) == ["k3", "k1", "k4"]
    # Filling beyond cap stays strictly bounded at max_entries between sweeps.
    for i in range(10):
        window.check(f"extra-{i}", record=True)
    assert len(window._entries) == 3


def test_per_token_failure_bucket_slows_distributed_guesses(tmp_path, monkeypatch):
    monkeypatch.setenv("INKOS_TRUSTED_PROXY_CIDRS", "10.0.0.0/8")
    tick = 100.0
    monkeypatch.setattr(share_rooms, "time", SimpleNamespace(monotonic=lambda: tick, time=lambda: 1_800_000_000))
    db = Database(f"sqlite:///{tmp_path / 'share.sqlite3'}")
    accounts = {"owner-token": "owner", "other-token": "other"}
    base_app = create_app(db, require_auth=True, resolve_bearer=accounts.get, blob_dir=tmp_path / "blobs")

    async def app(scope, receive, send):
        if scope["type"] in {"http", "websocket"}:
            scope = {**scope, "client": ("10.0.0.1", 50000)}
        await base_app(scope, receive, send)

    with TestClient(app) as client:
        seed_workspace(client)
        created = create_share(client, password="correct-password")
        token = created["token"]
        unlock = f"/api/share/{token}/unlock"
        # Obtain a valid session first to verify existing valid sessions remain unaffected.
        valid_session = client.post(
            unlock,
            json={"password": "correct-password"},
            headers={"X-Forwarded-For": "198.51.100.1"},
        ).json()["sessionToken"]

        # 20 wrong-password guesses from 20 distinct IPs exhaust the per-token bucket.
        for i in range(20):
            resp = client.post(
                unlock,
                json={"password": f"guess-{i}"},
                headers={"X-Forwarded-For": f"203.0.113.{i + 1}"},
            )
            assert resp.status_code == 401

        # 21st attempt from a brand-new IP is rate-limited on both unlock and fork endpoints.
        limited_unlock = client.post(
            unlock,
            json={"password": "correct-password"},
            headers={"X-Forwarded-For": "203.0.113.200"},
        )
        assert limited_unlock.status_code == 429
        assert_private(limited_unlock)

        limited_fork = client.post(
            f"/api/workspaces/{WORKSPACE}/fork",
            json={"share_token": token, "password": "wrong"},
            headers={**OTHER, "X-Forwarded-For": "203.0.113.201"},
        )
        assert limited_fork.status_code == 429

        # Valid unlocked session still works.
        assert client.get(
            f"/api/share/{token}/info",
            headers={SHARE_SESSION: valid_session, "X-Forwarded-For": "198.51.100.1"},
        ).status_code == 200

        # After the window expires, unlocking works again.
        tick += 61
        assert client.post(
            unlock,
            json={"password": "correct-password"},
            headers={"X-Forwarded-For": "203.0.113.200"},
        ).status_code == 200


def test_bootstrap_replays_lww_and_stays_within_one_workspace(room_client):
    client, _ = room_client
    docs = (
        operation("documents", WORKSPACE, value={"title": "Latest root", "resources": [
            {"id": "pdf-pane", "docId": "mounted-pdf"}, {"id": "removed-pane", "docId": "deleted-child"},
            {"id": "unowned-pane", "docId": "hidden-root"},
        ]}),
        operation("documents", WORKSPACE, timestamp=99, value={"title": "Stale root"}),
        operation("documents", "mounted-pdf", value={
            "title": "PDF", "sourceSha256": "1" * 64, "parentWorkspaceId": WORKSPACE,
        }),
        operation("documents", "owned-child", value={"title": "Child", "parentWorkspaceId": WORKSPACE}),
        operation("documents", "deleted-child", value={"title": "Old child", "sourceSha256": "2" * 64}),
        operation("documents", "deleted-child", timestamp=101, action="delete"),
        operation("documents", "hidden-root", value={"title": "Private root", "sourceSha256": "3" * 64}),
        operation("documents", "hidden-grandchild", value={"parentWorkspaceId": "owned-child"}),
    )
    annotations = (
        operation("strokes", "live-stroke", document_id="mounted-pdf", value={"targetId": "pdf-page:mounted-pdf:1"}),
        operation("notes", "live-note", document_id="owned-child", op_id="note-z", value={"text": "Winner"}),
        operation("notes", "live-note", document_id="owned-child", op_id="note-a", value={"text": "Loser"}),
        operation("notes", "deleted-note", value={"text": "Removed"}),
        operation("notes", "deleted-note", action="delete", op_id="zzz-delete"),
        operation("clips", "live-clip", value={"blobSha256": "4" * 64}),
        operation("images", "live-image", value={"sha256": "5" * 64}),
        operation("images", "removed-image", value={"sourceSha256": "6" * 64}),
        operation("images", "removed-image", timestamp=101, action="delete"),
        operation("docRefs", "live-reference", value={"docId": "hidden-root", "titleSnapshot": "Reference"}),
        operation("pageFrames", "live-page-frame", value={"targetId": f"board:{WORKSPACE}", "docId": "hidden-root", "page": 2}),
        operation("spatialLinks", "live-link", value={"targetId": "pdf-pane"}),
        operation("notes", "hidden-note", document_id="hidden-root", value={"text": "Private annotation"}),
        operation("images", "hidden-image", document_id="deleted-child", value={"sha256": "7" * 64}),
        operation("folders", "hidden-folder", value={"name": "Private folder"}),
        operation("settings", "hidden-settings", value={"name": "Private settings"}),
        operation("preferences", "hidden-preferences", value={"name": "Private preferences"}),
    )
    cursors = push(client, *docs, *annotations)
    push(client, operation("documents", "other-owner-doc", value={"parentWorkspaceId": WORKSPACE}), headers=OTHER)
    created = create_share(client, permission="edit")
    url = f"/api/share/{created['token']}/bootstrap"
    response = client.get(url)
    assert response.status_code == 200
    assert_private(response)
    body = response.json()
    assert body["cursor"] == cursors[-1]
    assert body["workspace"]["id"] == WORKSPACE
    assert body["workspace"]["title"] == "Latest root"
    assert {doc["id"] for doc in body["documents"]} == {WORKSPACE, "mounted-pdf", "owned-child"}
    assert {name: [value["id"] for value in body[name]] for name in (
        "strokes", "notes", "clips", "images", "docRefs", "pageFrames", "spatialLinks",
    )} == {
        "strokes": ["live-stroke"], "notes": ["live-note"], "clips": ["live-clip"],
        "images": ["live-image"], "docRefs": ["live-reference"], "pageFrames": ["live-page-frame"], "spatialLinks": ["live-link"],
    }
    assert body["notes"][0]["text"] == "Winner"
    assert set(body["blobHashes"]) == {"1" * 64, "4" * 64, "5" * 64}
    assert body["participants"] == []
    assert {"folders", "preferences", "settings", "owner", "account", "token"}.isdisjoint(body)
    push(client, operation("documents", WORKSPACE, timestamp=101, action="delete"))
    assert client.get(url).status_code == 404
    assert client.post("/api/shares", json={"workspaceId": WORKSPACE}, headers=OWNER).status_code == 404


def test_shared_blob_ranges_use_file_and_database_and_preserve_owner_reads(room_client):
    client, db = room_client
    pdf = b"%PDF-1.7\nshare range test"
    file_hash = upload(client, pdf)
    memory = b"image stored in database"
    memory_hash = hashlib.sha256(memory).hexdigest()
    db.put_blob("owner", memory_hash, memory)
    outside_hash = upload(client, b"different workspace blob")
    foreign_hash = upload(client, b"different account blob", headers=OTHER)
    push(client, operation("documents", WORKSPACE, value={"title": "PDF room", "sourceSha256": file_hash}),
         operation("images", "image-db", value={"sourceSha256": memory_hash}),
         operation("images", "image-other-account", value={"blobSha256": foreign_hash}),
         operation("documents", "unshared-doc", value={"sourceSha256": outside_hash}))
    created = create_share(client, password="password")
    token = created["token"]
    public = f"/api/share/{token}"
    session = client.post(f"{public}/unlock", json={"password": "password"}).json()["sessionToken"]
    guest = {SHARE_TOKEN: token, SHARE_SESSION: session}

    for digest, contents in ((file_hash, pdf), (memory_hash, memory)):
        for prefix in (public, "/api"):
            url = f"{prefix}/blobs/{digest}"
            locked = client.get(url, headers={SHARE_TOKEN: token})
            assert locked.status_code == 401
            assert_private(locked)
            head = client.head(url, headers=guest)
            assert head.status_code == 200 and head.content == b""
            assert head.headers["accept-ranges"] == "bytes"
            assert head.headers["content-length"] == str(len(contents))
            assert_private(head)
            partial = client.get(url, headers={**guest, "Range": "bytes=2-5"})
            assert partial.status_code == 206 and partial.content == contents[2:6]
            assert partial.headers["content-range"] == f"bytes 2-5/{len(contents)}"
            assert_private(partial)
            out_of_range = client.get(url, headers={**guest, "Range": "bytes=999-"})
            assert out_of_range.status_code == 416
            assert out_of_range.headers["content-range"] == f"bytes */{len(contents)}"
            assert_private(out_of_range)

    for digest in (outside_hash, foreign_hash):
        for prefix in (public, "/api"):
            response = client.get(f"{prefix}/blobs/{digest}", headers=guest)
            assert response.status_code == 404
            assert_private(response)
    assert client.get(f"/api/blobs/{outside_hash}", headers={**guest, **OWNER}).status_code == 200
    assert client.put(f"/api/blobs/{file_hash}", content=pdf, headers=guest).status_code in (401, 403)


def test_share_token_enforces_blob_scope_in_open_local_mode(tmp_path):
    app = create_app(Database("sqlite:///:memory:"), require_auth=False, blob_dir=tmp_path / "blobs")
    with TestClient(app) as client:
        hidden = upload(client, b"not shared", headers={})
        shared = upload(client, b"shared", headers={})
        seed_workspace(client, headers={}, sourceSha256=shared)
        created = create_share(client, headers={})
        guest = {SHARE_TOKEN: created["token"]}
        assert client.get(f"/api/blobs/{shared}", headers=guest).content == b"shared"
        rejected = client.get(f"/api/blobs/{hidden}", headers=guest)
        assert rejected.status_code == 404
        assert_private(rejected)
        assert client.get(f"/api/blobs/{hidden}").content == b"not shared"
        assert client.put(f"/api/blobs/{hidden}", content=b"not shared", headers=guest).status_code in (401, 403)


def welcome(socket):
    entered = socket.receive_json()
    assert entered["type"] == "welcome"
    presence = socket.receive_json()
    assert presence == {"type": "presence", "participants": entered["participants"]}
    return entered


def test_viewport_snapshot_refresh_spotlight_and_disconnect(room_client):
    client, _ = room_client
    url = f"/api/share/{create_share(client)['token']}/ws"
    frame = {
        "type": "viewport", "activeTargetId": f"board:{WORKSPACE}", "ts": 10,
        "viewport": {"x": 7, "y": 11, "zoom": 1, "centerX": 793, "centerY": 439,
                     "visibleWidth": 1600, "visibleHeight": 900},
    }
    with client.websocket_connect(f"{url}?clientId=viewer") as viewer:
        assert welcome(viewer)["viewports"] == {}
        with client.websocket_connect(f"{url}?clientId=host&nickname=Teacher") as host:
            identity = welcome(host)
            assert viewer.receive_json()["type"] == "presence"
            viewer.send_json({"type": "viewport_request", "targetClientId": "host"})
            request = {"type": "viewport_request", "clientId": "viewer", "targetClientId": "host"}
            assert host.receive_json() == request
            host.send_json(frame)
            assert viewer.receive_json()["viewport"] == frame["viewport"]

            latest = {
                **frame, "activeTargetId": f"pdf-page:{WORKSPACE}:2", "page": 2, "ts": 11,
                "viewport": {"x": 0, "y": 0, "zoom": 2, "scrollY": 850, "pageOffsetRatio": 0.375},
            }
            host.send_json(latest)
            expected = {**latest, "clientId": "host", "nickname": "Teacher", "color": identity["color"]}
            assert viewer.receive_json() == expected
            host.send_json({**latest, "activeTargetId": "board:outside"})
            assert host.receive_json()["code"] == "forbidden"
            viewer.send_json({"type": "viewport_request"})
            assert viewer.receive_json() == expected
            assert host.receive_json() == request
            host.send_json({"type": "spotlight", "userName": "Other", "clientId": "viewer", "timestamp": 0})
            spotlight = viewer.receive_json()
            assert spotlight.pop("timestamp") > 0
            assert spotlight == {
                "type": "spotlight", "userName": "Teacher", "clientId": "host",
                "color": identity["color"], "viewport": expected,
            }
            with client.websocket_connect(f"{url}?clientId=late") as late:
                assert welcome(late)["viewports"] == {"host": expected}
                assert host.receive_json()["type"] == viewer.receive_json()["type"] == "presence"
            assert viewer.receive_json()["type"] == "presence"
        assert len(viewer.receive_json()["participants"]) == 1
        with client.websocket_connect(f"{url}?clientId=host") as rejoined:
            assert welcome(rejoined)["viewports"] == {}


def test_follow_state_snapshot_cycle_resolution_and_disconnect(room_client):
    client, _ = room_client
    url = f"/api/share/{create_share(client)['token']}/ws"
    follow_a = {"type": "follow_state", "clientId": "b", "followingClientId": "a"}
    follow_b = {"type": "follow_state", "clientId": "a", "followingClientId": "b"}
    with client.websocket_connect(f"{url}?clientId=a") as a:
        assert welcome(a)["followStates"] == {}
        with client.websocket_connect(f"{url}?clientId=b") as b:
            welcome(b)
            assert a.receive_json()["type"] == "presence"
            b.send_json({**follow_a, "clientId": "a"})
            assert a.receive_json() == b.receive_json() == follow_a
            with client.websocket_connect(f"{url}?clientId=c") as c:
                assert welcome(c)["followStates"] == {"b": "a"}
                assert a.receive_json()["type"] == b.receive_json()["type"] == "presence"
                c.send_json({"type": "follow_state", "followingClientId": "a"})
                for peer in (a, b, c):
                    assert peer.receive_json() == {**follow_a, "clientId": "c"}
            for peer in (a, b):
                assert peer.receive_json() == {"type": "follow_state", "clientId": "c", "followingClientId": None}
                assert peer.receive_json()["type"] == "presence"
            a.send_json(follow_b)
            for peer in (a, b):
                assert peer.receive_json() == {**follow_a, "followingClientId": None}
                assert peer.receive_json() == follow_b
        assert a.receive_json() == {**follow_b, "followingClientId": None}
        assert len(a.receive_json()["participants"]) == 1
        with client.websocket_connect(f"{url}?clientId=b") as rejoined:
            assert welcome(rejoined)["followStates"] == {}


def test_viewport_extensions_and_avatar_url_sanitization(room_client):
    client, _ = room_client
    viewport = share_rooms.Viewport(
        x=0, y=0, zoom=1, pageCenterXRatio=.5, visiblePageWidth=2, visiblePageHeight=3,
    )
    assert viewport.pageCenterXRatio == .5
    legacy = share_rooms.Viewport(x=0, y=0, zoom=1, pageOffsetRatio=.25)
    assert legacy.visiblePageWidth is None
    assert share_rooms._sanitize_avatar_url("https://cdn.example/avatar.png")
    assert share_rooms._sanitize_avatar_url("javascript:alert(1)") is None
    token = create_share(client)["token"]
    with client.websocket_connect(f"/api/share/{token}/ws?clientId=avatar&avatarUrl=https://cdn.example/a.png") as socket:
        entered = welcome(socket)
        assert entered["avatarUrl"] == "https://cdn.example/a.png"
        assert entered["participants"][0]["avatarUrl"] == "https://cdn.example/a.png"


def test_presentation_state_lifecycle_and_late_joiner(room_client):
    client, _ = room_client
    token = create_share(client)["token"]
    url = f"/api/share/{token}/ws"
    with client.websocket_connect(f"{url}?clientId=host&nickname=Host") as host:
        welcome(host)
        with client.websocket_connect(f"{url}?clientId=guest&nickname=Guest") as guest:
            welcome(guest)
            assert host.receive_json()["type"] == "presence"
            host.send_json({"type": "presentation_state", "active": True})
            started_host = host.receive_json()
            started_guest = guest.receive_json()
            assert started_host == started_guest
            assert started_host["active"] is True
            assert started_host["presenterClientId"] == "host"
            with client.websocket_connect(f"{url}?clientId=late") as late:
                entered = welcome(late)
                assert entered["presentationMode"] is True
                assert entered["presenterClientId"] == "host"
                assert host.receive_json()["type"] == guest.receive_json()["type"] == "presence"
            host.send_json({"type": "presentation_state", "active": False})
            assert host.receive_json()["type"] == "presence"
            assert guest.receive_json()["type"] == "presence"
            assert host.receive_json() == guest.receive_json() == {
                "type": "presentation_state", "active": False, "presenterClientId": None,
            }


def test_presenter_disconnect_ends_presentation(room_client):
    client, _ = room_client
    token = create_share(client)["token"]
    url = f"/api/share/{token}/ws"
    with client.websocket_connect(f"{url}?clientId=host") as host:
        welcome(host)
        with client.websocket_connect(f"{url}?clientId=guest") as guest:
            welcome(guest)
            assert host.receive_json()["type"] == "presence"
            host.send_json({"type": "presentation_state", "active": True})
            assert host.receive_json()["type"] == guest.receive_json()["type"] == "presentation_state"
        # guest leaves, leaving host as presenter. Reconnect a guest to exercise host disconnect below.
    with client.websocket_connect(f"{url}?clientId=presenter") as presenter:
        welcome(presenter)
        with client.websocket_connect(f"{url}?clientId=listener") as listener:
            welcome(listener)
            assert presenter.receive_json()["type"] == "presence"
            presenter.send_json({"type": "presentation_state", "active": True})
            assert presenter.receive_json()["type"] == listener.receive_json()["type"] == "presentation_state"
            # Listener remains to observe the presenter's automatic end.
            presenter.close()
            assert listener.receive_json() == {"type": "presentation_state", "active": False, "presenterClientId": None}


def assert_closed(socket, code):
    with pytest.raises(WebSocketDisconnect) as closed:
        socket.receive_json()
    assert closed.value.code == code


def test_websocket_presence_live_messages_and_persisted_operations(room_client):
    client, _ = room_client
    created = create_share(client, permission="edit")
    share_id, token = created["share"]["id"], created["token"]
    owner_url = f"/api/shares/{share_id}/ws?nickname=Host&token=owner-token"
    guest_url = f"/api/share/{token}/ws?nickname=Guest&clientId=c_guest"
    target = f"board:{WORKSPACE}"
    with client.websocket_connect(owner_url) as owner:
        host = welcome(owner)
        assert host["role"] == "owner"
        with client.websocket_connect(guest_url) as guest:
            joined = welcome(guest)
            assert joined["role"] == "guest"
            assert joined["clientId"] == "c_guest"
            assert joined["color"] != host["color"]
            assert joined["permission"] == "edit"
            assert owner.receive_json() == {"type": "presence", "participants": joined["participants"]}
            listing = client.get("/api/shares", headers=OWNER).json()["share"]
            assert listing["activeCount"] == 2
            assert listing["participants"] == joined["participants"]

            guest.send_json({
                "type": "hello", "nickname": "Sketcher", "color": "#527d9a", "activeTargetId": target, "page": 1,
            })
            presence = guest.receive_json()
            assert owner.receive_json() == presence
            assert presence["participants"][-1] == {
                "clientId": "c_guest", "nickname": "Sketcher", "color": "#527d9a", "role": "guest",
                "activeTargetId": target, "page": 1, "availableBlobs": [],
            }

            cursor = {"type": "cursor", "targetId": target, "x": 4, "y": 6, "tool": "pen", "ts": 1}
            trail = {"targetId": target, "strokeColor": "#123456", "size": 2, "points": [{"x": 4, "y": 6}], "ts": 2}
            stroke = {"type": "stroke-live", **trail, "strokeId": "line", "phase": "start", "tool": "pen", "opacity": 1}
            laser = {"type": "laser", **trail, "trailId": "pointer"}
            viewport = {
                "type": "viewport", "activeTargetId": target, "page": 1,
                "viewport": {"x": 2, "y": 3, "zoom": 1.5, "scrollY": 4, "paneId": "left"}, "ts": 3,
            }
            for message in (cursor, stroke, laser, viewport):
                guest.send_json({**message, "clientId": host["clientId"], "nickname": "Imposter"})
                assert owner.receive_json() == {
                    **message, "clientId": "c_guest", "nickname": "Sketcher", "color": "#527d9a",
                }

            op = operation("strokes", "new-stroke", value={"targetId": target, "points": [{"x": 4, "y": 6}]})
            guest.send_json({"type": "op", "op": {**op, "cursor": 999_999}})
            ack = guest.receive_json()
            assert ack == {"type": "op-ack", "opId": op["opId"], "cursor": ack["cursor"]}
            persisted = {**op, "cursor": ack["cursor"]}
            assert owner.receive_json() == {"type": "op", "clientId": "c_guest", "op": persisted}
            feed = client.get(OPS, params={"since": ack["cursor"] - 1}, headers=OWNER).json()
            assert feed["operations"] == [persisted]
            assert client.get(f"/api/share/{token}/bootstrap").json()["strokes"] == [op["value"]]
            guest.send_json({"type": "ping"})
            assert guest.receive_json() == {"type": "pong"}
        assert [person["role"] for person in owner.receive_json()["participants"]] == ["owner"]


def test_compact_strokes_round_trip_through_log_and_mixed_version_peers(room_client):
    client, _ = room_client
    token = create_share(client, permission="edit")["token"]
    path = f"/api/share/{token}/ws"
    original = operation("strokes", "mixed", value={
        "targetId": f"board:{WORKSPACE}", "points": [{"x": 1.234, "y": 5.678, "pressure": .4567}],
    })
    wire = share_rooms.encode_room_stroke(original)
    expected = share_rooms.decode_room_stroke(wire)
    with client.websocket_connect(path) as legacy:
        welcome(legacy)
        with client.websocket_connect(f"{path}?strokeCodec=d1") as guest:
            assert welcome(guest)["strokeCodec"] == "d1"
            assert legacy.receive_json()["type"] == "presence"
            guest.send_json({"type": "op", "op": wire})
            ack = guest.receive_json()
            assert ack["type"] == "op-ack"
            assert legacy.receive_json()["op"] == {**expected, "cursor": ack["cursor"]}
            assert push(client, original) == [ack["cursor"]]
            guest.send_json({"type": "op", "op": operation("strokes", "bad", value={"points": {"d1": [1, 2]}})})
            assert guest.receive_json()["code"] == "invalid-op"
    assert client.get(f"/api/share/{token}/bootstrap").json()["strokes"] == [expected["value"]]
    with client.websocket_connect(f"{path}?strokeCodec=d1&cursor={ack['cursor'] - 1}") as peer:
        welcome(peer)
        assert peer.receive_json()["op"] == {**wire, "cursor": ack["cursor"]}


def test_websocket_normalizes_legacy_transcription_before_storing_operation(room_client):
    client, database = room_client
    token = create_share(client, permission="edit")["token"]
    op = operation("strokes", "new-stroke", value={
        "targetId": f"board:{WORKSPACE}", "transcription": {"strokeIds": ["new-stroke"]},
    })
    with client.websocket_connect(f"/api/share/{token}/ws?clientId=c_guest") as guest:
        welcome(guest)
        guest.send_json({"type": "op", "op": op})
        ack = guest.receive_json()
    assert ack == {"type": "op-ack", "opId": op["opId"], "cursor": ack["cursor"]}
    with database.transaction() as run:
        row = run("SELECT payload FROM operations WHERE cursor = ?", (ack["cursor"],)).fetchone()
    assert json.loads(row["payload"])["value"]["transcription"] == {
        "strokeCount": 1, "strokeHash": "985c95482053942c",
    }


def test_http_snapshot_only_acknowledges_current_cursor(room_client):
    client, _ = room_client
    before = client.get(OPS, headers=OWNER).json()
    assert push(client, operation("workspaceSnapshots", "snapshot")) == [before["cursor"]]
    assert client.get(OPS, headers=OWNER).json() == before


def test_http_snapshot_batch_only_broadcasts_document_operations(room_client):
    client, _ = room_client
    token = create_share(client)["token"]
    cursor = client.get(f"/api/share/{token}/bootstrap").json()["cursor"]
    snapshot = operation("workspaceSnapshots", "snapshot")
    note = operation("notes", "shared-note", value={"targetId": f"board:{WORKSPACE}"})
    with client.websocket_connect(f"/api/share/{token}/ws?clientId=guest&cursor={cursor}") as guest:
        welcome(guest)
        assert push(client, snapshot) == [cursor]
        assert push(client, snapshot, note, snapshot) == [cursor, cursor + 1, cursor + 1]
        expected = {**note, "cursor": cursor + 1}
        assert guest.receive_json() == {"type": "op", "clientId": "http", "op": expected}
        assert client.get(OPS, params={"since": cursor}, headers=OWNER).json()["operations"] == [expected]


def test_http_sync_operations_catch_up_to_guest_from_bootstrap_cursor(room_client):
    client, _ = room_client
    created = create_share(client, permission="edit")
    token = created["token"]
    bootstrap = client.get(f"/api/share/{token}/bootstrap").json()
    guest_url = f"/api/share/{token}/ws?clientId=http-guest&cursor={bootstrap['cursor']}"

    with client.websocket_connect(guest_url) as guest:
        welcome(guest)
        added = operation("docRefs", "http-added", value={"targetId": f"board:{WORKSPACE}", "docId": "external-doc"})
        link = operation("spatialLinks", "http-link", value={
            "from": {"kind": "canvas-selection", "targetId": f"board:{WORKSPACE}", "docId": WORKSPACE},
            "to": {"kind": "document", "targetId": "doc:external-doc", "docId": "external-doc"},
        })
        deleted = operation("strokes", "http-deleted", action="delete")
        cursors = push(client, added, link, deleted)

        first = guest.receive_json()
        second = guest.receive_json()
        third = guest.receive_json()
        assert first == {"type": "op", "clientId": "http", "op": {**added, "cursor": cursors[0]}}
        assert second == {"type": "op", "clientId": "http", "op": {**link, "cursor": cursors[1]}}
        assert third == {"type": "op", "clientId": "http", "op": {**deleted, "cursor": cursors[2]}}

        late_url = f"/api/share/{token}/ws?clientId=late-http-guest&cursor={bootstrap['cursor']}"
        with client.websocket_connect(late_url) as late_guest:
            welcome(late_guest)
            assert guest.receive_json()["type"] == "presence"
            assert late_guest.receive_json() == first
            assert late_guest.receive_json() == second
            assert late_guest.receive_json() == third
            assert push(client, added) == [cursors[0]]
            room = client.app.state.share_service.hub.rooms[created["share"]["id"]]
            assert room.peers["http-guest"].queue.empty()
            assert room.peers["late-http-guest"].queue.empty()


def test_websocket_p2p_discovery_presence_and_seed_disconnect(room_client):
    client, _ = room_client
    root_hash, child_hash, image_hash, clip_hash = (character * 64 for character in "1234")
    push(client, operation("documents", WORKSPACE, value={
        "sourceSha256": root_hash, "workspace": {"resources": [{"docId": "child"}, {"docId": "trashed"}]},
    }), operation("documents", "child", value={"sourceSha256": child_hash, "parentWorkspaceId": WORKSPACE}),
         operation("documents", "trashed", value={"sourceSha256": "f" * 64, "trashedAt": 100}),
         operation("images", "room-image", document_id="child", value={"sha256": image_hash}))
    created = create_share(client, permission="view")
    share_id, token = created["share"]["id"], created["token"]
    owner_url = f"/api/shares/{share_id}/ws?clientId=owner"
    guest_url = f"/api/share/{token}/ws?clientId=seed"
    with client.websocket_connect(owner_url, headers=OWNER) as owner:
        assert welcome(owner)["blobHashes"] == [root_hash, child_hash, image_hash]
        with client.websocket_connect(guest_url) as guest:
            assert welcome(guest)["permission"] == "view"
            assert owner.receive_json()["type"] == "presence"
            owner.send_json({"type": "p2p_have", "blobHashes": [root_hash]})
            assert guest.receive_json() == {"type": "p2p_have", "fromPeerId": "owner", "blobHashes": [root_hash]}

            # Scope updates while the sockets are open, including live clip references.
            clip = operation("clips", "new-clip", value={"asset": {"sha256": clip_hash}})
            clip_cursor = push(client, clip)[0]
            expected_clip = {"type": "op", "clientId": "http", "op": {**clip, "cursor": clip_cursor}}
            assert owner.receive_json() == expected_clip
            assert guest.receive_json() == expected_clip
            guest.send_json({"type": "p2p_have", "blobHashes": [clip_hash, image_hash, child_hash]})
            assert owner.receive_json() == {
                "type": "p2p_have", "fromPeerId": "seed", "blobHashes": [child_hash, image_hash, clip_hash],
            }

            guest.send_json({"type": "p2p_want", "blobHash": root_hash, "requestId": "guest-request"})
            assert guest.receive_json() == {
                "type": "p2p_peers", "blobHash": root_hash, "requestId": "guest-request", "peerIds": ["owner"],
            }
            assert owner.receive_json() == {
                "type": "p2p_want", "fromPeerId": "seed", "blobHash": root_hash, "requestId": "guest-request",
            }

            owner.send_json({"type": "p2p_want", "blobHash": child_hash})
            assert owner.receive_json() == {"type": "p2p_peers", "blobHash": child_hash, "peerIds": ["seed"]}
            assert guest.receive_json() == {"type": "p2p_want", "fromPeerId": "owner", "blobHash": child_hash}
            with client.websocket_connect(f"/api/share/{token}/ws?clientId=late") as late:
                entered = welcome(late)
                assert {peer["clientId"]: peer["availableBlobs"] for peer in entered["participants"]} == {
                    "owner": [root_hash], "seed": [child_hash, image_hash, clip_hash], "late": [],
                }
                for socket in (owner, guest):
                    assert socket.receive_json() == {"type": "presence", "participants": entered["participants"]}
            for socket in (owner, guest):
                assert socket.receive_json()["type"] == "presence"

        presence = owner.receive_json()
        assert presence["type"] == "presence"
        assert [peer["clientId"] for peer in presence["participants"]] == ["owner"]
        owner.send_json({"type": "p2p_want", "blobHash": child_hash})
        assert owner.receive_json() == {"type": "p2p_peers", "blobHash": child_hash, "peerIds": []}
        with client.websocket_connect(guest_url) as rejoined:
            assert welcome(rejoined)["participants"][-1]["availableBlobs"] == []


def test_websocket_p2p_relays_only_to_the_target_room_member(room_client):
    client, _ = room_client
    digest = upload(client, b"room PDF")
    push(client, operation("documents", WORKSPACE, value={"sourceSha256": digest}))
    seed_workspace(client, workspace_id="other-room", sourceSha256=digest)
    created = create_share(client, permission="edit")
    other = create_share(client, workspaceId="other-room")
    url = f"/api/share/{created['token']}/ws"
    foreign_url = f"/api/share/{other['token']}/ws?clientId=outside"
    with ExitStack() as stack:
        peers = {}
        for peer_id in ("downloader", "seed", "observer"):
            socket = stack.enter_context(client.websocket_connect(f"{url}?clientId={peer_id}"))
            entered = welcome(socket)
            for existing in peers.values():
                assert existing.receive_json() == {"type": "presence", "participants": entered["participants"]}
            peers[peer_id] = socket
        foreign = stack.enter_context(client.websocket_connect(foreign_url))
        welcome(foreign)

        for message_type, sender, receiver, payload in (
            ("p2p_offer", "downloader", "seed", {"sdp": {"type": "offer", "sdp": "offer data"}}),
            ("p2p_answer", "seed", "downloader", {"sdp": {"type": "answer", "sdp": "answer data"}}),
            ("p2p_ice", "downloader", "seed", {"candidate": {"candidate": "candidate data"}}),
        ):
            signal = {
                "type": message_type, "toPeerId": receiver, "transferId": "transfer", "blobHash": digest, **payload,
            }
            peers[sender].send_json({**signal, "fromPeerId": "spoofed", "clientId": "spoofed"})
            assert peers[receiver].receive_json() == {**signal, "fromPeerId": sender}
            for socket in (peers[sender], peers["observer"], foreign):
                socket.send_json({"type": "ping"})
                assert socket.receive_json() == {"type": "pong"}

            for missing in (sender, "outside"):
                peers[sender].send_json({**signal, "toPeerId": missing})
                assert peers[sender].receive_json()["code"] == "peer_not_found"
            foreign.send_json({"type": "ping"})
            assert foreign.receive_json() == {"type": "pong"}


def test_websocket_p2p_rejects_forbidden_hashes_without_changing_inventory(room_client):
    client, _ = room_client
    digest = "a" * 64
    outside = upload(client, b"different workspace of the same owner")
    push(client, operation("documents", WORKSPACE, value={"sourceSha256": digest}))
    seed_workspace(client, workspace_id="outside-workspace", sourceSha256=outside)
    share = create_share(client)
    url = f"/api/share/{share['token']}/ws"
    with client.websocket_connect(f"{url}?clientId=seed") as seed:
        welcome(seed)
        with client.websocket_connect(f"{url}?clientId=requester") as requester:
            welcome(requester)
            assert seed.receive_json()["type"] == "presence"
            seed.send_json({"type": "p2p_have", "blobHashes": [digest]})
            assert requester.receive_json()["blobHashes"] == [digest]

            error = {"type": "error", "code": "forbidden_blob", "detail": "Blob hash is not in shared workspace"}
            for invalid in ([digest, outside], digest, [1], [digest.upper()], [digest + "\n"], [digest] * 257):
                seed.send_json({"type": "p2p_have", "blobHashes": invalid})
                assert seed.receive_json() == error
            for kind in ("p2p_want", "p2p_offer", "p2p_answer", "p2p_ice"):
                for invalid in (outside, digest.upper(), [digest]):
                    seed.send_json({"type": kind, "blobHash": invalid, "toPeerId": "requester", "transferId": "test"})
                    assert seed.receive_json() == error

            requester.send_json({"type": "p2p_want", "blobHash": digest})
            assert requester.receive_json() == {"type": "p2p_peers", "blobHash": digest, "peerIds": ["seed"]}
            assert seed.receive_json() == {"type": "p2p_want", "fromPeerId": "requester", "blobHash": digest}

            document_update = operation("documents", WORKSPACE, timestamp=101)
            document_cursor = push(client, document_update)[0]
            expected_update = {
                "type": "op", "clientId": "http", "op": {**document_update, "cursor": document_cursor},
            }
            assert seed.receive_json() == expected_update
            assert requester.receive_json() == expected_update
            requester.send_json({"type": "p2p_want", "blobHash": digest})
            assert requester.receive_json() == error
            assert all(not peer["availableBlobs"] for peer in client.get(f"/api/share/{share['token']}/bootstrap").json()["participants"])


def test_websocket_p2p_large_room_inventory_stays_within_frame_limit(room_client):
    client, _ = room_client
    hashes = [f"{index:064x}" for index in range(256)]
    push(client, operation("clips", "room-files", value={"attachments": [{"sha256": digest} for digest in hashes]}))
    share = create_share(client)
    url = f"/api/share/{share['token']}/ws"
    with ExitStack() as stack:
        seeds = []
        for index in range(4):
            peer_id = f"seed-{index}"
            seed = stack.enter_context(client.websocket_connect(f"{url}?clientId={peer_id}"))
            entered = welcome(seed)
            for older in seeds:
                assert older.receive_json() == {"type": "presence", "participants": entered["participants"]}
            seed.send_json({"type": "p2p_have", "blobHashes": hashes})
            for older in seeds:
                assert older.receive_json() == {"type": "p2p_have", "fromPeerId": peer_id, "blobHashes": hashes}
            seeds.append(seed)
        # Allow the final advertisement to be processed before opening the late socket.
        seeds[-1].send_json({"type": "ping"})
        assert seeds[-1].receive_json() == {"type": "pong"}

        late = stack.enter_context(client.websocket_connect(f"{url}?clientId=late"))
        assert len(welcome(late)["participants"]) == 5
        for index in range(4):
            assert late.receive_json() == {"type": "p2p_have", "fromPeerId": f"seed-{index}", "blobHashes": hashes}
        late.send_json({"type": "p2p_want", "blobHash": hashes[0]})
        assert late.receive_json() == {
            "type": "p2p_peers", "blobHash": hashes[0], "peerIds": [f"seed-{index}" for index in range(4)],
        }


def test_websocket_read_only_patch_and_strict_write_scope(room_client):
    client, _ = room_client
    foreign_hash = upload(client, b"private PDF")
    push(client, operation("documents", "private", value={"sourceSha256": foreign_hash}),
         operation("notes", "outside-note", document_id="private", value={"text": "Private"}),
         operation("documents", "mounted", value={"parentWorkspaceId": WORKSPACE}))
    created = create_share(client)
    token, share_id = created["token"], created["share"]["id"]
    management = f"/api/shares/{share_id}"
    public = f"/api/share/{token}"
    target = f"board:{WORKSPACE}"
    normal = operation("notes", "new-note", value={"targetId": target, "text": "Allowed"})
    trail = {"targetId": target, "strokeColor": "#123456", "size": 2, "points": [{"x": 4, "y": 6}], "ts": 2}
    with client.websocket_connect(f"{public}/ws", headers=OTHER) as guest:
        assert welcome(guest)["role"] == "guest"
        for message in (
            {"type": "op", "op": normal},
            {"type": "stroke-live", **trail, "strokeId": "line", "phase": "start", "tool": "pen", "opacity": 1},
            {"type": "laser", **trail, "trailId": "pointer"},
        ):
            guest.send_json(message)
            assert guest.receive_json()["code"] == "forbidden"

        changed = client.patch(management, json={"permission": "edit", "allowMathOcr": True}, headers=OWNER)
        assert changed.status_code == 200
        assert guest.receive_json() == {
            "type": "room-config", "permission": "edit", "allowMathOcr": True, "expiresAt": None,
        }
        rejected = (
            operation("notes", "foreign-doc", document_id="private"),
            operation("notes", "foreign-target", value={"targetId": "board:private"}),
            operation("preferences", "user-preferences"),
            operation("documents", "private", value={"title": "Outside write"}),
            operation("documents", WORKSPACE, value={"resources": [{"docId": "private"}]}),
            operation("documents", WORKSPACE, value={"workspace": {"resources": [{"docId": "private"}]}}, timestamp=101),
            operation("documents", "mounted", value={"parentWorkspaceId": "private"}),
            operation("images", "foreign-attachment", value={"sha256": foreign_hash}),
            operation("notes", "outside-note", timestamp=200, action="delete"),
        )
        for op in rejected:
            guest.send_json({"type": "op", "op": op})
            error = guest.receive_json()
            assert error["type"] == "error" and error["opId"] == op["opId"] and error["code"] == "forbidden"

        guest.send_json({"type": "op", "op": normal})
        assert guest.receive_json()["type"] == "op-ack"
        guest.send_json({"type": "op", "op": {**normal, "timestamp": 200}})
        assert guest.receive_json()["code"] == "conflict"
        scope = client.get(f"{public}/bootstrap").json()
        assert scope["notes"] == [normal["value"]]
        assert scope["blobHashes"] == []
    assert client.get(f"{public}/blobs/{foreign_hash}").status_code == 404


def test_websocket_credentials_rotation_and_revocation(room_client):
    client, db = room_client
    session_token = "owner-cookie-token"
    now = share_rooms._now()
    db.put_session(hashlib.sha256(session_token.encode()).hexdigest(), "owner", now + 600, now)
    cookie = {"Cookie": f"inkos_session={session_token}"}
    created = create_share(client, password="first")
    token, share_id = created["token"], created["share"]["id"]
    management = f"/api/shares/{share_id}"
    public = f"/api/share/{token}"
    with client.websocket_connect(f"{public}/ws") as locked:
        assert_closed(locked, 4401)
    with client.websocket_connect(f"{management}/ws", headers=OTHER) as forbidden:
        assert_closed(forbidden, 4404)
    with client.websocket_connect(f"{management}/ws") as anonymous:
        assert_closed(anonymous, 4401)

    opened = client.post(f"{public}/unlock", json={"password": "first"}).json()["sessionToken"]
    with client.websocket_connect(f"{public}/ws", headers=cookie) as owner:
        assert welcome(owner)["role"] == "owner"
        with client.websocket_connect(f"{public}/ws?session={opened}") as guest:
            assert welcome(guest)["role"] == "guest"
            assert owner.receive_json()["type"] == "presence"
            assert client.patch(management, json={"password": "second"}, headers=OWNER).status_code == 200
            assert guest.receive_json()["type"] == "room-config"
            assert_closed(guest, 4401)
        assert owner.receive_json()["type"] == "room-config"
        assert owner.receive_json()["type"] == "presence"
        owner_op = operation("notes", "owner-in-view", value={"targetId": f"board:{WORKSPACE}"})
        owner.send_json({"type": "op", "op": owner_op})
        assert owner.receive_json()["type"] == "op-ack"
        rotated = client.post(f"{management}/rotate", headers=OWNER)
        assert rotated.status_code == 200
        assert owner.receive_json() == {"type": "room-closed", "reason": "rotated"}
        assert_closed(owner, 4410)

    assert client.get(f"{public}/info").status_code == 404
    with client.websocket_connect(f"{public}/ws?session={opened}") as expired:
        assert_closed(expired, 4404)
    new_public = f"/api/share/{rotated.json()['token']}"
    new_session = client.post(f"{new_public}/unlock", json={"password": "second"}).json()["sessionToken"]
    with client.websocket_connect(f"{management}/ws", headers=cookie) as owner:
        assert welcome(owner)["role"] == "owner"
        with client.websocket_connect(f"{new_public}/ws?session={new_session}") as guest:
            welcome(guest)
            assert owner.receive_json()["type"] == "presence"
            assert client.delete(management, headers=OWNER).status_code == 200
            for socket in (owner, guest):
                assert socket.receive_json() == {"type": "room-closed", "reason": "revoked"}
                assert_closed(socket, 4410)
    assert client.get(f"{new_public}/info").status_code == 404


def test_room_capacity_frame_limit_and_rejoin(room_client):
    client, _ = room_client
    token = create_share(client)["token"]
    path = f"/api/share/{token}/ws"
    with ExitStack() as stack:
        peers = [stack.enter_context(client.websocket_connect(path)) for _ in range(32)]
        # Concurrent token lookups can complete out of order. The last joiner
        # is the only peer with no further presence updates queued before pong.
        by_count = {}
        for peer in peers:
            participants = welcome(peer)["participants"]
            assert participants[-1]["role"] == "guest"
            by_count[len(participants)] = peer
        assert set(by_count) == set(range(1, 33))
        last = by_count[32]
        with client.websocket_connect(path) as extra:
            assert_closed(extra, 4429)
        ping = '{"type":"ping"}'
        last.send_text(ping.ljust(65_536))
        assert last.receive_json() == {"type": "pong"}
        last.send_text(" " * 65_537)
        assert_closed(last, 1009)
    with client.websocket_connect(path) as peer:
        assert len(welcome(peer)["participants"]) == 1


def test_share_ocr_and_math_use_one_room_limit_and_keep_owner_access(room_client, monkeypatch):
    client, _ = room_client
    monkeypatch.setattr("server.app.main.recognize_ocr", lambda body: {"clusterId": body.clusterId, "text": "OCR"})
    monkeypatch.setattr("server.app.main.ocr_worker.evaluate_latex_detailed", lambda _latex: {"exact": "2"})
    created = create_share(client, password="formula")
    token, share_id = created["token"], created["share"]["id"]
    math_body = {"latex": "1+1"}
    ocr_body = {"clusterId": "cluster", "imageBase64": "YQ=="}
    opened = client.post(f"/api/share/{token}/unlock", json={"password": "formula"}).json()
    guest = {SHARE_TOKEN: token, SHARE_SESSION: opened["sessionToken"]}
    assert client.post("/api/math/eval", json=math_body, headers={SHARE_TOKEN: token}).status_code == 401
    forbidden = client.post("/api/ocr", json=ocr_body, headers=guest)
    assert forbidden.status_code == 403
    assert_private(forbidden)
    assert client.patch(f"/api/shares/{share_id}", json={"allowMathOcr": True}, headers=OWNER).status_code == 200
    for _ in range(10):
        math = client.post("/api/math/eval", json=math_body, headers=guest)
        assert math.status_code == 200 and math.json() == {"exact": "2"}
        assert_private(math)
        ocr = client.post("/api/ocr", json=ocr_body, headers=guest)
        assert ocr.status_code == 200 and ocr.json()["text"] == "OCR"
        assert_private(ocr)
    for path, body in (("/api/ocr", ocr_body), ("/api/math/eval", math_body)):
        limited = client.post(path, json=body, headers=guest)
        assert limited.status_code == 429
        assert 0 < int(limited.headers["retry-after"]) <= 60
        assert_private(limited)
        assert client.post(path, json=body, headers={**guest, **OWNER}).status_code == 200
    seed_workspace(client, workspace_id="another-room")
    second = create_share(client, workspaceId="another-room", allowMathOcr=True)
    assert client.post("/api/math/eval", json=math_body, headers={SHARE_TOKEN: second["token"]}).status_code == 200

@pytest.mark.parametrize("target", [
    f"workspace-canvas:{WORKSPACE}:canvas-new", "docx-page:child:12",
])
def test_unsynced_canvas_and_docx_targets_across_transports(room_client, target):
    client, db = room_client
    push(client, operation("documents", "child", value={"parentWorkspaceId": WORKSPACE}))
    created = create_share(client, permission="edit")
    public = f"/api/share/{created['token']}"
    scope = client.app.state.share_service.scope(db.get_share_by_id(created["share"]["id"]))
    assert scope.allows_target(target)
    for rejected in ("workspace-canvas:outside:canvas", "workspace-canvas:child:",
                     "docx-page:outside:1", "docx-page:child:0", "docx-page:child:01",
                     "docx-page:child:-1", "docx-page:child:１", "docx-page:child:"):
        assert not scope.allows_target(rejected)
    with client.websocket_connect(f"{public}/ws?clientId=host") as host:
        welcome(host)
        with client.websocket_connect(f"{public}/ws?clientId=guest") as guest:
            welcome(guest)
            assert host.receive_json()["type"] == "presence"
            stroke = {
                "type": "stroke-live", "targetId": target, "strokeId": "live", "phase": "start",
                "tool": "pen", "opacity": 1, "strokeColor": "#123456", "size": 2,
                "points": [{"x": 1, "y": 2}], "ts": 1,
            }
            guest.send_json(stroke)
            assert host.receive_json()["targetId"] == target
            op = operation("strokes", "socket", value={"targetId": target})
            guest.send_json({"type": "op", "op": op})
            ack = guest.receive_json()
            assert ack["type"] == "op-ack"
            assert host.receive_json()["op"] == {**op, "cursor": ack["cursor"]}
            batch = [operation("strokes", f"http-{i}", value={"targetId": target}) for i in range(80)]
            cursors = push(client, *batch)
            for socket in (host, guest):
                assert [socket.receive_json()["op"] for _ in batch] == [
                    {**op, "cursor": cursor} for op, cursor in zip(batch, cursors)
                ]
            guest.send_json({**stroke, "targetId": "workspace-canvas:outside:canvas"})
            assert guest.receive_json()["code"] == "forbidden"
            foreign = operation("notes", "foreign", value={"targetId": "docx-page:outside:1"})
            guest.send_json({"type": "op", "op": foreign})
            assert guest.receive_json()["code"] == "forbidden"
            push(client, operation("notes", "hidden", value={"targetId": "docx-page:outside:1"}))
            host.send_json({"type": "ping"})
            assert host.receive_json() == {"type": "pong"}
    # The cached bundle tail uses the same target validation.
    manifest = client.get(f"{public}/bundle?encoding=identity").json()
    visible = operation("notes", "tail", value={"targetId": target})
    push(client, visible)
    tail = client.get(f"{public}/bundle?encoding=identity").json()
    assert tail["snapshotChunks"] == manifest["snapshotChunks"]
    lines = b"".join(client.get(f"{public}/bundle/chunk/{digest}?encoding=identity").content
                     for digest in tail["opChunks"])
    assert json.loads(lines)["opId"] == visible["opId"]


@pytest.mark.parametrize("count", [80, 600, 2000])
@pytest.mark.parametrize("existing", [False, True])
def test_socket_catch_up_backpressure_and_cursor_order(room_client, monkeypatch, count, existing):
    import asyncio

    client, db = room_client
    created = create_share(client)
    public = f"/api/share/{created['token']}"
    since = client.get(f"{public}/bootstrap").json()["cursor"]
    original_send = share_rooms._Participant.send
    original_async = share_rooms._Participant.send_async

    def send(self, message):
        asyncio.get_running_loop()  # Fail if a worker thread touches an asyncio queue.
        original_send(self, message)

    async def send_async(self, message, **kwargs):
        asyncio.get_running_loop()
        await original_async(self, message, **kwargs)

    monkeypatch.setattr(share_rooms._Participant, "send", send)
    monkeypatch.setattr(share_rooms._Participant, "send_async", send_async)
    with ExitStack() as stack:
        host = None
        if existing:
            host = stack.enter_context(client.websocket_connect(f"{public}/ws?clientId=host"))
            welcome(host)
        batch = [operation("strokes", f"replay-{i}") for i in range(count)]
        cursors = []
        for start in range(0, count, 500):
            cursors.extend(push(client, *batch[start:start + 500]))
        if host:
            assert [host.receive_json()["op"]["cursor"] for _ in batch] == cursors
        guest = stack.enter_context(client.websocket_connect(f"{public}/ws?cursor={since}"))
        greeting = welcome(guest)
        if count <= share_rooms._MAX_CATCHUP_OPS:
            assert "catchUpTruncated" not in greeting
            assert [guest.receive_json()["op"]["cursor"] for _ in batch] == cursors
        else:
            assert greeting["catchUpTruncated"] is True
        following = operation("notes", "following")
        cursor = push(client, following)[0]
        assert guest.receive_json()["op"] == {**following, "cursor": cursor}
        guest.send_json({"type": "ping"})
        assert guest.receive_json() == {"type": "pong"}


@pytest.mark.parametrize("expired", [False, True])
def test_socket_truncates_oversized_or_expired_replay(room_client, expired):
    client, db = room_client
    created = create_share(client)
    public = f"/api/share/{created['token']}"
    since = client.get(f"{public}/bootstrap").json()["cursor"]
    count = 3 if expired else share_rooms._MAX_CATCHUP_OPS + 1
    db.append_operations("owner", [operation("strokes", f"gap-{i}") for i in range(count)])
    if expired:
        with db.transaction(write=True) as run:
            run("DELETE FROM operations WHERE owner = ? AND cursor <= ?", ("owner", since + 1))
    with client.websocket_connect(f"{public}/ws?cursor={since}") as guest:
        assert welcome(guest)["catchUpTruncated"] is True
        guest.send_json({"type": "ping"})
        assert guest.receive_json() == {"type": "pong"}


def test_info_skips_annotation_scan_without_advertised_blobs(room_client, share_queries):
    client, _ = room_client
    token = create_share(client)["token"]
    assert client.get(f"/api/share/{token}/info").status_code == 200
    assert share_queries == []
    with client.websocket_connect(f"/api/share/{token}/ws") as guest:
        welcome(guest)
        share_queries.clear()
        assert client.get(f"/api/share/{token}/info").status_code == 200
        assert share_queries == []


def test_participant_async_backpressure_timeout_closes_queue():
    import asyncio

    async def exercise():
        peer = share_rooms._Participant("peer", "Guest", "#123456", "guest")
        for _ in range(share_rooms._MAX_PENDING_MESSAGES):
            peer.send({"type": "ping"})
        await peer.send_async({"type": "overflow"}, timeout=0.001)
        assert peer.closing
        assert peer.queue.get_nowait() == (None, 4429)
        await peer.send_async({"type": "after-close"})
        assert peer.queue.empty()

    asyncio.run(exercise())


def test_share_bootstrap_returns_json_response_via_threadpool_and_bypasses_jsonable_encoder(room_client, monkeypatch):
    import fastapi.encoders
    import fastapi.routing
    from fastapi import Request
    from fastapi.responses import JSONResponse

    client, _ = room_client
    created = create_share(client)
    token = created["token"]
    url = f"/api/share/{token}/bootstrap"

    route = next(
        r for r in client.app.routes
        if getattr(r, "path", None) == "/api/share/{token}/bootstrap" and "GET" in getattr(r, "methods", set())
    )
    scope = {
        "type": "http",
        "app": client.app,
        "http_version": "1.1",
        "method": "GET",
        "scheme": "http",
        "path": url,
        "raw_path": url.encode(),
        "query_string": b"",
        "headers": [],
        "client": ("127.0.0.1", 12345),
        "server": ("testserver", 80),
    }
    direct = asyncio.run(route.endpoint(token, Request(scope)))
    assert isinstance(direct, JSONResponse)
    assert direct.status_code == 200
    assert direct.media_type == "application/json"
    expected = json.loads(direct.body)

    threadpool_funcs = []
    real_run_in_threadpool = share_rooms.run_in_threadpool

    async def tracked_run_in_threadpool(func, *args, **kwargs):
        threadpool_funcs.append(func)
        return await real_run_in_threadpool(func, *args, **kwargs)

    def fail_jsonable_encoder(*args, **kwargs):
        raise AssertionError("jsonable_encoder must not be called on GET /api/share/{token}/bootstrap")

    monkeypatch.setattr(share_rooms, "run_in_threadpool", tracked_run_in_threadpool)
    monkeypatch.setattr(fastapi.routing, "jsonable_encoder", fail_jsonable_encoder)
    monkeypatch.setattr(fastapi.encoders, "jsonable_encoder", fail_jsonable_encoder)

    response = client.get(url)
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("application/json")
    assert response.json() == expected
    assert response.headers["X-Robots-Tag"] == "noindex, nofollow"
    assert response.headers["Referrer-Policy"] == "no-referrer"
    assert response.headers["Cache-Control"] == "private, no-store"
    assert share_rooms._share_bootstrap_response in threadpool_funcs





def test_stalled_peer_evicted_non_blocking_during_room_catch_up(room_client, monkeypatch):
    import asyncio
    import time

    client, db = room_client
    created = create_share(client)
    share_id = created["share"]["id"]
    service = client.app.state.share_service
    share = db.get_share_by_id(share_id)

    async def forbid_send_async(self, message, **kwargs):
        raise AssertionError("send_async must not be called during room catch-up")

    monkeypatch.setattr(share_rooms._Participant, "send_async", forbid_send_async)

    async def exercise():
        scope = service.scope(share, watermark=True)
        room = share_rooms._Room(share, scope, scope.cursor)
        stalled = share_rooms._Participant("stalled", "Stalled", "#111111", "guest")
        healthy = share_rooms._Participant("healthy", "Healthy", "#222222", "guest")
        for _ in range(share_rooms._MAX_PENDING_MESSAGES):
            stalled.send({"type": "ping"})
        assert stalled.queue.full()
        room.peers[stalled.client_id] = stalled
        room.peers[healthy.client_id] = healthy
        service.hub.rooms[share_id] = room

        op = operation("notes", "non-blocking-fanout")
        cursor = db.append_operations("owner", [op])[0]

        started = time.perf_counter()
        async with service._room_changes(share_id):
            await service._catch_up_room(room)
        elapsed = time.perf_counter() - started

        assert elapsed < 0.5
        assert stalled.closing is True
        assert stalled.queue.get_nowait() == (None, 4429)
        assert not healthy.closing
        delivered, code = healthy.queue.get_nowait()
        assert code is None
        assert delivered["type"] == "op"
        assert delivered["op"]["opId"] == op["opId"]
        assert delivered["op"]["cursor"] == cursor

        # Verify _catch_up_peer also evicts a full queue without blocking on send_async.
        stalled_reconnect = share_rooms._Participant("stalled-2", "Stalled2", "#333333", "guest")
        for _ in range(share_rooms._MAX_PENDING_MESSAGES):
            stalled_reconnect.send({"type": "ping"})
        peer_start = time.perf_counter()
        await service._catch_up_peer(room, stalled_reconnect, cursor - 1)
        assert time.perf_counter() - peer_start < 0.5
        assert stalled_reconnect.closing is True
        assert stalled_reconnect.queue.get_nowait() == (None, 4429)

    try:
        asyncio.run(exercise())
    finally:
        service.hub.rooms.pop(share_id, None)


def test_notify_commit_non_blocking_coalesced_and_shutdown(room_client, monkeypatch, caplog):
    import asyncio
    import logging
    import threading
    import time

    client, db = room_client
    created = create_share(client)
    share_id = created["share"]["id"]
    service = client.app.state.share_service
    share = db.get_share_by_id(share_id)

    loop = asyncio.new_event_loop()
    ready = threading.Event()

    def run_loop():
        asyncio.set_event_loop(loop)
        ready.set()
        loop.run_forever()

    thread = threading.Thread(target=run_loop, daemon=True)
    thread.start()
    ready.wait(timeout=5)
    previous_loop = service.event_loop
    service.event_loop = loop

    try:
        scope = service.scope(share, watermark=True)
        room = share_rooms._Room(share, scope, scope.cursor)
        healthy = share_rooms._Participant("healthy", "Healthy", "#222222", "guest")
        room.peers[healthy.client_id] = healthy
        service.hub.rooms[share_id] = room

        lock_acquired = asyncio.Event()
        release_lock = asyncio.Event()

        async def hold_room_lock():
            async with service._room_changes(share_id):
                lock_acquired.set()
                await release_lock.wait()

        holder = asyncio.run_coroutine_threadsafe(hold_room_lock(), loop)
        asyncio.run_coroutine_threadsafe(lock_acquired.wait(), loop).result(timeout=2)

        # Call notify_commit from a worker thread (this thread) while the room lock is held.
        ops = [operation("notes", f"async-notify-{i}") for i in range(5)]
        cursors = [db.append_operations("owner", [op])[0] for op in ops]

        started = time.perf_counter()
        for op in ops:
            service.notify_commit("owner", [op])
        elapsed = time.perf_counter() - started
        assert elapsed < 0.1

        # Wait until all scheduled callbacks have run on the event loop; verify coalescing.
        async def inspect_scheduled():
            await asyncio.sleep(0)
            return len(service._catch_up_tasks), share_id in service._catch_up_tasks

        task_count, tracked = asyncio.run_coroutine_threadsafe(inspect_scheduled(), loop).result(timeout=2)
        assert task_count == 1
        assert tracked is True

        # Release the room lock and verify all operations are delivered in strict cursor order.
        loop.call_soon_threadsafe(release_lock.set)
        holder.result(timeout=2)

        async def wait_for_delivery():
            received = []
            for _ in ops:
                message, code = await asyncio.wait_for(healthy.queue.get(), timeout=2.0)
                assert code is None
                received.append(message["op"]["cursor"])
            while share_id in service._catch_up_tasks:
                await asyncio.sleep(0.005)
            return received

        assert asyncio.run_coroutine_threadsafe(wait_for_delivery(), loop).result(timeout=5) == cursors
        assert not service._catch_up_tasks

        # Verify background exceptions are logged by the done callback.
        original_catch_up_room = service._catch_up_room

        async def failing_catch_up_room(_room, until=None):
            raise RuntimeError("boom-catch-up")

        monkeypatch.setattr(service, "_catch_up_room", failing_catch_up_room)
        with caplog.at_level(logging.ERROR, logger=share_rooms.__name__):
            service.notify_commit("owner", [ops[0]])

            async def wait_tasks_clear():
                await asyncio.sleep(0.05)
                while share_id in service._catch_up_tasks:
                    await asyncio.sleep(0.005)

            asyncio.run_coroutine_threadsafe(wait_tasks_clear(), loop).result(timeout=2)
        assert any("Background room catch-up failed" in record.message for record in caplog.records)
        monkeypatch.setattr(service, "_catch_up_room", original_catch_up_room)

        # Verify shutdown cancels and drains tracked tasks cleanly.
        lock_acquired_2 = asyncio.Event()
        release_lock_2 = asyncio.Event()

        async def hold_room_lock_2():
            async with service._room_changes(share_id):
                lock_acquired_2.set()
                await release_lock_2.wait()

        holder_2 = asyncio.run_coroutine_threadsafe(hold_room_lock_2(), loop)
        asyncio.run_coroutine_threadsafe(lock_acquired_2.wait(), loop).result(timeout=2)
        service.notify_commit("owner", [ops[0]])
        task_count_2, tracked_2 = asyncio.run_coroutine_threadsafe(inspect_scheduled(), loop).result(timeout=2)
        assert task_count_2 == 1 and tracked_2 is True

        asyncio.run_coroutine_threadsafe(service.shutdown(), loop).result(timeout=2)
        assert service.event_loop is None
        assert not service._catch_up_tasks
        loop.call_soon_threadsafe(release_lock_2.set)
        holder_2.result(timeout=2)
    finally:
        service.hub.rooms.pop(share_id, None)
        service.event_loop = previous_loop
        loop.call_soon_threadsafe(loop.stop)
        thread.join(timeout=5)
        loop.close()



def test_broadcast_serializes_once_per_codec_variant_and_writes_without_reserializing(monkeypatch):
    async def exercise():
        real_frame_text = share_rooms._frame_text
        real_legacy = share_rooms.legacy_room_stroke
        frame_calls = []
        legacy_calls = []

        def spy_frame_text(message):
            frame_calls.append(message)
            return real_frame_text(message)

        def spy_legacy(op):
            legacy_calls.append(op)
            return real_legacy(op)

        monkeypatch.setattr(share_rooms, "_frame_text", spy_frame_text)
        monkeypatch.setattr(share_rooms, "legacy_room_stroke", spy_legacy)

        class FakeWebSocket:
            def __init__(self):
                self.sent = []
                self.closed = []

            async def send_text(self, text):
                self.sent.append(text)

            async def close(self, code):
                self.closed.append(code)

        def make_peers(d1_count, legacy_count):
            peers = {}
            for i in range(d1_count):
                peer = share_rooms._Participant(f"d1-{i}", f"D{i}", "#123456", "guest", compact_strokes=True)
                peers[peer.client_id] = peer
            for i in range(legacy_count):
                peer = share_rooms._Participant(f"leg-{i}", f"L{i}", "#654321", "guest", compact_strokes=False)
                peers[peer.client_id] = peer
            return peers

        async def drain_via_write_socket(room):
            service = share_rooms.ShareService(None)
            sent_by_peer = {}
            for client_id, peer in room.peers.items():
                ws = FakeWebSocket()
                peer.queue.put_nowait((None, 1000))
                await service._write_socket(ws, room, peer)
                sent_by_peer[client_id] = ws.sent
            return sent_by_peer

        share = {"id": "room-1", "expires_at": None}

        # 1. Non-op frame across mixed codecs serializes exactly once and _write_socket does 0 serializations.
        mixed_room = share_rooms._Room(share, None, peers=make_peers(3, 3))
        cursor_msg = {"type": "cursor", "clientId": "sender", "x": 10, "y": 20}
        mixed_room.broadcast(cursor_msg)
        assert len(frame_calls) == 1
        assert len(legacy_calls) == 0
        sent = await drain_via_write_socket(mixed_room)
        assert len(frame_calls) == 1
        expected_cursor_text = real_frame_text(cursor_msg)
        assert all(texts == [expected_cursor_text] for texts in sent.values())

        # 2. d1 stroke op broadcast to only d1 peers serializes once and skips legacy_room_stroke.
        stroke = operation("strokes", "s-1", value={
            "targetId": f"board:{WORKSPACE}",
            "points": [{"x": 1.25, "y": 2.5, "pressure": 0.5}],
        })
        wire_op = {**share_rooms.encode_room_stroke(stroke), "cursor": 7}
        expected_legacy_op = {**share_rooms.decode_room_stroke(wire_op), "cursor": 7}
        op_msg = {"type": "op", "clientId": "sender", "op": wire_op}

        frame_calls.clear()
        legacy_calls.clear()
        d1_only_room = share_rooms._Room(share, None, peers=make_peers(4, 0))
        d1_only_room.broadcast(op_msg)
        assert len(frame_calls) == 1
        assert len(legacy_calls) == 0
        sent = await drain_via_write_socket(d1_only_room)
        assert len(frame_calls) == 1
        expected_d1_text = real_frame_text(op_msg)
        assert all(texts == [expected_d1_text] for texts in sent.values())

        # 3. d1 stroke op broadcast to only legacy peers serializes once.
        frame_calls.clear()
        legacy_calls.clear()
        legacy_only_room = share_rooms._Room(share, None, peers=make_peers(0, 4))
        legacy_only_room.broadcast(op_msg)
        assert len(frame_calls) == 1
        assert len(legacy_calls) == 1
        sent = await drain_via_write_socket(legacy_only_room)
        assert len(frame_calls) == 1
        expected_legacy_text = real_frame_text({**op_msg, "op": expected_legacy_op})
        assert all(texts == [expected_legacy_text] for texts in sent.values())

        # 4. Mixed-codec room (3 d1 + 3 legacy) serializes once per codec variant (2 total).
        frame_calls.clear()
        legacy_calls.clear()
        mixed_op_room = share_rooms._Room(share, None, peers=make_peers(3, 3))
        mixed_op_room.broadcast(op_msg)
        assert len(frame_calls) == 2
        assert len(legacy_calls) == 1
        sent = await drain_via_write_socket(mixed_op_room)
        assert len(frame_calls) == 2
        for cid, texts in sent.items():
            assert texts == [expected_d1_text if cid.startswith("d1-") else expected_legacy_text]

    asyncio.run(exercise())


def test_mixed_codec_room_operation_and_http_catchup_serialize_once_per_codec(room_client, monkeypatch):
    client, _ = room_client
    token = create_share(client, permission="edit")["token"]
    path = f"/api/share/{token}/ws"
    target = f"board:{WORKSPACE}"
    original = operation("strokes", "shared-stroke", value={
        "targetId": target, "points": [{"x": 1.234, "y": 5.678, "pressure": 0.4567}],
    })
    wire = share_rooms.encode_room_stroke(original)
    decoded = share_rooms.decode_room_stroke(wire)

    with ExitStack() as stack:
        d1_a = stack.enter_context(client.websocket_connect(f"{path}?clientId=d1-a&strokeCodec=d1"))
        welcome(d1_a)
        d1_b = stack.enter_context(client.websocket_connect(f"{path}?clientId=d1-b&strokeCodec=d1"))
        welcome(d1_b)
        assert d1_a.receive_json()["type"] == "presence"
        leg_a = stack.enter_context(client.websocket_connect(f"{path}?clientId=leg-a"))
        welcome(leg_a)
        for sock in (d1_a, d1_b):
            assert sock.receive_json()["type"] == "presence"
        leg_b = stack.enter_context(client.websocket_connect(f"{path}?clientId=leg-b"))
        welcome(leg_b)
        for sock in (d1_a, d1_b, leg_a):
            assert sock.receive_json()["type"] == "presence"

        real_frame_text = share_rooms._frame_text
        serialized = []

        def spy_frame_text(message):
            serialized.append(message)
            return real_frame_text(message)

        monkeypatch.setattr(share_rooms, "_frame_text", spy_frame_text)

        # HTTP catch-up fanout to 2 d1 peers + 2 legacy peers serializes once per codec (2 op frames total).
        cursor = push(client, original)[0]
        assert d1_a.receive_json() == {"type": "op", "clientId": "http", "op": {**wire, "cursor": cursor}}
        assert d1_b.receive_json() == {"type": "op", "clientId": "http", "op": {**wire, "cursor": cursor}}
        assert leg_a.receive_json() == {"type": "op", "clientId": "http", "op": {**decoded, "cursor": cursor}}
        assert leg_b.receive_json() == {"type": "op", "clientId": "http", "op": {**decoded, "cursor": cursor}}
        op_calls = [msg for msg in serialized if msg.get("type") == "op"]
        assert len(op_calls) == 2

        # Ephemeral cursor broadcast from d1_a to 3 other peers serializes once for fanout.
        serialized.clear()
        d1_a.send_json({"type": "cursor", "targetId": target, "x": 3, "y": 4, "tool": "pen", "ts": 1})
        received = [sock.receive_json() for sock in (d1_b, leg_a, leg_b)]
        assert all(msg["type"] == "cursor" and msg["clientId"] == "d1-a" for msg in received)
        broadcast_cursor_calls = [msg for msg in serialized if msg.get("type") == "cursor" and "clientId" in msg]
        assert len(broadcast_cursor_calls) == 1


def test_op_fanout_preserves_per_peer_privacy_filtering_without_leaking(monkeypatch):
    async def exercise():
        real_frame_text = share_rooms._frame_text
        frame_calls = []

        def spy_frame_text(message):
            frame_calls.append(message)
            return real_frame_text(message)

        monkeypatch.setattr(share_rooms, "_frame_text", spy_frame_text)

        public_layer = {"id": "layer-pub", "visibility": "public"}
        private_layer = {"id": "layer-priv", "visibility": "private", "ownerUserId": "owner"}
        doc = {"id": WORKSPACE, "layers": [public_layer, private_layer]}
        privacy = share_rooms.CanvasPrivacy(documents=[doc])

        owner = share_rooms._Participant("p-owner", "Owner", "#111111", "owner", user_id="owner", compact_strokes=True)
        editor = share_rooms._Participant("p-editor", "Editor", "#222222", "editor", user_id="editor", compact_strokes=True)
        guest_d1 = share_rooms._Participant("p-g1", "G1", "#333333", "guest", user_id=None, compact_strokes=True)
        guest_leg = share_rooms._Participant("p-g2", "G2", "#444444", "guest", user_id=None, compact_strokes=False)

        doc_op = {
            **operation("documents", WORKSPACE, value={"layers": [public_layer, private_layer]}),
            "cursor": 10,
        }
        cache = share_rooms._OpFrameCache(doc_op, privacy, client_id="http")
        owner_frame = cache.frame_for(owner)
        editor_frame = cache.frame_for(editor)
        guest_d1_frame = cache.frame_for(guest_d1)
        guest_leg_frame = cache.frame_for(guest_leg)

        assert [layer["id"] for layer in json.loads(owner_frame.text)["op"]["value"]["layers"]] == [
            "layer-pub", "layer-priv",
        ]
        for restricted in (editor_frame, guest_d1_frame, guest_leg_frame):
            assert [layer["id"] for layer in json.loads(restricted.text)["op"]["value"]["layers"]] == ["layer-pub"]
        # Both anonymous guests share the exact same pre-encoded frame (non-stroke op).
        assert guest_d1_frame is guest_leg_frame

        # Private stroke on owner's private layer is only rendered for owner.
        frame_calls.clear()
        priv_stroke = {
            **operation("strokes", "s-priv", value={
                "targetId": f"board:{WORKSPACE}", "layerId": "layer-priv", "points": [{"x": 1, "y": 2}],
            }),
            "cursor": 11,
        }
        priv_cache = share_rooms._OpFrameCache(priv_stroke, privacy, client_id="p-owner")
        assert priv_cache.frame_for(owner) is not None
        assert priv_cache.frame_for(editor) is None
        assert priv_cache.frame_for(guest_d1) is None
        assert priv_cache.frame_for(guest_leg) is None
        assert len(frame_calls) == 1

    asyncio.run(exercise())
