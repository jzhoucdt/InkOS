from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
from threading import Event
import time

from fastapi.testclient import TestClient
import pytest
from starlette.websockets import WebSocketDisconnect

from server.app import main
from server.app.db import Database
from server.app.p2p_signaling import P2PSignalingHub


FIRST = {"Authorization": "Bearer first-token"}
SECOND = {"Authorization": "Bearer second-token"}
BLOB_HEADERS = {
    "accept-ranges": "bytes",
    "cache-control": "private, max-age=31536000, immutable",
}
UPLOADS = "/api/blobs/uploads"
P2P = "/api/p2p"


@pytest.fixture
def db():
    return Database("sqlite:///:memory:")


@pytest.fixture
def make_app(db, tmp_path):
    accounts = {"first-token": "first", "second-token": "second"}

    def make(**options):
        return main.create_app(
            db, require_auth=True, resolve_bearer=accounts.get, blob_dir=tmp_path / "blobs", **options,
        )

    return make


@pytest.fixture
def client(make_app):
    with TestClient(make_app()) as test_client:
        yield test_client


class Clock:
    now = 100.0

    def __call__(self):
        return self.now


def test_temporary_blob_directory_is_removed_on_shutdown(db, tmp_path, monkeypatch):
    monkeypatch.delenv("INKOS_BLOB_DIR", raising=False)
    monkeypatch.setattr(main.tempfile, "tempdir", str(tmp_path))
    app = main.create_app(db, require_auth=False)
    directory = app.state.blob_dir
    contents = b"temporary blob"
    sha256 = hashlib.sha256(contents).hexdigest()

    assert directory.parent == tmp_path
    with TestClient(app) as client:
        assert client.put(f"/api/blobs/{sha256}", content=contents).status_code == 200
        assert (directory / sha256).is_file()
    assert not directory.exists()


@pytest.mark.parametrize("legacy", [False, True], ids=["disk", "sqlite"])
def test_blob_head_and_ranges(client, db, legacy):
    contents = bytes(range(256)) * 8
    sha256 = hashlib.sha256(contents).hexdigest()
    url = f"/api/blobs/{sha256}"
    file_path = client.app.state.blob_dir / sha256
    headers = {**BLOB_HEADERS, "etag": f'"{sha256}"', "content-length": str(len(contents))}

    assert client.head(url, headers=FIRST).status_code == 404
    if legacy:
        assert db.put_blob("first", sha256, contents)
        assert not file_path.exists()
    else:
        put = client.put(url, headers=FIRST, content=iter((contents[:500], contents[500:])))
        assert put.status_code == 200
        assert put.json() == {"sha256": sha256, "stored": True}
        assert file_path.read_bytes() == contents
        assert db.get_blob("first", sha256) is None

    head = client.head(url, headers={**FIRST, "Range": "bytes=0-1023"})
    assert head.status_code == 200
    assert head.content == b""
    assert {name: head.headers[name] for name in headers} == headers
    assert "content-range" not in head.headers
    assert client.head(url, headers=SECOND).status_code == 404
    assert client.get(url, headers={**SECOND, "Range": "bytes=0-1"}).status_code == 404

    full = client.get(url, headers=FIRST)
    assert full.status_code == 200
    assert full.content == contents
    assert {name: full.headers[name] for name in headers} == headers

    for range_header, start, end in (
        ("bytes=0-1023", 0, 1023),
        ("bytes=100-", 100, len(contents) - 1),
        ("bytes=-256", len(contents) - 256, len(contents) - 1),
        ("bytes=-999999", 0, len(contents) - 1),
        ("bytes=100-999999", 100, len(contents) - 1),
    ):
        partial = client.get(url, headers={**FIRST, "Range": range_header})
        assert partial.status_code == 206, range_header
        assert partial.headers["content-range"] == f"bytes {start}-{end}/{len(contents)}"
        assert partial.headers["content-length"] == str(end - start + 1)
        assert {name: partial.headers[name] for name in BLOB_HEADERS} == BLOB_HEADERS
        assert partial.headers["etag"] == headers["etag"]
        assert partial.content == contents[start:end + 1]

    for range_header in ("bytes=999999-", "bytes=50-10", "bytes=-0", "items=0-10", "bytes=0-1,2-3"):
        invalid = client.get(url, headers={**FIRST, "Range": range_header})
        assert invalid.status_code == 416, range_header
        assert invalid.headers["content-range"] == f"bytes */{len(contents)}"
        assert invalid.headers["accept-ranges"] == "bytes"
        assert invalid.headers["etag"] == headers["etag"]


def test_empty_blob(client):
    sha256 = hashlib.sha256(b"").hexdigest()
    url = f"/api/blobs/{sha256}"
    assert client.put(url, headers=FIRST, content=b"").status_code == 200
    full = client.get(url, headers=FIRST)
    assert full.status_code == 200
    assert full.content == b""
    assert full.headers["content-length"] == "0"
    ranged = client.get(url, headers={**FIRST, "Range": "bytes=0-"})
    assert ranged.status_code == 416
    assert ranged.headers["content-range"] == "bytes */0"


def test_oversized_blob_is_not_published(client, monkeypatch):
    monkeypatch.setattr(main, "MAX_BLOB_BYTES", 5)
    contents = b"123456"
    sha256 = hashlib.sha256(contents).hexdigest()
    url = f"/api/blobs/{sha256}"
    paths_before = set(client.app.state.blob_dir.iterdir())

    assert client.put(url, headers=FIRST, content=iter((contents[:3], contents[3:]))).status_code == 413
    assert set(client.app.state.blob_dir.iterdir()) == paths_before
    assert client.head(url, headers=FIRST).status_code == 404


def upload_init_body(contents, chunk_size):
    return {
        "sha256": hashlib.sha256(contents).hexdigest(),
        "totalSize": len(contents),
        "chunkSize": chunk_size,
        "contentType": "application/octet-stream",
    }


def init_upload(client, body):
    initialized = client.post(UPLOADS, headers=FIRST, json=body)
    assert initialized.status_code == 200
    return initialized.json()


def test_resumable_upload_and_account_deduplication(client):
    contents = b"abcdefghijklmn"
    body = upload_init_body(contents, 5)
    session = init_upload(client, body)
    upload_id = session["uploadId"]
    url = f"{UPLOADS}/{upload_id}"
    assert session == {"uploadId": upload_id, "chunkSize": 5, "uploadedChunks": [], "status": "uploading"}

    for index, part, uploaded in ((2, contents[10:], [2]), (0, contents[:5], [0, 2])):
        response = client.put(f"{url}/chunks/{index}", headers=FIRST, content=part)
        assert response.status_code == 200
        assert response.json() == {
            "uploadId": upload_id, "index": index, "size": len(part), "uploadedChunks": uploaded,
        }

    resumed = init_upload(client, {**body, "chunkSize": 8})
    assert resumed == {**session, "uploadedChunks": [0, 2]}
    missing = client.post(f"{url}/complete", headers=FIRST)
    assert missing.status_code == 409
    assert missing.json() == {"detail": {"message": "Missing upload chunks", "missingChunks": [1]}}
    assert client.put(f"{url}/chunks/1", headers=FIRST, content=contents[5:10]).status_code == 200

    complete = client.post(f"{url}/complete", headers=FIRST)
    assert complete.status_code == 200
    assert complete.json() == {
        "sha256": body["sha256"], "stored": True, "size": len(contents), "status": "completed",
    }
    duplicate = client.post(f"{url}/complete", headers=FIRST)
    assert duplicate.status_code == 200
    assert duplicate.json()["status"] == "completed"
    ranged = client.get(f"/api/blobs/{body['sha256']}", headers={**FIRST, "Range": "bytes=3-11"})
    assert ranged.status_code == 206
    assert ranged.content == contents[3:12]

    assert init_upload(client, body) == {"status": "exists", "sha256": body["sha256"]}
    other = client.post(UPLOADS, headers=SECOND, json=body)
    assert other.status_code == 200
    assert other.json()["status"] == "uploading"


def test_late_chunk_after_completion_is_idempotent(client):
    contents = b"abcdefghij"
    body = upload_init_body(contents, 5)
    upload_id = init_upload(client, body)["uploadId"]
    url = f"{UPLOADS}/{upload_id}"
    assert client.put(f"{url}/chunks/0", headers=FIRST, content=contents[:5]).status_code == 200
    assert client.put(f"{url}/chunks/1", headers=FIRST, content=contents[5:]).status_code == 200
    assert client.post(f"{url}/complete", headers=FIRST).status_code == 200

    late = client.put(f"{url}/chunks/1", headers=FIRST, content=contents[5:])
    assert late.status_code == 200
    assert late.json()["status"] == "completed"
    assert late.json()["alreadyExists"] is True


def test_duplicate_sessions_same_blob_are_idempotent_after_first_completion(client):
    contents = b"abcdefghij"
    body = upload_init_body(contents, 5)
    first = init_upload(client, body)["uploadId"]
    second = init_upload(client, {**body, "totalSize": len(contents) + 1})["uploadId"]
    foreign = client.post(UPLOADS, headers=SECOND, json=body).json()["uploadId"]
    assert client.put(f"{UPLOADS}/{first}/chunks/0", headers=FIRST, content=contents[:5]).status_code == 200
    assert client.put(f"{UPLOADS}/{first}/chunks/1", headers=FIRST, content=contents[5:]).status_code == 200
    assert client.post(f"{UPLOADS}/{first}/complete", headers=FIRST).status_code == 200
    assert client.post(f"{UPLOADS}/{first}/complete", headers=SECOND).status_code == 404
    assert client.post(f"{UPLOADS}/{foreign}/complete", headers=SECOND).status_code == 409
    assert client.get(f"/api/blobs/{body['sha256']}", headers=SECOND).status_code == 404

    for index, part in enumerate((contents[:5], contents[5:])):
        response = client.put(f"{UPLOADS}/{second}/chunks/{index}", headers=FIRST, content=part)
        assert response.status_code == 200
        assert response.json()["status"] == "completed"
    completed = client.post(f"{UPLOADS}/{second}/complete", headers=FIRST)
    assert completed.status_code == 200
    assert completed.json()["status"] == "completed"


def test_chunk_upload_checks_owner_size_and_digest(client):
    contents = b"abcdefghij"
    body = upload_init_body(contents, 5)
    upload_id = init_upload(client, body)["uploadId"]
    url = f"{UPLOADS}/{upload_id}"
    assert client.put(f"{url}/chunks/0", headers=SECOND, content=contents[:5]).status_code == 404
    assert client.post(f"{url}/complete", headers=SECOND).status_code == 404

    assert client.put(f"{url}/chunks/0", headers=FIRST, content=contents[:4]).status_code == 400
    assert client.put(f"{url}/chunks/0", headers=FIRST, content=contents[:6]).status_code in (400, 413)
    assert client.put(f"{url}/chunks/0", headers=FIRST, content=b"12345").status_code == 200
    assert client.put(f"{url}/chunks/1", headers=FIRST, content=contents[5:]).status_code == 200

    complete = client.post(f"{url}/complete", headers=FIRST)
    assert complete.status_code == 422
    assert not (client.app.state.blob_dir / body["sha256"]).exists()
    assert client.get(f"/api/blobs/{body['sha256']}", headers=FIRST).status_code == 404
    assert client.put(f"{url}/chunks/0", headers=FIRST, content=contents[:5]).status_code == 200
    assert client.post(f"{url}/complete", headers=FIRST).status_code == 200


def test_chunk_upload_with_no_chunks(client):
    body = upload_init_body(b"", 5)
    upload_id = init_upload(client, body)["uploadId"]
    url = f"{UPLOADS}/{upload_id}"
    assert client.put(f"{url}/chunks/0", headers=FIRST, content=b"").status_code in (400, 422)
    result = client.post(f"{url}/complete", headers=FIRST)
    assert result.status_code == 200
    assert result.json() == {"sha256": body["sha256"], "stored": True, "size": 0, "status": "completed"}


def test_expired_upload_session_cleanup(make_app):
    app = make_app(upload_ttl_seconds=60)
    with TestClient(app) as client:
        body = upload_init_body(b"abc", 3)
        upload_id = init_upload(client, body)["uploadId"]
        session_dir = app.state.upload_store.upload_root / upload_id
        meta_path = session_dir / "meta.json"
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        meta["updatedAt"] = time.time() - 61
        meta_path.write_text(json.dumps(meta), encoding="utf-8")

        assert init_upload(client, body)["uploadId"] != upload_id
        assert not session_dir.exists()
        assert client.put(f"{UPLOADS}/{upload_id}/chunks/0", headers=FIRST, content=b"abc").status_code == 404


def presence(client, device, *, headers=FIRST, **fields):
    response = client.post(f"{P2P}/presence", headers=headers, json={"deviceId": device, **fields})
    assert response.status_code == 200
    return response.json()


def signal(client, sender, receiver, *, kind="offer", headers=FIRST, payload=None):
    body = {"fromDeviceId": sender, "type": kind, "payload": payload if payload is not None else {}}
    if receiver is not None:
        body["toDeviceId"] = receiver
    return client.post(f"{P2P}/signal", headers=headers, json=body)


def poll(client, device, *, headers=FIRST, timeout=0):
    response = client.get(f"{P2P}/signal/poll", headers=headers, params={"deviceId": device, "timeout": timeout})
    assert response.status_code == 200
    return response.json()["messages"]


def test_p2p_presence_filters_and_expires(make_app):
    clock = Clock()
    with TestClient(make_app(p2p_hub=P2PSignalingHub(clock=clock))) as client:
        sha256 = hashlib.sha256(b"sample").hexdigest()
        assert presence(client, "first", label="First", capabilities=["rtc"], availableBlobs=[sha256]) == {
            "deviceId": "first", "ttlSeconds": 45.0, "peers": [],
        }
        second = presence(client, "second", queryBlob=sha256)
        assert second["matchingPeers"] == ["first"]
        peer, = second["peers"]
        assert {
            key: peer[key] for key in ("deviceId", "label", "capabilities", "blobCount", "lastSeenAt")
        } == {"deviceId": "first", "label": "First", "capabilities": ["rtc"], "blobCount": 1, "lastSeenAt": 100.0}
        assert "availableBlobs" not in peer

        peers = client.get(f"{P2P}/peers", headers=FIRST, params={"deviceId": "second", "hasBlob": sha256})
        assert peers.json() == {"peers": [peer]}
        assert client.get(f"{P2P}/peers", headers=FIRST, params={"deviceId": "first", "hasBlob": sha256}).json() == {
            "peers": [],
        }

        clock.now += 30
        assert poll(client, "second") == []
        clock.now += 16
        peers = client.get(f"{P2P}/peers", headers=FIRST).json()["peers"]
        assert [peer["deviceId"] for peer in peers] == ["second"]


def test_p2p_presence_and_signals_are_account_isolated(client):
    presence(client, "shared", label="First account")
    presence(client, "first-only")
    assert client.get(f"{P2P}/peers", headers=SECOND).json() == {"peers": []}
    assert presence(client, "shared", headers=SECOND, label="Second account")["peers"] == []

    missed = signal(client, "shared", "first-only", headers=SECOND)
    assert missed.status_code == 200
    assert missed.json()["delivered"] == 0
    assert poll(client, "first-only") == []

    sent = signal(client, "first-only", "shared")
    assert sent.status_code == 200
    assert sent.json()["recipients"] == ["shared"]
    assert poll(client, "shared", headers=SECOND) == []
    assert [message["messageId"] for message in poll(client, "shared")] == [sent.json()["messageId"]]


def test_p2p_signals_target_broadcast_and_wake_a_long_poll(client, monkeypatch):
    for device in ("one", "two", "three"):
        presence(client, device)
    hub = client.app.state.p2p_hub
    original_poll = hub.poll
    waiting = Event()

    async def observe_poll(account, device_id, timeout):
        waiting.set()
        return await original_poll(account, device_id, timeout)

    monkeypatch.setattr(hub, "poll", observe_poll)
    with ThreadPoolExecutor(max_workers=1) as executor:
        started = time.monotonic()
        pending = executor.submit(poll, client, "two", timeout=5)
        assert waiting.wait(timeout=2)
        assert not pending.done()
        sent = signal(client, "one", "two", payload={"sdp": "sample"})
        assert sent.status_code == 200
        received, = pending.result(timeout=2)
        assert time.monotonic() - started < 3
    assert sent.json()["delivered"] == 1
    assert sent.json()["recipients"] == ["two"]
    assert received["messageId"] == sent.json()["messageId"]
    assert received["type"] == "offer"
    assert received["payload"] == {"sdp": "sample"}

    for kind in ("answer", "ice", "blob-have"):
        assert signal(client, "two", "one", kind=kind).status_code == 200
    assert [message["type"] for message in poll(client, "one")] == ["answer", "ice", "blob-have"]

    for destination in (None, "*"):
        broadcast = signal(client, "one", destination, kind="blob-query")
        assert broadcast.status_code == 200
        assert broadcast.json()["delivered"] == 2
        assert set(broadcast.json()["recipients"]) == {"two", "three"}
        for device in ("two", "three"):
            message, = poll(client, device)
            assert message["messageId"] == broadcast.json()["messageId"]
            assert message["type"] == "blob-query"
    assert poll(client, "one") == []


def test_p2p_signal_size_queue_caps_and_expiry(make_app):
    clock = Clock()
    hub = P2PSignalingHub(clock=clock, max_queue_per_device=2, signal_ttl_seconds=10)
    with TestClient(make_app(p2p_hub=hub)) as client:
        for device in ("one", "two", "three"):
            presence(client, device)
        large = signal(client, "one", "two", payload={"data": "é" * (9 * 1024)})
        assert large.status_code == 413
        assert large.json()["detail"] == "Signal payload exceeds 16 KiB limit"

        for index in range(2):
            assert signal(client, "one", "two", payload={"index": index}).status_code == 200
        full = signal(client, "one", "two")
        assert full.status_code == 429
        assert full.json()["detail"] == "Recipient signal queue is full"
        broadcast = signal(client, "one", None, kind="blob-query")
        assert broadcast.status_code == 200
        assert broadcast.json()["recipients"] == ["three"]
        assert [message["payload"] for message in poll(client, "two")] == [{"index": 0}, {"index": 1}]

        clock.now += 11
        assert poll(client, "three") == []
        assert signal(client, "one", "three").json()["delivered"] == 1


def test_p2p_presence_validates_hashes_and_enforces_account_caps(make_app):
    hub = P2PSignalingHub(max_devices_per_account=1, max_available_blobs_per_device=1)
    with TestClient(make_app(p2p_hub=hub)) as client:
        url = f"{P2P}/presence"
        assert client.post(url, headers=FIRST, json={"deviceId": ""}).status_code == 422
        invalid_hash = {"deviceId": "one", "availableBlobs": ["invalid"]}
        assert client.post(url, headers=FIRST, json=invalid_hash).status_code == 422
        advertised = {"deviceId": "one", "availableBlobs": ["a" * 64, "b" * 64]}
        assert client.post(url, headers=FIRST, json=advertised).status_code == 422

        presence(client, "one", availableBlobs=["a" * 64])
        assert client.post(url, headers=FIRST, json={"deviceId": "two"}).status_code == 429
        assert presence(client, "one", label="Updated")["peers"] == []
        assert presence(client, "two", headers=SECOND)["peers"] == []


def test_p2p_websocket_auth_and_delivery(client):
    with pytest.raises(WebSocketDisconnect) as disconnect:
        with client.websocket_connect(f"{P2P}/ws?deviceId=one") as rejected:
            rejected.receive_json()
    assert disconnect.value.code == 4401

    presence(client, "one")
    presence(client, "two")
    with client.websocket_connect(f"{P2P}/ws?deviceId=one&token=first-token") as one:
        with client.websocket_connect(f"{P2P}/ws?deviceId=two", headers=FIRST) as two:
            one.send_json({"type": "offer", "toDeviceId": "two", "payload": {"sdp": "sample"}})
            ack = one.receive_json()
            assert ack["delivered"] == 1
            assert ack["recipients"] == ["two"]
            offer = two.receive_json()
            assert offer["messageId"] == ack["messageId"]
            assert offer["fromDeviceId"] == "one"
            assert offer["toDeviceId"] == "two"
            assert offer["type"] == "offer"
            assert offer["payload"] == {"sdp": "sample"}

            sent = signal(client, "two", "one", kind="ice")
            assert sent.status_code == 200
            ice = one.receive_json()
            assert ice["messageId"] == sent.json()["messageId"]
            assert ice["type"] == "ice"

            one.send_json({"type": "offer", "toDeviceId": "two", "payload": "x" * (17 * 1024)})
            assert one.receive_json()["status"] == 413
            one.send_json({"type": "offer", "fromDeviceId": "two", "toDeviceId": "one"})
            assert one.receive_json()["status"] == 422
