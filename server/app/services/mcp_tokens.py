"""Opaque, revocable MCP credentials. Only SHA-256 digests are persisted."""

import hashlib
import secrets
import time

from fastapi import Depends, HTTPException
from pydantic import BaseModel, Field

from .acl_service import PermissionDeniedError, UserIdentity


class TokenRequest(BaseModel):
    workspaceId: str | None = Field(default=None, min_length=1, max_length=512)
    scope: str = "read"
    expiresAt: int | None = None
    aclCacheTtl: int = Field(default=30, ge=0, le=300)


def _digest(token):
    return hashlib.sha256(token.encode()).hexdigest()


def _public(row):
    return {
        "tokenHash": row["token_hash"], "scope": row["scope"], "workspaceId": row["workspace_id"],
        "issuedAt": row["issued_at"], "expiresAt": row["expires_at"], "aclCacheTtl": row["acl_cache_ttl"],
    }


def _limit_scope(scope, role):
    if role in ("viewer", "commenter"):
        return "read"
    if role == "editor":
        return ",".join(s for s in scope.split(",") if s not in ("admin", "write_any_layer")) or "read"
    return scope


def verify_mcp_token(raw_token, db, acl_service):
    if not raw_token or len(raw_token) > 4096:
        raise PermissionDeniedError("Invalid MCP token")
    digest = _digest(raw_token)
    now = int(time.time())
    with db.transaction(write=True) as run:
        row = db.get_mcp_session(digest, run=run)
        if not row or row["revoked_at"] is not None or (
            row["expires_at"] is not None and row["expires_at"] <= now
        ):
            raise PermissionDeniedError("Invalid or expired MCP token")
        workspace = row["workspace_id"]
        scope = row["scope"]
        role = None
        if workspace:
            # A grant can expire inside the token TTL. The ACL service also bounds
            # cached grants by their expiry and checks changes from other processes.
            role = acl_service.resolve_effective_role(row["user_id"], "workspace", workspace, run=run)
            if not role:
                run("UPDATE mcp_sessions SET revoked_at = ? WHERE token_hash = ?", (now, digest))
            else:
                scope = _limit_scope(scope, role)
                if (row["last_acl_check"] is None or now - row["last_acl_check"] >= row["acl_cache_ttl"]
                        or scope != row["scope"]):
                    run("UPDATE mcp_sessions SET scope = ?, last_acl_check = ? WHERE token_hash = ? AND revoked_at IS NULL",
                        (scope, now, digest))
    if workspace and not role:
        raise PermissionDeniedError("Workspace access revoked")
    return UserIdentity(row["user_id"], scope=scope, via="mcp", role=role, workspace_id=workspace,
                        token_hash=digest)


def register_token_routes(app, db, acl, owner):
    @app.post("/api/mcp/tokens")
    def issue(body: TokenRequest, user: str = Depends(owner)):
        now = int(time.time())
        scopes = set(body.scope.replace(",", " ").split())
        if not scopes or scopes - {"read", "write", "admin", "write_any_layer"}:
            raise HTTPException(422, "Invalid token scope")
        if body.expiresAt is not None and body.expiresAt <= now:
            raise HTTPException(422, "Token must expire in the future")
        scope = ",".join(sorted(scopes))
        raw = secrets.token_urlsafe(32)
        digest = _digest(raw)
        with db.transaction(write=True) as run:
            db._lock_workspace_state(run)
            if body.workspaceId:
                if not db.get_acl_node("workspace", body.workspaceId, run=run):
                    raise HTTPException(403, "Unknown workspace")
                role = acl.resolve_effective_role(user, "workspace", body.workspaceId, run=run)
                if not role or _limit_scope(scope, role) != scope:
                    raise HTTPException(403, "Insufficient workspace permissions")
            elif scopes & {"admin", "write_any_layer"}:
                raise HTTPException(403, "Elevated tokens require a workspace")
            run("""INSERT INTO mcp_sessions
                   (token_hash, user_id, scope, workspace_id, issued_at, expires_at, last_acl_check, acl_cache_ttl)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                (digest, user, scope, body.workspaceId, now, body.expiresAt, now, body.aclCacheTtl))
            return {"token": raw, **_public(db.get_mcp_session(digest, run=run))}

    @app.get("/api/mcp/tokens")
    def sessions(user: str = Depends(owner)):
        return {"tokens": [_public(row) for row in db.list_mcp_sessions(user, int(time.time()))]}

    @app.delete("/api/mcp/tokens/{token_hash}")
    def revoke(token_hash: str, user: str = Depends(owner)):
        if not db.revoke_mcp_session(user, token_hash, int(time.time())):
            raise HTTPException(404, "Token not found")
        return {"revoked": True}
