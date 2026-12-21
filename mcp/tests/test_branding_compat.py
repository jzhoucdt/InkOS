"""Tests for Folven Canvas MCP env var fallback and dual delegated actor headers."""

import asyncio
import json

from mcp import ink_mcp_http, ink_store
from mcp.env import get_env, reset_deprecation_warnings


def test_mcp_env_precedence_and_fallback(monkeypatch):
    reset_deprecation_warnings()
    monkeypatch.delenv("FOLVEN_MCP_DB_PATH", raising=False)
    monkeypatch.setenv("INKOS_MCP_DB_PATH", "/tmp/legacy-mcp.db")
    assert ink_store.database_url() == "sqlite:////tmp/legacy-mcp.db"

    monkeypatch.setenv("FOLVEN_MCP_DB_PATH", "/tmp/folven-mcp.db")
    assert ink_store.database_url() == "sqlite:////tmp/folven-mcp.db"

    monkeypatch.delenv("FOLVEN_MCP_STATEMENT_TIMEOUT_MS", raising=False)
    monkeypatch.setenv("INKOS_MCP_STATEMENT_TIMEOUT_MS", "45000")
    assert ink_store._statement_timeout_ms() == 45000

    monkeypatch.setenv("FOLVEN_MCP_STATEMENT_TIMEOUT_MS", "15000")
    assert ink_store._statement_timeout_ms() == 15000
    assert get_env("MCP_STATEMENT_TIMEOUT_MS") == "15000"


def test_mcp_http_accepts_both_x_folven_and_x_inkos_actor_headers(monkeypatch):
    monkeypatch.setenv("FOLVEN_MCP_TRUST_ACTOR_HEADER", "true")
    monkeypatch.setenv("FOLVEN_MCP_TOKEN", "service-secret")
    monkeypatch.delenv("INKOS_MCP_TRUST_ACTOR_HEADER", raising=False)
    monkeypatch.delenv("INKOS_MCP_TOKEN", raising=False)

    captured = []

    async def inner_app(scope, receive, send):
        actor = ink_store.request_actor.get()
        captured.append((actor.user_id, actor.role, set(actor.scopes)))
        body = json.dumps({"ok": True}).encode("utf-8")
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": body})

    middleware = ink_mcp_http._BearerTokenMiddleware(inner_app, room_hub=None, token_verifier=lambda _tok: None)

    async def invoke(headers: dict[str, str]):
        scope = {
            "type": "http",
            "method": "POST",
            "path": "/mcp",
            "headers": [(k.lower().encode("latin-1"), v.encode("latin-1")) for k, v in headers.items()],
        }
        status = None

        async def receive():
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(message):
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]

        await middleware(scope, receive, send)
        return status

    status_folven = asyncio.run(
        invoke(
            {
                "Authorization": "Bearer service-secret",
                "X-Folven-Actor": "dailyos:alice",
                "X-Folven-Actor-Role": "user",
                "X-Folven-Scopes": "read,write",
            }
        )
    )
    status_inkos = asyncio.run(
        invoke(
            {
                "Authorization": "Bearer service-secret",
                "X-InkOS-Actor": "dailyos:bob",
                "X-InkOS-Actor-Role": "owner",
                "X-InkOS-Scopes": "read",
            }
        )
    )

    assert status_folven == 200
    assert status_inkos == 200
    assert captured == [
        ("dailyos:alice", "user", {"read", "write"}),
        ("dailyos:bob", "owner", {"read"}),
    ]
