"""Workspace sharing, invitations, independent copies, and detached drafts."""

from collections.abc import Callable
from inspect import isawaitable
import json
import re
import secrets
import time
from typing import Annotated, Literal
from urllib.parse import unquote

from fastapi import Body, Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, SecretStr
from starlette.concurrency import run_in_threadpool

from ..access_guard import AccessError
from ..services.collab_policy import (
    can_fork_export, explicit_role, link_access, public_anon_share_allowed,
    public_anon_share_disabled_detail, share_role,
)
from ..share_rooms import SHARE_SESSION_HEADER, SHARE_TOKEN_HEADER, SlidingWindow, _password_fields, _token_hash


Id = Annotated[str, Field(min_length=1, max_length=512)]
LinkAccess = Literal["off", "invited_only", "auth_view", "auth_edit", "public_view"]
_EMAIL = re.compile(r"[^\s@]+@[^\s@]+\.[^\s@]+")
_PHONE = re.compile(r"\+?[0-9][0-9 ()-]{5,24}")
_MANAGERS = {"owner", "admin"}


class SharePolicy(BaseModel):
    model_config = ConfigDict(hide_input_in_errors=True)

    link_access: LinkAccess
    allow_fork_export: bool | None = None
    protect_owner_layer: bool | None = None
    password: SecretStr | None = None
    expires_at: Annotated[int, Field(ge=0, le=9_007_199_254_740_991)] | None = None


class ForkRequest(BaseModel):
    title: Annotated[str, Field(min_length=1, max_length=512)] | None = None
    share_token: str | None = None
    token: str | None = None
    share_session: str | None = None
    password: SecretStr | None = None


class DraftExport(BaseModel):
    format: Literal["json", "canvas"] = "json"


def workspace_root(run, owner, workspace_id):
    row = run(
        "SELECT payload, timestamp FROM metadata WHERE owner = ? AND kind = 'documents' AND id = ?",
        (owner, workspace_id),
    ).fetchone()
    if row:
        document = json.loads(row["payload"])
        if not document.get("deleted") and document.get("trashedAt") is None and not document.get("parentWorkspaceId"):
            return document, row["timestamp"]
    return None, None


def _role(db, acl, run, owner, workspace_id, account):
    if owner == account:
        return "owner"
    if db.get_acl_node("workspace", workspace_id, run=run) is None:
        return None
    return acl.resolve_effective_role(account, "workspace", workspace_id, run=run)


def _managed_workspace(db, acl, run, workspace_id, account):
    owner = db.workspace_owner(run, workspace_id, account)
    if _role(db, acl, run, owner, workspace_id, account) not in _MANAGERS:
        raise HTTPException(403, "Manage permission required")
    document, _ = workspace_root(run, owner, workspace_id)
    if document is None:
        raise HTTPException(404, "Workspace not found")
    return owner


def _register_workspace(db, run, source, workspace_id):
    node = db.get_acl_node("workspace", workspace_id, run=run)
    if node is None:
        node = db.upsert_acl_node("workspace", workspace_id, owner=source, run=run)
    for document in db.read_workspace_documents(run, source, workspace_id, postgres=db.postgres):
        if document.get("parentWorkspaceId") != workspace_id or document.get("deleted"):
            continue
        doc_id = document["id"]
        if not (db.get_acl_node("document", doc_id, run=run) or db.get_acl_node("canvas", doc_id, run=run)):
            db.upsert_acl_node("document", doc_id, node["id"], run=run)
    return node


def _members(run, workspace_id):
    rows = run(
        """SELECT e.principal_id AS user_id, e.role, e.granted_at, e.expires_at,
                  p.display_name, p.avatar_url, p.masked_contact
           FROM acl_entries e JOIN acl_nodes n ON e.node_id = n.id
           LEFT JOIN collaboration_member_profiles p ON p.user_id = e.principal_id
           WHERE n.res_kind = 'workspace' AND n.res_id = ? AND e.principal_kind = 'user'
             AND (e.expires_at IS NULL OR e.expires_at > ?) ORDER BY e.granted_at, e.principal_id""",
        (workspace_id, int(time.time())),
    ).fetchall()
    return [dict(row) for row in rows]


def _public_policy(share):
    token = share.get("unified_token") if share else None
    return {
        "link_access": link_access(share),
        "allow_fork_export": can_fork_export(share),
        "protect_owner_layer": bool(share and share.get("protect_owner_layer")),
        "has_password": bool(share and share["password_hash"]),
        "expires_at": share["expires_at"] if share else None,
        "share_token": token,
        "share_url": f"/s/{token}" if token else None,
        "share_id": share["id"] if share else None,
    }


def _find_local_member(db, contact):
    with db.transaction() as run:
        row = run(
            """SELECT local_user_id AS id FROM user_identities WHERE LOWER(email) = LOWER(?) OR phone = ?
               UNION SELECT id FROM accounts WHERE LOWER(username) = LOWER(?) LIMIT 2""",
            (contact, contact, contact),
        ).fetchall()
    return {"id": row[0]["id"]} if len(row) == 1 else None


def _contact(value):
    contact = value.strip() if isinstance(value, str) else ""
    if len(contact) <= 254 and _EMAIL.fullmatch(contact):
        local, domain = contact.rsplit("@", 1)
        return contact.lower(), f"{local[0]}***@{domain}"
    if _PHONE.fullmatch(contact):
        digits = "".join(c for c in contact if c.isdigit())
        if 7 <= len(digits) <= 15:
            return ("+" if contact.startswith("+") else "") + digits, f"{digits[:3]}****{digits[-2:]}"
    if 1 <= len(contact) <= 128 and not any(character.isspace() for character in contact):
        return contact.casefold(), contact
    raise HTTPException(400, "Enter an exact phone number or email")


def _member_profile(result, contact, masked_contact, *, gateway):
    if not isinstance(result, dict) or result.get("found") is False:
        raise HTTPException(404, "Account not found")
    user = result.get("user", result)
    if not isinstance(user, dict):
        raise HTTPException(404, "Account not found")
    user_id = user.get("id") or user.get("user_id")
    if (not isinstance(user_id, str) or not user_id or len(user_id) > 500 or "@" in user_id
            or _PHONE.fullmatch(user_id) or contact.lower() in user_id.lower()):
        raise HTTPException(404, "Account not found")
    if gateway and not user_id.startswith("dailyos:"):
        user_id = f"dailyos:{user_id}"

    def safe_value(value, limit):
        if isinstance(value, str) and len(value) <= limit and contact.lower() not in unquote(value).lower():
            return value or None
        return None

    name = safe_value(user.get("display_name"), 256)
    if name and ("@" in name or _PHONE.fullmatch(name)):
        name = None
    avatar = safe_value(user.get("avatar_url"), 2048)
    if avatar and not avatar.startswith(("https://", "http://")):
        avatar = None
    return user_id, {"display_name": name, "avatar_url": avatar, "masked_contact": masked_contact}


def _cache_owner_name(db, run, source, account, name):
    if source != account or not name or len(name) > 256 or "@" in name or _PHONE.fullmatch(name):
        return
    old = db.collaboration_profile(run, source)
    if not old or old["display_name"] != name:
        db.put_collaboration_profile(run, source, display_name=name,
                                     avatar_url=old["avatar_url"] if old else None,
                                     masked_contact=old["masked_contact"] if old else None)


def register_collab_routes(app, db, acl, owner, authenticated, access_guard, *, member_lookup: Callable | None):
    path = "/api/workspaces/{workspace_id:path}"
    invitations = SlidingWindow()

    @app.get("/api/workspaces/shared-with-me")
    def shared_with_me(account: str = Depends(authenticated)):
        with db.transaction(consistent_read=True) as run:
            rows = run(
                """SELECT n.res_id AS workspace_id, e.role FROM acl_entries e
                   JOIN acl_nodes n ON n.id = e.node_id
                   WHERE n.res_kind = 'workspace' AND e.principal_kind = 'user' AND e.principal_id = ?
                     AND e.role <> 'owner' AND (e.expires_at IS NULL OR e.expires_at > ?)""",
                (account, int(time.time())),
            ).fetchall()
            workspaces = []
            for row in rows:
                workspace_id, role = row["workspace_id"], row["role"]
                source = db.workspace_owner(run, workspace_id, None)
                if source is None or source == account:
                    continue
                document, updated_at = workspace_root(run, source, workspace_id)
                if document is None:
                    continue
                share = db.current_workspace_share(source, workspace_id, run=run)
                profile = db.collaboration_profile(run, source)
                workspaces.append({
                    "workspace_id": workspace_id, "title": document.get("title", ""),
                    "owner_user_id": source, "owner_name": profile["display_name"] if profile else None,
                    "role": role, "link_access": link_access(share),
                    "allow_fork_export": can_fork_export(share, role),
                    "protect_owner_layer": bool(share and share.get("protect_owner_layer")),
                    "updated_at": updated_at,
                    "share_token": share.get("unified_token") if share and link_access(share) != "off" else None,
                })
        return {"workspaces": sorted(workspaces, key=lambda workspace: (-workspace["updated_at"], workspace["workspace_id"]))}

    @app.get(path + "/share-policy")
    def get_share_policy(workspace_id: Id, account: str = Depends(owner)):
        with db.transaction(consistent_read=True) as run:
            source = _managed_workspace(db, acl, run, workspace_id, account)
            return {"workspace_id": workspace_id, **_public_policy(db.current_workspace_share(source, workspace_id, run=run)),
                    "members": _members(run, workspace_id)}

    @app.put(path + "/share-policy")
    async def put_share_policy(workspace_id: Id, body: SharePolicy, request: Request, account: str = Depends(owner)):
        if body.link_access == "public_view" and not public_anon_share_allowed():
            raise HTTPException(403, public_anon_share_disabled_detail())
        changes = {"link_access": body.link_access, "allow_fork_export": body.allow_fork_export}
        if body.protect_owner_layer is not None:
            changes["protect_owner_layer"] = body.protect_owner_layer
        if "expires_at" in body.model_fields_set:
            changes["expires_at"] = body.expires_at
        if "password" in body.model_fields_set:
            password = body.password.get_secret_value() if body.password is not None else None
            if password is not None and len(password) > 1024:
                raise HTTPException(422, "Share password exceeds 1024 characters")
            changes["password_salt"], changes["password_hash"] = await run_in_threadpool(_password_fields, password)

        def save():
            token = secrets.token_urlsafe(32)
            with db.acl_write() as run:
                source = _managed_workspace(db, acl, run, workspace_id, account)
                _register_workspace(db, run, source, workspace_id)
                _cache_owner_name(db, run, source, account, request.state.account_access.display_name)
                share = db.set_workspace_share_policy(
                    source, workspace_id, new_id="share_" + secrets.token_urlsafe(16),
                    token=token, token_hash=_token_hash(token), changes=changes, run=run,
                )
                result = {"workspace_id": workspace_id, **_public_policy(share), "members": _members(run, workspace_id)}
            return share, result

        share, result = await run_in_threadpool(save)
        await app.state.share_service.configure_workspace_share(share)
        return result

    @app.post(path + "/members/invite")
    async def invite_member(workspace_id: Id, body: Annotated[object, Body()], request: Request,
                            account: str = Depends(authenticated)):
        def require_manager():
            with db.transaction(consistent_read=True) as run:
                _managed_workspace(db, acl, run, workspace_id, account)

        await run_in_threadpool(require_manager)
        if not isinstance(body, dict):
            raise HTTPException(400, "Enter an exact phone number or email")
        contact, masked = _contact(body.get("contact", body.get("query")))
        role = body.get("role")
        if role not in ("viewer", "editor"):
            raise HTTPException(400, "Invalid member role")
        invitations.check(account, record=True)
        gateway = member_lookup is None and access_guard.has_lookup_gateway
        if member_lookup is not None:
            result = await run_in_threadpool(member_lookup, contact)
            if isawaitable(result):
                result = await result
        elif gateway:
            result = await access_guard.lookup_user(contact)
        else:
            result = await run_in_threadpool(_find_local_member, db, contact)
        target, profile = _member_profile(result, contact, masked, gateway=gateway)

        def grant():
            with db.acl_write() as run:
                source = _managed_workspace(db, acl, run, workspace_id, account)
                current = explicit_role(db, workspace_id, target, run=run)
                if target == source or current in _MANAGERS:
                    raise HTTPException(409, "Cannot change a workspace manager through an invitation")
                node = _register_workspace(db, run, source, workspace_id)
                db.upsert_acl_entry(node["id"], target, "user", role, account, run=run)
                db.put_collaboration_profile(run, target, **profile)
                _cache_owner_name(db, run, source, account, request.state.account_access.display_name)
                return next(member for member in _members(run, workspace_id) if member["user_id"] == target)

        member = await run_in_threadpool(grant)
        acl.invalidate()
        return {"member": member}

    @app.delete(path + "/members/{target_user_id}")
    async def remove_member(workspace_id: Id, target_user_id: Id, stroke_policy: Literal["keep", "remove"] = "keep",
                            account: str = Depends(authenticated)):
        operations = []

        def remove():
            with db.acl_write() as run:
                source = _managed_workspace(db, acl, run, workspace_id, account)
                role = explicit_role(db, workspace_id, target_user_id, run=run)
                if role is None:
                    raise HTTPException(404, "Member not found")
                if role == "owner" or (role == "admin" and source != account):
                    raise HTTPException(403, "Cannot remove this workspace manager")
                result = db.remove_workspace_member(
                    source, workspace_id, target_user_id, stroke_policy, run=run, pending_operations=operations,
                )
                return source, result

        source, result = await run_in_threadpool(remove)
        acl.invalidate()
        await app.state.share_service.disconnect_member(workspace_id, target_user_id)
        if operations:
            await app.state.share_service.catch_up_http(source, operations)
        return result

    @app.post(path + "/fork", status_code=201)
    def fork_workspace(workspace_id: Id, request: Request, body: ForkRequest | None = None,
                       token: str | None = None, share_token: str | None = None,
                       account: str = Depends(authenticated)):
        body = body or ForkRequest()
        capability = body.share_token or body.token or share_token or token or request.headers.get(SHARE_TOKEN_HEADER)
        share = None
        if capability:
            password = body.password.get_secret_value() if body.password is not None else None
            if password is not None and len(password) > 1024:
                raise HTTPException(422, "Share password exceeds 1024 characters")
            share = app.state.share_service.authorize_fork_link(
                request, capability, account, password=password,
                session=body.share_session or request.headers.get(SHARE_SESSION_HEADER),
            )
            if share["workspace_id"] != workspace_id:
                raise HTTPException(404, "Workspace not found")

        with db.transaction(consistent_read=True) as run:
            source = share["owner"] if share else db.workspace_owner(run, workspace_id, account)

        def authorize(run):
            current = db.current_workspace_share(source, workspace_id, run=run)
            role = _role(db, acl, run, source, workspace_id, account)
            if share and role != "owner":
                credentials = ("id", "token_hash", "password_hash", "expires_at")
                if (not current or current["revoked_at"] is not None
                        or any(current[key] != share[key] for key in credentials)
                        or (current["expires_at"] is not None and current["expires_at"] <= int(time.time()))):
                    raise HTTPException(404, "Share not found")
                role = role or share_role(db, current, account, run=run)
            if not role:
                raise HTTPException(403, "Access denied")
            if workspace_root(run, source, workspace_id)[0] is None:
                raise HTTPException(404, "Workspace not found")
            if not can_fork_export(current, role):
                raise AccessError(403, "FORK_EXPORT_DISABLED", "Saving copies and exporting are disabled")

        result = db.fork_workspace(source, workspace_id, account, title=body.title,
                                   access=request.state.account_access, authorize=authorize)
        access_guard.invalidate(account)
        return result

    @app.get("/api/private-drafts/detached")
    def list_detached_drafts(account: str = Depends(authenticated)):
        return JSONResponse({"drafts": db.list_detached_private_drafts(account)},
                            headers={"Cache-Control": "private, no-store"})

    @app.post("/api/private-drafts/detached/{draft_id}/export")
    def export_detached_draft(draft_id: Id, body: DraftExport | None = None, account: str = Depends(authenticated)):
        draft = db.get_detached_private_draft(account, draft_id)
        if draft is None:
            raise HTTPException(404, "Draft not found")
        return JSONResponse(draft, headers={"Cache-Control": "private, no-store"})
