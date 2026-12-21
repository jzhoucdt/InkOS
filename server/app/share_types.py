"""Shared share-room constants, scope types, and validation helpers."""

from dataclasses import dataclass, field
from typing import Any

from fastapi import HTTPException

from .blob_transfer import SHA256_RE
from .collab_canvas import CanvasPrivacy, canvas_authorship, canvas_privacy
from .db_constants import SHARE_ANNOTATIONS
from .services.collab_policy import can_fork_export


SHARE_TOKEN_HEADER = "X-InkOS-Share-Token"
SHARE_SESSION_HEADER = "X-InkOS-Share-Session"
_BLOB_FIELDS = frozenset({"sha256", "sourceSha256", "blobSha256", "imageSha256", "imageBlobHash"})


def _resources(document: dict) -> list[dict]:
    workspace = document.get("workspace")
    resources = workspace.get("resources") if isinstance(workspace, dict) and "resources" in workspace else document.get("resources")
    return [resource for resource in resources if isinstance(resource, dict)] if isinstance(resources, list) else []


def _references(value: Any, fields: frozenset[str]):
    pending = [value]
    while pending:
        item = pending.pop()
        if isinstance(item, dict):
            for key, child in item.items():
                if key in fields:
                    yield child
                if isinstance(child, (dict, list)):
                    pending.append(child)
        elif isinstance(item, list):
            pending.extend(item)


@dataclass(slots=True)
class WorkspaceScope:
    workspace: dict
    documents: dict[str, dict]
    blob_hashes: set[str]
    resource_targets: set[str]
    annotations: dict[str, list[dict]] = field(default_factory=dict)
    versions: dict[str, dict[str, dict]] = field(default_factory=dict)
    cursor: int = 0
    privacy: CanvasPrivacy = field(default_factory=CanvasPrivacy)
    blob_authors: dict[str, set[str]] = field(default_factory=dict)

    def allows_target(self, target: Any) -> bool:
        if not isinstance(target, str):
            return False
        if target in self.documents:
            return True
        prefix, sep, remainder = target.partition(":")
        if sep and prefix == "workspace-canvas":
            doc_id, canvas_sep, canvas_id = remainder.partition(":")
            return bool(canvas_sep and canvas_id and doc_id in self.documents) or target in self.resource_targets
        if sep and prefix in {"board", "pdf-scratch-doc", "pdf-page", "pdf-scratch-page", "docx-page"}:
            if prefix == "pdf-scratch-doc" and target in self.resource_targets:
                return True
            if prefix in {"pdf-page", "pdf-scratch-page", "docx-page"}:
                remainder, _, page = remainder.rpartition(":")
                if not page.isascii() or not page.isdecimal() or page.startswith("0"):
                    return False
            return remainder in self.documents
        return target in self.resource_targets


def resolve_workspace_scope(document_rows: list[dict], workspace_id: str) -> WorkspaceScope:
    documents = {
        doc["id"]: doc for doc in document_rows
        if doc.get("deleted") is not True and doc.get("trashedAt") is None
        and (doc["id"] == workspace_id or doc.get("parentWorkspaceId") == workspace_id)
    }
    workspace = documents.get(workspace_id)
    if workspace is None or workspace.get("parentWorkspaceId") is not None:
        raise HTTPException(404, "Workspace not found")
    resource_targets = {
        resource[key] for resource in _resources(workspace)
        if resource.get("docId") is None or (
            isinstance(resource["docId"], str) and resource["docId"] in documents
        )
        for key in ("id", "targetId", "legacyTargetId") if isinstance(resource.get(key), str)
    }
    hashes = {
        digest for doc in documents.values()
        if isinstance(digest := doc.get("sourceSha256"), str) and SHA256_RE.fullmatch(digest)
    }
    return WorkspaceScope(workspace, dict(sorted(documents.items())), hashes, resource_targets)


def load_workspace_annotations(db, run, owner, scope, *, blobs_only, pending_snapshots=None, viewer=None, privacy=None,
                               legacy_public=False, governed=False):
    privacy = privacy or canvas_privacy(db, run, owner, scope.workspace["id"])
    if blobs_only:
        winners = db.read_share_annotation_winners(run, owner, list(scope.documents), blobs_only=True,
                                                   workspace_id=scope.workspace["id"])
    else:
        winners = db.read_share_annotation_winners_from_snapshot(
            run, owner, scope.workspace["id"], list(scope.documents), pending_snapshots=pending_snapshots,
        )
    if not blobs_only:
        scope.annotations = {collection: [] for collection in SHARE_ANNOTATIONS}
        scope.versions = {collection: {} for collection in SHARE_ANNOTATIONS}
        scope.cursor = db.read_owner_cursor(run, owner, scope.workspace["id"])
    operations = [op for _, op in sorted(winners.items())]
    if governed:
        operations = canvas_authorship(db, run, owner, scope.workspace["id"], operations)
    for op in operations:
        op = privacy.filter_op(op, viewer)
        if op is None:
            continue
        collection = op["collection"]
        if not blobs_only:
            scope.versions[collection][op["entityId"]] = {
                "timestamp": op["timestamp"], "opId": op["opId"], "documentId": op["documentId"],
            }
        value = op.get("value")
        if op["action"] != "put" or not isinstance(value, dict) or value.get("deleted") is True:
            continue
        if not blobs_only:
            if legacy_public and "authorName" in value:
                value = {key: item for key, item in value.items() if key not in {"authorUserId", "authorName"}}
            scope.annotations[collection].append(value)
        if collection in {"images", "clips"}:
            hashes = {
                digest for digest in _references(value, _BLOB_FIELDS)
                if isinstance(digest, str) and SHA256_RE.fullmatch(digest)
            }
            scope.blob_hashes.update(hashes)
            authors = {author for author in (op.get("authorUserId"), value.get("authorUserId")) if isinstance(author, str)}
            for digest in hashes:
                scope.blob_authors.setdefault(digest, set()).update(authors)


def validate_share_operation(db, run, owner, scope: WorkspaceScope, op: dict, *, actor=None) -> bool:
    if op.get("documentId") not in scope.documents:
        return False
    collection, entity_id = op["collection"], op["entityId"]
    if collection == "documents":
        if entity_id not in scope.documents:
            return False
    elif collection not in SHARE_ANNOTATIONS:
        return False
    else:
        previous_document = db.read_share_entity_document(run, owner, collection, entity_id)
        if previous_document is not None and previous_document not in scope.documents:
            return False
    workspace_id = op.get("workspaceId")
    if workspace_id is not None and workspace_id != scope.workspace["id"]:
        return False
    value = op.get("value")
    if value is None:
        return True
    target_scope_value = value
    if collection == "spatialLinks":
        target_scope_value = dict(value)
        for endpoint in ("from", "to"):
            anchor = value.get(endpoint)
            if isinstance(anchor, dict) and anchor.get("kind") == "video-timestamp":
                # Resource anchors use doc:<workspace> instead of a canvas ID.
                if anchor.get("targetId") == f"doc:{scope.workspace['id']}" and anchor.get("docId") == scope.workspace["id"]:
                    target_scope_value[endpoint] = {key: item for key, item in anchor.items() if key != "targetId"}
                continue
            if not isinstance(anchor, dict) or anchor.get("kind") != "document":
                continue
            doc_id = anchor.get("docId")
            if not isinstance(doc_id, str) or not doc_id or anchor.get("targetId") != f"doc:{doc_id}":
                return False
            # The document anchor carries a reference, without granting access to its target.
            target_scope_value[endpoint] = {key: item for key, item in anchor.items() if key != "targetId"}
    if any(not scope.allows_target(target) for target in _references(target_scope_value, frozenset({"targetId", "legacyTargetId"}))):
        return False
    hashes = [digest for digest in _references(value, _BLOB_FIELDS) if digest is not None]
    if any(not isinstance(digest, str) or not SHA256_RE.fullmatch(digest) for digest in hashes):
        return False
    if not scope.blob_hashes.issuperset(hashes):
        visible = scope if actor is None else WorkspaceScope(scope.workspace, scope.documents, set(scope.blob_hashes), scope.resource_targets)
        load_workspace_annotations(db, run, owner, visible, blobs_only=True, viewer=actor)
        if not visible.blob_hashes.issuperset(hashes):
            if not actor or collection not in {"images", "clips"}:
                return False
            missing = set(hashes) - visible.blob_hashes
            owned = db.list_owned_blobs(run, actor, missing)
            if owned != missing:
                return False
    if collection == "documents":
        if any(resource.get("docId") is not None and (
            not isinstance(resource["docId"], str) or resource["docId"] not in scope.documents
        ) for resource in _resources(value)):
            return False
        parent = value.get("parentWorkspaceId")
        return parent is None or (isinstance(parent, str) and parent in scope.documents)
    if collection in {"docRefs", "pageFrames"} and (not isinstance(value.get("docId"), str) or not value["docId"]):
        return False
    fields = ("documentId", "workspaceId", "parentWorkspaceId") if collection in {"docRefs", "pageFrames"} else (
        "documentId", "docId", "workspaceId", "parentWorkspaceId"
    )
    return all(
        value.get(key) is None or (isinstance(value[key], str) and value[key] in scope.documents)
        for key in fields
    )


def _config(share: dict) -> dict:
    config = {
        "permission": share["permission"], "allowMathOcr": bool(share["allow_math_ocr"]),
        "expiresAt": share["expires_at"],
    }
    if share.get("link_access") is not None:
        config.update(link_access=share["link_access"], allow_fork_export=can_fork_export(share),
                      protect_owner_layer=bool(share["protect_owner_layer"]))
    return config


def _viewer_config(share, role):
    config = _config(share)
    if share.get("link_access") is not None:
        config["permission"] = "edit" if role in {"owner", "admin", "editor"} else "view"
        config["allow_fork_export"] = can_fork_export(share, role)
    return config


def _bootstrap_share(share: dict, participants: list[dict], role=None) -> dict:
    return {
        "id": share["id"], "workspaceId": share["workspace_id"], **(_viewer_config(share, role) if role else _config(share)),
        "hasPassword": share["password_hash"] is not None, "activeCount": len(participants),
    }


def build_workspace_bootstrap(scope: WorkspaceScope, share: dict, participants: list[dict], *, role=None) -> dict:
    return {
        "share": _bootstrap_share(share, participants, role),
        "cursor": scope.cursor, "workspace": scope.workspace, "documents": list(scope.documents.values()),
        **scope.annotations, "versions": scope.versions,
        "blobHashes": sorted(scope.blob_hashes), "participants": participants,
    }
