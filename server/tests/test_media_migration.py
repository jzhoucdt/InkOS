import argparse
import hashlib
import json
from types import SimpleNamespace

import pytest

from server.app.db import Database
from server.app.storage import DualWriteStorage, LocalDiskStorage, blob_key
from server.scripts import migrate_blobs_to_oss as migration
from server.scripts import verify_migration as audit


class ObjectStore(LocalDiskStorage):
    backend = "remote"


@pytest.fixture
def stores(tmp_path, monkeypatch):
    db = Database(f"sqlite:///{tmp_path / 'db.sqlite3'}")
    db.initialize()
    monkeypatch.setenv("DATABASE_URL", db.url)
    local = LocalDiskStorage(tmp_path / "blobs")
    monkeypatch.setenv("INKOS_BLOB_DIR", str(local.root))
    remote = ObjectStore(tmp_path / "objects")
    try:
        yield db, DualWriteStorage(remote, local)
    finally:
        db.close()


def add_disk_blob(db, storage, data):
    digest = hashlib.sha256(data).hexdigest()
    storage.legacy.put_bytes(blob_key(digest), data)
    db.put_blob_owner("alice", digest)
    return digest


def get_checkpoint(db):
    with db.transaction() as run:
        return run("SELECT * FROM migration_state WHERE name = ?", (migration.MIGRATION_NAME,)).fetchone()


def test_rate_limit():
    assert migration.parse_rate_limit("10MB/s") == 10 * 1024 * 1024
    assert migration.parse_rate_limit("0.5 MiB/s") == 512 * 1024
    assert migration.parse_rate_limit("8192") == 8192
    for bad in ("", "0", "-1", "5seconds"):
        with pytest.raises(argparse.ArgumentTypeError):
            migration.parse_rate_limit(bad)


def test_dry_run_and_mixed_legacy_sources(stores, monkeypatch, capsys):
    db, storage = stores
    key = add_disk_blob(db, storage, b"disk")
    old = hashlib.sha256(b"db").hexdigest()
    db.put_blob("bob", old, b"db")
    monkeypatch.setattr(migration, "create_storage", lambda path: storage)
    assert migration.main(["--dry-run", "--batch-size", "1"]) == 0
    assert json.loads(capsys.readouterr().out)["processed"] == 2
    assert get_checkpoint(db) is None
    assert not storage.primary.root.exists()
    assert audit.verify_migration(db, storage)["errors"] == 0

    delays = []
    monkeypatch.setattr(migration, "time", SimpleNamespace(monotonic=lambda: 0, sleep=delays.append, time=lambda: 9))
    assert migration.main(["--batch-size", "1", "--rate-limit", "2"]) == 0
    assert sorted(delays) == [1.0, 2.0]
    assert json.loads(capsys.readouterr().out)["uploaded_bytes"] == 6
    assert storage.primary.get_bytes(blob_key(key)) == storage.legacy.get_bytes(blob_key(key)) == b"disk"
    assert storage.primary.get_bytes(blob_key(old)) == db.get_blob("bob", old) == b"db"
    assert get_checkpoint(db)["status"] == "completed"
    with db.transaction() as run:
        rows = run("SELECT sha256, size, storage_backend, storage_key FROM blobs").fetchall()
    assert {row["sha256"]: row["size"] for row in rows} == {key: 4, old: 2}
    assert all(row["storage_backend"] == "remote" and row["storage_key"] == blob_key(row["sha256"]) for row in rows)
    assert migration.migrate(db, storage)["processed"] == 0


def test_resume_after_interruption_reuses_verified_object(stores, monkeypatch):
    db, storage = stores
    contents = {add_disk_blob(db, storage, data): data for data in (b"one", b"two", b"three")}
    first, second, third = sorted(contents)
    storage.primary.put_bytes(blob_key(first), contents[first])
    write = storage.primary.put_bytes
    attempts = []

    def interrupted(key, data, *, forbid_overwrite):
        assert forbid_overwrite
        attempts.append(key)
        write(key, data, forbid_overwrite=True)
        if key == blob_key(second):
            raise OSError("connection lost after the write")

    monkeypatch.setattr(storage.primary, "put_bytes", interrupted)
    result = migration.migrate(db, storage, batch_size=1)
    assert result["errors"] == 1 and result["failed_sha256"] == second
    state = get_checkpoint(db)
    assert state["cursor"] == first and state["status"] == "failed"
    assert audit.verify_migration(db, storage)["counts"] == {"local": 2, "remote": 1}
    assert migration.migrate(db, storage, resume=True)["processed"] == 2
    assert attempts == [blob_key(second), blob_key(third)]
    assert get_checkpoint(db)["cursor"] == third
    assert audit.verify_migration(db, storage)["counts"] == {"remote": 3}


@pytest.mark.parametrize("corrupt", ["source", "target"])
def test_mismatch_never_switches_backend_or_overwrites(stores, corrupt):
    db, storage = stores
    digest = add_disk_blob(db, storage, b"good")
    store = storage.primary if corrupt == "target" else storage.legacy
    store.put_bytes(blob_key(digest), b"evil")
    assert migration.migrate(db, storage)["errors"] == 1
    assert store.get_bytes(blob_key(digest)) == b"evil"
    assert audit.verify_migration(db, storage)["counts"] == {"local": 1}


def test_racing_upload_is_verified_and_its_db_location_is_preserved(stores, monkeypatch):
    db, storage = stores
    digest = add_disk_blob(db, storage, b"racing")
    write = storage.primary.put_bytes

    def concurrent_write(key, data, *, forbid_overwrite):
        write(key, data)
        with db.transaction(write=True) as run:
            run("UPDATE blobs SET storage_backend = 'remote', storage_key = 'winner' WHERE sha256 = ?", (digest,))
        raise FileExistsError(key)

    monkeypatch.setattr(storage.primary, "put_bytes", concurrent_write)
    assert migration.migrate(db, storage)["errors"] == 0
    with db.transaction() as run:
        row = run("SELECT storage_key FROM blobs WHERE sha256 = ?", (digest,)).fetchone()
    assert row["storage_key"] == "winner"


def test_audit_does_not_fall_back_to_local_after_migration(stores, monkeypatch, capsys):
    db, storage = stores
    digest = add_disk_blob(db, storage, b"payload")
    assert migration.migrate(db, storage)["errors"] == 0
    monkeypatch.setattr(audit, "create_storage", lambda path: storage)
    assert audit.main(["--sample-size", "1"]) == 0
    report = json.loads(capsys.readouterr().out)
    assert report["sampled"] == report["total"] == 1
    storage.primary.delete(blob_key(digest))
    assert storage.get_bytes(blob_key(digest)) == b"payload"
    assert audit.main(["--sample-size", "10"]) == 1
    report = json.loads(capsys.readouterr().out)
    assert report["errors"] == 1 and report["failures"][0]["sha256"] == digest
