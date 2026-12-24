"""Persistence for the InkOS sync API, with SQLite and PostgreSQL adapters."""

from collections import Counter, defaultdict
from contextlib import ExitStack, closing, contextmanager, nullcontext
import gzip
import hashlib
import json
import logging
import os
from pathlib import Path
from queue import SimpleQueue
from shutil import copyfileobj, rmtree
import sqlite3
from tempfile import TemporaryFile, gettempdir
from threading import Lock, RLock, Thread, local
import time
from typing import Any
from urllib.parse import quote
from uuid import uuid4
import zlib

from .acl_db import AclDatabaseMixin
from .cloud_storage_db import (
    WORKSPACE_COLLECTIONS,
    CloudStorageDatabaseMixin,
    blob_references,
    may_reference_blob,
)
from .collab_storage import CollaborationDatabaseMixin
from .collab_canvas import CanvasPrivacy, canvas_privacy
from .config import DEFAULT_DB_POOL_SIZE, positive_int_env
from .db_constants import SHARE_ANNOTATIONS, _SNAPSHOT_METADATA
from .room_strokes import is_room_stroke_retry
from .stroke_codec import compact_stroke_value
from .snapshot_json import CHUNK_SIZE, SnapshotPayload, copy_span, json_members, write_response
from .snapshot_store import (
    AUTO_SNAPSHOT_MAX_COUNT,
    SnapshotChanges,
    SnapshotStore,
    acquire_snapshot_lease,
    now_ms,
    owner_digest,
    record_snapshot_operations,
    release_snapshot_lease,
    safe_cursor,
    snapshot_document,
    validate_snapshot_id,
)
from .transcription import normalize_operation_transcription


SNAPSHOT_COLLECTION = "workspaceSnapshots"


class OperationConflictError(ValueError):
    """Raised when an existing operation ID is reused with another payload."""

    def __init__(self, operation):
        self.op_id = operation["opId"]
        self.collection = operation["collection"]
        self.action = operation["action"]
        super().__init__("Operation ID already has a different payload")


class SeatLimitError(Exception):
    def __init__(self, seat_limit: int, active_seats: int):
        self.seat_limit = seat_limit
        self.active_seats = active_seats
        super().__init__("Seat limit reached")
MAX_SYNC_RESPONSE_BYTES = 2_000_000
WORKSPACE_CHECKPOINT_INTERVAL = 200
# Python object overhead depends on the mix of point dictionaries, strings and numbers.
MAX_CACHED_BUNDLE_JSON_BYTES = 48 * 1024 * 1024
logger = logging.getLogger(__name__)
_SYNC_READ_BATCH_SIZE = 16
_BUNDLE_LOOKUP = (
    "FROM snapshots WHERE owner = ? AND doc_id = ? AND kind = 'bundle' "
    "AND ops_namespace = 'personal' AND tombstone_at IS NULL"
)


def _strip_legacy_stroke_transcription_ids(op: dict[str, Any]) -> bool:
    """Remove the legacy per-stroke transcription ID payload before returning an op."""
    if op.get("collection") != "strokes":
        return False
    value = op.get("value")
    if not isinstance(value, dict):
        return False
    transcription = value.get("transcription")
    if not isinstance(transcription, dict) or "strokeIds" not in transcription:
        return False
    transcription.pop("strokeIds")
    return True


class SnapshotConflict(ValueError):
    pass


_PRIVATE_FIELDS = {
    "previous_value", "previousValue", "author_user_id", "authorUserId", "authorName", "privateOwnerUserId",
    "via", "batch_id", "base_version",
    "ops_namespace", "opsNamespace", "namespace_id", "namespaceId", "acl", "acl_node_id", "aclNodeId",
    "acl_entries", "aclEntries", "effectiveRole", "effective_role", "principal_id", "principal_kind",
    "granted_by", "granted_at", "expires_at", "revoked_at", "permanentLink", "permanentUrl",
    "node_id", "nodeId", "res_kind", "res_id", "parent_id", "role", "inherit", "isOverridden",
}
_PRIVATE_DOCUMENT_FIELDS = _PRIVATE_FIELDS | {
    "permissions", "members", "collaborators", "collaboration", "metadata", "owner", "ownerId",
    "entries", "batchId", "baseVersion",
}


def wire_operation(op, *, from_log=False):
    """Remove server fields even from imported operations or untrusted extra fields."""
    clean = {key: value for key, value in op.items() if key not in _PRIVATE_FIELDS and key != "cursor"}
    if from_log:
        for key in ("authorUserId", "authorName", "privateOwnerUserId"):
            if key in op:
                clean[key] = op[key]
        if clean.get("batchId") and "via" in op:
            clean["via"] = op["via"]
    if clean.get("collection") == "documents" and isinstance(clean.get("value"), dict):
        clean["value"] = {k: v for k, v in clean["value"].items() if k not in _PRIVATE_DOCUMENT_FIELDS}
    elif not from_log and clean.get("collection") in SHARE_ANNOTATIONS and isinstance(clean.get("value"), dict):
        clean["value"] = {k: v for k, v in clean["value"].items()
                          if k not in {"authorUserId", "authorName", "privateOwnerUserId"}}
    return clean


class Database(AclDatabaseMixin, CloudStorageDatabaseMixin, CollaborationDatabaseMixin):
    def __init__(self, url=None, *, snapshot_dir: Path | str | None = None):
        default_path = Path(__file__).resolve().parents[1] / ".data" / "inkos.sqlite3"
        configured_path = os.environ.get("INKOS_DB_PATH", "").strip()
        configured_url = os.environ.get("DATABASE_URL")
        self.url = url or configured_url or (f"sqlite:///{configured_path}" if configured_path else f"sqlite:///{default_path}")
        self.postgres = self.url.startswith(("postgresql://", "postgres://"))
        self._documents_lock = RLock()
        self._memory_lock = RLock()
        self._blob_transaction = local()
        self.blob_dir = None
        self._documents_versions = {}
        self._bundle_lock = Lock()
        self._bundle_jobs = SimpleQueue()
        self._bundle_workers = []
        self._bundle_inflight = set()
        self._parsed_bundle = None
        self._closed = False
        self._pool = None
        self._memory_keeper = None
        self.memory = False
        if not self.postgres:
            if not self.url.startswith("sqlite:///"):
                raise ValueError("DATABASE_URL must use sqlite:/// or postgresql://")
            self.path = self.url.removeprefix("sqlite:///")
            self.memory = self.path == ":memory:"
            if self.memory:
                self.path = f"file:inkos-{uuid4().hex}?mode=memory&cache=shared"

        self._temporary_snapshot_dir = None
        snapshot_dir = snapshot_dir if snapshot_dir is not None else os.environ.get("INKOS_SNAPSHOT_DIR") or None
        if snapshot_dir is None:
            if self.memory:
                snapshot_dir = Path(gettempdir()) / f"inkos-snapshots-{uuid4().hex}"
                self._temporary_snapshot_dir = snapshot_dir
            else:
                snapshot_dir = (default_path if self.postgres else Path(self.path)).parent / "snapshots"
        self.snapshot_store = SnapshotStore(snapshot_dir)

    def _connect(self):
        if self.postgres:
            try:
                import psycopg
                from psycopg.rows import dict_row
            except ImportError as exc:
                raise RuntimeError("Install requirements-postgres.txt for PostgreSQL support") from exc
            return psycopg.connect(self.url, row_factory=dict_row)
        connection = sqlite3.connect(self.path, uri=self.memory, timeout=30, check_same_thread=False)
        connection.row_factory = sqlite3.Row
        return connection

    @contextmanager
    def transaction(self, *, write=False, before_rollback=None, consistent_read=False, serializable=False):
        current = getattr(self._blob_transaction, "run", None)
        if current is not None:
            yield current
            return
        # SQLite shared-cache memory databases return SQLITE_LOCKED immediately
        # on reader/writer contention. File databases already use WAL and timeout.
        with self._memory_lock if self.memory else nullcontext():
            with self._transaction(write=write, before_rollback=before_rollback, consistent_read=consistent_read,
                                   serializable=serializable) as run:
                yield run

    @contextmanager
    def _transaction(self, *, write, before_rollback, consistent_read, serializable):
        pool = self._pool
        connection = pool.getconn() if pool is not None else self._connect()
        try:
            if write and not self.postgres:
                connection.execute("BEGIN IMMEDIATE")
            if serializable and self.postgres:
                connection.execute("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE READ ONLY DEFERRABLE")
            elif consistent_read or serializable:
                connection.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ" if self.postgres else "BEGIN")

            def run(sql, params=(), *, stream=False):
                # Support legacy four-column oplog importers after additive migrations.
                if sql.startswith("INSERT INTO operations VALUES"):
                    if len(params) == 4:
                        sql = sql.replace("operations VALUES", "operations(cursor, owner, op_id, payload) VALUES", 1)
                    else:
                        sql = "INSERT INTO operations VALUES (" + ", ".join("?" for _ in params) + ")"
                if not self.postgres:
                    return connection.execute(sql, params)
                sql = sql.replace("?", "%s")
                if stream:
                    cursor = connection.cursor(name="share_annotations")
                    cursor.execute(sql, params)
                    return cursor
                return connection.execute(sql, params)

            run.supports_streaming = self.postgres
            yield run
            connection.commit()
        except BaseException:
            try:
                if before_rollback is not None:
                    before_rollback()
            finally:
                connection.rollback()
            raise
        finally:
            if pool is not None:
                pool.putconn(connection)
            else:
                connection.close()

    def initialize(self):
        self._closed = False
        if self.postgres:
            if self._pool is None:
                try:
                    from psycopg.rows import dict_row
                    from psycopg_pool import ConnectionPool
                except ImportError as exc:
                    raise RuntimeError("Install requirements-postgres.txt for PostgreSQL support") from exc
                pool = ConnectionPool(
                    self.url, kwargs={"row_factory": dict_row}, open=False, min_size=0,
                    max_size=positive_int_env("INKOS_DB_POOL_SIZE", DEFAULT_DB_POOL_SIZE),
                )
                pool.open()
                self._pool = pool
        else:
            if self.memory:
                if self._memory_keeper is None:
                    self._memory_keeper = self._connect()
            else:
                Path(self.path).parent.mkdir(parents=True, exist_ok=True)
                connection = self._connect()
                try:
                    connection.execute("PRAGMA journal_mode=WAL")
                finally:
                    connection.close()
        binary = "BYTEA" if self.postgres else "BLOB"
        with self.transaction(write=True) as run:
            if self.postgres:
                # Concurrent worker startup shares one schema, including its first creation.
                run("SELECT pg_advisory_xact_lock(hashtext('inkos-schema-initialize')::bigint)")
            run(f"""
                CREATE TABLE IF NOT EXISTS accounts (
                    id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL,
                    salt {binary} NOT NULL, password_hash {binary} NOT NULL
                )
            """)
            run("""
                CREATE TABLE IF NOT EXISTS sessions (
                    token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL, expires_at BIGINT NOT NULL
                )
            """)
            run(f"""
                CREATE TABLE IF NOT EXISTS blob_contents (sha256 TEXT PRIMARY KEY, contents {binary} NOT NULL)
            """)
            run("""
                CREATE TABLE IF NOT EXISTS metadata (
                    owner TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL,
                    timestamp BIGINT NOT NULL, op_id TEXT NOT NULL, PRIMARY KEY (owner, kind, id)
                )
            """)
            run("""
                CREATE TABLE IF NOT EXISTS account_session_state (
                    owner TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at BIGINT NOT NULL
                )
            """)
            run("""
                CREATE TABLE IF NOT EXISTS sync_sequence (
                    id INTEGER PRIMARY KEY, cursor BIGINT NOT NULL
                )
            """)
            run("INSERT INTO sync_sequence VALUES (1, 0) ON CONFLICT (id) DO NOTHING")
            run("""
                CREATE TABLE IF NOT EXISTS operations (
                    cursor BIGINT PRIMARY KEY, owner TEXT NOT NULL, op_id TEXT NOT NULL, payload TEXT NOT NULL,
                    UNIQUE (owner, op_id)
                )
            """)
            run("CREATE INDEX IF NOT EXISTS operations_owner_cursor ON operations(owner, cursor)")
            run("CREATE INDEX IF NOT EXISTS sessions_account_expiry ON sessions(account_id, expires_at)")
            run("CREATE INDEX IF NOT EXISTS metadata_owner_id ON metadata(owner, id)")
            run("""CREATE TABLE IF NOT EXISTS external_drive_connections (
                id TEXT PRIMARY KEY, owner TEXT NOT NULL,
                provider TEXT NOT NULL CHECK (provider IN ('baidu', 'webdav')),
                label TEXT NOT NULL, base_url TEXT, username TEXT, secret_ciphertext TEXT NOT NULL,
                account_info_json TEXT, expires_at BIGINT, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL
            )""")
            run("CREATE INDEX IF NOT EXISTS external_drive_connections_owner_provider "
                "ON external_drive_connections(owner, provider)")
            run("CREATE UNIQUE INDEX IF NOT EXISTS external_drive_connections_baidu_owner "
                "ON external_drive_connections(owner) WHERE provider = 'baidu'")
            if self.postgres:
                run("""CREATE INDEX IF NOT EXISTS metadata_documents_parent_workspace
                       ON metadata(owner, kind, ((payload::jsonb)->>'parentWorkspaceId'))
                       WHERE kind = 'documents'""")
            collection = self._operation_field("collection")
            document = self._operation_field("documentId")
            entity = self._operation_field("entityId")
            timestamp = self._operation_timestamp()
            op_id = self._operation_id()
            predicate = self._share_annotation_predicate()
            run(f"""CREATE INDEX IF NOT EXISTS operations_share_document
                    ON operations(owner, ({collection}), ({document})) WHERE {predicate}""")
            run(f"""CREATE INDEX IF NOT EXISTS operations_workspace_document
                    ON operations(owner, ({document})) WHERE {predicate}""")
            run(f"""CREATE INDEX IF NOT EXISTS operations_share_entity
                    ON operations(owner, ({collection}), ({entity}), ({timestamp}) DESC, {op_id} DESC)
                    WHERE {predicate}""")
            run(f"""CREATE INDEX IF NOT EXISTS operations_owner_collection_document_timestamp
                    ON operations(owner, ({collection}), ({document}), ({timestamp}), cursor)""")
            run("""
                CREATE TABLE IF NOT EXISTS schema_migrations (
                    name TEXT PRIMARY KEY, applied_at BIGINT NOT NULL
                )
            """)
            self._migrate_security(run)
            self._migrate_media(run)
            self._backfill_cloud_workspace_metadata(run)
            self._backfill_tool_presets_metadata(run)
            self._backfill_deleted_document_parents(run)
            run("""
                CREATE TABLE IF NOT EXISTS workspace_shares (
                    id TEXT PRIMARY KEY, owner TEXT NOT NULL, workspace_id TEXT NOT NULL,
                    token_hash TEXT UNIQUE NOT NULL,
                    permission TEXT NOT NULL CHECK (permission IN ('view', 'edit')),
                    allow_math_ocr INTEGER NOT NULL DEFAULT 0 CHECK (allow_math_ocr IN (0, 1)),
                    password_salt TEXT, password_hash TEXT, expires_at BIGINT, expires_in_hours DOUBLE PRECISION,
                    created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL, revoked_at BIGINT
                )
            """)
            if self.postgres:
                self._add_columns(run, "workspace_shares", {"expires_in_hours": "DOUBLE PRECISION"})
            elif not any(row["name"] == "expires_in_hours" for row in run("PRAGMA table_info(workspace_shares)")):
                run("ALTER TABLE workspace_shares ADD COLUMN expires_in_hours DOUBLE PRECISION")
            run("""CREATE INDEX IF NOT EXISTS workspace_shares_owner_workspace_created
                   ON workspace_shares(owner, workspace_id, created_at DESC, id DESC)""")
            run("""CREATE INDEX IF NOT EXISTS workspace_shares_owner_created
                   ON workspace_shares(owner, created_at DESC, id DESC)""")
            run("""CREATE UNIQUE INDEX IF NOT EXISTS workspace_shares_unrevoked_workspace
                   ON workspace_shares(owner, workspace_id) WHERE revoked_at IS NULL""")
            self._migrate_collaboration(run)
            run("""
                CREATE TABLE IF NOT EXISTS snapshots (
                    owner TEXT NOT NULL, doc_id TEXT NOT NULL, id TEXT NOT NULL,
                    created_at BIGINT NOT NULL, state TEXT NOT NULL, PRIMARY KEY (owner, doc_id, id)
                )
            """)
            self._migrate_snapshots(run)
            run("CREATE INDEX IF NOT EXISTS snapshots_doc_created ON snapshots(owner, doc_id, created_at)")
            run("CREATE INDEX IF NOT EXISTS snapshots_owner_created ON snapshots(owner, created_at DESC, id DESC, doc_id)")
            run("CREATE INDEX IF NOT EXISTS snapshots_doc_created_id ON snapshots(owner, doc_id, created_at DESC, id DESC)")
            run("""
                CREATE TABLE IF NOT EXISTS snapshot_extras (
                    owner TEXT NOT NULL, doc_id TEXT NOT NULL, id TEXT NOT NULL,
                    payload TEXT NOT NULL, PRIMARY KEY (owner, doc_id, id)
                )
            """)

    def external_drive_list(self, owner, provider=None):
        query = "SELECT * FROM external_drive_connections WHERE owner = ?"
        params = [owner]
        if provider is not None:
            query += " AND provider = ?"
            params.append(provider)
        query += " ORDER BY created_at, id"
        with self.transaction() as run:
            return [dict(row) for row in run(query, params).fetchall()]

    def external_drive_get(self, owner, connection_id):
        with self.transaction() as run:
            row = run("SELECT * FROM external_drive_connections WHERE owner = ? AND id = ?",
                      (owner, connection_id)).fetchone()
            return dict(row) if row else None

    def external_drive_create(self, owner, provider, label, *, base_url=None, username=None,
                              secret_ciphertext, account_info_json=None, expires_at=None, now):
        connection_id = str(uuid4())
        with self.transaction(write=True) as run:
            run("""INSERT INTO external_drive_connections
                (id, owner, provider, label, base_url, username, secret_ciphertext,
                 account_info_json, expires_at, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (connection_id, owner, provider, label, base_url, username, secret_ciphertext,
                 account_info_json, expires_at, now, now))
        return self.external_drive_get(owner, connection_id)

    def external_drive_update(self, owner, connection_id, fields):
        allowed = {"label", "base_url", "username", "secret_ciphertext", "account_info_json", "expires_at"}
        updates = {name: value for name, value in fields.items() if name in allowed}
        if not updates:
            return self.external_drive_get(owner, connection_id)
        updates["updated_at"] = int(time.time())
        assignments = ", ".join(f"{name} = ?" for name in updates)
        with self.transaction(write=True) as run:
            run(f"UPDATE external_drive_connections SET {assignments} WHERE owner = ? AND id = ?",
                (*updates.values(), owner, connection_id))
        return self.external_drive_get(owner, connection_id)

    def external_drive_delete(self, owner, connection_id):
        with self.transaction(write=True) as run:
            cursor = run("DELETE FROM external_drive_connections WHERE owner = ? AND id = ?",
                         (owner, connection_id))
            return cursor.rowcount > 0

    def external_drive_upsert_baidu(self, owner, label, *, secret_ciphertext,
                                    account_info_json=None, expires_at=None, now):
        connection_id = str(uuid4())
        with self.transaction(write=True) as run:
            row = run("""INSERT INTO external_drive_connections
                (id, owner, provider, label, secret_ciphertext, account_info_json, expires_at, created_at, updated_at)
                VALUES (?, ?, 'baidu', ?, ?, ?, ?, ?, ?)
                ON CONFLICT (owner) WHERE provider = 'baidu' DO UPDATE SET
                    label = excluded.label,
                    secret_ciphertext = excluded.secret_ciphertext,
                    account_info_json = excluded.account_info_json,
                    expires_at = excluded.expires_at,
                    updated_at = excluded.updated_at
                RETURNING id""",
                (connection_id, owner, label, secret_ciphertext, account_info_json, expires_at, now, now)).fetchone()
        return self.external_drive_get(owner, row["id"])

    def external_drive_delete_baidu(self, owner):
        with self.transaction(write=True) as run:
            cursor = run("DELETE FROM external_drive_connections WHERE owner = ? AND provider = 'baidu'", (owner,))
            return cursor.rowcount

    def _backfill_tool_presets_metadata(self, run):
        migration = "backfill_tool_presets_metadata_v1"
        if self.postgres:
            run("LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE")
        if run("SELECT name FROM schema_migrations WHERE name = ?", (migration,)).fetchone():
            return

        collection = self._operation_field("collection")
        with closing(run(
            f"SELECT owner, payload FROM operations WHERE {collection} = 'toolPresets'",
            stream=True,
        )) as cursor:
            while rows := cursor.fetchmany(256):
                for row in rows:
                    self._record_metadata(run, row["owner"], json.loads(row["payload"]))
        run(
            "INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)",
            (migration, int(time.time())),
        )

    def _add_columns(self, run, table, columns):
        if self.postgres:
            existing = {
                row["column_name"] for row in run(
                    "SELECT column_name FROM information_schema.columns "
                    "WHERE table_schema = current_schema() AND table_name = ?", (table,),
                ).fetchall()
            }
            for name, definition in columns.items():
                if name not in existing:
                    run(f"ALTER TABLE {table} ADD COLUMN IF NOT EXISTS {name} {definition}")
        else:
            existing = {row["name"] for row in run(f"PRAGMA table_info({table})")}
            for name, definition in columns.items():
                if name not in existing:
                    run(f"ALTER TABLE {table} ADD COLUMN {name} {definition}")

    def _migrate_security(self, run):
        self._add_columns(run, "operations", {
            "author_user_id": "TEXT", "author_name": "TEXT", "via": "TEXT", "batch_id": "TEXT", "base_version": "BIGINT",
            "previous_value": "TEXT", "ops_namespace": "TEXT DEFAULT 'personal'", "namespace_id": "TEXT",
        })
        run("CREATE INDEX IF NOT EXISTS operations_namespace ON operations(ops_namespace, namespace_id, cursor)")
        run("CREATE INDEX IF NOT EXISTS operations_batch ON operations(author_user_id, batch_id, cursor)")
        run("""CREATE TABLE IF NOT EXISTS entity_heads (
            namespace TEXT NOT NULL, namespace_id TEXT NOT NULL, collection TEXT NOT NULL, entity_id TEXT NOT NULL,
            latest_cursor BIGINT NOT NULL, winner_cursor BIGINT NOT NULL, timestamp BIGINT NOT NULL, op_id TEXT NOT NULL,
            PRIMARY KEY(namespace, namespace_id, collection, entity_id)
        )""")
        self._add_columns(run, "entity_heads", {
            "meta_cursor": "BIGINT", "meta_timestamp": "BIGINT", "meta_payload": "TEXT",
        })
        migration = "entity_heads_v1"
        if not run("SELECT 1 FROM schema_migrations WHERE name = ?", (migration,)).fetchone():
            with closing(run("""SELECT cursor, owner, ops_namespace, namespace_id, payload
                                FROM operations ORDER BY cursor""", stream=True)) as rows:
                while page := rows.fetchmany(128):
                    for row in page:
                        self._record_head(run, row["ops_namespace"] or "personal", row["namespace_id"] or row["owner"],
                                          json.loads(row["payload"]), row["cursor"])
            run("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)", (migration, int(time.time())))
        run("""CREATE TABLE IF NOT EXISTS mcp_sessions (
            token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, scope TEXT NOT NULL, workspace_id TEXT,
            issued_at BIGINT NOT NULL, expires_at BIGINT, revoked_at BIGINT, last_acl_check BIGINT,
            acl_cache_ttl INTEGER NOT NULL DEFAULT 30
        )""")
        run("CREATE INDEX IF NOT EXISTS mcp_sessions_user ON mcp_sessions(user_id, workspace_id)")
        run("""CREATE TABLE IF NOT EXISTS acl_revision (
            id INTEGER PRIMARY KEY, revision BIGINT NOT NULL
        )""")
        run("""CREATE TABLE IF NOT EXISTS acl_nodes (
            id TEXT PRIMARY KEY, res_kind TEXT NOT NULL CHECK (res_kind IN ('folder','workspace','document','canvas')),
            res_id TEXT NOT NULL, parent_id TEXT REFERENCES acl_nodes(id),
            inherit INTEGER NOT NULL DEFAULT 1 CHECK (inherit IN (0,1)), UNIQUE(res_kind, res_id)
        )""")
        run("CREATE INDEX IF NOT EXISTS acl_children ON acl_nodes(parent_id)")
        run("""CREATE TABLE IF NOT EXISTS acl_entries (
            id TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES acl_nodes(id), principal_id TEXT NOT NULL,
            principal_kind TEXT NOT NULL CHECK (principal_kind IN ('user','group','public')),
            role TEXT NOT NULL CHECK (role IN ('owner','admin','editor','commenter','viewer')),
            granted_by TEXT, granted_at BIGINT, expires_at BIGINT, UNIQUE(node_id, principal_id)
        )""")
        run("""CREATE TABLE IF NOT EXISTS group_members (
            group_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (group_id, user_id)
        )""")
        run("""CREATE TABLE IF NOT EXISTS permanent_links (
            token TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES acl_nodes(id),
            role TEXT NOT NULL CHECK (role IN ('viewer','commenter','editor')),
            created_by TEXT, expires_at BIGINT, revoked_at BIGINT
        )""")
        run("""CREATE TABLE IF NOT EXISTS user_identities (
            id TEXT PRIMARY KEY, provider TEXT NOT NULL, external_sub TEXT NOT NULL, local_user_id TEXT NOT NULL,
            org TEXT, email TEXT, phone TEXT, created_at BIGINT, UNIQUE(provider, external_sub)
        )""")
        run("""CREATE TABLE IF NOT EXISTS oidc_authorizations (
            request_hash TEXT PRIMARY KEY, nonce TEXT NOT NULL, expires_at BIGINT NOT NULL
        )""")
        run("CREATE INDEX IF NOT EXISTS oidc_auth_expiry ON oidc_authorizations(expires_at)")

    def put_oidc_authorization(self, request_hash, nonce, now):
        with self.transaction(write=True) as run:
            run("DELETE FROM oidc_authorizations WHERE expires_at <= ?", (now,))
            run("INSERT INTO oidc_authorizations (request_hash, nonce, expires_at) VALUES (?, ?, ?)",
                (request_hash, nonce, now + 600))

    def consume_oidc_authorization(self, request_hash, now):
        with self.transaction(write=True) as run:
            row = run("SELECT nonce FROM oidc_authorizations WHERE request_hash = ? AND expires_at > ?",
                      (request_hash, now)).fetchone()
            if row and run("DELETE FROM oidc_authorizations WHERE request_hash = ?", (request_hash,)).rowcount:
                return row["nonce"]
        return None

    def get_mcp_session(self, token_hash, *, run=None):
        if run is None:
            with self.transaction() as query:
                return self.get_mcp_session(token_hash, run=query)
        row = run("SELECT * FROM mcp_sessions WHERE token_hash = ?", (token_hash,)).fetchone()
        return dict(row) if row else None

    def list_mcp_sessions(self, user_id, now):
        with self.transaction() as run:
            return [dict(row) for row in run(
                """SELECT * FROM mcp_sessions WHERE user_id = ? AND revoked_at IS NULL
                   AND (expires_at IS NULL OR expires_at > ?) ORDER BY issued_at DESC""", (user_id, now),
            )]

    def revoke_mcp_session(self, user_id, token_hash, now):
        with self.transaction(write=True) as run:
            self._lock_workspace_state(run)
            return run("""UPDATE mcp_sessions SET revoked_at = ?
                          WHERE token_hash = ? AND user_id = ? AND revoked_at IS NULL""",
                       (now, token_hash, user_id)).rowcount

    @staticmethod
    def revoke_mcp_session_by_hash(run, token_hash, now):
        run("UPDATE mcp_sessions SET revoked_at = ? WHERE token_hash = ?", (now, token_hash))

    @staticmethod
    def update_mcp_session_scope(run, token_hash, scope, now):
        run("UPDATE mcp_sessions SET scope = ?, last_acl_check = ? WHERE token_hash = ? AND revoked_at IS NULL",
            (scope, now, token_hash))

    @staticmethod
    def create_mcp_session(run, token_hash, user_id, scope, workspace_id, issued_at, expires_at, acl_cache_ttl):
        run("""INSERT INTO mcp_sessions
               (token_hash, user_id, scope, workspace_id, issued_at, expires_at, last_acl_check, acl_cache_ttl)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
            (token_hash, user_id, scope, workspace_id, issued_at, expires_at, issued_at, acl_cache_ttl))

    @staticmethod
    def get_oidc_identity_account(run, provider, external_sub):
        row = run(
            "SELECT local_user_id FROM user_identities WHERE provider = ? AND external_sub = ?",
            (provider, external_sub),
        ).fetchone()
        return row["local_user_id"] if row else None

    @staticmethod
    def find_accounts_by_usernames(run, email, phone):
        rows = run("SELECT id FROM accounts WHERE username IN (?, ?)", (email, phone)).fetchall()
        return [row["id"] for row in rows]

    @staticmethod
    def claim_oidc_identity(run, identity_id, provider, external_sub, local_user_id, org, email, phone, created_at):
        inserted = run(
            """INSERT INTO user_identities
               (id, provider, external_sub, local_user_id, org, email, phone, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (provider, external_sub) DO NOTHING""",
            (identity_id, provider, external_sub, local_user_id, org, email, phone, created_at),
        )
        return inserted.rowcount > 0

    def list_owned_blobs(self, run, owner, hashes):
        identifiers, args = self._ids(hashes)
        return {
            row["sha256"]
            for row in run(f"SELECT sha256 FROM blob_owners WHERE owner = ? AND sha256 IN ({identifiers})",
                           (owner, args))
        }

    @staticmethod
    def list_mcp_operation_targets(run, since, head):
        rows = run("""SELECT DISTINCT owner, namespace_id FROM operations
                      WHERE cursor > ? AND cursor <= ? AND via = 'mcp'""", (since, head))
        return {(row["owner"], row["namespace_id"]) for row in rows}

    def resolve_blob_owner(self, run, sha256, preferred_owner, candidate_owners):
        candidates, args = self._ids({preferred_owner, *candidate_owners})
        row = run(f"""SELECT owner FROM blob_owners WHERE sha256 = ? AND owner IN ({candidates})
                      ORDER BY CASE WHEN owner = ? THEN 0 ELSE 1 END, owner LIMIT 1""",
                  (sha256, args, preferred_owner)).fetchone()
        return row["owner"] if row else None

    def _migrate_media(self, run):
        run("""CREATE TABLE IF NOT EXISTS blobs (
                   sha256 TEXT PRIMARY KEY, size BIGINT, created_at BIGINT NOT NULL DEFAULT 0,
                   storage_backend TEXT NOT NULL DEFAULT 'local', storage_key TEXT
               )""")
        self._add_columns(run, "blobs", {
            "size": "BIGINT", "created_at": "BIGINT NOT NULL DEFAULT 0",
            "storage_backend": "TEXT NOT NULL DEFAULT 'local'", "storage_key": "TEXT",
            "unreferenced_since": "BIGINT",
        })
        run("""CREATE TABLE IF NOT EXISTS blob_owners (
                   owner TEXT NOT NULL, sha256 TEXT NOT NULL, created_at BIGINT NOT NULL DEFAULT 0,
                   PRIMARY KEY (owner, sha256)
               )""")
        self._add_columns(run, "blob_owners", {"created_at": "BIGINT NOT NULL DEFAULT 0"})
        self._migrate_cloud_storage(run)
        run("""CREATE TABLE IF NOT EXISTS blob_uploads (
                   session_id TEXT PRIMARY KEY, owner TEXT NOT NULL, sha256 TEXT NOT NULL,
                   size BIGINT NOT NULL, storage_backend TEXT NOT NULL, storage_key TEXT NOT NULL,
                   content_type TEXT NOT NULL, content_md5 TEXT, upload_id TEXT, expires_at BIGINT NOT NULL
               )""")
        run("CREATE INDEX IF NOT EXISTS blob_uploads_owner ON blob_uploads(owner, sha256, expires_at)")
        run("CREATE INDEX IF NOT EXISTS blob_uploads_expiry ON blob_uploads(expires_at)")
        run("CREATE INDEX IF NOT EXISTS blob_uploads_sha256_expiry ON blob_uploads(sha256, expires_at)")
        run("""CREATE TABLE IF NOT EXISTS snapshot_triggers (
                   doc_id TEXT NOT NULL, ops_namespace TEXT NOT NULL DEFAULT 'personal',
                   ops_since_snapshot BIGINT NOT NULL DEFAULT 0, last_safe_cursor BIGINT NOT NULL DEFAULT 0,
                   locked_by TEXT, locked_until BIGINT, updated_at BIGINT NOT NULL DEFAULT 0,
                   PRIMARY KEY (doc_id, ops_namespace)
               )""")
        run("""CREATE TABLE IF NOT EXISTS migration_state (
                   name TEXT PRIMARY KEY, cursor TEXT, status TEXT NOT NULL,
                   updated_at BIGINT NOT NULL, details_json TEXT
               )""")
        # Earlier versions indexed only owners. File sizes can be resolved lazily
        # because the blob directory is selected separately by create_app.
        migration = "media_blob_index_v1"
        if run("SELECT 1 FROM schema_migrations WHERE name = ?", (migration,)).fetchone():
            return
        if "owner" in {col[0] for col in run("SELECT * FROM blobs LIMIT 0").description}:
            run("""INSERT INTO blob_owners (owner, sha256, created_at)
                   SELECT owner, sha256, created_at FROM blobs WHERE owner IS NOT NULL
                   ON CONFLICT (owner, sha256) DO NOTHING""")
        run("""INSERT INTO blobs (sha256, size, created_at)
               SELECT o.sha256, length(c.contents), o.created_at
               FROM (SELECT sha256, MIN(created_at) AS created_at FROM blob_owners GROUP BY sha256) o
               LEFT JOIN blob_contents c ON c.sha256 = o.sha256 WHERE TRUE
               ON CONFLICT (sha256) DO NOTHING""")
        run("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)", (migration, int(time.time())))

    def _migrate_snapshots(self, run):
        columns = {
            "kind": "TEXT NOT NULL DEFAULT 'auto'",
            "label": "TEXT NOT NULL DEFAULT ''",
            "storage_path": "TEXT",
            "byte_size": "BIGINT NOT NULL DEFAULT 0",
            "summary": "TEXT",
            "head_cursor": "BIGINT NOT NULL DEFAULT 0",
            "ops_namespace": "TEXT NOT NULL DEFAULT 'personal'",
            "tombstone_at": "BIGINT",
            "storage_backend": "TEXT NOT NULL DEFAULT 'local'",
            "storage_key": "TEXT",
            "checksum_sha256": "TEXT",
            "blob_refs_json": "TEXT",
            "canvas_private": "INTEGER",
        }
        self._add_columns(run, "snapshots", columns)
        run("""CREATE INDEX IF NOT EXISTS snapshots_gc ON snapshots(tombstone_at)
               WHERE tombstone_at IS NOT NULL""")
        # Legacy saves use the snapshot ID prefix to distinguish automatic snapshots.
        run("""UPDATE snapshots SET kind = 'manual'
               WHERE (storage_path IS NULL OR storage_path = '')
                 AND kind = 'auto' AND SUBSTR(id, 1, 5) <> 'auto-'""")

    def close(self):
        with self._bundle_lock:
            if self._closed:
                return
            self._closed = True
            workers = list(self._bundle_workers)
            for _ in workers:
                self._bundle_jobs.put(None)
        for worker in workers:
            worker.join()
        with self._bundle_lock:
            self._bundle_workers.clear()
            self._bundle_inflight.clear()
            self._parsed_bundle = None
        if self._pool is not None:
            self._pool.close()
            self._pool = None
        if self._memory_keeper is not None:
            self._memory_keeper.close()
            self._memory_keeper = None
        if self._temporary_snapshot_dir is not None:
            rmtree(self._temporary_snapshot_dir, ignore_errors=True)

    @staticmethod
    def _seat_limit() -> int | None:
        for name in ("MAX_SEATS", "SEAT_LIMIT", "INKOS_MAX_SEATS"):
            value = os.getenv(name)
            if value is not None:
                try:
                    parsed = int(value)
                except ValueError:
                    continue
                return parsed if parsed > 0 else None
        return None

    def _enforce_seat_limit(self, run):
        seat_limit = self._seat_limit()
        if seat_limit is None:
            return
        if self.postgres:
            # Serialize every account-creation path across application workers.
            run("SELECT pg_advisory_xact_lock(?)", (0x494E4B4F53534541,))
        active_seats = run("SELECT COUNT(*) AS count FROM accounts").fetchone()["count"]
        if active_seats >= seat_limit:
            raise SeatLimitError(seat_limit, active_seats)

    def add_account(self, account_id, username, salt, password_hash):
        with self.transaction(write=True) as run:
            if run("SELECT 1 FROM accounts WHERE username = ?", (username,)).fetchone():
                return False
            self._enforce_seat_limit(run)
            result = run(
                "INSERT INTO accounts VALUES (?, ?, ?, ?) ON CONFLICT (username) DO NOTHING",
                (account_id, username, salt, password_hash),
            )
            return result.rowcount == 1

    def create_oidc_account(self, run, account_id, username, salt, password_hash):
        """Create a provisioned identity account under the same cross-worker seat lock."""
        self._enforce_seat_limit(run)
        run("INSERT INTO accounts (id, username, salt, password_hash) VALUES (?, ?, ?, ?)",
            (account_id, username, salt, password_hash))

    def get_account(self, username):
        with self.transaction() as run:
            return run("SELECT * FROM accounts WHERE username = ?", (username,)).fetchone()

    def get_account_by_id(self, account_id):
        with self.transaction() as run:
            return run("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()

    def count_accounts(self):
        with self.transaction() as run:
            return int(run("SELECT COUNT(*) AS count FROM accounts").fetchone()["count"])

    def update_account_password(self, account_id, salt, password_hash, *, keep_token_hash=None):
        with self.transaction(write=True) as run:
            run("UPDATE accounts SET salt = ?, password_hash = ? WHERE id = ?",
                (salt, password_hash, account_id))
            if keep_token_hash is None:
                run("DELETE FROM sessions WHERE account_id = ?", (account_id,))
            else:
                run("DELETE FROM sessions WHERE account_id = ? AND token_hash <> ?",
                    (account_id, keep_token_hash))

    def list_sessions(self, account_id, now):
        with self.transaction() as run:
            return run("SELECT token_hash, expires_at FROM sessions WHERE account_id = ? AND expires_at > ? ORDER BY expires_at",
                       (account_id, now)).fetchall()

    def delete_account_session(self, account_id, token_hash):
        with self.transaction(write=True) as run:
            result = run("DELETE FROM sessions WHERE account_id = ? AND token_hash = ?",
                         (account_id, token_hash))
            return result.rowcount > 0

    def put_session(self, token_hash, account_id, expires_at, now):
        with self.transaction(write=True) as run:
            run("DELETE FROM sessions WHERE account_id = ? AND expires_at <= ?", (account_id, now))
            run("INSERT INTO sessions VALUES (?, ?, ?)", (token_hash, account_id, expires_at))

    def delete_session(self, token_hash):
        with self.transaction(write=True) as run:
            run("DELETE FROM sessions WHERE token_hash = ?", (token_hash,))

    def session_owner(self, token_hash, now):
        with self.transaction() as run:
            row = run(
                "SELECT account_id FROM sessions WHERE token_hash = ? AND expires_at > ?",
                (token_hash, now),
            ).fetchone()
            return row["account_id"] if row else None

    def _lock_workspace_state(self, run):
        if self.postgres:
            run("SELECT cursor FROM sync_sequence WHERE id = 1 FOR UPDATE")

    def create_share(
        self, share_id, owner, workspace_id, token_hash, *, permission="view",
        allow_math_ocr=False, password_salt=None, password_hash=None, expires_at=None, expires_in_hours=None,
        now=None, validate=None,
    ):
        with self.transaction(write=True) as run:
            # Serialize replacement even when there is no existing share row to lock.
            self._lock_workspace_state(run)
            if validate is not None:
                validate(self.read_workspace_documents(run, owner))
            previous = self.current_workspace_share(owner, workspace_id, run=run)
            if previous is not None and previous['link_access'] is not None:
                raise PermissionError('Use the workspace share policy to update this link')
            timestamp = int(time.time()) if now is None else now
            replaced = run(
                """UPDATE workspace_shares SET revoked_at = ?, updated_at = ?
                   WHERE owner = ? AND workspace_id = ? AND revoked_at IS NULL RETURNING id""",
                (timestamp, timestamp, owner, workspace_id),
            ).fetchall()
            if replaced:
                self.detach_link_drafts(owner, workspace_id, 'share_revoked', run=run)
            row = run(
                """INSERT INTO workspace_shares
                   (id, owner, workspace_id, token_hash, permission, allow_math_ocr,
                    password_salt, password_hash, expires_at, expires_in_hours, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *""",
                (share_id, owner, workspace_id, token_hash, permission, int(allow_math_ocr),
                 password_salt, password_hash, expires_at, expires_in_hours, timestamp, timestamp),
            ).fetchone()
        return dict(row), [old["id"] for old in replaced]

    def get_share_by_id(self, share_id, *, run=None):
        with (self.transaction() if run is None else nullcontext(run)) as read:
            row = read(self._share_select + " WHERE s.id = ?", (share_id,)).fetchone()
        return dict(row) if row is not None else None

    def get_share_by_token_hash(self, token_hash, *, run=None):
        with (self.transaction() if run is None else nullcontext(run)) as read:
            row = read(self._share_select + " WHERE s.token_hash = ?", (token_hash,)).fetchone()
        return dict(row) if row is not None else None

    def list_shares(self, owner, workspace_id=None):
        query = self._share_select + " WHERE s.owner = ?"
        params = [owner]
        if workspace_id is not None:
            query += " AND s.workspace_id = ?"
            params.append(workspace_id)
        with self.transaction() as run:
            rows = run(query + " ORDER BY s.created_at DESC, s.id DESC", params).fetchall()
        return [dict(row) for row in rows]

    def _update_unrevoked_share(self, owner, share_id, changes, *, token=None):
        assignments = ", ".join(f"{column} = ?" for column in changes)
        with self.transaction(write=True) as run:
            self._lock_workspace_state(run)
            existing = self.get_share_by_id(share_id, run=run)
            if existing and existing['owner'] == owner and existing['revoked_at'] is None and existing['link_access'] is not None:
                if token is None and changes.keys() - {'allow_math_ocr', 'updated_at'}:
                    raise PermissionError('Use the workspace share policy to update this link')
                if token is not None:
                    run('UPDATE workspace_share_policies SET unified_token = ? WHERE share_id = ?', (token, share_id))
            row = run(
                f"""UPDATE workspace_shares SET {assignments}
                    WHERE owner = ? AND id = ? AND revoked_at IS NULL RETURNING id""",
                (*changes.values(), owner, share_id),
            ).fetchone()
            return self.get_share_by_id(share_id, run=run) if row is not None else None

    def update_share(self, owner, share_id, *, now=None, **changes):
        allowed = {"permission", "allow_math_ocr", "password_salt", "password_hash", "expires_at", "expires_in_hours"}
        if changes.keys() - allowed:
            raise ValueError("Unsupported share update")
        if "allow_math_ocr" in changes:
            changes["allow_math_ocr"] = int(changes["allow_math_ocr"])
        timestamp = int(time.time()) if now is None else now
        return self._update_unrevoked_share(owner, share_id, {**changes, "updated_at": timestamp})

    def rotate_share_token(self, owner, share_id, token_hash, *, now=None, token=None):
        timestamp = int(time.time()) if now is None else now
        return self._update_unrevoked_share(
            owner, share_id, {"token_hash": token_hash, "updated_at": timestamp}, token=token,
        )

    def revoke_share(self, owner, share_id, *, now=None):
        timestamp = int(time.time()) if now is None else now
        with self.transaction(write=True) as run:
            self._lock_workspace_state(run)
            row = run(
                """UPDATE workspace_shares SET revoked_at = ?, updated_at = ?
                   WHERE owner = ? AND id = ? AND revoked_at IS NULL RETURNING *""",
                (timestamp, timestamp, owner, share_id),
            ).fetchone()
            if row is not None:
                workspace_id = row['workspace_id']
                self._close_workspace_policy(run, owner, workspace_id)
                self.detach_link_drafts(owner, workspace_id, 'share_revoked', run=run)
                row = self.get_share_by_id(share_id, run=run)
        return row

    def revoke_workspace_shares(self, owner, workspace_id, *, now=None):
        timestamp = int(time.time()) if now is None else now
        with self.transaction(write=True) as run:
            self._lock_workspace_state(run)
            rows = run(
                """UPDATE workspace_shares SET revoked_at = ?, updated_at = ?
                   WHERE owner = ? AND workspace_id = ? AND revoked_at IS NULL RETURNING id""",
                (timestamp, timestamp, owner, workspace_id),
            ).fetchall()
            if rows:
                self._close_workspace_policy(run, owner, workspace_id)
                self.detach_link_drafts(owner, workspace_id, 'share_revoked', run=run)
        return [row["id"] for row in rows]

    def existing_blobs(self, owner, hashes):
        if not hashes:
            return set()
        markers = ", ".join("?" for _ in hashes)
        with self.transaction() as run:
            rows = run(
                f"SELECT sha256 FROM blob_owners WHERE owner = ? AND sha256 IN ({markers})",
                (owner, *hashes),
            ).fetchall()
            return {row["sha256"] for row in rows}

    def put_blob(self, owner, sha256, contents):
        with self.blob_write(owner, sha256) as run:
            run("INSERT INTO blob_contents VALUES (?, ?) ON CONFLICT (sha256) DO NOTHING", (sha256, contents))
            return self._register_blob(run, owner, sha256, len(contents), "local", None)

    @staticmethod
    def _register_blob(run, owner, sha256, size, backend, key):
        now = time.time_ns() // 1_000_000
        row = run("""INSERT INTO blobs (sha256, size, created_at, storage_backend, storage_key)
               VALUES (?, ?, ?, ?, ?) ON CONFLICT (sha256) DO UPDATE SET
                   size = COALESCE(excluded.size, blobs.size),
                   unreferenced_since = NULL,
                   storage_backend = CASE WHEN excluded.storage_key IS NOT NULL
                       AND (blobs.storage_backend = 'local' OR excluded.storage_backend <> 'local')
                       THEN excluded.storage_backend ELSE blobs.storage_backend END,
                   storage_key = CASE WHEN excluded.storage_key IS NOT NULL
                       AND (blobs.storage_backend = 'local' OR excluded.storage_backend <> 'local')
                       THEN excluded.storage_key ELSE blobs.storage_key END
               RETURNING size""", (sha256, size, now, backend, key)).fetchone()
        if row["size"] is not None:
            run("UPDATE workspace_blobs SET size_bytes = ? WHERE owner = ? AND sha256 = ? AND size_bytes <> ?",
                (row["size"], owner, sha256, row["size"]))
        result = run(
            """INSERT INTO blob_owners (owner, sha256, created_at) VALUES (?, ?, ?)
               ON CONFLICT (owner, sha256) DO NOTHING""",
            (owner, sha256, now),
        )
        return result.rowcount == 1

    def put_blob_owner(self, owner: str, sha256: str, *, size=None, backend="local", key=None,
                       session_id=None) -> bool:
        with self.blob_write(owner, sha256) as run:
            stored = self._register_blob(run, owner, sha256, size, backend, key)
            if session_id:
                run("DELETE FROM blob_uploads WHERE owner = ? AND session_id = ?", (owner, session_id))
            return stored

    def owned_blob(self, owner, sha256):
        with self.transaction() as run:
            return run(
                """SELECT b.size, b.storage_backend, b.storage_key FROM blob_owners o
                   LEFT JOIN blobs b ON b.sha256 = o.sha256 WHERE o.owner = ? AND o.sha256 = ?""",
                (owner, sha256),
            ).fetchone()

    def record_blob_upload(self, owner, sha256, session_id, size, backend, key, content_type,
                           content_md5, upload_id, expires_at):
        with self.blob_write(owner, sha256) as run:
            run("""INSERT INTO blob_uploads (owner, sha256, session_id, size, storage_backend, storage_key,
                       content_type, content_md5, upload_id, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT (session_id) DO UPDATE SET expires_at = excluded.expires_at
                   WHERE blob_uploads.owner = excluded.owner AND blob_uploads.sha256 = excluded.sha256
                     AND blob_uploads.storage_backend = excluded.storage_backend""",
                (owner, sha256, session_id, size, backend, key, content_type, content_md5, upload_id, int(expires_at)))

    def pending_blob_upload(self, owner, sha256, session_id=None, *, backend=None, exclude_backend=None):
        query = "SELECT * FROM blob_uploads WHERE owner = ? AND sha256 = ? AND expires_at > ?"
        params = [owner, sha256, int(time.time())]
        if session_id:
            query += " AND session_id = ?"
            params.append(session_id)
        if backend is not None:
            query += " AND storage_backend = ?"
            params.append(backend)
        if exclude_backend is not None:
            query += " AND storage_backend <> ?"
            params.append(exclude_backend)
        with self.transaction() as run:
            return run(query + " ORDER BY expires_at DESC LIMIT 1", params).fetchone()

    def get_blob(self, owner, sha256):
        with self.transaction() as run:
            row = run(
                """SELECT contents FROM blob_contents
                   INNER JOIN blob_owners USING (sha256)
                   WHERE owner = ? AND sha256 = ?""",
                (owner, sha256),
            ).fetchone()
            return bytes(row["contents"]) if row else None

    def list_metadata(self, owner):
        with self.transaction() as run:
            rows = run(
                """SELECT kind, payload FROM metadata
                   WHERE owner = ? AND kind IN ('documents', 'folders') ORDER BY id""",
                (owner,),
            ).fetchall()
            result = {"documents": [], "folders": []}
            for row in rows:
                result[row["kind"]].append(json.loads(row["payload"]))
            return result

    def read_bootstrap_metadata(self, owner: str) -> dict[str, Any]:
        collections = {"folders": [], "documents": [], "toolPresets": []}
        versions = {kind: {} for kind in collections}
        with self.transaction(consistent_read=True) as run:
            rows = run(
                """SELECT kind, id, payload, timestamp, op_id FROM metadata
                   WHERE owner = ? AND kind IN ('folders', 'documents', 'toolPresets', 'preferences')
                   ORDER BY kind, id""",
                (owner,),
            )
            selection_colors_op = None
            for row in rows:
                kind = row["kind"]
                payload = json.loads(row["payload"])
                if kind == "preferences":
                    if row["id"] == "selectionColors":
                        selection_colors_op = {
                            "opId": row["op_id"], "documentId": row["id"], "collection": kind,
                            "entityId": row["id"], "timestamp": row["timestamp"],
                            **({"action": "delete"} if payload.get("deleted") is True else {"action": "put", "value": payload}),
                        }
                    continue
                versions[kind][row["id"]] = {"timestamp": row["timestamp"], "opId": row["op_id"]}
                if payload.get("deleted") is not True:
                    collections[kind].append(payload)

            sequence = run("SELECT cursor FROM sync_sequence WHERE id = 1").fetchone()
            session = run("SELECT payload FROM account_session_state WHERE owner = ?", (owner,)).fetchone()

        return {
            "cursor": int(sequence["cursor"]) if sequence else 0,
            **collections,
            **({"selectionColorsOp": selection_colors_op} if selection_colors_op else {}),
            "sessionState": json.loads(session["payload"]) if session else None,
            "versions": versions,
        }

    def _backfill_deleted_document_parents(self, run):
        migration = "backfill_deleted_document_parents_v1"
        if self.postgres:
            run("LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE")
        if run("SELECT name FROM schema_migrations WHERE name = ?", (migration,)).fetchone():
            return
        parent = self._operation_field("parentWorkspaceId")
        deleted = self._operation_field("deleted")
        deleted_value = "'true'" if self.postgres else "1"
        collection = self._operation_field("collection")
        entity = self._operation_field("entityId")
        action = self._operation_field("action")
        with closing(run(
            f"""SELECT owner, id, payload FROM metadata
                WHERE kind = 'documents' AND {deleted} = {deleted_value} AND {parent} IS NULL""",
            stream=True,
        )) as rows:
            for row in rows:
                previous = run(
                    f"""SELECT payload FROM operations WHERE owner = ? AND {collection} = 'documents'
                        AND {entity} = ? AND {action} = 'put'
                        ORDER BY {self._operation_timestamp()} DESC, {self._operation_id()} DESC LIMIT 1""",
                    (row["owner"], row["id"]),
                ).fetchone()
                if previous is None:
                    continue
                parent_id = json.loads(previous["payload"])["value"].get("parentWorkspaceId")
                if parent_id is not None:
                    payload = {**json.loads(row["payload"]), "parentWorkspaceId": parent_id}
                    run("UPDATE metadata SET payload = ? WHERE owner = ? AND kind = 'documents' AND id = ?",
                        (json.dumps(payload), row["owner"], row["id"]))
        run("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)", (migration, int(time.time())))

    def _record_metadata(self, run, owner, op):
        payload = op.get("value") if op["action"] == "put" else None
        row = dict(payload) if isinstance(payload, dict) else {}
        row["id"] = op["entityId"]
        row["updatedAt"] = op["timestamp"]
        previous = None
        if op["collection"] in WORKSPACE_COLLECTIONS:
            existing = run("SELECT payload FROM metadata WHERE owner = ? AND kind = ? AND id = ?",
                           (owner, op["collection"], row["id"])).fetchone()
            previous = json.loads(existing["payload"]) if existing is not None else None
        if op["action"] == "delete" or row.get("deleted") is True:
            row["deleted"] = True
            if op["action"] == "delete" and previous is not None:
                for key in ("parentWorkspaceId", "workspaceId", "documentId", "docId"):
                    if key in previous:
                        row[key] = previous[key]
        else:
            row.pop("deleted", None)
        result = run(
            """INSERT INTO metadata VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT (owner, kind, id) DO UPDATE SET
               payload = excluded.payload, timestamp = excluded.timestamp, op_id = excluded.op_id
               WHERE excluded.timestamp > metadata.timestamp OR
                     (excluded.timestamp = metadata.timestamp AND excluded.op_id > metadata.op_id)""",
            (owner, op["collection"], op["entityId"], json.dumps(row), op["timestamp"], op["opId"]),
        )
        return previous, row if result.rowcount else None

    def documents_version(self, owner: str) -> int:
        with self._documents_lock:
            return self._documents_versions.get(owner, 0)

    def append_operations(self, owner, operations, *, validate=None, share_id=None, warm_bundles=False,
                          prepare=None, persist_snapshots=False, plan=None, share_owner=None):
        ready = []
        if plan or any(op["collection"] == "documents" for op in operations):
            # Publish the version only after commit and serialize it with readers.
            with self._documents_lock:
                document_owners = set()
                cursors = self._append_operations(owner, operations, validate=validate, share_id=share_id,
                                                  ready=ready, prepare=prepare, persist_snapshots=persist_snapshots,
                                                  plan=plan, document_owners=document_owners, share_owner=share_owner)
                for account in document_owners:
                    self._documents_versions[account] = self._documents_versions.get(account, 0) + 1
        else:
            cursors = self._append_operations(owner, operations, validate=validate, share_id=share_id,
                                              ready=ready, prepare=prepare, persist_snapshots=persist_snapshots,
                                              share_owner=share_owner)
        if warm_bundles and ready:
            with self._bundle_lock:
                for workspace_id in ready:
                    self._queue_bundle_refresh((share_owner or owner, workspace_id), warmup=True)
        return cursors

    def _append_operations(self, owner, operations, *, validate=None, share_id=None, ready, prepare,
                           persist_snapshots, plan=None, document_owners=None, share_owner=None, run=None):
        if not operations and plan is None:
            return []
        document_counts = Counter()
        reconcile_owners = set()
        media_refs = defaultdict(lambda: defaultdict(set))
        with (self.transaction(write=True) if run is None else nullcontext(run)) as run:
            if plan is not None:
                # Compensation must read the last modification and write its
                # inverse under one cursor lock, even on PostgreSQL.
                self._lock_workspace_state(run)
                operations.extend(plan(run))
                if not operations:
                    return []
            count = sum(persist_snapshots or op["collection"] != SNAPSHOT_COLLECTION for op in operations)
            # Lock the shared cursor through commit, including on PostgreSQL where
            # sequence values alone do not guarantee cursor order matches commit order.
            if count:
                stop = run(
                    "UPDATE sync_sequence SET cursor = cursor + ? WHERE id = 1 RETURNING cursor",
                    (count,),
                ).fetchone()["cursor"]
            else:
                query = "SELECT cursor FROM sync_sequence WHERE id = 1"
                stop = run(query + (" FOR UPDATE" if self.postgres else "")).fetchone()["cursor"]
            if validate is not None:
                share = self.get_share_by_id(share_id, run=run)
                validate(run, share if share is not None and share["owner"] == (share_owner or owner) else None)
            cursors = []
            cursor = stop - count
            workspace_owners: dict[str, str | None] = {}

            def resolved_workspace_owner(workspace_id, fallback):
                if workspace_id not in workspace_owners:
                    workspace_owners[workspace_id] = self.workspace_owner(run, workspace_id, None)
                resolved = workspace_owners[workspace_id]
                return resolved if resolved is not None else fallback

            for op in operations:
                if op["collection"] == SNAPSHOT_COLLECTION and not persist_snapshots:
                    cursors.append(cursor)
                    continue
                op = normalize_operation_transcription(op)
                supplied = prepare(run, op) if prepare else (owner, "sync", None, None, None, "personal", owner)
                attributes = supplied[:7]
                author_name = supplied[7] if len(supplied) > 7 else op.get("authorName")
                payload = json.dumps(op)
                cursor += 1
                result = run(
                    """INSERT INTO operations (cursor, owner, op_id, payload, author_user_id, via, batch_id,
                                               base_version, previous_value, ops_namespace, namespace_id, author_name)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                       ON CONFLICT (owner, op_id) DO NOTHING""",
                    (cursor, owner, op["opId"], payload, *attributes, author_name),
                )
                if result.rowcount:
                    self._record_head(run, attributes[-2], attributes[-1], op, cursor)
                    collection = op["collection"]
                    if op.get('privateOwnerUserId') is not None or (collection in WORKSPACE_COLLECTIONS
                                                                  and '"visibility": "private"' in payload):
                        private_owner = share_owner or owner
                        if attributes[-2] == 'shared':
                            private_owner = resolved_workspace_owner(attributes[-1], private_owner)
                        run("""INSERT INTO workspace_private_canvas (owner, document_id) VALUES (?, ?)
                               ON CONFLICT (owner, document_id) DO NOTHING""", (private_owner, op['documentId']))
                    if collection in SHARE_ANNOTATIONS:
                        document_counts[op["documentId"]] += 1
                    if collection in WORKSPACE_COLLECTIONS or collection in ("folders", "toolPresets", "preferences"):
                        # The log stays partitioned by author. Workspace readers
                        # and live rooms resolve metadata under the workspace
                        # owner, never the collaborating editor's private library.
                        account = owner
                        if attributes[-2] == "shared" and collection not in ("toolPresets", "preferences"):
                            account = resolved_workspace_owner(attributes[-1], owner)
                        previous, current = self._record_metadata(run, account, op)
                        if current is not None and collection in WORKSPACE_COLLECTIONS and self._membership_changed(
                            run, account, op["entityId"], previous, current,
                        ):
                            reconcile_owners.add(account)
                        if collection == "documents" and document_owners is not None:
                            document_owners.add(account)
                    if may_reference_blob(payload) and (refs := blob_references(op.get("value"))):
                        account = owner
                        target = op["entityId"] if collection in WORKSPACE_COLLECTIONS else op.get("workspaceId") or op["documentId"]
                        if attributes[-2] == "shared":
                            target = attributes[-1]
                            account = resolved_workspace_owner(target, owner)
                        media_refs[account][target].update(refs)
                    cursors.append(cursor)
                else:
                    # A retry must not leave a permanent hole in the global sequence.
                    cursor -= 1
                    row = run(
                        """SELECT cursor, payload, author_user_id, via, batch_id FROM operations
                           WHERE owner = ? AND op_id = ?""",
                        (owner, op["opId"]),
                    ).fetchone()
                    existing = normalize_operation_transcription(json.loads(row["payload"]))
                    # Before author metadata was carried on the wire, these
                    # fields lived only in columns. Accept the same logical op
                    # while preserving conflicts on mismatched batch IDs.
                    for field, column in (("authorUserId", "author_user_id"), ("via", "via"), ("batchId", "batch_id")):
                        if field in op and field not in existing and row[column] is not None:
                            existing[field] = row[column]
                    # Earlier servers omitted an explicit null value on deletes.
                    compared = []
                    for candidate in (existing, op):
                        value = candidate.get("value")
                        if candidate.get("collection") == "strokes" and candidate.get("action") == "put":
                            value = compact_stroke_value(value)
                        compared.append({**candidate, "value": value})
                    if (compared[0] != compared[1]
                            and not is_room_stroke_retry(existing, op)):
                        raise OperationConflictError(op)
                    cursors.append(row["cursor"])
            if cursor != stop:
                run("UPDATE sync_sequence SET cursor = ? WHERE id = 1", (cursor,))
            for account in sorted(reconcile_owners):
                self._reconcile_workspace_blobs_indexed(run, account, extra_refs=media_refs[account])
            for account in sorted(media_refs.keys() - reconcile_owners):
                self._record_workspace_refs(run, account, media_refs[account])
            if document_counts:
                snapshot_owner = share_owner or owner
                workspaces = self._resolve_annotation_workspaces(run, snapshot_owner, document_counts)
                for workspace_id, added in workspaces.items():
                    document = snapshot_document(snapshot_owner, workspace_id)
                    pending = record_snapshot_operations(run, document, added)
                    if pending >= 50:
                        ready.append(workspace_id)
            return cursors

    def _resolve_annotation_workspaces(self, run, owner, counts):
        document_ids = list(counts)
        if self.postgres:
            document_filter, ids = "id = ANY(?)", document_ids
        else:
            document_filter, ids = "id IN (SELECT value FROM json_each(?))", json.dumps(document_ids)
        parent = self._operation_field("parentWorkspaceId")
        rows = run(
            f"""SELECT id, {parent} AS workspace_id FROM metadata
                WHERE owner = ? AND kind = 'documents' AND {document_filter}""",
            (owner, ids),
        ).fetchall()
        workspaces = Counter()
        for row in rows:
            workspaces[row["workspace_id"] or row["id"]] += counts[row["id"]]
        return workspaces

    def _workspace_operation_filter(self, owner, workspace_id):
        document = self._operation_field("documentId")
        entity = self._operation_field("entityId")
        parent = self._operation_field("parentWorkspaceId")
        return (
            f"""({document} = ? OR {entity} = ? OR {document} IN (
                    SELECT id FROM metadata WHERE owner = ? AND kind = 'documents' AND {parent} = ?
                ))""",
            (workspace_id, workspace_id, owner, workspace_id),
        )

    @staticmethod
    def _record_head(run, namespace, namespace_id, op, cursor):
        key = (namespace, namespace_id, op["collection"], op["entityId"])
        existing = run("""SELECT latest_cursor, winner_cursor, timestamp, op_id, meta_cursor, meta_timestamp, meta_payload
                         FROM entity_heads WHERE namespace = ? AND namespace_id = ? AND collection = ? AND entity_id = ?""",
                       key).fetchone()
        action = op["action"]
        if existing is None:
            payload = json.dumps(op.get("value")) if action == "patch" else None
            run("""INSERT INTO entity_heads
                   (namespace, namespace_id, collection, entity_id, latest_cursor, winner_cursor, timestamp, op_id,
                    meta_cursor, meta_timestamp, meta_payload)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (*key, cursor, cursor, op["timestamp"], op["opId"],
                 cursor if action == "patch" else None,
                 op["timestamp"] if action == "patch" else None, payload))
            return

        if action == "patch":
            meta_timestamp = existing["meta_timestamp"]
            meta_payload = json.loads(existing["meta_payload"]) if existing["meta_payload"] else {}
            meta_cursor = existing["meta_cursor"]
            previous_meta_id = None
            if meta_cursor is not None:
                previous_meta = run("SELECT op_id FROM operations WHERE cursor = ?", (meta_cursor,)).fetchone()
                previous_meta_id = previous_meta["op_id"] if previous_meta else ""
            patch_wins = (op["timestamp"] > existing["timestamp"]
                          and (meta_timestamp is None or op["timestamp"] > meta_timestamp
                          or (op["timestamp"] == meta_timestamp and op["opId"] > (previous_meta_id or "")))
                          )
            if patch_wins:
                meta_payload.update(op.get("value") or {})
                meta_timestamp = op["timestamp"]
                meta_cursor = cursor
            run("""UPDATE entity_heads SET latest_cursor = ?, meta_cursor = ?, meta_timestamp = ?, meta_payload = ?
                   WHERE namespace = ? AND namespace_id = ? AND collection = ? AND entity_id = ?""",
                (cursor, meta_cursor, meta_timestamp, json.dumps(meta_payload) if meta_payload else None, *key))
            return

        wins = (op["timestamp"] > existing["timestamp"]
                or (op["timestamp"] == existing["timestamp"] and op["opId"] > existing["op_id"]))
        meta_timestamp = existing["meta_timestamp"]
        meta_cursor = existing["meta_cursor"]
        meta_payload = existing["meta_payload"]
        if wins and action == "delete":
            meta_timestamp, meta_cursor, meta_payload = None, None, None
        elif wins and action == "put" and meta_timestamp is not None and op["timestamp"] >= meta_timestamp:
            meta_timestamp, meta_cursor, meta_payload = None, None, None
        if wins:
            run("""UPDATE entity_heads SET latest_cursor = ?, winner_cursor = ?, timestamp = ?, op_id = ?,
                   meta_cursor = ?, meta_timestamp = ?, meta_payload = ?
                   WHERE namespace = ? AND namespace_id = ? AND collection = ? AND entity_id = ?""",
                (cursor, cursor, op["timestamp"], op["opId"], meta_cursor, meta_timestamp, meta_payload, *key))
        else:
            run("""UPDATE entity_heads SET latest_cursor = ? WHERE namespace = ? AND namespace_id = ?
                   AND collection = ? AND entity_id = ?""", (cursor, *key))

    @staticmethod
    def workspace_owner(run, workspace_id, fallback):
        row = run("""SELECT e.principal_id FROM acl_entries e JOIN acl_nodes n ON n.id = e.node_id
                     WHERE n.res_kind = 'workspace' AND n.res_id = ? AND e.role = 'owner'
                     AND e.principal_kind = 'user' AND (e.expires_at IS NULL OR e.expires_at > ?)
                     ORDER BY e.granted_at, e.id LIMIT 1""", (workspace_id, int(time.time()))).fetchone()
        return row["principal_id"] if row else fallback

    def entity_history(self, run, owner, collection, entity_id, namespace_id=None, *, document_id=None,
                       workspace_owner=None):
        """The latest cursor can differ from the LWW winner for out-of-order writes."""
        if namespace_id:
            personal = workspace_owner if workspace_owner is not None else self.workspace_owner(run, namespace_id, owner)
        else:
            personal = owner
        rows = run("""SELECT h.namespace, h.namespace_id, h.timestamp, h.op_id, h.latest_cursor, winner.payload, winner.cursor,
                             winner.author_user_id AS winner_author, winner.author_name AS winner_author_name,
                             latest.author_user_id AS latest_author
                      FROM entity_heads h
                      JOIN operations winner ON winner.cursor = h.winner_cursor
                      JOIN operations latest ON latest.cursor = h.latest_cursor
                      WHERE h.collection = ? AND h.entity_id = ? AND
                            ((h.namespace = 'personal' AND h.namespace_id = ?) OR
                             (h.namespace = 'shared' AND h.namespace_id = ?))""",
                   (collection, entity_id, personal, namespace_id)).fetchall()
        if personal != owner:
            # An unrelated private entity with the same ID must never become a
            # collaborator's previous value or be restored by compensation.
            rows = [row for row in rows if row["namespace"] == "shared"
                    or json.loads(row["payload"])["documentId"] == document_id]
        if not rows:
            return None
        winner = max(rows, key=lambda row: (row["timestamp"], row["op_id"]))
        latest = max(rows, key=lambda row: row["latest_cursor"])
        result = {**dict(winner), "latest_cursor": latest["latest_cursor"], "latest_author": latest["latest_author"]}
        if collection == "strokes":
            meta = run("""SELECT meta_payload FROM entity_heads WHERE namespace = ? AND namespace_id = ?
                         AND collection = ? AND entity_id = ?""",
                       (winner["namespace"], winner["namespace_id"], collection, entity_id)).fetchone()
            if meta and meta["meta_payload"] and result.get("payload"):
                operation = json.loads(result["payload"])
                value = operation.get("value")
                if isinstance(value, dict):
                    operation["value"] = {**value, **json.loads(meta["meta_payload"])}
                    result["payload"] = json.dumps(operation)
        return result

    def batch_operations(self, user_id, batch_id, *, run=None):
        if run is None:
            with self.transaction() as read:
                return self.batch_operations(user_id, batch_id, run=read)
        return [dict(row) for row in run(
            """SELECT cursor, payload, previous_value, namespace_id, ops_namespace FROM operations
               WHERE author_user_id = ? AND batch_id = ? ORDER BY cursor""", (user_id, batch_id),
        )]

    def read_operations(self, owner, since, limit, until=None, max_bytes=MAX_SYNC_RESPONSE_BYTES, *,
                        workspace_id=None, namespace_id=None):
        where = "owner = ? AND cursor > ?"
        params: list[Any] = [owner, since]
        if until is not None:
            where += " AND cursor <= ?"
            params.append(until)
        if workspace_id is not None:
            scope, scope_params = self._workspace_operation_filter(owner, workspace_id)
            where += f" AND {scope}"
            params.extend(scope_params)
        if namespace_id is not None:
            # One row carries both the legacy owner and the shared namespace.
            shared = "ops_namespace = 'shared' AND namespace_id = ? AND cursor > ?"
            params.extend((namespace_id, since))
            if until is not None:
                shared += " AND cursor <= ?"
                params.append(until)
            where = f"({where}) OR ({shared})"
        return self._read_operation_page(where, params, limit, max_bytes)

    def read_cursor_window(self, owner: str) -> dict[str, int]:
        """O(1) retained-cursor window for gap detection on the client.

        ``oldestRetainedCursor`` is the smallest cursor still retained for this
        owner (0 when the oplog is empty); ``headCursor`` is the shared sequence
        head. A client cursor below the oldest retained cursor has expired.
        """
        with self.transaction() as run:
            head = run("SELECT cursor FROM sync_sequence WHERE id = 1").fetchone()
            oldest = run(
                "SELECT MIN(cursor) AS oldest FROM operations WHERE owner = ?", (owner,),
            ).fetchone()
        return {
            "oldestRetainedCursor": int(oldest["oldest"]) if oldest and oldest["oldest"] is not None else 0,
            "headCursor": int(head["cursor"]) if head else 0,
        }

    def read_operations_window(
        self, owner, *, since=None, until=None, collection=None, document_id=None, bbox=None,
        limit=1000, after_cursor=0,
    ):
        """Page by cursor over the half-open timestamp window (since, until]."""
        filters = ["owner = ?", "cursor > ?"]
        params = [owner, after_cursor]
        fields = (
            (self._operation_timestamp(), ">", since),
            (self._operation_timestamp(), "<=", until),
            (self._operation_field("collection"), "=", collection),
            (self._operation_field("documentId"), "=", document_id),
        )
        for field, operator, value in fields:
            if value is not None:
                filters.append(f"{field} {operator} ?")
                params.append(value)
        if bbox is not None:
            filters.extend((f"{self._operation_field('collection')} = 'strokes'", self._stroke_intersection()))
            x0, x1 = sorted((bbox["x0"], bbox["x1"]))
            y0, y1 = sorted((bbox["y0"], bbox["y1"]))
            params.extend((x0, x1, y0, y1))
        return self._read_operation_page(" AND ".join(filters), params, limit, MAX_SYNC_RESPONSE_BYTES)

    def _stroke_intersection(self):
        # Bounds of the drawable points are a best-effort proxy for stroke geometry.
        if self.postgres:
            points = "payload::jsonb -> 'value' -> 'points'"
            source = f"jsonb_array_elements(CASE WHEN jsonb_typeof({points}) = 'array' THEN {points} END) AS point(value)"
            x = "CASE WHEN jsonb_typeof(point.value -> 'x') = 'number' THEN (point.value ->> 'x')::numeric END"
            y = "CASE WHEN jsonb_typeof(point.value -> 'y') = 'number' THEN (point.value ->> 'y')::numeric END"
        else:
            points = "CASE WHEN json_type(payload, '$.value.points') = 'array' THEN json_extract(payload, '$.value.points') END"
            source = f"json_each({points}) AS point"
            point = "CASE WHEN point.type = 'object' THEN point.value END"
            x = f"CASE WHEN json_type({point}, '$.x') IN ('integer', 'real') THEN json_extract({point}, '$.x') END"
            y = f"CASE WHEN json_type({point}, '$.y') IN ('integer', 'real') THEN json_extract({point}, '$.y') END"
        return f"""EXISTS (
            SELECT MIN(x) FROM (SELECT {x} AS x, {y} AS y FROM {source}) AS coordinates
            WHERE x IS NOT NULL AND y IS NOT NULL
            HAVING MAX(x) >= ? AND MIN(x) <= ? AND MAX(y) >= ? AND MIN(y) <= ?
        )"""

    def _read_operation_page(self, where, params, limit, max_bytes):
        operations = []
        payload_bytes = 0
        batch_size = min(_SYNC_READ_BATCH_SIZE, limit + 1)
        with self.transaction() as run, closing(run(
            f"SELECT cursor, payload FROM operations WHERE {where} ORDER BY cursor LIMIT ?",
            (*params, limit + 1), stream=True,
        )) as cursor:
            while rows := cursor.fetchmany(batch_size):
                for row in rows:
                    if len(operations) == limit:
                        return operations, True
                    payload = row["payload"]
                    op = wire_operation(json.loads(payload), from_log=True)
                    stripped = _strip_legacy_stroke_transcription_ids(op)
                    size = (
                        len(json.dumps(op, separators=(",", ":")).encode("utf-8"))
                        if stripped
                        else len(payload.encode("utf-8")) if isinstance(payload, str) else len(payload)
                    )
                    if operations and max_bytes is not None and payload_bytes + size > max_bytes:
                        return operations, True
                    operations.append({**op, "cursor": row["cursor"]})
                    payload_bytes += size
                if len(rows) < batch_size:
                    break
        return operations, False

    def read_all_operations(self, owner):
        with self.transaction() as run:
            rows = run(
                "SELECT cursor, payload FROM operations WHERE owner = ? ORDER BY cursor", (owner,),
            ).fetchall()
        operations = []
        for row in rows:
            op = wire_operation(json.loads(row["payload"]), from_log=True)
            _strip_legacy_stroke_transcription_ids(op)
            operations.append({**op, "cursor": row["cursor"]})
        return operations

    @staticmethod
    def read_workspace_documents(run, owner, workspace_id=None, *, postgres=False):
        query = "SELECT payload FROM metadata WHERE owner = ? AND kind = 'documents'"
        params = [owner]
        if workspace_id is not None:
            parent_workspace = "((payload::jsonb)->>'parentWorkspaceId')" if postgres else "json_extract(payload, '$.parentWorkspaceId')"
            query += f" AND (id = ? OR {parent_workspace} = ?)"
            params.extend((workspace_id, workspace_id))
        return [
            json.loads(row["payload"])
            for row in run(query, params)
        ]

    def _latest_workspace_bundle(self, run, owner, workspace_id):
        return run(
            f"""SELECT {_SNAPSHOT_METADATA}, state, payload AS extras FROM snapshots
                LEFT JOIN snapshot_extras USING (owner, doc_id, id)
                WHERE owner = ? AND doc_id = ? AND kind = 'bundle'
                  AND ops_namespace = 'personal' AND tombstone_at IS NULL
                ORDER BY head_cursor DESC, created_at DESC, id DESC LIMIT 1""",
            (owner, workspace_id),
        ).fetchone()

    @staticmethod
    def _workspace_bundle_payload(workspace_id, document_ids, cursor, winners):
        collections = {name: [] for name in SHARE_ANNOTATIONS}
        versions = {name: {} for name in SHARE_ANNOTATIONS}
        for (collection, entity_id), op in sorted(winners.items()):
            versions[collection][entity_id] = {
                "timestamp": op["timestamp"], "opId": op["opId"], "documentId": op["documentId"],
            }
            if op.get("privateOwnerUserId"):
                versions[collection][entity_id]["privateOwnerUserId"] = op["privateOwnerUserId"]
            if op.get("_meta_timestamp") is not None:
                versions[collection][entity_id]["metaTimestamp"] = op["_meta_timestamp"]
                versions[collection][entity_id]["metaOpId"] = op.get("_meta_op_id")
                versions[collection][entity_id]["metaPayload"] = op.get("_meta_payload", {})
            value = op.get("value")
            if op["action"] == "put" and isinstance(value, dict) and value.get("deleted") is not True:
                collections[collection].append(value)
        return {
            "cursor": int(cursor), "workspaceId": workspace_id, "documentIds": document_ids,
            **collections, "versions": versions,
        }

    def _workspace_document_ids(self, run, owner, workspace_id):
        docs = self.read_workspace_documents(run, owner, workspace_id, postgres=self.postgres)
        return sorted(doc["id"] for doc in docs if doc.get("deleted") is not True)

    @staticmethod
    def _sync_head(run):
        return int(run("SELECT cursor FROM sync_sequence WHERE id = 1").fetchone()["cursor"])

    def read_workspace_bundle(
        self, owner: str, workspace_id: str, *, schedule_refresh=True,
    ) -> dict[str, Any] | None:
        with self.transaction(consistent_read=True) as run:
            document_ids = self._workspace_document_ids(run, owner, workspace_id)
            if workspace_id not in document_ids:
                return None
            head = self._sync_head(run)
            latest = self._latest_workspace_bundle(run, owner, workspace_id)
            winners = self.read_share_annotation_winners_from_snapshot(
                run, owner, workspace_id, document_ids, latest=latest,
            )
        bundle = self._workspace_bundle_payload(workspace_id, document_ids, head, winners)
        if schedule_refresh and (
            (latest is None and len(winners) >= WORKSPACE_CHECKPOINT_INTERVAL)
            or (latest is not None and head - latest["head_cursor"] >= WORKSPACE_CHECKPOINT_INTERVAL)
        ):
            self._schedule_workspace_bundle_refresh(owner, workspace_id, bundle=bundle)
        return bundle

    def workspace_snapshot_meta(self, owner, workspace_id, *, allow_raw=True):
        with self.transaction(consistent_read=True) as run:
            if workspace_id not in self._workspace_document_ids(run, owner, workspace_id):
                return None
            head = self._sync_head(run)
            row = self._latest_workspace_bundle(run, owner, workspace_id)
        if row is None or not row["checksum_sha256"] or row["extras"] is not None:
            self._schedule_workspace_bundle_refresh(owner, workspace_id)
            return {"snapshot_available": False, "head_cursor": head}
        if not allow_raw or row["canvas_private"] != 0:
            return {"snapshot_available": False, "head_cursor": head}
        url = f"/api/sync/workspace/{quote(workspace_id, safe='')}/snapshots/{row['id']}/download"
        expires_at = time.time() + 1800
        if not row["storage_path"]:
            signed = self.snapshot_store.backend(row["storage_backend"]).presign_download(row["storage_key"])
            if signed.direct:
                url, expires_at = signed.url, signed.expires_at
        return {
            "snapshot_available": True, "snapshot_cursor": row["head_cursor"], "head_cursor": head,
            "checksum_sha256": row["checksum_sha256"], "size": row["byte_size"],
            "ops_namespace": row["ops_namespace"], "storage_backend": row["storage_backend"],
            "download_url": url, "expires_at": expires_at,
        }

    def download_snapshot(self, owner, workspace_id, snapshot_id, *, check_privacy=False):
        validate_snapshot_id(snapshot_id)
        with self.transaction() as run:
            # A previously issued link stays valid throughout the tombstone grace period.
            row = run(
                f"""SELECT {_SNAPSHOT_METADATA} FROM snapshots WHERE owner = ? AND doc_id = ?
                    AND id = ? AND kind = 'bundle' AND ops_namespace = 'personal'""",
                (owner, workspace_id, snapshot_id),
            ).fetchone()
            data = None
            if row and row["storage_key"]:
                if row["storage_path"]:
                    data = self.snapshot_store.resolve(owner, row["storage_path"]).read_bytes()
                else:
                    data = self.snapshot_store.backend(row["storage_backend"]).get_bytes(row["storage_key"])
        return (data, bool(row and row["canvas_private"] == 0)) if check_privacy else data

    def _read_workspace_bootstrap(self, owner, workspace_id, *, raw=False):
        with self.transaction(consistent_read=True) as run:
            document_ids = self._workspace_document_ids(run, owner, workspace_id)
            if workspace_id not in document_ids:
                return None, None
            head = self._sync_head(run)
            latest = self._latest_workspace_bundle(run, owner, workspace_id)
        if latest is not None:
            checkpoint = int(latest["head_cursor"])
            envelope = {
                "mode": "snapshot", "workspaceId": workspace_id, "documentIds": document_ids,
                "cursor": head,
                "snapshot": {"id": latest["id"], "createdAt": latest["created_at"], "cursor": checkpoint},
            }
            if head - checkpoint >= WORKSPACE_CHECKPOINT_INTERVAL:
                self._schedule_workspace_bundle_refresh(owner, workspace_id)
            try:
                if raw and latest["storage_path"] and latest["extras"] is None and latest["canvas_private"] == 0:
                    return envelope, self.snapshot_store.resolve(owner, latest["storage_path"])
                envelope["snapshot"]["payload"] = self._read_parsed_bundle(owner, latest)
                return envelope, None
            except (OSError, ValueError, KeyError, TypeError, EOFError, zlib.error):
                # Recover a missing or unreadable checkpoint from the operation log.
                pass
        bundle = self.read_workspace_bundle(owner, workspace_id, schedule_refresh=False)
        if bundle is None:
            return None, None
        self._schedule_workspace_bundle_refresh(owner, workspace_id, bundle=bundle)
        return {"mode": "bundle", **bundle}, None

    def read_workspace_bootstrap(self, owner: str, workspace_id: str) -> dict[str, Any] | None:
        envelope, _ = self._read_workspace_bootstrap(owner, workspace_id)
        return envelope

    def read_workspace_bootstrap_raw(self, owner: str, workspace_id: str):
        """Return a bootstrap envelope and the gzip path when its payload can pass through."""
        return self._read_workspace_bootstrap(owner, workspace_id, raw=True)

    def _read_parsed_bundle(self, owner, row):
        path = self.snapshot_store.resolve(owner, row["storage_path"]) if row["storage_path"] else None
        if path is None:
            return self._snapshot_contents(owner, row)[0]
        stat = path.stat()
        key = (owner, row["doc_id"], row["id"], stat.st_ino, stat.st_mtime_ns, stat.st_size)
        with self._bundle_lock:
            cached = self._parsed_bundle
            if cached is not None and cached[0] == key:
                return cached[1]

        payload, json_bytes = self.snapshot_store.read_bundle(owner, row["storage_path"])
        if row["extras"] is not None:
            payload = payload["state"]
        if json_bytes <= MAX_CACHED_BUNDLE_JSON_BYTES:
            previous = None
            with self._bundle_lock:
                if not self._closed:
                    previous = self._parsed_bundle
                    self._parsed_bundle = (key, payload)
            # Release a large evicted bundle outside the lock.
            del previous
        return payload

    def _schedule_workspace_bundle_refresh(self, owner, workspace_id, *, bundle=None):
        with self._bundle_lock:
            self._queue_bundle_refresh((owner, workspace_id), bundle=bundle)

    def _queue_bundle_refresh(self, key, *, bundle=None, warmup=False):
        # The caller holds _bundle_lock through submission.
        if self._closed or key in self._bundle_inflight:
            return
        if len(self._bundle_workers) < 2 and len(self._bundle_inflight) >= len(self._bundle_workers):
            worker = Thread(target=self._work_bundle_queue, name="workspace-bundle", daemon=True)
            try:
                worker.start()
            except RuntimeError:
                logger.exception("Failed to start workspace bundle worker")
                return
            self._bundle_workers.append(worker)
        self._bundle_inflight.add(key)
        # Queued jobs fold from storage instead of retaining full response payloads.
        self._bundle_jobs.put((key, bundle if len(self._bundle_inflight) <= 2 else None, warmup))

    def _work_bundle_queue(self):
        while (job := self._bundle_jobs.get()) is not None:
            self._refresh_workspace_bundle(*job)
            del job

    def _refresh_workspace_bundle(self, key, bundle, warmup):
        owner, workspace_id = key
        document = snapshot_document(owner, workspace_id)
        token = None
        reschedule = False
        try:
            if self._closed:
                return
            with self.transaction(write=True) as run:
                has_snapshot = run(f"SELECT 1 {_BUNDLE_LOOKUP} LIMIT 1", key).fetchone()
                threshold = 150 if has_snapshot else 50
                token = acquire_snapshot_lease(run, document, min_ops=threshold if warmup else 0)
            if token is None:
                return
            with self.transaction(serializable=True) as run:
                trigger = run(
                    """SELECT last_safe_cursor, ops_since_snapshot FROM snapshot_triggers
                       WHERE doc_id = ? AND ops_namespace = 'personal' AND locked_by = ?""",
                    (document, token),
                ).fetchone()
                if trigger is None:
                    return
                head = self._sync_head(run)
                safe = safe_cursor(run, trigger["last_safe_cursor"], head)
                if not safe:
                    return
                latest = self._latest_workspace_bundle(run, owner, workspace_id)
                if latest and latest["head_cursor"] > safe:
                    return
                pending = trigger["ops_since_snapshot"]
                if safe < head:
                    # Preserve counts for the tail on the far side of the hole.
                    scope, params = self._workspace_operation_filter(owner, workspace_id)
                    tail = run(
                        f"""SELECT COUNT(*) AS n FROM operations WHERE owner = ? AND cursor > ?
                            AND cursor <= ? AND {self._share_annotation_predicate()} AND {scope}""",
                        (owner, safe, head, *params),
                    ).fetchone()["n"]
                    pending = max(0, pending - tail)
                if bundle is None or bundle["cursor"] != safe or safe < head:
                    documents = self._workspace_document_ids(run, owner, workspace_id)
                    if safe < head:
                        documents = self._documents_at_cursor(run, owner, workspace_id, safe)
                    if workspace_id not in documents:
                        return
                    winners = self.read_share_annotation_winners_from_snapshot(
                        run, owner, workspace_id, documents, latest=latest, until=safe,
                    )
                    bundle = self._workspace_bundle_payload(workspace_id, documents, safe, winners)
            if not self._closed:
                snapshot_id = f"bundle-{owner_digest(workspace_id)}-{safe}"
                saved = self._save_snapshot(
                    owner, workspace_id, snapshot_id, now_ms(), bundle, kind="bundle",
                    lease=(document, token, pending),
                )
                reschedule = bool(saved) and safe == head
        except Exception:
            logger.exception("Failed to refresh workspace bundle")
        finally:
            with self._bundle_lock:
                self._bundle_inflight.discard(key)
            if token:
                try:
                    with self.transaction(write=True) as run:
                        release_snapshot_lease(run, document, token)
                        if reschedule:
                            pending = run(
                                """SELECT ops_since_snapshot FROM snapshot_triggers
                                   WHERE doc_id = ? AND ops_namespace = 'personal'""",
                                (document,),
                            ).fetchone()["ops_since_snapshot"]
                    if reschedule and pending >= 150:
                        with self._bundle_lock:
                            self._queue_bundle_refresh(key, warmup=True)
                except Exception:
                    logger.exception("Failed to release snapshot lease")

    def _documents_at_cursor(self, run, owner, workspace_id, until):
        # Metadata is a projection at the current head. Rebuild membership only
        # when a gap prevents using that projection.
        collection = self._operation_field("collection")
        documents = {}
        for row in run(
            f"""SELECT payload FROM operations WHERE owner = ? AND cursor <= ? AND {collection} = 'documents'
                ORDER BY {self._operation_timestamp()}, {self._operation_id()}""", (owner, until),
        ):
            op = json.loads(row["payload"])
            value = op.get("value") or {}
            if op["action"] == "delete" or value.get("deleted") is True:
                documents.pop(op["entityId"], None)
            else:
                documents[op["entityId"]] = value.get("parentWorkspaceId")
        return sorted(doc for doc, parent in documents.items() if doc == workspace_id or parent == workspace_id)

    def _operation_field(self, field, *, column="payload"):
        if self.postgres:
            return f"(({column}::jsonb)->>'{field}')"
        return f"json_extract({column}, '$.{field}')"

    def _operation_timestamp(self):
        return f"CAST({self._operation_field('timestamp')} AS BIGINT)"

    def _operation_id(self):
        return 'op_id COLLATE "C"' if self.postgres else "op_id"

    def _share_annotation_predicate(self):
        collections = ", ".join(f"'{collection}'" for collection in SHARE_ANNOTATIONS)
        return f"{self._operation_field('collection')} IN ({collections})"

    def read_share_annotation_winners(self, run, owner, doc_ids, *, blobs_only=False, since=0, winners=None, until=None,
                                      workspace_id=None):
        doc_ids = list(doc_ids)
        if not doc_ids:
            return {}

        document = self._operation_field("documentId")
        source = "operations"
        # One parameter handles workspaces larger than SQLite's bind limit.
        if self.postgres:
            document_filter, ids = f"{document} = ANY(?)", doc_ids
        else:
            document_filter, ids = f"{document} IN (SELECT value FROM json_each(?))", json.dumps(doc_ids)
            if not blobs_only:
                # Look up each document directly across all annotation collections.
                source += " INDEXED BY operations_workspace_document"
        collection_filter = self._share_annotation_predicate()
        if blobs_only:
            collection_filter += f" AND {self._operation_field('collection')} IN ('images', 'clips')"
        cursor_filter = " AND cursor > ?" if since else ""
        params = (owner, since, ids) if since else (owner, ids)
        if until is not None:
            cursor_filter += " AND cursor <= ?"
            params = (*params[:-1], until, ids)
        query = f"""SELECT payload FROM {source}
                    WHERE owner = ?{cursor_filter} AND {collection_filter} AND {document_filter}"""
        if workspace_id and self.workspace_owner(run, workspace_id, None) == owner:
            # Include collaborators without making unrelated personal logs visible.
            query += f""" UNION ALL SELECT payload FROM operations
                         WHERE ops_namespace = 'shared' AND namespace_id = ? AND owner <> ?
                         {cursor_filter} AND {collection_filter} AND {document_filter}"""
            params = (*params, workspace_id, *params)
        with closing(run(query, params, stream=True)) as cursor:
            winners = {} if winners is None else winners
            while rows := cursor.fetchmany(256):
                for row in rows:
                    op = json.loads(row["payload"])
                    _strip_legacy_stroke_transcription_ids(op)
                    key = (op["collection"], op["entityId"])
                    old = winners.get(key)
                    if op["collection"] == "strokes" and op["action"] == "patch":
                        if old is None or op["timestamp"] <= old["timestamp"]:
                            continue
                        meta_order = (old.get("_meta_timestamp", -1), old.get("_meta_op_id", ""))
                        if (op["timestamp"], op["opId"]) > meta_order:
                            metadata = dict(old.get("_meta_payload") or {})
                            metadata.update(op.get("value") or {})
                            winners[key] = {
                                **old,
                                "value": {**(old.get("value") or {}), **metadata},
                                "_meta_payload": metadata,
                                "_meta_timestamp": op["timestamp"],
                                "_meta_op_id": op["opId"],
                            }
                        continue

                    if old is None or (op["timestamp"], op["opId"]) > (old["timestamp"], old["opId"]):
                        metadata = old.get("_meta_payload") if old and op["collection"] == "strokes" else None
                        meta_timestamp = old.get("_meta_timestamp") if old else None
                        meta_op_id = old.get("_meta_op_id") if old else None
                        if op["action"] == "delete" or (op["action"] == "put" and meta_timestamp is not None
                                                           and op["timestamp"] >= meta_timestamp):
                            metadata, meta_timestamp, meta_op_id = None, None, None
                        if metadata and isinstance(op.get("value"), dict):
                            op["value"] = {**op["value"], **metadata}
                            op["_meta_payload"] = metadata
                            op["_meta_timestamp"] = meta_timestamp
                            op["_meta_op_id"] = meta_op_id
                        winners[key] = op
            return winners

    def read_share_annotation_winners_from_snapshot(
        self, run, owner, workspace_id, doc_ids, *, pending_snapshots=None, latest=None, until=None,
    ):
        document_ids = sorted(doc_ids)
        checkpoint = None
        try:
            if latest is None:
                latest = self._latest_workspace_bundle(run, owner, workspace_id)
            if latest is not None and (until is None or latest["head_cursor"] <= until):
                payload, _ = self._snapshot_contents(owner, latest)
                head = int(latest["head_cursor"] or 0)
                oldest = run(
                    "SELECT MIN(cursor) AS oldest FROM operations WHERE owner = ?", (owner,),
                ).fetchone()["oldest"] or 0
                if oldest <= head:
                    checkpoint = (head, payload)
            if checkpoint is not None:
                head, payload = checkpoint
                payload_document_ids = payload.get("documentIds") or []
                if (set(document_ids) <= set(payload_document_ids) and payload.get("cursor") == head):
                    winners = {}
                    for collection in SHARE_ANNOTATIONS:
                        values = {value["id"]: value for value in payload.get(collection, [])}
                        for entity_id, version in payload["versions"][collection].items():
                            if version.get("documentId") not in document_ids:
                                continue
                            value = values.get(entity_id)
                            winners[collection, entity_id] = {
                                **version, "collection": collection, "entityId": entity_id,
                                "action": "put" if value is not None else "delete",
                                **({"value": value} if value is not None else {}),
                                **({"_meta_timestamp": version["metaTimestamp"],
                                    "_meta_op_id": version.get("metaOpId"),
                                    "_meta_payload": version.get("metaPayload", {})}
                                   if version.get("metaTimestamp") is not None else {}),
                            }
                    winners = self.read_share_annotation_winners(
                        run, owner, document_ids, since=head, winners=winners, until=until, workspace_id=workspace_id,
                    )
                    current_cursor = self.read_owner_cursor(run, owner, workspace_id)
                    if (pending_snapshots is not None and payload_document_ids == document_ids
                            and current_cursor - head >= WORKSPACE_CHECKPOINT_INTERVAL):
                        pending_snapshots.append(self._workspace_bundle_payload(
                            workspace_id, document_ids, current_cursor, winners,
                        ))
                    return winners
        except (OSError, ValueError, KeyError, TypeError, AttributeError, EOFError, zlib.error):
            pass  # An unreadable or incompatible checkpoint falls back to the operation log.
        winners = self.read_share_annotation_winners(run, owner, document_ids, until=until, workspace_id=workspace_id)
        if pending_snapshots is not None and len(winners) >= WORKSPACE_CHECKPOINT_INTERVAL:
            pending_snapshots.append(self._workspace_bundle_payload(
                workspace_id, document_ids, self.read_owner_cursor(run, owner, workspace_id), winners,
            ))
        return winners

    @classmethod
    def read_owner_cursor(cls, run, owner, workspace_id=None):
        if workspace_id and cls.workspace_owner(run, workspace_id, None) == owner:
            return cls._sync_head(run)
        return run("SELECT COALESCE(MAX(cursor), 0) AS cursor FROM operations WHERE owner = ?", (owner,)).fetchone()["cursor"]

    def read_share_entity_document(self, run, owner, collection, entity_id):
        document = self._operation_field("documentId")
        row = run(
            f"""SELECT {document} AS document_id FROM operations
                WHERE owner = ? AND {self._share_annotation_predicate()}
                  AND {self._operation_field('collection')} = ? AND {self._operation_field('entityId')} = ?
                ORDER BY {self._operation_timestamp()} DESC, {self._operation_id()} DESC LIMIT 1""",
            (owner, collection, entity_id),
        ).fetchone()
        return row["document_id"] if row is not None else None

    def put_session_state(self, owner: str, state: dict[str, Any]) -> dict[str, Any]:
        payload = json.dumps(state)
        updated_at = time.time_ns() // 1_000_000
        with self.transaction(write=True) as run:
            inserted = run(
                """INSERT INTO account_session_state (owner, payload, updated_at) VALUES (?, ?, ?)
                   ON CONFLICT (owner) DO NOTHING""",
                (owner, payload, updated_at),
            )
            if inserted.rowcount:
                return state

            # SQLite serializes writers at BEGIN IMMEDIATE. PostgreSQL locks only this account's row.
            query = "SELECT payload FROM account_session_state WHERE owner = ?"
            row = run(query + (" FOR UPDATE" if self.postgres else ""), (owner,)).fetchone()
            stored = json.loads(row["payload"])
            incoming_timestamp = state.get("updatedAt")
            stored_timestamp = stored.get("updatedAt")
            if type(incoming_timestamp) is int and type(stored_timestamp) is int and stored_timestamp > incoming_timestamp:
                return stored

            run(
                "UPDATE account_session_state SET payload = ?, updated_at = ? WHERE owner = ?",
                (payload, updated_at, owner),
            )
            return state

    def get_session_state(self, owner: str) -> dict[str, Any] | None:
        with self.transaction() as run:
            row = run("SELECT payload FROM account_session_state WHERE owner = ?", (owner,)).fetchone()
        return json.loads(row["payload"]) if row is not None else None

    @contextmanager
    def _snapshot_transaction(self, owner, *, before_rollback=None):
        # Coordinate file reads, replacements and pruning with the database index.
        with self.transaction(write=True, before_rollback=before_rollback) as run:
            if before_rollback is not None:
                self._lock_workspace_state(run)
            self._lock_snapshot_owner(run, owner, shared=before_rollback is None)
            yield run

    def _lock_snapshot_owner(self, run, owner, *, shared):
        if self.postgres:
            lock_id = int.from_bytes(bytes.fromhex(owner_digest(owner)[:16]), "big", signed=True)
            lock = "pg_advisory_xact_lock_shared" if shared else "pg_advisory_xact_lock"
            run(f"SELECT {lock}(?)", (lock_id,))

    @staticmethod
    def _select_snapshots(run, owner, doc_id=None, snapshot_id=None, *, include_payload=False):
        query = f"SELECT {_SNAPSHOT_METADATA}"
        if include_payload:
            query += ", state, payload AS extras FROM snapshots LEFT JOIN snapshot_extras USING (owner, doc_id, id)"
        else:
            query += " FROM snapshots"
        query += " WHERE owner = ? AND tombstone_at IS NULL"
        params = [owner]
        if doc_id is not None:
            query += " AND doc_id = ?"
            params.append(doc_id)
        if snapshot_id is not None:
            query += " AND id = ?"
            params.append(snapshot_id)
        query += " ORDER BY created_at DESC, id DESC, doc_id"
        if snapshot_id is not None:
            query += " LIMIT 1"
        return run(query, params)

    @staticmethod
    def _snapshot_metadata(row):
        return {
            "id": row["id"],
            "workspaceId": row["doc_id"],
            "kind": row["kind"],
            "label": row["label"],
            "createdAt": row["created_at"],
            "summary": json.loads(row["summary"]) if row["summary"] is not None else None,
            "byteSize": row["byte_size"],
            "storageBacked": bool(row["storage_path"] or row["storage_key"]),
        }

    def _snapshot_contents(self, owner, row):
        if row["storage_key"] and not row["storage_path"]:
            return json.loads(self.snapshot_store.read_object(row)), {}
        if row["storage_path"]:
            payload = self.snapshot_store.read(owner, row["storage_path"])
            if row["extras"] is not None:
                return payload["state"], payload["extras"]
            return payload, {}
        extras = json.loads(row["extras"]) if row["extras"] is not None else {}
        return json.loads(row["state"]), extras

    def _legacy_snapshot(self, owner, row):
        state, extras = self._snapshot_contents(owner, row)
        return {**extras, "id": row["id"], "createdAt": row["created_at"], "state": state}

    def _delete_snapshot_row(self, run, files, owner, row):
        params = (owner, row["doc_id"], row["id"])
        run("DELETE FROM snapshot_extras WHERE owner = ? AND doc_id = ? AND id = ?", params)
        run("DELETE FROM snapshots WHERE owner = ? AND doc_id = ? AND id = ?", params)
        if row["storage_path"]:
            files.delete(owner, row["storage_path"])

    def _prune_snapshots(self, run, files, owner, doc_id):
        rows = run(
            """SELECT doc_id, id, storage_path, kind FROM snapshots
               WHERE owner = ? AND doc_id = ? AND kind <> 'manual'
                 AND ops_namespace = 'personal' AND tombstone_at IS NULL
               ORDER BY created_at DESC, id DESC""",
            (owner, doc_id),
        ).fetchall()
        for row in rows[AUTO_SNAPSHOT_MAX_COUNT:]:
            if row["kind"] == "bundle":
                self._tombstone_bundle(run, owner, row)
            else:
                # Legacy local revision history has no published download links.
                self._delete_snapshot_row(run, files, owner, row)
        return len(rows) > AUTO_SNAPSHOT_MAX_COUNT

    @staticmethod
    def _tombstone_bundle(run, owner, row):
        run(
            """UPDATE snapshots SET tombstone_at = ?
               WHERE owner = ? AND doc_id = ? AND id = ? AND tombstone_at IS NULL""",
            (now_ms(), owner, row["doc_id"], row["id"]),
        )

    def gc_snapshots(self, *, delay_seconds=7200, now=None):
        self.gc_detached_snapshot_objects()
        cutoff = (now if now is not None else now_ms()) - delay_seconds * 1000
        with self.transaction() as run:
            expired = run(
                """SELECT owner, doc_id, id FROM snapshots
                   WHERE tombstone_at <= ? ORDER BY tombstone_at""", (cutoff,),
            ).fetchall()
        deleted = 0
        for item in expired:
            owner = item["owner"]
            with ExitStack() as cleanup:
                files = SnapshotChanges(self.snapshot_store, cleanup)
                with self._snapshot_transaction(owner, before_rollback=files.restore.close) as run:
                    row = run(
                        f"""SELECT {_SNAPSHOT_METADATA} FROM snapshots
                            WHERE owner = ? AND doc_id = ? AND id = ? AND tombstone_at <= ?""",
                        (owner, item["doc_id"], item["id"], cutoff),
                    ).fetchone()
                    if row is None:
                        continue
                    if row["storage_key"] and not row["storage_path"]:
                        key = row["storage_key"]
                        other = run(
                            """SELECT 1 FROM snapshots WHERE storage_backend = ? AND storage_key = ?
                               AND (owner <> ? OR doc_id <> ? OR id <> ?) LIMIT 1""",
                            (row["storage_backend"], key, owner, row["doc_id"], row["id"]),
                        ).fetchone()
                        if other is None:
                            self.snapshot_store.backend(row["storage_backend"]).delete(key)
                    self._delete_snapshot_row(run, files, owner, row)
                    deleted += 1
        return deleted

    def _save_snapshot(self, owner, doc_id, snapshot_id, created_at, payload, *, kind, label="", summary=None,
                       legacy=False, extras=None, response=None, lease=None):
        storage_path = self.snapshot_store.storage_path(owner, snapshot_id)
        backend, storage_key, checksum = "local", None, None
        canvas_private = None
        refs = payload.blob_refs if isinstance(payload, SnapshotPayload) else blob_references(payload)
        if isinstance(extras, dict):
            refs.update(blob_references(extras))
        with ExitStack() as cleanup:
            files = SnapshotChanges(self.snapshot_store, cleanup)
            if kind == "bundle":
                stored = {"state": payload, "extras": extras} if extras else payload
                canvas_private = int(CanvasPrivacy(snapshots=(stored,)).has_private)
                if not canvas_private:
                    with self.transaction(consistent_read=True) as run:
                        canvas_private = int(canvas_privacy(self, run, owner, doc_id).has_private)
                # Files reachable from a public checkpoint stay separate from private checkpoints.
                storage_id = f"private-{uuid4().hex}" if canvas_private else snapshot_id
                if lease:
                    head_cursor = payload["cursor"]
                else:
                    with self.transaction(serializable=True) as run:
                        head = self._sync_head(run)
                        head_cursor = int(payload.get("cursor", head))
                        trigger = run(
                            """SELECT last_safe_cursor FROM snapshot_triggers
                               WHERE doc_id = ? AND ops_namespace = 'personal'""",
                            (snapshot_document(owner, doc_id),),
                        ).fetchone()
                        last = trigger["last_safe_cursor"] if trigger else 0
                        if not 0 <= head_cursor <= head or safe_cursor(run, last, head_cursor) < head_cursor:
                            raise SnapshotConflict("Bundle crosses an uncommitted cursor")
                staged = files.stage(owner, storage_id, stored)
                if self._closed:
                    return None
                with gzip.open(staged[2], "rb") as source:
                    checksum = hashlib.file_digest(source, "sha256").hexdigest()
            with self._snapshot_transaction(owner, before_rollback=files.restore.close) as run:
                if lease:
                    document, token, consumed = lease
                    newer = run(
                        f"SELECT 1 {_BUNDLE_LOOKUP} AND head_cursor > ? LIMIT 1",
                        (owner, doc_id, payload["cursor"]),
                    ).fetchone()
                    if newer:
                        return None
                    updated = run(
                        """UPDATE snapshot_triggers SET last_safe_cursor = ?,
                               ops_since_snapshot = ops_since_snapshot - ?, updated_at = ?
                           WHERE doc_id = ? AND ops_namespace = 'personal' AND locked_by = ?
                             AND locked_until > ? AND last_safe_cursor <= ?""",
                        (head_cursor, consumed, now_ms(), document, token, now_ms(), head_cursor),
                    )
                    if not updated.rowcount:
                        return None
                old = self._select_snapshots(run, owner, doc_id, snapshot_id, include_payload=legacy).fetchone()
                if old is not None:
                    if legacy:
                        if response is not None:
                            return self._write_legacy_snapshot_response(owner, old, response)
                        return self._legacy_snapshot(owner, old)
                    if old["kind"] == "manual" and kind != "manual":
                        raise SnapshotConflict("An automatic snapshot cannot replace a manual snapshot")

                # Files are named per owner. Paths that differ only by case may alias on disk.
                collision = run(
                    """SELECT 1 FROM snapshots WHERE owner = ? AND LOWER(storage_path) = LOWER(?)
                       AND (doc_id <> ? OR id <> ?) LIMIT 1""",
                    (owner, storage_path, doc_id, snapshot_id),
                ).fetchone()
                if collision is not None:
                    raise SnapshotConflict("Snapshot ID is already in use by this account")

                media = self.snapshot_store.media
                if (kind == "bundle" and not canvas_private and media is not None and not extras
                        and (lease or media.backend != "local")):
                    backend, storage_key = self.snapshot_store.put_bundle(owner, doc_id, head_cursor, staged[2])
                    storage_path = None
                if storage_key:
                    byte_size = staged[3]
                elif kind == "bundle":
                    storage_path, byte_size = files.install(*staged)
                    storage_key = storage_path
                elif response is None:
                    stored_payload = {"state": payload, "extras": extras} if extras else payload
                    storage_path, byte_size = files.write(owner, snapshot_id, stored_payload)
                else:
                    storage_path, byte_size = files.write_stream(owner, snapshot_id, payload.write)
                if kind != "bundle":
                    head_cursor = self._sync_head(run)
                if old is not None and old["storage_path"] and old["storage_path"] != storage_path:
                    files.delete(owner, old["storage_path"])
                row = run(
                    f"""INSERT INTO snapshots ({_SNAPSHOT_METADATA}, owner, state, blob_refs_json)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'personal', ?, ?, ?, ?, ?, '{{}}', ?)
                        ON CONFLICT (owner, doc_id, id) DO UPDATE SET
                          created_at = excluded.created_at, kind = excluded.kind, label = excluded.label,
                          storage_path = excluded.storage_path, byte_size = excluded.byte_size,
                          storage_backend = excluded.storage_backend, storage_key = excluded.storage_key,
                          checksum_sha256 = excluded.checksum_sha256, tombstone_at = NULL,
                          summary = excluded.summary, head_cursor = excluded.head_cursor, state = excluded.state,
                          blob_refs_json = excluded.blob_refs_json, canvas_private = excluded.canvas_private
                        RETURNING {_SNAPSHOT_METADATA}""",
                    (doc_id, snapshot_id, created_at, kind, label, storage_path, byte_size,
                     json.dumps(summary) if summary is not None else None, head_cursor,
                     backend, storage_key, checksum, canvas_private, owner, json.dumps(sorted(refs))),
                ).fetchone()
                run("DELETE FROM snapshot_extras WHERE owner = ? AND doc_id = ? AND id = ?",
                    (owner, doc_id, snapshot_id))
                if extras:
                    # Mark the gzip envelope while keeping large legacy extras out of SQL.
                    run("INSERT INTO snapshot_extras VALUES (?, ?, ?, '{}')", (owner, doc_id, snapshot_id))
                pruned = kind != "manual" and self._prune_snapshots(run, files, owner, doc_id)
                if old is not None or pruned:
                    self._reconcile_workspace_blobs_indexed(run, owner, extra_refs={doc_id: refs})
                elif refs:
                    self._record_workspace_refs(run, owner, {doc_id: refs})
        if legacy:
            if response is not None:
                return payload.write_response(response, snapshot_id, created_at)
            return {**(extras or {}), "id": snapshot_id, "createdAt": created_at, "state": payload}
        return self._snapshot_metadata(row)

    def _write_legacy_snapshot_response(self, owner, row, output):
        if row["storage_key"] and not row["storage_path"]:
            raw = self.snapshot_store.read_object(row)
            write_response(output, row["id"], row["created_at"], lambda dst: dst.write(raw))
            return
        if not row["storage_path"]:
            # Pre-migration snapshots already reside in the database as JSON text.
            extras = row["extras"].strip()[1:-1].strip() if row["extras"] else ""
            write_response(
                output, row["id"], row["created_at"], lambda dst: dst.write(row["state"].encode("utf-8")),
                (lambda dst: dst.write(extras.encode("utf-8"))) if extras else None,
            )
            return
        with gzip.open(self.snapshot_store.resolve(owner, row["storage_path"]), "rb") as stored:
            if row["extras"] is None:
                write_response(output, row["id"], row["created_at"], lambda dst: copyfileobj(stored, dst, CHUNK_SIZE))
                return
            with TemporaryFile() as source:
                copyfileobj(stored, source, CHUNK_SIZE)
                source.flush()
                spans = {key: span for key, _, span, _ in json_members(source, envelope=True)}
                extras_start, extras_end = spans["extras"]
                write_response(
                    output, row["id"], row["created_at"], lambda dst: copy_span(source, dst, *spans["state"]),
                    lambda dst: copy_span(source, dst, extras_start + 1, extras_end - 1),
                )

    def put_snapshot_stream(self, owner, doc_id, snapshot_id, created_at, payload, response):
        """Persist validated snapshot JSON spans without decoding the state tree."""
        kind = "auto" if snapshot_id.startswith("auto-") else "manual"
        return self._save_snapshot(
            owner, doc_id, snapshot_id, created_at, payload,
            kind=kind, legacy=True, extras=payload.extras, response=response,
        )

    def put_snapshot(self, owner, doc_id, snapshot_id, created_at, state, extras=None):
        kind = "auto" if snapshot_id.startswith("auto-") else "manual"
        return self._save_snapshot(owner, doc_id, snapshot_id, created_at, state, kind=kind, legacy=True, extras=extras)

    def list_snapshots(self, owner, doc_id):
        with self._snapshot_transaction(owner) as run:
            rows = self._select_snapshots(run, owner, doc_id, include_payload=True).fetchall()
            return [self._legacy_snapshot(owner, row) for row in rows]

    def put_workspace_snapshot(self, owner, doc_id, snapshot_id, created_at, payload, *, kind, label, summary):
        return self._save_snapshot(owner, doc_id, snapshot_id, created_at, payload,
                                   kind=kind, label=label, summary=summary)

    def list_workspace_snapshots(self, owner, doc_id=None, *, include_payload=False):
        if not include_payload:
            with self.transaction() as run:
                return [self._snapshot_metadata(row) for row in self._select_snapshots(run, owner, doc_id)]
        with self._snapshot_transaction(owner) as run:
            rows = self._select_snapshots(run, owner, doc_id, include_payload=True).fetchall()
            return [{**self._snapshot_metadata(row), "payload": self._snapshot_contents(owner, row)[0]} for row in rows]

    def get_workspace_snapshot(self, owner, snapshot_id, doc_id=None):
        validate_snapshot_id(snapshot_id)
        with self._snapshot_transaction(owner) as run:
            row = self._select_snapshots(run, owner, doc_id, snapshot_id, include_payload=True).fetchone()
            if row is None:
                return None
            return {**self._snapshot_metadata(row), "payload": self._snapshot_contents(owner, row)[0]}

    def delete_workspace_snapshot(self, owner, snapshot_id, doc_id=None):
        validate_snapshot_id(snapshot_id)
        with ExitStack() as cleanup:
            files = SnapshotChanges(self.snapshot_store, cleanup)
            with self._snapshot_transaction(owner, before_rollback=files.restore.close) as run:
                row = self._select_snapshots(run, owner, doc_id, snapshot_id).fetchone()
                if row is None:
                    return False
                if row["kind"] == "bundle":
                    self._tombstone_bundle(run, owner, row)
                else:
                    self._delete_snapshot_row(run, files, owner, row)
                self._reconcile_workspace_blobs_indexed(run, owner)
        return True
