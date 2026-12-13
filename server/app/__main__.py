"""Run the sync server from the repository root with python -m server.app."""

import uvicorn

from .config import DEFAULT_UVICORN_WORKERS, positive_int_env


if __name__ == "__main__":
    uvicorn.run(
        "server.app.main:app",
        workers=positive_int_env("INKOS_UVICORN_WORKERS", DEFAULT_UVICORN_WORKERS),
    )
