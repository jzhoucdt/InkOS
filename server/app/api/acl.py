"""Tree ACL administration and capability link resolution."""

from contextlib import contextmanager
import hashlib
import secrets
from typing import Literal
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field, model_validator
from starlette.concurrency import run_in_threadpool

from ..services.acl_service import PermissionDeniedError, UserIdentity
from ..services.collab_policy import link_access


Resource = Literal["folder", "workspace", "document", "canvas"]


class Inheritance(BaseModel):
    inherit: bool
    parentResKind: Resource | None = None
    parentResId: str | None = Field(None, min_length=1)
    clearOverrides: bool = False


class Grant(BaseModel):
    principalId: str = Field(min_length=1, max_length=512)
    principalKind: Literal["user", "group", "public"] = "user"
    role: Literal["owner", "admin", "editor", "commenter", "viewer"]
    expiresAt: int | None = None


class Link(BaseModel):
    enabled: bool | None = None
    role: Literal["viewer", "commenter", "editor"] = "viewer"
    expiresAt: int | None = None
    permission: Literal["off", "view", "edit"] | None = None

    @model_validator(mode="after")
    def normalize_permission(self) -> "Link":
        if self.permission is not None:
            self.enabled = self.permission != "off"
            self.role = "editor" if self.permission == "edit" else "viewer"
        elif self.enabled is None:
            raise ValueError("Either enabled or permission is required")
        return self


def permanent_url(kind, resource_id, node_id):
    return "/w/" + quote(resource_id, safe="") if kind == "workspace" else "/n/" + node_id


def link_info(link):
    return {"token": link["token"], "role": link["role"], "expiresAt": link["expires_at"]}


def has_dailyos_profiles(db, run):
    if getattr(db, "postgres", False):
        return run("SELECT to_regclass('dailyos_profiles') AS tbl").fetchone()["tbl"] is not None
    return run("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dailyos_profiles'").fetchone() is not None


def user_display_name(run, principal_id, has_profiles):
    if has_profiles:
        profile = run("SELECT nickname, phone FROM dailyos_profiles WHERE account_id = ?", (principal_id,)).fetchone()
        if profile:
            name = (profile["nickname"] or "").strip() or (profile["phone"] or "").strip()
            if name:
                return name

    account = run("SELECT username FROM accounts WHERE id = ?", (principal_id,)).fetchone()
    if account:
        username = account["username"].strip()
        if username and not username.startswith("oidc-"):
            return username

    identity = run(
        "SELECT email, phone FROM user_identities WHERE local_user_id = ? ORDER BY created_at DESC LIMIT 1",
        (principal_id,),
    ).fetchone()
    if identity:
        name = (identity["email"] or "").strip() or (identity["phone"] or "").strip()
        if name:
            return name

    if principal_id.startswith("dailyos:"):
        return "用户 " + principal_id.removeprefix("dailyos:")[:8]
    return principal_id


def register_acl_routes(app, db, acl, owner):
    router = APIRouter(prefix="/api/acl")
    path = "/nodes/{res_kind}/{res_id}"

    def unified_share(run, workspace_id):
        account = db.workspace_owner(run, workspace_id, None)
        share = db.current_workspace_share(account, workspace_id, run=run) if account else None
        return share if share and share.get("link_access") is not None else None

    def describe(run, node, user):
        kind, key, node_id = node["res_kind"], node["res_id"], node["id"]
        role = acl.resolve_effective_role(user, kind, key, run=run)
        if not role:
            raise HTTPException(403, "Access denied")
        admin = role in {"owner", "admin"}
        link = db.active_link(run, node_id) if admin else None
        modern = unified_share(run, key) if admin and kind == "workspace" else None
        if modern:
            mode = link_access(modern)
            link = ({"token": modern["unified_token"], "role": "editor" if mode == "auth_edit" else "viewer",
                     "expires_at": modern["expires_at"]} if mode != "off" else None)
        entries = []
        if admin:
            has_profiles = has_dailyos_profiles(db, run)
            for row in run("SELECT * FROM acl_entries WHERE node_id = ? ORDER BY principal_id", (node_id,)):
                display_name = row["principal_id"]
                if row["principal_kind"] == "user":
                    profile = db.collaboration_profile(run, row["principal_id"])
                    display_name = (profile["display_name"] or row["principal_id"]) if profile else (
                        user_display_name(run, row["principal_id"], has_profiles)
                    )
                entries.append({
                    "principalId": row["principal_id"], "principalKind": row["principal_kind"],
                    "displayName": display_name,
                    "role": row["role"], "grantedBy": row["granted_by"],
                    "grantedAt": row["granted_at"], "expiresAt": row["expires_at"],
                })
        return {
            "nodeId": node_id, "resKind": kind, "resId": key, "parentId": node["parent_id"],
            "inherit": bool(node["inherit"]), "effectiveRole": role,
            "isOverridden": not node["inherit"] or any(entry["role"] != "owner" for entry in entries),
            "permanentUrl": permanent_url(kind, key, node_id),
            "permanentLink": link_info(link) if link else None, "entries": entries,
        }

    @contextmanager
    def edit(kind, key, user, *, create=True):
        try:
            with db.acl_write() as run:
                node = db.get_acl_node(kind, key, run=run)
                if node:
                    acl.assert_can_admin(UserIdentity(user), kind, key, run=run)
                elif create:
                    # A legacy resource can only be registered by its existing owner.
                    resource = run(
                        "SELECT owner FROM metadata WHERE id = ? AND kind IN ('documents', 'folders') AND owner <> ?",
                        (key, user),
                    ).fetchone()
                    if resource:
                        raise HTTPException(403, "Access denied")
                    node = db.upsert_acl_node(kind, key, owner=user, run=run)
                else:
                    raise HTTPException(404, "Unknown node")
                yield run, node
        except PermissionDeniedError as exc:
            raise HTTPException(403, "Access denied") from exc
        acl.invalidate()

    @router.get(path)
    def get_node(res_kind: Resource, res_id: str, user: str = Depends(owner)):
        with db.transaction(consistent_read=True) as run:
            node = db.get_acl_node(res_kind, res_id, run=run)
            if node:
                return describe(run, node, user)
            meta_kind = "folders" if res_kind == "folder" else "documents"
            owned = (
                res_kind in ("workspace", "document", "folder")
                and run(
                    "SELECT 1 FROM metadata WHERE id = ? AND kind = ? AND owner = ?",
                    (res_id, meta_kind, user),
                ).fetchone()
                is not None
            )
            if not owned:
                raise HTTPException(404, "Unknown node")
        # Lazily register a legacy workspace/document/folder owned by the caller.
        with db.acl_write() as run:
            node = db.get_acl_node(res_kind, res_id, run=run)
            if not node:
                node = db.upsert_acl_node(res_kind, res_id, owner=user, run=run)
            result = describe(run, node, user)
        acl.invalidate()
        return result

    @router.put(path + "/inherit")
    def inherit(res_kind: Resource, res_id: str, body: Inheritance, user: str = Depends(owner)):
        if bool(body.parentResId) != bool(body.parentResKind):
            raise HTTPException(422, "Both parent fields are required")
        with edit(res_kind, res_id, user) as (run, node):
            parent_id = node["parent_id"]
            if body.parentResKind:
                parent = db.get_acl_node(body.parentResKind, body.parentResId, run=run)
                if not parent:
                    raise HTTPException(404, "Unknown parent")
                acl.assert_can_admin(UserIdentity(user), body.parentResKind, body.parentResId, run=run)
                parent_id = parent["id"]
            try:
                updated = db.upsert_acl_node(res_kind, res_id, parent_id, body.inherit,
                                             clear_overrides=body.clearOverrides, run=run)
            except ValueError as exc:
                raise HTTPException(422, str(exc)) from exc
            return describe(run, updated, user)

    def check_owner_grant(run, node, user, principal_id, role=None):
        current = run("SELECT role FROM acl_entries WHERE node_id = ? AND principal_id = ?",
                      (node["id"], principal_id)).fetchone()
        if role == "owner" or (current and current["role"] == "owner"):
            if acl.resolve_effective_role(user, node["res_kind"], node["res_id"], run=run) != "owner":
                raise HTTPException(403, "Only the owner can manage ownership")
            if principal_id == user and role != "owner":
                raise HTTPException(403, "Cannot remove your own ownership")

    @router.post(path + "/entries")
    def grant(res_kind: Resource, res_id: str, body: Grant, user: str = Depends(owner)):
        with edit(res_kind, res_id, user) as (run, node):
            check_owner_grant(run, node, user, body.principalId, body.role)
            db.upsert_acl_entry(node["id"], body.principalId, body.principalKind, body.role, user,
                                body.expiresAt, run=run)
            return describe(run, node, user)

    @router.delete(path + "/entries/{principal_id}")
    async def revoke(res_kind: Resource, res_id: str, principal_id: str, user: str = Depends(owner)):
        def remove():
            with edit(res_kind, res_id, user, create=False) as (run, node):
                check_owner_grant(run, node, user, principal_id)
                workspace_owner = db.workspace_owner(run, res_id, None) if res_kind == "workspace" else None
                member = run("SELECT principal_kind FROM acl_entries WHERE node_id = ? AND principal_id = ?",
                             (node["id"], principal_id)).fetchone()
                detached = workspace_owner and member and member["principal_kind"] == "user"
                if detached:
                    db.remove_workspace_member(workspace_owner, res_id, principal_id, "keep", run=run)
                else:
                    db.delete_acl_entry(node["id"], principal_id, run=run)
                return describe(run, node, user), detached

        result, disconnected = await run_in_threadpool(remove)
        share_service = getattr(app.state, "share_service", None)
        if disconnected and share_service:
            await share_service.disconnect_member(res_id, principal_id)
        return result

    @router.put(path + "/link")
    async def set_link(res_kind: Resource, res_id: str, body: Link, user: str = Depends(owner)):
        def save():
            with edit(res_kind, res_id, user, create=body.enabled) as (run, node):
                modern = unified_share(run, res_id) if res_kind == "workspace" else None
                if modern:
                    token = secrets.token_urlsafe(32)
                    mode = "off" if not body.enabled else "auth_edit" if body.role == "editor" else "auth_view"
                    modern = db.set_workspace_share_policy(
                        modern["owner"], res_id, new_id="share_" + secrets.token_urlsafe(16), token=token,
                        token_hash=hashlib.sha256(token.encode()).hexdigest(),
                        changes={"link_access": mode, "expires_at": body.expiresAt}, run=run,
                    )
                else:
                    db.set_permanent_link(node["id"], body.enabled, body.role, body.expiresAt, user, run=run)
                return describe(run, node, user), modern

        result, share = await run_in_threadpool(save)
        share_service = getattr(app.state, "share_service", None)
        if share and share_service:
            await share_service.configure_workspace_share(share)
        return result

    @router.get("/links/{token}")
    async def resolve_link(token: str, request: Request):
        row = await run_in_threadpool(db.resolve_permanent_link, token)
        if row and row["res_kind"] == "workspace":
            with db.transaction() as run:
                if unified_share(run, row["res_id"]):
                    raise HTTPException(404, "Unknown or expired link")
        if row is None:
            share_service = getattr(app.state, "share_service", None)
            if share_service is None:
                raise HTTPException(404, "Unknown or expired link")
            await app.state.authorize_explicit_request(request)
            share = await run_in_threadpool(lambda: share_service.authorize_share(request, token=token))
            if not share.get("unified_token"):
                raise HTTPException(404, "Unknown or expired link")
            node = await run_in_threadpool(db.get_acl_node, "workspace", share["workspace_id"])
            if node is None:
                raise HTTPException(404, "Unknown or expired link")
            role = await run_in_threadpool(share_service._require_role, share, request.state.share_viewer)
            return {"token": token, "role": role, "expiresAt": share["expires_at"], "nodeId": node["id"],
                    "resKind": "workspace", "resId": node["res_id"],
                    "permanentUrl": permanent_url("workspace", node["res_id"], node["id"])}
        return {
            **link_info(row), "nodeId": row["node_id"], "resKind": row["res_kind"], "resId": row["res_id"],
            "permanentUrl": permanent_url(row["res_kind"], row["res_id"], row["node_id"]),
        }

    @router.get("/workspaces/{workspace_id}/accessible-nodes")
    def accessible(workspace_id: str, candidates: list[str] | None = Query(None), user: str = Depends(owner)):
        if not db.get_acl_node("workspace", workspace_id):
            raise HTTPException(404, "Unknown workspace")
        role = acl.resolve_effective_role(user, "workspace", workspace_id)
        if candidates is None:
            requested = {node["id"] for node in db.acl_descendants(workspace_id)}
        else:
            requested = {key.strip() for group in candidates for key in group.split(",") if key.strip()}
        nodes = acl.list_accessible_nodes(user, workspace_id, requested)
        if not role and not nodes:
            raise HTTPException(403, "Access denied")
        return {
            "workspaceId": workspace_id, "effectiveRole": role,
            "isPartial": not role or len(nodes) != len(requested),
            "allowedNodeIds": [node["nodeId"] for node in nodes], "nodes": nodes,
        }

    app.include_router(router)
