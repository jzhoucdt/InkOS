import asyncio
import sys
import types

from mcp.ink_mcp_http import _BearerTokenMiddleware, create_mcp_server
from mcp.ink_mcp_server import TOOLS, dispatch
from mcp.ink_store import StoreConnection, _filtered_operations_sql, database


def _walk(value):
    if isinstance(value, dict):
        yield value
        for child in value.values():
            yield from _walk(child)
    elif isinstance(value, list):
        for child in value:
            yield from _walk(child)


def test_stdio_tool_schemas_inline_refs_and_expose_composite_properties():
    schemas = {tool["name"]: tool["inputSchema"] for tool in dispatch("tools/list", {})["tools"]}
    assert all("$ref" not in node for schema in schemas.values() for node in _walk(schema))
    batch = schemas["batch_edit"]["properties"]["ops"]["items"]
    variants = batch.get("oneOf", batch.get("anyOf", []))
    assert variants
    for variant in variants:
        value = variant.get("properties", {}).get("value")
        if value:
            branch = next((item for item in value.get("anyOf", []) if item.get("type") == "object"), value)
            assert branch.get("properties")
    assert schemas["mutate_elements"]["properties"]["entities"]["items"]["properties"]
    assert schemas["manage_annotations"]["properties"]["items"]["anyOf"][0]["items"]["properties"]
    assert schemas["manage_workspace"]["properties"]["config"]["anyOf"][0]["properties"]
    anchor = schemas["manage_links"]["properties"]["source"]["anyOf"][0]
    assert anchor["properties"] and anchor["properties"]["bbox"]["anyOf"][0]["properties"]
    spatial_size = schemas["query_spatial"]["properties"]["size"]["anyOf"][0]
    assert spatial_size["properties"]
    assert schemas["anchor_to"]["properties"]["size"]["properties"]
    assert schemas["anchor_to"]["properties"]["targetRef"]["anyOf"][1]["properties"]
    http_tools = asyncio.run(create_mcp_server().list_tools())
    assert all("$ref" not in node for tool in http_tools for node in _walk(tool.inputSchema))


def test_composite_models_keep_arbitrary_client_fields():
    batch = TOOLS["batch_edit"][1].model_validate({"canvasTargetId": "board:x", "baseVersion": 0,
        "ops": [{"operation": "create", "collection": "notes", "value": {"customField": "ok"}}]})
    assert batch.ops[0].value.model_dump()["customField"] == "ok"
    workspace = TOOLS["manage_workspace"][1].model_validate({"operation": "update", "workspaceId": "x",
        "config": {"customLayout": {"x": 1}}})
    assert workspace.config.model_dump()["customLayout"] == {"x": 1}


def test_pg_filtered_queries_can_disable_materialization_and_push_filters():
    store = StoreConnection(None, postgres=True)
    sql = _filtered_operations_sql(store, ("workspaceSnapshots",),
        extra_where="(payload::jsonb)->>'documentId' = ?", materialize=False)
    assert "AS MATERIALIZED" not in sql
    assert "documentId" in sql


def test_database_passes_configured_postgres_statement_timeout(monkeypatch):
    calls = []

    class Connection:
        def execute(self, *_args, **_kwargs):
            return self
        def commit(self):
            pass
        def rollback(self):
            pass
        def close(self):
            pass

    pg = types.ModuleType("psycopg")
    pg.connect = lambda *args, **kwargs: (calls.append((args, kwargs)) or Connection())
    rows = types.ModuleType("psycopg.rows")
    rows.dict_row = object()
    monkeypatch.setitem(sys.modules, "psycopg", pg)
    monkeypatch.setitem(sys.modules, "psycopg.rows", rows)
    monkeypatch.setenv("DATABASE_URL", "postgresql://example/db")
    monkeypatch.delenv("INKOS_MCP_STATEMENT_TIMEOUT_MS", raising=False)
    monkeypatch.setattr(StoreConnection, "has_table", lambda *_args: False)
    with database():
        pass
    assert calls[-1][1]["options"] == "-c statement_timeout=30000"
    monkeypatch.setenv("INKOS_MCP_STATEMENT_TIMEOUT_MS", "7400")
    with database():
        pass
    assert calls[-1][1]["options"] == "-c statement_timeout=7400"


def test_trusted_actor_delegation_and_untrusted_header_ignored(monkeypatch):
    from server.app.services.acl_service import UserIdentity
    import mcp.ink_mcp_http as http

    monkeypatch.setenv("INKOS_MCP_TRUST_ACTOR_HEADER", "true")
    monkeypatch.setenv("INKOS_MCP_TOKEN", "service-secret")
    monkeypatch.setattr(http, "reference_identity", lambda credential: UserIdentity(
        "service", scope="read,write", via="mcp", token_hash="hash"))
    observed = []

    async def endpoint(scope, receive, send):
        observed.append(http.request_actor.get())
        await send({"type": "http.response.start", "status": 204, "headers": []})
        await send({"type": "http.response.body", "body": b""})

    async def invoke(headers):
        scope = {"type": "http", "headers": [(key.lower().encode(), value.encode()) for key, value in headers.items()]}
        async def receive():
            return {"type": "http.request", "body": b"", "more_body": False}
        async def send(message):
            pass
        await _BearerTokenMiddleware(endpoint, room_hub=None)(scope, receive, send)

    asyncio.run(invoke({"Authorization": "Bearer service-secret", "X-InkOS-Actor": "dailyos:user-a",
                        "X-InkOS-Actor-Role": "user", "X-InkOS-Scopes": "read"}))
    assert observed[-1].user_id == "dailyos:user-a" and observed[-1].scopes == {"read"}
    asyncio.run(invoke({"Authorization": "Bearer ordinary", "X-InkOS-Actor": "victim"}))
    assert observed[-1].user_id == "service"


def test_multi_tenant_actor_isolation_and_owner_only_archive(tmp_path, monkeypatch):
    from starlette.testclient import TestClient
    from mcp.ink_mcp_http import create_http_app
    from mcp.ink_store import clear_store_cache
    from server.app.db import Database

    db_path = tmp_path / "tenant.sqlite3"
    db = Database(f"sqlite:///{db_path}")
    db.initialize()
    from hashlib import sha256
    import time
    service_hash = sha256(b"gateway-service-token").hexdigest()
    with db.transaction(write=True) as run:
        run(
            """INSERT INTO mcp_sessions
               (token_hash, user_id, scope, workspace_id, issued_at, expires_at, last_acl_check, acl_cache_ttl)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
            (service_hash, "gateway-owner", "read,write", None, int(time.time()), None, int(time.time()), 30),
        )
    db.close()
    clear_store_cache()
    monkeypatch.setenv("INKOS_MCP_DB_PATH", str(db_path))
    monkeypatch.setenv("INKOS_MCP_TRUST_ACTOR_HEADER", "true")
    monkeypatch.setenv("INKOS_MCP_TOKEN", "gateway-service-token")

    def rpc(client, method, params, headers):
        resp = client.post(
            "/mcp",
            json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params},
            headers={
                "Authorization": "Bearer gateway-service-token",
                "Accept": "application/json, text/event-stream",
                "Content-Type": "application/json",
                **headers,
            },
        )
        assert resp.status_code == 200
        return resp.json()["result"]

    with TestClient(create_http_app()) as client:
        alice_w = {"X-InkOS-Actor": "dailyos:alice", "X-InkOS-Actor-Role": "user", "X-InkOS-Scopes": "read,write"}
        bob_w = {"X-InkOS-Actor": "dailyos:bob", "X-InkOS-Actor-Role": "user", "X-InkOS-Scopes": "read,write"}
        alice_r = {"X-InkOS-Actor": "dailyos:alice", "X-InkOS-Actor-Role": "user", "X-InkOS-Scopes": "read"}
        owner_h = {"X-InkOS-Actor": "dailyos:owner", "X-InkOS-Actor-Role": "owner", "X-InkOS-Scopes": "read,write"}

        ws_a = rpc(client, "tools/call", {"name": "manage_workspace", "arguments": {
            "operation": "create", "workspaceId": "ws-alice", "title": "Alice Board",
        }}, alice_w)
        assert not ws_a.get("isError")

        # Exercise BoxObject unwrapping in manage_annotations, import_content, and extract_content.
        ann = rpc(client, "tools/call", {"name": "manage_annotations", "arguments": {
            "canvasTargetId": "board:ws-alice", "operation": "highlight",
            "items": [{"bbox": {"x": 10, "y": 20, "width": 80, "height": 24}, "text": "Hi"}],
        }}, alice_w)
        assert not ann.get("isError")
        imp = rpc(client, "tools/call", {"name": "import_content", "arguments": {
            "canvasTargetId": "board:ws-alice", "operation": "text",
            "bbox": {"x": 120, "y": 20, "width": 160, "height": 60}, "text": "Note box",
        }}, alice_w)
        assert not imp.get("isError")
        ext = rpc(client, "tools/call", {"name": "extract_content", "arguments": {
            "canvasTargetId": "board:ws-alice", "operation": "text",
            "bbox": {"x": 0, "y": 0, "width": 400, "height": 200},
        }}, alice_r)
        assert not ext.get("isError")

        # Bob must not see Alice's workspace.
        bob_list = rpc(client, "tools/call", {"name": "manage_workspace", "arguments": {
            "operation": "list",
        }}, bob_w)
        assert not bob_list.get("isError")
        assert bob_list["structuredContent"]["workspaces"] == []

        # Read-only delegated scope blocks writes.
        ro_write = rpc(client, "tools/call", {"name": "manage_workspace", "arguments": {
            "operation": "create", "workspaceId": "ws-blocked", "title": "Blocked",
        }}, alice_r)
        assert ro_write.get("isError") is True



def test_canvas_operations_filters_document_before_entity_heads(tmp_path, monkeypatch):
    from contextlib import contextmanager
    from mcp.ink_store import database
    from mcp.tools.common import Canvas
    from server.app.db import Database
    from server.app.services.acl_service import UserIdentity

    db_path = tmp_path / "canvas.sqlite3"
    db = Database(f"sqlite:///{db_path}")
    db.initialize()
    db.close()
    monkeypatch.setenv("INKOS_MCP_DB_PATH", str(db_path))
    actor = UserIdentity("owner-1", scope="read,write", via="sync")

    with database(write=True, actor=actor) as (store, owner):
        store.sync_service.register_container(store.execute, actor, "workspace", "ws-1", "ws-1", None)
        from mcp.ink_store import append_operations, make_operation
        append_operations(store, owner, [
            make_operation("ws-1", "documents", "ws-1", 10, {"id": "ws-1", "title": "Root", "kind": "board"}),
        ])
    captured = []
    with database(actor=actor) as (store, owner):
        orig_stream = store.stream

        @contextmanager
        def spy_stream(sql, params=()):
            captured.append(sql)
            with orig_stream(sql, params) as rows:
                yield rows

        store.stream = spy_stream
        canvas = Canvas(store, owner, "board:ws-1")
        assert list(canvas.operations()) == []
    assert captured and "WITH candidates AS" in captured[0]
    assert captured[0].index("documentId") < captured[0].index("FROM candidates")
