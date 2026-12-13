"""Report backend counts and verify a random sample on the backend recorded for each blob."""

import argparse
import json
from pathlib import Path
import sys

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from server.app.db import Database
from server.app.storage import DualWriteStorage, LocalDiskStorage, blob_key, create_storage
from server.scripts.migrate_blobs_to_oss import blob_directory, legacy_bytes, positive_int


def verify_migration(db, storage, *, sample_size=1000):
    if sample_size <= 0:
        raise ValueError("sample_size must be positive")
    with db.transaction(consistent_read=True) as run:
        counts = {
            row["storage_backend"]: row["n"]
            for row in run("SELECT storage_backend, COUNT(*) AS n FROM blobs GROUP BY storage_backend")
        }
        rows = run(
            """SELECT sha256, size, storage_backend, storage_key FROM blobs
               ORDER BY RANDOM() LIMIT ?""",
            (sample_size,),
        ).fetchall()
        missing = run(
            """SELECT COUNT(DISTINCT o.sha256) AS n FROM blob_owners o
               LEFT JOIN blobs b ON b.sha256 = o.sha256 WHERE b.sha256 IS NULL"""
        ).fetchone()["n"]

    # A dual reader's fallback would mask a missing remote object.
    if isinstance(storage, DualWriteStorage):
        primary, local = storage.primary, storage.legacy
    else:
        primary = storage
        local = storage if storage.backend == "local" else LocalDiskStorage(blob_directory(db))
    failures = []
    for row in rows:
        digest, backend = row["sha256"], row["storage_backend"]
        try:
            key = row["storage_key"] or blob_key(digest)
            if backend == "local":
                store = local
            elif backend == primary.backend and row["storage_key"] and row["size"] is not None:
                store = primary
            else:
                raise ValueError("unavailable backend or incomplete remote metadata")
            meta = store.verify_object(key, expected_size=row["size"], expected_sha256=digest)
            if meta is None:
                if backend != "local":
                    raise ValueError("remote verification failed")
                # Some legacy rows have only blob_contents, with no disk file.
                legacy_bytes(db, local, row)
        except Exception as exc:
            failures.append({"sha256": digest, "backend": backend, "error": type(exc).__name__})
    return {
        "counts": counts, "total": sum(counts.values()), "sampled": len(rows),
        "missing_blob_records": missing, "failures": failures, "errors": missing + len(failures),
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sample-size", type=positive_int, default=1000)
    args = parser.parse_args(argv)
    db = Database()
    try:
        report = verify_migration(db, create_storage(blob_directory(db)), sample_size=args.sample_size)
        print(json.dumps(report, sort_keys=True))
        return int(bool(report["errors"]))
    finally:
        db.close()


if __name__ == "__main__":
    raise SystemExit(main())
