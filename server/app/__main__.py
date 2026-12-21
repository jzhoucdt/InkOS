"""Run the sync server from the repository root with python -m server.app."""

import argparse
import hashlib
import getpass
import os
import secrets
import uvicorn

from .config import DEFAULT_UVICORN_WORKERS, positive_int_env
from .db import Database


def main():
    parser = argparse.ArgumentParser(description="Folven Canvas self-hosted server")
    subparsers = parser.add_subparsers(dest="command")
    reset = subparsers.add_parser("reset-password", help="reset a local account password")
    reset.add_argument("username")
    reset.add_argument("--password")
    args = parser.parse_args()
    if args.command == "reset-password":
        password = args.password if args.password is not None else getpass.getpass("New password: ")
        if len(password) < 8:
            parser.error("password must be at least 8 characters")
        db = Database()
        try:
            account = db.get_account(args.username.strip().casefold())
            if account is None:
                print("Account not found", file=__import__("sys").stderr)
                return 1
            salt = secrets.token_bytes(16)
            digest = hashlib.scrypt(password.encode(), salt=salt, n=2**14, r=8, p=1)
            db.update_account_password(account["id"], salt, digest)
            print("Password updated")
            return 0
        finally:
            db.close()
    uvicorn.run(
        "server.app.main:app",
        host=os.getenv("HOST", "127.0.0.1"),
        port=positive_int_env("PORT", 8000),
        workers=positive_int_env("FOLVEN_UVICORN_WORKERS", DEFAULT_UVICORN_WORKERS),
    )


if __name__ == "__main__":
    raise SystemExit(main())
