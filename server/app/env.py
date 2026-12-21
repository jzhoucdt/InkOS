"""Shared environment variable helpers for the Expand branding compatibility window.

Reads ``FOLVEN_<SUFFIX>`` first and falls back to ``INKOS_<SUFFIX>`` with a
one-time deprecation warning per legacy variable name.
"""

from __future__ import annotations

import logging
import os
from threading import Lock
from typing import Iterable, overload

logger = logging.getLogger(__name__)
logger.addHandler(logging.NullHandler())

_warned_legacy_vars: set[str] = set()
_warned_lock = Lock()

_TRUE_VALUES = frozenset({"1", "true", "yes", "on"})


def reset_deprecation_warnings() -> None:
    """Clear recorded deprecation warnings (intended for tests)."""
    with _warned_lock:
        _warned_legacy_vars.clear()


def _warn_legacy(legacy_name: str, primary_name: str) -> None:
    with _warned_lock:
        if legacy_name in _warned_legacy_vars:
            return
        _warned_legacy_vars.add(legacy_name)
    logger.warning(
        "Environment variable %s is deprecated; please migrate to %s",
        legacy_name,
        primary_name,
    )


def _normalize_suffix(name: str) -> str:
    if name.startswith("FOLVEN_"):
        return name[len("FOLVEN_"):]
    if name.startswith("INKOS_"):
        return name[len("INKOS_"):]
    return name


@overload
def get_env(name: str) -> str | None: ...


@overload
def get_env(name: str, default: str) -> str: ...


@overload
def get_env(name: str, default: None) -> str | None: ...


def get_env(name: str, default: str | None = None) -> str | None:
    """Return ``FOLVEN_<suffix>`` if set and non-empty, else fall back to ``INKOS_<suffix>``.

    ``name`` may be passed either as a bare suffix (e.g. ``"OCR_SECRET"``) or
    prefixed with ``FOLVEN_`` / ``INKOS_``.
    """
    suffix = _normalize_suffix(name)
    primary_name = f"FOLVEN_{suffix}"
    legacy_name = f"INKOS_{suffix}"

    primary = os.environ.get(primary_name)
    if primary is not None and primary != "":
        return primary

    legacy = os.environ.get(legacy_name)
    if legacy is not None and legacy != "":
        _warn_legacy(legacy_name, primary_name)
        return legacy

    if primary is not None:
        return primary
    if legacy is not None:
        return legacy
    return default


def get_env_bool(name: str, default: bool = False, *, truthy: Iterable[str] = _TRUE_VALUES) -> bool:
    """Read a boolean env var from ``FOLVEN_<suffix>`` with fallback to ``INKOS_<suffix>``."""
    raw = get_env(name)
    if raw is None:
        return default
    return raw.strip().lower() in set(truthy)


def get_env_int(name: str, default: int) -> int:
    """Read an integer env var from ``FOLVEN_<suffix>`` with fallback to ``INKOS_<suffix>``."""
    raw = get_env(name)
    if raw is None or not raw.strip():
        return default
    return int(raw)


def get_env_float(name: str, default: float) -> float:
    """Read a float env var from ``FOLVEN_<suffix>`` with fallback to ``INKOS_<suffix>``."""
    raw = get_env(name)
    if raw is None or not raw.strip():
        return default
    return float(raw)


def get_env_first(candidates: Iterable[str], default: str | None = None) -> str | None:
    """Return the first non-empty value among candidate env var names.

    Any candidate starting with ``FOLVEN_`` or ``INKOS_`` is automatically
    resolved with ``FOLVEN_*`` taking precedence over ``INKOS_*``.
    """
    for candidate in candidates:
        if candidate.startswith(("FOLVEN_", "INKOS_")):
            value = get_env(candidate)
        else:
            value = os.environ.get(candidate)
        if value is not None and value != "":
            return value
    return default
