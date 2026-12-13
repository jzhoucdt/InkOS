import gzip
import hashlib
import json
import time

from fastapi.testclient import TestClient

from server.app.db import Database
from server.app.main import create_app
from server.app.snapshot_store import (
    acquire_snapshot_lease, release_snapshot_lease, safe_cursor, snapshot_document,
)
from server.app.storage import LocalDiskStorage, PresignedDownload


def operation(entity, collection="notes"):
    return {
        "entityId": entity, "documentId": "ws", "collection": collection,
        "timestamp": 1, "opId": entity, "action": "put", "value": {"id": entity},
    }


def trigger(db):
    with db.transaction() as run:
        return run("SELECT * FROM snapshot_triggers WHERE doc_id = ?", (snapshot_document("a", "ws"),)).fetchone()


def test_persistent_trigger_and_expired_lease_fencing(tmp_path):
    url = f"sqlite:///{tmp_path / 'db.sqlite'}"
    first = Database(url)
    first.initialize()
    document = snapshot_document("a", "ws")
    assert document != snapshot_document("b", "ws")
    assert first.append_operations("a", [operation("ws", "documents"), operation("n"), operation("n")]) == [1, 2, 2]
    assert first.append_operations("a", [operation("m")]) == [3]
    with first.transaction(write=True) as run:
        token = acquire_snapshot_lease(run, document)
    first.close()
    second = Database(url)
    second.initialize()
    try:
        assert trigger(second)["ops_since_snapshot"] == 2
        with second.transaction(write=True) as run:
            assert acquire_snapshot_lease(run, document) is None
            run("UPDATE snapshot_triggers SET locked_until = 0")
            replacement = acquire_snapshot_lease(run, document)
            assert replacement and replacement != token
            release_snapshot_lease(run, document, token)
        assert trigger(second)["locked_by"] == replacement
    finally:
        second.close()


def test_gap_is_bounded_and_bundle_does_not_include_future_changes(tmp_path):
    db = Database(f"sqlite:///{tmp_path / 'db.sqlite'}")
    with TestClient(create_app(db, require_auth=True, resolve_bearer=lambda token: token)) as client:
        db.append_operations("a", [operation("ws", "documents"), operation("first")])
        db.append_operations("b", [operation("unrelated")])
        db.append_operations("a", [operation("hole"), operation("last")])
        with db.transaction(write=True) as run:
            missing = tuple(run("SELECT * FROM operations WHERE cursor = 4").fetchone())
            run("DELETE FROM operations WHERE cursor = 4")
            calls = []

            def traced(sql, params, **kwargs):
                calls.append((sql, params))
                return run(sql, params, **kwargs)

            assert safe_cursor(traced, 2, 5) == 3
            assert len(calls) == 1 and calls[0][1] == (2, 5)
            assert "cursor > ? AND cursor <= ?" in calls[0][0]

        client.headers["Authorization"] = "Bearer a"
        url = "/api/sync/workspace/ws?mode=meta"
        assert client.get(url).json() == {"snapshot_available": False, "head_cursor": 5}
        deadline = time.monotonic() + 5
        while db._bundle_inflight and time.monotonic() < deadline:
            time.sleep(0.01)
        meta = client.get(url).json()
        assert meta["snapshot_cursor"] == trigger(db)["last_safe_cursor"] == 3
        assert meta["head_cursor"] == 5 and meta["ops_namespace"] == "personal"
        assert meta["storage_backend"] == "local"
        response = client.get(meta["download_url"])
        assert response.status_code == 200 and len(response.content) == meta["size"]
        raw = gzip.decompress(response.content)
        assert hashlib.sha256(raw).hexdigest() == meta["checksum_sha256"]
        assert json.loads(raw)["notes"] == [{"id": "first"}]
        assert client.get(meta["download_url"], headers={"Authorization": "Bearer b"}).status_code == 404
        with db.transaction(write=True) as run:
            run("INSERT INTO operations VALUES (?, ?, ?, ?)", missing)
        db._refresh_workspace_bundle(("a", "ws"), None, False)
        assert trigger(db)["last_safe_cursor"] == 5
        assert trigger(db)["ops_since_snapshot"] == 0
        assert client.get(url).json()["snapshot_cursor"] == 5
        payload = client.get("/api/sync/workspace/ws?mode=snapshot").json()["snapshot"]["payload"]
        assert {n["id"] for n in payload["notes"]} == {"first", "hole", "last"}


class DirectStorage(LocalDiskStorage):
    backend = "remote"

    def presign_download(self, key, ttl=1800, **kwargs):
        return PresignedDownload(f"https://storage.example/{key}", time.time() + ttl)


def test_object_metadata_and_delayed_prune(tmp_path, monkeypatch):
    monkeypatch.setattr("server.app.db.AUTO_SNAPSHOT_MAX_COUNT", 1)
    db = Database(f"sqlite:///{tmp_path / 'db.sqlite'}")
    media = DirectStorage(tmp_path / "blob", tmp_path / "objects")
    with TestClient(create_app(db, media_storage=media)) as client:
        db.append_operations("local", [operation("ws", "documents"), operation("first")])
        db._refresh_workspace_bundle(("local", "ws"), None, False)
        url = "/api/sync/workspace/ws?mode=meta"
        meta = client.get(url).json()
        assert meta["storage_backend"] == "remote"
        assert meta["download_url"].endswith("/personal/2.json.gz")
        assert meta["expires_at"] > time.time()
        db.append_operations("local", [operation("second")])
        db._refresh_workspace_bundle(("local", "ws"), None, False)
        assert [row["id"] for row in db.list_workspace_snapshots("local")] == [
            db.read_workspace_bootstrap("local", "ws")["snapshot"]["id"],
        ]
        with db.transaction() as run:
            old = run("SELECT * FROM snapshots WHERE head_cursor = 2").fetchone()
        assert old["storage_key"] in meta["download_url"]
        assert old["tombstone_at"] is not None
        assert db.gc_snapshots(now=old["tombstone_at"] + 7_199_999) == 0
        assert media.get_bytes(old["storage_key"]) is not None
        assert db.gc_snapshots(now=old["tombstone_at"] + 7_200_000) == 1
        assert media.get_bytes(old["storage_key"]) is None
        assert db.gc_snapshots(delay_seconds=0) == 0
        assert client.get(url).json()["snapshot_cursor"] == 3
