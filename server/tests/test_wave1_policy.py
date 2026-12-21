import asyncio
import time

import httpx
from fastapi.testclient import TestClient

from server.app.config import baidu_web_stream_proxy_mode, web_video_proxy_allowed
from server.app.db import Database
from server.app.integrations.common import build_folder_tree
from server.app.integrations.crypto import encrypt_json, sign_token
from server.app.main import create_app, token_digest


def _access(_account):
    return {
        "role": "user", "status": "active",
        "entitlements": {"inkos": True, "dailyos": True, "ocr": True},
        "storage_quota_bytes": 100000, "dailyos_used_bytes": 0, "max_file_bytes": 100000,
    }


def test_web_stream_proxy_policy_defaults_and_invalid_values(monkeypatch):
    monkeypatch.delenv("BAIDU_WEB_STREAM_PROXY_MODE", raising=False)
    assert baidu_web_stream_proxy_mode() == "owner_only"
    assert web_video_proxy_allowed("owner_only", True, "owner") is True
    assert web_video_proxy_allowed("owner_only", True, "user") is False
    assert web_video_proxy_allowed("all", True, "user") is True
    assert web_video_proxy_allowed("all", False, "owner") is False
    assert web_video_proxy_allowed("disabled", True, "owner") is False
    monkeypatch.setenv("BAIDU_WEB_STREAM_PROXY_MODE", "unexpected")
    assert baidu_web_stream_proxy_mode() == "owner_only"


def test_recursive_tree_is_bounded_and_cycle_safe():
    entries = {
        "/Course": [
            {"id": "folder-a", "name": "Lecture1", "path": "/Course/Lecture1", "is_dir": True},
            {"id": "1", "name": "intro.mp4", "path": "/Course/intro.mp4", "is_dir": False, "size": 12},
        ],
        "/Course/Lecture1": [
            {"id": "folder-loop", "name": "Back", "path": "/Course", "is_dir": True},
            {"id": "2", "name": "notes.pdf", "path": "/Course/Lecture1/notes.pdf", "is_dir": False},
        ],
    }

    async def list_directory(path):
        return entries.get(path, [])

    tree = asyncio.run(build_folder_tree("baidu", "/Course", list_directory))
    assert tree["root_name"] == "Course"
    assert tree["folders"] == ["", "Lecture1", "Lecture1/Back"]
    assert [item["relative_path"] for item in tree["files"]] == ["intro.mp4", "Lecture1/notes.pdf"]
    assert tree["total_count"] == 2
    assert tree["truncated"] is False

    limited = asyncio.run(build_folder_tree("baidu", "/Course", list_directory,
                                            max_depth=1, max_items=2))
    assert limited["total_count"] == 1
    assert limited["truncated"] is True


def _baidu_client(tmp_path, monkeypatch, account_roles=None):
    monkeypatch.setenv("INKOS_OCR_PREWARM", "false")
    monkeypatch.setenv("INKOS_INTEGRATION_SECRET", "wave1-policy-secret")
    monkeypatch.setenv("BAIDU_NETDISK_APP_KEY", "app-key")
    monkeypatch.setenv("BAIDU_NETDISK_SECRET_KEY", "secret-key")
    monkeypatch.setenv("BAIDU_NETDISK_REDIRECT_URI", "https://ink.example.test/callback")
    monkeypatch.setenv("BAIDU_NETDISK_OWNER_ONLY", "false")
    db = Database(f"sqlite:///{(tmp_path / 'baidu-policy.sqlite3').as_posix()}")
    roles = account_roles or {"owner": "owner", "user": "user"}
    requests = []

    def baidu(request):
        requests.append(request)
        if request.url.path.endswith("/file"):
            directory = request.url.params.get("dir", "/")
            start = int(request.url.params.get("start", "0"))
            if directory == "/Course":
                files = ([{"fs_id": 50, "server_filename": "Lecture", "path": "/Course/Lecture",
                           "isdir": 1}] + [
                    {"fs_id": 100 + index, "server_filename": f"part-{index:03}.mp4",
                     "path": f"/Course/part-{index:03}.mp4", "size": 10}
                    for index in range(101)
                ])
            elif directory == "/Course/Lecture":
                files = [
                    {"fs_id": 52, "server_filename": "Sub", "path": "/Course/Lecture/Sub", "isdir": 1},
                    {"fs_id": 51, "server_filename": "notes.pdf",
                     "path": "/Course/Lecture/notes.pdf", "size": 20},
                ]
            elif directory == "/Course/Lecture/Sub":
                files = [{"fs_id": 53, "server_filename": "final.docx",
                          "path": "/Course/Lecture/Sub/final.docx", "size": 25}]
            else:
                files = []
            limit = int(request.url.params.get("limit", "100"))
            return httpx.Response(200, json={"list": files[start:start + limit]})
        if request.url.path.endswith("/multimedia"):
            fs_ids = request.url.params.get("fsids")
            filename = "direct.mp4" if fs_ids == "[901]" else "movie.mp4"
            return httpx.Response(200, json={"list": [{
                "dlink": "https://d.pcs.baidu.com/file.mp4",
                "server_filename": filename, "size": 123,
            }]})
        if request.url.host == "d.pcs.baidu.com":
            return httpx.Response(206, content=b"video-data", headers={
                "Content-Range": "bytes 0-9/10", "Accept-Ranges": "bytes",
                "Content-Type": "video/mp4",
            })
        raise AssertionError(f"Unexpected Baidu request {request.method} {request.url}")

    app = create_app(
        db, blob_dir=tmp_path / "blobs", require_auth=True,
        resolve_bearer={"owner-token": "owner", "user-token": "user"}.get,
        access_transport=lambda account: {**_access(roles[account]), "role": roles[account]},
        baidu_transport=httpx.MockTransport(baidu),
    )
    client = TestClient(app)
    client.__enter__()
    now = int(time.time())
    for account in roles:
        db.external_drive_upsert_baidu(
            account, "Fixture Baidu", secret_ciphertext=encrypt_json({"access_token": f"token-{account}"}),
            expires_at=now + 3600, now=now,
        )
    return client, db, requests


def _issue_user_ticket(client, owner="user", fs_id="901"):
    return sign_token("external_stream_ticket", {
        "owner": owner, "provider": "baidu", "fs_id": str(fs_id),
    }, 900)


def test_baidu_video_proxy_owner_only_keeps_download_and_direct_link(monkeypatch, tmp_path):
    monkeypatch.setenv("BAIDU_WEB_STREAM_PROXY_MODE", "owner_only")
    client, _db, requests = _baidu_client(tmp_path, monkeypatch)
    owner_headers = {"Authorization": "Bearer owner-token"}
    user_headers = {"Authorization": "Bearer user-token"}
    try:
        owner_ticket = client.post("/api/integrations/baidu/stream-ticket/901", headers=owner_headers)
        assert owner_ticket.status_code == 200
        owner_stream = client.get(owner_ticket.json()["stream_url"], headers=owner_headers)
        assert owner_stream.status_code == 206
        owner_download = client.get("/api/integrations/baidu/download/901", headers=owner_headers)
        assert owner_download.status_code == 206
        assert owner_download.content == b"video-data"

        before = len(requests)
        denied_ticket = client.post("/api/integrations/baidu/stream-ticket/901", headers=user_headers)
        assert denied_ticket.status_code == 403
        assert denied_ticket.json()["code"] == "DESKTOP_REQUIRED"
        user_ticket = _issue_user_ticket(client)
        denied_stream = client.get(
            f"/api/integrations/baidu/stream/901?ticket={user_ticket}", headers=user_headers,
        )
        assert denied_stream.status_code == 403
        assert denied_stream.json()["code"] == "DESKTOP_REQUIRED"
        denied_download = client.get("/api/integrations/baidu/download/901", headers=user_headers)
        assert denied_download.status_code == 403
        assert denied_download.json()["code"] == "DESKTOP_REQUIRED"
        assert len(requests) == before

        direct = client.post("/api/integrations/baidu/direct-link", headers=user_headers,
                             json={"fs_id": 901})
        assert direct.status_code == 200
    finally:
        client.close()


def test_baidu_video_proxy_disabled_blocks_owner_but_not_direct_link(monkeypatch, tmp_path):
    monkeypatch.setenv("BAIDU_WEB_STREAM_PROXY_MODE", "disabled")
    client, _db, requests = _baidu_client(tmp_path, monkeypatch)
    owner_headers = {"Authorization": "Bearer owner-token"}
    try:
        before = len(requests)
        ticket = client.post("/api/integrations/baidu/stream-ticket/901", headers=owner_headers)
        assert ticket.status_code == 403
        assert ticket.json()["code"] == "DESKTOP_REQUIRED"
        minted = _issue_user_ticket(client, owner="owner")
        stream = client.get(f"/api/integrations/baidu/stream/901?ticket={minted}")
        assert stream.status_code == 403
        assert stream.json()["code"] == "DESKTOP_REQUIRED"
        download = client.get("/api/integrations/baidu/download/901", headers=owner_headers)
        assert download.status_code == 403
        assert download.json()["code"] == "DESKTOP_REQUIRED"
        assert len(requests) == before

        direct = client.post("/api/integrations/baidu/direct-link", headers=owner_headers,
                             json={"fs_id": 901})
        assert direct.status_code == 200
    finally:
        client.close()


def test_baidu_video_proxy_all_allows_non_owner(monkeypatch, tmp_path):
    monkeypatch.setenv("BAIDU_WEB_STREAM_PROXY_MODE", "all")
    client, _db, _requests = _baidu_client(tmp_path, monkeypatch)
    user_headers = {"Authorization": "Bearer user-token"}
    try:
        ticket = client.post("/api/integrations/baidu/stream-ticket/901", headers=user_headers)
        assert ticket.status_code == 200
        stream = client.get(ticket.json()["stream_url"], headers=user_headers)
        assert stream.status_code == 206
        download = client.get("/api/integrations/baidu/download/901", headers=user_headers)
        assert download.status_code == 206
        assert download.content == b"video-data"
    finally:
        client.close()


def test_baidu_tree_get_post_pagination_and_limits(monkeypatch, tmp_path):
    monkeypatch.setenv("BAIDU_WEB_STREAM_PROXY_MODE", "owner_only")
    client, _db, requests = _baidu_client(tmp_path, monkeypatch)
    headers = {"Authorization": "Bearer owner-token"}
    try:
        get_response = client.get(
            "/api/integrations/baidu/tree?dir=%2FCourse&max_depth=3&max_items=150", headers=headers,
        )
        assert get_response.status_code == 200, get_response.text
        tree = get_response.json()
        assert set(tree) == {"provider", "root_path", "root_name", "folders", "files", "total_count", "truncated"}
        assert tree["provider"] == "baidu"
        assert tree["root_path"] == "/Course"
        assert tree["root_name"] == "Course"
        assert tree["folders"] == ["", "Lecture", "Lecture/Sub"]
        assert tree["total_count"] == 103
        assert tree["truncated"] is False
        assert "Lecture/notes.pdf" in [item["relative_path"] for item in tree["files"]]
        assert "Lecture/Sub/final.docx" in [item["relative_path"] for item in tree["files"]]

        paged = client.get(
            "/api/integrations/baidu/tree?dir=%2FCourse&max_depth=3&max_items=102", headers=headers,
        ).json()
        assert paged["total_count"] == 101
        assert paged["truncated"] is True
        root_pages = [request for request in requests if request.url.path.endswith("/file")
                      and request.url.params.get("dir") == "/Course"]
        assert [request.url.params.get("start") for request in root_pages[-2:]] == ["0", "100"]

        post_response = client.post("/api/integrations/baidu/tree", headers=headers, json={
            "dir": "/Course", "max_depth": 3, "max_items": 10,
        })
        assert post_response.status_code == 200, post_response.text
        bounded = post_response.json()
        assert bounded["root_name"] == "Course"
        assert bounded["total_count"] == 9
        assert bounded["truncated"] is True

        depth_limited = client.post("/api/integrations/baidu/tree", headers=headers, json={
            "dir": "/Course", "max_depth": 1, "max_items": 120,
        }).json()
        assert depth_limited["total_count"] == 102
        assert depth_limited["truncated"] is True
    finally:
        client.close()


def test_cookie_csrf_rejects_cross_origin_but_bearer_requests_pass(tmp_path, monkeypatch):
    monkeypatch.setenv("INKOS_OCR_PREWARM", "false")
    monkeypatch.setenv("INKOS_INTEGRATION_SECRET", "csrf-test-secret")
    db = Database(f"sqlite:///{(tmp_path / 'csrf.sqlite3').as_posix()}")
    requests = []

    def webdav(request):
        requests.append(request)
        return httpx.Response(207, content=b"<d:multistatus xmlns:d='DAV:'/>")

    app = create_app(
        db, blob_dir=tmp_path / "blobs", require_auth=True,
        resolve_bearer={"api-token": "user"}.get,
        access_transport=_access,
        webdav_transport=httpx.MockTransport(webdav),
    )
    with TestClient(app, base_url="https://ink.example.test") as client:
        session = "csrf-session"
        db.put_session(token_digest(session), "user", int(time.time()) + 600, int(time.time()))
        cookie_headers = {"Cookie": f"inkos_session={session}"}
        body = {"label": "Drive", "base_url": "https://nas.example.test/root"}

        rejected = client.post(
            "/api/integrations/webdav/connections", headers={
                **cookie_headers, "Origin": "https://attacker.example",
            }, json=body,
        )
        assert rejected.status_code == 403
        assert rejected.json()["code"] == "CSRF_ORIGIN_MISMATCH"
        assert requests == []

        missing_origin = client.post(
            "/api/integrations/webdav/connections", headers=cookie_headers, json=body,
        )
        assert missing_origin.status_code == 403
        assert missing_origin.json()["code"] == "CSRF_ORIGIN_MISMATCH"
        assert requests == []

        fetch_rejected = client.post(
            "/api/integrations/webdav/connections", headers={
                **cookie_headers, "Sec-Fetch-Site": "cross-site",
            }, json=body,
        )
        assert fetch_rejected.status_code == 403
        assert requests == []

        same_origin = client.post(
            "/api/integrations/webdav/connections", headers={
                **cookie_headers, "Origin": "https://ink.example.test",
            }, json=body,
        )
        assert same_origin.status_code == 201

        bearer = client.post(
            "/api/integrations/webdav/connections", headers={
                "Authorization": "Bearer api-token",
                "Origin": "https://attacker.example", "Sec-Fetch-Site": "cross-site",
            }, json=body,
        )
        assert bearer.status_code == 201
