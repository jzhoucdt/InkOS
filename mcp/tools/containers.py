"""MCP operations on InkOS folders, board workspaces, child documents and sharing."""

from hashlib import sha256
import json
import re
from typing import Literal
from pydantic import BaseModel, ConfigDict
from uuid import uuid4

from server.app.services.acl_service import PermissionDeniedError

from ..ink_store import (
    _document_records, _document_resource, _resource_doc_id, append_operations, list_workspaces,
    make_operation, millis, read_blob, resolve_workspace,
)
from .common import Id, session


class WorkspaceConfigPatch(BaseModel):
    """Partial workspace layout configuration with support for newer fields."""
    model_config = ConfigDict(extra="allow")
    layout: str | None = None
    focusedPaneId: str | None = None
    focusedDocId: str | None = None
    panes: list[dict] | None = None
    resources: list[dict] | None = None
    groups: list[dict] | None = None
    ratios: dict | None = None


def _key(key, operation):
    if key:
        return key
    if operation == "create":
        return uuid4().hex
    raise ValueError("A resource ID is required")


def _write(store, owner, collection, key, value, timestamp):
    op = make_operation(key, collection, key, timestamp, value)
    return append_operations(store, owner, [op])[0]


def _folder(store, folder_id, workspace_id):
    service = store.sync_service
    if not workspace_id and not service.db.get_acl_node("folder", folder_id, run=store.execute):
        # Personal folders from clients predating ACL nodes are private to the token owner.
        row = store.execute("SELECT payload FROM metadata WHERE owner = ? AND kind = 'folders' AND id = ?",
                            (store.actor.user_id, folder_id)).fetchone()
        value = json.loads(row["payload"]) if row else None
        return value if value and not value.get("deleted") else None
    _, _, workspace = service.resource_access(store.execute, store.actor, "folder", folder_id, workspace_id)
    row = service.db.entity_history(store.execute, store.actor.user_id, "folders", folder_id,
                                    workspace, document_id=folder_id)
    return json.loads(row["payload"]).get("value") if row else None


def manage_folder(
    operation: Literal["list", "get", "create", "update", "move", "delete"],
    folderId: Id | None = None, name: str | None = None, parentId: Id | None = None,
    workspaceId: Id | None = None,
) -> dict:
    """Create, list, rename, move or delete an empty folder. Move without parentId returns to the root."""
    with session(write=operation not in {"get", "list"}) as (store, owner):
        service, actor = store.sync_service, store.actor
        workspace = workspaceId or actor.workspace_id
        if operation == "list":
            folders = []
            if workspace:
                nodes = service.db.acl_descendants(workspace, run=store.execute)
                keys = [node["res_id"] for node in nodes if node["res_kind"] == "folder"]
            else:
                keys = [row["id"] for row in store.execute(
                    "SELECT id FROM metadata WHERE owner = ? AND kind = 'folders'", (owner,))]
            for folder_id in keys:
                try:
                    folder = _folder(store, folder_id, workspace)
                except PermissionDeniedError:
                    continue
                if folder:
                    folders.append(folder)
            return {"folders": folders}
        key = _key(folderId, operation)
        if operation == "create":
            service.register_container(store.execute, actor, "folder", key, workspace, parentId)
        prior = _folder(store, key, workspace)
        if operation == "create" and prior:
            raise ValueError("Folder already exists")
        if operation != "create" and not prior:
            raise ValueError("Unknown folder")
        if operation == "get":
            return {"folderId": key, "folder": prior}
        if not service.db.get_acl_node("folder", key, run=store.execute):
            service.register_container(store.execute, actor, "folder", key, workspace)
        if operation == "move":
            service.register_container(store.execute, actor, "folder", key, workspace, parentId, move=True)
        timestamp = max(millis(), (prior or {}).get("updatedAt", 0) + 1)
        if operation == "delete":
            node = service.db.get_acl_node("folder", key, run=store.execute)
            for child in store.execute("SELECT * FROM acl_nodes WHERE parent_id = ?", (node["id"],)):
                collection = "folders" if child["res_kind"] == "folder" else "documents"
                row = service.db.entity_history(store.execute, actor.user_id, collection, child["res_id"],
                                                workspace, document_id=child["res_id"])
                if row and json.loads(row["payload"])["action"] != "delete":
                    raise ValueError("Folder is not empty")
            value = None
        else:
            value = dict(prior or {"id": key, "createdAt": timestamp, "parentId": parentId})
            if operation == "move":
                value["parentId"] = parentId
            value.update(name=(name if name is not None else value.get("name", "")).strip(), updatedAt=timestamp)
            if not value["name"]:
                raise ValueError("Folder name is required")
        cursor = _write(store, owner, "folders", key, value, timestamp)
        return {"folderId": key, "folder": value, "cursor": cursor}


def _new_document(key, title, timestamp, *, parent=None, kind="board", digest=None, pages=1, folder=None):
    if not title or not title.strip():
        raise ValueError("Title is required")
    if kind not in {"board", "pdf", "docx"} or not 0 <= pages <= 100_000:
        raise ValueError("Invalid document kind or pageCount")
    return {
        "id": key, "title": title.strip(), "kind": kind, "parentWorkspaceId": parent, "folderId": folder,
        "createdAt": timestamp, "updatedAt": timestamp, "tags": [], "pinned": False, "starred": False,
        "trashedAt": None, "pageCount": pages, "sourceSha256": digest,
        "readingState": {"page": 1, "scrollY": 0, "zoom": 1},
    }


def _initial_config(root):
    return {
        "version": 1, "isStudyWorkspace": True, "layout": "single", "focusedPaneId": "p0",
        "focusedDocId": None, "panes": [{"paneId": "p0", "resourceId": root["id"]}],
        "resources": [_document_resource(root)], "groups": [],
        "ratios": {"split-2": [0.5, 0.5], "split-3-t": {"leftWidth": 0.5, "leftTopHeight": 0.5},
                   "split-3-col": [0.333, 0.334, 0.333]},
    }


def manage_workspace(
    operation: Literal["list", "get", "create", "update", "archive", "delete"],
    workspaceId: Id | None = None, title: str | None = None, folderId: Id | None = None,
    config: WorkspaceConfigPatch | None = None,
) -> dict:
    """Manage a board root and its StudyWorkspaceConfig. Archive marks trashedAt."""
    with session(write=operation not in {"list", "get"}) as (store, owner):
        if operation == "list":
            caller = store.actor.user_id
            workspaces = []
            for item in list_workspaces(store, owner):
                role = store.sync_service.acl.resolve_effective_role(caller, "workspace", item.id, run=store.execute)
                if role:
                    workspaces.append({**item.root, "accessRole": role, "isShared": role != "owner"})
            return {"workspaces": workspaces}
        key = _key(workspaceId or store.actor.workspace_id, operation)
        records = _document_records(store, owner)
        prior = records.get(key)
        if prior and prior.get("parentWorkspaceId"):
            raise ValueError("Expected workspace root")
        if operation == "create" and prior:
            raise ValueError("Workspace already exists")
        if operation != "create" and not prior:
            raise ValueError("Unknown workspace")
        if operation == "get":
            return {"workspaceId": key, "workspace": prior}
        timestamp = max(millis(), (prior or {}).get("updatedAt", 0) + 1)
        if operation == "create":
            store.sync_service.register_container(store.execute, store.actor, "workspace", key, key, folderId)
            value = _new_document(key, title, timestamp, folder=folderId)
            value["workspace"] = _initial_config(value)
        else:
            value = {**prior, "updatedAt": timestamp}
        if operation == "delete":
            members = [doc for doc in records.values() if doc.get("parentWorkspaceId") == key]
            deletes = [make_operation(doc["id"], "documents", doc["id"], max(timestamp, doc["updatedAt"] + 1))
                       for doc in [*members, prior]]
            cursors = append_operations(store, owner, deletes)
            return {"workspaceId": key, "workspace": None, "cursor": cursors[-1]}
        elif operation == "archive":
            value["trashedAt"] = timestamp
        else:
            if title is not None:
                if not title.strip():
                    raise ValueError("Title is required")
                value["title"] = title.strip()
            if config is not None:
                value["workspace"] = {**(value.get("workspace") or _initial_config(value)),
                                      **config.model_dump(exclude_unset=True, exclude_none=True)}
        cursor = _write(store, owner, "documents", key, value, timestamp)
        return {"workspaceId": key, "workspace": value, "cursor": cursor}


def manage_document(
    operation: Literal["list", "get", "create", "update", "delete"], workspaceId: Id,
    documentId: Id | None = None, title: str | None = None, kind: Literal["board", "pdf", "docx"] = "board",
    sourceSha256: str | None = None, pageCount: int = 1, folderId: Id | None = None,
) -> dict:
    """Add, list, rename or remove child documents. PDF and DOCX require an owned source blob's SHA-256."""
    with session(write=operation not in {"list", "get"}) as (store, owner):
        workspace = resolve_workspace(store, owner, workspace_id=workspaceId)
        if workspace.id != workspaceId:
            raise ValueError("Expected workspace root")
        if operation == "list":
            return {"documents": [doc for key, doc in workspace.documents.items() if key != workspaceId]}
        key = _key(documentId, operation)
        prior = workspace.documents.get(key)
        if key == workspaceId or (operation == "create" and prior):
            raise ValueError("Document already exists")
        if operation != "create" and not prior:
            raise ValueError("Unknown child document")
        if operation == "get":
            return {"documentId": key, "document": prior}
        root = workspace.root
        timestamp = max(millis(), root.get("updatedAt", 0) + 1, (prior or {}).get("updatedAt", 0) + 1)
        if operation == "create":
            if kind != "board" or sourceSha256:
                if not sourceSha256 or not re.fullmatch("[0-9a-f]{64}", sourceSha256):
                    raise ValueError("Invalid sourceSha256")
                source = read_blob(store, owner, sourceSha256)
                if source is None or sha256(source).hexdigest() != sourceSha256:
                    raise ValueError("Missing or corrupt source blob")
            store.sync_service.register_container(store.execute, store.actor, "document", key, workspaceId, folderId)
            value = _new_document(key, title, timestamp, parent=workspaceId, kind=kind, digest=sourceSha256,
                                  pages=pageCount, folder=folderId)
        elif operation == "delete":
            value = None
        else:
            if not title or not title.strip():
                raise ValueError("Title is required")
            value = {**prior, "title": title.strip(), "updatedAt": timestamp}
        config = dict(root.get("workspace") or _initial_config(root))
        resources = []
        for item in config.get("resources", []):
            if _resource_doc_id(item) != key:
                resources.append(item)
            elif value:
                resources.append({**item, "label": value["title"]})
        if operation == "create":
            resources.append(_document_resource(value))
        config["resources"] = resources
        if operation == "delete":
            if config.get("focusedDocId") == key:
                config["focusedDocId"] = None
            valid = {item["id"] for item in resources}
            panes = []
            for pane in config.get("panes", []):
                if pane.get("resourceId") in valid:
                    panes.append(pane)
                elif resources:
                    panes.append({**pane, "resourceId": resources[0]["id"]})
            config["panes"] = panes
        updated = {**root, "workspace": config, "updatedAt": timestamp}
        cursors = append_operations(store, owner, [
            make_operation(key, "documents", key, timestamp, value),
            make_operation(workspaceId, "documents", workspaceId, timestamp, updated),
        ])
        return {"documentId": key, "document": value, "cursor": cursors[-1]}


def manage_share(
    operation: Literal["get", "grant", "revoke", "set_link"], workspaceId: Id,
    principalId: Id | None = None, role: Literal["viewer", "commenter", "editor", "admin"] = "viewer",
    enabled: bool = True, expiresAt: int | None = None,
) -> dict:
    """Read sharing, grant or revoke a user, or enable/disable a permanent link. Changes require admin scope."""
    with session(write=operation != "get") as (store, _):
        return store.sync_service.manage_workspace_share(
            store.execute, store.actor, workspaceId, operation, principalId, role, enabled, expiresAt,
        )
