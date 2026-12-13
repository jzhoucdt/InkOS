"""Shared reference-token, transaction and canvas boundaries for both transports."""

from contextlib import closing, contextmanager
import json
import os
from pathlib import Path
from typing import Annotated
from uuid import uuid4

from pydantic import Field

from server.app.db import Database
from server.app.services.acl_service import PermissionDeniedError, TreeAclService
from server.app.services.mcp_tokens import verify_mcp_token
from server.app.services.sync_service import resolve_target
from server.app.services.spatial_index import normalize_bbox
from ..ink_store import as_bbox, database, database_url, parse_target, request_actor

Id = Annotated[str, Field(min_length=1, max_length=512)]
Version = Annotated[int, Field(ge=0)]
Box = dict | list[float]
COLLECTIONS = ("strokes", "notes", "images", "clips", "docRefs", "pageFrames")
INDEX_COLLECTIONS = (*COLLECTIONS, "annotations", "textNotes", "shapes", "vectors")


def reference_identity(credential):
    if not credential:
        raise PermissionDeniedError("An MCP reference token is required")
    with closing(Database(database_url())) as db:
        if not db.postgres and not Path(db.path).is_file():
            raise PermissionDeniedError("Unknown MCP session")
        return verify_mcp_token(credential, db, TreeAclService(db, allow_unregistered=True))


@contextmanager
def session(*, write=False):
    actor = request_actor.get() or reference_identity(os.getenv("INKOS_MCP_TOKEN"))
    if not actor.token_hash or actor.via != "mcp":
        raise PermissionDeniedError("An MCP reference token is required")
    key = request_actor.set(actor)
    try:
        with database(write=write, actor=actor) as (store, owner):
            yield store, owner
    finally:
        request_actor.reset(key)


def batch_id():
    return "b_" + uuid4().hex


def ai_layer(store):
    return "ai-" + store.actor.user_id


def ink_box(box):
    bounds = normalize_bbox(box)
    return as_bbox(bounds[key] for key in ("x1", "y1", "x2", "y2"))


def check_document(store, doc_id, *, write=False):
    sync = store.sync_service
    kind, key, workspace = resolve_target(sync.db, store.execute, {"collection": "documents", "entityId": doc_id})
    if not store.visible(doc_id) or (store.actor.workspace_id and store.actor.workspace_id != workspace):
        raise PermissionDeniedError("Document outside MCP scope")
    check = sync.acl.assert_can_write if write else sync.acl.assert_can_read
    check(store.actor, kind, key, run=store.execute)
    return workspace


def history(store, namespace, doc_id, collection, entity_id):
    return store.sync_service.db.entity_history(store.execute, store.actor.user_id, collection, entity_id,
                                                namespace, document_id=doc_id)


class Canvas:
    """One authorized target in the transaction's stable read snapshot."""

    def __init__(self, store, owner, target_id, *, write=False):
        self.target = target_id
        target = parse_target(target_id)
        if target.kind == "doc":
            raise ValueError("Document anchors are not canvases")
        self.doc_id = target.doc_id
        self.coordinate_system = "page-local" if target.page is not None else "board"
        self.store = store
        self.owner = owner
        self.workspace = check_document(store, self.doc_id, write=write)
        self.head = history(store, self.workspace, self.doc_id, "documents", self.doc_id)
        self.document = json.loads(self.head["payload"]).get("value") if self.head else None
        if not self.document or self.document.get("trashedAt") or self.document.get("deleted"):
            raise ValueError("Unknown or deleted document")
        self.cursor = store.execute("SELECT cursor FROM sync_sequence WHERE id = 1").fetchone()["cursor"]

    def operations(self):
        # Merge personal pre-share heads with current workspace heads before filtering
        # on target. A delete or a move to another page must hide an older winner.
        store = self.store
        document = store.json_field("o.payload", "documentId")
        marks = ", ".join("?" for _ in INDEX_COLLECTIONS)
        sql = f"""WITH ranked AS (
            SELECT h.winner_cursor, ROW_NUMBER() OVER (
                PARTITION BY h.collection, h.entity_id ORDER BY h.timestamp DESC, h.op_id DESC
            ) AS position FROM entity_heads h
            WHERE h.collection IN ({marks}) AND
              ((h.namespace = 'personal' AND h.namespace_id = ?) OR
               (h.namespace = 'shared' AND h.namespace_id = ?))
        ) SELECT o.payload, o.author_user_id FROM ranked r JOIN operations o ON o.cursor = r.winner_cursor
          WHERE r.position = 1 AND ({document}) = ?
          ORDER BY o.cursor"""
        with store.stream(sql, (*INDEX_COLLECTIONS, self.owner, self.workspace, self.doc_id)) as rows:
            for row in rows:
                op = json.loads(row["payload"])
                value = op.get("value") or {}
                if (op["action"] == "put" and not value.get("deleted")
                        and (value.get("targetId") or value.get("canvasTargetId")) == self.target):
                    op["authorUserId"] = row["author_user_id"] or op.get("authorUserId")
                    yield op

    def index(self):
        key = (self.store.db_identity, self.owner, self.workspace, self.store.actor.user_id)
        return self.store.sync_service.spatial_index.for_canvas(key, self.target, self.cursor, self.operations)
