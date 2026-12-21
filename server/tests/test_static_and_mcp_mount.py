from datetime import datetime, timedelta, timezone
from email.utils import format_datetime
import gzip
import hashlib

from fastapi.testclient import TestClient

from server.app.config import normalize_static_cdn_base_url
from server.app.db import Database
from server.app.main import create_app
from server.app.static_assets import (
    DEFAULT_STATIC_CACHE_CONTROL,
    HTML_CACHE_CONTROL,
    IMMUTABLE_CACHE_CONTROL,
    build_cdn_redirect_url,
    is_immutable_static_asset,
    validate_static_relative_path,
)
from server.app.stroke_codec import encode_compact_points


def _rpc(client, token=None):
    headers = {"Accept": "application/json, text/event-stream"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return client.post("/mcp", headers=headers, json={
        "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": {"protocolVersion": "2025-11-25", "capabilities": {},
                   "clientInfo": {"name": "test", "version": "1"}},
    })


def test_main_server_mounts_mcp_with_bearer_auth(tmp_path, monkeypatch):
    monkeypatch.delenv("INKOS_MCP_TOKEN", raising=False)
    db = Database(f"sqlite:///{tmp_path / 'mcp.db'}")
    app = create_app(db, require_auth=False, blob_dir=tmp_path / "blobs")
    with TestClient(app) as client:
        assert _rpc(client).status_code == 401
        created = client.post("/api/mcp/tokens", json={"scope": "read"})
        assert created.status_code == 200
        response = _rpc(client, created.json()["token"])
        assert response.status_code == 200, response.text
        assert response.json()["result"]["serverInfo"]["name"] == "inkos"


def test_static_hosting_serves_assets_and_spa_fallback(tmp_path, monkeypatch):
    static = tmp_path / "web"
    static.mkdir()
    (static / "index.html").write_text("<main>Folven Canvas</main>", encoding="utf-8")
    (static / "app.js").write_text("window.ready = true", encoding="utf-8")
    monkeypatch.setenv("INKOS_STATIC_DIR", str(static))
    monkeypatch.delenv("INKOS_STATIC_CDN_BASE_URL", raising=False)
    db = Database(f"sqlite:///{tmp_path / 'static.db'}")
    app = create_app(db, require_auth=False, blob_dir=tmp_path / "blobs")
    with TestClient(app) as client:
        assert "Folven Canvas" in client.get("/").text
        assert client.get("/app.js").text == "window.ready = true"
        assert "Folven Canvas" in client.get("/study/board").text
        assert client.get("/health").status_code == 200
        assert client.get("/api/does-not-exist").status_code == 404
        assert _rpc(client).status_code == 401


def _build_static_tree(tmp_path):
    static = tmp_path / "dist"
    assets = static / "assets"
    assets.mkdir(parents=True)
    (static / "index.html").write_text("<!doctype html><main>Folven Canvas</main>", encoding="utf-8")
    (static / "favicon.ico").write_bytes(b"\x00\x00\x01\x00")
    (static / "manifest.webmanifest").write_text('{"name":"Folven Canvas"}', encoding="utf-8")
    (static / "robots.txt").write_text("User-agent: *\nAllow: /\n", encoding="utf-8")
    (static / "chunk-1a2b3c4d.js").write_text("console.log('root hashed');", encoding="utf-8")
    (assets / "index-B3x9k2_a.js").write_text(
        "export const payload = '" + ("folven-canvas-" * 120) + "';\n",
        encoding="utf-8",
    )
    (assets / "style-a1b2c3d4.css").write_text("body { color: #18181b; }\n", encoding="utf-8")
    (tmp_path / "secret.txt").write_text("do not expose", encoding="utf-8")
    return static


def test_static_cache_control_headers_by_asset_type(tmp_path, monkeypatch):
    static = _build_static_tree(tmp_path)
    monkeypatch.setenv("INKOS_STATIC_DIR", str(static))
    monkeypatch.delenv("INKOS_STATIC_CDN_BASE_URL", raising=False)
    db = Database(f"sqlite:///{tmp_path / 'cache.db'}")
    app = create_app(db, require_auth=False, blob_dir=tmp_path / "blobs")
    with TestClient(app) as client:
        for html_path in ("/", "/index.html", "/study/board/123"):
            res = client.get(html_path)
            assert res.status_code == 200
            assert res.headers["cache-control"] == HTML_CACHE_CONTROL
            assert "etag" in res.headers
            assert "last-modified" in res.headers

        for hashed_path in ("/assets/index-B3x9k2_a.js", "/assets/style-a1b2c3d4.css", "/chunk-1a2b3c4d.js"):
            res = client.get(hashed_path)
            assert res.status_code == 200
            assert res.headers["cache-control"] == IMMUTABLE_CACHE_CONTROL

        for unhashed_path in ("/favicon.ico", "/manifest.webmanifest", "/robots.txt"):
            res = client.get(unhashed_path)
            assert res.status_code == 200
            assert res.headers["cache-control"] == DEFAULT_STATIC_CACHE_CONTROL

        assert client.get("/assets/missing-12345678.js").status_code == 404


def test_static_conditional_requests_return_304_not_modified(tmp_path, monkeypatch):
    static = _build_static_tree(tmp_path)
    monkeypatch.setenv("INKOS_STATIC_DIR", str(static))
    monkeypatch.delenv("INKOS_STATIC_CDN_BASE_URL", raising=False)
    db = Database(f"sqlite:///{tmp_path / 'cond.db'}")
    app = create_app(db, require_auth=False, blob_dir=tmp_path / "blobs")
    with TestClient(app) as client:
        initial = client.get("/assets/style-a1b2c3d4.css")
        assert initial.status_code == 200
        etag = initial.headers["etag"]
        last_modified = initial.headers["last-modified"]

        not_modified = client.get("/assets/style-a1b2c3d4.css", headers={"If-None-Match": etag})
        assert not_modified.status_code == 304
        assert not_modified.content == b""
        assert not_modified.headers["etag"] == etag
        assert not_modified.headers["cache-control"] == IMMUTABLE_CACHE_CONTROL

        weak_match = client.get("/assets/style-a1b2c3d4.css", headers={"If-None-Match": f"W/{etag}"})
        assert weak_match.status_code == 304

        wildcard_match = client.get("/index.html", headers={"If-None-Match": "*"})
        assert wildcard_match.status_code == 304
        assert wildcard_match.headers["cache-control"] == HTML_CACHE_CONTROL

        # RFC 9110: non-matching If-None-Match takes precedence over If-Modified-Since
        mismatch = client.get(
            "/assets/style-a1b2c3d4.css",
            headers={"If-None-Match": '"different-etag"', "If-Modified-Since": last_modified},
        )
        assert mismatch.status_code == 200

        ims_match = client.get("/assets/style-a1b2c3d4.css", headers={"If-Modified-Since": last_modified})
        assert ims_match.status_code == 304
        assert ims_match.content == b""

        old_date = format_datetime(datetime(2000, 1, 1, tzinfo=timezone.utc), usegmt=True)
        ims_stale = client.get("/assets/style-a1b2c3d4.css", headers={"If-Modified-Since": old_date})
        assert ims_stale.status_code == 200

        future_date = format_datetime(datetime.now(timezone.utc) + timedelta(days=1), usegmt=True)
        ims_future = client.get("/assets/style-a1b2c3d4.css", headers={"If-Modified-Since": future_date})
        assert ims_future.status_code == 304

        head_res = client.head("/assets/style-a1b2c3d4.css")
        assert head_res.status_code == 200
        assert head_res.content == b""
        assert head_res.headers["etag"] == etag
        assert head_res.headers["cache-control"] == IMMUTABLE_CACHE_CONTROL


def test_static_cdn_redirect_and_traversal_rejection(tmp_path, monkeypatch):
    static = _build_static_tree(tmp_path)
    monkeypatch.setenv("INKOS_STATIC_DIR", str(static))
    monkeypatch.setenv("INKOS_STATIC_CDN_BASE_URL", "https://cdn.example.com/canvas-static/")
    db = Database(f"sqlite:///{tmp_path / 'cdn.db'}")
    app = create_app(db, require_auth=False, blob_dir=tmp_path / "blobs")
    with TestClient(app) as client:
        redirect = client.get("/assets/index-B3x9k2_a.js", follow_redirects=False)
        assert redirect.status_code == 302
        assert redirect.headers["location"] == "https://cdn.example.com/canvas-static/assets/index-B3x9k2_a.js"
        assert redirect.headers["cache-control"] == "public, max-age=3600"

        # HTML entrypoints, SPA fallback, and non-hashed files remain served locally
        index_res = client.get("/", follow_redirects=False)
        assert index_res.status_code == 200
        assert index_res.headers["cache-control"] == HTML_CACHE_CONTROL

        spa_res = client.get("/study/board", follow_redirects=False)
        assert spa_res.status_code == 200
        assert spa_res.headers["cache-control"] == HTML_CACHE_CONTROL

        favicon_res = client.get("/favicon.ico", follow_redirects=False)
        assert favicon_res.status_code == 200
        assert favicon_res.headers["cache-control"] == DEFAULT_STATIC_CACHE_CONTROL

        # Path traversal and open-redirect attempts must be rejected with 404
        for malicious_path in (
            "/assets/%2e%2e/secret.txt",
            "/assets/%2e%2e/%2e%2e/secret.txt",
            "/assets/..%2f..%2fsecret.txt",
            "/assets/..%5csecret.txt",
            "/assets//evil.com/index-B3x9k2_a.js",
            "/assets/https://evil.com/index-B3x9k2_a.js",
            "/assets/missing-12345678.js",
        ):
            res = client.get(malicious_path, follow_redirects=False)
            assert res.status_code == 404, f"Expected 404 for {malicious_path}, got {res.status_code}"
            assert "location" not in res.headers


def test_invalid_cdn_base_url_falls_back_to_local_serving(tmp_path, monkeypatch):
    static = _build_static_tree(tmp_path)
    monkeypatch.setenv("INKOS_STATIC_DIR", str(static))
    for bad_url in (
        "javascript:alert(1)",
        "//evil.example.com",
        "https://user:pass@cdn.example.com",
        "https://cdn.example.com/static?foo=bar",
        "https://cdn.example.com/static#frag",
        "ftp://cdn.example.com/static",
    ):
        assert normalize_static_cdn_base_url(bad_url) is None

    monkeypatch.setenv("INKOS_STATIC_CDN_BASE_URL", "//evil.example.com")
    db = Database(f"sqlite:///{tmp_path / 'badcdn.db'}")
    app = create_app(db, require_auth=False, blob_dir=tmp_path / "blobs")
    with TestClient(app) as client:
        res = client.get("/assets/index-B3x9k2_a.js", follow_redirects=False)
        assert res.status_code == 200
        assert res.headers["cache-control"] == IMMUTABLE_CACHE_CONTROL


def test_static_path_validation_and_cdn_url_helpers():
    assert validate_static_relative_path("assets/index-B3x9k2_a.js") == "assets/index-B3x9k2_a.js"
    assert validate_static_relative_path("../secret.txt") is None
    assert validate_static_relative_path("assets/../../etc/passwd") is None
    assert validate_static_relative_path("assets/..\\secret.txt") is None
    assert validate_static_relative_path("assets/foo\x00.js") is None
    assert validate_static_relative_path("//evil.com/assets/app.js") is None
    assert validate_static_relative_path("assets/https://evil.com/x.js") is None

    assert is_immutable_static_asset("assets/index-B3x9k2_a.js") is True
    assert is_immutable_static_asset("assets/index.html") is False
    assert is_immutable_static_asset("bundle-a1b2c3d4.js") is True
    assert is_immutable_static_asset("favicon.ico") is False
    assert is_immutable_static_asset("service-worker.js") is False

    assert build_cdn_redirect_url("https://cdn.example.com/v1", "assets/index-B3x9k2_a.js") == (
        "https://cdn.example.com/v1/assets/index-B3x9k2_a.js"
    )
    assert build_cdn_redirect_url("https://cdn.example.com", "../secret.txt") is None
    assert build_cdn_redirect_url("https://cdn.example.com", "//evil.com/x.js") is None


def test_gzip_middleware_compresses_static_and_skips_binary_range_blobs(tmp_path, monkeypatch):
    static = _build_static_tree(tmp_path)
    precompressed = static / "assets" / "precomp-12345678.js"
    raw_js = b"export const precompressed = '" + (b"x" * 1000) + b"';\n"
    precompressed.write_bytes(raw_js)
    (static / "assets" / "precomp-12345678.js.gz").write_bytes(gzip.compress(raw_js, mtime=0))

    monkeypatch.setenv("INKOS_STATIC_DIR", str(static))
    monkeypatch.delenv("INKOS_STATIC_CDN_BASE_URL", raising=False)
    db = Database(f"sqlite:///{tmp_path / 'gzip.db'}")
    app = create_app(db, require_auth=False, blob_dir=tmp_path / "blobs")
    with TestClient(app) as client:
        # On-the-fly gzip for compressible static JS >= 500 bytes
        js_res = client.get("/assets/index-B3x9k2_a.js", headers={"Accept-Encoding": "gzip"})
        assert js_res.status_code == 200
        assert js_res.headers.get("content-encoding") == "gzip"
        assert "accept-encoding" in js_res.headers.get("vary", "").lower()
        assert "folven-canvas-" in js_res.text

        # Pre-compressed .gz sibling served directly with original media type
        pre_res = client.get("/assets/precomp-12345678.js", headers={"Accept-Encoding": "gzip"})
        assert pre_res.status_code == 200
        assert pre_res.headers.get("content-encoding") == "gzip"
        assert "javascript" in pre_res.headers.get("content-type", "")
        assert pre_res.content == raw_js

        # Binary PDF blob and 206 Partial Content range request must NOT be gzip-compressed
        pdf_bytes = b"%PDF-1.4\n" + (b"0123456789" * 200)
        sha256 = hashlib.sha256(pdf_bytes).hexdigest()
        put_res = client.put(f"/api/blobs/{sha256}", content=pdf_bytes, headers={"Content-Type": "application/pdf"})
        assert put_res.status_code in (200, 201)

        blob_res = client.get(f"/api/blobs/{sha256}", headers={"Accept-Encoding": "gzip"})
        assert blob_res.status_code == 200
        assert "content-encoding" not in blob_res.headers
        assert blob_res.content == pdf_bytes

        range_res = client.get(
            f"/api/blobs/{sha256}",
            headers={"Accept-Encoding": "gzip", "Range": "bytes=0-99"},
        )
        assert range_res.status_code == 206
        assert "content-encoding" not in range_res.headers
        assert len(range_res.content) == 100


def test_gzip_middleware_compresses_sync_ops_compact_points(tmp_path):
    db = Database(f"sqlite:///{tmp_path / 'sync_gzip.db'}")
    app = create_app(db, require_auth=False, blob_dir=tmp_path / "blobs")
    points = [
        {"x": float(i) * 1.5, "y": float(i) * 2.25, "pressure": 0.5, "timestamp": i * 8}
        for i in range(60)
    ]
    compact_points = encode_compact_points(points)
    operations = [
        {
            "opId": f"op-stroke-{idx}",
            "documentId": "board-1",
            "collection": "strokes",
            "entityId": f"stroke-{idx}",
            "action": "put",
            "timestamp": 1000 + idx,
            "value": {
                "id": f"stroke-{idx}",
                "targetId": "board:board-1",
                "compactPoints": compact_points,
            },
        }
        for idx in range(8)
    ]
    with TestClient(app) as client:
        pushed = client.post("/api/sync/ops", json={"operations": operations})
        assert pushed.status_code == 200, pushed.text

        gzip_res = client.get("/api/sync/ops", headers={"Accept-Encoding": "gzip"})
        assert gzip_res.status_code == 200
        assert gzip_res.headers.get("content-encoding") == "gzip"
        assert "accept-encoding" in gzip_res.headers.get("vary", "").lower()
        body = gzip_res.json()
        assert len(body["operations"]) == len(operations)
        assert body["operations"][0]["value"]["compactPoints"] == compact_points

        identity_res = client.get("/api/sync/ops", headers={"Accept-Encoding": "identity"})
        assert identity_res.status_code == 200
        assert "content-encoding" not in identity_res.headers
        assert identity_res.json() == body
        assert int(gzip_res.headers["content-length"]) < len(identity_res.content)

