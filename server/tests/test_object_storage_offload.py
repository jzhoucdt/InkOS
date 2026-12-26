"""Tests for OSS/R2 object-storage offload and local fallback across thumbnails, backups, PPTX, and share bundles."""

import base64
import gzip
import hashlib
import json
from pathlib import Path
import subprocess
import time
from urllib.parse import parse_qs, urlsplit

from fastapi.testclient import TestClient
import httpx
import pytest
import zstandard

from server.app import pptx_converter
from server.app.db import Database
from server.app.main import create_app
from server.app.storage import (
    DualWriteStorage, LocalDiskStorage, PresignedDownload, PresignedUpload, S3CompatibleStorage,
    backup_key, converted_pdf_key, share_bundle_chunk_key, share_bundle_manifest_key, thumbnail_key,
)


ALICE = {"Authorization": "Bearer alice"}
BOB = {"Authorization": "Bearer bob"}
PDF_DATA = b"%PDF-1.7\nconverted-presentation-body"
PDF_SHA256 = hashlib.sha256(PDF_DATA).hexdigest()
PPTX_DATA = b"PK\x03\x04\x00presentation-fixture"
MANIFEST_BYTES = json.dumps({"pages": 12, "batchSize": 8}).encode("utf-8")
BATCH_BYTES = b"RIFF\x00\x00\x00\x00WEBP-pack-bytes"
BACKUP_BYTES = b"PK\x03\x04inkos-backup-archive"


class FakeRemoteStorage(LocalDiskStorage):
    """Fake OSS/R2 backend backed by a temp directory that issues direct presigned URLs."""

    backend = "s3"

    def __init__(self, root: Path):
        super().__init__(root)
        self.presigned_downloads: list[tuple[str, str | None]] = []
        self.presigned_uploads: list[tuple[str, bool]] = []
        self.put_keys: list[str] = []

    def put_bytes(self, key, data, content_type="application/octet-stream", content_md5=None, forbid_overwrite=False):
        self.put_keys.append(key)
        super().put_bytes(key, data, content_type=content_type, content_md5=content_md5, forbid_overwrite=forbid_overwrite)

    def presign_upload(self, key, size, content_type, content_md5=None, forbid_overwrite=True, ttl=900):
        self.presigned_uploads.append((key, forbid_overwrite))
        headers = {"Content-MD5": content_md5} if content_md5 else {}
        if forbid_overwrite:
            headers["x-oss-forbid-overwrite"] = "true"
        return PresignedUpload(f"https://cdn.example.test/upload/{key}", time.time() + ttl, headers, direct=True)

    def presign_download(self, key, ttl=1800, filename=None, supports_range=True):
        self.presigned_downloads.append((key, filename))
        suffix = f"?filename={filename}" if filename else ""
        return PresignedDownload(f"https://cdn.example.test/{key}{suffix}", time.time() + ttl, supports_range, direct=True)


def _make_app(tmp_path, *, remote=False, dual=False, require_auth=True, pptx_transport=None):
    db = Database(f"sqlite:///{tmp_path / 'app.db'}")
    local = LocalDiskStorage(tmp_path / "blobs")
    remote_store = FakeRemoteStorage(tmp_path / "remote") if (remote or dual) else None
    if dual:
        storage = DualWriteStorage(remote_store, local)
    elif remote:
        storage = remote_store
    else:
        storage = local
    app = create_app(
        db,
        require_auth=require_auth,
        resolve_bearer={"alice": "alice", "bob": "bob"}.get if require_auth else None,
        blob_dir=local.root,
        media_storage=storage,
        pptx_transport=pptx_transport,
    )
    return app, db, remote_store, local


def _md5(data: bytes) -> str:
    return base64.b64encode(hashlib.md5(data).digest()).decode()


def _seed_shared_workspace(client, headers, workspace_id="ws-1", doc_sha256=None):
    ops = [
        {
            "opId": "op-ws",
            "documentId": workspace_id,
            "collection": "documents",
            "entityId": workspace_id,
            "action": "put",
            "timestamp": 100,
            "value": {
                "id": workspace_id,
                "kind": "workspace",
                "title": "Shared Board",
                **({"sourceSha256": doc_sha256} if doc_sha256 else {}),
            },
        },
        {
            "opId": "op-stroke",
            "documentId": workspace_id,
            "collection": "strokes",
            "entityId": "stroke-1",
            "action": "put",
            "timestamp": 110,
            "value": {"id": "stroke-1", "targetId": f"board:{workspace_id}", "points": [{"x": 1, "y": 2}]},
        },
    ]
    res = client.post("/api/sync/ops", headers=headers, json={"operations": ops})
    assert res.status_code == 200, res.text


def test_storage_key_helpers_and_s3_content_encoding():
    assert converted_pdf_key(PDF_SHA256) == f"inkos/converted/pptx/{PDF_SHA256[:2]}/{PDF_SHA256}.pdf"
    assert share_bundle_chunk_key("share_1", PDF_SHA256, "gzip") == f"inkos/share-bundles/share_1/{PDF_SHA256}.gzip"
    assert share_bundle_manifest_key("share_1", "skeleton", PDF_SHA256) == (
        f"inkos/share-bundles/share_1/manifests/skeleton-{PDF_SHA256}.json"
    )
    with pytest.raises(ValueError):
        converted_pdf_key("not-a-sha")
    with pytest.raises(ValueError):
        share_bundle_chunk_key("share_1", PDF_SHA256, "br")
    with pytest.raises(ValueError):
        share_bundle_manifest_key("share_1", "invalid", PDF_SHA256)

    store = S3CompatibleStorage(
        "https://r2.example.test", "bucket", "ak", "sk",
        client=httpx.Client(transport=httpx.MockTransport(lambda _r: pytest.fail("offline"))),
    )
    signed = store.presign_download(
        share_bundle_chunk_key("share_1", PDF_SHA256, "gzip"),
        content_encoding="gzip",
    )
    params = parse_qs(urlsplit(signed.url).query)
    assert params["response-content-encoding"] == ["gzip"]
    assert signed.direct is True


@pytest.mark.parametrize("mode", ["remote", "dual", "local"])
def test_thumbnails_offload_and_local_fallback_with_share_auth(tmp_path, mode):
    app, _db, remote, _local = _make_app(tmp_path, remote=(mode == "remote"), dual=(mode == "dual"))
    with TestClient(app) as client:
        # Must own the underlying PDF blob before uploading thumbnails.
        assert client.put(f"/api/thumbnails/{PDF_SHA256}/manifest", headers=ALICE, content=MANIFEST_BYTES).status_code == 404
        assert client.put(f"/api/blobs/{PDF_SHA256}", headers=ALICE, content=PDF_DATA).status_code == 200

        # Presign upload plan: direct in remote/dual mode with MD5, proxy in local mode.
        plan_res = client.post(
            f"/api/thumbnails/{PDF_SHA256}/batches/0/presign-upload",
            headers=ALICE,
            json={"size": len(BATCH_BYTES), "content_md5": _md5(BATCH_BYTES)},
        )
        assert plan_res.status_code == 200
        plan = plan_res.json()
        if mode in ("remote", "dual"):
            assert plan["direct"] is True
            assert plan["storage_key"] == thumbnail_key(PDF_SHA256, 0)
            assert plan["url"] == f"https://cdn.example.test/upload/{thumbnail_key(PDF_SHA256, 0)}"
        else:
            assert plan["direct"] is False
            assert plan["url"] == f"/api/thumbnails/{PDF_SHA256}/batches/0"

        # Upload manifest and batch 0.
        put_m = client.put(f"/api/thumbnails/{PDF_SHA256}/manifest", headers=ALICE, content=MANIFEST_BYTES)
        assert put_m.status_code == 200
        assert put_m.json()["storage_key"] == thumbnail_key(PDF_SHA256)
        put_b = client.put(f"/api/thumbnails/{PDF_SHA256}/batches/0", headers=ALICE, content=BATCH_BYTES)
        assert put_b.status_code == 200
        assert put_b.json()["storage_key"] == thumbnail_key(PDF_SHA256, 0)

        # Bob cannot access Alice's thumbnails.
        assert client.get(f"/api/thumbnails/{PDF_SHA256}/manifest", headers=BOB, follow_redirects=False).status_code == 404
        assert client.get(f"/api/thumbnails/{PDF_SHA256}/batches/0", headers=BOB, follow_redirects=False).status_code == 404

        # HEAD always returns 200 with Content-Length (never redirects HEAD to GET-signed URL).
        head_m = client.head(f"/api/thumbnails/{PDF_SHA256}/manifest", headers=ALICE, follow_redirects=False)
        assert head_m.status_code == 200
        assert head_m.headers["content-length"] == str(len(MANIFEST_BYTES))

        # GET redirects to presigned URL when remote/dual, or serves bytes locally.
        get_m = client.get(f"/api/thumbnails/{PDF_SHA256}/manifest", headers=ALICE, follow_redirects=False)
        get_b = client.get(f"/api/thumbnails/{PDF_SHA256}/batches/0", headers=ALICE, follow_redirects=False)
        if mode in ("remote", "dual"):
            assert get_m.status_code == 302
            assert get_m.headers["location"] == f"https://cdn.example.test/{thumbnail_key(PDF_SHA256)}"
            assert get_m.headers["cache-control"] == "private, no-store"
            assert get_b.status_code == 302
            assert get_b.headers["location"] == f"https://cdn.example.test/{thumbnail_key(PDF_SHA256, 0)}"
            assert remote.get_bytes(thumbnail_key(PDF_SHA256)) == MANIFEST_BYTES
            assert remote.get_bytes(thumbnail_key(PDF_SHA256, 0)) == BATCH_BYTES
        else:
            assert get_m.status_code == 200 and get_m.content == MANIFEST_BYTES
            assert get_b.status_code == 200 and get_b.content == BATCH_BYTES

        # Share guest authorization: share workspace referencing PDF_SHA256.
        _seed_shared_workspace(client, ALICE, workspace_id="ws-thumb", doc_sha256=PDF_SHA256)
        share_token = client.post("/api/shares", headers=ALICE, json={"workspaceId": "ws-thumb"}).json()["token"]
        guest_res = client.get(
            f"/api/thumbnails/{PDF_SHA256}/batches/0",
            headers={"X-InkOS-Share-Token": share_token},
            follow_redirects=False,
        )
        if mode in ("remote", "dual"):
            assert guest_res.status_code == 302
            assert guest_res.headers["location"] == f"https://cdn.example.test/{thumbnail_key(PDF_SHA256, 0)}"
        else:
            assert guest_res.status_code == 200 and guest_res.content == BATCH_BYTES
        assert guest_res.headers["referrer-policy"] == "no-referrer"


@pytest.mark.parametrize("mode", ["remote", "local"])
def test_backups_offload_isolation_and_local_fallback(tmp_path, mode):
    app, _db, remote, _local = _make_app(tmp_path, remote=(mode == "remote"))
    with TestClient(app) as client:
        # Invalid backup ID is rejected.
        assert client.put("/api/backups/..", headers=ALICE, content=BACKUP_BYTES).status_code in (400, 404)
        assert client.put("/api/backups/bad$id", headers=ALICE, content=BACKUP_BYTES).status_code == 400

        # Presign upload plan.
        plan_res = client.post(
            "/api/backups/manual-2026/presign-upload",
            headers=ALICE,
            json={"size": len(BACKUP_BYTES), "content_md5": _md5(BACKUP_BYTES)},
        )
        assert plan_res.status_code == 200
        plan = plan_res.json()
        expected_key = backup_key("alice", "manual-2026")
        if mode == "remote":
            assert plan["direct"] is True and plan["storage_key"] == expected_key
        else:
            assert plan["direct"] is False and plan["url"] == "/api/backups/manual-2026"

        # Upload backup.
        put_res = client.put("/api/backups/manual-2026", headers=ALICE, content=BACKUP_BYTES)
        assert put_res.status_code == 200
        assert put_res.json()["storage_key"] == expected_key

        # Cross-user isolation: Bob cannot read or delete Alice's backup.
        assert client.get("/api/backups/manual-2026", headers=BOB, follow_redirects=False).status_code == 404
        assert client.delete("/api/backups/manual-2026", headers=BOB).status_code == 404

        # HEAD returns 200 with Content-Length.
        head_res = client.head("/api/backups/manual-2026", headers=ALICE, follow_redirects=False)
        assert head_res.status_code == 200
        assert head_res.headers["content-length"] == str(len(BACKUP_BYTES))

        # GET redirects to presigned URL in remote mode, or serves bytes in local mode.
        get_res = client.get("/api/backups/manual-2026", headers=ALICE, follow_redirects=False)
        if mode == "remote":
            assert get_res.status_code == 302
            assert get_res.headers["location"] == f"https://cdn.example.test/{expected_key}?filename=manual-2026.inkos"
            assert get_res.headers["cache-control"] == "private, no-store"
            assert remote.get_bytes(expected_key) == BACKUP_BYTES
        else:
            assert get_res.status_code == 200
            assert get_res.content == BACKUP_BYTES
            assert 'filename="manual-2026.inkos"' in get_res.headers["content-disposition"]

        # Delete works and removes the object.
        assert client.delete("/api/backups/manual-2026", headers=ALICE).status_code == 200
        assert client.get("/api/backups/manual-2026", headers=ALICE, follow_redirects=False).status_code == 404


@pytest.mark.parametrize("mode", ["remote", "local"])
def test_pptx_convert_offloads_to_object_storage_and_falls_back_locally(tmp_path, monkeypatch, mode):
    monkeypatch.setenv("INKOS_PPTX_CONVERTER_URL", "https://converter.example.test/api/convert/pptx")
    transport = httpx.MockTransport(
        lambda _req: httpx.Response(200, content=PDF_DATA, headers={"X-InkOS-Converter": "powerpoint"})
    )
    app, _db, remote, _local = _make_app(tmp_path, remote=(mode == "remote"), require_auth=False, pptx_transport=transport)
    with TestClient(app) as client:
        res = client.post(
            "/api/convert/pptx",
            params={"filename": "Quarterly.pptx"},
            content=PPTX_DATA,
            follow_redirects=False,
        )
        expected_key = converted_pdf_key(PDF_SHA256)
        if mode == "remote":
            assert res.status_code == 303
            assert res.headers["location"] == f"https://cdn.example.test/{expected_key}?filename=Quarterly.pdf"
            assert res.headers["x-inkos-converter"] == "powerpoint"
            assert res.headers["content-disposition"] == 'inline; filename="Quarterly.pdf"'
            assert res.headers["cache-control"] == "private, no-store"
            assert remote.get_bytes(expected_key) == PDF_DATA

            # Second identical conversion deduplicates cleanly (handles FileExistsError).
            res2 = client.post(
                "/api/convert/pptx",
                params={"filename": "Quarterly.pptx"},
                content=PPTX_DATA,
                follow_redirects=False,
            )
            assert res2.status_code == 303
            assert res2.headers["location"] == res.headers["location"]
        else:
            assert res.status_code == 200
            assert res.content == PDF_DATA
            assert res.headers["x-inkos-converter"] == "powerpoint"


def test_pptx_local_engine_conversion_also_offloads_when_remote_configured(tmp_path, monkeypatch):
    monkeypatch.delenv("INKOS_PPTX_CONVERTER_URL", raising=False)
    engine = pptx_converter.LocalEngine(backend="libreoffice", executable="soffice")
    monkeypatch.setattr(pptx_converter, "detect_local_engine", lambda: engine)

    def fake_run(command, **_options):
        Path(command[-1]).with_suffix(".pdf").write_bytes(PDF_DATA)
        return subprocess.CompletedProcess(command, 0, b"", b"")

    monkeypatch.setattr(pptx_converter.subprocess, "run", fake_run)
    app, _db, remote, _local = _make_app(tmp_path, remote=True, require_auth=False)
    with TestClient(app) as client:
        res = client.post(
            "/api/convert/pptx",
            params={"filename": "Deck.pptx"},
            content=PPTX_DATA,
            follow_redirects=False,
        )
    expected_key = converted_pdf_key(PDF_SHA256)
    assert res.status_code == 303
    assert res.headers["location"] == f"https://cdn.example.test/{expected_key}?filename=Deck.pdf"
    assert res.headers["x-inkos-converter"] == "libreoffice"
    assert remote.get_bytes(expected_key) == PDF_DATA


def test_share_bundle_offloads_chunks_cold_start_manifest_and_enforces_auth(tmp_path, monkeypatch):
    app, _db, remote, _local = _make_app(tmp_path, remote=True, require_auth=True)
    with TestClient(app) as client:
        _seed_shared_workspace(client, ALICE, workspace_id="ws-share")
        created = client.post("/api/shares", headers=ALICE, json={"workspaceId": "ws-share", "password": "secret"}).json()
        token = created["token"]
        share_id = created["share"]["id"]
        base = f"/api/share/{token}"

        # Unauthorized access without unlocking is still rejected.
        assert client.get(f"{base}/skeleton").status_code == 401
        session = client.post(f"{base}/unlock", json={"password": "secret"}).json()["sessionToken"]
        headers = {"X-InkOS-Share-Session": session}

        # 1. Skeleton builds and offloads gzip chunks + cold-start manifest to remote storage.
        skel_res = client.get(f"{base}/skeleton", headers=headers)
        assert skel_res.status_code == 200
        skel = skel_res.json()
        digest = skel["bundle"]["targets"][0]["chunks"][0]
        gzip_key = share_bundle_chunk_key(share_id, digest, "gzip")
        assert remote.get_bytes(gzip_key) is not None
        assert hashlib.sha256(gzip.decompress(remote.get_bytes(gzip_key))).hexdigest() == digest

        # Origin memory does not retain offloaded chunk bytes.
        bundle_store = app.state.share_bundle_store
        assert all(not pub.chunks for pub in bundle_store._skeletons.values())

        # GET chunk redirects (302) for gzip, identity, and zstd encodings.
        for encoding in ("gzip", "identity", "zstd"):
            chunk_res = client.get(
                f"{base}/bundle/chunk/{digest}?encoding={encoding}",
                headers=headers,
                follow_redirects=False,
            )
            assert chunk_res.status_code == 302
            expected_key = share_bundle_chunk_key(share_id, digest, encoding)
            assert chunk_res.headers["location"] == f"https://cdn.example.test/{expected_key}"
            assert chunk_res.headers["cache-control"] == "private, no-store"
            stored = remote.get_bytes(expected_key)
            assert stored is not None
            if encoding == "gzip":
                raw = gzip.decompress(stored)
            elif encoding == "zstd":
                raw = zstandard.ZstdDecompressor().decompress(stored)
            else:
                raw = stored
            assert hashlib.sha256(raw).hexdigest() == digest

        # HEAD returns 200 with Content-Length without redirecting.
        head_res = client.head(
            f"{base}/bundle/chunk/{digest}?encoding=identity",
            headers=headers,
            follow_redirects=False,
        )
        assert head_res.status_code == 200
        assert int(head_res.headers["content-length"]) == len(remote.get_bytes(share_bundle_chunk_key(share_id, digest, "identity")))

        # Unauthorized chunk request still returns 401.
        assert client.get(f"{base}/bundle/chunk/{digest}", follow_redirects=False).status_code == 401

        # 2. Cold-start reload: clear in-memory skeleton cache and ensure DB bootstrap is NOT called!
        bundle_store._skeletons.clear()
        service = app.state.share_service
        original_scope = service.scope
        bootstrap_calls = []

        def tracked_scope(*args, **kwargs):
            if kwargs.get("bootstrap"):
                bootstrap_calls.append(kwargs)
            return original_scope(*args, **kwargs)

        monkeypatch.setattr(service, "scope", tracked_scope)
        cold_res = client.get(f"{base}/skeleton", headers=headers)
        assert cold_res.status_code == 200
        assert bootstrap_calls == []
        # Chunk redirect still works after cold-start reload.
        cold_chunk = client.get(
            f"{base}/bundle/chunk/{digest}?encoding=gzip",
            headers=headers,
            follow_redirects=False,
        )
        assert cold_chunk.status_code == 302
        assert cold_chunk.headers["location"] == f"https://cdn.example.test/{gzip_key}"

        # 3. Full /bundle checkpoint also offloads chunks and redirects.
        monkeypatch.setattr(service, "scope", original_scope)
        manifest_res = client.get(f"{base}/bundle?encoding=gzip", headers=headers)
        assert manifest_res.status_code == 200
        snap_digest = manifest_res.json()["snapshotChunks"][0]
        snap_res = client.get(
            f"{base}/bundle/chunk/{snap_digest}?encoding=gzip",
            headers=headers,
            follow_redirects=False,
        )
        assert snap_res.status_code == 302
        assert snap_res.headers["location"] == f"https://cdn.example.test/{share_bundle_chunk_key(share_id, snap_digest, 'gzip')}"

        # 4. Revoking/replacing share invalidates old share chunks.
        client.post("/api/shares", headers=ALICE, json={"workspaceId": "ws-share"})
        assert client.get(f"{base}/bundle/chunk/{digest}", headers=headers, follow_redirects=False).status_code == 404


def test_share_bundle_local_fallback_serves_bytes_directly(tmp_path):
    app, _db, _remote, _local = _make_app(tmp_path, remote=False, require_auth=True)
    with TestClient(app) as client:
        _seed_shared_workspace(client, ALICE, workspace_id="ws-local")
        token = client.post("/api/shares", headers=ALICE, json={"workspaceId": "ws-local"}).json()["token"]
        base = f"/api/share/{token}"
        skel = client.get(f"{base}/skeleton").json()
        digest = skel["bundle"]["targets"][0]["chunks"][0]
        res = client.get(f"{base}/bundle/chunk/{digest}?encoding=identity", follow_redirects=False)
        assert res.status_code == 200
        assert hashlib.sha256(res.content).hexdigest() == digest
        assert res.headers["cache-control"] == "public, max-age=31536000, immutable"
