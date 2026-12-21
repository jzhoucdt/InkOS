import base64
import hashlib
import sqlite3
import time
from unittest.mock import Mock

from fastapi.testclient import TestClient
import pytest

from server.app.db import Database
from server.app.blob_transfer import BlobTransfer
from server.app.main import create_app
from server.app.storage import (
    DualWriteStorage, LocalDiskStorage, ObjectMeta, PresignedDownload, PresignedMultipartUpload, PresignedPart,
    PresignedUpload, blob_key,
)

ALICE = {"Authorization": "Bearer alice"}
BOB = {"Authorization": "Bearer bob"}
DATA = b"example content"
DIGEST = hashlib.sha256(DATA).hexdigest()
URL = f"/api/blobs/{DIGEST}"
SIZE = {"size": len(DATA)}
MD5 = base64.b64encode(hashlib.md5(DATA).digest()).decode()
REQUEST = {**SIZE, "content_type": "application/pdf", "content_md5": MD5}


class Remote(LocalDiskStorage):
    backend = "test"

    def __init__(self, root):
        super().__init__(root)
        self.verified = []
        self.completed = []

    def verify_object(self, key, expected_size=None, expected_sha256=None):
        self.verified.append((key, expected_size, expected_sha256))
        return super().verify_object(key, expected_size, expected_sha256)

    def presign_upload(self, key, size, content_type, content_md5=None, forbid_overwrite=True, ttl=900):
        assert forbid_overwrite
        return PresignedUpload(key, time.time() + ttl, {
            "Content-MD5": content_md5, "x-oss-forbid-overwrite": "true",
        })

    def presign_multipart_upload(self, key, size, content_type, part_size=8 * 1024**2, ttl=900):
        return PresignedMultipartUpload("provider-id", [PresignedPart(1, key)], part_size, time.time() + ttl)

    def complete_multipart_upload(self, key, upload_id, parts):
        self.completed.append((upload_id, parts))
        self.put_bytes(key, DATA, forbid_overwrite=True)

    def presign_download(self, key, ttl=1800, filename=None, supports_range=True):
        return PresignedDownload(f"https://storage.example/{key}", time.time() + ttl, supports_range)


@pytest.fixture
def direct(tmp_path):
    db = Database(f"sqlite:///{tmp_path / 'app.db'}")
    remote = Remote(tmp_path / "remote")
    local = LocalDiskStorage(tmp_path / "blobs")
    app = create_app(db, require_auth=True, resolve_bearer={"alice": "a", "bob": "b"}.get,
                     blob_dir=local.root, media_storage=DualWriteStorage(remote, local))
    with TestClient(app) as client:
        yield client, db, remote


def test_direct_upload_never_grants_ownership_for_another_users_object(direct):
    client, db, remote = direct
    assert client.put(URL, headers=ALICE, content=DATA).json()["stored"]
    assert remote.get_bytes(blob_key(DIGEST)) == DATA
    assert client.head(URL, headers=BOB).status_code == 404
    assert client.get(URL + "/url", headers=BOB).status_code == 404
    assert client.post(URL + "/commit", headers=BOB, json=SIZE).status_code == 404
    assert client.post(URL + "/presign-upload", headers=ALICE, json=REQUEST).json() == {"already_exists": True}
    plan = client.post(URL + "/presign-upload", headers=BOB, json=REQUEST).json()
    assert plan["direct"] and not plan["already_exists"] and plan["url"] != blob_key(DIGEST)
    assert plan["required_headers"] == {"Content-MD5": MD5, "x-oss-forbid-overwrite": "true"}
    commit = {**SIZE, "session_id": plan["session_id"]}
    assert client.post(URL + "/commit", headers=BOB, json=commit).status_code == 409
    remote.put_bytes(plan["url"], b"x" * len(DATA))
    assert client.post(URL + "/commit", headers=BOB, json=commit).status_code == 409
    assert client.head(URL, headers=BOB).status_code == 404
    remote.put_bytes(plan["url"], DATA)
    assert client.post(URL + "/commit", headers=BOB, json=commit).json()["stored"]
    assert (plan["url"], len(DATA), DIGEST) in remote.verified
    assert remote.get_bytes(plan["url"]) is None
    assert not client.post(URL + "/commit", headers=BOB, json=commit).json()["stored"]
    assert client.head(URL, headers=BOB).headers["content-length"] == str(len(DATA))
    assert db.owned_blob("b", DIGEST)["storage_key"] == blob_key(DIGEST)
    result = client.get(URL + "/url?purpose=export&ttl=90", headers=BOB, follow_redirects=False)
    assert result.status_code == 200
    meta = result.json()
    assert meta["purpose"] == "export" and meta["size"] == len(DATA) and meta["supports_range"]
    assert meta["storage_backend"] == "test" and meta["url"].endswith(blob_key(DIGEST))
    assert time.time() + 85 < meta["expires_at"] <= time.time() + 90
    partial = client.get(URL, headers={**BOB, "Range": "bytes=1-3"})
    assert partial.status_code == 206 and partial.content == DATA[1:4]
    assert client.get(URL, headers=ALICE).content == DATA


@pytest.mark.parametrize("dual", [False, True])
def test_commit_promotes_without_reading_back_bytes(tmp_path, dual):
    db = Database(f"sqlite:///{tmp_path / 'app.db'}")
    remote = Remote(tmp_path / "remote")
    local = LocalDiskStorage(tmp_path / "blobs")
    meta = ObjectMeta(len(DATA), etag="version", content_md5=MD5)
    objects = {}

    def copy(source, destination, verified, content_type):
        objects[destination] = objects.pop(source)

    remote.verify_object = Mock(side_effect=lambda key, **kwargs: objects.get(key))
    remote.promote_verified = Mock(side_effect=copy)
    remote.delete = Mock(side_effect=lambda key: objects.pop(key, None) is not None)
    remote.get_bytes = local.get_bytes = Mock(side_effect=AssertionError("Unexpected object GET"))
    storage = DualWriteStorage(remote, local) if dual else remote
    assert storage.promote_verified is remote.promote_verified
    app = create_app(db, require_auth=False, blob_dir=local.root, media_storage=storage)
    with TestClient(app) as client:
        plan = client.post(URL + "/presign-upload", json=REQUEST).json()
        source = plan["url"]
        objects[source] = meta
        commit = {**SIZE, "session_id": plan["session_id"]}
        assert client.post(URL + "/commit", json=commit).json()["stored"]
        remote.verify_object.assert_called_once_with(source, expected_size=len(DATA), expected_sha256=DIGEST)
        assert not client.post(URL + "/commit", json=commit).json()["stored"]
        remote.promote_verified.assert_called_once_with(source, blob_key(DIGEST), meta, REQUEST["content_type"])
        assert objects == {blob_key(DIGEST): meta}
        remote.get_bytes.assert_not_called()


@pytest.mark.parametrize("capability", [{}, {"supports_unsigned_multipart": False}], ids=["omitted", "false"])
def test_legacy_multipart_uses_proxy_without_creating_an_upload(direct, monkeypatch, capability):
    client, db, remote = direct
    presign_multipart_upload = Mock(wraps=remote.presign_multipart_upload)
    monkeypatch.setattr(remote, "presign_multipart_upload", presign_multipart_upload)
    response = client.post(URL + "/presign-upload", headers=ALICE, json={"size": 16 * 1024**2 + 1, **capability})
    assert response.status_code == 200
    assert response.json() == {
        "already_exists": False, "mode": "proxy", "direct": False, "method": "PUT", "url": URL,
    }
    presign_multipart_upload.assert_not_called()
    with db.transaction() as run:
        assert run("SELECT 1 FROM blob_uploads").fetchone() is None


@pytest.mark.parametrize("capability", [{}, {"supports_unsigned_multipart": False}], ids=["omitted", "false"])
def test_single_part_presign_does_not_require_multipart_capability(direct, capability):
    client, _, _ = direct
    response = client.post(URL + "/presign-upload", headers=ALICE, json={
        **REQUEST, "multipart_threshold": len(DATA), **capability,
    })
    assert response.status_code == 200
    plan = response.json()
    assert plan["direct"] is True and plan["mode"] == "single"
    assert plan["required_headers"]["Content-MD5"] == MD5


def test_multipart_commit_is_scoped_and_retryable(direct):
    client, db, remote = direct
    response = client.post(URL + "/presign-upload", headers=ALICE, json={
        **SIZE, "multipart_threshold": 1, "supports_unsigned_multipart": True,
    })
    assert response.status_code == 200
    plan = response.json()
    assert plan["direct"] is True and plan["already_exists"] is False
    assert plan["mode"] == "multipart" and plan["part_size"] == 8 * 1024**2
    parts = [{"part_number": 1, "etag": "test-etag"}]
    commit = {**SIZE, "session_id": plan["session_id"], "upload_id": plan["upload_id"], "parts": parts}
    assert client.post(URL + "/commit", headers=BOB, json=commit).status_code == 404
    assert client.post(URL + "/commit", headers=ALICE, json={**commit, "size": 0}).status_code == 409
    assert client.post(URL + "/commit", headers=ALICE, json={**commit, "upload_id": "other"}).status_code == 409
    response = client.post(URL + "/commit", headers=ALICE, json=commit)
    assert response.status_code == 200 and response.json()["stored"] is True
    retry = client.post(URL + "/commit", headers=ALICE, json=commit)
    assert retry.status_code == 200 and retry.json()["stored"] is False
    assert remote.completed == [("provider-id", parts)]
    assert db.pending_blob_upload("a", DIGEST) is None
    assert db.owned_blob("b", DIGEST) is None


def test_incomplete_signed_headers_fail_closed(direct, monkeypatch):
    client, db, remote = direct
    monkeypatch.setattr(remote, "presign_upload", lambda *args, **kwargs: PresignedUpload(
        "https://storage.example/unsigned", time.time() + 900, {"Content-MD5": MD5},
    ))
    result = client.post(URL + "/presign-upload", headers=BOB, json=REQUEST)
    assert result.status_code == 502
    assert db.pending_blob_upload("b", DIGEST) is None


def test_wrong_md5_and_expired_sessions_are_rejected(direct):
    client, db, remote = direct
    sign = URL + "/presign-upload"
    assert client.post(sign, headers=ALICE, json={**REQUEST, "content_md5": "junk"}).status_code == 400
    assert client.post(sign, headers=ALICE, json=SIZE).json()["mode"] == "proxy"
    wrong = base64.b64encode(bytes(16)).decode()
    plan = client.post(sign, headers=ALICE, json={**REQUEST, "content_md5": wrong}).json()
    remote.put_bytes(plan["url"], DATA)
    assert client.post(URL + "/commit", headers=ALICE, json=SIZE).status_code == 409
    with db.transaction(write=True) as run:
        run("UPDATE blob_uploads SET expires_at = 0")
    assert client.post(URL + "/commit", headers=ALICE, json=SIZE).status_code == 404
    assert not db.existing_blobs("a", [DIGEST])
    BlobTransfer(db, remote, client.app.state.blob_dir).cleanup_expired()
    assert remote.get_bytes(plan["url"]) is None
    with db.transaction() as run:
        assert run("SELECT 1 FROM blob_uploads").fetchone() is None


def test_proxy_plan_and_legacy_database_upgrade(tmp_path):
    path = tmp_path / "old.db"
    with sqlite3.connect(path) as conn:
        conn.executescript("""
            CREATE TABLE blob_owners (owner TEXT, sha256 TEXT, PRIMARY KEY (owner, sha256));
            CREATE TABLE blob_contents (sha256 TEXT PRIMARY KEY, contents BLOB);
            CREATE TABLE snapshots (owner TEXT, doc_id TEXT, id TEXT, created_at BIGINT, state TEXT,
                                    PRIMARY KEY (owner, doc_id, id));
            INSERT INTO snapshots VALUES ('local', 'doc', 'manual', 10, '{}');
        """)
        conn.execute("INSERT INTO blob_owners VALUES ('local', ?)", (DIGEST,))
        conn.execute("INSERT INTO blob_contents VALUES (?, ?)", (DIGEST, DATA))
    conn.close()
    db = Database(f"sqlite:///{path}")
    db.initialize()
    with TestClient(create_app(db, require_auth=False, blob_dir=tmp_path / "blobs")) as client:
        assert client.get(URL).content == DATA
        assert client.get(URL + "/url").json()["size"] == len(DATA)
        with db.transaction() as run:
            old = run("SELECT * FROM snapshots").fetchone()
            assert old["ops_namespace"] == "personal" and old["storage_backend"] == "local"
            assert old["tombstone_at"] is None
        url = "/api/blobs/" + hashlib.sha256(b"new").hexdigest()
        plan = client.post(url + "/presign-upload", json={"size": 3}).json()
        assert plan["mode"] == "proxy" and not plan["direct"]
        assert client.put(plan["url"], content=b"new").status_code == 200
        assert client.post(url + "/commit", json={"size": 3}).status_code == 200
        assert client.get(url + "/url").json()["url"] == url
        assert client.get(url, headers={"Range": "bytes=-1"}).content == b"w"
