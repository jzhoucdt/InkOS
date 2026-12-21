from contextlib import ExitStack
import gzip
import hashlib
import json
from pathlib import Path
import sqlite3
import time
from types import SimpleNamespace

from fastapi.testclient import TestClient
import pytest
from starlette.websockets import WebSocketDisconnect

from server.app.db import Database
from server.app.main import create_app
from server.app.storage import LocalDiskStorage, blob_key
from server.tests.test_cloud_quota_and_gc import access_record
from server.tests.test_share_rooms import operation


WS = "workspace-root"
ROOT = f"/api/workspaces/{WS}"
POLICY = ROOT + "/share-policy"
OPS = "/api/sync/ops"
SNAPSHOT = f"/api/sync/workspace/{WS}"
DRAFTS = "/api/private-drafts/detached"
OWNER = {"Authorization": "Bearer owner-fixture"}
BOB = {"Authorization": "Bearer bob-fixture"}
CAROL = {"Authorization": "Bearer carol-fixture"}
USERS = {"owner-fixture": "dailyos:owner", "bob-fixture": "dailyos:bob", "carol-fixture": "dailyos:carol"}
OWNER_ID, BOB_ID, CAROL_ID = USERS.values()
BOB_EMAIL = "bob@example.test"
CAROL_PHONE = "+15550001234"
SEVEN_DAYS = 604800


def push(env, *ops, headers=OWNER):
    response = env.client.post(OPS, headers=headers, json={"operations": ops})
    assert response.status_code == 200, response.text
    return response.json()["cursors"]


def layer(name, owner=None, *, private=False):
    value = {"id": name, "name": name, "visibility": "private" if private else "shared"}
    if owner:
        value["ownerUserId"] = owner
    return value


def root_document(timestamp, *layers, **data):
    return operation("documents", WS, timestamp=timestamp,
                     value={"kind": "workspace", "title": "Field notes", "layers": layers, **data})


@pytest.fixture
def env(tmp_path):
    names = {"owner": "Workspace Owner", "bob": "Bob Chen", "carol": "Carol Wu"}
    records = {user: access_record(user, display_name=name) for user, name in names.items()}
    lookups = []

    def lookup(query):
        lookups.append(query)
        users = {
            BOB_EMAIL: {"id": BOB_ID, "display_name": names["bob"], "email": BOB_EMAIL,
                        "avatar_url": "https://example.test/avatars/bob"},
            CAROL_PHONE: {"id": CAROL_ID, "display_name": names["carol"], "phone": CAROL_PHONE},
        }
        return {"found": query in users, "user": users.get(query)}

    db = Database(f"sqlite:///{tmp_path / 'collab.sqlite3'}", snapshot_dir=tmp_path / "snapshots")
    storage = LocalDiskStorage(tmp_path / "objects", tmp_path / "snapshots")
    app = create_app(db, blob_dir=tmp_path / "blobs", media_storage=storage, require_auth=True,
                     resolve_bearer=USERS.get, access_transport=records.get, member_lookup=lookup)
    with TestClient(app) as client:
        env = SimpleNamespace(client=client, db=db, storage=storage, app=app, records=records, lookups=lookups)
        push(env, root_document(1, layer("original", OWNER_ID)))
        yield env


def policy(env, mode="auth_edit", **changes):
    response = env.client.put(POLICY, headers=OWNER, json={"link_access": mode, **changes})
    assert response.status_code == 200, response.text
    return response.json()


def invite(env, contact=BOB_EMAIL, role="editor", *, field="contact"):
    response = env.client.post(ROOT + "/members/invite", headers=OWNER, json={field: contact, "role": role})
    assert response.status_code == 200, response.text
    assert contact not in response.text
    return response.json()["member"]


def share_api(share):
    return "/api/share/" + share["share_token"]


def room(env, share, stack, client_id, headers=None, session=None):
    path = f"{share_api(share)}/ws?clientId={client_id}"
    if session:
        path += f"&session={session}"
    return stack.enter_context(env.client.websocket_connect(path, headers=dict(headers or {})))


def events(socket, event_type):
    """Consume presence updates while waiting for one expected protocol frame."""
    for _ in range(16):
        message = socket.receive_json()
        if message["type"] == event_type:
            return message
        assert message["type"] == "presence", message
    pytest.fail(f"Room never sent {event_type}")


def initial(socket):
    welcome = events(socket, "welcome")
    return welcome, events(socket, "room_state")


def send(socket, op):
    socket.send_json({"type": "op", "op": op})


def ping(socket):
    socket.send_json({"type": "ping"})
    assert events(socket, "pong") == {"type": "pong"}


def stroke(entity, layer_id=None, *, timestamp=20, action="put", **value):
    if layer_id:
        value["layerId"] = layer_id
    return operation("strokes", entity, timestamp=timestamp, action=action, value=value)


def pull(env, headers=OWNER):
    response = env.client.get(OPS, headers=headers, params={"workspaceId": WS})
    assert response.status_code == 200, response.text
    return response.json()["operations"]


def add_private_layer(env, name="bob-draft", *, headers=BOB, owner=BOB_ID, timestamp=10):
    push(env, root_document(timestamp, layer("original", OWNER_ID), layer(name, owner, private=True)), headers=headers)


def test_share_policy_modes_password_expiry_and_room_join(env):
    client = env.client
    assert client.get(POLICY, headers=OWNER).json()["link_access"] == "off"
    closed = policy(env, "off")
    token = closed["share_token"]
    assert token and closed["share_url"] == f"/s/{token}"
    base = share_api(closed)
    assert client.get(base + "/bootstrap", headers=BOB).status_code in {403, 404}
    assert client.get(base + "/bootstrap", headers=OWNER).status_code == 200
    for mode, guest, bob, editor in [
        ("invited_only", 403, 403, False),
        ("auth_view", 401, 200, False),
        ("auth_edit", 401, 200, True),
        ("public_view", 200, 200, False),
    ]:
        share = policy(env, mode)
        assert share == client.get(POLICY, headers=OWNER).json()
        assert share["allow_fork_export"] is editor and share["share_token"] == token
        assert client.get(base + "/bootstrap").status_code == guest
        assert client.get(base + "/bootstrap", headers=BOB).status_code == bob

    with ExitStack() as stack:
        guest = room(env, share, stack, "visitor")
        initial(guest)
        send(guest, stroke("guest-write"))
        assert events(guest, "error")["code"] == "forbidden"
    invite(env)
    share = policy(env, "invited_only")
    assert client.get(base + "/bootstrap", headers=BOB).status_code == 200
    assert client.get(base + "/info", headers=CAROL).status_code == 403
    with pytest.raises(WebSocketDisconnect) as denied, ExitStack() as stack:
        room(env, share, stack, "not-invited", CAROL).receive_json()
    assert denied.value.code == 4403
    with ExitStack() as stack:
        editor = room(env, share, stack, "invited", BOB)
        initial(editor)
        send(editor, stroke("member-write"))
        assert events(editor, "op-ack")["opId"].startswith("strokes-member-write")

    future = int(time.time()) + 600
    share = policy(env, "public_view", password="fixture-password", expires_at=future)
    assert share["has_password"] and share["expires_at"] == future and "password" not in share
    assert "fixture-password" not in json.dumps(share)
    assert client.get(base + "/bootstrap").status_code == 401
    assert client.post(base + "/unlock", json={"password": "wrong"}).status_code == 401
    unlocked = client.post(base + "/unlock", json={"password": "fixture-password"}).json()
    assert unlocked["expiresAt"] == future
    session = unlocked["sessionToken"]
    assert client.get(base + "/bootstrap", headers={"X-InkOS-Share-Session": session}).status_code == 200
    unlocked_headers = {"X-InkOS-Share-Session": session}
    manifest = client.get(base + "/bundle", headers=unlocked_headers).json()
    chunk = client.get(base + "/bundle/chunk/" + manifest["snapshotChunks"][0], headers=unlocked_headers)
    assert chunk.status_code == 200 and chunk.headers["Cache-Control"] == "private, no-store"
    with pytest.raises(WebSocketDisconnect) as locked, ExitStack() as stack:
        room(env, share, stack, "locked").receive_json()
    assert locked.value.code == 4401
    with ExitStack() as stack:
        initial(room(env, share, stack, "unlocked", session=session))
    policy(env, "public_view", expires_at=int(time.time()) - 1)
    assert client.get(base + "/bootstrap", headers={"X-InkOS-Share-Session": session}).status_code == 404
    cleared = policy(env, "public_view", password=None, expires_at=None)
    assert not cleared["has_password"] and cleared["expires_at"] is None
    assert client.get(base + "/bootstrap").status_code == 200
    assert client.put(POLICY, headers=BOB, json={"link_access": "off"}).status_code == 403
    legacy = client.put(f"/api/acl/nodes/workspace/{WS}/link", headers=OWNER, json={"permission": "off"})
    assert legacy.status_code == 200 and legacy.json()["permanentLink"] is None
    assert client.get(POLICY, headers=OWNER).json()["link_access"] == "off"
    assert client.get(base + "/bootstrap").status_code == 403


def test_contact_invite_and_explicit_shared_workspaces(env):
    client = env.client
    share = policy(env, "invited_only", protect_owner_layer=True)
    bob = invite(env, field="query")
    carol = invite(env, CAROL_PHONE, "viewer")
    assert (bob["user_id"], bob["role"], bob["display_name"], bob["masked_contact"]) == (
        BOB_ID, "editor", "Bob Chen", "b***@example.test",
    )
    assert carol["user_id"] == CAROL_ID and carol["masked_contact"] == "155****34"
    unknown = "unknown@example.test"
    absent = client.post(ROOT + "/members/invite", headers=OWNER, json={"contact": unknown, "role": "viewer"})
    assert absent.status_code == 404 and absent.json() == {"detail": "Account not found"}
    assert unknown not in absent.text and env.lookups == [BOB_EMAIL, CAROL_PHONE, unknown]
    malformed = client.post(ROOT + "/members/invite", headers=OWNER, json=CAROL_PHONE)
    assert malformed.status_code == 400 and CAROL_PHONE not in malformed.text
    forbidden = client.post(ROOT + "/members/invite", headers=BOB, json={"contact": unknown, "role": "viewer"})
    assert forbidden.status_code == 403 and env.lookups.count(unknown) == 1
    assert client.get("/api/workspaces/shared-with-me").status_code == 401
    for headers, role in [(BOB, "editor"), (CAROL, "viewer")]:
        shared = client.get("/api/workspaces/shared-with-me", headers=headers).json()["workspaces"]
        assert shared == [{"workspace_id": WS, "title": "Field notes", "owner_user_id": OWNER_ID,
                           "owner_name": "Workspace Owner", "role": role, "link_access": "invited_only",
                           "allow_fork_export": role == "editor", "protect_owner_layer": True, "updated_at": 1,
                           "share_token": share["share_token"]}]
    assert client.get("/api/workspaces/shared-with-me", headers=OWNER).json() == {"workspaces": []}


def test_room_real_authorship_and_original_layer_protection(env):
    share = policy(env, protect_owner_layer=True)
    push(env, stroke("owner-original", "original"))
    with ExitStack() as stack:
        host = room(env, share, stack, "host", OWNER)
        guest = room(env, share, stack, "writer", BOB)
        initial(host)
        initial(guest)
        for action in ("delete", "put"):
            send(guest, stroke("owner-original", "collab:" + BOB_ID, timestamp=40, action=action))
            assert events(guest, "error")["code"] == "OWNER_LAYER_PROTECTED"
            ping(host)

        new = stroke("collab-ink", "original", timestamp=45, authorUserId=OWNER_ID, authorName="Forged")
        send(guest, new)
        assert events(guest, "op")["op"]["collection"] == "documents"
        assert events(guest, "op-ack")["opId"] == new["opId"]
        update = events(host, "op")["op"]
        assert update["collection"] == "documents"
        collab_layer = next(layer for layer in update["value"]["layers"] if layer["id"] == "collab:" + BOB_ID)
        assert collab_layer["visibility"] == "shared" and collab_layer["ownerUserId"] == BOB_ID
        ink = events(host, "op")["op"]
        assert ink["entityId"] == "collab-ink" and ink["value"]["layerId"] == collab_layer["id"]
        assert (ink["authorUserId"], ink["authorName"]) == (BOB_ID, "Bob Chen")
        assert (ink["value"]["authorUserId"], ink["value"]["authorName"]) == (BOB_ID, "Bob Chen")
        send(guest, stroke("collab-ink", timestamp=50, action="delete"))
        assert events(guest, "op-ack") and events(host, "op")["op"]["action"] == "delete"

    saved = next(op for op in pull(env) if op["opId"] == new["opId"])
    assert saved["authorUserId"] == BOB_ID and saved["authorName"] == "Bob Chen"
    assert len([op for op in pull(env) if op["entityId"] == "owner-original"]) == 1


def read_share_bundle(env, share, headers=None):
    base = share_api(share) + "/bundle"
    manifest = env.client.get(base + "?encoding=identity", headers=headers).json()
    outputs = []
    for digest in manifest["snapshotChunks"] + manifest["opChunks"]:
        response = env.client.get(base + f"/chunk/{digest}?encoding=identity", headers=headers)
        assert response.status_code == 200, response.text
        outputs.append(response.content)
    return b"".join(outputs), manifest


def test_private_layers_only_reach_their_author_across_reads_and_rooms(env):
    client = env.client
    share = policy(env)
    invite(env)
    invite(env, CAROL_PHONE)
    add_private_layer(env)
    push(env, stroke("private-old", "bob-draft", text="bob-only-text"), headers=BOB)
    secret_media = upload(env, b"private drawing attachment", headers=BOB)
    push(env, operation("images", "bob-private-image", timestamp=25,
                        value={"layerId": "bob-draft", "blobSha256": secret_media}), headers=BOB)
    media_url = share_api(share) + f"/blobs/{secret_media}"
    assert client.get(media_url, headers=BOB).content == b"private drawing attachment"
    assert client.get(media_url, headers=OWNER).status_code == 404
    assert client.get(media_url, headers=CAROL).status_code == 404

    with ExitStack() as stack:
        host = room(env, share, stack, "host", OWNER)
        other = room(env, share, stack, "observer", CAROL)
        bob = room(env, share, stack, "author", BOB)
        bob_device = room(env, share, stack, "other-device", BOB)
        for socket in (host, other):
            assert "private-old" not in json.dumps(initial(socket)[1])
        for socket in (bob, bob_device):
            assert "private-old" in json.dumps(initial(socket)[1])
        send(host, stroke("private-old", timestamp=50, action="delete"))
        assert events(host, "error")["code"] == "PRIVATE_LAYER_FORBIDDEN"

        op = stroke("private-live", "bob-draft", timestamp=80, text="bob-only-live")
        send(bob, op)
        assert events(bob, "op-ack")["opId"] == op["opId"]
        assert events(bob_device, "op")["op"]["entityId"] == "private-live"
        ping(host)
        ping(other)

    for headers in (OWNER, BOB, CAROL):
        allowed = headers == BOB
        assert ("private-live" in json.dumps(pull(env, headers))) is allowed
        for endpoint in (SNAPSHOT, SNAPSHOT + "/stream", share_api(share) + "/bootstrap"):
            response = client.get(endpoint, headers=headers)
            assert response.status_code == 200, response.text
            assert ("private-live" in response.text) is allowed
        bundle, manifest = read_share_bundle(env, share, headers)
        assert (b"private-live" in bundle) is allowed
        if headers == BOB:
            bob_chunk = manifest["snapshotChunks"][0]
    denied = client.get(share_api(share) + f"/bundle/chunk/{bob_chunk}", headers=OWNER)
    assert denied.status_code == 404
    assert "bob-draft" not in client.get("/api/documents", headers=OWNER).text
    private = client.post(OPS, headers=CAROL, json={"operations": [stroke("spoof", "bob-draft")]})
    assert private.status_code == 403 and private.json()["code"] == "PRIVATE_LAYER_FORBIDDEN"


def test_embedded_private_checkpoint_never_passes_through_raw_gzip(env):
    client = env.client
    share = policy(env)
    invite(env)
    cursor = env.db.read_cursor_window(OWNER_ID)["headCursor"]
    checkpoint = {"cursor": cursor, "layers": [layer("legacy-private", BOB_ID, private=True)],
                  "strokes": [{"id": "legacy-secret", "layerId": "legacy-private", "text": "hidden"}]}
    env.db.put_workspace_snapshot(OWNER_ID, WS, "embedded-private", 700, checkpoint,
                                  kind="bundle", label="", summary=None)
    assert client.get(SNAPSHOT + "?mode=meta", headers=OWNER).json()["snapshot_available"] is False
    for headers, allowed in ((OWNER, False), (BOB, True)):
        response = client.get(SNAPSHOT + "?mode=snapshot&encoding=gzip", headers=headers)
        assert response.status_code == 200 and ("legacy-secret" in response.text) is allowed
        response = client.get(SNAPSHOT + "/snapshots/embedded-private/download", headers=headers)
        assert response.status_code == 200 and (b"legacy-secret" in gzip.decompress(response.content)) is allowed
        response = client.get(f"/api/snapshots/embedded-private?workspaceId={WS}", headers=headers)
        assert response.status_code == 200 and ("legacy-secret" in response.text) is allowed
    assert "legacy-secret" not in read_share_bundle(env, share, OWNER)[0].decode()


def upload(env, data, headers=OWNER):
    digest = hashlib.sha256(data).hexdigest()
    response = env.client.put(f"/api/blobs/{digest}", headers=headers, content=data)
    assert response.status_code == 200, response.text
    return digest


def test_fork_permission_quota_dedup_private_filter_and_original_purge(env):
    client = env.client
    public = upload(env, b"source pdf")
    push(env, root_document(2, layer("original", OWNER_ID), sourceSha256=public))
    share = policy(env, "auth_view")
    path = ROOT + "/fork"
    token_header = {"X-InkOS-Share-Token": share["share_token"]}
    assert client.post(path, headers=token_header).status_code == 401
    rejected = client.post(path, headers={**BOB, **token_header})
    assert rejected.status_code == 403 and rejected.json()["code"] == "FORK_EXPORT_DISABLED"
    export = client.get(f"/api/blobs/{public}/url?purpose=export", headers={**BOB, **token_header})
    assert export.status_code == 403 and export.json()["code"] == "FORK_EXPORT_DISABLED"

    invite(env, CAROL_PHONE)
    private = upload(env, b"secret draft-only media", headers=CAROL)
    add_private_layer(env, "carol-draft", headers=CAROL, owner=CAROL_ID)
    push(env, root_document(12, layer("original", OWNER_ID), sourceSha256=public))
    push(env, operation("images", "carol-private-image", timestamp=13,
                        value={"layerId": "carol-draft", "blobSha256": private}), headers=CAROL)
    push(env, stroke("public-ink", "original", timestamp=14, text="Preserved public ink"))
    share = policy(env, "auth_view", allow_fork_export=True, password="copy-fixture")
    body = {"share_token": share["share_token"], "title": "My copy", "password": "copy-fixture"}
    assert client.post(path, headers=BOB, json={**body, "password": "wrong"}).status_code == 401
    env.records["bob"].update(storage_quota_bytes=10, dailyos_used_bytes=2)
    env.app.state.access_guard.invalidate(BOB_ID)
    denied = client.post(path, headers=BOB, json=body)
    assert denied.status_code == 413 and denied.json() == {"code": "QUOTA_EXCEEDED", "detail": "Cloud storage quota exceeded",
                                                          "used_bytes": 2, "quota_bytes": 10, "incoming_bytes": 10}
    env.records["bob"].update(role="owner", storage_quota_bytes=0)
    env.app.state.access_guard.invalidate(BOB_ID)

    def files():
        return {file for file in env.storage.root.rglob("*") if file.is_file()}

    before = files()
    response = client.post(path, headers=BOB, json=body)
    assert response.status_code == 201, response.text
    copy = response.json()
    new_id = copy["workspace_id"]
    assert new_id != WS and copy["source_workspace_id"] == WS and copy["title"] == "My copy"
    assert copy["copied_blob_count"] == 1 and copy["charged_bytes"] == 10 and files() == before
    assert env.db.existing_blobs(BOB_ID, [public, private]) == {public}
    assert env.db.owner_used_bytes(BOB_ID) == 10
    new_ops = client.get(OPS, headers=BOB, params={"workspaceId": new_id}).text
    assert "Preserved public ink" in new_ops and "public-ink" not in new_ops and "carol-draft" not in new_ops
    assert client.get(f"/api/sync/workspace/{new_id}", headers=BOB).status_code == 200
    with env.db.transaction() as run:
        assert run("SELECT 1 FROM workspace_blobs WHERE owner = ? AND workspace_id = ? AND sha256 = ?",
                   (BOB_ID, new_id, public)).fetchone()

    push(env, root_document(30, layer("original", OWNER_ID), sourceSha256=public, trashedAt=int(time.time()) * 1000))
    purged = client.post("/api/trash/purge", headers=OWNER, json={"all": True})
    assert purged.status_code == 200 and purged.json()["purged_workspace_ids"] == [WS]
    result = env.app.state.run_media_gc(now=int(time.time()) + 2 * 86400)
    assert public not in result["deleted_blobs"] and env.storage.get_bytes(blob_key(public)) == b"source pdf"
    assert client.get(f"/api/blobs/{public}", headers=BOB).content == b"source pdf"


@pytest.mark.parametrize("stroke_policy", ["keep", "remove"])
def test_member_removal_disposition_and_detached_owner_only_export(env, stroke_policy):
    client = env.client
    share = policy(env, "invited_only")
    invite(env)
    add_private_layer(env)
    push(env, stroke("bob-secret", "bob-draft", timestamp=20), stroke("bob-public", "original", timestamp=21), headers=BOB)
    push(env, stroke("owner-public", "original", timestamp=22))
    remove_path = ROOT + "/members/" + BOB_ID
    assert client.delete(remove_path + "?stroke_policy=invalid", headers=OWNER).status_code == 422
    assert client.delete(remove_path, headers=BOB).status_code == 403
    with ExitStack() as stack:
        other = room(env, share, stack, "removed", BOB)
        initial(other)
        result = client.delete(remove_path, headers=OWNER,
                               params={"stroke_policy": stroke_policy} if stroke_policy == "remove" else {}).json()
        closed = other.receive_json()
        assert closed["type"] == "room-closed"
        with pytest.raises(WebSocketDisconnect):
            other.receive_json()
    assert result["removed"] and result["user_id"] == BOB_ID and result["stroke_policy"] == stroke_policy
    assert result["removed_stroke_count"] == (stroke_policy == "remove")
    assert client.get(share_api(share) + "/bootstrap", headers=BOB).status_code == 403

    ops = pull(env)
    public = [op for op in ops if op["entityId"] == "bob-public"]
    assert public[0]["authorUserId"] == BOB_ID and public[0]["authorName"] == "Bob Chen"
    assert public[-1]["action"] == ("delete" if stroke_policy == "remove" else "put")
    assert "bob-secret" not in json.dumps(ops)
    canvas = client.get(SNAPSHOT, headers=OWNER).json()
    assert {ink["id"] for ink in canvas["strokes"]} == ({"owner-public"} if stroke_policy == "remove" else {"owner-public", "bob-public"})

    draft_id = result["detached_private_draft_id"]
    draft = client.get(DRAFTS, headers=BOB).json()["drafts"][0]
    assert draft["id"] == draft_id and draft["detached_reason"] == "member_removed"
    assert (draft["layer_count"], draft["stroke_count"]) == (1, 1)
    assert draft["expires_at"] == draft["created_at"] + SEVEN_DAYS == result["detached_expires_at"]
    export = DRAFTS + f"/{draft_id}/export"
    body = client.post(export, headers=BOB, json={"format": "canvas"}).json()
    assert [entry["id"] for entry in body["layers"]] == ["bob-draft"]
    assert [entry["id"] for entry in body["strokes"]] == ["bob-secret"]
    for headers in (OWNER, CAROL):
        assert client.get(DRAFTS, headers=headers).json() == {"drafts": []}
        assert client.post(export, headers=headers).status_code == 404
    assert client.post(export).status_code == 401
    assert env.app.state.run_media_gc(now=draft["expires_at"] - 1)["detached_drafts_purged"] == 0
    assert env.app.state.run_media_gc(now=draft["expires_at"])["detached_drafts_purged"] == 1
    assert client.post(export, headers=BOB).status_code == 404


@pytest.mark.parametrize("action,reason", [("off", "link_closed"), ("delete", "share_revoked")])
def test_closing_share_detaches_link_participants_and_keeps_explicit_members(env, action, reason):
    share = policy(env)
    invite(env, CAROL_PHONE)
    add_private_layer(env, "carol-draft", headers=CAROL, owner=CAROL_ID)
    with ExitStack() as stack:
        bob = room(env, share, stack, "link-editor", BOB)
        initial(bob)
        send(bob, root_document(21, layer("original", OWNER_ID), layer("bob-draft", BOB_ID, private=True)))
        assert events(bob, "op-ack")
        send(bob, stroke("link-ink", "bob-draft", timestamp=22))
        assert events(bob, "op-ack")
        if action == "off":
            policy(env, "off")
        else:
            assert env.client.delete(f"/api/shares/{share['share_id']}", headers=OWNER).status_code == 200
    draft = env.client.get(DRAFTS, headers=BOB).json()["drafts"][0]
    assert draft["detached_reason"] == reason and draft["stroke_count"] == 1
    assert draft["expires_at"] - draft["created_at"] == SEVEN_DAYS
    assert env.client.get(DRAFTS, headers=CAROL).json() == {"drafts": []}
    assert "carol-draft" in json.dumps(pull(env, CAROL))
    assert "bob-draft" not in json.dumps(pull(env))


def test_collaboration_sql_migration_is_repeatable_on_sqlite():
    migration = Path(__file__).parents[1] / "migrations" / "0003_collab_governance.sql"
    with sqlite3.connect(":memory:") as connection:
        for _ in range(2):
            connection.executescript(migration.read_text(encoding="utf-8"))
        names = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        assert {"workspace_share_policies", "detached_private_drafts"} <= names


def test_account_purge_repairs_shared_head_for_surviving_collaborators(env):
    def write(user, timestamp):
        op = operation("strokes", "shared-ink", document_id=WS, timestamp=timestamp)
        return env.db.append_operations(user, [op], prepare=lambda *_: (user, "sync", None, None, None, "shared", WS))[0]

    winner = write(OWNER_ID, 20)
    retired = write(BOB_ID, 30)
    latest = write(CAROL_ID, 10)

    assert env.db.purge_inkos(BOB_ID)["purged"]

    with env.db.transaction() as run:
        assert run("SELECT 1 FROM operations WHERE cursor = ?", (retired,)).fetchone() is None
        assert run("SELECT 1 FROM retired_operation_cursors WHERE cursor = ?", (retired,)).fetchone()
        head = env.db.entity_history(run, OWNER_ID, "strokes", "shared-ink", WS, document_id=WS)
    assert (head["cursor"], head["winner_author"]) == (winner, OWNER_ID)
    assert (head["latest_cursor"], head["latest_author"]) == (latest, CAROL_ID)
