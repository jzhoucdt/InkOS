from base64 import b64decode
from hashlib import sha256
from io import BytesIO
import json
import secrets
import time

from mcp.types import CallToolResult, ImageContent
from PIL import Image
import pytest
from starlette.testclient import TestClient

from mcp.ink_mcp_http import create_http_app
from mcp.ink_mcp_server import TOOLS, dispatch
from mcp.ink_store import append_operations, database, make_operation
from server.app.db import Database
from server.app.services.acl_service import PermissionDeniedError, UserIdentity


READ_TOOLS = {
    "query_elements", "query_spatial", "anchor_to", "extract_content", "query_permissions",
    "workspace_overview",
}


def rpc(client, method, params=None, token=None):
    headers = {"Accept": "application/json, text/event-stream"}
    if token is not None:
        headers["Authorization"] = f"Bearer {token}"
    return client.post("/mcp", headers=headers, json={
        "jsonrpc": "2.0", "id": 1, "method": method, "params": params or {},
    })


def test_streamable_http_tools_and_native_image(tmp_path, monkeypatch):
    path = tmp_path / "inkos.sqlite3"
    doc_id = "http-test"
    target_id = f"pdf-page:{doc_id}:2"
    monkeypatch.setenv("INKOS_MCP_DB_PATH", str(path))
    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.delenv("INKOS_MCP_OWNER", raising=False)
    monkeypatch.delenv("INKOS_MCP_REQUIRE_AUTH", raising=False)
    monkeypatch.setenv("INKOS_MCP_TOKEN", "example-test-token")
    db = Database(f"sqlite:///{path}")
    db.initialize()
    db.append_operations("local", [
        {"opId": "op-doc", "collection": "documents", "documentId": doc_id, "entityId": doc_id,
         "action": "put", "timestamp": 100, "value": {"id": doc_id, "title": "HTTP test", "kind": "pdf"}},
        {"opId": "op-note", "collection": "notes", "documentId": doc_id, "entityId": "note",
         "action": "put", "timestamp": 100, "value": {
             "id": "note", "targetId": target_id, "content": "Changed page", "layerId": "ai-notes",
             "x": 24, "y": 36, "width": 200, "height": 80, "updatedAt": 100,
         }},
    ])

    token = secrets.token_urlsafe()
    with db.transaction(write=True) as run:
        run("""INSERT INTO mcp_sessions(token_hash, user_id, scope, issued_at)
               VALUES (?, 'local', 'read,write', ?)""", (sha256(token.encode()).hexdigest(), int(time.time())))
    with TestClient(create_http_app()) as client:
        health = client.get("/health")
        assert health.status_code == 200 and health.json() == {"status": "ok"}
        assert rpc(client, "tools/list").status_code == 401
        assert rpc(client, "tools/list", token="incorrect-test-token").status_code == 401

        assert rpc(client, "tools/list", token="example-test-token").status_code == 401
        response = rpc(client, "initialize", {
            "protocolVersion": "2025-11-25", "capabilities": {},
            "clientInfo": {"name": "test", "version": "1"},
        }, token)
        assert response.json()["result"]["serverInfo"]["name"] == "inkos"
        listed = rpc(client, "tools/list", token=token).json()["result"]["tools"]
        assert len(listed) == len(TOOLS) == 18
        assert {tool["name"] for tool in listed} == set(TOOLS)
        stdio = {tool["name"]: tool for tool in dispatch("tools/list", {})["tools"]}
        for tool in listed:
            name = tool["name"]
            assert tool["inputSchema"] == stdio[name]["inputSchema"] == TOOLS[name][1].model_json_schema()
            assert tool["description"] == stdio[name]["description"]
            assert tool["annotations"]["readOnlyHint"] is (name in READ_TOOLS)
            assert tool["annotations"]["destructiveHint"] is False

        overview = rpc(client, "tools/call", {
            "name": "workspace_overview", "arguments": {"workspaceId": doc_id},
        }, token).json()["result"]
        assert overview["structuredContent"]["workspace_id"] == doc_id
        legacy = rpc(client, "tools/call", {"name": "ink_write_handwritten_note"}, token).json()["result"]
        assert legacy["isError"]
        changed = rpc(client, "tools/call", {
            "name": "extract_content", "arguments": {"operation": "text", "canvasTargetId": target_id},
        }, token).json()["result"]
        assert "Changed page" in changed["structuredContent"]["text"]
        assert changed["structuredContent"]["untrustedContentNotice"]

        response = rpc(client, "tools/call", {
            "name": "extract_content",
            "arguments": {"canvasTargetId": target_id, "operation": "preview", "highlightSince": 99},
        }, token)
        result = CallToolResult.model_validate(response.json()["result"])
        metadata = result.structuredContent
        assert not result.isError and "png_base64" not in metadata
        assert metadata["highlight_since_ms"] == 99
        assert json.loads(result.content[0].text) == metadata
        native_image = result.content[1]
        assert isinstance(native_image, ImageContent)
        assert native_image.mimeType == "image/png"
        with Image.open(BytesIO(b64decode(native_image.data))) as png:
            assert png.format == "PNG" and png.size == (metadata["width"], metadata["height"])

        invalid = rpc(client, "tools/call", {
            "name": "query_elements", "arguments": {"canvasTargetId": target_id, "limit": "123"},
        }, token).json()["result"]
        assert invalid["isError"] is True


def test_streamable_http_auth_fails_closed_without_token(monkeypatch):
    monkeypatch.setenv("INKOS_MCP_REQUIRE_AUTH", "true")
    monkeypatch.delenv("INKOS_MCP_TOKEN", raising=False)
    with TestClient(create_http_app()) as client:
        assert client.get("/health").status_code == 200
        assert rpc(client, "tools/list").status_code == 401
        assert rpc(client, "tools/list", token="any-value").status_code == 401


def test_reference_token_isolates_requests_and_rechecks_access(tmp_path, monkeypatch):
    path = tmp_path / "tokens.sqlite3"
    monkeypatch.setenv("INKOS_MCP_DB_PATH", str(path))
    monkeypatch.setenv("INKOS_MCP_OWNER", "someone-else")
    monkeypatch.delenv("INKOS_MCP_TOKEN", raising=False)
    db = Database(f"sqlite:///{path}")
    db.initialize()
    db.append_operations("owner", [
        make_operation(doc, "documents", doc, 1, {"id": doc, "kind": "board", "title": doc})
        for doc in ("shared", "private")
    ])
    node = db.upsert_acl_node("workspace", "shared", owner="owner")
    db.upsert_acl_entry(node["id"], "editor", "user", "editor")
    token = secrets.token_urlsafe()
    with db.transaction(write=True) as run:
        run("""INSERT INTO mcp_sessions(token_hash, user_id, scope, workspace_id, issued_at)
               VALUES (?, 'editor', 'read,write', 'shared', ?)""",
            (sha256(token.encode()).hexdigest(), int(time.time())))
    overview = {"name": "workspace_overview"}
    write = {"name": "import_content", "arguments": {
        "operation": "text", "canvasTargetId": "board:shared", "text": "Collaborative note",
    }}
    broadcasts = []

    class Hub:
        def broadcast_batch(self, owner, ops):
            broadcasts.extend((owner, op["documentId"]) for op in ops)

    with TestClient(create_http_app(share_room_hub=Hub())) as client:
        assert rpc(client, "tools/list").status_code == 401
        result = rpc(client, "tools/call", overview, token).json()["result"]
        assert [w["workspace_id"] for w in result["structuredContent"]["workspaces"]] == ["shared"]
        assert "private" not in json.dumps(result)
        created = rpc(client, "tools/call", write, token).json()["result"]
        assert not created["isError"], created
        assert broadcasts == [("owner", "shared")] * 2  # AI layer and note
        with db.transaction() as run:
            row = run("SELECT author_user_id, via, namespace_id FROM operations ORDER BY cursor DESC LIMIT 1").fetchone()
            assert tuple(row) == ("editor", "mcp", "shared")
        export = {"name": "extract_content", "arguments": {"canvasTargetId": "board:shared", "operation": "text"}}
        assert "Collaborative note" in rpc(client, "tools/call", export, token).text
        db.upsert_acl_entry(node["id"], "editor", "user", "viewer")
        assert rpc(client, "tools/call", write, token).json()["result"]["isError"]
        assert rpc(client, "tools/call", overview, token).status_code == 200
        db.delete_acl_entry(node["id"], "editor")
        assert rpc(client, "tools/list", token=token).status_code == 401
    db.close()


def test_store_publishes_only_after_commit_and_checks_acl(tmp_path, monkeypatch):
    path = tmp_path / "writes.sqlite3"
    monkeypatch.setenv("INKOS_MCP_DB_PATH", str(path))
    db = Database(f"sqlite:///{path}")
    db.initialize()
    node = db.upsert_acl_node("workspace", "ws", owner="owner")
    actor = UserIdentity("owner", via="mcp", workspace_id="ws")
    calls = []

    class Hub:
        def broadcast(self, doc_id, op, cursor):
            with db.transaction() as run:
                row = run("SELECT previous_value FROM operations WHERE cursor = ?", (cursor,)).fetchone()
                calls.append((doc_id, row["previous_value"]))

    for timestamp in (1, 2):
        operation = make_operation("ws", "notes", "note", timestamp, {"revision": timestamp})
        with database(write=True, actor=actor, share_room_hub=Hub()) as (store, owner):
            append_operations(store, owner, [operation])
            assert len(calls) == timestamp - 1
    assert calls[0] == ("ws", None)
    assert json.loads(calls[1][1]) == {"revision": 1}
    db.upsert_acl_entry(node["id"], "owner", "user", "viewer")
    with pytest.raises(PermissionDeniedError):
        with database(write=True, actor=actor, share_room_hub=Hub()) as (store, owner):
            append_operations(store, owner, [make_operation("ws", "notes", "note", 3)])
    assert len(calls) == 2
    db.close()
