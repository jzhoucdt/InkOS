"""Runtime capacity settings for the sync server."""

from functools import lru_cache
from ipaddress import IPv4Network, IPv6Network, ip_network
import os

from .env import get_env


# Keep these values available to health probes and desktop compatibility gates.
SERVER_VERSION = (get_env("SERVER_VERSION", "0.9.0") or "0.9.0").strip() or "0.9.0"
API_VERSION = "1"


# Reuse connections across blocking I/O in the app's thread pool.
DEFAULT_DB_POOL_SIZE = 8
# Rooms, session signing, and P2P signaling are local to each process.
DEFAULT_UVICORN_WORKERS = 1


def positive_int_env(name: str, default: int) -> int:
    try:
        raw = get_env(name, str(default)) if name.startswith(("FOLVEN_", "INKOS_")) else os.environ.get(name, str(default))
        value = int(raw if raw is not None else str(default))
        if value > 0:
            return value
    except ValueError:
        pass
    raise ValueError(f"{name} must be a positive integer")


def baidu_web_stream_proxy_mode() -> str:
    """Return the configured policy for proxying Baidu web video streams."""
    value = os.environ.get("BAIDU_WEB_STREAM_PROXY_MODE", "owner_only").strip().lower()
    return value if value in {"owner_only", "disabled", "all"} else "owner_only"


def web_video_proxy_allowed(mode: str, allowed_for_user: bool, role: str | None) -> bool:
    if not allowed_for_user or mode == "disabled":
        return False
    return mode == "all" or (mode == "owner_only" and role == "owner")


@lru_cache(maxsize=16)
def _parse_trusted_proxy_networks(raw: str) -> tuple[IPv4Network | IPv6Network, ...]:
    networks: list[IPv4Network | IPv6Network] = []
    for item in raw.split(","):
        entry = item.strip()
        if not entry:
            continue
        try:
            networks.append(ip_network(entry, strict=False))
        except ValueError:
            continue
    return tuple(networks)


def trusted_proxy_networks() -> tuple[IPv4Network | IPv6Network, ...]:
    """Return configured trusted reverse-proxy networks from FOLVEN_TRUSTED_PROXY_CIDRS (or legacy INKOS_TRUSTED_PROXY_CIDRS)."""
    return _parse_trusted_proxy_networks(get_env("TRUSTED_PROXY_CIDRS", "") or "")
