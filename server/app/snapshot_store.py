"""Atomic gzip storage for snapshot payloads."""

from contextlib import ExitStack
import gzip
import hashlib
import json
import os
from pathlib import Path, PureWindowsPath
import re
from shutil import copyfile
import time
from uuid import uuid4

import httpx
import orjson

from .storage import DualWriteStorage, LocalDiskStorage, MediaStorage, snapshot_key


AUTO_SNAPSHOT_MAX_COUNT = 40
_SNAPSHOT_ID = re.compile(r"[A-Za-z0-9._-]{1,128}")


class InvalidSnapshotId(ValueError):
    pass


def validate_snapshot_id(snapshot_id: str) -> None:
    if not _SNAPSHOT_ID.fullmatch(snapshot_id) or snapshot_id in {".", ".."}:
        raise InvalidSnapshotId("Invalid snapshot ID")
    # Windows reserves device names even when they have a file extension.
    if os.name == "nt":
        filename = f"{snapshot_id}.json.gz"
        isreserved = getattr(os.path, "isreserved", None)
        reserved = isreserved(filename) if isreserved is not None else PureWindowsPath(filename).is_reserved()
        if reserved:
            raise InvalidSnapshotId("Invalid snapshot ID")


def owner_digest(owner: str) -> str:
    return hashlib.sha256(owner.encode("utf-8")).hexdigest()


def snapshot_document(owner: str, workspace_id: str) -> str:
    # Workspace IDs are client-selected and unique only within an account.
    return owner_digest(json.dumps([owner, workspace_id], separators=(",", ":")))


def now_ms() -> int:
    return time.time_ns() // 1_000_000


def safe_cursor(run, last_safe_cursor: int, head: int) -> int:
    """All owners share one sequence. Only visit its unverified suffix."""
    if last_safe_cursor >= head:
        return head
    rows = run(
        """SELECT cursor FROM (
               SELECT cursor FROM operations UNION ALL SELECT cursor FROM retired_operation_cursors
           ) AS committed WHERE cursor > ? AND cursor <= ? ORDER BY cursor""",
        (last_safe_cursor, head), stream=True,
    )
    try:
        while batch := rows.fetchmany(1024):
            for row in batch:
                if row["cursor"] != last_safe_cursor + 1:
                    return last_safe_cursor
                last_safe_cursor += 1
        return last_safe_cursor
    finally:
        rows.close()


def record_snapshot_operations(run, document: str, count: int) -> int:
    row = run(
        """INSERT INTO snapshot_triggers (doc_id, ops_namespace, ops_since_snapshot, updated_at)
           VALUES (?, 'personal', ?, ?)
           ON CONFLICT (doc_id, ops_namespace) DO UPDATE SET
             ops_since_snapshot = snapshot_triggers.ops_since_snapshot + excluded.ops_since_snapshot,
             updated_at = excluded.updated_at
           RETURNING ops_since_snapshot""",
        (document, count, now_ms()),
    ).fetchone()
    return row["ops_since_snapshot"]


def acquire_snapshot_lease(run, document: str, *, min_ops=0, ttl_seconds=300) -> str | None:
    token = uuid4().hex
    now = now_ms()
    run(
        """INSERT INTO snapshot_triggers (doc_id, ops_namespace, updated_at)
           VALUES (?, 'personal', ?) ON CONFLICT (doc_id, ops_namespace) DO NOTHING""",
        (document, now),
    )
    result = run(
        """UPDATE snapshot_triggers SET locked_by = ?, locked_until = ?, updated_at = ?
           WHERE doc_id = ? AND ops_namespace = 'personal' AND ops_since_snapshot >= ?
             AND (locked_by IS NULL OR locked_until <= ?)""",
        (token, now + ttl_seconds * 1000, now, document, min_ops, now),
    )
    return token if result.rowcount else None


def release_snapshot_lease(run, document: str, token: str) -> None:
    run(
        """UPDATE snapshot_triggers SET locked_by = NULL, locked_until = NULL, updated_at = ?
           WHERE doc_id = ? AND ops_namespace = 'personal' AND locked_by = ?""",
        (now_ms(), document, token),
    )


class SnapshotStore:
    def __init__(self, root: Path | str, media: MediaStorage | None = None):
        self.root = Path(root).resolve()
        self.media = media

    def backend(self, name: str) -> MediaStorage:
        media = self.media
        if name == "local" and media is None:
            # Standalone Database readers can reopen an app-created checkpoint.
            return LocalDiskStorage(self.root.parent / "blobs", self.root)
        if isinstance(media, DualWriteStorage):
            media = media.for_backend(name)
        if media is None or media.backend != name:
            raise OSError("Snapshot backend is unavailable")
        return media

    def read_object(self, row) -> bytes:
        try:
            data = self.backend(row["storage_backend"]).get_bytes(row["storage_key"])
        except httpx.HTTPError as exc:
            raise OSError("Snapshot download failed") from exc
        if data is None:
            raise FileNotFoundError(row["storage_key"])
        raw = gzip.decompress(data)
        if row["checksum_sha256"] and hashlib.sha256(raw).hexdigest() != row["checksum_sha256"]:
            raise ValueError("Invalid snapshot checksum")
        return raw

    def put_bundle(self, owner, workspace_id, cursor, path):
        key = snapshot_key(snapshot_document(owner, workspace_id), "personal", cursor)
        data = path.read_bytes()
        try:
            self.media.put_bytes(key, data, content_type="application/gzip", forbid_overwrite=True)
        except FileExistsError:
            # Retry after a crash between upload and metadata commit.
            if self.media.get_bytes(key) != data:
                raise ValueError("Conflicting bundle at the same cursor")
        return self.media.backend, key

    def storage_path(self, owner: str, snapshot_id: str) -> str:
        validate_snapshot_id(snapshot_id)
        return f"{owner_digest(owner)}/{snapshot_id}.json.gz"

    def resolve(self, owner: str, storage_path: str) -> Path:
        relative = Path(storage_path)
        owner_dir = self.root / owner_digest(owner)
        target = self.root / relative
        if relative.anchor or target.parent != owner_dir:
            raise ValueError("Invalid snapshot storage path")
        resolved = target.resolve()
        if owner_dir.resolve() != owner_dir or not resolved.is_relative_to(owner_dir) or resolved != target:
            raise ValueError("Invalid snapshot storage path")
        if os.name == "nt" and len(str(target.parent)) + max(len(target.name), 38) >= 248:
            path = str(target)
            return Path("\\\\?\\UNC\\" + path[2:] if path.startswith("\\\\") else "\\\\?\\" + path)
        return target

    def read(self, owner: str, storage_path: str) -> dict:
        with gzip.open(self.resolve(owner, storage_path), "rb") as source:
            return json.load(source)

    def read_bundle(self, owner: str, storage_path: str) -> tuple[dict, int]:
        with gzip.open(self.resolve(owner, storage_path), "rb") as source:
            raw = source.read()
        try:
            payload = orjson.loads(raw)
        except orjson.JSONDecodeError:
            payload = json.loads(raw)
        return payload, len(raw)


class SnapshotChanges:
    """Keep file backups until the corresponding database transaction commits."""

    def __init__(self, store: SnapshotStore, cleanup: ExitStack):
        self.store = store
        self.cleanup = cleanup
        self.restore = ExitStack()

    def write(self, owner: str, snapshot_id: str, payload: dict) -> tuple[str, int]:
        return self.install(*self.stage(owner, snapshot_id, payload))

    def stage(self, owner: str, snapshot_id: str, payload: dict) -> tuple[str, Path, Path, int]:
        serialized = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        return self._stage_stream(owner, snapshot_id, lambda output: output.write(serialized))

    def write_stream(self, owner: str, snapshot_id: str, write_payload) -> tuple[str, int]:
        """Atomically gzip a JSON payload written incrementally by the caller."""
        return self.install(*self._stage_stream(owner, snapshot_id, write_payload))

    def _stage_stream(self, owner, snapshot_id, write_payload):
        storage_path = self.store.storage_path(owner, snapshot_id)
        try:
            target = self.store.resolve(owner, storage_path)
        except (ValueError, RuntimeError) as exc:
            raise InvalidSnapshotId("Invalid snapshot storage path") from exc
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        temporary = target.with_name(f".{uuid4().hex}.tmp")
        self.cleanup.callback(temporary.unlink, missing_ok=True)
        with temporary.open("xb") as output:
            with gzip.GzipFile(filename="", fileobj=output, mode="wb", compresslevel=6, mtime=0) as compressed:
                write_payload(compressed)
            output.flush()
            os.fsync(output.fileno())
            byte_size = output.tell()
        return storage_path, target, temporary, byte_size

    def install(self, storage_path, target, temporary, byte_size):
        if target.exists():
            backup = self._backup_path(target)
            copyfile(target, backup)
            self.restore.callback(os.replace, backup, target)
        else:
            self.restore.callback(target.unlink, missing_ok=True)
        os.replace(temporary, target)
        return storage_path, byte_size

    def delete(self, owner: str, storage_path: str) -> None:
        target = self.store.resolve(owner, storage_path)
        backup = self._backup_path(target)
        try:
            os.replace(target, backup)
        except FileNotFoundError:
            return
        self.restore.callback(os.replace, backup, target)

    def _backup_path(self, target: Path) -> Path:
        backup = target.with_name(f".{uuid4().hex}.bak")
        self.cleanup.callback(backup.unlink, missing_ok=True)
        return backup
