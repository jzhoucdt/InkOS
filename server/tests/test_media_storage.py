import base64
import hashlib
from urllib.parse import parse_qs, urlsplit
from xml.etree import ElementTree as ET

import httpx
import pytest

from server.app.storage import (
    DEFAULT_PART_SIZE, DualWriteStorage, LocalDiskStorage, MediaStorage, ObjectMeta, S3CompatibleStorage,
    backup_key, blob_key, create_storage, snapshot_key, thumbnail_key,
)

DATA = b"test"
DIGEST = hashlib.sha256(DATA).hexdigest()
MD5 = base64.b64encode(hashlib.md5(DATA).digest()).decode()


@pytest.fixture(autouse=True)
def clean_environment(monkeypatch):
    for name in ("INKOS_ENV", "INKOS_STORAGE_KEY_PREFIX", "INKOS_MEDIA_STORAGE_BACKEND", "INKOS_MEDIA_STORAGE_FACTORY"):
        monkeypatch.delenv(name, raising=False)


def test_key_names(monkeypatch):
    assert blob_key(DIGEST) == f"inkos/blobs/{DIGEST[:2]}/{DIGEST}"
    monkeypatch.setenv("INKOS_ENV", "dev")
    assert blob_key(DIGEST).startswith("dev/inkos/blobs/")
    assert snapshot_key("doc", "personal", 13) == "dev/inkos/snapshots/doc/personal/13.json.gz"
    assert backup_key("owner", "manual") == "dev/inkos/backups/owner/manual.inkos"
    assert thumbnail_key(DIGEST, 1) == f"dev/inkos/thumbnails/{DIGEST}/0001.webp-pack"
    assert thumbnail_key(DIGEST).endswith("/manifest.json")
    monkeypatch.setenv("INKOS_STORAGE_KEY_PREFIX", "custom/stage/")
    assert snapshot_key("a/b", "shared:x", 42) == "custom/stage/snapshots/a%2Fb/shared%3Ax/42.json.gz"
    monkeypatch.setenv("INKOS_STORAGE_KEY_PREFIX", "../not-valid")
    with pytest.raises(ValueError):
        blob_key(DIGEST)


def test_disk_atomic_range_and_proxy(tmp_path):
    local = create_storage(tmp_path / "blobs", tmp_path / "snapshots")
    assert isinstance(local, MediaStorage)
    key = blob_key(DIGEST)
    local.put_bytes(key, DATA, content_md5=MD5, forbid_overwrite=True)
    assert (tmp_path / "blobs" / DIGEST).read_bytes() == DATA
    assert local.verify_object(key, 4, DIGEST).sha256 == DIGEST
    assert local.verify_object(key, 5) is None
    assert local.verify_object(key, 4, "0" * 64) is None
    assert local.get_range(key, 1, 2) == b"es"
    with pytest.raises(FileExistsError):
        local.put_bytes(key, b"other", forbid_overwrite=True)
    with pytest.raises(ValueError):
        local.put_bytes(key, b"bad", content_md5=MD5)
    assert local.get_bytes(key) == DATA
    assert list((tmp_path / "blobs").iterdir()) == [local.path_for(key)]
    assert local.presign_upload(key, 4, "text/plain").direct is False
    assert local.presign_multipart_upload(key, 4, "text/plain").direct is False
    download = local.presign_download(key)
    assert not download.direct and download.url == f"/api/blobs/{DIGEST}"
    assert local.delete(key)
    assert not local.delete(key)
    assert local.get_bytes(key) is None and local.verify_object(key) is None
    staged = f"inkos/uploads/nonce/{DIGEST}"
    local.put_bytes(staged, DATA)
    assert local.get_bytes(key) is None
    local.put_bytes(snapshot_key("doc", "personal", 1), DATA)
    assert (tmp_path / "snapshots/doc/personal/1.json.gz").read_bytes() == DATA


@pytest.mark.parametrize("key", ["../escape", "/absolute", "a//b", "a/./b", "c:\\other", "name:stream"])
def test_disk_rejects_invalid_paths(tmp_path, key):
    with pytest.raises(ValueError):
        LocalDiskStorage(tmp_path).put_bytes(key, DATA)


def test_dual_write_and_custom_factory(tmp_path, monkeypatch):
    class Target(LocalDiskStorage):
        backend = "target"

    primary = Target(tmp_path / "target")
    monkeypatch.setattr(__name__ + ".test_factory", lambda: primary, raising=False)
    monkeypatch.setenv("INKOS_MEDIA_STORAGE_FACTORY", f"{__name__}:test_factory")
    monkeypatch.setenv("INKOS_MEDIA_STORAGE_BACKEND", "custom")
    assert create_storage(tmp_path) is primary
    monkeypatch.setenv("INKOS_MEDIA_STORAGE_BACKEND", "dual")
    dual = create_storage(tmp_path / "original")
    assert isinstance(dual, DualWriteStorage)
    assert dual.backend == "target"
    key = blob_key(DIGEST)
    dual.legacy.put_bytes(key, DATA)
    assert dual.get_bytes(key) == DATA
    assert dual.verify_object(key, 4, DIGEST)
    assert dual.get_range(key, 0, 1) == b"te"
    dual.put_bytes(key, b"")
    assert dual.get_bytes(key) == b""
    assert dual.get_bytes(key, storage_backend="local") == DATA
    assert dual.delete(key, storage_backend="target")
    assert dual.get_bytes(key) == DATA
    assert dual.delete(key)
    assert dual.get_bytes(key) is None
    monkeypatch.setenv("INKOS_MEDIA_STORAGE_BACKEND", "unknown")
    with pytest.raises(ValueError):
        create_storage(tmp_path)


def s3(handler):
    return S3CompatibleStorage(
        "https://s3.example.test:9443", "media", "access", "secret", session_token="session+/=",
        client=httpx.Client(transport=httpx.MockTransport(handler)),
    )


def test_sigv4_known_answer_and_signed_headers(monkeypatch):
    monkeypatch.setattr("server.app.storage.s3_storage.time.time", lambda: 1700000000)
    store = s3(lambda request: pytest.fail("Presigning should be offline"))
    key = "folder w/" + DIGEST
    upload = store.presign_upload(key, 4, "text/plain", MD5)
    params = parse_qs(urlsplit(upload.url).query)
    # Independent S3SigV4QueryAuth test vector, including temporary session credentials.
    assert params["X-Amz-Signature"] == ["75ea9b37b2f489e76fe8e580e3c722f05fe926f34e2d71a1b6dacdcf041b83ac"]
    assert upload.expires_at == 1700000900
    assert upload.required_headers["Content-MD5"] == MD5
    assert upload.required_headers["x-oss-forbid-overwrite"] == "true"
    assert upload.required_headers["If-None-Match"] == "*"
    assert upload.required_headers["x-oss-meta-sha256"] == DIGEST
    assert set(params["X-Amz-SignedHeaders"][0].split(";")) == {"host", *map(str.lower, upload.required_headers)}
    for invalid in (None, "", "not-md5", "YQ=="):
        with pytest.raises(ValueError):
            store.presign_upload(key, 4, "text/plain", invalid)
    download = store.presign_download(key, filename="a b.pdf")
    assert download.direct and download.supports_range
    assert parse_qs(urlsplit(download.url).query)["X-Amz-SignedHeaders"] == ["host"]


def test_s3_verifies_contents_even_when_metadata_matches():
    data = b"fake"

    def handle(request):
        if request.method == "HEAD":
            return httpx.Response(200, headers={"Content-Length": "4", "ETag": '"multipart-2"', "x-amz-meta-sha256": DIGEST})
        assert request.method == "GET" and request.headers["If-Match"] == '"multipart-2"'
        return httpx.Response(200, content=data)

    store = s3(handle)
    assert store.verify_object(blob_key(DIGEST), 4, DIGEST) is None
    assert store.verify_object(blob_key(DIGEST), 5, DIGEST) is None
    data = DATA
    meta = store.verify_object(blob_key(DIGEST), 4, DIGEST)
    assert meta.sha256 == DIGEST and meta.etag == "multipart-2"
    assert meta.content_md5 == MD5


def test_s3_http_operations():
    key = blob_key(DIGEST)

    def handle(request):
        assert "X-Amz-Signature" in request.url.params
        if request.method == "PUT":
            assert request.headers["Content-MD5"] == MD5 and request.content == DATA
            if "If-None-Match" in request.headers:
                return httpx.Response(412)
            return httpx.Response(200)
        if request.method == "GET":
            if request.headers.get("Range") == "bytes=1-2":
                return httpx.Response(206, content=DATA[1:3])
            return httpx.Response(200, content=DATA)
        if request.method == "DELETE":
            return httpx.Response(204)
        return httpx.Response(404)

    store = s3(handle)
    assert store.verify_object(key) is None
    store.put_bytes(key, DATA)
    with pytest.raises(FileExistsError):
        store.put_bytes(key, DATA, forbid_overwrite=True)
    with pytest.raises(ValueError):
        store.put_bytes(key, DATA, content_md5="invalid")
    assert store.get_range(key, 1, 2) == b"es"
    assert store.get_bytes(key) == DATA
    assert store.delete(key)


def test_s3_multipart_initiate_complete_and_abort():
    def handle(request):
        if "uploads" in request.url.params:
            assert request.headers["x-amz-meta-sha256"] == DIGEST
            return httpx.Response(200, text='<Upload xmlns="urn:s3"><UploadId>x+/=</UploadId></Upload>')
        assert request.url.params["uploadId"] == "x+/="
        if request.method == "DELETE":
            return httpx.Response(204)
        assert request.headers["If-None-Match"] == "*"
        assert ET.fromstring(request.content).findtext("Part/ETag") == '"a&b"'
        return httpx.Response(200, text="<CompleteMultipartUploadResult/>")

    store = s3(handle)
    key = blob_key(DIGEST)
    upload = store.presign_multipart_upload(key, DEFAULT_PART_SIZE + 2, "application/pdf")
    assert [p.part_number for p in upload.parts] == [1, 2]
    assert upload.parts[-1].required_headers["Content-Length"] == "2"
    params = parse_qs(urlsplit(upload.parts[-1].url).query)
    assert params["uploadId"] == ["x+/="] and params["partNumber"] == ["2"]
    store.complete_multipart_upload(key, upload.upload_id, [
        {"part_number": 1, "etag": '"a&b"'}, {"part_number": 2, "etag": '"c"'},
    ])
    store.abort_multipart_upload(key, upload.upload_id)


@pytest.mark.parametrize("failure", [None, "source_changed", "destination_exists"])
def test_promote_verified_copy_and_cleanup(failure):
    methods = []
    key = blob_key(DIGEST)

    def handle(request):
        methods.append(request.method)
        assert request.url.path == "/media/" + key
        if "uploads" in request.url.params:
            assert request.headers["x-amz-meta-sha256"] == DIGEST
            return httpx.Response(200, text="<Upload><UploadId>copy</UploadId></Upload>")
        assert request.url.params["uploadId"] == "copy"
        if request.method == "DELETE":
            return httpx.Response(204)
        if request.method == "PUT":
            assert request.headers["x-amz-copy-source"] == f"/media/upload%20temp/{DIGEST}"
            assert request.headers["x-amz-copy-source-if-match"] == '"old-2"'
            assert "x-amz-copy-source-if-match" in request.url.params["X-Amz-SignedHeaders"]
            assert request.content == b""
            if failure == "source_changed":
                return httpx.Response(412)
            return httpx.Response(200, text='<CopyPartResult><ETag>"new"</ETag></CopyPartResult>')
        assert request.headers["If-None-Match"] == "*"
        assert ET.fromstring(request.content).findtext("Part/ETag") == '"new"'
        if failure == "destination_exists":
            return httpx.Response(412)
        return httpx.Response(200, text="<CompleteMultipartUploadResult/>")

    store = s3(handle)
    args = (f"upload temp/{DIGEST}", key, ObjectMeta(4, "old-2", DIGEST), "text/plain")
    if failure:
        with pytest.raises(httpx.HTTPStatusError if failure == "source_changed" else FileExistsError):
            store.promote_verified(*args)
        assert methods[-1] == "DELETE"
    else:
        store.promote_verified(*args)
        assert methods == ["POST", "PUT", "POST"]


def test_promote_empty_object():
    def handle(request):
        assert request.method == "PUT" and request.content == b""
        assert request.headers["If-None-Match"] == "*"
        return httpx.Response(200)

    digest = hashlib.sha256(b"").hexdigest()
    s3(handle).promote_verified("stage", blob_key(digest), ObjectMeta(0, sha256=digest), "text/plain")
