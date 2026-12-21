"""Shared environment variable helper for MCP modules.

Delegates to ``server.app.env`` when available so deprecation warnings and
precedence rules stay identical across the server and MCP runtime, with a
standalone fallback when ``mcp/`` is run independently.
"""

from __future__ import annotations

try:
    from server.app.env import (  # noqa: F401
        get_env,
        get_env_bool,
        get_env_first,
        get_env_float,
        get_env_int,
        reset_deprecation_warnings,
    )
except ImportError:
    import logging
    import os
    from threading import Lock
    from typing import Iterable

    logger = logging.getLogger(__name__)
    logger.addHandler(logging.NullHandler())
    _warned_legacy_vars: set[str] = set()
    _warned_lock = Lock()
    _TRUE_VALUES = frozenset({"1", "true", "yes", "on"})

    def reset_deprecation_warnings() -> None:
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

    def get_env(name: str, default: str | None = None) -> str | None:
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
        raw = get_env(name)
        if raw is None:
            return default
        return raw.strip().lower() in set(truthy)

    def get_env_int(name: str, default: int) -> int:
        raw = get_env(name)
        if raw is None or not raw.strip():
            return default
        return int(raw)

    def get_env_float(name: str, default: float) -> float:
        raw = get_env(name)
        if raw is None or not raw.strip():
            return default
        return float(raw)

    def get_env_first(candidates: Iterable[str], default: str | None = None) -> str | None:
        for candidate in candidates:
            value = get_env(candidate) if candidate.startswith(("FOLVEN_", "INKOS_")) else os.environ.get(candidate)
            if value is not None and value != "":
                return value
        return default
