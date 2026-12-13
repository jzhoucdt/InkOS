"""Serve the standalone InkOS tools over Streamable HTTP."""

from contextlib import asynccontextmanager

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

from server.app.services.acl_service import PermissionDeniedError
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
    def __init__(self, app, *, room_hub):
        self.app = app
        self.room_hub = room_hub

    async def __call__(self, scope, receive, send):
        authorization = Headers(scope=scope).getlist("authorization")
        if len(authorization) == 1:
            scheme, _, credential = authorization[0].partition(" ")
            if scheme.lower() == "bearer" and credential:
                try:
                    actor = await run_in_threadpool(reference_identity, credential)
                except PermissionDeniedError:
                    pass
                else:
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


def create_http_app(*, share_room_hub=None):
    """Authenticate each Streamable HTTP request against the live session and ACL."""
    server = create_mcp_server()
    server.streamable_http_app()  # Initializes the SDK session manager.
    manager = server.session_manager

    @asynccontextmanager
    async def lifespan(_app):
        async with manager.run():
            yield

    auth = [Middleware(_BearerTokenMiddleware, room_hub=share_room_hub)]
    return Starlette(lifespan=lifespan, routes=[
        Route("/health", endpoint=_health, methods=["GET"]),
        Route("/mcp", endpoint=StreamableHTTPASGIApp(manager), middleware=auth),
    ])
