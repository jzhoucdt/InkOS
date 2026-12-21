"""Owner-scoped WebDAV connections and safe streamed file access."""

import base64
import ipaddress
import re
import socket
import time
from email.utils import parsedate_to_datetime
from urllib.parse import quote, unquote, urljoin, urlsplit, urlunsplit
from uuid import uuid4
import httpx
from defusedxml import ElementTree as ET
from defusedxml.common import DefusedXmlException
from fastapi import Depends, HTTPException, Query, Request, status
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from .common import build_folder_tree, classify_supported_kind, guess_content_type
from .crypto import decrypt_secret, encrypt_secret, sign_token, verify_token

_BLOCKED_HOSTS = {"metadata.google.internal", "metadata.goog", "metadata.azure.internal", "instance-data"}
_BLOCKED_IPS = {"169.254.169.254", "100.100.100.200", "fd00:ec2::254"}
_PROPFIND_MAX_BYTES = 4 * 1024 * 1024
_MAX_REDIRECTS = 5


def _blocked_ip(value: str) -> bool:
    try:
        address = ipaddress.ip_address(value.split("%", 1)[0])
    except ValueError:
        return False
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
        return _blocked_ip(str(address.ipv4_mapped))
    return (str(address) in _BLOCKED_IPS or not address.is_global or address.is_private
            or address.is_loopback or address.is_link_local or address.is_unspecified
            or address.is_multicast or address.is_reserved)


def _validate_and_resolve_url(url: str, *, resolve_dns: bool = True) -> tuple[str, str | None]:
    """Validate a WebDAV URL and return one globally routable address to pin."""
    if not isinstance(url, str) or not url.strip():
        raise ValueError("A valid WebDAV URL is required")
    try:
        parts = urlsplit(url.strip())
        host = parts.hostname
        port = parts.port
    except ValueError as exc:
        raise ValueError("Invalid WebDAV URL") from exc
    scheme = parts.scheme.lower()
    if scheme not in {"http", "https"} or not host or parts.username is not None or parts.password is not None:
        raise ValueError("WebDAV URL must use HTTP or HTTPS and include a hostname")
    normalized_host = host.rstrip(".").lower()
    if "%" in normalized_host:
        raise ValueError("WebDAV URL must not use a scoped IP address")
    try:
        address = ipaddress.ip_address(normalized_host.split("%", 1)[0])
    except ValueError:
        address = None
    if normalized_host in _BLOCKED_HOSTS or (address is not None and _blocked_ip(str(address))):
        raise ValueError("WebDAV URL targets a non-public address")
    try:
        ascii_host = normalized_host.encode("idna").decode("ascii")
    except UnicodeError as exc:
        raise ValueError("Invalid WebDAV hostname") from exc
    labels = ascii_host.split(".")
    if not ascii_host or (address is None and any(
        not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
        for label in labels
    )):
        raise ValueError("Invalid WebDAV hostname")

    pinned_ip = str(address) if address is not None else None
    if address is None and resolve_dns:
        try:
            rows = socket.getaddrinfo(
                ascii_host, port or (443 if scheme == "https" else 80),
                family=socket.AF_UNSPEC, type=socket.SOCK_STREAM,
            )
        except OSError as exc:
            raise ValueError("Unable to resolve WebDAV hostname") from exc
        addresses = {row[4][0].split("%", 1)[0] for row in rows}
        if not addresses or any(_blocked_ip(value) for value in addresses):
            raise ValueError("WebDAV hostname resolves to a non-public address")
        pinned_ip = sorted(addresses, key=lambda value: (":" in value, value))[0]

    netloc_host = f"[{ascii_host}]" if ":" in ascii_host else ascii_host
    netloc = f"{netloc_host}:{port}" if port is not None else netloc_host
    path = parts.path.rstrip("/") or "/"
    normalized_url = urlunsplit((scheme, netloc, path, parts.query, ""))
    return normalized_url, pinned_ip


def validate_webdav_url(url: str, *, resolve_dns: bool = True) -> str:
    normalized_url, _ = _validate_and_resolve_url(url, resolve_dns=resolve_dns)
    return normalized_url


def _normalize_path(path: str) -> str:
    path = path or "/"
    while True:
        decoded = unquote(path)
        if decoded == path:
            break
        path = decoded
    if "\\" in path or any(segment == ".." for segment in path.split("/")):
        raise HTTPException(400, "Path traversal is not allowed")
    segments = [segment for segment in path.split("/") if segment not in {"", "."}]
    return "/" + "/".join(segments)


def _join_url(base: str, path: str) -> str:
    parsed = urlsplit(base)
    joined = (parsed.path.rstrip("/") + "/" + quote(path.lstrip("/"), safe="/:@!$&'()*+,;=-._~")) if path != "/" else parsed.path
    return urlunsplit((parsed.scheme, parsed.netloc, joined or "/", parsed.query, ""))


def _mtime(value: str | None) -> int:
    if not value:
        return 0
    try:
        return int(parsedate_to_datetime(value).timestamp())
    except (TypeError, ValueError, OverflowError):
        return 0


def _parse_multistatus(body: bytes, current_dir: str, base_path: str = "") -> list[dict]:
    if b"<!DOCTYPE" in body.upper() or b"<!ENTITY" in body.upper():
        raise HTTPException(502, "Unsafe WebDAV XML response")
    try:
        root = ET.fromstring(body)
    except (ET.ParseError, DefusedXmlException) as exc:
        raise HTTPException(502, "Invalid WebDAV XML response") from exc
    ns = {"d": "DAV:"}
    requested = _normalize_path(current_dir)
    items = []
    for response in root.findall(".//d:response", ns):
        href = response.findtext("d:href", default="", namespaces=ns)
        if not href:
            continue
        decoded = unquote(urlsplit(href).path)
        # WebDAV hrefs are rooted at the server. Use the configured base path
        # when present and keep returned paths relative to the mounted root.
        path = _normalize_path(decoded)
        root = _normalize_path(base_path)
        if root != "/" and (path == root or path.startswith(root.rstrip("/") + "/")):
            path = _normalize_path(path[len(root):] or "/")
        if path == requested:
            continue
        name = unquote(path.rstrip("/").split("/")[-1])
        propstats = response.findall("d:propstat", ns)
        ok_stat = next((stat for stat in propstats if "200" in (stat.findtext("d:status", default="", namespaces=ns) or "")
                        and stat.find("d:prop", ns) is not None), None)
        prop = (ok_stat.find("d:prop", ns) if ok_stat is not None
                else next((stat.find("d:prop", ns) for stat in propstats if stat.find("d:prop", ns) is not None), None))
        if prop is None:
            continue
        is_dir = prop.find("d:resourcetype/d:collection", ns) is not None or href.endswith("/")
        size_text = prop.findtext("d:getcontentlength", default="0", namespaces=ns)
        try:
            size = int(size_text or 0)
        except ValueError:
            size = 0
        modified = prop.findtext("d:getlastmodified", namespaces=ns)
        items.append({
            "id": path, "name": name, "path": path, "is_dir": is_dir,
            "size": size, "mtime": _mtime(modified),
            "supported_kind": classify_supported_kind(name, is_dir),
        })
    items.sort(key=lambda item: (not item["is_dir"], item["name"].casefold()))
    return items


class WebDavConnection(BaseModel):
    label: str = Field(min_length=1, max_length=120)
    base_url: str = Field(min_length=1, max_length=2048)
    username: str = Field(default="", max_length=512)
    password: str = Field(default="", max_length=2048)


class StreamTicket(BaseModel):
    path: str = Field(min_length=1, max_length=4096)


class WebDavDirectLinkRequest(BaseModel):
    conn_id: str | None = None
    path: str = Field(min_length=1, max_length=4096)


class WebDavTreeRequest(BaseModel):
    path: str = Field(default="/", max_length=4096)
    max_depth: int = 8
    max_items: int = 500


def _basic_auth(record):
    credentials = decrypt_secret(record["secret_ciphertext"])
    password = credentials.get("password", "") if isinstance(credentials, dict) else ""
    username = record.get("username") or ""
    return (username, password) if username or password else None


def _transport_is_async(transport):
    return isinstance(transport, httpx.AsyncBaseTransport)


async def _request(url, method, *, transport, headers, auth, body=None, stream_timeout=False):
    timeout = httpx.Timeout(connect=15.0, read=60.0, write=15.0, pool=15.0) if stream_timeout else 20.0
    current_url = url
    current_method = method
    current_body = body
    current_auth = auth
    current_headers = dict(headers)

    for hop in range(_MAX_REDIRECTS + 1):
        try:
            normalized_url, pinned_ip = _validate_and_resolve_url(current_url, resolve_dns=transport is None)
        except ValueError:
            raise
        original_parts = urlsplit(normalized_url)
        current_origin = (original_parts.scheme, original_parts.hostname, original_parts.port)
        request_url = normalized_url
        request_headers = dict(current_headers)
        extensions = {}
        if transport is None and pinned_ip:
            pinned_address = ipaddress.ip_address(pinned_ip)
            pinned_host = f"[{pinned_ip}]" if pinned_address.version == 6 else pinned_ip
            port = original_parts.port
            netloc = f"{pinned_host}:{port}" if port is not None else pinned_host
            request_url = urlunsplit((original_parts.scheme, netloc, original_parts.path,
                                      original_parts.query, ""))
            original_host = original_parts.hostname
            original_host = f"[{original_host}]" if ":" in original_host else original_host
            request_headers["Host"] = f"{original_host}:{port}" if port is not None else original_host
            if original_parts.scheme == "https":
                extensions["sni_hostname"] = original_parts.hostname.encode("ascii")

        options = dict(transport=transport, timeout=timeout, follow_redirects=False,
                       trust_env=False, auth=current_auth)
        is_async = _transport_is_async(transport)
        client = httpx.AsyncClient(**options) if is_async else httpx.Client(**options)
        request = client.build_request(current_method, request_url, headers=request_headers,
                                       content=current_body, extensions=extensions)
        try:
            response = (await client.send(request, stream=True) if is_async
                        else await run_in_threadpool(client.send, request, stream=True))
        except BaseException:
            if is_async:
                await client.aclose()
            else:
                await run_in_threadpool(client.close)
            raise

        if response.status_code not in {301, 302, 303, 307, 308} or not response.headers.get("location"):
            return client, response, is_async
        if hop == _MAX_REDIRECTS:
            await _close_upstream(client, response, is_async)
            raise HTTPException(502, "WebDAV redirect limit exceeded")

        location = urljoin(normalized_url, response.headers["location"])
        await _close_upstream(client, response, is_async)
        try:
            next_url, _ = _validate_and_resolve_url(location, resolve_dns=transport is None)
        except ValueError as exc:
            raise HTTPException(502, "WebDAV redirect target is blocked") from exc
        next_parts = urlsplit(next_url)
        next_origin = (next_parts.scheme, next_parts.hostname, next_parts.port)
        if current_origin != next_origin:
            current_auth = None
            current_headers = {key: value for key, value in current_headers.items()
                               if key.lower() != "authorization"}
        if response.status_code == 303:
            current_method = "GET"
            current_body = None
        current_url = next_url

    raise HTTPException(502, "WebDAV redirect limit exceeded")


async def _read_response_limited(client, response, is_async, limit: int) -> bytes:
    chunks = []
    size = 0
    try:
        if is_async:
            async for chunk in response.aiter_bytes():
                size += len(chunk)
                if size > limit:
                    raise HTTPException(502, "WebDAV response exceeded the 4 MiB limit")
                chunks.append(chunk)
        else:
            iterator = iter(response.iter_bytes())
            while True:
                chunk = await run_in_threadpool(next, iterator, None)
                if chunk is None:
                    break
                size += len(chunk)
                if size > limit:
                    raise HTTPException(502, "WebDAV response exceeded the 4 MiB limit")
                chunks.append(chunk)
        return b"".join(chunks)
    finally:
        await _close_upstream(client, response, is_async)


async def _close_upstream(client, response, is_async):
    if is_async:
        await response.aclose()
        await client.aclose()
    else:
        await run_in_threadpool(response.close)
        await run_in_threadpool(client.close)


async def _iter_upstream(client, response, is_async):
    try:
        if is_async:
            async for chunk in response.aiter_bytes():
                yield chunk
        else:
            iterator = iter(response.iter_bytes())
            while True:
                chunk = await run_in_threadpool(next, iterator, None)
                if chunk is None:
                    break
                yield chunk
    finally:
        await _close_upstream(client, response, is_async)


def register_webdav_routes(app, *, db, authenticated, access_guard, transport=None, sso_cookie_name=None):
    dns_check = transport is None

    def get_connection(owner: str, conn_id: str):
        record = db.external_drive_get(owner, conn_id)
        if not record or record.get("provider") != "webdav":
            raise HTTPException(404, "WebDAV connection not found")
        return dict(record)

    @app.post("/api/integrations/webdav/connections", status_code=status.HTTP_201_CREATED)
    async def add_connection(body: WebDavConnection, owner: str = Depends(authenticated)):
        label = body.label.strip()
        if not label or len(label) > 120:
            raise HTTPException(400, "Label must contain 1 to 120 characters")
        try:
            base_url = validate_webdav_url(body.base_url, resolve_dns=dns_check)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        try:
            client, response, is_async = await _request(
                base_url, "PROPFIND", transport=transport,
                headers={"Depth": "0", "Content-Type": "application/xml"},
                auth=(body.username, body.password) if body.username or body.password else None,
                body=b"<?xml version='1.0'?><d:propfind xmlns:d='DAV:'><d:prop><d:resourcetype/></d:prop></d:propfind>",
            )
            status = response.status_code
            await _read_response_limited(client, response, is_async, _PROPFIND_MAX_BYTES)
        except ValueError as exc:
            raise HTTPException(400, "WebDAV target is invalid or non-public") from exc
        except httpx.HTTPError as exc:
            raise HTTPException(502, "Unable to connect to WebDAV server") from exc
        if status in {401, 403}:
            raise HTTPException(400, "WebDAV authentication was rejected")
        if status not in {200, 207}:
            raise HTTPException(502, f"WebDAV connectivity check failed ({status})")
        now = int(time.time())
        conn_id = uuid4().hex
        ciphertext = encrypt_secret({"password": body.password})
        created = db.external_drive_create(owner, "webdav", label, base_url=base_url,
                                           username=body.username, secret_ciphertext=ciphertext, now=now)
        return {"id": created["id"], "label": created["label"], "base_url": created["base_url"],
                "username": created.get("username"), "created_at": created["created_at"]}

    @app.delete("/api/integrations/webdav/connections/{conn_id}")
    async def delete_connection(conn_id: str, owner: str = Depends(authenticated)):
        record = db.external_drive_get(owner, conn_id)
        if not record or record.get("provider") != "webdav" or not db.external_drive_delete(owner, conn_id):
            raise HTTPException(404, "WebDAV connection not found")
        return {"deleted": True}

    def direct_link_response(owner: str, conn_id: str, path: str):
        record = get_connection(owner, conn_id)
        normalized = _normalize_path(path)
        try:
            url, _ = _validate_and_resolve_url(
                _join_url(record["base_url"], normalized), resolve_dns=dns_check,
            )
        except ValueError as exc:
            raise HTTPException(400, "Stored WebDAV URL is invalid") from exc
        auth = _basic_auth(record)
        headers = {}
        if auth:
            credential = base64.b64encode(f"{auth[0]}:{auth[1]}".encode("utf-8")).decode("ascii")
            headers["Authorization"] = f"Basic {credential}"
        filename = normalized.rsplit("/", 1)[-1]
        return {
            "url": url,
            "headers": headers,
            "filename": filename,
            "size": None,
            "content_type": guess_content_type(filename),
            "expires_at": int(time.time()) + 300,
        }

    @app.post("/api/integrations/webdav/direct-link")
    async def direct_link_alias(body: WebDavDirectLinkRequest, owner: str = Depends(authenticated)):
        if not body.conn_id:
            raise HTTPException(422, "conn_id is required")
        return JSONResponse(direct_link_response(owner, body.conn_id, body.path),
                            headers={"Cache-Control": "private, no-store"})

    @app.post("/api/integrations/webdav/{conn_id}/direct-link")
    async def direct_link(conn_id: str, body: WebDavDirectLinkRequest,
                          owner: str = Depends(authenticated)):
        return JSONResponse(direct_link_response(owner, conn_id, body.path),
                            headers={"Cache-Control": "private, no-store"})

    @app.get("/api/integrations/webdav/{conn_id}/files")
    async def list_files(conn_id: str, dir: str = Query("/"), owner: str = Depends(authenticated)):
        record = get_connection(owner, conn_id)
        normalized = _normalize_path(dir)
        try:
            url = validate_webdav_url(_join_url(record["base_url"], normalized), resolve_dns=dns_check)
            client, response, is_async = await _request(
                url, "PROPFIND", transport=transport,
                headers={"Depth": "1", "Content-Type": "application/xml"}, auth=_basic_auth(record),
                body=b"<?xml version='1.0'?><d:propfind xmlns:d='DAV:'><d:allprop/></d:propfind>",
            )
            status = response.status_code
            content = await _read_response_limited(client, response, is_async, _PROPFIND_MAX_BYTES)
        except ValueError as exc:
            raise HTTPException(400, "Stored WebDAV URL is invalid") from exc
        except httpx.HTTPError as exc:
            raise HTTPException(502, "Unable to read WebDAV directory") from exc
        if status not in {200, 207}:
            raise HTTPException(502, f"WebDAV directory request failed ({status})")
        root_path = urlsplit(record["base_url"]).path
        return {"connection_id": conn_id, "dir": normalized,
                "items": _parse_multistatus(content, normalized, root_path)}

    async def webdav_tree(conn_id: str, path: str, max_depth: int, max_items: int, owner: str):
        record = get_connection(owner, conn_id)
        normalized_root = _normalize_path(path)
        base_path = urlsplit(record["base_url"]).path

        async def list_directory(current_path: str):
            try:
                url = validate_webdav_url(
                    _join_url(record["base_url"], current_path), resolve_dns=dns_check,
                )
                client, response, is_async = await _request(
                    url, "PROPFIND", transport=transport,
                    headers={"Depth": "1", "Content-Type": "application/xml"},
                    auth=_basic_auth(record),
                    body=b"<?xml version='1.0'?><d:propfind xmlns:d='DAV:'><d:allprop/></d:propfind>",
                )
                status_code = response.status_code
                content = await _read_response_limited(client, response, is_async, _PROPFIND_MAX_BYTES)
            except ValueError as exc:
                raise HTTPException(400, "Stored WebDAV URL is invalid") from exc
            except httpx.HTTPError as exc:
                raise HTTPException(502, "Unable to read WebDAV directory") from exc
            if status_code not in {200, 207}:
                raise HTTPException(502, f"WebDAV directory request failed ({status_code})")
            return _parse_multistatus(content, current_path, base_path)

        return await build_folder_tree(
            "webdav", normalized_root, list_directory,
            max_depth=max_depth, max_items=max_items,
        )

    @app.get("/api/integrations/webdav/{conn_id}/tree")
    async def get_tree(conn_id: str, path: str = Query("/"), max_depth: int = Query(8),
                       max_items: int = Query(500), owner: str = Depends(authenticated)):
        return await webdav_tree(conn_id, path, max_depth, max_items, owner)

    @app.post("/api/integrations/webdav/{conn_id}/tree")
    async def post_tree(conn_id: str, body: WebDavTreeRequest, owner: str = Depends(authenticated)):
        return await webdav_tree(conn_id, body.path, body.max_depth, body.max_items, owner)

    @app.post("/api/integrations/webdav/{conn_id}/stream-ticket")
    async def create_stream_ticket(conn_id: str, body: StreamTicket, owner: str = Depends(authenticated)):
        get_connection(owner, conn_id)
        path = _normalize_path(body.path)
        token = sign_token("external_stream_ticket", {
            "owner": owner, "provider": "webdav", "conn_id": conn_id, "path": path,
        }, 900)
        return {"ticket": token,
                "stream_url": f"/api/integrations/webdav/{quote(conn_id, safe='')}/stream?path={quote(path, safe='')}&ticket={quote(token, safe='')}",
                "expires_in": 900}

    @app.get("/api/integrations/webdav/{conn_id}/stream")
    async def stream_file(conn_id: str, request: Request, path: str = Query(...), ticket: str | None = None,
                          download: bool = False):
        normalized = _normalize_path(path)
        ticket_payload = None
        if ticket:
            try:
                ticket_payload = verify_token("external_stream_ticket", ticket)
            except ValueError as exc:
                raise HTTPException(401, "Invalid or expired stream ticket") from exc
            if (ticket_payload.get("provider") != "webdav" or ticket_payload.get("conn_id") != conn_id
                    or ticket_payload.get("path") != normalized):
                raise HTTPException(403, "Stream ticket does not match this file")
        explicit_owner = await run_in_threadpool(request.app.state.resolve_explicit_owner, request)
        if explicit_owner and ticket_payload and explicit_owner != ticket_payload.get("owner"):
            raise HTTPException(403, "Stream ticket belongs to another user")
        account = explicit_owner or (ticket_payload or {}).get("owner")
        if not account:
            raise HTTPException(401, "Authentication or stream ticket required")
        await access_guard.require(account)
        record = get_connection(account, conn_id)
        try:
            url = validate_webdav_url(_join_url(record["base_url"], normalized), resolve_dns=dns_check)
        except ValueError as exc:
            raise HTTPException(400, "Stored WebDAV URL is invalid") from exc
        headers = {}
        if request.headers.get("range"):
            headers["Range"] = request.headers["range"]
        try:
            client, response, is_async = await _request(
                url, "GET", transport=transport, headers=headers, auth=_basic_auth(record),
                stream_timeout=True,
            )
        except ValueError as exc:
            raise HTTPException(502, "WebDAV target is invalid or non-public") from exc
        except httpx.HTTPError as exc:
            raise HTTPException(502, "Unable to stream WebDAV file") from exc
        if response.status_code not in {200, 206}:
            status = response.status_code
            await _close_upstream(client, response, is_async)
            raise HTTPException(502, f"WebDAV file request failed ({status})")
        filename = normalized.rsplit("/", 1)[-1]
        response_headers = {"Cache-Control": "private, no-store", "Accept-Ranges": response.headers.get("Accept-Ranges", "bytes")}
        for name in ("Content-Range", "Content-Length"):
            if name in response.headers:
                response_headers[name] = response.headers[name]
        if download:
            response_headers["Content-Disposition"] = f"attachment; filename*=UTF-8''{quote(filename, safe='')}"
        content_type = response.headers.get("Content-Type", "").split(";", 1)[0]
        if not content_type or content_type == "application/octet-stream":
            content_type = guess_content_type(filename, content_type or None)
        return StreamingResponse(_iter_upstream(client, response, is_async), status_code=response.status_code,
                                 media_type=content_type, headers=response_headers)
