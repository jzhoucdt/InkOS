"""One transactional write path for sync, room edits and MCP."""

import json
import time
from hashlib import sha256
from uuid import uuid4

from ..collab_canvas import (
    CanvasPrivacy, CanvasRuleError, canvas_privacy, collaborator_layer, document_layers, layer_id, layer_owner,
    merge_document_layers, owner_layer,
)
from ..cloud_storage_db import blob_references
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


def target_identity(op):
    """Canonical (res_kind, res_id) lookup key for ACL target resolution."""
    collection = op["collection"]
    if collection == "folders":
        return "folder", op["entityId"]
    if collection == "workspaces":
        return "workspace", op["entityId"]
    return "document", op["entityId"] if collection == "documents" else op["documentId"]


def resolve_target(db, run, op):
    """Only a registered resource path can select a shared namespace."""
    kind, key = target_identity(op)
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
            if actor.delegated_from == "__service__" and actor.token_hash.startswith("service:"):
                return
            session = self.db.get_mcp_session(actor.token_hash, run=run)
            if (not session or session["revoked_at"] is not None
                    or (session["expires_at"] is not None and session["expires_at"] <= time.time())):
                raise PermissionDeniedError("MCP session expired or changed")
            if actor.delegated_from is not None:
                session_scopes = frozenset(session["scope"].replace(",", " ").split())
                if "write" in session_scopes or "admin" in session_scopes:
                    session_scopes = session_scopes | {"read"}
                if (session["user_id"] != actor.delegated_from
                        or session["workspace_id"] is not None
                        or not actor.scopes <= session_scopes):
                    raise PermissionDeniedError("MCP session expired or changed")
            elif (session["scope"] != actor.scope
                    or session["user_id"] != actor.user_id or session["workspace_id"] != actor.workspace_id):
                raise PermissionDeniedError("MCP session expired or changed")

    def _authorize_target(self, run, actor, op, *, target=None):
        kind, key, workspace = target if target is not None else resolve_target(self.db, run, op)
        if actor.workspace_id and workspace != actor.workspace_id:
            raise PermissionDeniedError("Outside token workspace")
        self.acl.assert_can_write(actor, kind, key, run=run)
        return workspace

    def _check_layers(self, run, actor, op, previous, workspace, *, workspace_owner=None):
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
                                          document_id=op["documentId"], workspace_owner=workspace_owner)
        if document:
            metadata = json.loads(document["payload"]).get("value") or {}
            for layer in metadata.get("layers") or []:
                if layer.get("id") in layers and (layer.get("locked") or (restricted and not layer.get("isAiLayer"))):
                    raise PermissionDeniedError("Layer is locked or reserved for human edits")

    def apply_operation(self, op, actor: UserIdentity):
        return self.apply_batch([op], actor)[0]

    def _check_attachment_access(self, run, workspace, owner, actor, value):
        references = blob_references(value)
        if not references:
            return
        digests, args = self.db._ids(references)
        owned = {row["sha256"] for row in run(f"SELECT sha256 FROM blob_owners WHERE owner = ? AND sha256 IN ({digests})",
                                               (actor, args))}
        if owned == references:
            return
        documents = self.db.read_workspace_documents(run, owner, workspace, postgres=self.db.postgres)
        privacy = canvas_privacy(self.db, run, owner, workspace, documents=documents)
        visible = privacy.filter_snapshot({"documents": documents}, actor)
        owned.update(blob_references(visible))
        winners = self.db.read_share_annotation_winners(run, owner, [doc["id"] for doc in documents],
                                                        workspace_id=workspace, blobs_only=True)
        for existing in winners.values():
            if existing["action"] == "put" and (filtered := privacy.filter_op(existing, actor)) is not None:
                owned.update(blob_references(filtered.get("value")))
        if not owned.issuperset(references):
            raise CanvasRuleError("BLOB_SCOPE_FORBIDDEN", "Attachment is outside the visible workspace")

    def apply_batch(self, ops, actor: UserIdentity, *, publish=True, validate=None, share_id=None,
                    pending_publications=None, _plan=None, room_share=None):
        operations = []
        for op in ops:
            raw = op.model_dump(exclude_unset=True) if hasattr(op, "model_dump") else op
            cleaned = wire_operation(raw)
            cleaned.pop("privateOwnerUserId", None)
            if cleaned["collection"] in SHARE_ANNOTATIONS and isinstance(cleaned.get("value"), dict):
                cleaned["value"] = {key: item for key, item in cleaned["value"].items()
                                    if key not in {"authorUserId", "authorName", "privateOwnerUserId"}}
            operations.append(normalize_operation_transcription(cleaned))
        batch_id = "b_" + uuid4().hex
        room_owner = room_share["owner"] if room_share else None
        legacy_room = room_share is not None and room_share.get("link_access") is None
        storage_owner = room_owner if legacy_room else actor.user_id
        owner = storage_owner
        initial_versions = {}
        targets = {}
        authorized_targets = {}
        documents = {}
        workspace_owners = {}
        contexts = {}
        policy_cache = {}
        names = {}
        inserted_layers = set()

        def resolved_target(run, op):
            key = target_identity(op)
            if key not in targets:
                targets[key] = resolve_target(self.db, run, op)
            return targets[key]

        def authorize_target(run, op):
            key = target_identity(op)
            if key not in authorized_targets:
                authorized_targets[key] = self._authorize_target(run, actor, op, target=resolved_target(run, op))
            return authorized_targets[key]

        def resolve_workspace_owner(run, workspace_id, fallback):
            if workspace_id not in workspace_owners:
                workspace_owners[workspace_id] = self.db.workspace_owner(run, workspace_id, None)
            resolved = workspace_owners[workspace_id]
            return resolved if resolved is not None else fallback

        def context(run, op):
            key = op["collection"], op["entityId"] if op["collection"] in {"documents", "workspaces", "folders"} else op["documentId"]
            if key not in contexts:
                _, _, workspace = resolved_target(run, op)
                if room_share and not legacy_room:
                    workspace = room_share["workspace_id"]
                elif workspace is None and op["collection"] in SHARE_ANNOTATIONS + ("documents",):
                    physical_owner = room_owner or actor.user_id
                    row = run("SELECT payload FROM metadata WHERE owner = ? AND kind = 'documents' AND id = ?",
                              (physical_owner, op["documentId"])).fetchone()
                    candidate = json.loads(row["payload"]).get("parentWorkspaceId") if row else None
                    # Governance can be enabled on legacy documents before the ACL tree is populated.
                    candidate = candidate or op["documentId"]
                    if self.db.current_workspace_share(physical_owner, candidate, run=run):
                        workspace = candidate
                canvas_owner = resolve_workspace_owner(run, workspace, room_owner or actor.user_id) if workspace else (
                    room_owner or actor.user_id
                )
                policy_key = canvas_owner, workspace
                if policy_key not in policy_cache:
                    policy_cache[policy_key] = self.db.current_workspace_share(canvas_owner, workspace, run=run) if workspace else None
                contexts[key] = workspace, canvas_owner, policy_cache[policy_key]
            return contexts[key]

        def document_at(run, owner, document_id, workspace):
            doc_key = (owner, document_id, workspace)
            if doc_key not in documents:
                ws_owner = resolve_workspace_owner(run, workspace, owner) if workspace else None
                existing = self.db.entity_history(
                    run, owner, "documents", document_id, workspace,
                    document_id=document_id, workspace_owner=ws_owner,
                )
                if existing:
                    head = json.loads(existing["payload"])
                    documents[doc_key] = (head.get("value"), head["timestamp"])
                else:
                    row = run("SELECT payload FROM metadata WHERE owner = ? AND kind = 'documents' AND id = ?",
                              (owner, document_id)).fetchone()
                    documents[doc_key] = ((json.loads(row["payload"]) if row else None), 0)
            return documents[doc_key]

        def author_name(run, workspace):
            if workspace not in names:
                profile = self.db.collaboration_profile(run, actor.user_id)
                name = actor.author_name or (profile and profile["display_name"])
                if not name:
                    row = run("SELECT username FROM accounts WHERE id = ?", (actor.user_id,)).fetchone()
                    name = row["username"] if row else actor.user_id
                names[workspace] = name
            return names[workspace]

        def bind_child(run, op):
            if room_share or op["collection"] != "documents" or op["action"] != "put":
                return
            key = op["entityId"]
            parent_id = op["value"].get("parentWorkspaceId")
            if not isinstance(parent_id, str) or parent_id == key:
                return
            parent = self.db.get_acl_node("workspace", parent_id, run=run)
            if parent is None:
                return
            _, _, workspace = resolved_target(run, op)
            if workspace == parent_id:
                return
            if workspace is not None:
                raise CanvasRuleError("WORKSPACE_SCOPE_FORBIDDEN", "A document cannot move between workspaces")
            actual_owner = resolve_workspace_owner(run, parent_id, None)
            if actor.user_id != actual_owner:
                raise CanvasRuleError("WORKSPACE_SCOPE_FORBIDDEN", "Only the workspace owner can attach new documents")
            self.db.upsert_acl_node("document", key, parent["id"], run=run)
            contexts.clear()
            targets.clear()
            authorized_targets.clear()

        def plan(run):
            requested = _plan(run) if _plan else operations[:]
            operations.clear()
            planned = []
            shadow = {}
            for op in requested:
                if op["collection"] == "documents" and op["action"] == "put":
                    shadow[op["entityId"]] = op["value"], op["timestamp"]
                elif op["collection"] in SHARE_ANNOTATIONS and op["action"] == "put":
                    workspace, canvas_owner, policy = context(run, op)
                    if policy and policy.get("protect_owner_layer") and actor.user_id != canvas_owner:
                        doc_id = op["documentId"]
                        if doc_id not in shadow:
                            shadow[doc_id] = document_at(run, canvas_owner, doc_id, workspace)
                        document, timestamp = shadow[doc_id]
                        layers = document_layers(document)
                        target = layer_id(op["value"]) or layer_id(op)
                        key = f"collab:{actor.user_id}"
                        requires_layer = target == key or owner_layer(layers, target, canvas_owner)
                        if document and requires_layer and all(layer["id"] != key for layer in layers):
                            new_document = {**document, "layers": [*layers, collaborator_layer(actor.user_id, author_name(run, workspace))]}
                            timestamp = max(timestamp + 1, op["timestamp"])
                            op_id = "collab-layer:" + sha256(f"{actor.user_id}\0{doc_id}\0{op['opId']}".encode()).hexdigest()
                            planned.append({"opId": op_id, "documentId": doc_id, "entityId": doc_id,
                                            "collection": "documents", "action": "put", "value": new_document,
                                            "timestamp": timestamp})
                            inserted_layers.add(op_id)
                            shadow[doc_id] = new_document, timestamp
                planned.append(op)
            return planned

        def prepare(run, op):
            nonlocal owner
            self.assert_mcp_session(run, actor)
            bind_child(run, op)
            workspace, canvas_owner, policy = context(run, op)
            if not room_share:
                authorize_target(run, op)
            if workspace or room_share:
                owner = canvas_owner
            old = self.db.entity_history(run, canvas_owner, op["collection"], op["entityId"], workspace,
                                         document_id=op["documentId"],
                                         workspace_owner=canvas_owner if workspace else None)
            previous = None
            winner = None
            if old:
                winner = json.loads(old["payload"])
                if winner["documentId"] != op["documentId"] and op["collection"] != "documents":
                    if room_share:
                        raise CanvasRuleError("WORKSPACE_SCOPE_FORBIDDEN", "Entity belongs to a different document")
                    authorize_target(run, winner)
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
                            (storage_owner, op["opId"])).fetchone()
            if stale and not retry:
                raise ConflictError(op["entityId"], base, cursor, author)
            if actor.via == "mcp":
                mcp_ws_owner = resolve_workspace_owner(run, workspace, actor.user_id) if workspace else None
                self._check_layers(run, actor, op, previous, workspace, workspace_owner=mcp_ws_owner)
            protect = bool(policy and policy.get("protect_owner_layer"))
            governed = bool(policy and policy.get("link_access") is not None)
            nickname = None
            if op["collection"] == "documents":
                for doc_key in [k for k in documents if k[1] == op["entityId"]]:
                    del documents[doc_key]
                if op["action"] == "put" and op["opId"] not in inserted_layers:
                    value = op["value"]
                    parent = (previous or {}).get("parentWorkspaceId")
                    if parent and workspace and value.get("parentWorkspaceId", parent) != parent:
                        raise CanvasRuleError("WORKSPACE_SCOPE_FORBIDDEN", "A document cannot move between workspaces")
                    if parent and workspace and "parentWorkspaceId" not in value:
                        value = {**value, "parentWorkspaceId": parent}
                    value = op["value"] = merge_document_layers(value, previous, actor.user_id, canvas_owner, protect)
                    if previous is not None and value != previous:
                        privacy = CanvasPrivacy(documents=(previous, value))
                        if privacy.has_private:
                            public_before = privacy.filter_snapshot(previous, None)
                            public_after = privacy.filter_snapshot(value, None)
                            if public_before == public_after:
                                op["privateOwnerUserId"] = actor.user_id
                elif op["action"] == "delete":
                    if protect and actor.user_id != canvas_owner:
                        raise CanvasRuleError("OWNER_LAYER_PROTECTED", "The workspace owner's layer is protected")
                    if any(layer.get("visibility") == "private" for layer in document_layers(previous)):
                        raise CanvasRuleError("PRIVATE_LAYER_FORBIDDEN", "Detach private layers before deleting this document")
            if op["collection"] in SHARE_ANNOTATIONS:
                nickname = author_name(run, workspace)
                if workspace and actor.user_id != canvas_owner and not room_share and op["action"] == "put":
                    self._check_attachment_access(run, workspace, canvas_owner, actor.user_id, op["value"])
                document, _ = document_at(run, canvas_owner, op["documentId"], workspace)
                layers = document_layers(document)
                if winner and winner.get("value"):
                    old_target = layer_id(winner["value"]) or layer_id(winner)
                else:
                    old_target = layer_id(winner or {})
                target = layer_id(op.get("value") or {}) or layer_id(op)
                if target is None and previous is not None:
                    target = old_target
                private_layers = {layer["id"]: layer_owner(layer) or "" for layer in layers
                                  if layer.get("visibility") == "private"}
                old_private = (winner or {}).get("privateOwnerUserId", private_layers.get(old_target))
                new_private = private_layers.get(target)
                if old_private is not None or new_private is not None:
                    if any(private is not None and private != actor.user_id for private in (old_private, new_private)):
                        raise CanvasRuleError("PRIVATE_LAYER_FORBIDDEN", "Private layers belong to their author")
                    if previous is not None and old_private != new_private:
                        raise CanvasRuleError("PRIVATE_LAYER_FORBIDDEN", "An existing element cannot change privacy")
                    op["privateOwnerUserId"] = actor.user_id
                if protect and actor.user_id != canvas_owner:
                    target_owner = owner_layer(layers, target, canvas_owner)
                    old_owner = owner_layer(layers, old_target, canvas_owner)
                    same_write = winner and winner.get("opId") == op["opId"]
                    if previous is not None and (old_owner or (target_owner and not same_write)):
                        raise CanvasRuleError("OWNER_LAYER_PROTECTED", "The workspace owner's layer is protected")
                    if target_owner and op["action"] == "put":
                        target = f"collab:{actor.user_id}"
                if target is not None:
                    if op["action"] == "put":
                        op["value"] = {**op["value"], "layerId": target}
                    elif old_private is not None:
                        op["layerId"] = target
                    if "layerId" in op and op["layerId"] != target:
                        op["layerId"] = target
                if governed or "privateOwnerUserId" in op or (room_share and actor.user_id != room_owner and not actor.user_id.startswith("guest:")):
                    op.update(authorUserId=actor.user_id, authorName=nickname)
                    if op["action"] == "put":
                        original_author = (previous or {}).get("authorUserId") or (winner or {}).get("authorUserId")
                        original_author = original_author or (old and old.get("winner_author"))
                        original_name = (previous or {}).get("authorName") or (winner or {}).get("authorName")
                        original_name = original_name or (old and old.get("winner_author_name"))
                        op["value"] = {**op["value"], "authorUserId": original_author or actor.user_id,
                                       "authorName": original_name or (nickname if original_author in (None, actor.user_id) else original_author)}
            if annotate:
                group = op.get("batchId") or (retry and retry["batch_id"]) or batch_id
                op.update(authorUserId=actor.user_id, via=actor.via, batchId=group)
            return (
                actor.user_id, actor.via, op.get("batchId") or batch_id, base,
                json.dumps(previous) if previous is not None else None,
                "shared" if workspace else "personal", workspace or actor.user_id, nickname,
            )

        cursors = self.db.append_operations(
            storage_owner, operations, prepare=prepare, warm_bundles=True, validate=validate,
            share_id=share_id, share_owner=room_owner, persist_snapshots=actor.via == "mcp" or _plan is not None,
            plan=plan if _plan or any(op["collection"] in SHARE_ANNOTATIONS and op["action"] == "put" for op in operations) else None,
        )
        if publish and cursors:
            self.publish(operations, cursors, owner=owner)
        else:
            self.spatial_index.invalidate(operations)
            if pending_publications is not None and cursors:
                pending_publications.append((operations, cursors))
        return [cursor for op, cursor in zip(operations, cursors, strict=True) if op.get("opId") not in inserted_layers]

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
