"""Runtime capacity settings for the sync server."""

import os


# Reuse connections across blocking I/O in the app's thread pool.
DEFAULT_DB_POOL_SIZE = 8
# Rooms, session signing, and P2P signaling are local to each process.
DEFAULT_UVICORN_WORKERS = 1


def positive_int_env(name: str, default: int) -> int:
    try:
        value = int(os.environ.get(name, str(default)))
        if value > 0:
            return value
    except ValueError:
        pass
    raise ValueError(f"{name} must be a positive integer")
