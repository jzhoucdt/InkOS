"""Regression coverage for the v0.8.3 desktop/server compatibility boundary."""

import hashlib
import time

from fastapi.testclient import TestClient

from server.app.db import Database
from server.app.main import create_app
from server.app.storage import LocalDiskStorage, PresignedMultipartUpload, PresignedPart, PresignedUpload
from server.tests.test_cloud_quota_and_gc import ALICE as CLOUD_ALICE, cloud as cloud_fixture


LEGACY = {"Authorization": "Bearer legacy-client"}
LARGE_BLOB_SIZE = 16 * 1024**2 + 1
cloud = cloud_fixture


class CompatibilityStorage(LocalDiskStorage):
    backend = "compatibility-test"

    def presign_upload(self, key, size, content_type, content_md5=None, forbid_overwrite=True, ttl=900):
        return PresignedUpload(key, time.time() + ttl, {"Content-MD5": content_md5})

    def presign_multipart_upload(self, key, size, content_type, part_size=8 * 1024**2, ttl=900):
        return PresignedMultipartUpload("unused", [PresignedPart(1, key)], part_size, time.time() + ttl)


def make_client(tmp_path):
    database = Database(f"sqlite:///{tmp_path / 'legacy-client.sqlite3'}")
    storage = CompatibilityStorage(tmp_path / "objects")
    app = create_app(
        database,
        blob_dir=tmp_path / "blobs",
        media_storage=storage,
        require_auth=True,
        resolve_bearer={"legacy-client": "legacy-user"}.get,
    )
    return TestClient(app), database


def test_health_adds_versions_while_preserving_legacy_status_probe(tmp_path):
    client, _ = make_client(tmp_path)
    with client:
        for path in ("/health", "/api/health"):
            body = client.get(path).json()
            assert body["status"] == "ok"
            assert body["server_version"] == "0.9.0"
            assert body["api_version"] == "1"


def test_legacy_large_blob_upload_capability_uses_proxy_mode(tmp_path):
    client, _ = make_client(tmp_path)
    digest = hashlib.sha256(b"legacy-large-blob").hexdigest()
    with client:
        for capability in ({}, {"supports_unsigned_multipart": False}):
            response = client.post(
                f"/api/blobs/{digest}/presign-upload",
                headers=LEGACY,
                json={"size": LARGE_BLOB_SIZE, **capability},
            )
            assert response.status_code == 200, response.text
            assert response.json() == {
                "already_exists": False,
                "mode": "proxy",
                "direct": False,
                "method": "PUT",
                "url": f"/api/blobs/{digest}",
            }


def test_legacy_document_ops_and_snapshot_requests_round_trip_without_new_fields(tmp_path):
    client, _ = make_client(tmp_path)
    legacy_document = {
        "opId": "legacy-document-v083",
        "documentId": "legacy-workspace",
        "collection": "documents",
        "entityId": "legacy-document",
        "action": "put",
        "timestamp": 100,
        "value": {"id": "legacy-document", "workspaceId": "legacy-workspace", "title": "Legacy"},
    }
    legacy_workspace = {
        "opId": "legacy-workspace-v083",
        "documentId": "legacy-workspace",
        "collection": "documents",
        "entityId": "legacy-workspace",
        "action": "put",
        "timestamp": 99,
        "value": {"id": "legacy-workspace", "kind": "workspace", "title": "Legacy workspace"},
    }
    newer_document = {
        **legacy_document,
        "opId": "new-document-with-cover",
        "entityId": "new-document",
        "value": {
            "id": "new-document",
            "workspaceId": "legacy-workspace",
            "title": "New client",
            "coverBlobSha256": "a" * 64,
        },
    }

    with client:
        pushed = client.post("/api/sync/ops", headers=LEGACY, json={"operations": [legacy_workspace, legacy_document]})
        assert pushed.status_code == 200, pushed.text
        newer_push = client.post("/api/sync/ops", headers=LEGACY, json={"operations": [newer_document]})
        assert newer_push.status_code == 200, newer_push.text

        # Older clients request the original endpoints without newer cursors, modes, or capability headers.
        pulled = client.get("/api/sync/ops", headers=LEGACY)
        assert pulled.status_code == 200, pulled.text
        values = [operation["value"] for operation in pulled.json()["operations"]]
        assert {value["id"] for value in values} == {"legacy-workspace", "legacy-document", "new-document"}
        legacy_value = next(value for value in values if value["id"] == "legacy-document")
        assert "coverBlobSha256" not in legacy_value

        saved = client.post("/api/snapshots", headers=LEGACY, json={
            "workspaceId": "legacy-workspace",
            "createdAt": 101,
            "payload": {"document": {"id": "legacy-document", "title": "Legacy"}},
        })
        assert saved.status_code == 201, saved.text
        snapshot_id = saved.json()["id"]
        read = client.get(f"/api/snapshots/{snapshot_id}", headers=LEGACY)
        assert read.status_code == 200, read.text
        assert read.json()["payload"]["document"]["title"] == "Legacy"
        assert client.get("/api/sync/bootstrap-metadata", headers=LEGACY).status_code == 200
        workspace_pull = client.get("/api/sync/workspace/legacy-workspace", headers=LEGACY)
        assert workspace_pull.status_code == 200, workspace_pull.text


def test_legacy_workspace_without_cover_hash_coexists_with_new_cloud_cover_reference(cloud):
    data = b"new-client-cover-image"
    sha256 = hashlib.sha256(data).hexdigest()
    trashed_at = int(time.time()) - 86400

    # This is the v0.8.3 shape. It has no coverBlobSha256 field at all.
    legacy_workspace = {
        "opId": "legacy-workspace-without-cover-hash",
        "documentId": "legacy-no-cover-hash",
        "collection": "documents",
        "entityId": "legacy-no-cover-hash",
        "action": "put",
        "timestamp": 100,
        "value": {"id": "legacy-no-cover-hash", "kind": "workspace", "trashedAt": trashed_at},
    }
    pushed = cloud.client.post("/api/sync/ops", headers=CLOUD_ALICE, json={"operations": [legacy_workspace]})
    assert pushed.status_code == 200, pushed.text

    newer_workspace = {
        **legacy_workspace,
        "opId": "new-workspace-with-cover-hash",
        "documentId": "new-with-cover-hash",
        "entityId": "new-with-cover-hash",
        "value": {
            "id": "new-with-cover-hash",
            "kind": "workspace",
            "coverDataUrl": None,
            "coverBlobSha256": sha256,
            "trashedAt": trashed_at,
        },
    }
    pushed = cloud.client.post("/api/sync/ops", headers=CLOUD_ALICE, json={"operations": [newer_workspace]})
    assert pushed.status_code == 200, pushed.text
    uploaded = cloud.client.put(f"/api/blobs/{sha256}", headers=CLOUD_ALICE, content=data)
    assert uploaded.status_code == 200, uploaded.text

    # Evicting the legacy workspace leaves the newer cover reference and quota intact.
    legacy_evict = cloud.client.post("/api/workspaces/legacy-no-cover-hash/evict-cloud", headers=CLOUD_ALICE)
    assert legacy_evict.status_code == 200, legacy_evict.text
    assert legacy_evict.json()["freed_bytes"] == 0
    assert cloud.client.get(f"/api/blobs/{sha256}", headers=CLOUD_ALICE).content == data

    newer_evict = cloud.client.post("/api/workspaces/new-with-cover-hash/evict-cloud", headers=CLOUD_ALICE)
    assert newer_evict.status_code == 200, newer_evict.text
    assert newer_evict.json()["freed_bytes"] == len(data)
    assert cloud.client.get(f"/api/blobs/{sha256}", headers=CLOUD_ALICE).status_code == 404
