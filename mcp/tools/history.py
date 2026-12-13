"""Workspace discovery, snapshots and compensation through the sync service."""

import json
from typing import Literal

from server.app.services.acl_service import PermissionDeniedError
from server.app.services.mcp_tokens import _limit_scope

from ..ink_store import (
    append_operations, create_workspace_snapshot, document_id_for_target, list_workspace_snapshots,
    make_operation, millis, resolve_workspace, workspace_entities,
)
from .common import COLLECTIONS, Id, batch_id, check_document, history, session


def workspace_overview(workspaceId: Id | None = None, documentId: Id | None = None) -> dict:
    """List visible workspaces, or inspect a workspace's resources, panes, links and snapshot count."""
    from ..ink_mcp_server import ink_get_workspace_overview

    with session():
        return ink_get_workspace_overview(workspace_id=workspaceId, doc_id=documentId)


def query_permissions(
    workspaceId: Id, resourceKind: Literal["workspace", "folder", "document", "canvas"] = "workspace",
    resourceId: Id | None = None,
) -> dict:
    """Return the caller's current role and effective token scopes, including inherited restrictions."""
    with session() as (store, _):
        key = resourceId or workspaceId
        _, role, _ = store.sync_service.resource_access(store.execute, store.actor, resourceKind, key, workspaceId)
        scopes = _limit_scope(store.actor.scope, role).split(",")
        return {"workspaceId": workspaceId, "resourceKind": resourceKind, "resourceId": key,
                "userId": store.actor.user_id, "role": role, "effectiveRole": role, "scopes": scopes}


def revert_batch(batchId: Id, skipModified: bool = True) -> dict:
    """Compensate this user's batch and report entities changed after its last operation."""
    with session(write=True) as (store, _):
        return store.sync_service.revert_batch_detailed(
            batchId, store.actor, skipModified, publish=False, pending_publications=store.pending_publications,
        )




def _restore(store, owner, workspace, payload):
    root = payload.get("rootDoc")
    if not isinstance(root, dict) or root.get("id") != workspace.id:
        raise ValueError("Invalid workspace snapshot")
    namespace = check_document(store, workspace.id, write=True)
    desired = {("documents", workspace.id): (workspace.id, {**workspace.root, **root})}
    for doc in payload.get("childDocs", []):
        key = doc["id"]
        if key == workspace.id or doc.get("parentWorkspaceId") != workspace.id or not store.visible(key):
            raise PermissionDeniedError("Snapshot document outside workspace")
        if check_document(store, key) != namespace:
            raise PermissionDeniedError("Snapshot document outside workspace")
        desired["documents", key] = (key, doc)
    captured = [name for name in COLLECTIONS if f"{name}ByTarget" in payload]
    for collection in captured:
        for target, values in payload[f"{collection}ByTarget"].items():
            doc_id = document_id_for_target(target)
            if ("documents", doc_id) not in desired:
                raise ValueError("Invalid snapshot target")
            for value in values:
                if value.get("targetId") != target:
                    raise ValueError("Inconsistent snapshot target")
                desired[collection, value["id"]] = (doc_id, value)
    if "spatialLinks" in payload:
        captured.append("spatialLinks")
        for link in payload["spatialLinks"]:
            if link.get("workspaceId") != workspace.id:
                raise ValueError("Invalid snapshot link")
            desired["spatialLinks", link["id"]] = (workspace.id, link)
    current = workspace_entities(store, owner, workspace, captured, full_strokes=True)
    for collection, entries in current.items():
        for doc_id, _, value in entries:
            desired.setdefault((collection, value["id"]), (doc_id, None))
    if "childDocs" in payload:
        for key in workspace.doc_ids:
            desired.setdefault(("documents", key), (key, None))

    group = batch_id()
    ops = []
    for (collection, key), (doc_id, value) in desired.items():
        row = history(store, namespace, doc_id, collection, key)
        prior = json.loads(row["payload"]) if row else {}
        if prior.get("value") == value:
            continue
        timestamp = max(millis(), prior.get("timestamp", 0) + 1)
        op = make_operation(doc_id, collection, key, timestamp, value)
        op.update(batchId=group, baseVersion=row["latest_cursor"] if row else 0)
        ops.append(op)
    cursors = append_operations(store, owner, ops)
    return {"batchId": group if cursors else None, "restored": len(cursors)}


def manage_snapshots(
    operation: Literal["list", "create", "restore", "delete"], workspaceId: Id,
    snapshotId: Id | None = None, label: str = "",
) -> dict:
    """List or create manual snapshots, restore atomically, or delete an operation-log snapshot."""
    with session(write=operation != "list") as (store, owner):
        workspace = resolve_workspace(store, owner, workspace_id=workspaceId)
        if workspace.id != workspaceId:
            raise ValueError("Expected workspace root")
        namespace = check_document(store, workspaceId, write=operation != "list")
        db = store.sync_service.db
        if operation == "list":
            snapshots = list_workspace_snapshots(store, owner, workspace, limit=None)
            snapshots.extend(item for item in db.list_workspace_snapshots(owner, workspaceId)
                             if item["kind"] != "bundle")
            return {"snapshots": sorted(snapshots, key=lambda item: item["createdAt"], reverse=True)}
        if operation == "create":
            snapshot = create_workspace_snapshot(store, owner, workspace, tool="manage_snapshots", manual_label=label)
            return {"snapshotId": snapshot["id"], **{k: v for k, v in snapshot.items() if k != "payload"}}
        if not snapshotId:
            raise ValueError("snapshotId is required")
        row = history(store, namespace, workspaceId, "workspaceSnapshots", snapshotId)
        snapshot = json.loads(row["payload"]).get("value") if row else None
        if not row and operation == "restore":
            snapshot = db.get_workspace_snapshot(owner, snapshotId, workspaceId)
        if not snapshot or snapshot.get("workspaceId") != workspaceId or snapshot.get("kind") == "bundle":
            raise ValueError("Unknown workspace snapshot")
        if operation == "delete":
            timestamp = max(millis(), row["timestamp"] + 1)
            op = make_operation(workspaceId, "workspaceSnapshots", snapshotId, timestamp)
            append_operations(store, owner, [op])
            return {"snapshotId": snapshotId, "deleted": True}
        return {"snapshotId": snapshotId, **_restore(store, owner, workspace, snapshot["payload"])}
