"""Official OAuth and streaming proxy for Baidu Netdisk."""

from collections.abc import AsyncIterator, Iterator
import json
import os
import threading
import time
from urllib.parse import parse_qsl, quote, urlencode, urlsplit, urlunsplit
from uuid import uuid4

import httpx
from fastapi import Depends, HTTPException, Query, Request
from fastapi.responses import HTMLResponse, JSONResponse, StreamingResponse
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool

from ..config import baidu_web_stream_proxy_mode, web_video_proxy_allowed
from .common import build_folder_tree, classify_supported_kind, guess_content_type
from .crypto import IntegrationCryptoError, decrypt_json, encrypt_json, sign_token, verify_token

BAIDU_TOKEN_URL = "https://openapi.baidu.com/oauth/2.0/token"
BAIDU_API_BASE = "https://pan.baidu.com/rest/2.0/xpan"
_DLINK_CACHE: dict[tuple[str, str], tuple[int, str, str, int | None, str]] = {}
_DLINK_LOCK = threading.Lock()
_CACHE_TTL = 300
BAIDU_TIMEOUT = httpx.Timeout(connect=10.0, read=30.0, write=10.0, pool=10.0)


class DirectLinkRequest(BaseModel):
    fs_id: str | int
    force_refresh: bool = False


class BaiduTreeRequest(BaseModel):
    dir: str = "/"
    max_depth: int = 8
    max_items: int = 500


def _trusted_baidu_dlink(value: str) -> str:
    try:
        parts = urlsplit(value)
        port = parts.port
    except (TypeError, ValueError) as exc:
        raise HTTPException(502, "Baidu Netdisk returned an invalid download link") from exc
    host = (parts.hostname or "").lower().rstrip(".")
    if (parts.scheme.lower() != "https" or not host or
            not (host == "baidu.com" or host.endswith(".baidu.com")) or
            port not in (None, 443) or parts.username is not None or parts.password is not None or
            parts.fragment):
        raise HTTPException(502, "Baidu Netdisk returned an untrusted download link")
    return value


def _append_access_token(url: str, access_token: str) -> str:
    parts = urlsplit(url)
    if parts.scheme.lower() != "https" or not parts.hostname:
        raise HTTPException(502, "Baidu Netdisk returned an invalid download link")
    query = parse_qsl(parts.query, keep_blank_values=True)
    query = [(key, value) for key, value in query if key != "access_token"]
    query.append(("access_token", access_token))
    return urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(query), ""))


def configured() -> bool:
    return bool(os.getenv("BAIDU_NETDISK_APP_KEY") and os.getenv("BAIDU_NETDISK_SECRET_KEY")
                and os.getenv("BAIDU_NETDISK_REDIRECT_URI"))


def owner_only() -> bool:
    return os.getenv("BAIDU_NETDISK_OWNER_ONLY", "true").lower() not in {"false", "0", "no", "off"}


class BaiduError(HTTPException):
    def __init__(self, status: int, detail: str):
        super().__init__(status_code=status, detail=detail)


class _BaiduClient:
    def __init__(self, transport):
        self.transport = transport

    async def json(self, method, url, **kwargs):
        if isinstance(self.transport, httpx.BaseTransport) and not isinstance(self.transport, httpx.AsyncBaseTransport):
            def send():
                with httpx.Client(transport=self.transport, timeout=BAIDU_TIMEOUT, follow_redirects=True,
                                  trust_env=False) as client:
                    return client.request(method, url, **kwargs)
            response = await run_in_threadpool(send)
        else:
            async with httpx.AsyncClient(transport=self.transport, timeout=BAIDU_TIMEOUT, follow_redirects=True,
                                         trust_env=False) as client:
                response = await client.request(method, url, **kwargs)
        if response.is_error:
            raise BaiduError(502, "Baidu Netdisk request failed")
        try:
            data = response.json()
        except ValueError as exc:
            raise BaiduError(502, "Baidu Netdisk returned an invalid response") from exc
        if isinstance(data, dict) and data.get("errno", 0) not in (0, None):
            raise BaiduError(502, "Baidu Netdisk rejected the request")
        return data

    async def open_stream(self, url, headers):
        if isinstance(self.transport, httpx.BaseTransport) and not isinstance(self.transport, httpx.AsyncBaseTransport):
            def open_sync():
                client = httpx.Client(transport=self.transport, timeout=BAIDU_TIMEOUT, follow_redirects=True,
                                      trust_env=False)
                try:
                    response = client.send(client.build_request("GET", url, headers=headers), stream=True)
                except Exception:
                    client.close()
                    raise
                return client, response
            try:
                return await run_in_threadpool(open_sync), False
            except httpx.HTTPError as exc:
                raise BaiduError(502, "Unable to open Baidu Netdisk file stream") from exc
        client = httpx.AsyncClient(transport=self.transport, timeout=BAIDU_TIMEOUT, follow_redirects=True,
                                   trust_env=False)
        try:
            response = await client.send(client.build_request("GET", url, headers=headers), stream=True)
        except Exception:
            await client.aclose()
            raise
        return (client, response), True


async def _streaming_response(client: _BaiduClient, url: str, filename: str, request: Request,
                              access_token: str, *, download: bool = False, size: int | None = None,
                              refresh_dlink=None):
    upstream_url = _append_access_token(url, access_token)
    request_headers = {"User-Agent": "pan.baidu.com"}
    if request.headers.get("Range"):
        range_header = request.headers["Range"]
        if range_header.startswith("bytes=") and "," not in range_header:
            start_end = range_header[6:].split("-", 1)
            if len(start_end) == 2 and start_end[0].isdigit() and not start_end[1]:
                start = int(start_end[0])
                end = start + 4 * 1024 * 1024 - 1
                if size is not None:
                    end = min(end, size - 1)
                range_header = f"bytes={start}-{end}"
        request_headers["Range"] = range_header
    try:
        (upstream_client, upstream), is_async = await client.open_stream(upstream_url, request_headers)
    except BaiduError:
        raise
    except httpx.HTTPError as exc:
        raise BaiduError(502, "Unable to open Baidu Netdisk file stream") from exc
    if upstream.status_code in (401, 403, 410) and refresh_dlink is not None:
        await upstream.aclose()
        if is_async:
            await upstream_client.aclose()
        else:
            await run_in_threadpool(upstream_client.close)
        refreshed_url, filename, size = await refresh_dlink()
        return await _streaming_response(
            client, refreshed_url, filename, request, access_token, download=download,
            size=size,
        )

    headers = {"Cache-Control": "private, max-age=300", "Accept-Ranges": upstream.headers.get("Accept-Ranges", "bytes")}
    for header in ("Content-Range", "Content-Length"):
        if header in upstream.headers:
            headers[header] = upstream.headers[header]
    media_type = upstream.headers.get("Content-Type", "").split(";", 1)[0].strip()
    if not media_type or media_type == "application/octet-stream":
        media_type = guess_content_type(filename, media_type or None)
    if download:
        headers["Content-Disposition"] = "attachment; filename*=UTF-8''" + quote(filename, safe="")

    if is_async:
        async def content() -> AsyncIterator[bytes]:
            try:
                if upstream.is_stream_consumed:
                    if upstream.content:
                        yield upstream.content
                else:
                    async for chunk in upstream.aiter_raw():
                        yield chunk
            finally:
                await upstream.aclose()
                await upstream_client.aclose()
    else:
        async def content() -> AsyncIterator[bytes]:
            try:
                if upstream.is_stream_consumed:
                    if upstream.content:
                        yield upstream.content
                else:
                    iterator: Iterator[bytes] = upstream.iter_raw()
                    while True:
                        chunk = await run_in_threadpool(next, iterator, None)
                        if chunk is None:
                            break
                        yield chunk
            finally:
                await run_in_threadpool(upstream.close)
                await run_in_threadpool(upstream_client.close)
    return StreamingResponse(content(), status_code=upstream.status_code, headers=headers, media_type=media_type)


def _callback_page():
    return HTMLResponse("""<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>InkOS</title><style>body{margin:0;background:#f5f5f7;color:#1d1d1f;font:16px -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;display:grid;min-height:100vh;place-items:center}.card{padding:32px;border-radius:22px;background:#fff;box-shadow:0 12px 40px #0001;text-align:center}</style></head><body><main class="card"><h1>InkOS</h1><p>百度网盘已连接。此窗口即将关闭。</p></main><script>if(window.opener){window.opener.postMessage({type:'inkos:baidu-connected'},window.location.origin);window.close()}else{window.location.replace('/')}</script></body></html>""")


def register_baidu_routes(app, *, db, owner, authenticated, access_guard, transport=None,
                          sso_cookie_name=None):
    client = _BaiduClient(transport)
    pending_oauth_states: dict[str, tuple[str, int]] = {}
    oauth_state_lock = threading.Lock()

    def create_oauth_state(account: str) -> str:
        nonce = uuid4().hex
        state = sign_token("baidu_oauth_state", {"owner": account, "nonce": nonce}, 600)
        expiry = verify_token("baidu_oauth_state", state)["exp"]
        with oauth_state_lock:
            now = int(time.time())
            for old_nonce, (_old_owner, old_expiry) in list(pending_oauth_states.items()):
                if old_expiry <= now:
                    pending_oauth_states.pop(old_nonce, None)
            pending_oauth_states[nonce] = (account, expiry)
        return state

    async def consume_oauth_state(request: Request, state: str) -> str:
        try:
            payload = verify_token("baidu_oauth_state", state)
        except IntegrationCryptoError as exc:
            raise HTTPException(400, "Invalid or expired Baidu OAuth state") from exc
        account = payload.get("owner")
        nonce = payload.get("nonce")
        expiry = payload.get("exp")
        if not isinstance(account, str) or not account or not isinstance(nonce, str) or not nonce:
            raise HTTPException(400, "Invalid Baidu OAuth state")
        with oauth_state_lock:
            pending = pending_oauth_states.pop(nonce, None)
        if pending != (account, expiry):
            raise HTTPException(400, "Invalid, expired, or already used Baidu OAuth state")
        explicit_owner = await run_in_threadpool(request.app.state.resolve_explicit_owner, request)
        cookie_scope = {
            **request.scope,
            "headers": [(name, value) for name, value in request.scope["headers"]
                        if name.lower() != b"authorization"],
        }
        cookie_owner = await run_in_threadpool(
            request.app.state.resolve_explicit_owner, Request(cookie_scope),
        )
        if any(session_owner is not None and session_owner != account
               for session_owner in (explicit_owner, cookie_owner)):
            raise HTTPException(403, "Baidu OAuth state belongs to another signed-in account")
        return account

    async def require_allowed(account, request):
        access = getattr(request.state, "account_access", None)
        if access is None:
            access = await access_guard.require(account)
        if owner_only() and access.role != "owner":
            from ..access_guard import AccessError
            raise AccessError(403, "BAIDU_OWNER_ONLY",
                             "Baidu Netdisk integration is currently restricted to the instance owner")
        return access

    async def authenticated_stream_owner(request, *, payload=None):
        account = await run_in_threadpool(request.app.state.resolve_explicit_owner, request)
        if payload is not None:
            ticket_owner = payload.get("owner")
            if account is not None and account != ticket_owner:
                raise HTTPException(403, "Stream ticket belongs to another account")
            account = ticket_owner
        if not account:
            raise HTTPException(401, "Authentication required")
        access = await access_guard.require(account)
        return account, access

    def desktop_required():
        return JSONResponse(
            status_code=403,
            content={
                "code": "DESKTOP_REQUIRED",
                "detail": {
                    "code": "DESKTOP_REQUIRED",
                    "message": "百度网盘高清视频需使用 InkOS 桌面端直连播放",
                },
            },
        )

    async def require_web_video_proxy(account, request):
        access = getattr(request.state, "account_access", None)
        if access is None:
            access = await access_guard.require(account)
        allowed_for_user = not owner_only() or access.role == "owner"
        if not web_video_proxy_allowed(baidu_web_stream_proxy_mode(), allowed_for_user, access.role):
            return None
        return access

    async def get_credentials(account, request):
        row = db.external_drive_list(account, "baidu")
        if not row:
            raise HTTPException(404, "Baidu Netdisk is not connected")
        record = row[0]
        try:
            tokens = decrypt_json(record["secret_ciphertext"])
        except IntegrationCryptoError as exc:
            raise HTTPException(500, "Stored Baidu credentials cannot be read") from exc
        expiry = record.get("expires_at")
        if expiry is not None and expiry <= int(time.time()) + 300 and tokens.get("refresh_token"):
            refresh = await client.json("GET", BAIDU_TOKEN_URL, params={
                "grant_type": "refresh_token", "refresh_token": tokens["refresh_token"],
                "client_id": os.getenv("BAIDU_NETDISK_APP_KEY", ""),
                "client_secret": os.getenv("BAIDU_NETDISK_SECRET_KEY", ""),
            })
            if not refresh.get("access_token"):
                raise HTTPException(502, "Baidu Netdisk token refresh failed")
            tokens.update(refresh)
            record = db.external_drive_update(account, record["id"], {
                "secret_ciphertext": encrypt_json(tokens),
                "expires_at": int(time.time()) + int(refresh.get("expires_in") or 0),
            })
        return record, tokens

    async def get_dlink(account, fs_id, tokens, *, force_refresh: bool = False):
        key = (account, str(fs_id))
        now = int(time.time())
        with _DLINK_LOCK:
            cached = _DLINK_CACHE.get(key)
            if not force_refresh and cached and cached[0] > now:
                return (*cached[1:], cached[0])
            _DLINK_CACHE.pop(key, None)
        data = await client.json("GET", f"{BAIDU_API_BASE}/multimedia", params={
            "method": "filemetas", "fsids": json.dumps([int(fs_id)]), "dlink": 1,
            "access_token": tokens["access_token"],
        })
        items = data.get("list") or []
        if not items or not items[0].get("dlink"):
            raise HTTPException(404, "Baidu Netdisk file is unavailable")
        item = items[0]
        dlink = str(item["dlink"])
        if transport is None:
            dlink = _trusted_baidu_dlink(dlink)
        filename = item.get("server_filename") or item.get("filename") or f"{fs_id}"
        try:
            size = int(item["size"]) if item.get("size") is not None else None
        except (TypeError, ValueError):
            size = None
        content_type = guess_content_type(filename, item.get("mime_type"))
        expires_at = int(time.time()) + _CACHE_TTL
        value = (dlink, filename, size, content_type)
        with _DLINK_LOCK:
            _DLINK_CACHE[key] = (expires_at, *value)
        return (*value, expires_at)

    @app.get("/api/integrations/baidu/auth-url")
    async def baidu_auth_url(request: Request, account: str = Depends(owner)):
        await require_allowed(account, request)
        if not configured():
            raise HTTPException(503, "Baidu Netdisk OAuth is not configured")
        state = create_oauth_state(account)
        params = {
            "response_type": "code", "client_id": os.getenv("BAIDU_NETDISK_APP_KEY", ""),
            "redirect_uri": os.getenv("BAIDU_NETDISK_REDIRECT_URI", ""),
            "scope": "basic,netdisk", "state": state,
        }
        return {"auth_url": "https://openapi.baidu.com/oauth/2.0/authorize?" + urlencode(params)}

    @app.get("/api/integrations/baidu/callback")
    async def baidu_callback(request: Request, code: str | None = None, state: str | None = None,
                             error: str | None = None):
        if not state:
            raise HTTPException(400, "Missing or invalid Baidu OAuth state")
        account = await consume_oauth_state(request, state)
        access = await access_guard.require(account)
        if owner_only() and access.role != "owner":
            from ..access_guard import AccessError
            raise AccessError(403, "BAIDU_OWNER_ONLY",
                             "Baidu Netdisk integration is currently restricted to the instance owner")
        if error:
            return HTMLResponse("<!doctype html><html><body><p>Baidu Netdisk authorization was cancelled.</p><script>if(window.opener){window.opener.postMessage({type:'inkos:baidu-error'},window.location.origin);window.close()}else{window.location.replace('/')}</script></body></html>", status_code=400)
        if not code:
            raise HTTPException(400, "Missing Baidu OAuth code or state")
        if not configured():
            raise HTTPException(503, "Baidu Netdisk OAuth is not configured")
        token_data = await client.json("GET", BAIDU_TOKEN_URL, params={
            "grant_type": "authorization_code", "code": code,
            "client_id": os.getenv("BAIDU_NETDISK_APP_KEY", ""),
            "client_secret": os.getenv("BAIDU_NETDISK_SECRET_KEY", ""),
            "redirect_uri": os.getenv("BAIDU_NETDISK_REDIRECT_URI", ""),
        })
        if not token_data.get("access_token"):
            raise HTTPException(502, "Baidu Netdisk token exchange failed")
        profile = await client.json("GET", "https://pan.baidu.com/rest/2.0/xpan/nas", params={
            "method": "uinfo", "access_token": token_data["access_token"],
        })
        account_info = {
            "nickname": profile.get("netdisk_name") or profile.get("baidu_name") or "Baidu Netdisk",
            "vip_type": profile.get("vip_type"), "avatar_url": profile.get("avatar_url"),
        }
        tokens = {key: token_data[key] for key in ("access_token", "refresh_token", "scope") if key in token_data}
        expires_at = int(time.time()) + int(token_data.get("expires_in") or 0)
        db.external_drive_upsert_baidu(account, account_info["nickname"], secret_ciphertext=encrypt_json(tokens),
                                       account_info_json=json.dumps(account_info, ensure_ascii=False),
                                       expires_at=expires_at, now=int(time.time()))
        return _callback_page()

    @app.delete("/api/integrations/baidu/disconnect")
    async def baidu_disconnect(request: Request, account: str = Depends(owner)):
        await require_allowed(account, request)
        db.external_drive_delete_baidu(account)
        with _DLINK_LOCK:
            for key in [key for key in _DLINK_CACHE if key[0] == account]:
                _DLINK_CACHE.pop(key, None)
        return {"ok": True}

    @app.get("/api/integrations/baidu/files")
    async def baidu_files(request: Request, dir: str = "/", page: int = Query(1, ge=1),
                          limit: int = Query(100, ge=1, le=1000), search: str = "",
                          account: str = Depends(owner)):
        await require_allowed(account, request)
        _record, tokens = await get_credentials(account, request)
        if search:
            params = {"method": "search", "dir": dir, "key": search, "page": page,
                      "num": limit, "recursion": 1, "web": 1, "access_token": tokens["access_token"]}
        else:
            params = {"method": "list", "dir": dir, "start": (page - 1) * limit, "limit": limit,
                      "order": "name", "web": 1, "access_token": tokens["access_token"]}
        data = await client.json("GET", f"{BAIDU_API_BASE}/file", params=params)
        items = []
        for item in data.get("list") or []:
            name = str(item.get("server_filename") or item.get("name") or "")
            is_dir = bool(item.get("isdir"))
            items.append({"id": str(item.get("fs_id", "")), "name": name,
                          "path": str(item.get("path") or dir), "is_dir": is_dir,
                          "size": int(item.get("size") or 0),
                          "mtime": int(item.get("server_mtime") or item.get("local_mtime") or 0),
                          "supported_kind": classify_supported_kind(name, is_dir)})
        return {"dir": dir, "page": page, "limit": limit, "items": items}

    async def baidu_tree(dir: str, max_depth: int, max_items: int, account: str, request: Request):
        await require_allowed(account, request)
        _record, tokens = await get_credentials(account, request)
        item_limit = max(1, min(500, int(max_items)))
        fetched = 0

        async def list_directory(current_dir: str):
            nonlocal fetched
            items = []
            offset = 0
            while fetched < item_limit:
                page_limit = min(100, item_limit - fetched)
                data = await client.json("GET", f"{BAIDU_API_BASE}/file", params={
                    "method": "list", "dir": current_dir, "start": offset,
                    "limit": page_limit, "order": "name", "web": 1,
                    "access_token": tokens["access_token"],
                })
                page_items = (data.get("list") or [])[:page_limit]
                if not page_items:
                    break
                for item in page_items:
                    name = str(item.get("server_filename") or item.get("name") or "")
                    is_dir = bool(item.get("isdir"))
                    path = str(item.get("path") or current_dir.rstrip("/") + "/" + name)
                    items.append({
                        "id": str(item.get("fs_id") or path), "name": name, "path": path,
                        "is_dir": is_dir, "size": item.get("size"),
                        "mtime": item.get("server_mtime") or item.get("local_mtime"),
                        "supported_kind": classify_supported_kind(name, is_dir),
                    })
                fetched += len(page_items)
                offset += len(page_items)
                if len(page_items) < page_limit:
                    break
            return items

        return await build_folder_tree(
            "baidu", dir, list_directory, max_depth=max_depth, max_items=max_items,
        )

    @app.get("/api/integrations/baidu/tree")
    async def get_baidu_tree(request: Request, dir: str = Query("/"),
                             max_depth: int = Query(8), max_items: int = Query(500),
                             account: str = Depends(owner)):
        return await baidu_tree(dir, max_depth, max_items, account, request)

    @app.post("/api/integrations/baidu/tree")
    async def post_baidu_tree(body: BaiduTreeRequest, request: Request,
                              account: str = Depends(owner)):
        return await baidu_tree(body.dir, body.max_depth, body.max_items, account, request)

    @app.post("/api/integrations/baidu/direct-link")
    async def baidu_direct_link(body: DirectLinkRequest, request: Request,
                                account: str = Depends(owner)):
        await require_allowed(account, request)
        fs_id = str(body.fs_id)
        if not fs_id.isdigit():
            raise HTTPException(400, "Invalid Baidu file id")
        _record, tokens = await get_credentials(account, request)
        dlink, filename, size, content_type, expires_at = await get_dlink(
            account, fs_id, tokens, force_refresh=body.force_refresh,
        )
        dlink = _trusted_baidu_dlink(dlink)
        return JSONResponse({
            "dlink": dlink,
            "access_token_url": _append_access_token(dlink, tokens["access_token"]),
            "headers": {"User-Agent": "pan.baidu.com"},
            "filename": filename,
            "size": size,
            "content_type": content_type,
            "expires_at": expires_at,
        }, headers={"Cache-Control": "private, no-store"})

    @app.post("/api/integrations/baidu/stream-ticket/{fs_id}")
    async def baidu_stream_ticket(fs_id: str, request: Request, account: str = Depends(owner)):
        access = await require_web_video_proxy(account, request)
        if access is None:
            return desktop_required()
        await require_allowed(account, request)
        if not fs_id.isdigit():
            raise HTTPException(400, "Invalid Baidu file id")
        _record, _tokens = await get_credentials(account, request)
        ticket = sign_token("external_stream_ticket", {
            "owner": account, "provider": "baidu", "fs_id": str(fs_id),
        }, 900)
        return {"ticket": ticket, "stream_url": f"/api/integrations/baidu/stream/{fs_id}?ticket={quote(ticket)}",
                "expires_in": 900}

    async def stream_file(fs_id, request, ticket, download):
        if not fs_id.isdigit():
            raise HTTPException(400, "Invalid Baidu file id")
        payload = None
        if ticket:
            try:
                payload = verify_token("external_stream_ticket", ticket)
            except IntegrationCryptoError as exc:
                raise HTTPException(403, "Invalid or expired stream ticket") from exc
            if payload.get("provider") != "baidu" or payload.get("fs_id") != str(fs_id):
                raise HTTPException(403, "Stream ticket does not match this file")
        account, access = await authenticated_stream_owner(request, payload=payload)
        allowed_for_user = not owner_only() or access.role == "owner"
        if not web_video_proxy_allowed(
            baidu_web_stream_proxy_mode(), allowed_for_user, access.role,
        ):
            return desktop_required()
        await require_allowed(account, request)
        _record, tokens = await get_credentials(account, request)
        dlink, filename, size, _content_type, _expires_at = await get_dlink(account, fs_id, tokens)

        async def refresh_dlink():
            fresh_dlink, fresh_filename, fresh_size, _fresh_type, _fresh_expiry = await get_dlink(
                account, fs_id, tokens, force_refresh=True,
            )
            return fresh_dlink, fresh_filename, fresh_size

        return await _streaming_response(client, dlink, filename, request,
                                         tokens["access_token"], download=download, size=size,
                                         refresh_dlink=refresh_dlink)

    @app.get("/api/integrations/baidu/stream/{fs_id}")
    async def baidu_stream(fs_id: str, request: Request, ticket: str | None = None):
        return await stream_file(fs_id, request, ticket, False)

    @app.get("/api/integrations/baidu/download/{fs_id}")
    async def baidu_download(fs_id: str, request: Request, ticket: str | None = None):
        return await stream_file(fs_id, request, ticket, True)


__all__ = ["configured", "owner_only", "register_baidu_routes"]
