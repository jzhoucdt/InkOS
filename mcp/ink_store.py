"""Transactional access to SQLite and PostgreSQL InkOS sync stores."""

from collections import Counter, OrderedDict, defaultdict
from collections.abc import Iterable
from contextlib import closing, contextmanager
from contextvars import ContextVar
from copy import deepcopy
from dataclasses import dataclass, field
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import sqlite3
from threading import Lock
from time import time_ns
from uuid import uuid4

from server.app.db import Database
from server.app.services.acl_service import PermissionDeniedError, TreeAclService, UserIdentity
from server.app.services.sync_service import SyncService, resolve_target
from server.app.stroke_codec import expand_stroke_value
from server.app.transcription import stroke_fingerprint


request_actor: ContextVar[UserIdentity | None] = ContextVar("mcp_actor", default=None)
request_hub = ContextVar("mcp_room_hub", default=None)
DEFAULT_DB = Path(__file__).resolve().parents[1] / "server" / ".data" / "inkos.sqlite3"


from .env import get_env


def database_url():
    path = get_env("MCP_DB_PATH")
    return f"sqlite:///{path}" if path else os.environ.get("DATABASE_URL") or f"sqlite:///{DEFAULT_DB}"


def millis():
    return time_ns() // 1_000_000


def _statement_timeout_ms():
    value = get_env("MCP_STATEMENT_TIMEOUT_MS", "30000") or "30000"
    try:
        timeout = int(value)
    except (TypeError, ValueError):
        return 30000
    return timeout if timeout > 0 else 30000


PAGE_TARGETS = frozenset({"pdf-page", "docx-page", "pdf-scratch-page"})
CONTENT_COLLECTIONS = ("strokes", "notes", "clips", "images")
NON_STROKE_COLLECTIONS = ("documents", "folders", "notes", "clips", "images", "spatialLinks")
OWNER_COLLECTIONS = (*NON_STROKE_COLLECTIONS, "strokes")
DEFAULT_CANVAS_PAPER = {"pattern": "dot-ruled", "tone": "kokuyo", "spacing": 28, "opacity": 0.85}

_CACHE_LOCK = Lock()
_CACHE_MAX_OWNERS = 2
_TARGET_MAX_BYTES = 16 * 1024**2
_TARGET_MAX_COUNT = 12
_OWNER_CACHE = OrderedDict()
_TARGET_CACHE = OrderedDict()
_FLIGHT_LOCKS = {}
_CACHE_GENERATION = 0


@dataclass
class OwnerCacheEntry:
    watermark: tuple
    loaded: bool = False
    non_strokes: dict | None = None
    stroke_summaries: list | None = None
    clusters: list | None = None
    stroke_cursors: dict = field(default_factory=dict)
    stroke_patches: dict = field(default_factory=dict)
    spatial_link_deletions: list = field(default_factory=list)

@dataclass
class TargetCacheEntry:
    watermark: tuple
    rows: list
    weight: int


def clear_store_cache():
    global _CACHE_GENERATION
    with _CACHE_LOCK:
        _OWNER_CACHE.clear()
        _TARGET_CACHE.clear()
        _CACHE_GENERATION += 1


def _invalidate_store_cache(key):
    global _CACHE_GENERATION
    with _CACHE_LOCK:
        _evict_owner(key)
        _CACHE_GENERATION += 1


def _evict_owner(key):
    _OWNER_CACHE.pop(key, None)
    for target_key in tuple(_TARGET_CACHE):
        if target_key[0] == key:
            del _TARGET_CACHE[target_key]


@dataclass
class _Flight:
    lock: Lock = field(default_factory=Lock)
    users: int = 0


@contextmanager
def _single_flight(key):
    with _CACHE_LOCK:
        flight = _FLIGHT_LOCKS.setdefault(key, _Flight())
        flight.users += 1
    try:
        with flight.lock:
            yield
    finally:
        with _CACHE_LOCK:
            flight.users -= 1
            if not flight.users:
                del _FLIGHT_LOCKS[key]


def _operation_prefix_guard(store, collections, *, snapshots_only=False):
    prefix = "left(payload, 260)" if store.postgres else "substr(payload, 1, 260)"
    byte_length = "octet_length(payload)" if store.postgres else "length(CAST(payload AS BLOB))"
    # psycopg requires escaped literal percent signs alongside bound parameters.
    wildcard = "%%" if store.postgres else "%"

    def matches(collection):
        compact = f'{wildcard}"collection":"{collection}"{wildcard}'
        spaced = f'{wildcard}"collection": "{collection}"{wildcard}'
        return f"({prefix} LIKE '{compact}' OR {prefix} LIKE '{spaced}')"

    snapshots = matches("workspaceSnapshots")
    if snapshots_only:
        return f"({snapshots} OR {byte_length} <= 4096)"
    guards = []
    if "workspaceSnapshots" not in collections:
        guards.append(f"NOT ({snapshots} AND {byte_length} > 4096)")
    if "strokes" not in collections:
        guards.append(f"NOT ({matches('strokes')} AND {byte_length} > 4096)")
    return " AND ".join(guards) or "TRUE"


def _filtered_operations_sql(store, collections, *, snapshots_only=False, extra_where=None, materialize=None):
    guard = _operation_prefix_guard(store, collections, snapshots_only=snapshots_only)
    filters = f" AND ({extra_where})" if extra_where else ""
    materialized = " MATERIALIZED" if store.postgres and materialize is not False else ""
    if store.actor and store.actor.workspace_id:
        personal = f"SELECT cursor, op_id, payload FROM operations WHERE owner = ? AND ops_namespace = 'personal' AND {guard}{filters}"
        shared = f"SELECT cursor, op_id, payload FROM operations WHERE ops_namespace = 'shared' AND namespace_id = ? AND {guard}{filters}"
        return f"WITH filtered_ops AS{materialized} ({personal} UNION ALL {shared})"
    if store.actor and store.actor.token_hash:
        personal = f"SELECT cursor, op_id, payload FROM operations WHERE owner = ? AND ops_namespace = 'personal' AND {guard}{filters}"
        shared = f"""SELECT cursor, op_id, payload FROM operations WHERE ops_namespace = 'shared' AND namespace_id IN (
            SELECT n.res_id FROM acl_nodes n JOIN acl_entries e ON e.node_id = n.id
            WHERE n.res_kind = 'workspace' AND e.role = 'owner' AND e.principal_kind = 'user'
            AND e.principal_id = ? AND (e.expires_at IS NULL OR e.expires_at > ?)) AND {guard}{filters}"""
        return f"WITH filtered_ops AS{materialized} ({personal} UNION ALL {shared})"
    return f"""WITH filtered_ops AS{materialized} (
        SELECT cursor, op_id, payload FROM operations WHERE owner = ? AND {guard}{filters}
    )"""


def _filtered_operations_params(store, owner, extra=()):
    """Bind pushed-down filters once for each indexed tenant branch."""
    params = store.operation_params(owner)
    if store.actor and (store.actor.workspace_id or store.actor.token_hash):
        return (*params[:1], *extra, *params[1:], *extra)
    return (*params, *extra)


def _store_watermark(store, owner):
    if not store.cache_key or not store.has_table("operations"):
        return None
    row = store.execute("SELECT COALESCE(MAX(cursor), 0) AS cursor, COUNT(*) AS count FROM operations WHERE owner = ?",
                        (owner,)).fetchone()
    operation = (row["cursor"], row["count"])
    metadata = (0, 0, 0, "")
    if store.has_table("metadata"):
        row = store.execute("""SELECT COUNT(*) AS count, COALESCE(MAX(timestamp), 0) AS timestamp,
            COALESCE(SUM(LENGTH(payload)), 0) AS bytes, COALESCE(MAX(op_id), '') AS op_id
            FROM metadata WHERE owner = ?""", (owner,)).fetchone()
        metadata = (row["count"], row["timestamp"], row["bytes"], row["op_id"])
    return (*operation, *metadata)


@dataclass(frozen=True)
class Target:
    kind: str
    doc_id: str
    page: int | None = None


def parse_target(target_id: str) -> Target:
    prefix, _, suffix = target_id.partition(":") if isinstance(target_id, str) else ("", "", "")
    if prefix in PAGE_TARGETS:
        doc_id, _, page = suffix.rpartition(":")
        if doc_id and re.fullmatch(r"[0-9]{1,16}", page) and 0 < int(page) <= 2**53 - 1:
            return Target(prefix, doc_id, int(page))
    elif prefix in {"board", "pdf-scratch-doc", "doc"} and suffix:
        return Target(prefix, suffix)
    elif prefix == "workspace-canvas":
        workspace_id, _, canvas_id = suffix.partition(":")
        if workspace_id and canvas_id:
            return Target(prefix, workspace_id)
    raise ValueError("Invalid InkOS target ID")


def document_id_for_target(target_id: str) -> str:
    return parse_target(target_id).doc_id


def parse_target_page(target_id: str) -> int | None:
    try:
        return parse_target(target_id).page
    except ValueError:
        return None


def _object_rows(value: object) -> list[dict]:
    return [row for row in value if isinstance(row, dict)] if isinstance(value, list) else []


def virtual_page(document: dict, page: int | None) -> dict | None:
    return next((row for row in _object_rows(document.get("virtualPages")) if page is not None and row.get("id") == page), None)


def target_category(target_id: str, document: dict | None = None) -> str:
    target = parse_target(target_id)
    if target.kind == "pdf-scratch-page":
        return "page_scratch_notes"
    if target.kind in {"workspace-canvas", "pdf-scratch-doc"}:
        return "workspace_canvases"
    if target.kind == "board" or (target.kind == "pdf-page" and virtual_page(document or {}, target.page)):
        return "virtual_note_pages_boards"
    return "page_annotations"


class StoreConnection:
    def __init__(self, connection, *, postgres=False, blob_dir: Path | None = None, cache_key=None,
                 stable_snapshot=False):
        self.connection = connection
        self.postgres = postgres
        self.blob_dir = blob_dir
        self.cache_key = cache_key
        self.owner_state = None
        self.stable_snapshot = stable_snapshot
        self.table_presence = {}
        self.allowed_documents = None
        self.pending_publications = []
        self.sync_service = None
        self.actor = None
        self.media_storage = None

    def visible(self, doc_id):
        return self.allowed_documents is None or doc_id in self.allowed_documents

    def operation_params(self, owner):
        if self.actor and self.actor.workspace_id:
            return owner, self.actor.workspace_id
        if self.actor and self.actor.token_hash:
            return owner, owner, millis() // 1000
        return (owner,)

    def execute(self, sql, params=()):
        return self.connection.execute(sql.replace("?", "%s") if self.postgres else sql, params)

    @contextmanager
    def stream(self, sql, params=()):
        if self.postgres:
            # A regular psycopg cursor buffers the entire result before yielding any rows.
            with self.connection.cursor() as cursor, closing(cursor.stream(sql.replace("?", "%s"), params)) as rows:
                yield rows
        else:
            yield self.execute(sql, params)

    def executemany(self, sql, params):
        cursor = self.connection.cursor()
        cursor.executemany(sql.replace("?", "%s") if self.postgres else sql, params)
        return cursor

    def has_table(self, name):
        if self.cache_key and name in self.table_presence:
            return self.table_presence[name]
        if self.postgres:
            sql = "SELECT 1 FROM information_schema.tables WHERE table_schema = ANY(current_schemas(false)) AND table_name = ?"
        else:
            sql = "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
        exists = self.execute(sql, (name,)).fetchone() is not None
        if self.cache_key:
            self.table_presence[name] = exists
        return exists

    def json_field(self, column, field):
        if self.postgres:
            return f"({column}::jsonb)->>'{field}'"
        return f"json_extract({column}, '$.{field}')"


class _StoreDatabase(Database):
    """Join the tool's transaction so safety copies and operations commit together."""

    def __init__(self, url, store):
        super().__init__(url)
        self.store = store

    @contextmanager
    def transaction(self, **options):
        if not options.get("write"):
            yield self.store.execute
            return
        self.store.execute("SAVEPOINT mcp_batch")
        try:
            yield self.store.execute
        except BaseException:
            self.store.execute("ROLLBACK TO SAVEPOINT mcp_batch")
            raise
        finally:
            self.store.execute("RELEASE SAVEPOINT mcp_batch")

    def append_operations(self, owner, operations, **options):
        # Bundle jobs run on a background thread and need a long-lived DB pool.
        options["warm_bundles"] = False
        return super().append_operations(owner, operations, **options)


def _restrict_documents(store, db, actor, acl):
    # Resolve access on the same snapshot used by list/search tools.
    root_id = actor.workspace_id
    owner = actor.user_id
    if root_id:
        acl.assert_can_read(actor, "workspace", root_id, run=store.execute)
        owner = db.workspace_owner(store.execute, root_id, owner)
    allowed = set()
    rows = list(store.execute("SELECT id, payload FROM metadata WHERE owner = ? AND kind = 'documents'", (owner,)))
    if not root_id:
        # Account-wide reference tokens must include workspaces shared with the
        # caller, whose metadata is stored under the canonical workspace owner.
        # Otherwise list_workspaces can identify the ACL grant but the document
        # loader filters the shared root out as outside the token scope.
        workspace_rows = store.execute("SELECT res_id FROM acl_nodes WHERE res_kind = 'workspace'")
        for workspace_row in workspace_rows:
            workspace_id = workspace_row["res_id"]
            if not acl.resolve_effective_role(actor.user_id, "workspace", workspace_id, run=store.execute):
                continue
            workspace_owner = db.workspace_owner(store.execute, workspace_id, actor.user_id)
            rows.extend(store.execute(
                "SELECT id, payload FROM metadata WHERE owner = ? AND kind = 'documents'",
                (workspace_owner,),
            ))
            allowed.add(workspace_id)
            for node in db.acl_descendants(workspace_id, run=store.execute):
                if node["res_kind"] in ("document", "canvas") and acl.resolve_effective_role(
                        actor.user_id, node["res_kind"], node["res_id"], run=store.execute):
                    allowed.add(node["res_id"])
    seen_documents = set()
    for row in rows:
        doc_id = row["id"]
        if doc_id in seen_documents:
            continue
        seen_documents.add(doc_id)
        parent = json.loads(row["payload"]).get("parentWorkspaceId")
        if root_id and doc_id != root_id and parent != root_id:
            continue
        kind, _, workspace = resolve_target(db, store.execute, {"collection": "documents", "entityId": doc_id})
        if workspace and root_id and workspace != root_id:
            continue
        if acl.resolve_effective_role(actor.user_id, kind, doc_id, run=store.execute):
            allowed.add(doc_id)
    if root_id:
        allowed.add(root_id)
        for node in db.acl_descendants(root_id, run=store.execute):
            kind, resource = node["res_kind"], node["res_id"]
            if kind in ("document", "canvas") and acl.resolve_effective_role(actor.user_id, kind, resource, run=store.execute):
                allowed.add(resource)
    store.allowed_documents = allowed
    return owner


@contextmanager
def database(*, write=False, actor=None, acl_service=None, share_room_hub=None):
    url = database_url()
    actor = actor or request_actor.get()
    owner = actor.user_id if actor else (get_env("MCP_OWNER", "local") or "local").strip()
    if not owner:
        raise ValueError("INKOS_MCP_OWNER must be a sync account ID")
    if actor and write and not actor.scopes.intersection({"write", "admin", "write_any_layer"}):
        raise PermissionDeniedError("Missing MCP scope")
    if actor and not write and not actor.scopes.intersection({"read", "admin"}):
        raise PermissionDeniedError("Missing MCP scope")
    postgres = url.startswith(("postgresql://", "postgres://"))
    db_identity = None
    if postgres:
        try:
            import psycopg
            from psycopg.rows import dict_row
        except ImportError as exc:
            raise RuntimeError("Install requirements-http.txt for PostgreSQL support") from exc
        db = psycopg.connect(url, row_factory=dict_row,
                             options=f"-c statement_timeout={_statement_timeout_ms()}")
        db_identity = "postgres:" + sha256(url.encode()).hexdigest()
    else:
        if not url.startswith("sqlite:///"):
            raise ValueError("DATABASE_URL must use sqlite:/// or postgresql://")
        path = url.removeprefix("sqlite:///")
        if not path or path == ":memory:":
            raise ValueError("InkOS MCP requires a file-backed SQLite database")
        resolved = Path(path).resolve()
        if write:
            Path(path).parent.mkdir(parents=True, exist_ok=True)
            db = sqlite3.connect(path, timeout=30)
        else:
            try:
                db = sqlite3.connect(f"{resolved.as_uri()}?mode=ro", uri=True, timeout=30)
            except sqlite3.OperationalError:
                if Path(path).exists():
                    raise
                db = sqlite3.connect(":memory:")
        if resolved.is_file():
            stat = resolved.stat()
            db_identity = ("sqlite", os.path.normcase(str(resolved)), stat.st_dev, stat.st_ino)
        db.row_factory = sqlite3.Row
    blob_dir = DEFAULT_DB.parent / "blobs" if postgres else Path(path).parent / "blobs"
    cache_key = (db_identity, owner) if db_identity is not None else None
    store = StoreConnection(db, postgres=bool(postgres), blob_dir=blob_dir,
                            cache_key=None if write or actor else cache_key, stable_snapshot=not write)
    store.db_identity = db_identity
    try:
        if write and not store.has_table("mcp_sessions"):
            db.commit()
            with closing(Database(url)) as schema:
                schema.initialize()
        if not postgres:
            store.execute("BEGIN IMMEDIATE" if write else "BEGIN")
        elif not write:
            store.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        if write and postgres:
            store.execute("SELECT cursor FROM sync_sequence WHERE id = 1 FOR UPDATE")
        if actor or write:
            bound = _StoreDatabase(url, store)
            acl = acl_service or TreeAclService(bound, allow_unregistered=True)
            if actor:
                owner = _restrict_documents(store, bound, actor, acl)
            # Legacy local tools support transcription and user-selected layers.
            store.actor = actor or UserIdentity(owner, scope="read,write,write_any_layer", via="mcp")
            store.sync_service = SyncService(bound, acl, share_room_hub or request_hub.get())
        elif cache_key is not None:
            _read_watermark(store, owner)
        yield store, owner
        db.commit()
    except BaseException:
        db.rollback()
        raise
    finally:
        db.close()
    if write and cache_key is not None:
        _invalidate_store_cache(cache_key)
    for operations, cursors in store.pending_publications:
        store.sync_service.publish(operations, cursors, owner=owner)


def _prepare_stroke(stroke):
    if not all(key in (stroke.get("bbox") or {}) for key in BOX_KEYS):
        points = stroke.get("points") or ()
        if points:
            stroke["bbox"] = as_bbox((
                min(point["x"] for point in points), min(point["y"] for point in points),
                max(point["x"] for point in points), max(point["y"] for point in points),
            ))
    return stroke


def _expand_runtime_stroke(stroke):
    """Decode stored geometry into the editable MCP stroke representation."""
    expanded = expand_stroke_value(stroke)
    if isinstance(expanded, dict):
        expanded.pop("compactPoints", None)
    return expanded


def _private_entity_visible(store, value):
    """Apply entity-level privacy markers before returning stored rows."""
    actor = store.actor
    if actor is None:
        return True
    private = (value.get("visibility") == "private" or value.get("private") is True
               or value.get("isPrivate") is True or bool(value.get("privateOwnerUserId")
               or value.get("private_owner_user_id")))
    owner = (value.get("privateOwnerUserId") or value.get("private_owner_user_id")
             or value.get("ownerUserId") or value.get("owner_user_id"))
    return not private or owner == actor.user_id


def _private_layer_visible(store, document, value):
    if store.actor is None or not value.get("layerId"):
        return True
    layers = document.get("layers", []) if isinstance(document, dict) else []
    layer = next((item for item in layers if isinstance(item, dict)
                  and item.get("id") == value.get("layerId")), {})
    if layer.get("visibility") != "private":
        return True
    owner = (layer.get("privateOwnerUserId") or layer.get("private_owner_user_id")
             or layer.get("ownerUserId") or layer.get("owner_user_id"))
    return owner == store.actor.user_id


def _query_entities(store, owner, collections, doc_id=None, *, doc_ids=None, target_id=None):
    entities = defaultdict(list)
    if doc_ids is not None and not doc_ids:
        return entities
    markers = ", ".join("?" for _ in collections)
    collection = store.json_field("payload", "collection")
    entity = store.json_field("payload", "entityId")
    timestamp = store.json_field("payload", "timestamp")
    if store.postgres:
        timestamp = f"({timestamp})::bigint"
    action = store.json_field("latest.payload", "action")
    document = store.json_field("latest.payload", "documentId")
    conditions = ["version = 1", f"({action}) = 'put'"]
    params = []
    if doc_id is not None:
        conditions.append(f"({document}) = ?")
        params.append(doc_id)
    if doc_ids is not None:
        conditions.append(f"({document}) IN ({', '.join('?' for _ in doc_ids)})")
        params.extend(doc_ids)
    if target_id is not None:
        target_field = ("(latest.payload::jsonb #>> '{value,targetId}')"
                        if store.postgres else "json_extract(latest.payload, '$.value.targetId')")
        conditions.append(f"({target_field}) = ?")
        params.append(target_id)
    if store.has_table("metadata"):
        deleted = store.json_field("metadata.payload", "deleted")
        truth = "'true'" if store.postgres else "1"
        conditions.append(f"""NOT EXISTS (SELECT 1 FROM metadata WHERE metadata.owner = ?
            AND metadata.kind = 'documents' AND metadata.id = ({document}) AND ({deleted}) = {truth})""")
        params.append(owner)
    pushed = [f"({store.json_field('payload', 'collection')}) IN ({markers})"]
    pushed_values = list(collections)
    if doc_id is not None:
        pushed.append(f"({store.json_field('payload', 'documentId')}) = ?")
        pushed_values.append(doc_id)
    if doc_ids is not None:
        pushed.append(f"({store.json_field('payload', 'documentId')}) IN ({', '.join('?' for _ in doc_ids)})")
        pushed_values.extend(doc_ids)
    cte = _filtered_operations_sql(store, collections, extra_where=" AND ".join(pushed), materialize=False)
    action_field = store.json_field("payload", "action")
    query = f"""{cte}
        SELECT latest.payload FROM (
            SELECT payload, ROW_NUMBER() OVER (
                PARTITION BY {collection}, {entity} ORDER BY {timestamp} DESC, op_id DESC
            ) AS version FROM filtered_ops WHERE ({collection}) IN ({markers})
            AND ({action_field}) IN ('put', 'delete')
        ) AS latest WHERE {' AND '.join(conditions)}
    """
    with store.stream(query, [*_filtered_operations_params(store, owner, pushed_values), *collections, *params]) as rows:
        selected_rows = list(rows)
    stroke_patches = {}
    if "strokes" in collections:
        patch_filters = [f"({store.json_field('payload', 'collection')}) = 'strokes'",
                         f"({store.json_field('payload', 'action')}) = 'patch'"]
        patch_values = []
        if doc_id is not None:
            patch_filters.append(f"({store.json_field('payload', 'documentId')}) = ?")
            patch_values.append(doc_id)
        if doc_ids is not None:
            patch_filters.append(f"({store.json_field('payload', 'documentId')}) IN ({', '.join('?' for _ in doc_ids)})")
            patch_values.extend(doc_ids)
        patch_cte = _filtered_operations_sql(store, ("strokes",), extra_where=" AND ".join(patch_filters),
                                             materialize=False)
        patch_timestamp = store.json_field("payload", "timestamp")
        if store.postgres:
            patch_timestamp = f"({patch_timestamp})::bigint"
        patch_entity = store.json_field("payload", "entityId")
        patch_query = f"""{patch_cte} SELECT payload FROM (
            SELECT payload, ROW_NUMBER() OVER (
                PARTITION BY {patch_entity} ORDER BY {patch_timestamp} DESC, op_id DESC
            ) AS version FROM filtered_ops
            WHERE ({store.json_field('payload', 'collection')}) = 'strokes'
              AND ({store.json_field('payload', 'action')}) = 'patch'
        ) AS latest_patch WHERE version = 1"""
        with store.stream(patch_query, _filtered_operations_params(store, owner, patch_values)) as rows:
            for row in rows:
                patch = json.loads(row["payload"])
                stroke_patches[patch["entityId"]] = patch
    documents = {}
    if store.actor is not None and "documents" not in collections and selected_rows:
        doc_ids_for_layers = {json.loads(row["payload"]).get("documentId") for row in selected_rows}
        doc_rows = _query_entities(store, owner, ("documents",), doc_ids=doc_ids_for_layers)
        documents = {doc: value for doc, _, value in doc_rows["documents"]}
    for row in selected_rows:
        operation = json.loads(row["payload"])
        if not store.visible(operation["documentId"]):
            continue
        name, value = operation["collection"], operation["value"]
        if name == "strokes" and (patch := stroke_patches.get(operation["entityId"])):
            patch_value = patch.get("value")
            if (patch.get("documentId") == operation["documentId"]
                    and patch.get("timestamp", 0) > operation.get("timestamp", 0)
                    and isinstance(patch_value, dict)):
                value.update(patch_value)
        if (not _private_entity_visible(store, value)
                or not _private_layer_visible(store, documents.get(operation["documentId"]), value)):
            continue
        if name == "strokes":
            value = _expand_runtime_stroke(value)
        if name == "strokes" and target_id is not None:
            _prepare_stroke(value)
        entities[name].append((operation["documentId"], operation["timestamp"], value))
    return entities


def _read_watermark(store, owner):
    key = store.cache_key
    if key is None or key[1] != owner:
        return None
    if store.owner_state is not None:
        return store.owner_state
    # Observe snapshots in order for this owner. A reader keeps its entry for the
    # transaction even if a newer reader or commit evicts it from the shared cache.
    with _single_flight(key):
        with _CACHE_LOCK:
            generation = _CACHE_GENERATION
        watermark = _store_watermark(store, owner)
        if watermark is None:
            return None
        with _CACHE_LOCK:
            entry = _OWNER_CACHE.get(key)
            if generation != _CACHE_GENERATION:
                entry = OwnerCacheEntry(watermark)
            else:
                if entry is None or entry.watermark != watermark:
                    _evict_owner(key)
                    entry = _OWNER_CACHE[key] = OwnerCacheEntry(watermark)
                _OWNER_CACHE.move_to_end(key)
                while len(_OWNER_CACHE) > _CACHE_MAX_OWNERS:
                    _evict_owner(next(iter(_OWNER_CACHE)))
    if store.stable_snapshot:
        store.owner_state = entry
    return entry


def _load_owner_entry(store, owner, entry):
    with _CACHE_LOCK:
        if entry.loaded:
            return entry
    with _single_flight(store.cache_key):
        with _CACHE_LOCK:
            if entry.loaded:
                return entry

        deleted_docs = set()
        if store.has_table("metadata"):
            metadata = store.execute("SELECT id, payload FROM metadata WHERE owner = ? AND kind = 'documents'",
                                     (owner,))
            deleted_docs = {row["id"] for row in metadata if json.loads(row["payload"]).get("deleted") is True}

        latest = {}
        latest_patches = {}
        link_deletions = []
        guard = _operation_prefix_guard(store, OWNER_COLLECTIONS)
        sql = f"SELECT cursor, op_id, payload FROM operations WHERE owner = ? AND {guard}"
        with store.stream(sql, (owner,)) as rows:
            for row in rows:
                op = json.loads(row["payload"])
                collection = op.get("collection")
                if collection not in OWNER_COLLECTIONS:
                    continue
                action, entity_id, doc_id, timestamp = op["action"], op["entityId"], op["documentId"], op["timestamp"]
                op_id, cursor = row["op_id"], row["cursor"]
                if collection == "spatialLinks" and action == "delete":
                    link_deletions.append((cursor, doc_id, timestamp, entity_id))

                key = (collection, entity_id)
                if action == "patch":
                    previous_patch = latest_patches.get(key)
                    if previous_patch is None or (timestamp, op_id) > previous_patch[:2]:
                        latest_patches[key] = (timestamp, op_id, doc_id, op.get("value"))
                    continue
                previous = latest.get(key)
                if previous is not None and (timestamp, op_id) <= previous[:2]:
                    continue
                value = op["value"] if action == "put" else None
                if action == "put" and collection == "strokes":
                    value = _expand_runtime_stroke(value)
                    _prepare_stroke(value)
                    value["_has_points"] = bool(value.get("points"))
                    for field_name in ("points", "rawPoints", "pressure", "pressures", "tilt", "timestamps"):
                        value.pop(field_name, None)
                latest[key] = (timestamp, op_id, cursor, action, doc_id, value)

        non_strokes = defaultdict(list)
        stroke_summaries = []
        stroke_cursors = defaultdict(list)
        stroke_patches = {}
        for (collection, entity_id), (timestamp, _, cursor, action, doc_id, value) in latest.items():
            if action != "put" or doc_id in deleted_docs:
                continue
            if collection == "strokes":
                patch = latest_patches.get((collection, entity_id))
                if patch is not None and patch[2] == doc_id and patch[0] > timestamp and isinstance(patch[3], dict):
                    value.update(patch[3])
                    stroke_patches[entity_id] = (patch[0], patch[3])
                    effective_timestamp = patch[0]
                else:
                    effective_timestamp = timestamp
                stroke_summaries.append((doc_id, effective_timestamp, value))
                if target_id := value.get("targetId"):
                    stroke_cursors[(doc_id, target_id)].append(cursor)
            else:
                non_strokes[collection].append((doc_id, timestamp, value))

        link_deletions.sort(key=lambda deletion: deletion[0])
        spatial_link_deletions = [(doc_id, timestamp, entity_id) for _, doc_id, timestamp, entity_id in link_deletions]
        clusters = clusters_for(stroke_summaries)
        cursors_by_target = {key: tuple(cursors) for key, cursors in stroke_cursors.items()}
        with _CACHE_LOCK:
            entry.spatial_link_deletions = spatial_link_deletions
            entry.clusters = clusters
            entry.stroke_cursors = cursors_by_target
            entry.stroke_patches = stroke_patches
            entry.non_strokes = dict(non_strokes)
            entry.stroke_summaries = stroke_summaries
            entry.loaded = True
        return entry


def live_entities(store, owner, collections, doc_id=None, *, doc_ids: Iterable[str] | None = None,
                  target_id: str | None = None, full_strokes=False):
    collections = tuple(collections)
    ids = None if doc_ids is None else frozenset(doc_ids)
    result = defaultdict(list)
    if not collections or ids == frozenset() or not store.has_table("operations"):
        return result
    state = _read_watermark(store, owner)
    if (state is None or full_strokes or (target_id is not None and "strokes" in collections)
            or any(name not in OWNER_COLLECTIONS for name in collections)):
        return _query_entities(store, owner, collections, doc_id, doc_ids=ids, target_id=target_id)
    entry = _load_owner_entry(store, owner, state)
    for name in collections:
        rows = entry.stroke_summaries if name == "strokes" else entry.non_strokes.get(name, ())
        selected = [(doc, timestamp, deepcopy(value)) for doc, timestamp, value in rows
                    if (doc_id is None or doc == doc_id) and (ids is None or doc in ids)
                    and (target_id is None or value.get("targetId") == target_id)
                    and _private_entity_visible(store, value)]
        if selected:
            result[name] = selected
    return result


def cached_clusters(store, owner):
    if store.actor is None:
        if not store.has_table("operations"):
            return []
        state = _read_watermark(store, owner)
        if state is not None:
            return _load_owner_entry(store, owner, state).clusters
    # Clusters encode geometry and counts. Build them from the actor-filtered
    # entity view so the owner-wide acceleration cache cannot cross privacy scopes.
    rows = live_entities(store, owner, ("strokes",))["strokes"]
    for _, _, stroke in rows:
        _prepare_stroke(stroke)
    return clusters_for(rows)


def render_strokes(store, owner, doc_id, target_id):
    state = _read_watermark(store, owner)
    if state is None:
        return live_entities(store, owner, ("strokes",), doc_id, target_id=target_id)["strokes"]
    entry = _load_owner_entry(store, owner, state)
    cursors = entry.stroke_cursors.get((doc_id, target_id), ())
    if not cursors:
        return []
    key = (store.cache_key, doc_id, target_id)
    with _single_flight(("target", *key)):
        with _CACHE_LOCK:
            cached = _TARGET_CACHE.get(key)
            if cached is not None and _OWNER_CACHE.get(store.cache_key) is entry:
                if cached.watermark == entry.watermark:
                    _TARGET_CACHE.move_to_end(key)
                    return list(cached.rows)
                del _TARGET_CACHE[key]
        if store.postgres:
            queries = [("SELECT payload FROM operations WHERE owner = ? AND cursor = ANY(?)",
                        (owner, list(cursors)))]
        else:
            queries = []
            for offset in range(0, len(cursors), 500):
                chunk = cursors[offset:offset + 500]
                markers = ", ".join("?" for _ in chunk)
                queries.append((f"SELECT payload FROM operations WHERE owner = ? AND cursor IN ({markers})",
                                (owner, *chunk)))
        strokes = []
        weight = 0
        for sql, params in queries:
            with store.stream(sql, params) as rows:
                for row in rows:
                    payload = row["payload"]
                    weight += len(payload)
                    op = json.loads(payload)
                    value = _expand_runtime_stroke(op["value"])
                    if patch := entry.stroke_patches.get(op["entityId"]):
                        if patch[0] > op["timestamp"]:
                            value.update(patch[1])
                    strokes.append((op["documentId"], op["timestamp"], _prepare_stroke(value)))
        with _CACHE_LOCK:
            if _OWNER_CACHE.get(store.cache_key) is entry and weight <= _TARGET_MAX_BYTES:
                _TARGET_CACHE[key] = TargetCacheEntry(entry.watermark, strokes, weight)
                total = sum(item.weight for item in _TARGET_CACHE.values())
                while len(_TARGET_CACHE) > _TARGET_MAX_COUNT or total > _TARGET_MAX_BYTES:
                    _, evicted = _TARGET_CACHE.popitem(last=False)
                    total -= evicted.weight
        return list(strokes)


def latest_entity_operation(store, owner, collection, entity_id):
    timestamp = store.json_field("payload", "timestamp")
    if store.postgres:
        timestamp = f"({timestamp})::bigint"
    cte = _filtered_operations_sql(store, (collection,), extra_where=(
        f"({store.json_field('payload', 'collection')}) = ? AND "
        f"({store.json_field('payload', 'entityId')}) = ?"), materialize=False)
    source = "filtered_ops"
    params = (*_filtered_operations_params(store, owner, (collection, entity_id)), collection, entity_id)
    row = store.execute(f"""{cte} SELECT payload FROM {source} WHERE
        ({store.json_field('payload', 'collection')}) = ?
        AND ({store.json_field('payload', 'entityId')}) = ?
        ORDER BY {timestamp} DESC, op_id DESC LIMIT 1""", params).fetchone()
    operation = json.loads(row["payload"]) if row else None
    if operation and not store.visible(operation["documentId"]):
        raise PermissionDeniedError("Document outside MCP scope")
    return operation


def _workspace_config(document: dict) -> dict:
    for key in ("workspace", "studyWorkspace"):
        config = document.get(key)
        if isinstance(config, dict) and config:
            return config
    return {}


def _resource_doc_id(resource: dict) -> str | None:
    if target_id := resource.get("targetId"):
        try:
            target = parse_target(target_id)
        except ValueError:
            pass
        else:
            if target.kind != "workspace-canvas":
                return target.doc_id
    doc_id = resource.get("docId") or (resource.get("id") if resource.get("kind") in ("pdf", "docx") else None)
    return doc_id if isinstance(doc_id, str) else None


def _document_resource(document: dict) -> dict:
    doc_id = document["id"]
    kind = document.get("kind") or "board"
    resource = {"id": doc_id, "kind": kind, "sourceType": kind, "label": document.get("title") or doc_id,
                "createdAt": document.get("createdAt", 0)}
    if kind == "board":
        resource.update(kind="canvas", sourceType="canvas", targetId=f"board:{doc_id}")
    else:
        resource["docId"] = doc_id
    return resource


def _document_records(store: StoreConnection, owner: str) -> dict[str, dict]:
    documents = {}
    for doc_id, timestamp, value in live_entities(store, owner, ("documents",))["documents"]:
        if not isinstance(value, dict):
            continue
        updated_at = value.get("updatedAt")
        documents[doc_id] = {**value, "id": doc_id, "updatedAt": max(timestamp, updated_at if type(updated_at) is int else 0)}
    if store.has_table("metadata"):
        for row in store.execute("SELECT id, payload FROM metadata WHERE owner = ? AND kind = 'documents'", (owner,)):
            if not store.visible(row["id"]):
                continue
            record = json.loads(row["payload"])
            if not isinstance(record, dict):
                continue
            if record.get("deleted"):
                documents.pop(row["id"], None)
            else:
                updated_at = record.get("updatedAt")
                documents.setdefault(row["id"], {**record, "id": row["id"], "updatedAt": updated_at if type(updated_at) is int else 0})
    return documents


def _workspace_ids(documents: dict[str, dict]) -> dict[str, str]:
    owners = {}
    for root in documents.values():
        if not root.get("parentWorkspaceId") and root.get("trashedAt") is None:
            for resource in _object_rows(_workspace_config(root).get("resources")):
                if (doc_id := _resource_doc_id(resource)) and doc_id != root["id"]:
                    owners.setdefault(doc_id, root["id"])
    for doc in documents.values():
        parent = doc.get("parentWorkspaceId")
        if isinstance(parent, str) and parent in documents and parent != doc["id"]:
            owners[doc["id"]] = parent
    return owners


@dataclass(frozen=True)
class Workspace:
    id: str
    root: dict
    documents: dict[str, dict]
    doc_ids: frozenset[str]
    config: dict

    @property
    def resources(self) -> list[dict]:
        return self.config["resources"]

    @property
    def is_study(self) -> bool:
        return bool(_workspace_config(self.root)) or len(self.doc_ids) > 1

    def resource_for_target(self, target_id: str) -> dict | None:
        return next((resource for resource in self.resources if resource.get("targetId") == target_id), None)


def _make_workspace(root_id: str, documents: dict[str, dict], owners: dict[str, str]) -> Workspace:
    root = documents.get(root_id, {"id": root_id})
    doc_ids = frozenset({root_id, *(child for child, owner in owners.items()
                                   if owner == root_id and documents.get(child, {}).get("trashedAt") is None)})
    members = {doc_id: documents[doc_id] for doc_id in sorted(doc_ids) if doc_id in documents}
    stored = _workspace_config(root)
    resources = {row["id"]: row for row in _object_rows(stored.get("resources"))
                 if isinstance(row.get("id"), str) and (not _resource_doc_id(row) or _resource_doc_id(row) in doc_ids)}
    for resource_id, row in resources.items():
        if row.get("kind") in {"pdf", "docx"} and (doc_id := _resource_doc_id(row)):
            resources[resource_id] = {**row, "docId": doc_id}
    if not stored or not resources:
        resources[root_id] = _document_resource(root)
    panes = [{"paneId": "p0", "resourceId": next(iter(resources))}]
    layout = "single"
    if not stored and root.get("kind") in ("pdf", "docx"):
        canvas_id, companion_id = f"canvas:{root_id}", f"companion:{root_id}"
        resources[canvas_id] = {"id": canvas_id, "kind": "canvas", "targetId": f"pdf-scratch-doc:{root_id}",
                                "label": "Workspace canvas", "sourceType": "canvas", "createdAt": root.get("createdAt", 0)}
        resources[companion_id] = {"id": companion_id, "kind": "companion", "label": "Page notes",
                                   "sourceType": "companion", "createdAt": root.get("createdAt", 0)}
        panes.append({"paneId": "p1", "resourceId": companion_id, "companionMode": "page",
                      "activeCanvasResourceId": canvas_id, "pinnedPage": None})
        reading = root.get("readingState")
        if isinstance(reading, dict) and reading.get("scratchpadOpen"):
            layout = "split-2"
    represented = {_resource_doc_id(resource) for resource in resources.values()}
    for doc_id, document in members.items():
        if doc_id != root_id and doc_id not in represented:
            resources.setdefault(doc_id, _document_resource(document))
    stored_layout = stored.get("layout")
    config = {"focusedPaneId": "p0", "focusedDocId": root_id if root.get("kind") in ("pdf", "docx") else None,
              **stored, "layout": stored_layout if stored_layout in ("single", "split-2", "split-3-t", "split-3-col") else layout,
              "panes": _object_rows(stored.get("panes")) or panes, "resources": list(resources.values()),
              "groups": _object_rows(stored.get("groups"))}
    return Workspace(root_id, root, members, doc_ids, config)


def list_workspaces(store: StoreConnection, owner: str) -> list[Workspace]:
    if store.actor and store.has_table("acl_nodes"):
        caller = store.actor.user_id
        acl = store.sync_service.acl
        accessible = []
        nodes = store.execute("SELECT res_id FROM acl_nodes WHERE res_kind = 'workspace'").fetchall()
        for node in nodes:
            workspace_id = node["res_id"]
            if not acl.resolve_effective_role(caller, "workspace", workspace_id, run=store.execute):
                continue
            row = store.execute("""SELECT e.principal_id FROM acl_entries e JOIN acl_nodes n ON n.id = e.node_id
                WHERE n.res_kind = 'workspace' AND n.res_id = ? AND e.principal_kind = 'user' AND e.role = 'owner'
                ORDER BY e.granted_at LIMIT 1""", (workspace_id,)).fetchone()
            workspace_owner = row["principal_id"] if row else owner
            documents = _document_records(store, workspace_owner)
            root = documents.get(workspace_id)
            if root and not root.get("trashedAt"):
                accessible.append(_make_workspace(workspace_id, documents, _workspace_ids(documents)))
        accessible.sort(key=lambda item: (item.root.get("updatedAt") or 0, item.id), reverse=True)
        return accessible
    documents = _document_records(store, owner)
    owners = _workspace_ids(documents)
    roots = [doc for doc in documents.values() if doc["id"] not in owners and doc.get("trashedAt") is None]
    roots.sort(key=lambda doc: (doc.get("updatedAt") or 0, doc["id"]), reverse=True)
    return [_make_workspace(doc["id"], documents, owners) for doc in roots]


def resolve_workspace(store: StoreConnection, owner: str, *, workspace_id: str | None = None,
                      doc_id: str | None = None, allow_orphan: bool = False) -> Workspace:
    requested = workspace_id or doc_id
    if not isinstance(requested, str) or not requested or (doc_id is not None and not isinstance(doc_id, str)):
        raise ValueError("A workspace_id or doc_id is required")
    if not store.visible(requested) or (doc_id and not store.visible(doc_id)):
        raise PermissionDeniedError("Document outside MCP scope")
    documents = _document_records(store, owner)
    owners = _workspace_ids(documents)
    root_id = owners.get(requested, requested)
    root = documents.get(root_id)
    if (root is None and not allow_orphan) or (root is not None and root.get("trashedAt") is not None):
        raise ValueError(f"Unknown {'workspace' if workspace_id else 'document'}: {requested}")
    workspace = _make_workspace(root_id, documents, owners)
    if requested not in workspace.doc_ids or (doc_id is not None and doc_id not in workspace.doc_ids):
        raise ValueError("The document does not belong to the requested workspace")
    return workspace


def workspace_for_target(store: StoreConnection, owner: str, target_id: str, *,
                         workspace_id: str | None = None, doc_id: str | None = None) -> Workspace:
    target = parse_target(target_id)
    workspace = resolve_workspace(store, owner, workspace_id=workspace_id, doc_id=doc_id or target.doc_id,
                                  allow_orphan=workspace_id is None)
    if target.doc_id not in workspace.doc_ids or (target.kind == "workspace-canvas" and target.doc_id != workspace.id):
        raise ValueError("The target does not belong to the requested workspace or document")
    return workspace


def workspace_entities(store: StoreConnection, owner: str, workspace: Workspace, collections: Iterable[str], **filters):
    return live_entities(store, owner, collections, doc_ids=workspace.doc_ids, **filters)


def read_session_state(store: StoreConnection, owner: str) -> dict | None:
    if store.actor and store.actor.workspace_id:
        # Account-wide focus state can include private tabs and navigation history.
        return None
    if store.has_table("account_session_state"):
        row = store.execute("SELECT payload FROM account_session_state WHERE owner = ?", (owner,)).fetchone()
        if row is not None:
            state = json.loads(row["payload"])
            return state if isinstance(state, dict) else None
    if not store.has_table("operations"):
        return None
    candidates = (latest_entity_operation(store, owner, collection, "__session_state__")
                  for collection in ("sessionState", "workspaces"))
    operation = max((row for row in candidates if row), key=lambda row: (row["timestamp"], row["opId"]), default={})
    value = operation.get("value")
    return value if operation.get("action") == "put" and isinstance(value, dict) else None


def spatial_link_deletions(store: StoreConnection, owner: str, start: int, end: int) -> list[tuple[str, int, str]]:
    if (state := _read_watermark(store, owner)) is not None:
        entry = _load_owner_entry(store, owner, state)
        return [(doc_id, timestamp, entity_id) for doc_id, timestamp, entity_id in entry.spatial_link_deletions
                if start <= timestamp <= end]
    if not store.has_table("operations"):
        return []
    collection = store.json_field("payload", "collection")
    action = store.json_field("payload", "action")
    timestamp = store.json_field("payload", "timestamp")
    if store.postgres:
        timestamp = f"({timestamp})::bigint"
    cte = _filtered_operations_sql(store, ("spatialLinks",), extra_where=(
        f"({collection}) = 'spatialLinks'"), materialize=False)
    source = "filtered_ops"
    rows = store.execute(f"""{cte} SELECT payload FROM {source} WHERE
        ({collection}) = 'spatialLinks' AND ({action}) = 'delete'
        AND ({timestamp}) BETWEEN ? AND ? ORDER BY cursor""", (*store.operation_params(owner), start, end))
    operations = (json.loads(row["payload"]) for row in rows)
    return [(op["documentId"], op["timestamp"], op["entityId"]) for op in operations
            if store.visible(op["documentId"])]


def paper_for_target(workspace: Workspace, target_id: str) -> dict | None:
    target = parse_target(target_id)
    document = workspace.documents.get(target.doc_id, workspace.root)
    resource = workspace.resource_for_target(target_id) or {}
    paper = resource.get("paperOverride")
    if isinstance(paper, dict):
        return paper
    if target.kind == "pdf-page" and (page := virtual_page(document, target.page)):
        paper = page.get("paperConfig")
        return paper if isinstance(paper, dict) else {
            "pattern": page.get("paper") or "blank", "tone": "kokuyo", "spacing": 28, "opacity": 0.85,
        }
    if target.kind in {"pdf-scratch-page", "pdf-scratch-doc"}:
        for owner in (document, workspace.root):
            paper = owner.get("scratchpadPaperOverride")
            if isinstance(paper, dict):
                return paper
    paper = next((paper for key in ("paperOverride", "paper") if isinstance(paper := document.get(key), dict)), None)
    if paper is None and target.kind in {"board", "workspace-canvas", "pdf-scratch-page", "pdf-scratch-doc"}:
        return DEFAULT_CANVAS_PAPER.copy()
    return paper


def _valid_blob_hash(digest: str | None) -> bool:
    return isinstance(digest, str) and re.fullmatch(r"[a-f0-9]{64}", digest) is not None


def resolve_blob_path(sha256: str | None, *, blob_dir: Path | None = None) -> Path | None:
    """Return the local file for a content hash without reading its contents."""
    if not _valid_blob_hash(sha256):
        return None
    if configured_dir := get_env("BLOB_DIR"):
        blob_dir = Path(configured_dir)
    if blob_dir is None:
        return None
    path = blob_dir / sha256
    try:
        return path if path.is_file() else None
    except OSError:
        return None


def _owns_blob(store: StoreConnection, owner: str, digest: str | None) -> bool:
    return (_valid_blob_hash(digest) and store.has_table("blob_owners") and store.execute(
        "SELECT 1 FROM blob_owners WHERE owner = ? AND sha256 = ?", (owner, digest)
    ).fetchone() is not None)


def _blob_row(store: StoreConnection, digest: str | None, *, contents: bool):
    if not store.has_table("blob_contents"):
        return None
    select = "contents" if contents else "1"
    return store.execute(f"SELECT {select} FROM blob_contents WHERE sha256 = ?", (digest,)).fetchone()


def _registered_blob(store: StoreConnection, digest: str):
    if not store.has_table("blobs"):
        return None
    return store.execute("SELECT storage_backend, storage_key FROM blobs WHERE sha256 = ?", (digest,)).fetchone()


def read_blob_file(store: StoreConnection, owner: str, sha256: str | None) -> Path | None:
    return resolve_blob_path(sha256, blob_dir=store.blob_dir) if _owns_blob(store, owner, sha256) else None


def blob_available(store: StoreConnection, owner: str, sha256: str | None) -> bool:
    return _owns_blob(store, owner, sha256) and (
        resolve_blob_path(sha256, blob_dir=store.blob_dir) is not None
        or _blob_row(store, sha256, contents=False) is not None
    )


def read_blob(store: StoreConnection, owner: str, sha256: str | None) -> bytes | None:
    if not _owns_blob(store, owner, sha256):
        return None
    if path := resolve_blob_path(sha256, blob_dir=store.blob_dir):
        try:
            return path.read_bytes()
        except OSError:
            pass
    row = _blob_row(store, sha256, contents=True)
    if row is not None:
        return bytes(row["contents"])

    location = _registered_blob(store, sha256)
    if location is None:
        return None
    backend = location["storage_backend"] or "local"
    key = location["storage_key"]
    if not key:
        from server.app.storage.base import blob_key
        key = blob_key(sha256)
    try:
        if backend == "local":
            from server.app.storage.local_disk import LocalDiskStorage
            if store.blob_dir is None:
                return None
            return LocalDiskStorage(store.blob_dir).get_bytes(key)
        if store.media_storage is None:
            from server.app.storage import create_storage
            store.media_storage = create_storage(store.blob_dir)
        media = store.media_storage
        if hasattr(media, "for_backend"):
            media = media.for_backend(backend)
        return media.get_bytes(key)
    except (OSError, RuntimeError, ValueError):
        return None


def pdf_source_for_target(store: StoreConnection, owner: str, workspace: Workspace,
                          target_id: str) -> Path | bytes | None:
    target = parse_target(target_id)
    if target.kind != "pdf-page":
        return None
    document = workspace.documents.get(target.doc_id, {})
    if virtual_page(document, target.page):
        return None
    resource = next((row for row in workspace.resources if row.get("kind") == "pdf" and _resource_doc_id(row) == target.doc_id), {})
    digest = document.get("sourceSha256") or document.get("blobHash") or resource.get("blobHash")
    return read_blob_file(store, owner, digest) or read_blob(store, owner, digest)


def make_operation(doc_id, collection, entity_id, timestamp, value=None):
    operation = {"opId": f"{timestamp:016d}-{uuid4()}", "documentId": doc_id, "collection": collection,
                 "entityId": entity_id, "action": "delete" if value is None else "put", "timestamp": timestamp}
    if value is not None:
        operation["value"] = value
    return operation


def append_operations(store, owner, operations):
    if not operations:
        return []
    if store.sync_service is None:
        raise PermissionDeniedError("MCP operations require a write transaction")
    for op in operations:
        if op["collection"] not in {*CONTENT_COLLECTIONS, "documents", "folders", "spatialLinks", "workspaceSnapshots",
                                    "docRefs", "pageFrames", "toolPresets", "workspaces"}:
            raise ValueError("Invalid InkOS sync collection")
        if op["action"] not in {"put", "delete", "patch"}:
            raise ValueError("Invalid InkOS sync action")
    return store.sync_service.apply_batch(operations, store.actor, publish=False,
                                          pending_publications=store.pending_publications)


def append_strokes(store, owner, doc_id, strokes, timestamp):
    append_operations(store, owner, [make_operation(doc_id, "strokes", stroke["id"], timestamp, stroke)
                                     for stroke in strokes])


SNAPSHOT_COLLECTIONS = ("documents", "strokes", "notes", "clips", "images")


def create_pre_write_snapshot(store, owner, doc_id, *, tool, summary=""):
    rows = live_entities(store, owner, SNAPSHOT_COLLECTIONS, doc_id)
    state = {key: [value for _, _, value in rows[key]] for key in SNAPSHOT_COLLECTIONS}
    last = store.execute("SELECT MAX(created_at) AS latest FROM snapshots WHERE owner = ? AND doc_id = ?",
                         (owner, doc_id)).fetchone()["latest"]
    timestamp, snapshot_id = max(millis(), (last or 0) + 1), str(uuid4())
    state["metadata"] = {"auto": True, "reason": "pre-ai-write", "tool": tool, "summary": summary,
                         "capturedAt": timestamp}
    store.sync_service.safety_snapshot(store.execute, store.actor, doc_id, snapshot_id, state)
    return {"id": snapshot_id, "createdAt": timestamp, "state": state}


def list_snapshots(store, owner, doc_id, limit=20):
    if not store.has_table("snapshots"):
        return []
    query = """SELECT id, created_at, state FROM snapshots WHERE owner = ? AND doc_id = ?
        ORDER BY created_at DESC, id DESC"""
    params = [owner, doc_id]
    if limit is not None:
        query += " LIMIT ?"
        params.append(limit)
    snapshots = []
    with store.stream(query, params) as rows:
        for row in rows:
            state = json.loads(row["state"])
            state = state if isinstance(state, dict) else {}
            metadata = state.get("metadata")
            metadata = metadata if isinstance(metadata, dict) else {}
            snapshots.append({"id": row["id"], "createdAt": row["created_at"],
                              **{key: metadata.get(key) for key in ("reason", "tool", "summary")},
                              "counts": {key: len(state[key]) if isinstance(state.get(key), list) else 0
                                         for key in SNAPSHOT_COLLECTIONS}})
    return snapshots


def list_workspace_snapshots(store: StoreConnection, owner: str, workspace: Workspace,
                             limit: int | None = 20) -> list[dict]:
    if not store.has_table("operations"):
        return []
    op_fields = {key: store.json_field("payload", key) for key in ("action", "collection", "documentId", "entityId", "timestamp")}
    fields = ("id", "kind", "label", "summary")
    values = "(payload::jsonb)->'value'" if store.postgres else "json_extract(payload, '$.value')"
    projection = ", ".join(f"({store.json_field('snapshot', key)}) AS {key}" for key in fields)
    workspace_field = store.json_field("snapshot", "workspaceId")
    created_at = store.json_field("snapshot", "createdAt")
    timestamp = op_fields["timestamp"]
    if store.postgres:
        timestamp = f"({timestamp})::bigint"
        created_at = f"({created_at})::bigint"
    cte = _filtered_operations_sql(store, ("workspaceSnapshots",), snapshots_only=True,
                                   extra_where=(f"({op_fields['collection']}) = 'workspaceSnapshots' AND "
                                                f"({op_fields['documentId']}) = ?"), materialize=False)
    query = f"""{cte} SELECT {projection}, ({created_at}) AS created_at FROM (
        SELECT {values} AS snapshot, ({op_fields['action']}) AS action, ROW_NUMBER() OVER (
            PARTITION BY ({op_fields['entityId']}) ORDER BY ({timestamp}) DESC, op_id DESC
        ) AS version
        FROM filtered_ops WHERE ({op_fields['collection']}) = 'workspaceSnapshots'
        AND ({op_fields['documentId']}) = ?
    ) AS ranked WHERE version = 1 AND action = 'put' AND ({workspace_field}) = ?
    ORDER BY created_at DESC, id DESC"""
    params = [*_filtered_operations_params(store, owner, (workspace.id,)), workspace.id, workspace.id]
    if limit is not None:
        query += " LIMIT ?"
        params.append(limit)
    return [{"id": row["id"], "workspaceId": workspace.id, "kind": row["kind"], "label": row["label"],
             "createdAt": row["created_at"], "summary": json.loads(row["summary"]) if row["summary"] else {}}
            for row in store.execute(query, params)]


def create_workspace_snapshot(store: StoreConnection, owner: str, workspace: Workspace, *,
                              tool: str, summary: str = "", manual_label: str | None = None) -> dict:
    collections = ("strokes", "notes", "clips", "images", "docRefs", "pageFrames")
    rows = workspace_entities(store, owner, workspace, (*collections, "spatialLinks"), full_strokes=True)
    # The client restores only these root settings and the complete child document records.
    root_fields = ("id", "workspace", "paperOverride", "scratchpadPaperOverride", "virtualPages", "toolWheel", "title")
    root_doc = {key: workspace.root[key] for key in root_fields if key in workspace.root}
    if "workspace" not in root_doc and _workspace_config(workspace.root):
        root_doc["workspace"] = _workspace_config(workspace.root)
    payload = {"rootDoc": root_doc, "childDocs": [doc for doc_id, doc in workspace.documents.items() if doc_id != workspace.id],
               "spatialLinks": [row for _, _, row in rows["spatialLinks"] if row.get("workspaceId") == workspace.id]}
    previous = next(iter(list_workspace_snapshots(store, owner, workspace, 1)), {})
    reference = previous.get("summary") or {}
    stats = {}
    for collection in collections:
        grouped = defaultdict(list)
        for _, _, value in rows[collection]:
            if target_id := value.get("targetId"):
                grouped[target_id].append(value)
        payload[f"{collection}ByTarget"] = dict(grouped)
        if collection != "images":
            key = f"total{collection.title()}"
            stats[key] = sum(len(group) for group in grouped.values())
            stats[f"{collection}Delta"] = stats[key] - reference.get(key, 0)
    stats["totalLinks"] = len(payload["spatialLinks"])
    stats["linksDelta"] = stats["totalLinks"] - reference.get("totalLinks", 0)
    timestamp = max(millis(), previous.get("createdAt", 0) + 1)
    label = f"Before {tool}" + (f" ({summary})" if summary else "")
    snapshot = {"id": str(uuid4()), "workspaceId": workspace.id,
                "kind": "manual" if manual_label is not None else "safety",
                "label": manual_label if manual_label is not None else label,
                "createdAt": timestamp, "summary": stats, "payload": payload}
    append_operations(store, owner, [make_operation(workspace.id, "workspaceSnapshots", snapshot["id"], timestamp, snapshot)])
    return snapshot


def entity_timestamp(operation_timestamp, value):
    return max(operation_timestamp, value.get("createdAt") or 0, value.get("updatedAt") or 0)


BOX_KEYS = ("minX", "minY", "maxX", "maxY")


def as_bbox(box):
    return dict(zip(BOX_KEYS, box))


def union_boxes(boxes):
    return (min(box[0] for box in boxes), min(box[1] for box in boxes),
            max(box[2] for box in boxes), max(box[3] for box in boxes))


@dataclass
class Cluster:
    doc_id: str
    target_id: str
    cluster_id: str
    bbox: tuple
    strokes: list
    updated_at: int

    def summary(self):
        return {"cluster_id": self.cluster_id, "bbox": as_bbox(self.bbox),
                "strokeCount": len(self.strokes), "updatedAt": self.updated_at}

    def source_hash(self):
        geometry = [[stroke.get(key) for key in ("id", "points", "brush", "snappedShape", "pressureGamma")]
                    for stroke in self.strokes]
        return sha256(json.dumps(geometry, sort_keys=True, separators=(",", ":")).encode()).hexdigest()

    def transcription(self):
        expected_members = None
        expected_fingerprint = None
        last_edit = max(stroke.get("updatedAt", 0) for stroke in self.strokes)
        candidates = []
        for stroke in self.strokes:
            value = stroke.get("transcription")
            if not (isinstance(value, dict) and value.get("clusterId") == self.cluster_id
                    and isinstance(value.get("text"), str) and isinstance(value.get("updatedAt"), int)
                    and value["updatedAt"] >= last_edit
                    and value.get("source") in {"local-ocr", "cloud-vlm"}):
                continue
            members = value.get("strokeIds")
            if isinstance(members, list):
                if expected_members is None:
                    expected_members = sorted(stroke["id"] for stroke in self.strokes)
                matches = all(isinstance(member, str) for member in members) and sorted(members) == expected_members
            else:
                if expected_fingerprint is None:
                    expected_fingerprint = stroke_fingerprint(stroke["id"] for stroke in self.strokes)
                matches = (value.get("strokeCount"), value.get("strokeHash")) == expected_fingerprint
            if matches:
                candidates.append(value)
        return max(candidates, key=lambda value: (value["source"] == "cloud-vlm", value["updatedAt"]), default=None)


def _components(rows):
    """Group connected unassigned strokes while retaining persisted OCR cluster identities."""
    rows = sorted(rows, key=lambda row: row[1]["id"])
    boxes = [tuple(stroke["bbox"][key] for key in BOX_KEYS) for _, stroke in rows]
    parent = list(range(len(rows)))
    labels = [stroke.get("cluster_id") or None for _, stroke in rows]

    def root(index):
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    def join(left, right):
        left, right = sorted((root(left), root(right)))
        if left != right and (not labels[left] or not labels[right] or labels[left] == labels[right]):
            parent[right] = left
            labels[left] = labels[left] or labels[right]

    labelled = {}
    for index, label in enumerate(labels):
        if label:
            join(index, labelled.setdefault(label, index))

    active = []
    for index in sorted(range(len(rows)), key=lambda index: boxes[index][0]):
        x0, y0, _, y1 = boxes[index]
        active = [other for other in active if boxes[other][2] + 32 >= x0]
        for other in active:
            if boxes[other][1] <= y1 + 32 and boxes[other][3] >= y0 - 32:
                join(other, index)
        active.append(index)

    members = defaultdict(list)
    for index in range(len(rows)):
        members[root(index)].append(index)
    for anchor, indices in members.items():
        cluster_id = labels[anchor] or f'ocr:{rows[anchor][1]["id"]}'
        yield cluster_id, union_boxes([boxes[index] for index in indices]), [rows[index] for index in indices]


def clusters_for(stroke_rows):
    targets = defaultdict(list)
    for doc_id, timestamp, stroke in stroke_rows:
        if (stroke.get("targetId") and stroke.get("layerId") != "ai-notes"
                and stroke.get("brush", {}).get("kind") not in {"highlighter", "eraser"}
                and (stroke.get("points") or stroke.get("_has_points"))
                and all(key in (stroke.get("bbox") or {}) for key in BOX_KEYS)):
            targets[(doc_id, stroke["targetId"])].append((timestamp, stroke))
    clusters = [Cluster(doc_id, target, cluster_id, bbox, [stroke for _, stroke in rows],
                        max(entity_timestamp(timestamp, stroke) for timestamp, stroke in rows))
                for (doc_id, target), strokes in targets.items() for cluster_id, bbox, rows in _components(strokes)]
    count = Counter(cluster.cluster_id for cluster in clusters)
    for cluster in clusters:
        if count[cluster.cluster_id] > 1:
            scope = json.dumps([cluster.doc_id, cluster.target_id, cluster.cluster_id])
            cluster.cluster_id = f"ink:{sha256(scope.encode()).hexdigest()}"
    return sorted(clusters, key=lambda c: (c.doc_id, c.target_id, c.bbox[1], c.bbox[0], c.cluster_id))


def find_cluster(clusters, cluster_id):
    for cluster in clusters:
        if cluster.cluster_id == cluster_id:
            return cluster
    raise ValueError(f"Unknown cluster: {cluster_id}")


def save_transcription(db, owner, cluster, item, timestamp):
    signature = cluster.source_hash()
    embedded = cluster.transcription()
    if embedded and embedded["source"] == "cloud-vlm" and item["source"] == "local-ocr":
        return False
    if not db.sync_service.index_transcription(db.execute, db.actor, cluster.doc_id, cluster.target_id,
                                               cluster.cluster_id, as_bbox(cluster.bbox), signature, item, timestamp):
        return False
    stroke_count, stroke_hash = stroke_fingerprint(stroke["id"] for stroke in cluster.strokes)
    transcription = {"clusterId": cluster.cluster_id, "bbox": as_bbox(cluster.bbox),
                     "strokeCount": stroke_count, "strokeHash": stroke_hash, "updatedAt": timestamp,
                     "text": item["text"], "latex": item["latex"], "source": item["source"]}
    strokes = [{**stroke, "dirty": False, "cluster_id": cluster.cluster_id,
                "transcription": transcription, "updatedAt": timestamp} for stroke in cluster.strokes]
    append_strokes(db, owner, cluster.doc_id, strokes, timestamp)
    return True
