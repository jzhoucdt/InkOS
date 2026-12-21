"""Workspace storage accounting, retention, and blob ownership lifecycle."""

from collections import defaultdict
from contextlib import ExitStack, closing, contextmanager
import gzip
import hashlib
import json
import logging
from pathlib import Path
import re
import time

from .snapshot_store import SnapshotChanges, owner_digest, snapshot_document
from .storage import blob_key


TRASH_RETENTION_DAYS = 30
WORKSPACE_COLLECTIONS = frozenset({"documents", "workspaces", "pages"})
_HASH = re.compile(r"[a-fA-F0-9]{64}")
_HASH_FIELDS = frozenset({
    "sha256", "blobSha256", "sourceSha256", "detachedSourceSha256", "originalSourceSha256",
    "pdfSha256", "blobId", "blobHash", "pdfBlobHash", "videoBlobHash", "audioBlobHash",
    "imageSha256", "imageBlobHash", "coverBlobSha256", "blob_sha256", "blob_hash",
})
_HASH_LISTS = frozenset({"batches", "blobHashes", "blob_hashes"})
_REFERENCE_FIELDS = _HASH_FIELDS | _HASH_LISTS
_FIELD_MARKERS = tuple(f'"{field}"' for field in sorted(_REFERENCE_FIELDS))
_FIELD_PATTERNS = tuple(f"%{marker}%" for marker in _FIELD_MARKERS)
_JSON_TOKEN = re.compile(rb'"(?:[^"\\]++|\\.)*+"|[\[\]{}:,]')
_JSON_FIELD = re.compile(rb'"(?:' + b"|".join(field.encode() for field in sorted(_REFERENCE_FIELDS)) + rb')"\s*:')
_ORPHAN = """NOT EXISTS (SELECT 1 FROM blob_owners o WHERE o.sha256 = blobs.sha256)
    AND NOT EXISTS (SELECT 1 FROM blob_uploads u WHERE u.sha256 = blobs.sha256 AND u.expires_at > ?)"""
_TRASH_FIELDS = ("trashedAt", "deletedAt", "trashed_at", "deleted_at")
_WORKSPACE_KINDS = "('documents', 'workspaces', 'pages')"
_PERSONAL_OPERATIONS = "COALESCE(ops_namespace, 'personal') <> 'shared'"
logger = logging.getLogger(__name__)


def _hash(value):
    return value.lower() if isinstance(value, str) and _HASH.fullmatch(value) else None


def may_reference_blob(payload):
    return any(marker in payload for marker in _FIELD_MARKERS)


def blob_references(value):
    """Use known attachment fields, never unrelated text that looks like a hash."""
    result = set()
    pending = [value]
    while pending:
        current = pending.pop()
        if isinstance(current, dict):
            for key, child in current.items():
                if key in _HASH_FIELDS and (digest := _hash(child)):
                    result.add(digest)
                elif key in _HASH_LISTS and isinstance(child, list):
                    result.update(digest for item in child if (digest := _hash(item)))
                if isinstance(child, (dict, list)):
                    pending.append(child)
        elif isinstance(current, list):
            pending.extend(child for child in current if isinstance(child, (dict, list)))
    return result


def serialized_blob_references(data):
    """Scan validated JSON tokens without decoding vector ink or constructing a snapshot tree."""
    if not _JSON_FIELD.search(data) and data.find(b"\\u") < 0:
        return set()
    result = set()
    fields = {json.dumps(field).encode(): field for field in _REFERENCE_FIELDS}
    previous = field = None
    stack = []
    for match in _JSON_TOKEN.finditer(data):
        if match.end() - match.start() > 386:
            previous = field = None
            continue
        token = match.group()
        if token == b":":
            field = fields.get(previous)
            if field is None and previous and b"\\" in previous:
                decoded = json.loads(previous)
                field = decoded if decoded in _REFERENCE_FIELDS else None
        elif token in (b"[", b"{"):
            stack.append(token == b"[" and field in _HASH_LISTS)
            field = None
        elif token in (b"]", b"}"):
            stack.pop()
            field = None
        elif token.startswith(b'"') and (field in _HASH_FIELDS or (stack and stack[-1])):
            if len(token) <= 386 and (digest := _hash(json.loads(token))):
                result.add(digest)
            field = None
        previous = token if token.startswith(b'"') and len(token) <= 160 else None
    return result


def _trash_timestamp(value):
    for key in _TRASH_FIELDS:
        timestamp = value.get(key)
        if type(timestamp) is int and timestamp >= 0:
            return timestamp // 1000 if timestamp >= 1_000_000_000_000 else timestamp
    return None


def _parent_id(value):
    for key in ("parentWorkspaceId", "workspaceId", "documentId", "docId"):
        if isinstance(parent := value.get(key), str) and parent != value.get("id"):
            return parent
    return None


def _resource_document_ids(value):
    embedded = value.get("workspace")
    if not isinstance(embedded, dict):
        embedded = value
    resources = embedded.get("resources")
    if isinstance(resources, list):
        for resource in resources:
            if isinstance(resource, dict) and isinstance(child := resource.get("docId"), str):
                yield child


class WorkspaceInventory:
    def __init__(self, records):
        self.records = records
        self.parents = {}
        self.workspaces = {}
        self.references = defaultdict(set)
        self.indexed_workspaces = set()
        for (collection, entity_id), value in records.items():
            parent = _parent_id(value)
            if parent and collection != "workspaces":
                self.parents[entity_id] = parent
            for child in _resource_document_ids(value):
                if child != entity_id:
                    self.parents.setdefault(child, entity_id)
        for (collection, entity_id), value in records.items():
            root = self.root(entity_id)
            if collection != "pages" or root != entity_id:
                self.workspaces.setdefault(root, {})
            if root == entity_id and collection != "pages":
                self.workspaces[root] = {**self.workspaces[root], **value}
            self.references[root].update(blob_references(value))

    def root(self, entity_id):
        visited = set()
        while entity_id in self.parents and entity_id not in visited:
            visited.add(entity_id)
            entity_id = self.parents[entity_id]
        return entity_id

    def include(self, document_id, refs):
        if isinstance(document_id, str) and document_id:
            root = self.root(document_id)
            self.workspaces.setdefault(root, {})
            self.references[root].update(refs)

    def members(self, workspaces):
        return {*workspaces, *(entity_id for entity_id in self.parents if self.root(entity_id) in workspaces)}

    def trashed(self):
        return {workspace: stamp for workspace, value in self.workspaces.items()
                if (stamp := _trash_timestamp(value)) is not None}


class CloudStorageDatabaseMixin:
    def _migrate_cloud_storage(self, run):
        run("CREATE INDEX IF NOT EXISTS blob_owners_owner_idx ON blob_owners(owner)")
        run("CREATE INDEX IF NOT EXISTS blob_owners_sha256_idx ON blob_owners(sha256)")
        run("CREATE INDEX IF NOT EXISTS blobs_unreferenced_since_idx ON blobs(unreferenced_since)")
        run("""CREATE TABLE IF NOT EXISTS workspace_blobs (
                   owner TEXT NOT NULL, workspace_id TEXT NOT NULL, sha256 TEXT NOT NULL,
                   size_bytes BIGINT NOT NULL DEFAULT 0, created_at BIGINT NOT NULL DEFAULT 0,
                   PRIMARY KEY (owner, workspace_id, sha256)
               )""")
        run("CREATE INDEX IF NOT EXISTS workspace_blobs_owner_workspace ON workspace_blobs(owner, workspace_id)")
        run("CREATE INDEX IF NOT EXISTS workspace_blobs_owner_sha256 ON workspace_blobs(owner, sha256)")
        run("""CREATE TABLE IF NOT EXISTS user_preferences (
                   owner TEXT PRIMARY KEY, prefs_json TEXT NOT NULL DEFAULT '{}',
                   updated_at BIGINT NOT NULL DEFAULT 0
               )""")
        # Cursor continuity is required by the snapshot checkpoint builder.
        run("CREATE TABLE IF NOT EXISTS retired_operation_cursors (cursor BIGINT PRIMARY KEY)")
        run("""CREATE TABLE IF NOT EXISTS detached_snapshot_objects (
                   storage_backend TEXT NOT NULL, storage_key TEXT NOT NULL,
                   PRIMARY KEY (storage_backend, storage_key)
               )""")
        document = self._operation_field("documentId")
        workspace = self._operation_field("workspaceId")
        collection = self._operation_field("collection")
        entity = self._operation_field("entityId")
        run(f"""CREATE INDEX IF NOT EXISTS operations_purge_document
                ON operations(owner, ({document}), cursor) WHERE {_PERSONAL_OPERATIONS}""")
        run(f"""CREATE INDEX IF NOT EXISTS operations_purge_workspace
                ON operations(owner, ({workspace}), cursor)
                WHERE {_PERSONAL_OPERATIONS} AND {workspace} IS NOT NULL""")
        run(f"""CREATE INDEX IF NOT EXISTS operations_purge_entity
                ON operations(owner, ({collection}), ({entity}), cursor)
                WHERE {_PERSONAL_OPERATIONS} AND {collection} IN {_WORKSPACE_KINDS}""")
        head = f"(COALESCE(ops_namespace, 'personal')), (COALESCE(namespace_id, owner)), ({collection}), ({entity})"
        timestamp = self._operation_timestamp()
        run(f"CREATE INDEX IF NOT EXISTS operations_retire_head ON operations({head}, cursor)")
        run(f"""CREATE INDEX IF NOT EXISTS operations_retire_winner
                ON operations({head}, ({timestamp}) DESC, op_id DESC, cursor)""")
        run("CREATE INDEX IF NOT EXISTS entity_heads_latest_cursor ON entity_heads(latest_cursor)")
        run("CREATE INDEX IF NOT EXISTS entity_heads_winner_cursor ON entity_heads(winner_cursor)")
        trash_date = self._trash_metadata_timestamp()
        run(f"""CREATE INDEX IF NOT EXISTS metadata_trash_date
                ON metadata(({trash_date}), owner)
                WHERE kind IN {_WORKSPACE_KINDS} AND ({trash_date}) IS NOT NULL""")

    def _trash_metadata_timestamp(self):
        values = []
        for key in _TRASH_FIELDS:
            value = self._operation_field(key)
            if self.postgres:
                values.append(f"CASE WHEN {value} ~ '^[0-9]+$' AND jsonb_typeof(payload::jsonb->'{key}') = 'number' "
                              f"THEN CAST({value} AS numeric) END")
            else:
                values.append(f"CASE WHEN json_type(payload, '$.{key}') = 'integer' AND {value} >= 0 THEN {value} END")
        date = f"COALESCE({', '.join(values)})"
        seconds = f"trunc(({date}) / 1000)" if self.postgres else f"({date}) / 1000"
        return f"CASE WHEN ({date}) >= 1000000000000 THEN {seconds} ELSE ({date}) END"

    def _backfill_cloud_workspace_metadata(self, run):
        migration = "cloud_workspace_metadata_v1"
        if run("SELECT 1 FROM schema_migrations WHERE name = ?", (migration,)).fetchone():
            return
        # Older imports may only have operation heads. Project the missing
        # winners once so retention never needs to query the historical log.
        with closing(run(f"""SELECT h.namespace_id AS owner, o.payload FROM entity_heads h
                            JOIN operations o ON o.cursor = h.winner_cursor
                            WHERE h.namespace = 'personal' AND h.collection IN {_WORKSPACE_KINDS}
                            AND NOT EXISTS (SELECT 1 FROM metadata m WHERE m.owner = h.namespace_id
                                AND m.kind = h.collection AND m.id = h.entity_id)""", stream=True)) as rows:
            for row in rows:
                self._record_metadata(run, row["owner"], json.loads(row["payload"]))
        run("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)", (migration, int(time.time())))

    def _cloud_lock(self, run, namespace, key):
        if self.postgres:
            lock = hashlib.sha256(f"inkos:{namespace}:{key}".encode()).digest()[:8]
            run("SELECT pg_advisory_xact_lock(?)", (int.from_bytes(lock, "big", signed=True),))

    @contextmanager
    def blob_write(self, owner, sha256):
        """Serialize quota checks and publishing against writes by this owner and per-hash GC."""
        current = getattr(self._blob_transaction, "run", None)
        if current is not None:
            if self._blob_transaction.key != (owner, sha256):
                raise RuntimeError("Cannot write another blob inside a blob transaction")
            yield current
            return
        with self.transaction(write=True) as run:
            self._cloud_lock(run, "owner-media", owner)
            self._cloud_lock(run, "blob", sha256)
            self._blob_transaction.run = run
            self._blob_transaction.key = (owner, sha256)
            try:
                yield run
            finally:
                del self._blob_transaction.run
                del self._blob_transaction.key

    def finish_blob_upload(self, owner, session_id):
        with self.transaction(write=True) as run:
            self._cloud_lock(run, "owner-media", owner)
            return bool(run("DELETE FROM blob_uploads WHERE owner = ? AND session_id = ?",
                            (owner, session_id)).rowcount)

    def refresh_blob_upload(self, owner, session_id, expires_at):
        with self.transaction(write=True) as run:
            self._cloud_lock(run, "owner-media", owner)
            row = run("SELECT sha256 FROM blob_uploads WHERE owner = ? AND session_id = ?",
                      (owner, session_id)).fetchone()
            if row is None:
                return False
            self._cloud_lock(run, "blob", row["sha256"])
            return bool(run("UPDATE blob_uploads SET expires_at = ? WHERE owner = ? AND session_id = ?",
                            (int(expires_at), owner, session_id)).rowcount)

    def _ids(self, values):
        values = sorted(values)
        if self.postgres:
            return "SELECT unnest(CAST(? AS text[]))", values
        return "SELECT value FROM json_each(?)", json.dumps(values)

    def _backfill_sizes(self, run, ids, args, blob_dir, *, persist=True):
        root = Path(blob_dir or self.blob_dir) if blob_dir or self.blob_dir else None
        missing = run(f"""SELECT b.sha256, length(c.contents) AS contents_size
                          FROM blobs b LEFT JOIN blob_contents c ON c.sha256 = b.sha256
                          WHERE b.size IS NULL AND EXISTS (SELECT 1 FROM blob_owners o
                          WHERE o.owner IN ({ids}) AND o.sha256 = b.sha256) ORDER BY b.sha256""", (args,))
        fallback = {}
        for row in missing.fetchall():
            digest = row["sha256"]
            size = row["contents_size"]
            if size is None and root is not None and _hash(digest) == digest:
                for path in (root / digest, root / blob_key(digest)):
                    try:
                        size = path.stat().st_size
                        break
                    except FileNotFoundError:
                        continue
            if size is not None:
                fallback[digest] = size
        # Quota checks already hold a per-digest lock. Persist other digests' sizes
        # outside those checks to avoid taking unrelated row locks while publishing.
        if persist and not getattr(self._blob_transaction, "run", None):
            for digest, size in fallback.items():
                run("UPDATE blobs SET size = ? WHERE sha256 = ? AND size IS NULL", (size, digest))
        return fallback

    def _sizes(self, run, owners, blob_dir=None, *, persist=True):
        """Return exact distinct owned sizes, resolving legacy contents and local files lazily."""
        ids, args = self._ids(owners)
        fallback = self._backfill_sizes(run, ids, args, blob_dir, persist=persist)
        rows = run(f"""SELECT b.sha256, b.size FROM blobs b WHERE EXISTS (
                          SELECT 1 FROM blob_owners o WHERE o.owner IN ({ids}) AND o.sha256 = b.sha256
                       )""", (args,))
        return {row["sha256"]: row["size"] if row["size"] is not None else fallback.get(row["sha256"], 0)
                for row in rows}

    def owner_used_bytes(self, owner, *, blob_dir=None):
        with self.transaction(write=True) as run:
            ids, args = self._ids((owner,))
            fallback = self._backfill_sizes(run, ids, args, blob_dir)
            if fallback and getattr(self._blob_transaction, "run", None):
                rows = run("""SELECT b.sha256, b.size FROM blob_owners o JOIN blobs b ON b.sha256 = o.sha256
                              WHERE o.owner = ?""", (owner,))
                return sum(item["size"] if item["size"] is not None else fallback.get(item["sha256"], 0)
                           for item in rows)
            row = run("""SELECT COALESCE(SUM(COALESCE(b.size, 0)), 0) AS size
                         FROM blob_owners o JOIN blobs b ON b.sha256 = o.sha256 WHERE o.owner = ?""",
                      (owner,)).fetchone()
            return int(row["size"])

    @staticmethod
    def owner_keys(user_id):
        raw = user_id.removeprefix("dailyos:")
        return raw, f"dailyos:{raw}"

    @staticmethod
    def _owned_share_workspaces(run, owner):
        rows = run("""SELECT workspace_id AS id FROM workspace_shares WHERE owner = ?
                      UNION SELECT n.res_id AS id FROM acl_nodes n JOIN acl_entries e ON e.node_id = n.id
                      WHERE n.res_kind = 'workspace' AND e.role = 'owner' AND e.principal_kind = 'user'
                      AND e.principal_id = ?""", (owner, owner))
        return {row["id"] for row in rows}

    @staticmethod
    def _workspace_metadata(run, owner):
        return {(row["kind"], row["id"]): json.loads(row["payload"]) for row in run(
            "SELECT kind, id, payload FROM metadata WHERE owner = ? AND kind IN ('documents', 'workspaces', 'pages')",
            (owner,),
        )}

    def _membership_changed(self, run, owner, document_id, previous, current):
        prior_members = set(_resource_document_ids(previous or {}))
        current_members = set(_resource_document_ids(current))
        if previous is not None and (prior_members != current_members or _parent_id(previous) != _parent_id(current)):
            return True
        added = current_members - prior_members
        if previous is None and _parent_id(current):
            added.add(document_id)
        if not added:
            return False
        ids, args = self._ids(added)
        return run(f"SELECT 1 FROM workspace_blobs WHERE owner = ? AND workspace_id IN ({ids}) LIMIT 1",
                   (owner, args)).fetchone() is not None

    @staticmethod
    def _upsert_workspace_refs(run, owner, workspace_id, refs, now):
        for digest in sorted(refs):
            run("""INSERT INTO workspace_blobs (owner, workspace_id, sha256, size_bytes, created_at)
                   VALUES (?, ?, ?, COALESCE((SELECT size FROM blobs WHERE sha256 = ?), 0), ?)
                   ON CONFLICT (owner, workspace_id, sha256) DO UPDATE SET size_bytes = excluded.size_bytes
                   WHERE workspace_blobs.size_bytes <> excluded.size_bytes""", (owner, workspace_id, digest, digest, now))

    def _record_workspace_refs(self, run, owner, targets):
        inventory = WorkspaceInventory(self._workspace_metadata(run, owner))
        now = int(time.time())
        for target, refs in sorted(targets.items()):
            self._upsert_workspace_refs(run, owner, inventory.root(target), refs, now)

    def _snapshot_refs(self, run, owner, row, *, persist=True):
        if row["blob_refs_json"] is not None:
            return json.loads(row["blob_refs_json"])
        try:
            if row["storage_path"]:
                with gzip.open(self.snapshot_store.resolve(owner, row["storage_path"]), "rb") as source:
                    refs = serialized_blob_references(source.read())
            elif row["storage_key"]:
                refs = serialized_blob_references(self.snapshot_store.read_object(row))
            else:
                refs = blob_references(json.loads(row["state"]))
                if row["extras"] is not None:
                    refs.update(blob_references(json.loads(row["extras"])))
        except FileNotFoundError:
            # The legacy inline payload may remain after a local file was moved.
            refs = blob_references(json.loads(row["state"]))
        stored = sorted(refs)
        if persist:
            run("""UPDATE snapshots SET blob_refs_json = ? WHERE owner = ? AND doc_id = ? AND id = ?""",
                (json.dumps(stored), owner, row["doc_id"], row["id"]))
        return stored

    def _read_workspace_inventory(self, run, owner, *, persist_missing_refs=False):
        """Read workspace references from indexed metadata, workspace_blobs, and snapshots without scanning operations."""
        inventory = WorkspaceInventory(self._workspace_metadata(run, owner))
        for row in run("SELECT workspace_id, sha256 FROM workspace_blobs WHERE owner = ?", (owner,)):
            inventory.include(row["workspace_id"], (row["sha256"],))
            inventory.indexed_workspaces.add(inventory.root(row["workspace_id"]))
        for row in run(
            """SELECT doc_id, blob_refs_json FROM snapshots
               WHERE owner = ? AND tombstone_at IS NULL AND blob_refs_json IS NOT NULL""",
            (owner,),
        ):
            inventory.include(row["doc_id"], json.loads(row["blob_refs_json"]))
        missing = run(
            """SELECT s.id, s.doc_id, s.state, s.storage_path, s.storage_key, s.storage_backend,
                      s.checksum_sha256, s.blob_refs_json, e.payload AS extras
               FROM snapshots s LEFT JOIN snapshot_extras e USING (owner, doc_id, id)
               WHERE s.owner = ? AND s.tombstone_at IS NULL AND s.blob_refs_json IS NULL""",
            (owner,),
        ).fetchall()
        for row in missing:
            inventory.include(row["doc_id"], self._snapshot_refs(run, owner, row, persist=persist_missing_refs))
        return inventory

    def _workspace_inventory(self, run, owner):
        metadata = self._workspace_metadata(run, owner)
        collection = self._operation_field("collection")
        shared_workspaces = self._owned_share_workspaces(run, owner)
        shared, shared_args = self._ids(shared_workspaces)
        conditions = " OR ".join("payload LIKE ?" for _ in _FIELD_PATTERNS)
        stream = {"stream": True} if getattr(run, "supports_streaming", False) else {}
        rows = run(f"""SELECT payload, ops_namespace, namespace_id FROM operations
                       WHERE (owner = ? OR (ops_namespace = 'shared' AND namespace_id IN ({shared})))
                       AND ({collection} IN ('documents', 'workspaces', 'pages') OR {conditions})
                       ORDER BY cursor""", (owner, shared_args, *_FIELD_PATTERNS), **stream)
        ops = []
        records = {}
        try:
            for row in rows:
                op = json.loads(row["payload"])
                value = op.get("value")
                if row["ops_namespace"] == "shared" and row["namespace_id"] not in shared_workspaces:
                    continue
                if op["collection"] in WORKSPACE_COLLECTIONS:
                    key = (op["collection"], op["entityId"])
                    version = (op["timestamp"], op["opId"])
                    previous = records.get(key)
                    if previous is None or version > previous[0]:
                        record = dict(value) if isinstance(value, dict) else {"deleted": True}
                        if previous is not None and (value is None or record.get("deleted") is True):
                            if parent := _parent_id(previous[1]):
                                record.setdefault("parentWorkspaceId", parent)
                        record["id"] = op["entityId"]
                        records[key] = (version, record)
                if value and (refs := blob_references(value)):
                    target = op.get("workspaceId") or op.get("documentId")
                    if op["collection"] in WORKSPACE_COLLECTIONS:
                        target = op["entityId"]
                    if row["ops_namespace"] == "shared":
                        target = row["namespace_id"]
                    ops.append((target, refs))
        finally:
            rows.close()
        inventory = WorkspaceInventory({**{key: item[1] for key, item in records.items()}, **metadata})
        for target, refs in ops:
            inventory.include(target, refs)
        rows = run("""SELECT s.id, s.doc_id, s.state, s.storage_path, s.storage_key, s.storage_backend,
                             s.checksum_sha256, s.blob_refs_json, e.payload AS extras
                      FROM snapshots s LEFT JOIN snapshot_extras e USING (owner, doc_id, id)
                      WHERE s.owner = ? AND s.tombstone_at IS NULL""", (owner,)).fetchall()
        for row in rows:
            inventory.include(row["doc_id"], self._snapshot_refs(run, owner, row))
        return inventory

    def _reconcile_workspace_blobs(self, run, owner):
        inventory = self._workspace_inventory(run, owner)
        old = {(row["workspace_id"], row["sha256"]) for row in run(
            "SELECT workspace_id, sha256 FROM workspace_blobs WHERE owner = ?", (owner,),
        )}
        new = {(workspace_id, digest) for workspace_id, refs in inventory.references.items() for digest in refs}
        now = int(time.time())
        for workspace_id, digest in sorted(old - new):
            run("DELETE FROM workspace_blobs WHERE owner = ? AND workspace_id = ? AND sha256 = ?",
                (owner, workspace_id, digest))
        for workspace_id, refs in sorted(inventory.references.items()):
            self._upsert_workspace_refs(run, owner, workspace_id, refs, now)
        return inventory

    def _reconcile_workspace_blobs_indexed(self, run, owner, *, extra_refs=None):
        """Re-root the blob index using metadata, its existing rows, and snapshots only."""
        inventory = self._read_workspace_inventory(run, owner)
        for target, refs in (extra_refs or {}).items():
            inventory.include(target, refs)
        run("DELETE FROM workspace_blobs WHERE owner = ?", (owner,))
        now = int(time.time())
        for workspace_id, refs in sorted(inventory.references.items()):
            self._upsert_workspace_refs(run, owner, workspace_id, refs, now)
        return inventory

    @contextmanager
    def _cloud_workspace_write(self, owners, *, before_rollback=None, lock_media=False):
        with self.transaction(write=True, before_rollback=before_rollback) as run:
            self._lock_workspace_state(run)
            for owner in sorted(owners):
                if lock_media:
                    self._cloud_lock(run, "owner-media", owner)
                self._lock_snapshot_owner(run, owner, shared=False)
            yield run

    def reconcile_workspace_blobs(self, owner):
        with self._cloud_workspace_write((owner,)) as run:
            self._reconcile_workspace_blobs(run, owner)

    @staticmethod
    def _trash_bytes(workspaces, sizes):
        trash = {digest for inventory in workspaces for workspace_id in inventory.trashed()
                 for digest in inventory.references[workspace_id]}
        return sum(sizes.get(digest, 0) for digest in trash)

    def owner_storage_summary(self, owner, *, blob_dir=None):
        with self.transaction() as run:
            sizes = self._sizes(run, (owner,), blob_dir, persist=False)
            inventory = self._read_workspace_inventory(run, owner)
        trashed = inventory.trashed()
        workspaces = []
        for workspace_id, value in inventory.workspaces.items():
            if value.get("deleted") is True and workspace_id not in trashed:
                continue
            hashes = inventory.references[workspace_id] & sizes.keys()
            trashed_at = trashed.get(workspace_id)
            workspaces.append({"workspace_id": workspace_id, "title": value.get("title") or workspace_id,
                               "bytes": sum(sizes[digest] for digest in hashes), "blob_count": len(hashes),
                               "trashed_at": trashed_at, "expires_at": None if trashed_at is None else
                               trashed_at + TRASH_RETENTION_DAYS * 86400})
        return {"inkos_used_bytes": sum(sizes.values()), "trash_bytes": self._trash_bytes((inventory,), sizes),
                "workspaces": sorted(workspaces, key=lambda item: (-item["bytes"], item["workspace_id"]))}

    def internal_storage_usage(self, user_id, *, blob_dir=None):
        owners = self.owner_keys(user_id)
        with self.transaction() as run:
            sizes = self._sizes(run, owners, blob_dir, persist=False)
            inventories = [self._read_workspace_inventory(run, owner) for owner in owners]
        return {"inkos_used_bytes": sum(sizes.values()), "trash_bytes": self._trash_bytes(inventories, sizes)}

    def get_preferences(self, owner):
        with self.transaction() as run:
            row = run("SELECT prefs_json FROM user_preferences WHERE owner = ?", (owner,)).fetchone()
        return json.loads(row["prefs_json"]) if row else {}

    def patch_preferences(self, owner, patch):
        with self.transaction(write=True) as run:
            self._cloud_lock(run, "owner-media", owner)
            row = run("SELECT prefs_json FROM user_preferences WHERE owner = ?", (owner,)).fetchone()
            preferences = {**(json.loads(row["prefs_json"]) if row else {}), **patch}
            run("""INSERT INTO user_preferences (owner, prefs_json, updated_at) VALUES (?, ?, ?)
                   ON CONFLICT (owner) DO UPDATE SET prefs_json = excluded.prefs_json, updated_at = excluded.updated_at""",
                (owner, json.dumps(preferences), int(time.time())))
            return preferences

    def sync_blob_orphans(self, now):
        with self.transaction(write=True) as run:
            rescued = run("""UPDATE blobs SET unreferenced_since = NULL WHERE unreferenced_since IS NOT NULL
                             AND EXISTS (SELECT 1 FROM blob_owners o WHERE o.sha256 = blobs.sha256)""").rowcount
            marked = run(f"UPDATE blobs SET unreferenced_since = ? WHERE unreferenced_since IS NULL AND {_ORPHAN}",
                         (now, now)).rowcount
        return {"marked_unreferenced": marked, "rescued": rescued}

    def orphan_blob_candidates(self, now, cutoff):
        with self.transaction() as run:
            return [row["sha256"] for row in run(
                f"SELECT sha256 FROM blobs WHERE unreferenced_since <= ? AND {_ORPHAN} ORDER BY sha256",
                (cutoff, now),
            )]

    def delete_orphan_blob(self, sha256, now, cutoff, delete_physical):
        with self.transaction(write=True) as run:
            self._cloud_lock(run, "blob", sha256)
            row = run(f"""SELECT storage_backend, storage_key FROM blobs
                          WHERE sha256 = ? AND unreferenced_since <= ? AND {_ORPHAN}""",
                      (sha256, cutoff, now)).fetchone()
            if row is None:
                return False
            delete_physical(sha256, row["storage_backend"], row["storage_key"])
            run("""DELETE FROM blob_contents WHERE sha256 = ?
                   AND NOT EXISTS (SELECT 1 FROM blob_owners WHERE sha256 = ?)""", (sha256, sha256))
            return bool(run(f"DELETE FROM blobs WHERE sha256 = ? AND {_ORPHAN}", (sha256, now)).rowcount)

    def _retire_operations(self, run, predicate, args, *, collect_blob_refs=False):
        """Keep removed cursor positions visible only to the continuity verifier."""
        cursors = f"SELECT o.cursor FROM operations o WHERE {predicate}"
        heads = run(f"""SELECT namespace, namespace_id, collection, entity_id FROM entity_heads
                        WHERE latest_cursor IN ({cursors})
                        UNION SELECT namespace, namespace_id, collection, entity_id FROM entity_heads
                        WHERE winner_cursor IN ({cursors})""", (*args, *args)).fetchall()
        run(f"""INSERT INTO retired_operation_cursors (cursor) {cursors} ON CONFLICT (cursor) DO NOTHING""", args)
        # A legacy workspace may have no blob projection. Recover references only
        # from the exact rows already being removed, without replaying its history.
        delete = f"DELETE FROM operations AS o WHERE {predicate}"
        refs = set()
        if collect_blob_refs:
            conditions = " OR ".join("payload LIKE ?" for _ in _FIELD_PATTERNS)
            with closing(run(f"{delete} RETURNING CASE WHEN {conditions} THEN payload END AS payload",
                             (*args, *_FIELD_PATTERNS))) as deleted:
                for row in deleted:
                    if row["payload"] is not None:
                        refs.update(blob_references(json.loads(row["payload"]).get("value")))
        else:
            run(delete, args)
        collection = self._operation_field("collection")
        entity = self._operation_field("entityId")
        timestamp = self._operation_timestamp()
        history = f"""FROM operations WHERE COALESCE(ops_namespace, 'personal') = ? AND COALESCE(namespace_id, owner) = ?
                      AND {collection} = ? AND {entity} = ?"""
        head_key = "namespace = ? AND namespace_id = ? AND collection = ? AND entity_id = ?"
        for head in heads:
            key = (head["namespace"], head["namespace_id"], head["collection"], head["entity_id"])
            latest = run(f"SELECT cursor {history} ORDER BY cursor DESC LIMIT 1", key).fetchone()
            if latest is None:
                run(f"DELETE FROM entity_heads WHERE {head_key}", key)
                continue
            winner = run(f"""SELECT cursor, {timestamp} AS timestamp, op_id {history}
                             ORDER BY {timestamp} DESC, op_id DESC, cursor LIMIT 1""", key).fetchone()
            run(f"""UPDATE entity_heads SET latest_cursor = ?, winner_cursor = ?, timestamp = ?, op_id = ?
                    WHERE {head_key}""", (latest["cursor"], winner["cursor"], winner["timestamp"], winner["op_id"], *key))
        return refs

    def _discard_snapshots(self, run, files, owner, members=None):
        query = "SELECT doc_id, id, storage_path, storage_backend, storage_key FROM snapshots WHERE owner = ?"
        args = [owner]
        if members is not None:
            ids, identifiers = self._ids(members)
            query += f" AND doc_id IN ({ids})"
            args.append(identifiers)
        for row in run(query, args).fetchall():
            if row["storage_key"] and not row["storage_path"]:
                run("""INSERT INTO detached_snapshot_objects (storage_backend, storage_key) VALUES (?, ?)
                       ON CONFLICT (storage_backend, storage_key) DO NOTHING""",
                    (row["storage_backend"], row["storage_key"]))
            self._delete_snapshot_row(run, files, owner, row)
        extras = "DELETE FROM snapshot_extras WHERE owner = ?"
        if members is not None:
            extras += f" AND doc_id IN ({ids})"
        run(extras, args)

    def gc_detached_snapshot_objects(self):
        """Retry deleting detached objects after the snapshot transaction has committed."""
        with self.transaction() as run:
            objects = run("SELECT storage_backend, storage_key FROM detached_snapshot_objects").fetchall()
        for row in objects:
            key = (row["storage_backend"], row["storage_key"])
            with self.transaction(write=True) as run:
                self._lock_workspace_state(run)
                pending = run("SELECT 1 FROM detached_snapshot_objects WHERE storage_backend = ? AND storage_key = ?",
                              key).fetchone()
                if pending is None:
                    continue
                try:
                    if key[0] == 'legacy-local':
                        owner, path = json.loads(key[1])
                        if not run('SELECT 1 FROM snapshots WHERE owner = ? AND storage_path = ? LIMIT 1',
                                   (owner, path)).fetchone():
                            self.snapshot_store.resolve(owner, path).unlink(missing_ok=True)
                    elif not run("SELECT 1 FROM snapshots WHERE storage_backend = ? AND storage_key = ? LIMIT 1",
                                 key).fetchone():
                        self.snapshot_store.backend(key[0]).delete(key[1])
                except Exception:
                    logger.warning("Could not delete detached snapshot using %s storage", key[0])
                    continue
                run("DELETE FROM detached_snapshot_objects WHERE storage_backend = ? AND storage_key = ?", key)

    def _mark_released(self, run, digests, now):
        if not digests:
            return 0
        ids, args = self._ids(digests)
        return run(f"""UPDATE blobs SET unreferenced_since = ? WHERE sha256 IN ({ids})
                       AND unreferenced_since IS NULL AND {_ORPHAN}""", (now, args, now)).rowcount

    def _personal_workspace_cursors(self, owner, members, workspaces):
        member_ids, member_args = self._ids(members)
        workspace_ids, workspace_args = self._ids(workspaces)
        document = self._operation_field("documentId")
        entity = self._operation_field("entityId")
        collection = self._operation_field("collection")
        workspace = self._operation_field("workspaceId")
        return f"""SELECT cursor FROM operations WHERE owner = ? AND {_PERSONAL_OPERATIONS}
                       AND {document} IN ({member_ids})
                   UNION SELECT cursor FROM operations WHERE owner = ? AND {_PERSONAL_OPERATIONS}
                       AND {workspace} IS NOT NULL AND {workspace} IN ({workspace_ids})
                   UNION SELECT cursor FROM operations WHERE owner = ? AND {_PERSONAL_OPERATIONS}
                       AND {collection} IN {_WORKSPACE_KINDS} AND {entity} IN ({member_ids})""", (
            owner, member_args, owner, workspace_args, owner, member_args,
        )

    def _remove_workspaces(self, run, files, owner, inventory, workspaces, now, *, owner_has_blobs):
        if not workspaces:
            return (), 0
        members = inventory.members(workspaces)
        shared = self._owned_share_workspaces(run, owner) & workspaces
        for workspace_id in sorted(shared):
            self.detach_link_drafts(owner, workspace_id, 'share_revoked', run=run, include_members=True, rewrite=False)
            self._close_workspace_policy(run, owner, workspace_id)
        member_ids, member_args = self._ids(members)
        workspace_ids, workspace_args = self._ids(workspaces)
        shared_ids, shared_args = self._ids(shared)
        personal, personal_args = self._personal_workspace_cursors(owner, members, workspaces)
        run(f"DELETE FROM entity_heads WHERE namespace = 'shared' AND namespace_id IN ({shared_ids})", (shared_args,))
        refs = self._retire_operations(run, f"""o.cursor IN (
            {personal}
            UNION SELECT cursor FROM operations WHERE ops_namespace = 'shared' AND namespace_id IN ({shared_ids})
        )""", (*personal_args, shared_args),
            collect_blob_refs=owner_has_blobs and bool(workspaces - inventory.indexed_workspaces))
        run(f"""DELETE FROM metadata WHERE owner = ? AND id IN ({member_ids})
                 AND kind IN ('documents', 'workspaces', 'pages')""", (owner, member_args))
        self._discard_snapshots(run, files, owner, members)
        run(f'DELETE FROM workspace_private_canvas WHERE owner = ? AND document_id IN ({member_ids})',
            (owner, member_args))
        trigger_ids, trigger_args = self._ids(snapshot_document(owner, doc_id) for doc_id in members)
        run(f"DELETE FROM snapshot_triggers WHERE doc_id IN ({trigger_ids})", (trigger_args,))
        run(f"""UPDATE workspace_shares SET revoked_at = ?, updated_at = ? WHERE owner = ?
                 AND workspace_id IN ({workspace_ids}) AND revoked_at IS NULL""", (now, now, owner, workspace_args))
        run(f"DELETE FROM workspace_blobs WHERE owner = ? AND workspace_id IN ({workspace_ids})",
            (owner, workspace_args))
        candidates = refs.union(*(inventory.references[workspace_id] for workspace_id in workspaces))
        for workspace_id in inventory.workspaces.keys() - workspaces:
            candidates.difference_update(inventory.references[workspace_id])
        if not candidates:
            return (), 0
        digest_ids, digest_args = self._ids(candidates)
        digests = [row["sha256"] for row in run(f"""SELECT o.sha256 FROM blob_owners o WHERE o.owner = ?
                    AND o.sha256 IN ({digest_ids}) AND NOT EXISTS (SELECT 1 FROM workspace_blobs w
                    WHERE w.owner = o.owner AND w.sha256 = o.sha256) ORDER BY o.sha256""", (owner, digest_args))]
        for digest in digests:
            self._cloud_lock(run, "blob", digest)
        digest_ids, digest_args = self._ids(digests)
        run(f"DELETE FROM blob_owners WHERE owner = ? AND sha256 IN ({digest_ids})", (owner, digest_args))
        return digests, self._mark_released(run, digests, now)

    def _remove_from_owner(self, owner, choose_workspaces, *, blob_dir=None, now=None):
        now = int(time.time()) if now is None else now
        with self._documents_lock, ExitStack() as cleanup:
            files = SnapshotChanges(self.snapshot_store, cleanup)
            with self._cloud_workspace_write((owner,), before_rollback=files.restore.close, lock_media=True) as run:
                before = self._sizes(run, (owner,), blob_dir, persist=False)
                inventory = self._read_workspace_inventory(run, owner, persist_missing_refs=True)
                selected = choose_workspaces(inventory)
                released, marked = self._remove_workspaces(run, files, owner, inventory, selected, now,
                                                           owner_has_blobs=bool(before))
            if selected:
                self._documents_versions[owner] = self._documents_versions.get(owner, 0) + 1
        if selected:
            self.gc_detached_snapshot_objects()
        freed = sum(before.pop(digest, 0) for digest in released)
        trash = {digest for workspace_id in inventory.trashed().keys() - selected
                 for digest in inventory.references[workspace_id]}
        return {"ids": sorted(selected), "freed_bytes": freed,
                "inkos_used_bytes": sum(before.values()), "trash_bytes": sum(before.get(digest, 0) for digest in trash),
                "freed_blob_owners": len(released), "marked_unreferenced": marked}

    def evict_workspace(self, owner, workspace_id, *, blob_dir=None, now=None):
        stats = self._remove_from_owner(owner, lambda _inventory: {workspace_id},
                                        blob_dir=blob_dir, now=now)
        return {"evicted": True, "freed_bytes": stats["freed_bytes"], "inkos_used_bytes": stats["inkos_used_bytes"]}

    def purge_trash(self, owner, workspace_ids=None, *, all=False, blob_dir=None, now=None):
        requested = set(workspace_ids or ())
        stats = self._remove_from_owner(owner, lambda inventory: inventory.trashed().keys() & (
            inventory.workspaces.keys() if all else requested), blob_dir=blob_dir, now=now)
        return {"purged": True, "purged_workspace_ids": stats["ids"], "freed_bytes": stats["freed_bytes"],
                "inkos_used_bytes": stats["inkos_used_bytes"], "trash_bytes": stats["trash_bytes"]}

    def _expired_owners(self, cutoff):
        date = self._trash_metadata_timestamp()
        with self.transaction() as run:
            return [row["owner"] for row in run(f"""SELECT DISTINCT owner FROM metadata
                WHERE kind IN {_WORKSPACE_KINDS} AND ({date}) IS NOT NULL AND ({date}) <= ?
                ORDER BY owner""", (cutoff,))]

    def purge_expired_trash(self, retention_days=TRASH_RETENTION_DAYS, *, now=None):
        now = int(time.time()) if now is None else now
        cutoff = now - retention_days * 86400
        totals = {"purged_workspaces": 0, "freed_blob_owners": 0, "marked_unreferenced": 0}
        for owner in self._expired_owners(cutoff):
            stats = self._remove_from_owner(owner, lambda inventory: {
                workspace_id for workspace_id, stamp in inventory.trashed().items() if stamp <= cutoff
            }, now=now)
            totals["purged_workspaces"] += len(stats["ids"])
            totals["freed_blob_owners"] += stats["freed_blob_owners"]
            totals["marked_unreferenced"] += stats["marked_unreferenced"]
        return totals

    def _purge_acl(self, run, owner_ids, owner_args, now):
        node_rows = run(f"""WITH RECURSIVE owned(id) AS (
            SELECT node_id FROM acl_entries WHERE principal_kind = 'user' AND role = 'owner'
                AND principal_id IN ({owner_ids})
            UNION SELECT n.id FROM acl_nodes n JOIN owned p ON n.parent_id = p.id
        ) SELECT id, res_kind, res_id FROM acl_nodes WHERE id IN (SELECT id FROM owned)""", (owner_args,)).fetchall()
        node_ids, node_args = self._ids(row["id"] for row in node_rows)
        workspace_ids, workspace_args = self._ids(row["res_id"] for row in node_rows if row["res_kind"] == "workspace")
        run(f"DELETE FROM permanent_links WHERE created_by IN ({owner_ids}) OR node_id IN ({node_ids})",
            (owner_args, node_args))
        run(f"""DELETE FROM acl_entries WHERE (principal_kind = 'user' AND principal_id IN ({owner_ids}))
                 OR granted_by IN ({owner_ids}) OR node_id IN ({node_ids})""", (owner_args, owner_args, node_args))
        run(f"DELETE FROM acl_nodes WHERE id IN ({node_ids})", (node_args,))
        run(f"UPDATE mcp_sessions SET revoked_at = ? WHERE workspace_id IN ({workspace_ids}) AND revoked_at IS NULL",
            (now, workspace_args))
        self._invalidate_acl(run)

    def purge_inkos(self, user_id, *, now=None, cleanup_upload=None):
        now = int(time.time()) if now is None else now
        owners = self.owner_keys(user_id)
        owner_ids, owner_args = self._ids(owners)
        with self._documents_lock, ExitStack() as cleanup:
            files = SnapshotChanges(self.snapshot_store, cleanup)
            with self._cloud_workspace_write(owners, before_rollback=files.restore.close, lock_media=True) as run:
                inventories = {owner: self._read_workspace_inventory(run, owner) for owner in owners}
                workspaces = set().union(*(inventory.workspaces.keys() for inventory in inventories.values()))
                shares = set().union(*(self._owned_share_workspaces(run, owner) for owner in owners))
                for owner in owners:
                    for workspace_id in sorted(self._owned_share_workspaces(run, owner)):
                        self.detach_link_drafts(owner, workspace_id, 'share_revoked', run=run,
                                                include_members=True, rewrite=False)
                shared_ids, shared_args = self._ids(shares)
                digests = [row["sha256"] for row in run(
                    f"SELECT DISTINCT sha256 FROM blob_owners WHERE owner IN ({owner_ids}) ORDER BY sha256", (owner_args,),
                )]
                uploads = [dict(row) for row in run(f"SELECT * FROM blob_uploads WHERE owner IN ({owner_ids})",
                                                   (owner_args,))]
                for digest in sorted(set(digests) | {upload["sha256"] for upload in uploads}):
                    self._cloud_lock(run, "blob", digest)
                run(f"""DELETE FROM entity_heads WHERE (namespace = 'personal' AND namespace_id IN ({owner_ids}))
                         OR (namespace = 'shared' AND namespace_id IN ({shared_ids}))""", (owner_args, shared_args))
                self._retire_operations(run, f"""o.cursor IN (
                    SELECT cursor FROM operations WHERE owner IN ({owner_ids})
                    UNION SELECT cursor FROM operations WHERE ops_namespace = 'shared' AND namespace_id IN ({shared_ids})
                )""", (owner_args, shared_args))
                for owner, inventory in inventories.items():
                    self._discard_snapshots(run, files, owner)
                    triggers, trigger_args = self._ids(snapshot_document(owner, doc_id)
                                                       for doc_id in inventory.members(inventory.workspaces.keys()))
                    run(f"DELETE FROM snapshot_triggers WHERE doc_id IN ({triggers})", (trigger_args,))
                self._purge_acl(run, owner_ids, owner_args, now)
                for table in ("metadata", "workspace_blobs", "workspace_shares", "workspace_share_policies",
                              "workspace_private_canvas", "account_session_state",
                              "user_preferences", "blob_uploads", "blob_owners"):
                    run(f"DELETE FROM {table} WHERE owner IN ({owner_ids})", (owner_args,))
                for table, column in (("sessions", "account_id"), ("mcp_sessions", "user_id"),
                                      ("group_members", "user_id"), ("user_identities", "local_user_id"),
                                      ("collaboration_member_profiles", "user_id"),
                                      ("detached_private_drafts", "owner_user_id"),
                                      ("accounts", "id")):
                    run(f"DELETE FROM {table} WHERE {column} IN ({owner_ids})", (owner_args,))
                profile_table = ("SELECT to_regclass('dailyos_profiles') IS NOT NULL AS present" if self.postgres else
                                 "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'dailyos_profiles') AS present")
                if run(profile_table).fetchone()["present"]:
                    run(f"DELETE FROM dailyos_profiles WHERE account_id IN ({owner_ids})", (owner_args,))
                marked = self._mark_released(run, digests, now)
            for owner in owners:
                self._documents_versions[owner] = self._documents_versions.get(owner, 0) + 1
        if cleanup_upload is not None:
            for upload in uploads:
                cleanup_upload(upload)
        self.gc_detached_snapshot_objects()
        return {"purged": True, "user_id": user_id, "deleted_workspaces": len(workspaces | shares),
                "released_blobs": len(digests), "marked_unreferenced": marked}
