from fastapi.testclient import TestClient

from server.app.db import Database
from server.app.main import create_app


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
    db = Database(f"sqlite:///{tmp_path / 'static.db'}")
    app = create_app(db, require_auth=False, blob_dir=tmp_path / "blobs")
    with TestClient(app) as client:
        assert "Folven Canvas" in client.get("/").text
        assert client.get("/app.js").text == "window.ready = true"
        assert "Folven Canvas" in client.get("/study/board").text
        assert client.get("/health").status_code == 200
        assert client.get("/api/does-not-exist").status_code == 404
        assert _rpc(client).status_code == 401
