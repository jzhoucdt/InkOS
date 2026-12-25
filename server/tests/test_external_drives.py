import sqlite3
import time
from urllib.parse import parse_qs, urlsplit

from fastapi.testclient import TestClient
import httpx
import pytest

from server.app.db import Database
from server.app.integrations import baidu_netdisk
from server.app.integrations.common import classify_supported_kind, guess_content_type
from server.app.integrations.crypto import (
    IntegrationCryptoError, decrypt_secret, sign_token, verify_token,
)
from server.app.integrations.webdav import validate_webdav_url
from server.app.main import create_app, token_digest


OWNER = {"Authorization": "Bearer owner-token"}
USER = {"Authorization": "Bearer user-token"}


def _access(role):
    return {
        "role": role, "status": "active",
        "entitlements": {"inkos": True, "dailyos": True, "ocr": True},
        "storage_quota_bytes": 100000, "dailyos_used_bytes": 0, "max_file_bytes": 100000,
    }


def _connect_baidu(api):
    auth_url = api.client.get("/api/integrations/baidu/auth-url", headers=OWNER).json()["auth_url"]
    state = parse_qs(urlsplit(auth_url).query)["state"][0]
    response = api.client.get("/api/integrations/baidu/callback",
                              params={"code": "fixture-code", "state": state})
    assert response.status_code == 200, response.text


@pytest.fixture
def api(tmp_path, monkeypatch):
    monkeypatch.setenv("INKOS_OCR_PREWARM", "false")
    monkeypatch.setenv("INKOS_INTEGRATION_SECRET", "fixture-integration-secret")
    monkeypatch.setenv("BAIDU_NETDISK_APP_KEY", "fixture-app-key")
    monkeypatch.setenv("BAIDU_NETDISK_APP_ID", "fixture-app-id")
    monkeypatch.setenv("BAIDU_NETDISK_SECRET_KEY", "fixture-app-secret")
    monkeypatch.setenv("BAIDU_NETDISK_SIGN_KEY", "fixture-sign-key")
    monkeypatch.setenv("BAIDU_NETDISK_REDIRECT_URI", "https://ink.example.test/callback")
    monkeypatch.setenv("BAIDU_NETDISK_OWNER_ONLY", "true")
    records = {"owner": _access("owner"), "user": _access("user")}
    baidu_requests = []
    webdav_requests = []
    stream_responses = []

    def baidu(request):
        baidu_requests.append(request)
        if request.url.host == "openapi.baidu.com" and request.url.path.endswith("/token"):
            grant = request.url.params.get("grant_type")
            if grant == "authorization_code":
                return httpx.Response(200, json={
                    "access_token": "fixture-access-token", "refresh_token": "fixture-refresh-token",
                    "scope": "basic,netdisk", "expires_in": 3600,
                })
            if grant == "refresh_token":
                return httpx.Response(200, json={
                    "access_token": "fixture-refreshed-access", "refresh_token": "fixture-refreshed-refresh",
                    "scope": "basic,netdisk", "expires_in": 3600,
                })
        if request.url.path.endswith("/nas"):
            return httpx.Response(200, json={"netdisk_name": "Fixture account", "vip_type": 2,
                                             "avatar_url": "https://img.example.test/a.png"})
        if request.url.path.endswith("/file"):
            if request.url.params.get("method") == "search":
                return httpx.Response(200, json={"list": [
                    {"fs_id": 21, "server_filename": "notes.docx", "path": "/notes.docx", "size": 12},
                ]})
            return httpx.Response(200, json={"list": [
                {"fs_id": 11, "server_filename": "movie.mp4", "path": "/movie.mp4", "size": 20,
                 "server_mtime": 1700000000},
                {"fs_id": 12, "server_filename": "slides.ppt", "path": "/slides.ppt", "isdir": 0},
            ]})
        if request.url.path.endswith("/multimedia"):
            if request.url.params.get("fsids") == "[91]":
                return httpx.Response(200, json={"list": [{
                    "dlink": "https://d.pcs.baidu.com/fresh", "server_filename": "fresh.mp4", "size": 88,
                }]})
            if request.url.params.get("fsids") == "[13]":
                return httpx.Response(200, json={"list": [{
                    "dlink": "https://d.pcs.baidu.com/rest/2.0/pcs/file?method=download",
                    "server_filename": "direct.mp4", "size": 12345,
                }]})
            if request.url.params.get("fsids") == "[14]":
                return httpx.Response(200, json={"list": [{
                    "dlink": "https://baidu.com.attacker.invalid/file.mp4",
                    "server_filename": "untrusted.mp4", "size": 1,
                }]})
            return httpx.Response(200, json={"list": [{"dlink": "https://stream.example.test/file.mp4",
                                                          "server_filename": "movie.mp4", "size": 20}]})
        if request.url.host == "stream.example.test":
            if stream_responses:
                status = stream_responses.pop(0)
                return httpx.Response(status, content=b"upstream response")
            return httpx.Response(206, content=b"0123456789abcdef", headers={
                "Content-Range": "bytes 0-15/32", "Accept-Ranges": "bytes",
                "Content-Length": "16", "Content-Type": "application/octet-stream",
            })
        raise AssertionError(f"Unexpected Baidu request {request.method} {request.url}")

    def webdav(request):
        webdav_requests.append(request)
        if request.method == "PROPFIND" and request.headers.get("Depth") == "0":
            return httpx.Response(207, content=b"<d:multistatus xmlns:d='DAV:'/>")
        if request.method == "PROPFIND":
            return httpx.Response(207, content="""<?xml version='1.0'?>
                <D:multistatus xmlns:D='DAV:'>
                  <D:response><D:href>/root/</D:href><D:propstat><D:prop>
                    <D:resourcetype><D:collection/></D:resourcetype>
                  </D:prop></D:propstat></D:response>
                  <D:response><D:href>/root/%E7%9B%AE%E5%BD%95/</D:href><D:propstat><D:prop>
                    <D:resourcetype><D:collection/></D:resourcetype>
                    <D:getcontentlength>0</D:getcontentlength>
                  </D:prop></D:propstat></D:response>
                  <D:response><D:href>/root/%E8%A7%86%E9%A2%91.mp4</D:href><D:propstat><D:prop>
                    <D:resourcetype/><D:getcontentlength>16</D:getcontentlength>
                    <D:getlastmodified>Tue, 14 Nov 2023 22:13:20 GMT</D:getlastmodified>
                  </D:prop></D:propstat></D:response>
                </D:multistatus>""".encode())
        return httpx.Response(206, content=b"456789ab", headers={
            "Content-Range": "bytes 4-11/16", "Accept-Ranges": "bytes", "Content-Length": "8",
            "Content-Type": "application/octet-stream",
        })

    db = Database(f"sqlite:///{(tmp_path / 'integrations.sqlite3').as_posix()}")
    app = create_app(
        db, blob_dir=tmp_path / "blobs", require_auth=True,
        resolve_bearer={"owner-token": "owner", "user-token": "user"}.get,
        access_transport=lambda user_id: records[user_id],
        baidu_transport=httpx.MockTransport(baidu), webdav_transport=httpx.MockTransport(webdav),
    )
    with TestClient(app, base_url="https://ink.example.test") as client:
        yield type("Api", (), {"client": client, "db": db, "requests": baidu_requests,
                               "webdav_requests": webdav_requests, "records": records,
                               "stream_responses": stream_responses})


def test_encrypted_secret_at_rest_and_tampering(api, tmp_path):
    created = api.client.post("/api/integrations/webdav/connections", headers=USER, json={
        "label": "NAS", "base_url": "http://nas.test/root", "username": "reader", "password": "never-store-plain",
    })
    assert created.status_code == 201, created.text
    with sqlite3.connect(api.db.path) as connection:
        ciphertext, = connection.execute(
            "SELECT secret_ciphertext FROM external_drive_connections WHERE id = ?", (created.json()["id"],)
        ).fetchone()
    assert ciphertext.startswith("v1:")
    assert "never-store-plain" not in ciphertext
    assert decrypt_secret(ciphertext) == {"password": "never-store-plain"}
    assert "never-store-plain" not in sqlite3.connect(api.db.path).execute(
        "SELECT secret_ciphertext FROM external_drive_connections WHERE id = ?", (created.json()["id"],)
    ).fetchone()[0]
    tampered = ciphertext[:-2] + "xx"
    with pytest.raises(IntegrationCryptoError):
        decrypt_secret(tampered)


def test_crypto_tokens_and_supported_file_types():
    token = sign_token("purpose-a", {"owner": "alice"}, 60)
    assert verify_token("purpose-a", token)["owner"] == "alice"
    with pytest.raises(IntegrationCryptoError):
        verify_token("purpose-b", token)
    assert classify_supported_kind("file.PPT", False) == "pptx"
    assert classify_supported_kind("folder.pdf", True) is None
    assert guess_content_type("movie.mp4", "application/octet-stream") == "video/mp4"


def test_baidu_owner_only_can_be_disabled(api, monkeypatch):
    monkeypatch.setenv("BAIDU_NETDISK_OWNER_ONLY", "false")
    response = api.client.get("/api/integrations/baidu/auth-url", headers=USER)
    assert response.status_code == 200
    status = api.client.get("/api/integrations/status", headers=USER).json()
    assert status["baidu"]["allowed_for_user"] is True


@pytest.mark.parametrize("url", [
    "http://169.254.169.254/latest/meta-data/", "http://100.100.100.200/",
    "file:///etc/passwd", "ftp://nas.local",
])
def test_webdav_ssrf_rejects_metadata_and_non_http(url):
    with pytest.raises(ValueError):
        validate_webdav_url(url, resolve_dns=False)


def test_baidu_owner_guard_oauth_files_refresh_stream_download_disconnect(api, monkeypatch):
    denied = api.client.get("/api/integrations/baidu/auth-url", headers=USER)
    assert denied.status_code == 403
    assert denied.json()["code"] == "BAIDU_OWNER_ONLY"
    user_status = api.client.get("/api/integrations/status", headers=USER).json()
    assert user_status["baidu"]["allowed_for_user"] is False
    assert user_status["baidu"]["connected"] is False
    auth_url = api.client.get("/api/integrations/baidu/auth-url", headers=OWNER)
    assert auth_url.status_code == 200
    state = parse_qs(urlsplit(auth_url.json()["auth_url"]).query)["state"][0]
    for invalid_state in ("bad", state + "tampered", sign_token("other", {"owner": "owner"}, 60),
                          sign_token("baidu_oauth_state", {"owner": "owner"}, -1)):
        response = api.client.get("/api/integrations/baidu/callback", params={"code": "code", "state": invalid_state})
        assert response.status_code == 400
    assert api.client.get("/api/integrations/baidu/callback", params={"code": "code"}).status_code == 400
    callback = api.client.get("/api/integrations/baidu/callback", params={"code": "fixture-code", "state": state})
    assert callback.status_code == 200
    assert "inkos:baidu-connected" in callback.text
    replay = api.client.get("/api/integrations/baidu/callback", params={"code": "fixture-code", "state": state})
    assert replay.status_code == 400
    mismatch_url = api.client.get("/api/integrations/baidu/auth-url", headers=OWNER).json()["auth_url"]
    mismatch_state = parse_qs(urlsplit(mismatch_url).query)["state"][0]
    mismatch = api.client.get("/api/integrations/baidu/callback",
                              params={"code": "fixture-code", "state": mismatch_state}, headers=USER)
    assert mismatch.status_code == 403
    cookie_state_url = api.client.get("/api/integrations/baidu/auth-url", headers=OWNER).json()["auth_url"]
    cookie_state = parse_qs(urlsplit(cookie_state_url).query)["state"][0]
    now = int(time.time())
    api.db.put_session(token_digest("fixture-user-cookie"), "user", now + 600, now)
    api.client.cookies.set("inkos_session", "fixture-user-cookie")
    cookie_mismatch = api.client.get("/api/integrations/baidu/callback",
                                     params={"code": "fixture-code", "state": cookie_state})
    api.client.cookies.delete("inkos_session")
    assert cookie_mismatch.status_code == 403
    status = api.client.get("/api/integrations/status", headers=OWNER).json()
    assert status["baidu"]["connected"] is True
    assert status["baidu"]["account"]["nickname"] == "Fixture account"
    with sqlite3.connect(api.db.path) as connection:
        ciphertext, = connection.execute("SELECT secret_ciphertext FROM external_drive_connections WHERE provider='baidu'").fetchone()
    assert ciphertext.startswith("v1:")
    assert "fixture-access-token" not in ciphertext and "fixture-refresh-token" not in ciphertext

    files = api.client.get("/api/integrations/baidu/files", headers=OWNER)
    assert files.status_code == 200, files.text
    assert api.requests[-1].extensions["timeout"] == {
        "connect": 10.0, "read": 30.0, "write": 10.0, "pool": 10.0,
    }
    assert files.json()["items"][0]["supported_kind"] == "video"
    assert api.client.get("/api/integrations/baidu/files?search=notes", headers=OWNER).json()["items"][0]["supported_kind"] == "docx"
    record = api.db.external_drive_list("owner", "baidu")[0]
    api.db.external_drive_update("owner", record["id"], {"expires_at": int(time.time()) + 1})
    refreshed = api.client.get("/api/integrations/baidu/files", headers=OWNER)
    assert refreshed.status_code == 200
    assert any(r.url.params.get("grant_type") == "refresh_token" for r in api.requests if r.url.path.endswith("/token"))

    ticket = api.client.post("/api/integrations/baidu/stream-ticket/11", headers=OWNER).json()
    assert api.client.get("/api/integrations/baidu/stream/12?ticket=" + ticket["ticket"]).status_code == 403
    assert api.client.get(ticket["stream_url"], headers=USER).status_code == 403
    stream = api.client.get(ticket["stream_url"], headers={**OWNER, "Range": "bytes=0-15"})
    assert stream.status_code == 206
    assert stream.headers["cache-control"] == "private, max-age=300"
    assert stream.headers["content-range"] == "bytes 0-15/32"
    assert stream.headers["accept-ranges"] == "bytes"
    upstream = [r for r in api.requests if r.url.host == "stream.example.test"][-1]
    assert upstream.headers["user-agent"] == "pan.baidu.com"
    assert upstream.extensions["timeout"] == {
        "connect": 10.0, "read": 30.0, "write": 10.0, "pool": 10.0,
    }
    download = api.client.get("/api/integrations/baidu/download/11", headers=OWNER)
    assert download.status_code == 206 and download.content == b"0123456789abcdef"
    assert "attachment" in download.headers["content-disposition"]

    direct = api.client.post("/api/integrations/baidu/direct-link", headers=OWNER, json={"fs_id": 13})
    assert direct.status_code == 200, direct.text
    assert direct.headers["cache-control"] == "private, no-store"
    assert direct.json()["dlink"] == "https://d.pcs.baidu.com/rest/2.0/pcs/file?method=download"
    assert "access_token=fixture-refreshed-access" in direct.json()["access_token_url"]
    assert direct.json()["headers"] == {"User-Agent": "pan.baidu.com"}
    assert direct.json()["filename"] == "direct.mp4"
    assert direct.json()["size"] == 12345
    assert direct.json()["content_type"] == "video/mp4"
    assert direct.json()["expires_at"] > int(time.time())
    untrusted_link = api.client.post("/api/integrations/baidu/direct-link", headers=OWNER,
                                     json={"fs_id": 14})
    assert untrusted_link.status_code == 502
    assert len([r for r in api.requests if r.url.path.endswith("/multimedia")]) == 3
    assert api.client.delete("/api/integrations/baidu/disconnect", headers=OWNER).status_code == 200
    assert api.db.external_drive_list("owner", "baidu") == []


def test_webdav_files_ticket_range_and_cross_user_isolation(api):
    created = api.client.post("/api/integrations/webdav/connections", headers=USER, json={
        "label": "NAS", "base_url": "http://nas.test/root", "username": "reader", "password": "nas-password",
    })
    assert created.status_code == 201
    conn_id = created.json()["id"]
    assert api.client.get(f"/api/integrations/webdav/{conn_id}/files?dir=%2F..%2Fsecret", headers=USER).status_code == 400
    files = api.client.get(f"/api/integrations/webdav/{conn_id}/files", headers=USER)
    assert files.status_code == 200, files.text
    items = files.json()["items"]
    assert items[0]["is_dir"] and items[0]["name"] == "目录"
    assert items[1]["name"] == "视频.mp4" and items[1]["size"] == 16
    assert items[1]["supported_kind"] == "video"
    assert api.webdav_requests[0].headers["Depth"] == "0"
    assert api.webdav_requests[0].headers.get("Authorization", "").startswith("Basic ")
    assert api.webdav_requests[1].headers["Depth"] == "1"

    ticket = api.client.post(f"/api/integrations/webdav/{conn_id}/stream-ticket", headers=USER,
                             json={"path": "/a.mp4"}).json()
    mismatched = api.client.get(f"/api/integrations/webdav/{conn_id}/stream?path=%2Fb.mp4&ticket={ticket['ticket']}")
    assert mismatched.status_code == 403
    cross_user = api.client.get(ticket["stream_url"], headers=OWNER)
    assert cross_user.status_code == 403
    stream = api.client.get(ticket["stream_url"] + "&download=1", headers={**USER, "Range": "bytes=4-11"})
    assert stream.status_code == 206 and stream.content == b"456789ab"
    assert stream.headers["content-range"] == "bytes 4-11/16"
    assert "attachment" in stream.headers["content-disposition"]
    assert api.client.get(f"/api/integrations/webdav/{conn_id}/files", headers=OWNER).status_code == 404
    assert api.client.delete(f"/api/integrations/webdav/connections/{conn_id}", headers=OWNER).status_code == 404
    assert api.client.delete(f"/api/integrations/webdav/connections/{conn_id}", headers=USER).status_code == 200


def test_baidu_direct_link_cache_expiry_and_force_refresh(api):
    _connect_baidu(api)
    key = ("owner", "91")
    cached_expiry = int(time.time()) + 137
    baidu_netdisk._DLINK_CACHE[key] = (
        cached_expiry, "https://d.pcs.baidu.com/cached", "cached.mp4", 88, "video/mp4",
    )
    before = len([request for request in api.requests if request.url.path.endswith("/multimedia")])

    cached = api.client.post("/api/integrations/baidu/direct-link", headers=OWNER,
                             json={"fs_id": 91})
    assert cached.status_code == 200, cached.text
    assert cached.json()["expires_at"] == cached_expiry
    assert len([request for request in api.requests if request.url.path.endswith("/multimedia")]) == before

    refreshed = api.client.post("/api/integrations/baidu/direct-link", headers=OWNER,
                                json={"fs_id": 91, "force_refresh": True})
    assert refreshed.status_code == 200, refreshed.text
    assert refreshed.json()["filename"] == "fresh.mp4"
    assert len([request for request in api.requests if request.url.path.endswith("/multimedia")]) == before + 1


@pytest.mark.parametrize("upstream_status", [401, 403, 410])
def test_baidu_stream_evicts_dlink_and_retries_once(api, upstream_status):
    _connect_baidu(api)
    fs_id = 92 + upstream_status
    api.stream_responses.extend([upstream_status])
    ticket = api.client.post(f"/api/integrations/baidu/stream-ticket/{fs_id}", headers=OWNER).json()
    response = api.client.get(ticket["stream_url"], headers=OWNER)
    assert response.status_code == 206, response.text
    assert response.content == b"0123456789abcdef"
    dlink_requests = [request for request in api.requests if request.url.path.endswith("/multimedia")]
    assert len([request for request in dlink_requests if request.url.params.get("fsids") == f"[{fs_id}]"]) == 2


def test_baidu_open_ended_range_is_bounded_to_file_size(api):
    _connect_baidu(api)
    ticket = api.client.post("/api/integrations/baidu/stream-ticket/11", headers=OWNER).json()
    response = api.client.get(ticket["stream_url"], headers={**OWNER, "Range": "bytes=3-"})
    assert response.status_code == 206
    upstream = [request for request in api.requests if request.url.host == "stream.example.test"][-1]
    assert upstream.headers["Range"] == "bytes=3-19"
