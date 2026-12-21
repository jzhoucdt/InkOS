"""Shared dual HTTP header helpers for the Expand branding compatibility window.

Accepts ``X-Folven-*`` primary headers and falls back to ``X-InkOS-*`` legacy
headers so mixed client and server versions interoperate seamlessly.
"""

from __future__ import annotations

from collections.abc import Mapping

FOLVEN_OCR_SECRET_HEADER = "X-Folven-OCR-Secret"
LEGACY_OCR_SECRET_HEADER = "X-InkOS-OCR-Secret"

FOLVEN_SHARE_TOKEN_HEADER = "X-Folven-Share-Token"
LEGACY_SHARE_TOKEN_HEADER = "X-InkOS-Share-Token"

FOLVEN_SHARE_SESSION_HEADER = "X-Folven-Share-Session"
LEGACY_SHARE_SESSION_HEADER = "X-InkOS-Share-Session"

FOLVEN_CONVERTER_HEADER = "X-Folven-Converter"
LEGACY_CONVERTER_HEADER = "X-InkOS-Converter"

FOLVEN_ERROR_CODE_HEADER = "X-Folven-Error-Code"
LEGACY_ERROR_CODE_HEADER = "X-InkOS-Error-Code"

FOLVEN_ACTOR_HEADER = "X-Folven-Actor"
LEGACY_ACTOR_HEADER = "X-InkOS-Actor"

FOLVEN_ACTOR_ROLE_HEADER = "X-Folven-Actor-Role"
LEGACY_ACTOR_ROLE_HEADER = "X-InkOS-Actor-Role"

FOLVEN_SCOPES_HEADER = "X-Folven-Scopes"
LEGACY_SCOPES_HEADER = "X-InkOS-Scopes"

CORS_ALLOW_DUAL_HEADERS = (
    FOLVEN_OCR_SECRET_HEADER,
    LEGACY_OCR_SECRET_HEADER,
    FOLVEN_SHARE_TOKEN_HEADER,
    LEGACY_SHARE_TOKEN_HEADER,
    FOLVEN_SHARE_SESSION_HEADER,
    LEGACY_SHARE_SESSION_HEADER,
)

CORS_EXPOSE_DUAL_HEADERS = (
    FOLVEN_CONVERTER_HEADER,
    LEGACY_CONVERTER_HEADER,
    FOLVEN_ERROR_CODE_HEADER,
    LEGACY_ERROR_CODE_HEADER,
)


def get_dual_header(
    headers: Mapping[str, str],
    primary: str,
    legacy: str,
    default: str | None = None,
) -> str | None:
    """Read ``primary`` header first, falling back to ``legacy``."""
    value = headers.get(primary)
    if value is not None:
        return value
    value = headers.get(legacy)
    if value is not None:
        return value
    return default


def has_dual_header(headers: Mapping[str, str], primary: str, legacy: str) -> bool:
    """Return True if either ``primary`` or ``legacy`` header is present."""
    return primary in headers or legacy in headers


def dual_response_headers(primary: str, legacy: str, value: str) -> dict[str, str]:
    """Emit both primary and legacy response headers during the compatibility window."""
    return {primary: value, legacy: value}
