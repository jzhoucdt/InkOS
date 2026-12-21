"""Route registration and combined status for external drive integrations."""

import json

from fastapi import Depends, Request
from starlette.concurrency import run_in_threadpool

from ..config import baidu_web_stream_proxy_mode, web_video_proxy_allowed
from .baidu_netdisk import register_baidu_routes
from .webdav import register_webdav_routes


def register_integration_routes(app, db, owner, authenticated, access_guard, *,
                                baidu_transport=None, webdav_transport=None, sso_cookie_name=None):
    async def integration_user(request: Request) -> str:
        account = await run_in_threadpool(request.app.state.resolve_explicit_owner, request)
        if account is not None:
            request.state.account_access = await access_guard.require(account)
            return account
        return await owner(request)

    async def baidu_status(request: Request, account: str):
        access = request.state.account_access
        allowed = not _owner_only() or access.role == "owner"
        connection = next(iter(db.external_drive_list(account, "baidu")), None) if allowed else None
        account_info = json.loads(connection["account_info_json"] or "{}") if connection else None
        proxy_mode = baidu_web_stream_proxy_mode()
        return {
            "configured": _baidu_configured(), "allowed_for_user": allowed,
            "connected": bool(connection), "account": account_info,
            "web_video_proxy_allowed": web_video_proxy_allowed(proxy_mode, allowed, access.role),
            "web_stream_proxy_mode": proxy_mode,
        }

    @app.get("/api/integrations/status")
    async def integration_status(request: Request, account: str = Depends(integration_user)):
        baidu = await baidu_status(request, account)
        webdav = [{
            "id": row["id"], "label": row["label"], "base_url": row["base_url"],
            "username": row["username"], "created_at": row["created_at"],
        } for row in db.external_drive_list(account, "webdav")]
        return {
            "baidu": baidu,
            "webdav": webdav,
        }

    @app.get("/api/integrations/baidu/status")
    async def baidu_status_endpoint(request: Request, account: str = Depends(integration_user)):
        return await baidu_status(request, account)

    register_baidu_routes(app, db=db, owner=integration_user, authenticated=integration_user,
                          access_guard=access_guard, transport=baidu_transport,
                          sso_cookie_name=sso_cookie_name)
    register_webdav_routes(app, db=db, authenticated=integration_user, access_guard=access_guard,
                           transport=webdav_transport, sso_cookie_name=sso_cookie_name)


def _owner_only():
    import os
    return os.getenv("BAIDU_NETDISK_OWNER_ONLY", "true").lower() not in {"false", "0", "no", "off"}


def _baidu_configured():
    import os
    return bool(os.getenv("BAIDU_NETDISK_APP_KEY") and os.getenv("BAIDU_NETDISK_SECRET_KEY")
                and os.getenv("BAIDU_NETDISK_REDIRECT_URI"))
