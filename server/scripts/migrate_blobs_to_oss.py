"""Copy legacy blobs to the configured object store, retaining the local originals.

Run after the server schema upgrade, e.g. python -I server/scripts/migrate_blobs_to_oss.py
--rate-limit 10MB/s --batch-size 50 --resume. The rate is averaged over whole PUTs.
"""

import argparse
from decimal import Decimal
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import time

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from server.app.db import Database
from server.app.storage import DualWriteStorage, LocalDiskStorage, blob_key, create_storage


MIGRATION_NAME = "migrate_blobs_to_oss"
DEFAULT_RATE = 10 * 1024 * 1024


def parse_rate_limit(value: str) -> int:
    match = re.fullmatch(r"(\d+(?:\.\d+)?)\s*([KMG]?)(?:i?B)?(?:/s)?", value.strip(), re.I)
    if match:
        factors = {"": 1, "K": 1024, "M": 1024**2, "G": 1024**3}
        rate = int(Decimal(match[1]) * factors[match[2].upper()])
        if rate > 0:
            return rate
    raise argparse.ArgumentTypeError("expected a positive byte rate, e.g. 10485760 or 10MB/s")


def positive_int(value: str) -> int:
    result = int(value)
    if result < 1:
        raise argparse.ArgumentTypeError("expected a positive integer")
    return result


def blob_directory(db: Database) -> Path:
    default = Path(__file__).resolve().parents[1] / ".data" if db.postgres else Path(db.path).parent
    return Path(os.environ.get("INKOS_BLOB_DIR") or default / "blobs")


def legacy_database_bytes(db, row):
    with db.transaction() as run:
        contents = run("SELECT contents FROM blob_contents WHERE sha256 = ?", (row["sha256"],)).fetchone()
    if contents is None:
        raise FileNotFoundError(row["sha256"])
    return bytes(contents["contents"])


def legacy_bytes(db, local, row):
    digest = row["sha256"]
    data = local.get_bytes(row["storage_key"] or blob_key(digest))
    if data is None:
        data = legacy_database_bytes(db, row)
    if row["size"] is not None and len(data) != row["size"]:
        raise ValueError("legacy blob size mismatch")
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError("legacy blob sha256 mismatch")
    return data


def checkpoint(run, cursor, status, details):
    run(
        """INSERT INTO migration_state (name, cursor, status, updated_at, details_json)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (name) DO UPDATE SET cursor = excluded.cursor, status = excluded.status,
               updated_at = excluded.updated_at, details_json = excluded.details_json""",
        (MIGRATION_NAME, cursor, status, int(time.time() * 1000), json.dumps(details)),
    )


def copy_blob(db, local, target, row, rate_limit):
    digest = row["sha256"]
    key = blob_key(digest)
    meta = target.verify_object(key, expected_size=row["size"], expected_sha256=digest)
    if meta is not None:
        return key, meta.size, 0

    data = legacy_bytes(db, local, row)
    started = time.monotonic()
    try:
        target.put_bytes(key, data, forbid_overwrite=True)
    except FileExistsError:
        # A concurrent direct upload may have won the conditional PUT.
        uploaded = 0
    else:
        uploaded = len(data)
    meta = target.verify_object(key, expected_size=len(data), expected_sha256=digest)
    if meta is None:
        raise ValueError("object verification failed")
    delay = uploaded / rate_limit - (time.monotonic() - started)
    if delay > 0:
        time.sleep(delay)
    return key, meta.size, uploaded


def migrate(db, storage, *, rate_limit=DEFAULT_RATE, batch_size=50, dry_run=False, resume=False):
    if batch_size <= 0 or rate_limit <= 0:
        raise ValueError("rate_limit and batch_size must be positive")
    if isinstance(storage, DualWriteStorage):
        target, local = storage.primary, storage.legacy
    else:
        target, local = storage, LocalDiskStorage(blob_directory(db))
    if not dry_run and target.backend == "local":
        raise ValueError("configure a remote INKOS_MEDIA_STORAGE_BACKEND for migration")

    cursor = ""
    if resume:
        with db.transaction() as run:
            state = run("SELECT cursor, status FROM migration_state WHERE name = ?", (MIGRATION_NAME,)).fetchone()
        if state and state["status"] != "completed":
            cursor = state["cursor"] or ""
    report = {"dry_run": dry_run, "processed": 0, "uploaded_bytes": 0, "errors": 0}
    while True:
        with db.transaction() as run:
            rows = run(
                """SELECT sha256, size, storage_key FROM blobs
                   WHERE storage_backend = 'local' AND sha256 > ? ORDER BY sha256 LIMIT ?""",
                (cursor, batch_size),
            ).fetchall()
        if not rows:
            break
        for row in rows:
            digest = row["sha256"]
            if dry_run:
                cursor = digest
                report["processed"] += 1
                continue
            try:
                key, size, uploaded = copy_blob(db, local, target, row, rate_limit)
            except Exception as exc:
                # Keep the previous cursor so --resume retries this exact object.
                # HTTP error text can include a signed URL, so persist only the type.
                report.update(errors=1, failed_sha256=digest, error=type(exc).__name__)
                with db.transaction(write=True) as run:
                    checkpoint(run, cursor, "failed", report)
                return report
            report["processed"] += 1
            report["uploaded_bytes"] += uploaded
            with db.transaction(write=True) as run:
                run(
                    """UPDATE blobs SET storage_backend = ?, storage_key = ?, size = ?
                       WHERE sha256 = ? AND storage_backend = 'local'""",
                    (target.backend, key, size, digest),
                )
                checkpoint(run, digest, "running", report)
            cursor = digest
    if not dry_run:
        with db.transaction(write=True) as run:
            checkpoint(run, cursor, "completed", report)
    return report


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rate-limit", type=parse_rate_limit, default=DEFAULT_RATE)
    parser.add_argument("--batch-size", type=positive_int, default=50)
    parser.add_argument("--dry-run", action="store_true", help="count candidates without writing or uploading")
    parser.add_argument("--resume", action="store_true", help="start after the last committed SHA-256")
    args = parser.parse_args(argv)
    db = Database()
    try:
        storage = create_storage(blob_directory(db))
        if not args.dry_run and storage.backend == "local":
            parser.error("configure a remote INKOS_MEDIA_STORAGE_BACKEND for migration")
        report = migrate(db, storage, **vars(args))
        print(json.dumps(report, sort_keys=True))
        return int(bool(report["errors"]))
    finally:
        db.close()


if __name__ == "__main__":
    raise SystemExit(main())
