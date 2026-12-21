import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from copy import deepcopy
import hashlib
import re
import time
from types import SimpleNamespace
from urllib.parse import quote
from threading import Barrier

from fastapi.testclient import TestClient
import httpx
import pytest

from server.app.db import Database
from server.app.main import create_app
from server.app.storage import LocalDiskStorage, PresignedUpload, blob_key
from sidecar import ocr_worker


DAY = 86400
MAX_FILE = 100 * 1024**2
QUOTA = 50 * 1024**3
ALICE = {"Authorization": "Bearer alice-token"}
RAW_ALICE = {"Authorization": "Bearer raw-alice-token"}
BOB = {"Authorization": "Bearer bob-token"}
ALICE_ID = "dailyos:alice"
BOB_ID = "dailyos:bob"
INTERNAL = {"X-Internal-Token": "fixture-internal"}
OPS = "/api/sync/ops"
UPLOADS = "/api/blobs/uploads"
SUMMARY = "/api/storage/summary"
PURGE = "/api/trash/purge"
OCR = {"clusterId": "fixture", "imageBase64": "AA=="}
MATH = {"latex": "1+1"}


class ObjectStorage(LocalDiskStorage):
    backend = "fixture-object-storage"

    def presign_upload(self, key, size, content_type, content_md5=None, forbid_overwrite=True, ttl=900):
        assert forbid_overwrite
        return PresignedUpload(key, time.time() + ttl, {
            "Content-MD5": content_md5,
            "x-oss-forbid-overwrite": "true",
        })


def access_record(user, **changes):
    return {
        "id": user,
        "display_name": user,
        "avatar_url": None,
        "role": "user",
        "status": "active",
        "entitlements": {"inkos": True, "dailyos": True, "ocr": True},
        "storage_quota_bytes": QUOTA,
        "dailyos_used_bytes": 0,
        "max_file_bytes": MAX_FILE,
        **changes,
    }


@pytest.fixture
def cloud(tmp_path, monkeypatch):
    monkeypatch.setenv("INKOS_OCR_RATE_LIMIT_PER_MIN", "20")
    monkeypatch.setenv("INKOS_OCR_OWNER_EXEMPT", "true")
    monkeypatch.setenv("INKOS_MEDIA_GC_GRACE_HOURS", "24")
    monkeypatch.setenv("INKOS_TRASH_RETENTION_DAYS", "30")
    monkeypatch.delenv("INKOS_OCR_PREWARM", raising=False)
    monkeypatch.setattr(ocr_worker, "recognize", lambda _: {"text": "recognized"})
    monkeypatch.setattr(ocr_worker, "evaluate_latex_detailed", lambda _: {"exact": "2"})
    records = {user: access_record(user) for user in ("alice", "bob")}
    callers = []

    async def transport(raw_user_id):
        callers.append(raw_user_id)
        return deepcopy(records[raw_user_id])

    clock = SimpleNamespace(now=100.0)
    db = Database(f"sqlite:///{tmp_path / 'cloud.sqlite3'}", snapshot_dir=tmp_path / "snapshots")
    storage = ObjectStorage(tmp_path / "remote")
    app = create_app(
        db, blob_dir=tmp_path / "blobs", media_storage=storage, require_auth=True, ocr_secret="",
        resolve_bearer={"alice-token": ALICE_ID, "raw-alice-token": "alice", "bob-token": BOB_ID}.get,
        access_transport=transport, ocr_clock=lambda: clock.now, internal_service_token=INTERNAL["X-Internal-Token"],
    )

    def update(user="alice", **changes):
        records[user].update(changes)
        app.state.access_guard.invalidate(f"dailyos:{user}")

    with TestClient(app) as client:
        yield SimpleNamespace(
            client=client, db=db, storage=storage, app=app, clock=clock, update=update, callers=callers,
            records=records, gc=app.state.run_media_gc,
        )


def digest(data):
    return hashlib.sha256(data).hexdigest()


def blob_url(sha256):
    return f"/api/blobs/{sha256}"


def upload(cloud, data, headers=ALICE, *, stored=True):
    sha256 = digest(data)
    response = cloud.client.put(blob_url(sha256), headers=headers, content=data)
    assert response.status_code == 200, response.text
    assert response.json() == {"sha256": sha256, "stored": stored}
    return sha256


def operation(collection, entity_id, document_id, **fields):
    return {
        "collection": collection,
        "entityId": entity_id,
        "documentId": document_id,
        "opId": f"{collection}-{entity_id}",
        "action": "put",
        "timestamp": 1000,
        "value": {"id": entity_id, **fields},
    }


def push(cloud, *operations, headers=ALICE):
    response = cloud.client.post(OPS, headers=headers, json={"operations": operations})
    assert response.status_code == 200, response.text
    assert len(response.json()["cursors"]) == len(operations)


def workspace(cloud, workspace_id, *, headers=ALICE, **fields):
    doc = operation("documents", workspace_id, workspace_id, kind="workspace", **fields)
    push(cloud, doc, headers=headers)


def summary(cloud, headers=ALICE):
    response = cloud.client.get(SUMMARY, headers=headers)
    assert response.status_code == 200, response.text
    return response.json()


def evict(cloud, workspace_id, headers=ALICE):
    path = f"/api/workspaces/{quote(workspace_id, safe='')}/evict-cloud"
    response = cloud.client.post(path, headers=headers)
    assert response.status_code == 200, response.text
    return response.json()


def purge(cloud, **params):
    response = cloud.client.post(PURGE, headers=ALICE, json=params)
    assert response.status_code == 200, response.text
    return response.json()


def row(db, sql, params=()):
    with db.transaction() as run:
        return run(sql, params).fetchone()


def blob_row(cloud, sha256):
    return row(cloud.db, "SELECT * FROM blobs WHERE sha256 = ?", (sha256,))


def clear_workspace_index(cloud):
    with cloud.db.transaction(write=True) as run:
        run("DELETE FROM workspace_blobs")


def test_live_blob_index_updates_never_replay_full_operations(cloud, monkeypatch):
    data = b"child document media"
    sha256 = upload(cloud, data)
    workspace(cloud, "parent")
    workspace(cloud, "child")
    push(cloud, operation("images", "child-image", "child", blobId=sha256))
    assert row(cloud.db, "SELECT 1 FROM workspace_blobs WHERE owner = ? AND workspace_id = 'child' AND sha256 = ?",
               (ALICE_ID, sha256))

    def forbid_history(*_args, **_kwargs):
        pytest.fail("a live write path called the full workspace operation-history inventory")

    monkeypatch.setattr(cloud.db, "_reconcile_workspace_blobs", forbid_history)
    monkeypatch.setattr(cloud.db, "_workspace_inventory", forbid_history)
    transaction = cloud.db.transaction

    @contextmanager
    def guarded_transaction(*args, **kwargs):
        with transaction(*args, **kwargs) as run:
            def guarded_run(sql, params=(), **query_options):
                if re.search(r"\bFROM\s+operations\b", sql, flags=re.IGNORECASE):
                    assert not re.search(
                        r"SELECT\s+payload\s*,\s*ops_namespace\s*,\s*namespace_id\s+FROM\s+operations",
                        sql, flags=re.IGNORECASE,
                    ), sql
                return run(sql, params, **query_options)

            guarded_run.supports_streaming = run.supports_streaming
            yield guarded_run

    with monkeypatch.context() as traced:
        traced.setattr(cloud.db, "transaction", guarded_transaction)
        moved_child = operation("documents", "child", "child", kind="document", parentWorkspaceId="parent")
        moved_child["opId"] = "documents-child-moved"
        push(cloud, moved_child)
        parent_ref = row(cloud.db,
                         "SELECT 1 FROM workspace_blobs WHERE owner = ? AND workspace_id = 'parent' AND sha256 = ?",
                         (ALICE_ID, sha256))
        assert parent_ref is not None
        assert row(cloud.db,
                   "SELECT 1 FROM workspace_blobs WHERE owner = ? AND workspace_id = 'child' AND sha256 = ?",
                   (ALICE_ID, sha256)) is None

        payload = {"document": {"sourceSha256": sha256}}
        cloud.db.put_workspace_snapshot(ALICE_ID, "parent", "manual-indexed", 1000, payload,
                                        kind="manual", label="", summary=None)
        cloud.db.put_workspace_snapshot(ALICE_ID, "parent", "manual-indexed", 1001, {"document": {}},
                                        kind="manual", label="", summary=None)
        assert cloud.db.delete_workspace_snapshot(ALICE_ID, "manual-indexed", "parent")


def test_concurrent_uploads_share_one_quota_balance(cloud):
    cloud.update(storage_quota_bytes=4)
    start = Barrier(2)

    def put(data):
        start.wait(timeout=5)
        return cloud.client.put(blob_url(digest(data)), headers=ALICE, content=data)

    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(put, (b"aaaa", b"bbbb")))
    assert sorted(response.status_code for response in responses) == [200, 413]
    rejected = next(response for response in responses if response.status_code == 413)
    assert rejected.json()["code"] == "QUOTA_EXCEEDED"
    assert summary(cloud)["inkos_used_bytes"] == 4


def upload_request(cloud, kind, data, size):
    sha256 = digest(data)
    url = blob_url(sha256)
    if kind == "raw":
        return cloud.client.put(url, headers={**ALICE, "Content-Length": str(size)}, content=data)
    if kind == "upload-url":
        return cloud.client.post("/api/blobs/upload-url", headers=ALICE, json={"sha256": sha256, "size": size})
    if kind == "chunked":
        return cloud.client.post(UPLOADS, headers=ALICE, json={
            "sha256": sha256, "totalSize": size, "chunkSize": 8 * 1024**2,
        })
    return cloud.client.post(f"{url}/{kind}", headers=ALICE, json={"size": size})


@pytest.mark.parametrize("kind", ["raw", "upload-url", "presign-upload", "commit", "chunked"])
def test_file_limit_on_all_upload_starts_and_direct_commit(cloud, kind):
    response = upload_request(cloud, kind, b"test", MAX_FILE + 1)
    assert response.status_code == 413, response.text
    assert response.json() == {
        "code": "FILE_TOO_LARGE", "detail": "File exceeds maximum allowed size",
        "max_file_bytes": MAX_FILE, "file_bytes": MAX_FILE + 1,
    }
    assert cloud.callers == ["alice"]


@pytest.mark.parametrize("kind", ["raw", "upload-url", "presign-upload", "commit", "chunked"])
def test_upload_quota_includes_dailyos_and_inkos_usage(cloud, kind):
    upload(cloud, b"abc")
    cloud.update(dailyos_used_bytes=QUOTA - 5)
    response = upload_request(cloud, kind, b"def", 3)
    assert response.status_code == 413, response.text
    assert response.json() == {
        "code": "QUOTA_EXCEEDED", "detail": "Cloud storage quota exceeded",
        "used_bytes": QUOTA - 2, "quota_bytes": QUOTA, "incoming_bytes": 3,
    }
    assert not cloud.db.existing_blobs(ALICE_ID, [digest(b"def")])


def test_raw_stream_with_no_content_length_enforces_actual_size(cloud):
    cloud.update(max_file_bytes=5)
    data = b"abcdef"
    response = cloud.client.put(blob_url(digest(data)), headers=ALICE, content=iter([data]))
    assert response.status_code == 413, response.text
    assert response.json() == {
        "code": "FILE_TOO_LARGE", "detail": "File exceeds maximum allowed size",
        "max_file_bytes": 5, "file_bytes": len(data),
    }
    assert blob_row(cloud, digest(data)) is None


def test_quota_breach_invalidates_access_cache(cloud):
    cloud.update(storage_quota_bytes=4)
    upload(cloud, b"abcd")
    data = b"x"
    response = upload_request(cloud, "raw", data, len(data))
    assert response.status_code == 413
    assert response.json()["code"] == "QUOTA_EXCEEDED"
    cloud.records["alice"]["storage_quota_bytes"] = 5
    upload(cloud, data)
    assert summary(cloud)["used_bytes"] == 5


def test_reupload_owned_content_when_over_quota(cloud):
    data = b"persistent file"
    sha256 = upload(cloud, data)
    cloud.update(dailyos_used_bytes=QUOTA)
    assert upload(cloud, data, stored=False) == sha256
    for kind in ("upload-url", "presign-upload"):
        response = upload_request(cloud, kind, data, len(data))
        assert response.status_code == 200, response.text
        assert response.json() == {"already_exists": True}
    response = upload_request(cloud, "commit", data, len(data))
    assert response.status_code == 200
    assert response.json()["stored"] is False
    assert summary(cloud)["inkos_used_bytes"] == len(data)


@pytest.mark.parametrize(("role", "quota"), [("owner", None), ("owner", 1), ("user", None)])
def test_unlimited_cloud_quota(cloud, role, quota):
    cloud.update(role=role, storage_quota_bytes=quota, dailyos_used_bytes=QUOTA)
    upload(cloud, b"unlimited")
    result = summary(cloud)
    assert result["unlimited"] is True
    assert result["quota_bytes"] is None
    assert result["used_bytes"] == QUOTA + len(b"unlimited")


def test_direct_commit_rechecks_live_quota_before_publishing(cloud):
    data = b"staging"
    sha256 = digest(data)
    path = blob_url(sha256)
    size = len(data)
    content_md5 = base64.b64encode(hashlib.md5(data).digest()).decode()
    response = cloud.client.post(f"{path}/presign-upload", headers=ALICE, json={
        "size": size, "content_md5": content_md5,
    })
    assert response.status_code == 200, response.text
    plan = response.json()
    assert plan["direct"] is True
    cloud.storage.put_bytes(plan["url"], data)
    body = {"size": size, "session_id": plan["session_id"]}
    cloud.update(dailyos_used_bytes=QUOTA)
    response = cloud.client.post(f"{path}/commit", headers=ALICE, json=body)
    assert response.status_code == 413
    assert response.json()["code"] == "QUOTA_EXCEEDED"
    assert cloud.storage.get_bytes(blob_key(sha256)) is None
    assert cloud.storage.get_bytes(plan["url"]) == data
    cloud.update(dailyos_used_bytes=QUOTA - size)
    response = cloud.client.post(f"{path}/commit", headers=ALICE, json=body)
    assert response.status_code == 200 and response.json()["stored"] is True
    assert cloud.storage.get_bytes(blob_key(sha256)) == data


def test_resumable_completion_rechecks_file_limit_and_quota(cloud):
    data = b"staging"
    sha256 = digest(data)
    response = cloud.client.post(UPLOADS, headers=ALICE, json={
        "sha256": sha256, "totalSize": len(data), "chunkSize": len(data),
    })
    assert response.status_code == 200, response.text
    path = f"{UPLOADS}/{response.json()['uploadId']}"
    assert cloud.client.put(f"{path}/chunks/0", headers=ALICE, content=data).status_code == 200
    for changes, code in [
        ({"max_file_bytes": len(data) - 1}, "FILE_TOO_LARGE"),
        ({"max_file_bytes": MAX_FILE, "dailyos_used_bytes": QUOTA}, "QUOTA_EXCEEDED"),
    ]:
        cloud.update(**changes)
        response = cloud.client.post(f"{path}/complete", headers=ALICE)
        assert response.status_code == 413, response.text
        assert response.json()["code"] == code
        assert cloud.storage.get_bytes(blob_key(sha256)) is None
    cloud.update(dailyos_used_bytes=0)
    response = cloud.client.post(f"{path}/complete", headers=ALICE)
    assert response.status_code == 200 and response.json()["stored"] is True
    assert cloud.storage.get_bytes(blob_key(sha256)) == data


def test_over_quota_allows_reads_vector_edits_eviction_and_trash_purge(cloud):
    active = upload(cloud, b"active")
    trashed = upload(cloud, b"trash")
    workspace(cloud, "active", sourceSha256=active)
    workspace(cloud, "trash", sourceSha256=trashed, trashedAt=int(time.time()) - DAY)
    cloud.update(dailyos_used_bytes=QUOTA)
    assert summary(cloud)["used_bytes"] > QUOTA
    assert cloud.client.get(blob_url(active), headers=ALICE).content == b"active"
    push(cloud, operation("strokes", "vector-stroke", "active", points=[{"x": 1, "y": 2}]))
    assert evict(cloud, "active")["freed_bytes"] == len(b"active")
    assert purge(cloud, all=True)["freed_bytes"] == len(b"trash")
    assert summary(cloud)["inkos_used_bytes"] == 0


@pytest.mark.parametrize(("changes", "code", "detail"), [
    ({"status": "banned"}, "ACCOUNT_BANNED", "Account is banned"),
    ({"status": "pending_deletion"}, "ACCOUNT_PENDING_DELETION", "Account is pending deletion"),
    ({"entitlements": {"inkos": False, "dailyos": True, "ocr": True}},
     "ENTITLEMENT_DISABLED", "InkOS access is disabled"),
])
def test_access_denials_apply_to_authenticated_endpoints(cloud, changes, code, detail):
    sha256 = upload(cloud, b"share")
    workspace(cloud, "page", sourceSha256=sha256)
    created = cloud.client.post("/api/shares", headers=ALICE, json={"workspaceId": "page"})
    assert created.status_code == 201, created.text
    share = created.json()["token"]
    cloud.update(**changes)
    for method, path, options in [
        ("GET", SUMMARY, {}),
        ("GET", blob_url(sha256), {}),
        ("PUT", blob_url(sha256), {"content": b"share"}),
        ("POST", OPS, {"json": {"operations": [operation("strokes", "vector", "page")]}}),
        ("POST", "/api/workspaces/page/evict-cloud", {}),
        ("POST", PURGE, {"json": {"all": True}}),
        ("GET", "/api/preferences", {}),
        ("PATCH", "/api/preferences", {"json": {"inkos_default_sync_mode": "local"}}),
    ]:
        response = cloud.client.request(method, path, headers=ALICE, **options)
        assert response.status_code == 403, (path, response.text)
        assert response.json() == {"code": code, "detail": detail}
    assert cloud.client.get("/health").status_code == 200
    assert cloud.client.get(f"/api/share/{share}/bootstrap").status_code == 200


def test_summary_reconciles_legacy_rows_and_sorts_by_size_then_id(cloud):
    big, small, same = (upload(cloud, data) for data in (b"large", b"ab", b"xy"))
    cloud.update(dailyos_used_bytes=11)
    trashed_at = int(time.time()) - 10 * DAY
    workspace(cloud, "big", title="Big", sourceSha256=big, trashedAt=trashed_at * 1000)
    workspace(cloud, "b", title="B", workspace={"resources": [{"blobId": small}]})
    workspace(cloud, "a", title="A")
    push(cloud, operation(
        "documents", "child", "child", kind="pdf", parentWorkspaceId="a",
        sourceSha256=same, thumbnailPacks={"pdfSha256": same, "batches": [same]},
    ))
    assert row(cloud.db, "SELECT 1 FROM workspace_blobs WHERE owner = ? AND workspace_id = ? AND sha256 = ?",
               (ALICE_ID, "a", same)) is not None
    clear_workspace_index(cloud)
    assert summary(cloud) == {
        "quota_bytes": QUOTA, "unlimited": False, "used_bytes": 20, "inkos_used_bytes": 9,
        "dailyos_used_bytes": 11, "trash_bytes": 5, "max_file_bytes": MAX_FILE,
        "workspaces": [
            {"workspace_id": "big", "title": "Big", "bytes": 5, "blob_count": 1,
             "trashed_at": trashed_at, "expires_at": trashed_at + 30 * DAY},
            {"workspace_id": "a", "title": "A", "bytes": 2, "blob_count": 1, "trashed_at": None, "expires_at": None},
            {"workspace_id": "b", "title": "B", "bytes": 2, "blob_count": 1, "trashed_at": None, "expires_at": None},
        ],
    }


def test_lazy_usage_backfills_size_from_legacy_blob_contents_and_flat_disk(cloud):
    data, disk = b"old db", b"old disk"
    db_sha, disk_sha = digest(data), digest(disk)
    cloud.db.put_blob(ALICE_ID, db_sha, data)
    cloud.db.put_blob_owner(ALICE_ID, disk_sha)
    (cloud.app.state.blob_dir / disk_sha).write_bytes(disk)
    with cloud.db.transaction(write=True) as run:
        run("UPDATE blobs SET size = NULL")
    assert cloud.db.owner_used_bytes(ALICE_ID) == len(data) + len(disk)
    assert blob_row(cloud, db_sha)["size"] == len(data)
    assert blob_row(cloud, disk_sha)["size"] == len(disk)


def test_blob_registration_updates_size_without_a_new_storage_key(cloud):
    data = b"old disk"
    sha256 = digest(data)
    cloud.db.put_blob_owner(ALICE_ID, sha256)
    assert blob_row(cloud, sha256)["size"] is None
    assert cloud.db.put_blob_owner(ALICE_ID, sha256, size=len(data)) is False
    assert cloud.db.owner_used_bytes(ALICE_ID) == len(data)


def test_eviction_removes_encoded_workspace_children_snapshots_and_share(cloud):
    shared, unique, snapshot_hash, image = (
        upload(cloud, data) for data in (b"shared", b"unique", b"snapshot", b"image")
    )
    workspace_id = "id / 中文"
    workspace(cloud, workspace_id, sourceSha256=shared)
    workspace(cloud, "keep", sourceSha256=shared)
    push(cloud, operation(
        "documents", "child", "child", kind="pdf", parentWorkspaceId=workspace_id, sourceSha256=unique,
    ), operation("strokes", "child-vector", "child", points=[{"x": 1, "y": 1}]),
        operation("images", "child-image", "child", blobSha256=image))
    created = cloud.client.post("/api/shares", headers=ALICE, json={"workspaceId": workspace_id})
    assert created.status_code == 201, created.text
    share = created.json()
    response = cloud.client.post("/api/snapshots", headers=ALICE, json={
        "id": "eviction-snapshot", "workspaceId": workspace_id, "kind": "manual",
        "createdAt": 1000, "payload": {"document": {"sourceSha256": snapshot_hash}},
    })
    assert response.status_code == 201, response.text
    saved = row(cloud.db, "SELECT * FROM snapshots WHERE id = ?", ("eviction-snapshot",))
    snapshot_file = cloud.db.snapshot_store.resolve(ALICE_ID, saved["storage_path"])
    assert snapshot_file.exists()
    cloud.db.put_workspace_snapshot(ALICE_ID, workspace_id, "remote-bundle", 1001, {
        "cursor": cloud.db.read_cursor_window(ALICE_ID)["headCursor"], "document": {"sourceSha256": snapshot_hash},
    }, kind="bundle", label="", summary=None)
    bundle = row(cloud.db, "SELECT storage_key FROM snapshots WHERE id = ?", ("remote-bundle",))
    assert cloud.storage.get_bytes(bundle["storage_key"]) is not None

    clear_workspace_index(cloud)
    assert evict(cloud, workspace_id) == {
        "evicted": True, "freed_bytes": len(b"unique") + len(b"snapshot") + len(b"image"),
        "inkos_used_bytes": len(b"shared"),
    }
    assert evict(cloud, workspace_id)["freed_bytes"] == 0
    assert cloud.db.existing_blobs(ALICE_ID, [shared, unique, snapshot_hash, image]) == {shared}
    assert blob_row(cloud, unique)["unreferenced_since"] is not None
    assert blob_row(cloud, snapshot_hash)["unreferenced_since"] is not None
    assert blob_row(cloud, image)["unreferenced_since"] is not None
    assert blob_row(cloud, shared)["unreferenced_since"] is None
    assert row(cloud.db, "SELECT 1 FROM metadata WHERE owner = ? AND id IN (?, ?)",
               (ALICE_ID, workspace_id, "child")) is None
    assert row(cloud.db, "SELECT 1 FROM operations WHERE owner = ? AND op_id = ?",
               (ALICE_ID, "strokes-child-vector")) is None
    assert row(cloud.db, "SELECT 1 FROM entity_heads WHERE collection = 'strokes' AND entity_id = ?",
               ("child-vector",)) is None
    assert row(cloud.db, "SELECT 1 FROM snapshots WHERE id = ?", ("eviction-snapshot",)) is None
    assert row(cloud.db, "SELECT 1 FROM snapshots WHERE id = ?", ("remote-bundle",)) is None
    assert not snapshot_file.exists()
    assert cloud.storage.get_bytes(bundle["storage_key"]) is None
    assert cloud.db.get_share_by_id(share["share"]["id"])["revoked_at"] is not None
    assert cloud.client.get(f"/api/share/{share['token']}/bootstrap").status_code == 404
    assert cloud.client.get(blob_url(shared), headers=ALICE).content == b"shared"


def test_legacy_trash_can_be_purged_by_ids_or_all(cloud):
    first, second, active, foreign = (upload(cloud, data, headers) for data, headers in (
        (b"first", ALICE), (b"second", ALICE), (b"active", ALICE), (b"foreign", BOB),
    ))
    now = int(time.time())
    workspace(cloud, "one", sourceSha256=first, trashedAt=now - DAY)
    workspace(cloud, "two", sourceSha256=second, deletedAt=(now - DAY) * 1000)
    workspace(cloud, "active", sourceSha256=active)
    workspace(cloud, "foreign", headers=BOB, sourceSha256=foreign, trashedAt=now - DAY)
    clear_workspace_index(cloud)
    assert purge(cloud, workspace_ids=["active", "foreign", "missing", "one", "one"]) == {
        "purged": True, "purged_workspace_ids": ["one"], "freed_bytes": 5, "inkos_used_bytes": 12, "trash_bytes": 6,
    }
    assert blob_row(cloud, first)["unreferenced_since"] is not None
    assert purge(cloud, all=True) == {
        "purged": True, "purged_workspace_ids": ["two"], "freed_bytes": 6, "inkos_used_bytes": 6, "trash_bytes": 0,
    }
    assert blob_row(cloud, second)["unreferenced_since"] is not None
    assert blob_row(cloud, active)["unreferenced_since"] is None
    assert blob_row(cloud, foreign)["unreferenced_since"] is None
    assert cloud.client.get(blob_url(foreign), headers=BOB).content == b"foreign"


def test_cover_blob_is_released_only_after_its_last_workspace_is_purged(cloud):
    data = base64.b64decode("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEAAUAmJaQAA3AA/v3AgAA=")
    sha256 = digest(data)
    trashed_at = int(time.time()) - DAY
    workspace(cloud, "first-cover", coverDataUrl=None, coverBlobSha256=sha256, trashedAt=trashed_at)
    response = cloud.client.put(blob_url(sha256), headers={**ALICE, "Content-Type": "image/webp"}, content=data)
    assert response.status_code == 200, response.text
    workspace(cloud, "second-cover", coverDataUrl=None, coverBlobSha256=sha256, trashedAt=trashed_at)

    assert purge(cloud, workspace_ids=["first-cover"])["freed_bytes"] == 0
    assert cloud.client.get(blob_url(sha256), headers=ALICE).content == data
    assert purge(cloud, workspace_ids=["second-cover"])["freed_bytes"] == len(data)
    assert cloud.client.get(blob_url(sha256), headers=ALICE).status_code == 404
    assert blob_row(cloud, sha256)["unreferenced_since"] is not None


def test_orphans_are_deleted_after_grace_and_rescued_during_grace(cloud):
    pending, rescued, orphan = (upload(cloud, data) for data in (b"pending", b"rescued", b"orphan"))
    for workspace_id, sha256 in (("pending", pending), ("rescued", rescued), ("orphan", orphan)):
        workspace(cloud, workspace_id, sourceSha256=sha256)
        assert evict(cloud, workspace_id)["freed_bytes"] > 0
    marks = [blob_row(cloud, sha256)["unreferenced_since"] for sha256 in (pending, rescued, orphan)]
    marked = max(marks)
    active_until = marked + 3 * DAY
    cloud.db.record_blob_upload(
        BOB_ID, pending, "inflight", 7, cloud.storage.backend, f"inkos/uploads/inflight/{pending}",
        "application/octet-stream", None, None, active_until,
    )
    # Guard deletion of both the physical store and any legacy representation.
    (cloud.app.state.blob_dir / orphan).write_bytes(b"orphan")
    with cloud.db.transaction(write=True) as run:
        run("INSERT INTO blob_contents VALUES (?, ?)", (orphan, b"orphan"))
    assert cloud.gc(now=min(marks) + DAY - 1)["deleted_blobs"] == []
    assert cloud.storage.get_bytes(blob_key(orphan)) == b"orphan"
    assert upload(cloud, b"rescued", headers=BOB) == rescued
    assert blob_row(cloud, rescued)["unreferenced_since"] is None
    result = cloud.gc(now=marked + 2 * DAY)
    assert result == {
        "purged_trash_workspaces": 0, "deleted_blobs": [orphan], "deleted_count": 1,
        "marked_unreferenced": 0, "rescued": 0, "detached_drafts_purged": 0,
    }
    assert cloud.storage.get_bytes(blob_key(orphan)) is None
    assert not (cloud.app.state.blob_dir / orphan).exists()
    assert row(cloud.db, "SELECT 1 FROM blob_contents WHERE sha256 = ?", (orphan,)) is None
    assert blob_row(cloud, orphan) is None
    assert blob_row(cloud, pending) is not None
    assert cloud.storage.get_bytes(blob_key(pending)) == b"pending"
    assert cloud.client.get(blob_url(rescued), headers=BOB).content == b"rescued"


def test_gc_marks_untracked_orphans_and_rescues_stale_markers(cloud):
    now = int(time.time())
    orphan = upload(cloud, b"orphan")
    owned = upload(cloud, b"owned")
    with cloud.db.transaction(write=True) as run:
        run("DELETE FROM blob_owners WHERE owner = ? AND sha256 = ?", (ALICE_ID, orphan))
        run("UPDATE blobs SET unreferenced_since = ? WHERE sha256 = ?", (now - 2 * DAY, owned))
    result = cloud.gc(now=now)
    assert result["marked_unreferenced"] == result["rescued"] == 1
    assert result["deleted_blobs"] == []
    assert blob_row(cloud, orphan)["unreferenced_since"] == now
    assert blob_row(cloud, owned)["unreferenced_since"] is None
    assert cloud.gc(now=now + DAY)["deleted_blobs"] == [orphan]
    assert cloud.client.get(blob_url(owned), headers=ALICE).content == b"owned"


def test_cross_user_dedup_survives_eviction_and_future_gc(cloud):
    shared = upload(cloud, b"shared")
    assert upload(cloud, b"shared", headers=BOB) == shared
    workspace(cloud, "alice-workspace", sourceSha256=shared)
    workspace(cloud, "bob-workspace", headers=BOB, sourceSha256=shared)
    assert evict(cloud, "alice-workspace") == {
        "evicted": True, "freed_bytes": len(b"shared"), "inkos_used_bytes": 0,
    }
    assert blob_row(cloud, shared)["unreferenced_since"] is None
    assert cloud.gc(now=int(time.time()) + 2 * DAY)["deleted_blobs"] == []
    assert cloud.storage.get_bytes(blob_key(shared)) == b"shared"
    assert cloud.client.get(blob_url(shared), headers=ALICE).status_code == 404
    assert cloud.client.get(blob_url(shared), headers=BOB).content == b"shared"


@pytest.mark.parametrize("action", ["evict", "trash", "expired", "account"])
def test_deletion_uses_indexed_cursors_without_history_reconciliation(cloud, monkeypatch, action):
    now = int(time.time())
    workspace(cloud, "target", trashedAt=(now - 31 * DAY) * 1000)
    push(cloud, operation("strokes", "chosen", "target", points=[{"x": 1, "y": 2}]))
    chosen = row(cloud.db, "SELECT cursor FROM operations WHERE op_id = ?", ("strokes-chosen",))["cursor"]
    unrelated_owner = BOB_ID if action == "account" else ALICE_ID
    with cloud.db.transaction(write=True) as run:
        run("""WITH RECURSIVE ids(n) AS (VALUES (1000) UNION ALL SELECT n + 1 FROM ids WHERE n < 1999)
               INSERT INTO operations (cursor, owner, op_id, payload)
               SELECT n, ?, 'old-' || n, json_object('collection', 'strokes', 'entityId', 'other-' || n,
                   'documentId', 'other-document', 'opId', 'old-' || n, 'timestamp', n, 'action', 'put',
                   'value', json_object('points', json_array(n, n))) FROM ids""", (unrelated_owner,))

    def forbid_history(*_args, **_kwargs):
        pytest.fail("Deletion must not replay operations to build its workspace inventory")

    transaction = cloud.db.transaction
    plans = []

    @contextmanager
    def traced_transaction(*args, **kwargs):
        with transaction(*args, **kwargs) as run:
            def traced_run(sql, params=(), **query_options):
                if re.search(r"\bFROM\s+operations\b", sql, flags=re.IGNORECASE):
                    assert not re.search(r"SELECT\s+payload,\s*ops_namespace,\s*namespace_id", sql, flags=re.IGNORECASE)
                    plan = [item["detail"] for item in run("EXPLAIN QUERY PLAN " + sql, params)]
                    assert not any(re.match(r"SCAN (?:TABLE )?(?:operations|o)\b", detail) for detail in plan), plan
                    plans.extend(plan)
                return run(sql, params, **query_options)

            traced_run.supports_streaming = run.supports_streaming
            yield traced_run

    monkeypatch.setattr(cloud.db, "_workspace_inventory", forbid_history)
    monkeypatch.setattr(cloud.db, "_reconcile_workspace_blobs", forbid_history)
    with monkeypatch.context() as traced:
        traced.setattr(cloud.db, "transaction", traced_transaction)
        if action == "evict":
            assert cloud.db.evict_workspace(ALICE_ID, "target", now=now)["evicted"]
        elif action == "trash":
            assert cloud.db.purge_trash(ALICE_ID, ["target"], now=now)["purged_workspace_ids"] == ["target"]
        elif action == "expired":
            assert cloud.db.purge_expired_trash(now=now)["purged_workspaces"] == 1
        else:
            assert cloud.db.purge_inkos(ALICE_ID, now=now)["deleted_workspaces"] == 1

    assert any("SEARCH operations" in plan for plan in plans), plans
    if action != "account":
        for index in ("operations_purge_document", "operations_purge_workspace", "operations_purge_entity"):
            assert any(index in plan for plan in plans), plans
    assert row(cloud.db, "SELECT 1 FROM retired_operation_cursors WHERE cursor = ?", (chosen,))
    assert row(cloud.db, "SELECT 1 FROM operations WHERE cursor = ?", (chosen,)) is None
    assert row(cloud.db, "SELECT COUNT(*) AS count FROM operations WHERE cursor >= 1000")["count"] == 1000


def test_targeted_purge_preserves_snapshot_only_and_cross_user_references(cloud):
    shared, unrelated = (upload(cloud, data) for data in (b"shared across workspaces", b"unrelated"))
    assert upload(cloud, b"shared across workspaces", headers=BOB) == shared
    now = int(time.time())
    workspace(cloud, "trash", sourceSha256=shared, trashedAt=now - DAY)
    workspace(cloud, "snapshot-only")
    workspace(cloud, "keep", sourceSha256=unrelated)
    workspace(cloud, "foreign", headers=BOB, sourceSha256=shared)
    cloud.db.put_snapshot(ALICE_ID, "snapshot-only", "legacy-ref", 1000, {"document": {"sourceSha256": shared}})
    with cloud.db.transaction(write=True) as run:
        run("UPDATE snapshots SET blob_refs_json = NULL WHERE id = 'legacy-ref'")
        run("DELETE FROM workspace_blobs WHERE owner = ? AND workspace_id = 'snapshot-only'", (ALICE_ID,))

    assert purge(cloud, workspace_ids=["trash"])["freed_bytes"] == 0
    assert cloud.db.existing_blobs(ALICE_ID, [shared, unrelated]) == {shared, unrelated}
    assert row(cloud.db, "SELECT blob_refs_json FROM snapshots WHERE id = 'legacy-ref'")["blob_refs_json"] is not None
    assert row(cloud.db, "SELECT 1 FROM workspace_blobs WHERE owner = ? AND workspace_id = 'keep' AND sha256 = ?",
               (ALICE_ID, unrelated))
    assert row(cloud.db, "SELECT 1 FROM workspace_blobs WHERE owner = ? AND workspace_id = 'trash'", (ALICE_ID,)) is None
    assert evict(cloud, "snapshot-only")["freed_bytes"] == len(b"shared across workspaces")
    assert cloud.db.existing_blobs(ALICE_ID, [shared, unrelated]) == {unrelated}
    assert cloud.db.existing_blobs(BOB_ID, [shared]) == {shared}
    assert blob_row(cloud, shared)["unreferenced_since"] is None


def test_migration_recovers_legacy_trash_metadata_through_entity_heads(cloud):
    now = int(time.time())
    workspace(cloud, "legacy-trash", trashedAt=now - 31 * DAY)
    with cloud.db.transaction(write=True) as run:
        run("DELETE FROM metadata WHERE owner = ? AND id = 'legacy-trash'", (ALICE_ID,))
        run("DELETE FROM schema_migrations WHERE name = 'cloud_workspace_metadata_v1'")
    cloud.db.initialize()
    assert cloud.db.purge_expired_trash(now=now)["purged_workspaces"] == 1
    assert cloud.db.purge_expired_trash(now=now)["purged_workspaces"] == 0


def test_gc_rechecks_ownership_after_selecting_candidates(cloud, monkeypatch):
    data = b"rescued in the sweep"
    sha256 = upload(cloud, data)
    workspace(cloud, "candidate", sourceSha256=sha256)
    evict(cloud, "candidate")
    candidates = cloud.db.orphan_blob_candidates

    def rescue_after_selection(now, cutoff):
        selected = candidates(now, cutoff)
        assert sha256 in selected
        cloud.db.put_blob_owner(BOB_ID, sha256)
        return selected

    monkeypatch.setattr(cloud.db, "orphan_blob_candidates", rescue_after_selection)
    assert cloud.gc(now=int(time.time()) + 2 * DAY)["deleted_blobs"] == []
    assert blob_row(cloud, sha256)["unreferenced_since"] is None
    assert cloud.storage.get_bytes(blob_key(sha256)) == data
    assert cloud.client.get(blob_url(sha256), headers=BOB).content == data


def test_expired_trash_auto_purge_reconciles_all_owners_and_cleans_snapshot(cloud):
    now = int(time.time())
    expired, recent, boundary = (upload(cloud, data, headers) for data, headers in (
        (b"expired", ALICE), (b"recent", ALICE), (b"boundary", BOB),
    ))
    workspace(cloud, "expired", sourceSha256=expired, trashedAt=(now - 31 * DAY) * 1000)
    workspace(cloud, "recent", sourceSha256=recent, trashedAt=now - 10 * DAY)
    workspace(cloud, "boundary", headers=BOB, sourceSha256=boundary, trashedAt=now - 30 * DAY)
    cloud.db.put_snapshot(ALICE_ID, "expired", "old-copy", 1000, {"document": {"sourceSha256": expired}})
    saved = row(cloud.db, "SELECT storage_path FROM snapshots WHERE id = ?", ("old-copy",))
    snapshot_file = cloud.db.snapshot_store.resolve(ALICE_ID, saved["storage_path"])
    assert snapshot_file.exists()
    clear_workspace_index(cloud)
    result = cloud.gc(now=now)
    assert result["purged_trash_workspaces"] == 2
    assert result["marked_unreferenced"] == 2
    assert result["deleted_blobs"] == []
    assert blob_row(cloud, expired)["unreferenced_since"] == now
    assert blob_row(cloud, boundary)["unreferenced_since"] == now
    assert blob_row(cloud, recent)["unreferenced_since"] is None
    assert not snapshot_file.exists()
    assert summary(cloud)["inkos_used_bytes"] == summary(cloud)["trash_bytes"] == len(b"recent")
    assert [entry["workspace_id"] for entry in summary(cloud)["workspaces"]] == ["recent"]
    assert summary(cloud, BOB)["inkos_used_bytes"] == 0


@pytest.mark.parametrize(("path", "payload"), [("/api/ocr", OCR), ("/api/math/eval", MATH)])
def test_ocr_and_math_checks_entitlement_and_sliding_window(cloud, path, payload):
    cloud.update(entitlements={"inkos": True, "dailyos": True, "ocr": False})
    response = cloud.client.post(path, headers=ALICE, json=payload)
    assert response.status_code == 403
    assert response.json() == {"code": "OCR_ENTITLEMENT_DISABLED", "detail": "OCR access is disabled"}
    cloud.update(entitlements={"inkos": True, "dailyos": True, "ocr": True})
    for _ in range(20):
        assert cloud.client.post(path, headers=ALICE, json=payload).status_code == 200
    cloud.clock.now += 58.25
    response = cloud.client.post(path, headers=ALICE, json=payload)
    assert response.status_code == 429 and response.headers["Retry-After"] == "2"
    assert response.json() == {
        "code": "OCR_RATE_LIMITED", "detail": "OCR rate limit exceeded", "limit_per_min": 20, "retry_after": 2,
    }
    assert cloud.client.post(path, headers=BOB, json=payload).status_code == 200
    cloud.clock.now += 2
    assert cloud.client.post(path, headers=ALICE, json=payload).status_code == 200


def test_ocr_and_math_share_per_user_limit_and_owner_can_be_exempt(cloud):
    for _ in range(10):
        assert cloud.client.post("/api/ocr", headers=ALICE, json=OCR).status_code == 200
        assert cloud.client.post("/api/math/eval", headers=ALICE, json=MATH).status_code == 200
    assert cloud.client.post("/api/ocr", headers=ALICE, json=OCR).status_code == 429
    assert cloud.client.post("/api/math/eval", headers=ALICE, json=MATH).status_code == 429
    cloud.update("bob", role="owner")
    for _ in range(21):
        assert cloud.client.post("/api/math/eval", headers=BOB, json=MATH).status_code == 200


def test_owner_ocr_exemption_is_configurable(tmp_path, monkeypatch):
    monkeypatch.setenv("INKOS_OCR_OWNER_EXEMPT", "false")
    monkeypatch.setenv("INKOS_OCR_RATE_LIMIT_PER_MIN", "1")
    monkeypatch.setattr(ocr_worker, "evaluate_latex_detailed", lambda _: {"exact": "2"})
    app = create_app(
        Database(f"sqlite:///{tmp_path / 'owner.sqlite3'}"), require_auth=True, ocr_secret="",
        blob_dir=tmp_path / "blobs", resolve_bearer=lambda _: ALICE_ID,
        access_transport=lambda user: access_record(user, role="owner", storage_quota_bytes=None),
    )
    with TestClient(app) as client:
        assert client.post("/api/math/eval", headers=ALICE, json=MATH).status_code == 200
        denied = client.post("/api/math/eval", headers=ALICE, json=MATH)
        assert denied.status_code == 429
        assert denied.json()["limit_per_min"] == 1


def test_preferences_persist_merge_validate_and_stay_per_account(cloud):
    client = cloud.client
    path = "/api/preferences"
    assert client.get(path, headers=ALICE).json() == {}
    initial = {"inkos_startup_behavior": "always_bookshelf"}
    patch = {"inkos_default_sync_mode": "local"}
    assert client.patch(path, headers=ALICE, json=initial).json() == initial
    assert client.patch(path, headers=ALICE, json=patch).json() == {**initial, **patch}
    assert client.get(path, headers=ALICE).json() == {**initial, **patch}
    assert client.get(path, headers=BOB).json() == {}
    assert client.patch(path, headers=ALICE, json={"inkos_startup_behavior": "invalid"}).status_code == 422
    assert client.get(path, headers=ALICE).json() == {**initial, **patch}


def test_internal_usage_deduplicates_owner_aliases_and_requires_token(cloud):
    shared = upload(cloud, b"shared")
    assert upload(cloud, b"shared", headers=RAW_ALICE) == shared
    raw = upload(cloud, b"only raw", headers=RAW_ALICE)
    foreign = upload(cloud, b"foreign", headers=BOB)
    now = int(time.time())
    workspace(cloud, "trashed-alias-one", sourceSha256=shared, trashedAt=now - DAY)
    workspace(cloud, "trashed-alias-two", headers=RAW_ALICE,
              workspace={"resources": [{"blobId": shared}, {"blobId": raw}]}, trashedAt=now - DAY)
    workspace(cloud, "foreign", headers=BOB, sourceSha256=foreign)
    clear_workspace_index(cloud)
    for key in ("alice", "dailyos:alice"):
        path = f"/api/internal/storage/usage/{key}"
        for headers in ({}, {"X-Internal-Token": "wrong"}, ALICE):
            response = cloud.client.get(path, headers=headers)
            assert response.status_code == 403
            assert response.json() == {"code": "FORBIDDEN", "detail": "Invalid internal token"}
        response = cloud.client.get(path, headers=INTERNAL)
        assert response.status_code == 200, response.text
        assert response.json() == {"inkos_used_bytes": 14, "trash_bytes": 14}


def test_internal_purge_removes_user_data_and_preserves_other_owners(cloud):
    shared, exclusive = (upload(cloud, data) for data in (b"shared", b"exclusive"))
    assert upload(cloud, b"shared", headers=BOB) == shared
    raw = upload(cloud, b"raw", headers=RAW_ALICE)
    workspace(cloud, "alice-workspace",
              workspace={"resources": [{"blobId": shared}, {"blobId": exclusive}]})
    workspace(cloud, "raw-workspace", headers=RAW_ALICE, sourceSha256=raw)
    workspace(cloud, "bob-workspace", headers=BOB, sourceSha256=shared)
    cloud.db.put_snapshot(ALICE_ID, "alice-workspace", "alice-snapshot", 1000, {}, extras={"name": "fixture"})
    saved = row(cloud.db, "SELECT storage_path FROM snapshots WHERE id = ?", ("alice-snapshot",))
    snapshot_file = cloud.db.snapshot_store.resolve(ALICE_ID, saved["storage_path"])
    assert snapshot_file.exists()
    assert cloud.client.patch("/api/preferences", headers=ALICE, json={"inkos_default_sync_mode": "local"}).is_success
    assert cloud.client.post("/api/shares", headers=ALICE, json={"workspaceId": "alice-workspace"}).is_success
    now = int(time.time())
    cloud.db.put_session("owned-session", ALICE_ID, now + DAY, now)
    cloud.db.put_session_state(ALICE_ID, {"activeDocId": "alice-workspace"})
    cloud.db.record_blob_upload(
        ALICE_ID, exclusive, "owned-upload", 9, cloud.storage.backend, f"inkos/uploads/pending/{exclusive}",
        "application/octet-stream", None, None, now + DAY,
    )
    with cloud.db.transaction(write=True) as run:
        run("INSERT INTO mcp_sessions (token_hash, user_id, scope, issued_at) VALUES (?, ?, ?, ?)",
            ("owned-mcp-token", ALICE_ID, "read", now))
    node = cloud.db.get_acl_node("workspace", "alice-workspace")
    if node is None:
        node = cloud.db.upsert_acl_node("workspace", "alice-workspace", owner=ALICE_ID)
    cloud.db.set_permanent_link(node["id"], True, "viewer", None, ALICE_ID)
    path = "/api/internal/users/dailyos:alice/purge-inkos"
    for headers in ({}, {"X-Internal-Token": "wrong"}):
        response = cloud.client.post(path, headers=headers)
        assert response.status_code == 403
        assert response.json() == {"code": "FORBIDDEN", "detail": "Invalid internal token"}
    response = cloud.client.post(path, headers=INTERNAL)
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["purged"] is True
    assert result["user_id"] in {"alice", "dailyos:alice"}
    assert result["deleted_workspaces"] == 2
    assert result["released_blobs"] == 3
    assert result["marked_unreferenced"] == 2
    for table, key in (
        ("metadata", "owner"), ("operations", "owner"), ("snapshots", "owner"),
        ("snapshot_extras", "owner"), ("workspace_blobs", "owner"), ("workspace_shares", "owner"),
        ("mcp_sessions", "user_id"), ("sessions", "account_id"), ("account_session_state", "owner"),
        ("user_preferences", "owner"), ("blob_uploads", "owner"), ("blob_owners", "owner"),
        ("permanent_links", "created_by"), ("acl_entries", "principal_id"),
    ):
        assert row(cloud.db, f"SELECT 1 FROM {table} WHERE {key} IN (?, ?)", (ALICE_ID, "alice")) is None, table
    assert cloud.db.get_acl_node("workspace", "alice-workspace") is None
    assert not snapshot_file.exists()
    assert blob_row(cloud, shared)["unreferenced_since"] is None
    assert blob_row(cloud, exclusive)["unreferenced_since"] is not None
    assert blob_row(cloud, raw)["unreferenced_since"] is not None
    assert cloud.client.get("/api/internal/storage/usage/alice", headers=INTERNAL).json() == {
        "inkos_used_bytes": 0, "trash_bytes": 0,
    }
    assert set(cloud.gc(now=now + 2 * DAY)["deleted_blobs"]) == {exclusive, raw}
    assert cloud.client.get(blob_url(shared), headers=BOB).content == b"shared"


def test_internal_service_token_is_sent_to_gateway_with_raw_user_id(tmp_path, monkeypatch):
    calls = []

    def handler(request):
        calls.append(request)
        return httpx.Response(200, json=access_record("alice", dailyos_used_bytes=15))

    monkeypatch.setenv("DAILYOS_INTERNAL_BASE_URL", "https://gateway.example.test")
    db = Database(f"sqlite:///{tmp_path / 'transport.sqlite3'}")
    app = create_app(
        db, require_auth=True, resolve_bearer=lambda _: ALICE_ID, blob_dir=tmp_path / "blobs",
        access_transport=httpx.MockTransport(handler), internal_service_token=INTERNAL["X-Internal-Token"],
    )
    with TestClient(app) as client:
        assert client.get(SUMMARY, headers=ALICE).json()["dailyos_used_bytes"] == 15
        assert client.get(SUMMARY, headers=ALICE).json()["used_bytes"] == 15
    request, = calls
    assert request.method == "GET"
    assert str(request.url) == "https://gateway.example.test/api/internal/users/alice/access"
    assert request.headers["X-Internal-Token"] == INTERNAL["X-Internal-Token"]


@pytest.mark.parametrize("configured", [False, True])
def test_standalone_defaults_and_unconfigured_internal_routes(tmp_path, monkeypatch, configured):
    for variable in (
        "DAILYOS_INTERNAL_BASE_URL", "DAILYOS_API_URL", "INTERNAL_SERVICE_TOKEN",
        "USER_STORAGE_QUOTA_BYTES", "MAX_UPLOAD_BYTES", "INKOS_DEFAULT_STORAGE_QUOTA_BYTES",
        "INKOS_MAX_FILE_BYTES", "INKOS_DEFAULT_MAX_FILE_BYTES",
    ):
        monkeypatch.delenv(variable, raising=False)
    if configured:
        monkeypatch.setenv("INKOS_DEFAULT_STORAGE_QUOTA_BYTES", "4")
        monkeypatch.setenv("INKOS_MAX_FILE_BYTES", "3")
    db = Database(f"sqlite:///{tmp_path / 'standalone.sqlite3'}")
    with TestClient(create_app(db, require_auth=False, blob_dir=tmp_path / "blobs")) as client:
        data = client.get(SUMMARY).json()
        assert data["unlimited"] == (not configured)
        assert data["dailyos_used_bytes"] == 0
        assert data["quota_bytes"] == (4 if configured else None)
        assert data["max_file_bytes"] == (3 if configured else MAX_FILE)
        assert client.put(blob_url(digest(b"abc")), content=b"abc").status_code == 200
        response = client.put(blob_url(digest(b"de")), content=b"de")
        assert response.status_code == (413 if configured else 200)
        for method, path in (
            ("GET", "/api/internal/storage/usage/local"),
            ("POST", "/api/internal/users/local/purge-inkos"),
        ):
            response = client.request(method, path, headers=INTERNAL)
            assert response.status_code == 403
            assert response.json() == {"code": "FORBIDDEN", "detail": "Invalid internal token"}


def test_new_upload_environment_overrides_enforce_file_cap_and_user_quota(tmp_path, monkeypatch):
    for variable in (
        "DAILYOS_INTERNAL_BASE_URL", "DAILYOS_API_URL", "USER_STORAGE_QUOTA_BYTES",
        "INKOS_DEFAULT_STORAGE_QUOTA_BYTES", "MAX_UPLOAD_BYTES", "INKOS_MAX_FILE_BYTES",
        "INKOS_DEFAULT_MAX_FILE_BYTES",
    ):
        monkeypatch.delenv(variable, raising=False)
    monkeypatch.setenv("MAX_UPLOAD_BYTES", "2")
    db = Database(f"sqlite:///{tmp_path / 'new-limits.sqlite3'}")
    with TestClient(create_app(db, require_auth=False, blob_dir=tmp_path / "new-blobs")) as client:
        assert client.get(SUMMARY).json()["max_file_bytes"] == 2
        oversized = client.put(blob_url(digest(b"abc")), content=b"abc")
        assert oversized.status_code == 413
        assert oversized.json()["code"] == "FILE_TOO_LARGE"
    monkeypatch.delenv("MAX_UPLOAD_BYTES")
    monkeypatch.setenv("USER_STORAGE_QUOTA_BYTES", "2")
    db = Database(f"sqlite:///{tmp_path / 'new-quota.sqlite3'}")
    with TestClient(create_app(db, require_auth=False, blob_dir=tmp_path / "quota-blobs")) as client:
        over_quota = client.put(blob_url(digest(b"abc")), content=b"abc")
        assert over_quota.status_code == 413
        assert over_quota.json()["code"] == "QUOTA_EXCEEDED"


def test_max_upload_bytes_can_raise_default_server_cap(tmp_path, monkeypatch):
    monkeypatch.setenv("MAX_UPLOAD_BYTES", str(150 * 1024**2))
    db = Database(f"sqlite:///{tmp_path / 'raised-cap.sqlite3'}")
    with TestClient(create_app(db, require_auth=False, blob_dir=tmp_path / "raised-blobs")) as client:
        assert client.get(SUMMARY).json()["max_file_bytes"] == 150 * 1024**2


def test_storage_read_endpoints_are_read_only_and_skip_operations_scan(cloud, monkeypatch):
    meta_blob, canvas_blob, snap_blob = (upload(cloud, data) for data in (b"meta-a", b"canvas-b", b"snap-c"))
    now = int(time.time())
    workspace(cloud, "trashed-ws", title="Trashed", sourceSha256=meta_blob, trashedAt=now - DAY)
    push(cloud, operation("images", "img-1", "trashed-ws", blobId=canvas_blob))
    response = cloud.client.post("/api/snapshots", headers=ALICE, json={
        "id": "snap-1", "workspaceId": "trashed-ws", "kind": "manual",
        "createdAt": now, "payload": {"document": {"sourceSha256": snap_blob}},
    })
    assert response.status_code == 201, response.text

    def forbid(*_args, **_kwargs):
        raise AssertionError("read-only storage endpoints must not lock workspace state or scan operations")

    monkeypatch.setattr(cloud.db, "_reconcile_workspace_blobs", forbid)
    monkeypatch.setattr(cloud.db, "_workspace_inventory", forbid)
    monkeypatch.setattr(cloud.db, "_cloud_workspace_write", forbid)

    expected = len(b"meta-a") + len(b"canvas-b") + len(b"snap-c")
    usage = cloud.client.get("/api/internal/storage/usage/alice", headers=INTERNAL)
    assert usage.status_code == 200, usage.text
    assert usage.json() == {"inkos_used_bytes": expected, "trash_bytes": expected}

    data = summary(cloud)
    assert data["inkos_used_bytes"] == expected
    assert data["trash_bytes"] == expected
    assert data["workspaces"][0]["workspace_id"] == "trashed-ws"
    assert data["workspaces"][0]["bytes"] == expected
    assert data["workspaces"][0]["blob_count"] == 3
