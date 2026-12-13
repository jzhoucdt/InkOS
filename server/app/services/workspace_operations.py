"""Workspace administration performed inside SyncService's transaction."""

import json

from ..api.acl import link_info, permanent_url
from .acl_service import PermissionDeniedError


class WorkspaceOperations:
    """Shared resource and sharing operations for the sync service."""

    def _auxiliary_owner(self, run, actor, doc_id):
        self.assert_mcp_session(run, actor)
        workspace = self._authorize_target(run, actor, {"collection": "documents", "entityId": doc_id})
        return self.db.workspace_owner(run, workspace, actor.user_id) if workspace else actor.user_id

    def safety_snapshot(self, run, actor, doc_id, snapshot_id, state):
        """Keep legacy pre-write copies inside the same transaction as the edit."""
        owner = self._auxiliary_owner(run, actor, doc_id)
        if state is None:
            run("DELETE FROM snapshots WHERE owner = ? AND doc_id = ? AND id = ?",
                (owner, doc_id, snapshot_id))
            return
        run("INSERT INTO snapshots (owner, doc_id, id, created_at, state) VALUES (?, ?, ?, ?, ?)",
            (owner, doc_id, snapshot_id, state["metadata"]["capturedAt"], json.dumps(state)))

    def index_transcription(self, run, actor, doc_id, target_id, cluster_id, bbox, signature, item, timestamp):
        """Refresh the legacy search projection before the corresponding stroke sync ops."""
        owner = self._auxiliary_owner(run, actor, doc_id)
        run("""CREATE TABLE IF NOT EXISTS ink_transcriptions (
            owner TEXT NOT NULL, cluster_id TEXT NOT NULL, doc_id TEXT NOT NULL, target_id TEXT NOT NULL,
            bbox TEXT NOT NULL, source_hash TEXT NOT NULL, text TEXT NOT NULL, latex TEXT NOT NULL,
            source TEXT NOT NULL, updated_at BIGINT NOT NULL, PRIMARY KEY (owner, cluster_id))""")
        cursor = run("""INSERT INTO ink_transcriptions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (owner, cluster_id) DO UPDATE SET doc_id = excluded.doc_id, target_id = excluded.target_id,
            bbox = excluded.bbox, source_hash = excluded.source_hash, text = excluded.text, latex = excluded.latex,
            source = excluded.source, updated_at = excluded.updated_at
            WHERE excluded.source_hash != ink_transcriptions.source_hash OR excluded.source = 'cloud-vlm'
               OR ink_transcriptions.source != 'cloud-vlm'""",
            (owner, cluster_id, doc_id, target_id, json.dumps(bbox), signature,
             item["text"], item["latex"], item["source"], timestamp))
        if not cursor.rowcount:
            return False
        if not self.db.postgres:
            run("""CREATE VIRTUAL TABLE IF NOT EXISTS ink_transcriptions_fts USING fts5 (
                owner UNINDEXED, cluster_id UNINDEXED, doc_id UNINDEXED, target_id UNINDEXED, text, latex)""")
            run("DELETE FROM ink_transcriptions_fts WHERE owner = ? AND cluster_id = ?", (owner, cluster_id))
            run("INSERT INTO ink_transcriptions_fts VALUES (?, ?, ?, ?, ?, ?)",
                (owner, cluster_id, doc_id, target_id, item["text"], item["latex"]))
        return True

    def resource_access(self, run, actor, kind, key, workspace_id=None):
        node = self.db.get_acl_node(kind, key, run=run)
        if not node:
            raise ValueError(f"Unknown {kind}")
        root = node
        while root and root["res_kind"] != "workspace" and root["parent_id"]:
            root = run("SELECT * FROM acl_nodes WHERE id = ?", (root["parent_id"],)).fetchone()
        workspace = root["res_id"] if root and root["res_kind"] == "workspace" else None
        if (actor.workspace_id and workspace != actor.workspace_id) or (workspace_id and workspace != workspace_id):
            raise PermissionDeniedError("Outside token workspace")
        role = self.acl.resolve_effective_role(actor.user_id, kind, key, run=run)
        if not role:
            raise PermissionDeniedError("Access denied")
        return node, role, workspace

    def register_container(self, run, actor, kind, key, workspace_id, parent_folder=None, *, move=False):
        """Bind new containers before applying their first sync op in the same transaction."""
        self.assert_mcp_session(run, actor)
        if actor.workspace_id and workspace_id != actor.workspace_id:
            raise PermissionDeniedError("Outside token workspace")
        existing = self.db.get_acl_node(kind, key, run=run)
        if existing:
            _, _, old_workspace = self.resource_access(run, actor, kind, key, workspace_id)
            if old_workspace != workspace_id:
                raise PermissionDeniedError("Cross-workspace move denied")
            self.acl.assert_can_write(actor, kind, key, run=run)
            if not move:
                return
            self.acl.assert_can_admin(actor, kind, key, run=run)
        else:
            collection = "folders" if kind == "folder" else "documents"
            if run("SELECT 1 FROM metadata WHERE kind = ? AND id = ? AND owner <> ?",
                   (collection, key, actor.user_id)).fetchone():
                raise PermissionDeniedError("Resource already exists")
            if kind != "folder" and any(self.db.get_acl_node(other, key, run=run)
                                        for other in ("workspace", "canvas", "document") if other != kind):
                raise ValueError("Resource ID already registered")
        parent_id = None
        if parent_folder or (kind != "workspace" and workspace_id):
            parent_kind, parent_key = ("folder", parent_folder) if parent_folder else ("workspace", workspace_id)
            parent, _, parent_workspace = self.resource_access(run, actor, parent_kind, parent_key)
            if parent_workspace != (None if kind == "workspace" else workspace_id):
                raise PermissionDeniedError("Invalid parent workspace")
            self.acl.assert_can_write(actor, parent_kind, parent_key, run=run)
            parent_id = parent["id"]
        self.db.upsert_acl_node(kind, key, parent_id, inherit=bool(existing["inherit"]) if existing else True,
                                owner=actor.user_id if kind == "workspace" or not parent_id else None, run=run)

    def manage_workspace_share(self, run, actor, workspace_id, operation, principal_id, role, enabled, expires_at):
        node, effective, _ = self.resource_access(run, actor, "workspace", workspace_id)
        admin = effective in {"owner", "admin"} and "admin" in actor.scopes
        node_id = node["id"]
        if operation != "get":
            self.assert_mcp_session(run, actor)
            if not admin:
                raise PermissionDeniedError("Sharing requires admin scope and workspace administration rights")
            if operation == "set_link":
                if role not in {"viewer", "commenter", "editor"}:
                    raise ValueError("Invalid link role")
                self.db.set_permanent_link(node_id, enabled, role, expires_at, actor.user_id, run=run)
            elif operation in {"grant", "revoke"}:
                if not principal_id:
                    raise ValueError("principalId is required")
                previous = run("SELECT role FROM acl_entries WHERE node_id = ? AND principal_id = ?",
                               (node_id, principal_id)).fetchone()
                if role == "owner" or (previous and previous["role"] == "owner"):
                    raise PermissionDeniedError("Ownership cannot be changed through MCP")
                if operation == "grant":
                    self.db.upsert_acl_entry(node_id, principal_id, "user", role, actor.user_id, expires_at, run=run)
                else:
                    self.db.delete_acl_entry(node_id, principal_id, run=run)
            else:
                raise ValueError("Unknown share operation")
            self.acl.invalidate()
        link = self.db.active_link(run, node_id) if admin else None
        entries = []
        if admin:
            entries = [
                {"principalId": entry["principal_id"], "principalKind": entry["principal_kind"],
                 "role": entry["role"], "expiresAt": entry["expires_at"]}
                for entry in run("SELECT * FROM acl_entries WHERE node_id = ? ORDER BY principal_id", (node_id,))
            ]
        return {"workspaceId": workspace_id, "effectiveRole": effective, "entries": entries,
                "permanentUrl": permanent_url("workspace", workspace_id, node_id),
                "permanentLink": link_info(link) if link else None}
