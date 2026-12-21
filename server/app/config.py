"""Runtime capacity settings for the sync server."""

from functools import lru_cache
from ipaddress import IPv4Network, IPv6Network, ip_network
import logging
import os


# Keep these values available to health probes and desktop compatibility gates.
SERVER_VERSION = os.environ.get("INKOS_SERVER_VERSION", "0.9.0").strip() or "0.9.0"
API_VERSION = "1"


# Reuse connections across blocking I/O in the app's thread pool.
DEFAULT_DB_POOL_SIZE = 8
# Single-worker by default; configure INKOS_REALTIME_REDIS_URL to fan out rooms
# and P2P signaling across multiple Uvicorn workers.
DEFAULT_UVICORN_WORKERS = 1
DEFAULT_ROOM_MAX_PARTICIPANTS = 32
MIN_ROOM_MAX_PARTICIPANTS = 1
MAX_ROOM_MAX_PARTICIPANTS = 1024

_LOGGER = logging.getLogger(__name__)


def positive_int_env(name: str, default: int) -> int:
    try:
        value = int(os.environ.get(name, str(default)))
        if value > 0:
            return value
    except ValueError:
        pass
    raise ValueError(f"{name} must be a positive integer")


def room_max_participants(default: int = DEFAULT_ROOM_MAX_PARTICIPANTS) -> int:
    """Return the validated maximum number of concurrent participants per share room."""
    raw = os.environ.get("INKOS_ROOM_MAX_PARTICIPANTS")
    if raw is None or not raw.strip():
        value = default
    else:
        try:
            value = int(raw.strip())
        except ValueError as exc:
            raise ValueError(
                f"INKOS_ROOM_MAX_PARTICIPANTS must be an integer between "
                f"{MIN_ROOM_MAX_PARTICIPANTS} and {MAX_ROOM_MAX_PARTICIPANTS}"
            ) from exc
    if not (MIN_ROOM_MAX_PARTICIPANTS <= value <= MAX_ROOM_MAX_PARTICIPANTS):
        raise ValueError(
            f"INKOS_ROOM_MAX_PARTICIPANTS must be between "
            f"{MIN_ROOM_MAX_PARTICIPANTS} and {MAX_ROOM_MAX_PARTICIPANTS}"
        )
    return value


def realtime_redis_url() -> str | None:
    """Return the configured Redis URL for multi-worker realtime fanout, or None."""
    value = os.environ.get("INKOS_REALTIME_REDIS_URL", "").strip()
    return value or None


def resolve_uvicorn_workers(*, logger: logging.Logger | None = None) -> int:
    """Resolve INKOS_UVICORN_WORKERS and warn if multi-worker mode lacks a shared broker."""
    workers = positive_int_env("INKOS_UVICORN_WORKERS", DEFAULT_UVICORN_WORKERS)
    if workers > 1 and not realtime_redis_url():
        (logger or _LOGGER).warning(
            "INKOS_UVICORN_WORKERS=%s is configured without INKOS_REALTIME_REDIS_URL; "
            "real-time room broadcasts, presence, and P2P signaling will stay isolated per worker "
            "unless sticky room routing is enforced at the reverse proxy or INKOS_REALTIME_REDIS_URL is set.",
            workers,
        )
    return workers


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
    """Return configured trusted reverse-proxy networks from INKOS_TRUSTED_PROXY_CIDRS."""
    return _parse_trusted_proxy_networks(os.environ.get("INKOS_TRUSTED_PROXY_CIDRS", ""))
