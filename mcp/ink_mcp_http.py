"""Serve the standalone InkOS tools over Streamable HTTP."""

from contextlib import asynccontextmanager
from hashlib import sha256
import hmac
import os
import re

from mcp.server.fastmcp import FastMCP
from mcp.server.fastmcp.server import StreamableHTTPASGIApp
from mcp.server.transport_security import TransportSecuritySettings
from mcp.types import CallToolResult, TextContent, ToolAnnotations
from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import Headers
from starlette.middleware import Middleware
from starlette.responses import JSONResponse
from starlette.routing import Route

from server.app.services.acl_service import PermissionDeniedError, UserIdentity
from .env import get_env, get_env_bool
from .ink_mcp_server import READ_ONLY_TOOLS, TOOLS, RpcError, dispatch
from .ink_store import request_actor, request_hub
from .tools.common import reference_identity


def _tool_error(message):
    return CallToolResult(isError=True, content=[TextContent(type="text", text=message)])


class _InkFastMCP(FastMCP):
    async def list_tools(self):
        return [
            tool.model_copy(update={"inputSchema": TOOLS[tool.name][1].model_json_schema()})
            for tool in await super().list_tools()
        ]

    async def call_tool(self, name, arguments) -> CallToolResult:
        try:
            result = await run_in_threadpool(dispatch, "tools/call", {"name": name, "arguments": arguments})
        except RpcError as exc:
            return _tool_error(str(exc))
        # Image bytes already travel in a native ImageContent block.
        result.get("structuredContent", {}).pop("png_base64", None)
        return CallToolResult.model_validate(result)


class _BearerTokenMiddleware:
    def __init__(self, app, *, room_hub, token_verifier=None):
        self.app = app
        self.room_hub = room_hub
        self.token_verifier = token_verifier

    async def __call__(self, scope, receive, send):
        authorization = Headers(scope=scope).getlist("authorization")
        if len(authorization) == 1:
            scheme, _, credential = authorization[0].partition(" ")
            if scheme.lower() == "bearer" and credential:
                headers = Headers(scope=scope)
                trust_actor = get_env_bool("MCP_TRUST_ACTOR_HEADER", False)
                service_token = (get_env("MCP_TOKEN", "") or "").strip()
                service_auth = bool(trust_actor and service_token and hmac.compare_digest(credential, service_token))
                try:
                    if self.token_verifier is None:
                        actor = await run_in_threadpool(reference_identity, credential)
                    else:
                        actor = await run_in_threadpool(self.token_verifier, credential)
                except PermissionDeniedError:
                    actor = None
                if actor is None and service_auth:
                    actor = UserIdentity(
                        get_env("MCP_OWNER", "local") or "local", scope="read,write", via="mcp",
                        token_hash=f"service:{sha256(credential.encode()).hexdigest()}",
                        delegated_from="__service__",
                    )
                if actor is not None:
                    delegated = headers.get("x-folven-actor")
                    if delegated is None:
                        delegated = headers.get("x-inkos-actor")
                    if delegated is not None and service_auth and actor.workspace_id is None:
                        actor_id = delegated.strip()
                        role = (
                            headers.get("x-folven-actor-role")
                            or headers.get("x-inkos-actor-role")
                            or "user"
                        ).strip().lower()
                        scopes = headers.get("x-folven-scopes") or headers.get("x-inkos-scopes") or "read"
                        if (not actor_id or len(actor_id) > 256 or not re.fullmatch(r"[A-Za-z0-9:._@-]+", actor_id)
                                or role not in {"owner", "admin", "user", "member"}):
                            await JSONResponse({"error": "Invalid actor delegation"}, status_code=400)(scope, receive, send)
                            return
                        role = "user" if role == "member" else role
                        requested = set(scopes.replace(",", " ").split())
                        allowed = {"read", "write"}
                        permitted = set(actor.scopes)
                        if "write" in permitted or "admin" in permitted:
                            permitted.add("read")
                        effective = requested & allowed & permitted
                        if "write" in effective:
                            effective.add("read")
                        if not requested or not requested <= allowed or not effective:
                            await JSONResponse({"error": "Invalid actor scopes"}, status_code=400)(scope, receive, send)
                            return
                        delegated_from = actor.delegated_from or actor.user_id
                        actor = UserIdentity(
                            actor_id, scope=",".join(sorted(effective)), via="mcp", role=role,
                            token_hash=actor.token_hash, delegated_from=delegated_from,
                        )
                    key = request_actor.set(actor)
                    hub_key = request_hub.set(self.room_hub)
                    try:
                        await self.app(scope, receive, send)
                    finally:
                        request_hub.reset(hub_key)
                        request_actor.reset(key)
                    return
        response = JSONResponse({"error": "Unauthorized"}, status_code=401,
                                headers={"WWW-Authenticate": "Bearer"})
        await response(scope, receive, send)


async def _health(_request):
    return JSONResponse({"status": "ok"})


class _MountedRootPath:
    """Normalize the exact mount URL to the mounted app's root route."""

    def __init__(self, app):
        self.app = app
        self.state = app.state

    async def __call__(self, scope, receive, send):
        if scope.get("type") == "http" and scope.get("path") in {"", "/mcp"}:
            scope = {**scope, "path": "/"}
        await self.app(scope, receive, send)


def create_mcp_server():
    """Build the same nineteen tools described by stdio tools/list."""
    server = _InkFastMCP(
        "inkos",
        stateless_http=True,
        json_response=True,
        streamable_http_path="/",
        transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=False),
    )
    for name, (function, _) in TOOLS.items():
        server.add_tool(function, name=name, structured_output=False, annotations=ToolAnnotations(
            readOnlyHint=name in READ_ONLY_TOOLS, destructiveHint=False,
        ))
    return server


def _create_http_app(*, share_room_hub=None, token_verifier=None, mounted=False, manage_lifespan=True):
    server = create_mcp_server()
    server.streamable_http_app()  # Initializes the SDK session manager.
    manager = server.session_manager

    @asynccontextmanager
    async def lifespan(_app):
        async with manager.run():
            yield

    auth = [Middleware(_BearerTokenMiddleware, room_hub=share_room_hub, token_verifier=token_verifier)]
    mcp_endpoint = StreamableHTTPASGIApp(manager)
    routes = ([Route("/", endpoint=mcp_endpoint, methods=["GET", "POST", "DELETE"], middleware=auth)]
              if mounted else [
                  Route("/health", endpoint=_health, methods=["GET"]),
                  Route("/mcp", endpoint=mcp_endpoint, methods=["GET", "POST", "DELETE"], middleware=auth),
              ])
    app = Starlette(lifespan=lifespan if manage_lifespan else None, routes=routes)
    app.state.session_manager = manager
    return _MountedRootPath(app) if mounted else app


def create_http_app(*, share_room_hub=None):
    """Create the standalone server with its legacy /health and /mcp routes."""
    return _create_http_app(share_room_hub=share_room_hub)


def create_mounted_mcp_app(*, share_room_hub=None, token_verifier=None):
    """Create an app to mount at /mcp on the sync server."""
    return _create_http_app(share_room_hub=share_room_hub, token_verifier=token_verifier,
                            mounted=True, manage_lifespan=False)


app = create_http_app()


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host=os.getenv("HOST", "127.0.0.1"), port=int(os.getenv("PORT", "8001")))
