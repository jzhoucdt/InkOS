"""Static asset caching, conditional requests, CDN offloading, and response compression."""

from email.utils import parsedate_to_datetime
from datetime import timezone
import mimetypes
import os
from pathlib import Path
import re
from urllib.parse import quote, unquote, urlsplit

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse, RedirectResponse
from starlette.datastructures import Headers
from starlette.middleware.gzip import GZipResponder, IdentityResponder
from starlette.types import ASGIApp, Message, Receive, Scope, Send

IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable"
HTML_CACHE_CONTROL = "no-cache"
DEFAULT_STATIC_CACHE_CONTROL = "public, max-age=3600"
CDN_REDIRECT_CACHE_CONTROL = "public, max-age=3600"

_NOT_MODIFIED_HEADERS = (
    "cache-control",
    "content-location",
    "date",
    "etag",
    "expires",
    "last-modified",
    "vary",
)

# Matches content-hashed asset stems such as "index-B3x9k2_a" or "vendor.a1b2c3d4"
# (at least 8 hash characters including at least one digit to avoid false positives on plain words).
_HASHED_STEM_RE = re.compile(r"[-.](?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{8,}$")

_COMPRESSIBLE_MEDIA_TYPES = frozenset({
    "application/javascript",
    "application/x-javascript",
    "application/json",
    "application/manifest+json",
    "application/wasm",
    "application/x-ndjson",
    "application/xhtml+xml",
    "application/xml",
    "image/svg+xml",
})


def _is_compressible_content_type(content_type: str) -> bool:
    media_type = content_type.split(";", 1)[0].strip().lower()
    if not media_type or media_type == "text/event-stream":
        return False
    if media_type.startswith("text/"):
        return True
    if media_type in _COMPRESSIBLE_MEDIA_TYPES:
        return True
    return media_type.endswith(("+json", "+xml"))


def _accepts_encoding(accept_encoding: str, coding_name: str) -> bool:
    qualities: dict[str, float] = {}
    for entry in accept_encoding.split(","):
        coding, *parameters = entry.strip().lower().split(";")
        coding = coding.strip()
        if not coding:
            continue
        quality = 1.0
        for parameter in parameters:
            name, _, value = parameter.strip().partition("=")
            if name.strip() == "q":
                try:
                    quality = float(value)
                except ValueError:
                    quality = 0.0
        qualities[coding] = quality
    if coding_name in qualities:
        return 0.0 < qualities[coding_name] <= 1.0
    return False


class _SelectiveIdentityResponder(IdentityResponder):
    async def send_with_compression(self, message: Message) -> None:
        if message["type"] == "http.response.start":
            self.initial_message = message
            status = message.get("status", 200)
            headers = Headers(raw=self.initial_message["headers"])
            self.content_encoding_set = "content-encoding" in headers
            content_type = headers.get("content-type", "")
            self.content_type_is_excluded = (
                status < 200
                or status in {204, 206, 304}
                or not _is_compressible_content_type(content_type)
            )
            return
        await super().send_with_compression(message)


class _SelectiveGZipResponder(GZipResponder, _SelectiveIdentityResponder):
    pass


class CompressibleGZipMiddleware:
    """GZip middleware that only compresses compressible text/JSON/JS/CSS/SVG/WASM responses."""

    def __init__(self, app: ASGIApp, minimum_size: int = 500, compresslevel: int = 6) -> None:
        self.app = app
        self.minimum_size = minimum_size
        self.compresslevel = compresslevel

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        headers = Headers(scope=scope)
        accept_encoding = headers.get("accept-encoding", "")
        responder: ASGIApp
        if _accepts_encoding(accept_encoding, "gzip"):
            responder = _SelectiveGZipResponder(
                self.app, self.minimum_size, compresslevel=self.compresslevel,
            )
        else:
            responder = _SelectiveIdentityResponder(self.app, self.minimum_size)
        await responder(scope, receive, send)


def _has_unsafe_raw_path(request: Request) -> bool:
    raw_path = request.scope.get("raw_path")
    if not raw_path:
        return False
    try:
        decoded_ascii = raw_path.decode("latin-1")
    except Exception:
        return True
    lower = decoded_ascii.lower()
    if any(token in lower for token in ("%2e", "%2f", "%5c", "%00", "\\")):
        return True
    if "//" in decoded_ascii:
        return True
    return False


def validate_static_relative_path(raw_path: str) -> str | None:
    """Validate and normalize a relative static path, returning None on traversal or unsafe characters."""
    if not raw_path:
        return ""
    if any(ch in raw_path for ch in ("\x00", "\\", "\r", "\n")):
        return None
    if any(ord(ch) < 32 for ch in raw_path):
        return None
    trimmed = raw_path.lstrip("/")
    if not trimmed:
        return ""
    if raw_path.startswith("//") or "//" in trimmed:
        return None
    segments = trimmed.split("/")
    for segment in segments:
        if not segment or segment in {".", ".."}:
            return None
        unquoted = unquote(segment)
        if unquoted in {".", ".."} or "/" in unquoted or "\\" in unquoted or "\x00" in unquoted:
            return None
        if ":" in segment and segment.lower().startswith(("http:", "https:", "javascript:", "data:")):
            return None
    return "/".join(segments)


def is_immutable_static_asset(relative_path: str) -> bool:
    """Return True for content-hashed static build assets safe for immutable caching/CDN offloading."""
    normalized = validate_static_relative_path(relative_path)
    if not normalized:
        return False
    suffix = Path(normalized).suffix.lower()
    if suffix in {".html", ".htm"}:
        return False
    if normalized.startswith("assets/"):
        return True
    stem = Path(normalized).stem
    return bool(_HASHED_STEM_RE.search(stem))


def static_cache_control(relative_path: str, candidate: Path, static_index: Path) -> str:
    if candidate == static_index or candidate.suffix.lower() in {".html", ".htm"}:
        return HTML_CACHE_CONTROL
    if is_immutable_static_asset(relative_path):
        return IMMUTABLE_CACHE_CONTROL
    return DEFAULT_STATIC_CACHE_CONTROL


def build_cdn_redirect_url(cdn_base_url: str, relative_path: str) -> str | None:
    normalized = validate_static_relative_path(relative_path)
    if not normalized:
        return None
    encoded_path = "/".join(quote(segment, safe="") for segment in normalized.split("/"))
    target = f"{cdn_base_url.rstrip('/')}/{encoded_path}"
    base_parts = urlsplit(cdn_base_url)
    target_parts = urlsplit(target)
    if (target_parts.scheme != base_parts.scheme
            or target_parts.netloc != base_parts.netloc
            or target_parts.username is not None
            or target_parts.password is not None):
        return None
    return target


def _normalize_etag(tag: str) -> str:
    stripped = tag.strip()
    if stripped.startswith(("W/", "w/")):
        stripped = stripped[2:].strip()
    return stripped


def is_not_modified(request_headers: Headers, response_headers: Headers) -> bool:
    """Evaluate RFC 9110 If-None-Match and If-Modified-Since preconditions."""
    if_none_match = request_headers.get("if-none-match")
    if if_none_match is not None:
        etag = response_headers.get("etag")
        if not etag:
            return False
        normalized_etag = _normalize_etag(etag)
        for candidate in if_none_match.split(","):
            token = candidate.strip()
            if token == "*" or _normalize_etag(token) == normalized_etag:
                return True
        return False

    if_modified_since = request_headers.get("if-modified-since")
    last_modified = response_headers.get("last-modified")
    if if_modified_since and last_modified:
        try:
            ims_dt = parsedate_to_datetime(if_modified_since)
            lm_dt = parsedate_to_datetime(last_modified)
        except (TypeError, ValueError, IndexError):
            return False
        if ims_dt.tzinfo is None:
            ims_dt = ims_dt.replace(tzinfo=timezone.utc)
        if lm_dt.tzinfo is None:
            lm_dt = lm_dt.replace(tzinfo=timezone.utc)
        return int(ims_dt.timestamp()) >= int(lm_dt.timestamp())

    return False


def not_modified_response(response_headers: Headers) -> Response:
    headers = {
        name: value
        for name, value in response_headers.items()
        if name.lower() in _NOT_MODIFIED_HEADERS
    }
    return Response(status_code=304, headers=headers)


def _select_precompressed_file(
    candidate: Path, static_root: Path, accept_encoding: str,
) -> tuple[Path, str | None, str | None]:
    """Return (file_to_serve, content_encoding, media_type) using .br/.gz siblings when available."""
    if candidate.suffix.lower() in {".br", ".gz"}:
        return candidate, None, None
    for encoding, ext in (("br", ".br"), ("gzip", ".gz")):
        if not _accepts_encoding(accept_encoding, encoding):
            continue
        compressed = candidate.with_name(candidate.name + ext)
        try:
            resolved = compressed.resolve()
            resolved.relative_to(static_root)
        except (OSError, ValueError):
            continue
        if resolved.is_file():
            media_type = mimetypes.guess_type(candidate.name)[0] or "application/octet-stream"
            return resolved, encoding, media_type
    return candidate, None, None


def register_static_routes(
    app: FastAPI,
    static_dir_value: str,
    *,
    cdn_base_url: str | None = None,
) -> None:
    static_root = Path(static_dir_value).resolve()
    static_index = static_root / "index.html"
    if not (static_root.is_dir() and static_index.is_file()):
        return

    @app.api_route("/{static_path:path}", methods=["GET", "HEAD"], include_in_schema=False)
    def serve_static(static_path: str, request: Request):
        request_path = request.url.path
        if (request_path == "/api" or request_path.startswith(("/api/", "/mcp", "/ws"))
                or request_path == "/health"):
            raise HTTPException(404, "Not found")
        if _has_unsafe_raw_path(request):
            raise HTTPException(404, "Not found")
        relative_path = validate_static_relative_path(static_path)
        if relative_path is None:
            raise HTTPException(404, "Not found")

        candidate = (static_root / relative_path).resolve()
        try:
            candidate.relative_to(static_root)
        except ValueError:
            raise HTTPException(404, "Not found") from None

        if candidate.is_dir():
            candidate = candidate / "index.html"
        if not candidate.is_file():
            if relative_path.startswith("assets/"):
                raise HTTPException(404, "Not found")
            candidate = static_index

        if cdn_base_url and candidate != static_index and is_immutable_static_asset(relative_path):
            redirect_url = build_cdn_redirect_url(cdn_base_url, relative_path)
            if redirect_url is None:
                raise HTTPException(404, "Not found")
            return RedirectResponse(
                url=redirect_url,
                status_code=302,
                headers={"Cache-Control": CDN_REDIRECT_CACHE_CONTROL},
            )

        cache_control = static_cache_control(relative_path, candidate, static_index)
        accept_encoding = request.headers.get("accept-encoding", "")
        served_path, content_encoding, media_type = _select_precompressed_file(
            candidate, static_root, accept_encoding,
        )
        stat_result = os.stat(served_path)
        headers: dict[str, str] = {"Cache-Control": cache_control}
        if content_encoding:
            headers["Content-Encoding"] = content_encoding
            headers["Vary"] = "Accept-Encoding"
        response = FileResponse(
            served_path,
            stat_result=stat_result,
            media_type=media_type,
            headers=headers,
        )
        if is_not_modified(request.headers, response.headers):
            return not_modified_response(response.headers)
        return response
