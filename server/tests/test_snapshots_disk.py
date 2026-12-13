import gzip
import hashlib
import json
import sqlite3
import time
from pathlib import Path
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient

from server.app.db import Database
from server.app.main import create_app


@pytest.fixture
def snapshot_api(tmp_path, monkeypatch):
    root = tmp_path / "snapshot-store"
    monkeypatch.setenv("INKOS_SNAPSHOT_DIR", str(root))
    database = Database(f"sqlite:///{tmp_path / 'test.sqlite3'}")
    app = create_app(database, require_auth=False, blob_dir=tmp_path / "blobs")
    with TestClient(app) as client:
        yield client, database, root


def owner_dir(root, owner="local"):
    return root / hashlib.sha256(owner.encode("utf-8")).hexdigest()


def post_snapshot(client, **snapshot):
    response = client.post("/api/snapshots", json=snapshot)
    assert response.is_success, response.text
    return response.json()


def test_workspace_snapshot_operations_are_acknowledged_without_persistence(snapshot_api):
    client, database, _ = snapshot_api

    def operation(op_id, collection):
        return {
            "opId": op_id,
            "documentId": "workspace",
            "collection": collection,
            "entityId": op_id,
            "action": "put",
            "value": {"id": op_id, "text": "sample"},
            "timestamp": 100,
        }

    first = operation("ignored-first", "workspaceSnapshots")
    document = operation("document", "documents")
    middle = operation("ignored-middle", "workspaceSnapshots")
    stroke = operation("stroke", "strokes")
    last = {**operation("ignored-last", "workspaceSnapshots"), "action": "delete", "value": None}

    assert database.append_operations("local", [first]) == [0]
    batch = [first, document, middle, stroke, last]
    saved = client.post("/api/sync/ops", json={"operations": batch})
    assert saved.status_code == 200
    assert saved.json() == {"cursors": [0, 1, 1, 2, 2]}
    retried = client.post("/api/sync/ops", json={"operations": [last, first]})
    assert retried.status_code == 200
    assert retried.json() == {"cursors": [2, 2]}
    assert client.get("/api/sync/ops").json() == {
        "operations": [{**document, "cursor": 1}, {**stroke, "cursor": 2}],
        "cursor": 2,
        "hasMore": False,
    }
    with database.transaction() as run:
        rows = run("SELECT payload FROM operations ORDER BY cursor").fetchall()
        assert [json.loads(row["payload"])["collection"] for row in rows] == ["documents", "strokes"]
        assert [row["kind"] for row in run("SELECT kind FROM metadata").fetchall()] == ["documents"]
        assert run("SELECT cursor FROM sync_sequence WHERE id = 1").fetchone()["cursor"] == 2


def test_snapshot_crud_offloads_payload_and_lists_metadata(snapshot_api):
    client, database, root = snapshot_api
    payload = {"document": {"title": "笔记", "strokes": [None, {"x": 1}]}, "data": "ink" * 400_000}
    snapshot = {
        "id": "named-1",
        "workspaceId": "workspace",
        "kind": "manual",
        "label": "First draft",
        "createdAt": 100,
        "summary": {"strokeCount": 1},
    }
    saved = post_snapshot(client, **snapshot, payload=payload)
    file = owner_dir(root) / "named-1.json.gz"
    assert gzip.decompress(file.read_bytes()).decode("utf-8") == json.dumps(
        payload, separators=(",", ":"), ensure_ascii=False,
    )
    metadata = {**snapshot, "byteSize": file.stat().st_size, "storageBacked": True}
    assert saved == metadata
    with database.transaction() as run:
        row = run("SELECT * FROM snapshots WHERE id = ?", ("named-1",)).fetchone()
        assert row["state"] == "{}"
        assert row["kind"] == "manual"
        assert row["label"] == "First draft"
        assert row["byte_size"] == metadata["byteSize"]
        assert json.loads(row["summary"]) == snapshot["summary"]
        assert Path(row["storage_path"]) == file.relative_to(root)

    assert client.get("/api/snapshots").json() == {"snapshots": [metadata]}
    assert client.get("/api/snapshots", params={"includePayload": True, "docId": "workspace"}).json() == {
        "snapshots": [{**metadata, "payload": payload}],
    }
    assert client.get("/api/snapshots", params={"workspaceId": "other", "docId": "workspace"}).json() == {
        "snapshots": [],
    }
    url = "/api/snapshots/named-1"
    assert client.get(url, params={"workspaceId": "workspace"}).json() == {**metadata, "payload": payload}
    assert client.get(url, params={"workspaceId": "other"}).status_code == 404
    assert client.delete(url, params={"workspaceId": "other"}).status_code == 404
    assert client.delete(url).json() == {"deleted": True, "id": "named-1"}
    assert not file.exists()
    assert client.get(url).status_code == 404
    assert client.delete(url).status_code == 404
    with database.transaction() as run:
        assert run("SELECT id FROM snapshots").fetchall() == []
        assert run("SELECT id FROM snapshot_extras").fetchall() == []


def test_snapshot_defaults_and_same_workspace_upsert(snapshot_api):
    client, _, root = snapshot_api
    before = time.time_ns() // 1_000_000
    original = post_snapshot(client, workspaceId="workspace", payload={"revision": 1})
    after = time.time_ns() // 1_000_000
    snapshot_id = original["id"]
    assert str(UUID(snapshot_id)) == snapshot_id
    assert before <= original["createdAt"] <= after
    assert original["kind"] == "manual"
    assert original["label"] == ""
    assert original["summary"] is None

    updated = post_snapshot(
        client, id=snapshot_id, workspaceId="workspace", label="Second draft", createdAt=0,
        payload={"revision": 2},
    )
    assert updated["label"] == "Second draft"
    assert updated["createdAt"] == 0
    assert client.get("/api/snapshots").json() == {"snapshots": [updated]}
    assert client.get(f"/api/snapshots/{snapshot_id}").json() == {**updated, "payload": {"revision": 2}}
    assert list(owner_dir(root).iterdir()) == [owner_dir(root) / f"{snapshot_id}.json.gz"]


def test_snapshot_routes_require_auth_and_isolate_owners(tmp_path):
    root = tmp_path / "snapshots"
    database = Database("sqlite:///:memory:")
    first, second = uuid4().hex, uuid4().hex
    accounts = {first: "one", second: "two"}
    one = {"Authorization": f"Bearer {first}"}
    two = {"Authorization": f"Bearer {second}"}
    body = {"id": "shared-name", "workspaceId": "workspace", "payload": {"owner": "one"}}
    index_url = "/api/snapshots"
    detail_url = f"{index_url}/shared-name"
    app = create_app(
        database, require_auth=True, resolve_bearer=accounts.get, blob_dir=tmp_path / "blobs", snapshot_dir=root,
    )

    with TestClient(app) as client:
        assert client.get(index_url).status_code == 401
        assert client.post(index_url, json=body).status_code == 401
        assert client.get(detail_url).status_code == 401
        assert client.delete(detail_url).status_code == 401
        assert client.post(index_url, json=body, headers=one).is_success
        assert client.get(index_url, headers=two).json() == {"snapshots": []}
        assert client.get(detail_url, headers=two).status_code == 404
        assert client.delete(detail_url, headers=two).status_code == 404

        second_body = {**body, "payload": {"owner": "two"}}
        assert client.post(index_url, json=second_body, headers=two).is_success
        assert client.get(detail_url, headers=one).json()["payload"] == body["payload"]
        assert client.get(detail_url, headers=two).json()["payload"] == second_body["payload"]
        assert client.delete(detail_url, headers=two).json() == {"deleted": True, "id": "shared-name"}
        assert (owner_dir(root, "one") / "shared-name.json.gz").is_file()
        assert not (owner_dir(root, "two") / "shared-name.json.gz").exists()


@pytest.mark.parametrize("snapshot_id", ["../escape", "a/b", "a\\b", ".", "..", "bad\0id", "", "a" * 129])
def test_snapshot_post_rejects_unsafe_ids(snapshot_api, snapshot_id):
    client, database, root = snapshot_api
    response = client.post("/api/snapshots", json={"id": snapshot_id, "workspaceId": "workspace", "payload": {}})
    assert response.status_code in {400, 422}
    assert list(root.parent.rglob("*.json.gz")) == []
    with database.transaction() as run:
        assert run("SELECT id FROM snapshots").fetchall() == []


@pytest.mark.parametrize("method", ["GET", "DELETE"])
def test_snapshot_detail_rejects_unsafe_ids(snapshot_api, method):
    client, _, _ = snapshot_api
    for escaped_id in ("a%2Fb", "a%5Cb", "%2E%2E%2Fescape", "bad%00id", "bad%20id"):
        assert client.request(method, f"/api/snapshots/{escaped_id}").status_code in {400, 422}


def test_snapshot_accepts_maximum_length_id(snapshot_api):
    client, _, root = snapshot_api
    snapshot_id = "a" * 128
    payload = {"content": "maximum length"}
    post_snapshot(client, id=snapshot_id, workspaceId="workspace", payload=payload)
    assert list(owner_dir(root).iterdir()) == [owner_dir(root) / f"{snapshot_id}.json.gz"]
    url = f"/api/snapshots/{snapshot_id}"
    assert client.get(url).json()["payload"] == payload
    assert client.delete(url).is_success
    assert list(owner_dir(root).iterdir()) == []


def test_snapshot_save_rolls_back_file_replacement(snapshot_api, monkeypatch):
    client, database, root = snapshot_api
    body = {"id": "checkpoint", "workspaceId": "workspace", "kind": "auto"}
    original = {"revision": 1}
    saved = post_snapshot(client, **body, payload=original)

    def fail_prune(*_args):
        raise OSError("Snapshot prune failed")

    monkeypatch.setattr(database, "_prune_snapshots", fail_prune)
    with pytest.raises(OSError, match="Snapshot prune failed"):
        client.post("/api/snapshots", json={**body, "payload": {"revision": 2}})

    assert client.get("/api/snapshots/checkpoint").json() == {**saved, "payload": original}
    assert list(owner_dir(root).iterdir()) == [owner_dir(root) / "checkpoint.json.gz"]


def test_rolling_cap_keeps_newest_nonmanual_and_all_manual_snapshots(snapshot_api):
    client, database, root = snapshot_api
    old_timestamp = time.time_ns() // 1_000_000 - 31 * 24 * 60 * 60 * 1_000
    manual_ids = {f"manual-{index:02}" for index in range(41)}
    for snapshot_id in sorted(manual_ids):
        post_snapshot(
            client, id=snapshot_id, workspaceId="workspace", kind="manual", label=f"Named {snapshot_id}",
            createdAt=old_timestamp - 1, payload={},
        )
    post_snapshot(
        client, id="other-workspace-auto", workspaceId="other", kind="auto", createdAt=old_timestamp, payload={},
    )

    # Matching timestamps exercise the ID tie-breaker for both retained and pruned files.
    for index in [*reversed(range(40)), *range(40, 45)]:
        if index >= 40:
            oldest_file = owner_dir(root) / f"rolling-{index - 40:02}.json.gz"
            assert oldest_file.is_file()
        post_snapshot(
            client, id=f"rolling-{index:02}", workspaceId="workspace", kind="auto" if index % 2 else "safety",
            createdAt=old_timestamp, payload={"version": index},
        )
        if index >= 40:
            assert not oldest_file.exists()

    expected_rolling = [f"rolling-{index:02}" for index in reversed(range(5, 45))]
    items = client.get("/api/snapshots", params={"workspaceId": "workspace"}).json()["snapshots"]
    assert [item["id"] for item in items if item["kind"] != "manual"] == expected_rolling
    assert all(item["createdAt"] == old_timestamp for item in items if item["kind"] != "manual")
    assert {item["id"] for item in items if item["kind"] == "manual"} == manual_ids
    expected_ids = manual_ids | set(expected_rolling) | {"other-workspace-auto"}
    assert {file.name for file in owner_dir(root).iterdir()} == {f"{item}.json.gz" for item in expected_ids}
    with database.transaction() as run:
        assert {row["id"] for row in run("SELECT id FROM snapshots").fetchall()} == expected_ids


def test_pre_migration_snapshot_is_readable_in_both_apis(tmp_path, monkeypatch):
    monkeypatch.delenv("INKOS_SNAPSHOT_DIR", raising=False)
    path = tmp_path / "legacy.sqlite3"
    state = {"document": {"id": "workspace"}}
    extras = {"layoutPreset": None}
    with sqlite3.connect(path) as connection:
        connection.execute("""CREATE TABLE snapshots (
            owner TEXT NOT NULL, doc_id TEXT NOT NULL, id TEXT NOT NULL,
            created_at BIGINT NOT NULL, state TEXT NOT NULL, PRIMARY KEY (owner, doc_id, id)
        )""")
        connection.execute("""CREATE TABLE snapshot_extras (
            owner TEXT NOT NULL, doc_id TEXT NOT NULL, id TEXT NOT NULL,
            payload TEXT NOT NULL, PRIMARY KEY (owner, doc_id, id)
        )""")
        connection.execute(
            "INSERT INTO snapshots VALUES (?, ?, ?, ?, ?)", ("local", "workspace", "auto-old", 0, json.dumps(state)),
        )
        connection.execute(
            "INSERT INTO snapshot_extras VALUES (?, ?, ?, ?)", ("local", "workspace", "auto-old", json.dumps(extras)),
        )

    database = Database(f"sqlite:///{path}")
    app = create_app(database, require_auth=False, blob_dir=tmp_path / "blobs")
    with TestClient(app) as client:
        metadata = {
            "id": "auto-old", "workspaceId": "workspace", "kind": "auto", "label": "", "createdAt": 0,
            "summary": None, "byteSize": 0, "storageBacked": False,
        }
        assert client.get("/api/snapshots").json() == {"snapshots": [metadata]}
        assert client.get("/api/snapshots/auto-old").json() == {**metadata, "payload": state}
        assert client.get("/api/documents/workspace/snapshots").json() == {
            "snapshots": [{"id": "auto-old", "createdAt": 0, "state": state, **extras}],
        }
        with database.transaction() as run:
            row = run("SELECT state, storage_path FROM snapshots WHERE id = ?", ("auto-old",)).fetchone()
            assert row["storage_path"] is None
            assert json.loads(row["state"]) == state

        post_snapshot(client, id="new", workspaceId="workspace", payload=state)
        assert (owner_dir(tmp_path / "snapshots") / "new.json.gz").is_file()
        assert client.delete("/api/snapshots/auto-old").json() == {"deleted": True, "id": "auto-old"}
        with database.transaction() as run:
            assert run("SELECT id FROM snapshot_extras").fetchall() == []


def test_document_snapshot_routes_offload_state_and_prune_extras(snapshot_api):
    client, database, root = snapshot_api
    url = "/api/documents/workspace/snapshots"
    manual = {"id": "named", "createdAt": 0, "state": {"strokes": []}, "label": "Keep"}
    assert client.post(url, json=manual).json() == manual
    autos = []
    for index in range(45):
        snapshot = {
            "id": f"auto-{index:02}", "createdAt": index + 1, "state": {"strokes": [index]},
            "layoutPreset": None,
        }
        response = client.post(url, json=snapshot)
        assert response.status_code == 201
        assert response.json() == snapshot
        autos.append(snapshot)

    assert client.post(url, json={**autos[-1], "state": {}, "layoutPreset": "grid"}).json() == autos[-1]
    kept = [*reversed(autos[5:]), manual]
    assert client.get(url).json() == {"snapshots": kept}
    expected_ids = {snapshot["id"] for snapshot in kept}
    with database.transaction() as run:
        rows = run("SELECT id, kind, state FROM snapshots").fetchall()
        assert {(row["id"], row["kind"], row["state"]) for row in rows} == {
            (snapshot_id, "auto" if snapshot_id.startswith("auto-") else "manual", "{}")
            for snapshot_id in expected_ids
        }
        assert {row["id"] for row in run("SELECT id FROM snapshot_extras").fetchall()} == expected_ids

    assert {file.name for file in owner_dir(root).iterdir()} == {f"{item}.json.gz" for item in expected_ids}
    with gzip.open(owner_dir(root) / "auto-44.json.gz", "rt", encoding="utf-8") as file:
        assert json.load(file)["state"] == autos[-1]["state"]
