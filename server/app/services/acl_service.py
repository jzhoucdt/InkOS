"""Resource authorization independent of HTTP and the sync transport."""

from collections.abc import Iterable
from dataclasses import dataclass
from threading import Lock
import time
from typing import Protocol


ROLE_ORDER = ("owner", "admin", "editor", "commenter", "viewer")


@dataclass(frozen=True)
class UserIdentity:
    user_id: str
    scope: str = "read,write"
    via: str = "sync"
    org: str | None = None
    role: str | None = None
    workspace_id: str | None = None
    token_hash: str | None = None
    author_name: str | None = None
    delegated_from: str | None = None

    @property
    def scopes(self) -> frozenset[str]:
        if isinstance(self.scope, str):
            return frozenset(self.scope.replace(",", " ").split())
        return frozenset(self.scope)


class PermissionDeniedError(PermissionError):
    """The actor lacks a required resource permission."""


class AclService(Protocol):
    def resolve_effective_role(self, user_id, res_kind, res_id, *, run=None) -> str | None: ...
    def assert_can_read(self, actor, res_kind, res_id, *, run=None) -> None: ...
    def assert_can_write(self, actor, res_kind, res_id, *, run=None) -> None: ...
    def assert_can_admin(self, actor, res_kind, res_id, *, run=None) -> None: ...
    def invalidate(self, *args) -> None: ...
    def list_accessible_nodes(self, user_id, workspace_id, candidate_nodes=None) -> list[dict]: ...


class NullAclService:
    """Single-owner policy for an isolated local store."""

    def __init__(self, owner=None):
        self.owner = owner

    def resolve_effective_role(self, user_id, res_kind, res_id, *, run=None, fresh=False):
        return "owner" if self.owner is None or self.owner == user_id else None

    def _require(self, actor, res_kind, res_id, roles, run):
        user_id = actor.user_id if isinstance(actor, UserIdentity) else actor
        role = self.resolve_effective_role(user_id, res_kind, res_id, run=run)
        if role not in roles:
            raise PermissionDeniedError("Insufficient resource permissions")

    def assert_can_read(self, actor, res_kind, res_id, *, run=None):
        self._require(actor, res_kind, res_id, ROLE_ORDER, run)

    def assert_can_write(self, actor, res_kind, res_id, *, run=None):
        self._require(actor, res_kind, res_id, ROLE_ORDER[:3], run)

    def assert_can_admin(self, actor, res_kind, res_id, *, run=None):
        self._require(actor, res_kind, res_id, ROLE_ORDER[:2], run)

    def invalidate(self, *args):
        pass

    def list_accessible_nodes(self, user_id, workspace_id, candidate_nodes=None):
        if self.resolve_effective_role(user_id, "workspace", workspace_id) is None:
            return []
        return list(candidate_nodes or [])


def resolve_grants(run, user_id, node, now):
    """Return the closest matching role and the next instant it can change."""
    seen = set()
    while node and node["id"] not in seen:
        seen.add(node["id"])
        entries = run(
            """SELECT role, expires_at FROM acl_entries
               WHERE node_id = ? AND (expires_at IS NULL OR expires_at > ?)
               AND (principal_kind = 'public'
                    OR (principal_kind = 'user' AND principal_id = ?)
                    OR (principal_kind = 'group' AND principal_id IN
                        (SELECT group_id FROM group_members WHERE user_id = ?)))""",
            (node["id"], now, user_id, user_id),
        ).fetchall()
        if entries:
            best = min(entries, key=lambda row: ROLE_ORDER.index(row["role"]))
            return best["role"], best["expires_at"]
        if not node["inherit"] or not node["parent_id"]:
            break
        node = run("SELECT * FROM acl_nodes WHERE id = ?", (node["parent_id"],)).fetchone()
    return None, None


class TreeAclService(NullAclService):
    """Deny by default. Legacy personal stores can opt into unregistered resources."""

    def __init__(self, db, *, allow_unregistered=False, cache_ttl=60):
        self.db = db
        self.allow_unregistered = allow_unregistered
        self.cache_ttl = cache_ttl
        self._lock = Lock()
        self._cache = {}
        self._revision = None

    def invalidate(self, *args):
        # A parent, public grant or group change can affect many descendants.
        with self._lock:
            self._cache.clear()

    def resolve_effective_role(self, user_id, res_kind, res_id, *, run=None, fresh=False):
        if run is not None:
            # Never publish a role read from an uncommitted transaction.
            node = self.db.get_acl_node(res_kind, res_id, run=run)
            if node is None:
                return "owner" if self.allow_unregistered else None
            return resolve_grants(run, user_id, node, int(time.time()))[0]
        key = user_id, res_kind, res_id
        with self.db.transaction(consistent_read=True) as read:
            revision = self.db.acl_revision(read)
            now = time.time()
            with self._lock:
                if self._revision != revision:
                    self._cache.clear()
                    self._revision = revision
                if not fresh and key in self._cache:
                    deadline, role = self._cache[key]
                    if now < deadline:
                        return role
            node = self.db.get_acl_node(res_kind, res_id, run=read)
            if node is None:
                return "owner" if self.allow_unregistered else None
            role, expiry = resolve_grants(read, user_id, node, int(now))
        deadline = now + self.cache_ttl
        with self._lock:
            if self._revision == revision:
                if len(self._cache) >= 4096:
                    self._cache.clear()
                self._cache[key] = (min(deadline, expiry) if expiry else deadline, role)
        return role

    def list_accessible_nodes(self, user_id, workspace_id, candidate_nodes: Iterable | None = None):
        requested = None
        if candidate_nodes is not None:
            requested = {
                item if isinstance(item, str) else item.get("nodeId", item.get("id"))
                for item in candidate_nodes
            }
        allowed = []
        with self.db.transaction(consistent_read=True) as run:
            nodes = self.db.acl_descendants(workspace_id, run=run)
            now = int(time.time())
            for node in nodes:
                if requested is not None and node["id"] not in requested:
                    continue
                role, _ = resolve_grants(run, user_id, node, now)
                if role:
                    allowed.append({
                        "nodeId": node["id"], "resKind": node["res_kind"],
                        "resId": node["res_id"], "role": role,
                    })
        return allowed
