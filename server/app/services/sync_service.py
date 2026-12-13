"""One transactional write path for sync, room edits and MCP."""

import json
import time
from uuid import uuid4

from ..db import SHARE_ANNOTATIONS, SNAPSHOT_COLLECTION, Database, wire_operation
from ..transcription import normalize_operation_transcription
from .acl_service import AclService, PermissionDeniedError, UserIdentity
from .spatial_index import SpatialIndex
from .workspace_operations import WorkspaceOperations


_SPATIAL_INDEX = SpatialIndex()


class ConflictError(ValueError):
    def __init__(self, entity_id, your_base, current_cursor, conflicting_author):
        super().__init__("Entity has changed since the supplied base version")
        self.entity_id = entity_id
        self.your_base = your_base
        self.current_cursor = current_cursor
        self.conflicting_author = conflicting_author


def resolve_target(db, run, op):
    """Only a registered resource path can select a shared namespace."""
    collection = op["collection"]
    if collection == "folders":
        kind, key = "folder", op["entityId"]
    elif collection == "workspaces":
        kind, key = "workspace", op["entityId"]
    else:
        kind = "document"
        key = op["entityId"] if collection == "documents" else op["documentId"]
    node = db.get_acl_node(kind, key, run=run)
    if not node and kind == "document":
        for candidate in ("canvas", "workspace"):
            node = db.get_acl_node(candidate, key, run=run)
            if node:
                kind = candidate
                break
    workspace = None
    seen = set()
    while node and node["id"] not in seen:
        seen.add(node["id"])
        if node["res_kind"] == "workspace":
            workspace = node["res_id"]
            break
        if not node["parent_id"]:
            break
        node = run("SELECT * FROM acl_nodes WHERE id = ?", (node["parent_id"],)).fetchone()
    return kind, key, workspace


class SyncService(WorkspaceOperations):
    def __init__(self, db: Database, acl_service: AclService, share_room_hub=None):
        self.db = db
        self.acl = acl_service
        self.share_room_hub = share_room_hub
        self.spatial_index = _SPATIAL_INDEX

    def assert_mcp_session(self, run, actor):
        if actor.via == "mcp" and not actor.scopes.intersection({"write", "admin", "write_any_layer"}):
            raise PermissionDeniedError("Read-only MCP token")
        if actor.token_hash:
            session = self.db.get_mcp_session(actor.token_hash, run=run)
            if (not session or session["revoked_at"] is not None or session["scope"] != actor.scope
                    or session["user_id"] != actor.user_id or session["workspace_id"] != actor.workspace_id
                    or (session["expires_at"] is not None and session["expires_at"] <= time.time())):
                raise PermissionDeniedError("MCP session expired or changed")

    def _authorize_target(self, run, actor, op):
        kind, key, workspace = resolve_target(self.db, run, op)
        if actor.workspace_id and workspace != actor.workspace_id:
            raise PermissionDeniedError("Outside token workspace")
        self.acl.assert_can_write(actor, kind, key, run=run)
        return workspace

    def _check_layers(self, run, actor, op, previous, workspace):
        ai_layer = f"ai-{actor.user_id}"
        restricted = "write_any_layer" not in actor.scopes
        value = op.get("value") or {}
        if op["collection"] == "documents" and op["action"] == "put" and restricted:
            before = (previous or {}).get("layers") or []
            after = value.get("layers") or []
            if before == after:
                return

            def other_layers(layers):
                if not isinstance(layers, list) or not all(
                    isinstance(item, dict) and isinstance(item.get("id"), str) for item in layers
                ):
                    raise PermissionDeniedError("Invalid document layers")
                return [layer for layer in layers if layer.get("id") != ai_layer or not layer.get("isAiLayer")]

            if (other_layers(before) != other_layers(after)
                    or len({layer["id"] for layer in after}) != len(after)):
                raise PermissionDeniedError("MCP cannot change other layers")
            return
        if op["collection"] not in SHARE_ANNOTATIONS:
            return
        if actor.token_hash and op["action"] == "put" and not value.get("layerId"):
            value = op["value"] = {**value, "layerId": op.get("layerId") or ai_layer}
        layers = set()
        for source in (op, value, previous or {}):
            layer = source.get("layerId")
            if layer is not None:
                if not isinstance(layer, str) or not layer:
                    raise PermissionDeniedError("Invalid layer ID")
                layers.add(layer)
        if restricted:
            allowed = {ai_layer}
            if not actor.token_hash:
                allowed.add("ai-notes")
            # Old GUI entities may omit layerId. Treat those as human content
            # even if the replacement claims to be on the caller's AI layer.
            if layers - allowed or (actor.token_hash and previous is not None and not previous.get("layerId")):
                raise PermissionDeniedError("MCP writes require the caller's AI layer")
        if not layers:
            return
        document = self.db.entity_history(run, actor.user_id, "documents", op["documentId"], workspace,
                                          document_id=op["documentId"])
        if document:
            metadata = json.loads(document["payload"]).get("value") or {}
            for layer in metadata.get("layers") or []:
                if layer.get("id") in layers and (layer.get("locked") or (restricted and not layer.get("isAiLayer"))):
                    raise PermissionDeniedError("Layer is locked or reserved for human edits")

    def apply_operation(self, op, actor: UserIdentity):
        return self.apply_batch([op], actor)[0]

    def apply_batch(self, ops, actor: UserIdentity, *, publish=True, validate=None, share_id=None,
                    pending_publications=None, _plan=None):
        operations = []
        for op in ops:
            raw = op.model_dump(exclude_unset=True) if hasattr(op, "model_dump") else op
            operations.append(normalize_operation_transcription(wire_operation(raw)))
        batch_id = "b_" + uuid4().hex
        owner = actor.user_id
        initial_versions = {}

        def prepare(run, op):
            nonlocal owner
            self.assert_mcp_session(run, actor)
            workspace = self._authorize_target(run, actor, op)
            if workspace and actor.via == "mcp":
                owner = self.db.workspace_owner(run, workspace, actor.user_id)
            old = self.db.entity_history(run, actor.user_id, op["collection"], op["entityId"], workspace,
                                         document_id=op["documentId"])
            previous = None
            if old:
                winner = json.loads(old["payload"])
                if winner["documentId"] != op["documentId"] and op["collection"] != "documents":
                    self._authorize_target(run, actor, winner)
                previous = winner.get("value")
            base = op.get("baseVersion")
            # Multiple operations on one entity share a pre-transaction base
            # but each operation records its own immediate previous value.
            key = workspace, op["collection"], op["entityId"]
            cursor, author = initial_versions.setdefault(
                key, (old["latest_cursor"], old["latest_author"]) if old else (0, None),
            )
            stale = base is not None and cursor > base
            annotate = actor.via == "mcp" or op.get("batchId") or base is not None
            retry = None
            if stale or (annotate and not op.get("batchId") and old):
                retry = run("SELECT batch_id FROM operations WHERE owner = ? AND op_id = ?",
                            (actor.user_id, op["opId"])).fetchone()
            if stale and not retry:
                raise ConflictError(op["entityId"], base, cursor, author)
            if actor.via == "mcp":
                self._check_layers(run, actor, op, previous, workspace)
            if annotate:
                group = op.get("batchId") or (retry and retry["batch_id"]) or batch_id
                op.update(authorUserId=actor.user_id, via=actor.via, batchId=group)
            return (
                actor.user_id, actor.via, op.get("batchId") or batch_id, base,
                json.dumps(previous) if previous is not None else None,
                "shared" if workspace else "personal", workspace or actor.user_id,
            )

        cursors = self.db.append_operations(
            actor.user_id, operations, prepare=prepare, warm_bundles=True, validate=validate,
            share_id=share_id, persist_snapshots=actor.via == "mcp" or _plan is not None, plan=_plan,
        )
        if publish and cursors:
            self.publish(operations, cursors, owner=owner)
        else:
            self.spatial_index.invalidate(operations)
            if pending_publications is not None and cursors:
                pending_publications.append((operations, cursors))
        return cursors

    def publish(self, ops, cursors, *, owner=None):
        self.spatial_index.invalidate(ops)
        if self.share_room_hub is None:
            return
        if hasattr(self.share_room_hub, "broadcast_batch"):
            if owner is None and cursors:
                with self.db.transaction() as run:
                    row = run("SELECT owner FROM operations WHERE cursor = ?", (cursors[0],)).fetchone()
                    owner = row["owner"] if row else None
            self.share_room_hub.broadcast_batch(owner, ops)
            return
        for op, cursor in zip(ops, cursors, strict=True):
            if op["collection"] != SNAPSHOT_COLLECTION:
                self.share_room_hub.broadcast(op["documentId"], op, cursor)

    def revert_batch(self, batch_id, actor, skip_modified=True):
        """Return compensation cursors for existing sync callers."""
        cursors, _ = self._revert(batch_id, actor, skip_modified)
        return cursors

    def revert_batch_detailed(self, batch_id, actor, skip_modified=True, *, publish=True, pending_publications=None):
        _, result = self._revert(batch_id, actor, skip_modified, publish=publish,
                                 pending_publications=pending_publications)
        return result

    def _revert(self, batch_id, actor, skip_modified, **options):
        result = {"batchId": batch_id, "reverted": [], "skipped": []}

        def plan(run):
            self.assert_mcp_session(run, actor)
            entities = {}
            for row in self.db.batch_operations(actor.user_id, batch_id, run=run):
                op = json.loads(row["payload"])
                self._authorize_target(run, actor, op)
                key = row["ops_namespace"], row["namespace_id"], op["collection"], op["entityId"]
                first, _ = entities.get(key, (row, None))
                entities[key] = first, row
            inverse = []
            for first, last in entities.values():
                op = json.loads(last["payload"])
                _, _, namespace = resolve_target(self.db, run, op)
                current = self.db.entity_history(run, actor.user_id, op["collection"], op["entityId"], namespace,
                                                 document_id=op["documentId"])
                if not current or (skip_modified and current["latest_cursor"] != last["cursor"]):
                    result["skipped"].append({"entityId": op["entityId"], "reason": "modified_after_batch"})
                    continue
                previous = json.loads(first["previous_value"]) if first["previous_value"] is not None else None
                timestamp = max(int(time.time() * 1000), json.loads(current["payload"])["timestamp"] + 1)
                inverse.append({
                    "opId": uuid4().hex, "documentId": json.loads(first["payload"])["documentId"],
                    "entityId": op["entityId"], "collection": op["collection"],
                    "action": "put" if previous is not None else "delete", "value": previous,
                    "timestamp": timestamp, "baseVersion": current["latest_cursor"],
                })
                result["reverted"].append(op["entityId"])
            return inverse

        cursors = self.apply_batch([], actor, _plan=plan, **options)
        return cursors, result
