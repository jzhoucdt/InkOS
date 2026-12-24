import hashlib
import json
import sqlite3
import time
from unittest.mock import Mock

from fastapi import FastAPI, Header
from fastapi.testclient import TestClient
import pytest

from server.app.api.acl import has_dailyos_profiles, register_acl_routes
from server.app.db import Database
from server.app.main import create_app
from server.app.services.sync_service import ConflictError, SyncService
from server.app.services.acl_service import PermissionDeniedError, TreeAclService, UserIdentity


@pytest.fixture
def acl_db(tmp_path):
    db = Database(f"sqlite:///{tmp_path / 'acl.sqlite3'}")
    db.initialize()
    try:
        yield db
    finally:
        db.close()


@pytest.fixture
def acl_client(acl_db):
    def principal(user: str = Header(default="alice")):
        return user

    app = FastAPI()
    register_acl_routes(app, acl_db, TreeAclService(acl_db), principal)
    with TestClient(app) as client:
        yield client


def test_tree_grant_order_cutoff_group_public_and_expiry(acl_db, monkeypatch):
    db = acl_db
    acl = TreeAclService(db)
    root = db.upsert_acl_node("workspace", "study", owner="alice")
    folder = db.upsert_acl_node("folder", "section", root["id"])
    leaf = db.upsert_acl_node("document", "notes", folder["id"])
    db.upsert_acl_entry(root["id"], "students", "group", "editor")
    actor = UserIdentity("bob")

    def role():
        return acl.resolve_effective_role("bob", "document", "notes")

    assert role() is None
    db.add_group_member("students", "bob")
    assert role() == "editor"
    acl.assert_can_write(actor, "document", "notes")
    with pytest.raises(PermissionDeniedError):
        acl.assert_can_admin(actor, "document", "notes")
    now = int(time.time())
    db.upsert_acl_entry(leaf["id"], "bob", "user", "viewer", expires_at=now + 10)
    assert role() == "viewer"
    with pytest.raises(PermissionDeniedError):
        acl.assert_can_write(actor, "document", "notes")
    monkeypatch.setattr(time, "time", lambda: now + 10)
    assert role() == "editor"
    db.upsert_acl_node("folder", "section", root["id"], inherit=False)
    assert role() is None
    db.upsert_acl_entry(folder["id"], "all", "public", "commenter")
    assert role() == "commenter"
    db.upsert_acl_entry(leaf["id"], "bob", "user", "admin")
    assert role() == "admin"
    db.delete_acl_entry(leaf["id"], "bob")
    assert role() == "commenter"
    with pytest.raises(ValueError):
        db.upsert_acl_node("workspace", "study", leaf["id"])


def test_acl_partial_descendants_are_filtered_even_with_candidates(acl_client, acl_db):
    db = acl_db
    root = db.upsert_acl_node("workspace", "study", owner="alice")
    db.upsert_acl_entry(root["id"], "bob", "user", "viewer")
    hidden = db.upsert_acl_node("folder", "private", root["id"], inherit=False)
    visible = db.upsert_acl_node("canvas", "public", hidden["id"])
    db.upsert_acl_entry(visible["id"], "bob", "user", "commenter")
    other = db.upsert_acl_node("document", "unrelated", owner="bob")
    route = "/api/acl/workspaces/study/accessible-nodes"
    for params in ({}, {"candidates": ",".join([hidden["id"], visible["id"], other["id"]])}):
        response = acl_client.get(route, headers={"user": "bob"}, params=params)
        assert response.status_code == 200
        assert response.json() == {
            "workspaceId": "study", "effectiveRole": "viewer", "isPartial": True,
            "allowedNodeIds": [visible["id"]],
            "nodes": [{"nodeId": visible["id"], "resKind": "canvas", "resId": "public", "role": "commenter"}],
        }
        assert hidden["id"] not in response.text and "private" not in response.text
    assert acl_client.get(route, headers={"user": "eve"}).status_code == 403


def test_acl_node_admin_and_inheritance(acl_client):
    root = "/api/acl/nodes/workspace/study"
    child = "/api/acl/nodes/document/notes"
    grant = {"principalId": "bob", "principalKind": "user", "role": "editor"}
    workspace = acl_client.post(root + "/entries", json=grant).json()
    assert workspace["permanentUrl"] == "/w/study"
    body = {"inherit": True, "parentResKind": "workspace", "parentResId": "study"}
    node = acl_client.put(child + "/inherit", json=body).json()
    assert node["parentId"] == workspace["nodeId"]
    assert node["permanentUrl"] == "/n/" + node["nodeId"]
    bob = {"user": "bob"}
    assert acl_client.get(child, headers=bob).json()["effectiveRole"] == "editor"
    assert acl_client.post(child + "/entries", headers=bob, json=grant).status_code == 403
    assert acl_client.put(child + "/inherit", json={"inherit": False}).json()["isOverridden"]
    assert acl_client.get(child, headers=bob).status_code == 403
    acl_client.post(child + "/entries", json={**grant, "role": "viewer"})
    assert acl_client.get(child, headers=bob).json()["effectiveRole"] == "viewer"
    acl_client.put(child + "/inherit", json={"inherit": True, "clearOverrides": True})
    assert acl_client.get(child, headers=bob).json()["effectiveRole"] == "editor"
    assert acl_client.delete(root + "/entries/bob").status_code == 200
    assert acl_client.get(child, headers=bob).status_code == 403


def test_acl_links_stable_update_expiry_and_revocation(acl_client):
    path = "/api/acl/nodes/workspace/study"
    endpoint = path + "/link"
    node = acl_client.put(endpoint, json={"enabled": True}).json()
    token = node["permanentLink"]["token"]
    resolve = "/api/acl/links/" + token
    assert acl_client.get(resolve).json() == {
        "token": token, "nodeId": node["nodeId"], "resKind": "workspace", "resId": "study",
        "role": "viewer", "permanentUrl": "/w/study", "expiresAt": None,
    }
    assert acl_client.put(endpoint, json={"enabled": True, "role": "admin"}).status_code == 422
    acl_client.put(endpoint, json={"enabled": True, "role": "editor"})
    assert acl_client.get(resolve).json()["role"] == "editor"
    assert acl_client.put(endpoint, json={"enabled": False}).json()["permanentLink"] is None
    assert acl_client.get(resolve).status_code == 404
    new = acl_client.put(endpoint, json={"enabled": True}).json()["permanentLink"]["token"]
    assert new != token
    acl_client.put(endpoint, json={"enabled": True, "expiresAt": int(time.time()) - 1})
    assert acl_client.get("/api/acl/links/" + new).status_code == 404


def test_acl_link_accepts_canonical_and_legacy_permissions(acl_client):
    endpoint = "/api/acl/nodes/workspace/study/link"
    for invalid in ({}, {"enabled": None, "permission": None}, {"permission": "admin"}):
        assert acl_client.put(endpoint, json=invalid).status_code == 422

    expiry = 4_000_000_000
    response = acl_client.put(endpoint, json={"enabled": True, "role": "commenter", "expiresAt": expiry})
    assert response.status_code == 200
    link = response.json()["permanentLink"]
    assert link["role"] == "commenter" and link["expiresAt"] == expiry
    for permission, role in (("edit", "editor"), ("view", "viewer")):
        response = acl_client.put(endpoint, json={"permission": permission})
        assert response.status_code == 200
        assert response.json()["permanentLink"] == {"token": link["token"], "role": role, "expiresAt": None}
    response = acl_client.put(endpoint, json={"permission": "off"})
    assert response.status_code == 200
    assert response.json()["permanentLink"] is None
    assert acl_client.get("/api/acl/links/" + link["token"]).status_code == 404


def test_acl_grant_defaults_to_user_and_preserves_explicit_kind(acl_client):
    path = "/api/acl/nodes/workspace/study"
    response = acl_client.post(path + "/entries", json={"principalId": "bob", "role": "editor"})
    assert response.status_code == 200
    assert acl_client.get(path, headers={"user": "bob"}).json()["effectiveRole"] == "editor"
    group = {"principalId": "team", "principalKind": "group", "role": "viewer"}
    response = acl_client.post(path + "/entries", json=group)
    assert response.status_code == 200
    entries = {entry["principalId"]: entry for entry in response.json()["entries"]}
    assert entries["bob"]["principalKind"] == "user"
    assert entries["team"]["principalKind"] == "group"
    assert entries["team"]["displayName"] == "team"


def test_acl_entry_display_names_follow_profile_account_and_identity_priority(acl_client, acl_db):
    unknown = "dailyos:0baf9574-3976-4238-a387-084bf863ef50"
    node = acl_db.upsert_acl_node("workspace", "study", owner="alice")
    for principal in ("bob", "carol", "dan", unknown, "local"):
        acl_db.upsert_acl_entry(node["id"], principal, "user", "viewer")
    acl_db.add_account("alice", "Alice", b"", b"")
    acl_db.add_account("bob", "Bob", b"", b"")
    acl_db.add_account("carol", "oidc-carol", b"", b"")
    with acl_db.transaction(write=True) as run:
        run("""INSERT INTO user_identities (id, provider, external_sub, local_user_id, email, phone, created_at)
               VALUES ('1', 'test', 'a', 'alice', 'alice@example.com', NULL, 1),
                      ('2', 'test', 'b', 'carol', 'old@example.com', NULL, 1),
                      ('3', 'test', 'c', 'carol', 'carol@example.com', '123', 2),
                      ('4', 'test', 'd', 'dan', '', '456', 1)""")

    def display_names():
        response = acl_client.get("/api/acl/nodes/workspace/study")
        assert response.status_code == 200
        return {entry["principalId"]: entry["displayName"] for entry in response.json()["entries"]}

    names = display_names()
    assert names == {
        "alice": "Alice", "bob": "Bob", "carol": "carol@example.com", "dan": "456",
        unknown: "用户 0baf9574", "local": "local",
    }
    with acl_db.transaction(write=True) as run:
        run("CREATE TABLE dailyos_profiles (account_id TEXT PRIMARY KEY, nickname TEXT, phone TEXT)")
        run("""INSERT INTO dailyos_profiles (account_id, nickname, phone)
               VALUES ('alice', 'Alice Smith', '111'), ('bob', '  ', '222'), ('carol', NULL, '')""")
    assert display_names() == {**names, "alice": "Alice Smith", "bob": "222"}


@pytest.mark.parametrize("table", [None, "dailyos_profiles"])
def test_acl_postgres_probes_optional_profiles_without_querying_a_missing_table(table):
    run = Mock()
    run.return_value.fetchone.return_value = {"tbl": table}
    assert has_dailyos_profiles(Mock(postgres=True), run) is (table is not None)
    run.assert_called_once_with("SELECT to_regclass('dailyos_profiles') AS tbl")


def test_acl_group_changes_reconcile_inherited_mcp_sessions(acl_db):
    db = acl_db
    folder = db.upsert_acl_node("folder", "class", owner="alice")
    db.upsert_acl_node("workspace", "study", folder["id"])
    db.upsert_acl_entry(folder["id"], "students", "group", "editor")
    db.add_group_member("students", "bob")
    with db.transaction(write=True) as run:
        run("""INSERT INTO mcp_sessions (token_hash, user_id, scope, workspace_id, issued_at)
               VALUES ('digest', 'bob', 'read,write', 'study', 0)""")
    db.upsert_acl_entry(folder["id"], "students", "group", "viewer")
    assert db.get_mcp_session("digest")["scope"] == "read"
    db.remove_group_member("students", "bob")
    assert db.get_mcp_session("digest")["revoked_at"] is not None


def note(number, entity="note", **extra):
    return {
        "opId": f"{entity}-{number}", "documentId": "doc", "collection": "notes", "entityId": entity,
        "action": "put", "timestamp": number, "value": {"id": entity, "content": str(number)}, **extra,
    }


class RecordingHub:
    def __init__(self):
        self.events = []

    def broadcast(self, document, operation, cursor):
        self.events.append((document, operation, cursor))


def test_sync_conflict_rollback_compensation_and_namespaces(acl_db):
    db = acl_db
    db.initialize()
    hub = RecordingHub()
    acl = TreeAclService(db)
    service = SyncService(db, acl, hub)
    alice = UserIdentity("alice")
    bob = UserIdentity("bob")
    doc = db.upsert_acl_node("document", "doc", owner="alice")
    assert service.apply_operation(note(1), alice) == 1
    assert hub.events == [("doc", note(1), 1)]
    root = db.upsert_acl_node("workspace", "study", owner="alice")
    db.upsert_acl_node("document", "doc", root["id"])
    db.upsert_acl_entry(root["id"], "bob", "user", "editor")
    edit = note(2, baseVersion=1, batchId="edits")
    assert service.apply_batch([edit, note(3, "second", batchId="edits")], alice) == [2, 3]
    assert service.apply_operation(edit, alice) == 2
    with db.transaction() as run:
        row = run("SELECT * FROM operations WHERE cursor = 2").fetchone()
        assert (row["owner"], row["ops_namespace"], row["namespace_id"]) == ("alice", "shared", "study")
        assert json.loads(row["previous_value"]) == note(1)["value"]
        assert row["base_version"] == 1
    assert [op["cursor"] for op in db.read_operations("alice", 0, 10, namespace_id="study")[0]] == [1, 2, 3]
    assert [op["cursor"] for op in db.read_operations("bob", 0, 10, namespace_id="study")[0]] == [2, 3]
    prior = len(hub.events)
    with pytest.raises(ConflictError) as caught:
        service.apply_batch([note(4, "pending"), note(5, baseVersion=1)], bob)
    error = caught.value
    assert (error.entity_id, error.your_base, error.current_cursor, error.conflicting_author) == ("note", 1, 2, "alice")
    assert len(hub.events) == prior and not db.read_all_operations("bob")
    assert service.apply_operation(note(6, "second"), bob) == 4
    assert service.revert_batch("edits", alice) == [5]
    assert db.read_all_operations("alice")[-1]["value"] == note(1)["value"]
    assert service.revert_batch("edits", alice) == []
    db.upsert_acl_entry(doc["id"], "bob", "user", "viewer")
    with pytest.raises(PermissionDeniedError):
        service.apply_operation(note(7), bob)


def test_composed_app_reference_token_lifecycle_and_scoped_apply(acl_db):
    db = acl_db
    acl = TreeAclService(db)
    app = create_app(db, acl_service=acl, require_auth=True, room_hub_class=RecordingHub,
                     resolve_bearer=lambda token: token if token in ("alice", "bob") else None)
    assert app.state.sync_service.acl is acl
    root = db.upsert_acl_node("workspace", "study", owner="alice")
    db.upsert_acl_node("document", "doc", root["id"])
    db.upsert_acl_node("document", "other", owner="bob")
    db.upsert_acl_entry(root["id"], "bob", "user", "editor")
    tokens = "/api/mcp/tokens"
    apply = "/api/internal/sync/apply"
    bob = {"Authorization": "Bearer bob"}
    alice = {"Authorization": "Bearer alice"}
    with TestClient(app) as client:
        assert client.post(apply, json=note(1)).status_code == 401
        body = {"workspaceId": "study", "scope": "read,write", "aclCacheTtl": 300}
        issued = client.post(tokens, headers=bob, json=body).json()
        raw = issued["token"]
        auth = {"Authorization": "Bearer " + raw}
        digest = hashlib.sha256(raw.encode()).hexdigest()
        assert issued["tokenHash"] == digest
        assert raw not in client.get(tokens, headers=bob).text
        assert client.get(tokens, headers=alice).json()["tokens"] == []
        assert client.post(apply, headers=auth, json=note(1)).json() == {"cursors": [1]}
        assert client.post(apply, headers=auth, json=note(2, documentId="other")).status_code == 403
        assert client.post(apply, headers=auth, json=note(2, layerId="human")).status_code == 403
        assert client.post(apply, headers=auth, json=note(2, baseVersion=0)).status_code == 409
        assert client.post(apply, headers=auth, json=note(2, baseVersion=1)).status_code == 200
        assert len(app.state.room_hub.events) == 2
        pulled = client.get("/api/sync/ops?workspaceId=study", headers=alice).json()["operations"]
        assert len(pulled) == 2 and "previous_value" not in str(pulled)
        path = "/api/acl/nodes/workspace/study/entries"
        grant = {"principalKind": "user", "principalId": "bob", "role": "viewer"}
        assert client.post(path, headers=alice, json=grant).status_code == 200
        assert db.get_mcp_session(digest)["scope"] == "read"
        assert app.state.verify_mcp_token(raw).scope == "read"
        assert client.post(apply, headers=auth, json=note(3)).status_code == 403
        assert client.delete(path + "/bob", headers=alice).status_code == 200
        assert db.get_mcp_session(digest)["revoked_at"]
        assert client.post(apply, headers=auth, json=note(4)).status_code == 401
        assert client.get(tokens, headers=bob).json() == {"tokens": []}
        own = client.post(tokens, headers=alice, json=body).json()
        endpoint = tokens + "/" + own["tokenHash"]
        assert client.delete(endpoint, headers=bob).status_code == 404
        assert client.delete(endpoint, headers=alice).status_code == 200
        with pytest.raises(PermissionDeniedError):
            app.state.verify_mcp_token(own["token"])


def test_mcp_store_uses_sync_and_publishes_only_after_commit(acl_db, monkeypatch):
    from mcp.ink_store import append_operations, database

    db = acl_db
    monkeypatch.setenv("DATABASE_URL", db.url)
    doc = db.upsert_acl_node("document", "doc", owner="alice")
    acl = TreeAclService(db)
    actor = UserIdentity("alice", via="mcp")
    hub = RecordingHub()
    with database(write=True, actor=actor, acl_service=acl, share_room_hub=hub) as (store, owner):
        append_operations(store, owner, [note(1), note(2)])
        assert not hub.events
    assert len(hub.events) == 2
    with db.transaction() as run:
        row = run("SELECT previous_value, via FROM operations WHERE cursor = 2").fetchone()
        assert json.loads(row["previous_value"]) == note(1)["value"] and row["via"] == "mcp"
    db.upsert_acl_entry(doc["id"], "bob", "user", "viewer")
    with pytest.raises(PermissionDeniedError):
        with database(write=True, actor=UserIdentity("bob", via="mcp"), acl_service=acl) as (store, owner):
            append_operations(store, owner, [note(3)])
    assert not db.read_all_operations("bob")


def test_migrate_legacy_history_and_compensate_as_collaborator(tmp_path):
    path = tmp_path / "legacy.db"
    connection = sqlite3.connect(path)
    with connection:
        connection.execute("""CREATE TABLE operations (cursor BIGINT PRIMARY KEY, owner TEXT NOT NULL,
                            op_id TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE(owner, op_id))""")
        connection.execute("INSERT INTO operations VALUES (1, 'alice', 'note-1', ?)", (json.dumps(note(1)),))
        connection.execute("CREATE TABLE sync_sequence (id INTEGER PRIMARY KEY, cursor BIGINT NOT NULL)")
        connection.execute("INSERT INTO sync_sequence VALUES (1, 1)")
    connection.close()
    db = Database(f"sqlite:///{path}")
    try:
        db.initialize()
        db.initialize()
        root = db.upsert_acl_node("workspace", "study", owner="alice")
        db.upsert_acl_entry(root["id"], "bob", "user", "editor")
        db.upsert_acl_node("document", "doc", root["id"])
        actor = UserIdentity("bob")
        service = SyncService(db, TreeAclService(db))
        with pytest.raises(ConflictError):
            service.apply_operation(note(2, baseVersion=0), actor)
        service.apply_operation(note(2, baseVersion=1, batchId="new"), actor)
        assert service.revert_batch("new", actor) == [3]
        assert db.read_all_operations("bob")[-1]["value"] == note(1)["value"]
        assert len(db.read_all_operations("alice")) == 1
    finally:
        db.close()


def test_token_expiry_and_revocation_between_verification_and_apply(acl_db, monkeypatch):
    db = acl_db
    app = create_app(db, require_auth=False)
    now = int(time.time())
    with TestClient(app) as client:
        token = client.post("/api/mcp/tokens", json={"scope": "write", "expiresAt": now + 60}).json()
        actor = app.state.verify_mcp_token(token["token"])
        with monkeypatch.context() as clock:
            clock.setattr(time, "time", lambda: now + 61)
            with pytest.raises(PermissionDeniedError):
                app.state.verify_mcp_token(token["token"])
            with pytest.raises(PermissionDeniedError):
                app.state.sync_service.apply_operation(note(1), actor)
        assert client.delete("/api/mcp/tokens/" + token["tokenHash"]).status_code == 200
        with pytest.raises(PermissionDeniedError):
            app.state.sync_service.apply_operation(note(1), actor)
        assert not db.read_all_operations("local")


def test_collaborator_commit_reaches_live_room(acl_db):
    db = acl_db
    app = create_app(db, require_auth=True, resolve_bearer={"a": "alice", "b": "bob"}.get)
    alice = {"Authorization": "Bearer a"}
    bob = {"Authorization": "Bearer b"}
    with TestClient(app) as client:
        response = client.put("/api/documents/doc", headers=alice, json={"kind": "board", "title": "Room"})
        assert response.status_code == 200
        node = db.upsert_acl_node("workspace", "doc", owner="alice")
        db.upsert_acl_entry(node["id"], "bob", "user", "editor")
        share = client.post("/api/shares", headers=alice, json={"workspaceId": "doc"}).json()
        with client.websocket_connect("/api/share/" + share["token"] + "/ws") as guest:
            assert guest.receive_json()["type"] == "welcome"
            assert guest.receive_json()["type"] == "presence"
            result = client.post("/api/internal/sync/apply", headers=bob, json=note(2))
            assert result.status_code == 200
            expected_cursor = result.json()["cursors"][0]
            assert guest.receive_json()["op"] == {**note(2), "cursor": expected_cursor}
            room = app.state.room_hub.rooms[share["share"]["id"]]
            assert room.cursor == expected_cursor


def test_http_revert_coalesces_repeated_edits_and_reports_skips(acl_db):
    app = create_app(acl_db, require_auth=True, resolve_bearer={"a": "alice", "b": "bob"}.get)
    auth = {"Authorization": "Bearer a"}
    path = "/api/sync/batches/grading/revert"
    with TestClient(app) as client:
        service = app.state.sync_service
        alice = UserIdentity("alice")
        service.apply_operation(note(1), alice)
        service.apply_batch([
            note(2, batchId="grading", baseVersion=1),
            note(3, batchId="grading", baseVersion=1),
            note(4, "card", batchId="grading", baseVersion=1),
        ], alice)
        service.apply_operation(note(5, "card"), alice)
        assert client.post(path).status_code == 401
        assert client.post(path, headers={"Authorization": "Bearer b"}).json() == {
            "batchId": "grading", "reverted": [], "skipped": [],
        }
        assert client.post(path, headers=auth).json() == {
            "batchId": "grading", "reverted": ["note"],
            "skipped": [{"entityId": "card", "reason": "modified_after_batch"}],
        }
        operations = acl_db.read_all_operations("alice")
        assert len(operations) == 6 and operations[-1]["value"] == note(1)["value"]
        assert operations[-2]["value"] == note(5, "card")["value"]
        assert client.post(path, headers=auth, json={"skipModified": False}).json() == {
            "batchId": "grading", "reverted": ["note", "card"], "skipped": [],
        }
        assert acl_db.read_all_operations("alice")[-1]["action"] == "delete"


def test_reference_token_protects_existing_layers_and_authors_metadata(acl_db):
    app = create_app(acl_db, require_auth=False)
    with TestClient(app) as client:
        token = client.post("/api/mcp/tokens", json={"scope": "read,write"}).json()["token"]
        actor = app.state.verify_mcp_token(token)
        service = app.state.sync_service
        human = UserIdentity("local")
        layers = [{"id": "ink", "locked": False}, {"id": "ai-local", "isAiLayer": True, "locked": False}]
        document = {
            "opId": "layout", "collection": "documents", "documentId": "doc", "entityId": "doc",
            "action": "put", "timestamp": 1, "value": {"id": "doc", "kind": "board", "layers": layers},
        }
        service.apply_batch([document, note(1)], human)
        # A legacy human note without layerId must not become AI-owned via replacement.
        with pytest.raises(PermissionDeniedError):
            service.apply_batch([note(2, "staged"), note(3, value={"id": "note", "layerId": "ai-local"})], actor)
        with pytest.raises(PermissionDeniedError):
            service.apply_operation({**document, "opId": "override", "value": {"id": "doc", "layers": []}}, actor)
        assert len(acl_db.read_all_operations("local")) == 2
        op = note(4, "card", authorUserId="forged", via="gui", baseVersion=2)
        cursor = service.apply_operation(op, actor)
        assert service.apply_operation(op, actor) == cursor
        saved = acl_db.read_all_operations("local")[-1]
        assert saved["value"]["layerId"] == "ai-local"
        assert (saved["authorUserId"], saved["via"], saved["baseVersion"]) == ("local", "mcp", 2)
        assert saved["batchId"].startswith("b_")
        assert "previous_value" not in saved
        layers[1]["locked"] = True
        service.apply_operation({**document, "opId": "lock", "timestamp": 5}, human)
        with pytest.raises(PermissionDeniedError):
            service.revert_batch_detailed(saved["batchId"], actor)
        assert acl_db.read_all_operations("local")[-1]["opId"] == "lock"


def test_shared_metadata_stays_in_workspace_owner_library(acl_db):
    private = {
        "opId": "private", "collection": "documents", "documentId": "doc", "entityId": "doc",
        "action": "put", "timestamp": 1, "value": {"id": "doc", "kind": "board", "title": "Private"},
    }
    acl_db.append_operations("bob", [private])
    root = acl_db.upsert_acl_node("workspace", "study", owner="alice")
    acl_db.upsert_acl_node("document", "doc", root["id"])
    acl_db.upsert_acl_entry(root["id"], "bob", "user", "editor")
    service = SyncService(acl_db, TreeAclService(acl_db))
    shared = {**private["value"], "title": "Shared", "parentWorkspaceId": "study"}
    service.apply_operation({**private, "opId": "shared", "timestamp": 2, "value": shared},
                            UserIdentity("bob", via="mcp", workspace_id="study"))
    with acl_db.transaction() as run:
        assert acl_db.read_workspace_documents(run, "alice", "study")[0]["title"] == "Shared"
        assert acl_db.read_workspace_documents(run, "bob")[0]["title"] == "Private"
        row = run("SELECT owner, previous_value FROM operations WHERE op_id = 'shared'").fetchone()
        assert row["owner"] == "bob" and row["previous_value"] is None
    assert acl_db.documents_version("alice") == acl_db.documents_version("bob") == 1


def test_acl_get_node_lazily_registers_owned_legacy_workspace(acl_db):
    acl_db.append_operations("alice", [{
        "opId": "legacy-ws-1", "collection": "documents", "documentId": "legacy-ws", "entityId": "legacy-ws",
        "action": "put", "timestamp": 1, "value": {"id": "legacy-ws", "kind": "workspace", "title": "Legacy"},
    }])
    app = FastAPI()
    register_acl_routes(app, acl_db, TreeAclService(acl_db), lambda user=Header("alice"): user)
    with TestClient(app) as client:
        # Non-owner cannot trigger lazy registration or see the legacy workspace.
        assert client.get("/api/acl/nodes/workspace/legacy-ws", headers={"user": "bob"}).status_code == 404
        # Unknown workspace still returns 404 even for alice.
        assert client.get("/api/acl/nodes/workspace/missing-ws", headers={"user": "alice"}).status_code == 404
        # Owner GET lazily registers the legacy workspace and returns 200 with permanentUrl.
        res = client.get("/api/acl/nodes/workspace/legacy-ws", headers={"user": "alice"})
        assert res.status_code == 200
        body = res.json()
        assert body["resKind"] == "workspace"
        assert body["resId"] == "legacy-ws"
        assert body["effectiveRole"] == "owner"
        assert body["permanentUrl"] == "/w/legacy-ws"
        # After registration, non-owner gets 403 rather than 404.
        assert client.get("/api/acl/nodes/workspace/legacy-ws", headers={"user": "bob"}).status_code == 403


def _trace_queries(db, monkeypatch):
    queries: list[str] = []
    original_connect = db._connect

    def traced_connect():
        conn = original_connect()
        conn.set_trace_callback(queries.append)
        return conn

    monkeypatch.setattr(db, "_connect", traced_connect)
    return queries


def _stroke_op(index: int, doc_id: str = "doc-1", *, op_prefix: str = "st", layer_id: str | None = None,
               timestamp: int | None = None):
    value = {"id": f"{op_prefix}-{index}", "points": [[index, index], [index + 1, index + 1]]}
    if layer_id is not None:
        value["layerId"] = layer_id
    return {
        "opId": f"{op_prefix}-op-{index}",
        "collection": "strokes",
        "documentId": doc_id,
        "entityId": f"{op_prefix}-{index}",
        "action": "put",
        "timestamp": timestamp if timestamp is not None else 100 + index,
        "value": value,
    }


@pytest.mark.parametrize("with_acl_hierarchy", [False, True])
def test_pull_operations_memoizes_acl_lookups_for_500_strokes(acl_db, monkeypatch, with_acl_hierarchy):
    app = create_app(acl_db, require_auth=True, resolve_bearer={"a": "alice", "b": "bob"}.get)
    alice_headers = {"Authorization": "Bearer a"}
    bob_headers = {"Authorization": "Bearer b"}

    if with_acl_hierarchy:
        ws = acl_db.upsert_acl_node("workspace", "ws-bench", owner="alice")
        folder = acl_db.upsert_acl_node("folder", "folder-bench", ws["id"])
        acl_db.upsert_acl_node("document", "doc-bench", folder["id"])
        acl_db.upsert_acl_entry(ws["id"], "bob", "user", "editor")

    doc_op = {
        "opId": "doc-bench-init",
        "collection": "documents",
        "documentId": "doc-bench",
        "entityId": "doc-bench",
        "action": "put",
        "timestamp": 1,
        "value": {
            "id": "doc-bench",
            "kind": "board",
            "title": "Bench",
            **({"parentWorkspaceId": "ws-bench"} if with_acl_hierarchy else {}),
        },
    }
    strokes = [_stroke_op(i, "doc-bench") for i in range(500)]
    acl_db.append_operations("alice", [doc_op, *strokes])
    with TestClient(app) as client:
        queries = _trace_queries(acl_db, monkeypatch)
        pull = client.get("/api/sync/ops", headers=alice_headers, params={"since": 0, "limit": 1000})
        assert pull.status_code == 200
        assert len(pull.json()["operations"]) == 501

        sql_statements = [q for q in queries if not q.strip().upper().startswith(("BEGIN", "COMMIT", "ROLLBACK", "PRAGMA"))]
        assert len(sql_statements) <= 16, f"Expected <=16 SQL queries, got {len(sql_statements)}: {sql_statements}"
        assert sum("acl_nodes" in q for q in sql_statements) <= 6
        assert sum("acl_entries" in q for q in sql_statements) <= 3

        if with_acl_hierarchy:
            queries.clear()
            bob_pull = client.get(
                "/api/sync/ops", headers=bob_headers, params={"since": 0, "limit": 1000, "workspaceId": "ws-bench"},
            )
            assert bob_pull.status_code == 200
            assert len(bob_pull.json()["operations"]) == 501
            bob_sql = [q for q in queries if not q.strip().upper().startswith(("BEGIN", "COMMIT", "ROLLBACK", "PRAGMA"))]
            assert sum("acl_nodes" in q for q in bob_sql) <= 9
            assert sum("acl_entries" in q for q in bob_sql) <= 5


def test_push_operations_memoizes_acl_owner_and_document_lookups(acl_db, monkeypatch):
    app = create_app(acl_db, require_auth=True, resolve_bearer={"a": "alice", "b": "bob"}.get)
    alice_headers = {"Authorization": "Bearer a"}
    bob_headers = {"Authorization": "Bearer b"}

    ws = acl_db.upsert_acl_node("workspace", "ws-write", owner="alice")
    folder = acl_db.upsert_acl_node("folder", "folder-write", ws["id"])
    acl_db.upsert_acl_node("document", "doc-write", folder["id"])
    acl_db.upsert_acl_entry(ws["id"], "bob", "user", "editor")

    doc_op = {
        "opId": "doc-write-init",
        "collection": "documents",
        "documentId": "doc-write",
        "entityId": "doc-write",
        "action": "put",
        "timestamp": 1,
        "value": {"id": "doc-write", "kind": "board", "title": "Write Bench", "parentWorkspaceId": "ws-write"},
    }
    with TestClient(app) as client:
        assert client.post("/api/sync/ops", headers=alice_headers, json={"operations": [doc_op]}).status_code == 200

        def push_and_count(count: int, prefix: str):
            queries = _trace_queries(acl_db, monkeypatch)
            ops = [_stroke_op(i, "doc-write", op_prefix=prefix, timestamp=1000 + i) for i in range(count)]
            resp = client.post("/api/sync/ops", headers=bob_headers, json={"operations": ops})
            assert resp.status_code == 200
            assert len(resp.json()["cursors"]) == count
            return {
                "acl_nodes": sum("FROM acl_nodes" in q for q in queries),
                "acl_entries": sum("FROM acl_entries" in q for q in queries),
                "workspace_owner": sum("FROM acl_entries e JOIN acl_nodes n" in q for q in queries),
                "entity_history": sum("FROM entity_heads h" in q for q in queries),
            }

        small = push_and_count(20, "small")
        large = push_and_count(500, "large")

    # ACL and workspace_owner lookups stay constant single-digit counts regardless of stroke count.
    assert small["acl_nodes"] == large["acl_nodes"] <= 8
    assert small["acl_entries"] == large["acl_entries"] <= 8
    assert small["workspace_owner"] == large["workspace_owner"] <= 2
    # entity_history runs once per stroke + once for document_at (not twice per stroke).
    assert small["entity_history"] == 21
    assert large["entity_history"] == 501


def test_apply_batch_invalidates_target_and_auth_cache_on_bind_child(acl_db):
    ws = acl_db.upsert_acl_node("workspace", "ws-bind", owner="alice")
    acl_db.upsert_acl_entry(ws["id"], "bob", "user", "editor")
    acl_db.set_workspace_share_policy(
        "alice", "ws-bind", new_id="share-bind", token="tok-bind",
        token_hash=hashlib.sha256(b"tok-bind").hexdigest(),
        changes={"link_access": "auth_edit", "permission": "edit"},
    )
    acl = TreeAclService(acl_db, allow_unregistered=True)
    auth_calls = []
    original_assert_write = acl.assert_can_write

    def spy_assert_write(actor, res_kind, res_id, *, run=None):
        auth_calls.append((res_kind, res_id))
        return original_assert_write(actor, res_kind, res_id, run=run)

    acl.assert_can_write = spy_assert_write
    service = SyncService(acl_db, acl)
    alice = UserIdentity("alice", author_name="Alice")

    # Stroke 1 before attachment (personal), document put triggers bind_child, stroke 2 after attachment (shared).
    batch = [
        _stroke_op(1, "doc-bind", op_prefix="pre", timestamp=10),
        {
            "opId": "attach-doc-bind",
            "collection": "documents",
            "documentId": "doc-bind",
            "entityId": "doc-bind",
            "action": "put",
            "timestamp": 11,
            "value": {"id": "doc-bind", "kind": "board", "title": "Attached", "parentWorkspaceId": "ws-bind"},
        },
        _stroke_op(2, "doc-bind", op_prefix="post", timestamp=12),
    ]
    service.apply_batch(batch, alice)

    # Authorization must be re-checked after bind_child clears target/auth caches.
    assert len(auth_calls) == 2
    with acl_db.transaction() as run:
        rows = {
            row["op_id"]: dict(row)
            for row in run("SELECT op_id, ops_namespace, namespace_id, payload FROM operations").fetchall()
        }
    assert rows["pre-op-1"]["ops_namespace"] == "personal"
    assert rows["attach-doc-bind"]["ops_namespace"] == "shared"
    assert rows["attach-doc-bind"]["namespace_id"] == "ws-bind"
    assert rows["post-op-2"]["ops_namespace"] == "shared"
    assert rows["post-op-2"]["namespace_id"] == "ws-bind"
    assert json.loads(rows["post-op-2"]["payload"]).get("authorUserId") == "alice"


def test_apply_batch_invalidates_document_cache_on_mid_batch_layer_edit(acl_db):
    from server.app.collab_canvas import CanvasRuleError

    ws = acl_db.upsert_acl_node("workspace", "ws-layer", owner="alice")
    acl_db.upsert_acl_node("document", "doc-layer", ws["id"])
    service = SyncService(acl_db, TreeAclService(acl_db))
    alice = UserIdentity("alice")

    # Initial document has only a shared layer.
    service.apply_operation({
        "opId": "doc-layer-v1",
        "collection": "documents",
        "documentId": "doc-layer",
        "entityId": "doc-layer",
        "action": "put",
        "timestamp": 1,
        "value": {
            "id": "doc-layer",
            "kind": "board",
            "parentWorkspaceId": "ws-layer",
            "layers": [{"id": "shared-1", "visibility": "shared"}],
        },
    }, alice)

    # Same batch: stroke 1 warms document_at cache, doc v2 adds a private layer, stroke 2 targets that private layer.
    service.apply_batch([
        _stroke_op(1, "doc-layer", op_prefix="pub", layer_id="shared-1", timestamp=10),
        {
            "opId": "doc-layer-v2",
            "collection": "documents",
            "documentId": "doc-layer",
            "entityId": "doc-layer",
            "action": "put",
            "timestamp": 11,
            "value": {
                "id": "doc-layer",
                "kind": "board",
                "parentWorkspaceId": "ws-layer",
                "layers": [
                    {"id": "shared-1", "visibility": "shared"},
                    {"id": "priv-alice", "visibility": "private", "ownerUserId": "alice"},
                ],
            },
        },
        _stroke_op(2, "doc-layer", op_prefix="priv", layer_id="priv-alice", timestamp=12),
    ], alice)

    with acl_db.transaction() as run:
        rows = {
            row["op_id"]: json.loads(row["payload"])
            for row in run("SELECT op_id, payload FROM operations WHERE op_id IN ('pub-op-1', 'priv-op-2')").fetchall()
        }
    assert "privateOwnerUserId" not in rows["pub-op-1"]
    assert rows["priv-op-2"]["privateOwnerUserId"] == "alice"

    # Changing a layer to private mid-batch must also reject moving an existing public stroke onto it in the same batch.
    with pytest.raises(CanvasRuleError) as exc_info:
        service.apply_batch([
            _stroke_op(3, "doc-layer", op_prefix="pub", layer_id="shared-1", timestamp=20),
            {
                "opId": "doc-layer-v3",
                "collection": "documents",
                "documentId": "doc-layer",
                "entityId": "doc-layer",
                "action": "put",
                "timestamp": 21,
                "value": {
                    "id": "doc-layer",
                    "kind": "board",
                    "parentWorkspaceId": "ws-layer",
                    "layers": [
                        {"id": "shared-1", "visibility": "shared"},
                        {"id": "priv-alice", "visibility": "private", "ownerUserId": "alice"},
                        {"id": "priv-alice-2", "visibility": "private", "ownerUserId": "alice"},
                    ],
                },
            },
            {
                **_stroke_op(1, "doc-layer", op_prefix="pub", layer_id="priv-alice-2", timestamp=22),
                "opId": "move-pub-to-priv",
            },
        ], alice)
    assert exc_info.value.code == "PRIVATE_LAYER_FORBIDDEN"


def test_entity_history_accepts_pre_resolved_workspace_owner_and_acl_cache_bypass(acl_db, monkeypatch):
    ws = acl_db.upsert_acl_node("workspace", "ws-hist", owner="alice")
    acl_db.upsert_acl_node("document", "doc-hist", ws["id"])
    acl = TreeAclService(acl_db)
    service = SyncService(acl_db, acl)
    service.apply_operation({
        "opId": "doc-hist-1",
        "collection": "documents",
        "documentId": "doc-hist",
        "entityId": "doc-hist",
        "action": "put",
        "timestamp": 1,
        "value": {"id": "doc-hist", "kind": "board", "parentWorkspaceId": "ws-hist"},
    }, UserIdentity("alice"))

    queries = _trace_queries(acl_db, monkeypatch)
    with acl_db.transaction(consistent_read=True) as run:
        # TreeAclService._cache must remain bypassed when run is provided.
        assert acl.resolve_effective_role("alice", "document", "doc-hist", run=run) == "owner"
        assert acl._cache == {}

        queries.clear()
        without_owner = acl_db.entity_history(run, "alice", "documents", "doc-hist", "ws-hist", document_id="doc-hist")
        owner_queries_default = sum("FROM acl_entries e JOIN acl_nodes n" in q for q in queries)

        queries.clear()
        with_owner = acl_db.entity_history(
            run, "alice", "documents", "doc-hist", "ws-hist", document_id="doc-hist", workspace_owner="alice",
        )
        owner_queries_cached = sum("FROM acl_entries e JOIN acl_nodes n" in q for q in queries)

    assert without_owner == with_owner
    assert owner_queries_default == 1
    assert owner_queries_cached == 0

