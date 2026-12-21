"""Portable ACL persistence. Mutations and session changes share one transaction."""

from contextlib import contextmanager
import secrets
import time
from uuid import uuid4

from .services.acl_service import resolve_grants


class AclDatabaseMixin:
    @staticmethod
    def put_collaboration_profile(run, user_id, *, display_name, avatar_url, masked_contact):
        run("""INSERT INTO collaboration_member_profiles (user_id, display_name, avatar_url, masked_contact)
               VALUES (?, ?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET
               display_name = excluded.display_name, avatar_url = excluded.avatar_url,
               masked_contact = excluded.masked_contact""", (user_id, display_name, avatar_url, masked_contact))

    @staticmethod
    def collaboration_profile(run, user_id):
        row = run("SELECT * FROM collaboration_member_profiles WHERE user_id = ?", (user_id,)).fetchone()
        return dict(row) if row else None

    @contextmanager
    def acl_write(self, run=None):
        if run is not None:
            yield run
            return
        with self.transaction(write=True) as write:
            self._lock_workspace_state(write)
            yield write

    @staticmethod
    def acl_revision(run):
        row = run("SELECT revision FROM acl_revision WHERE id = 1").fetchone()
        return row["revision"] if row else 0

    @staticmethod
    def _invalidate_acl(run):
        run("""INSERT INTO acl_revision (id, revision) VALUES (1, 1)
               ON CONFLICT (id) DO UPDATE SET revision = acl_revision.revision + 1""")

    def refresh_acl_sessions(self, run, *, node_id=None, user_id=None):
        """Reconcile descendants, including inherited grants and group removals."""
        self._invalidate_acl(run)
        now = int(time.time())
        sql = """SELECT s.token_hash, s.user_id, s.scope, n.id, n.parent_id, n.inherit
                 FROM mcp_sessions s JOIN acl_nodes n
                 ON n.res_kind = 'workspace' AND n.res_id = s.workspace_id
                 WHERE s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > ?)"""
        params = [now]
        if node_id is not None:
            sql = """WITH RECURSIVE affected(id) AS (
                         SELECT id FROM acl_nodes WHERE id = ?
                         UNION SELECT n.id FROM acl_nodes n JOIN affected a ON a.id = n.parent_id
                     ) """ + sql + " AND n.id IN (SELECT id FROM affected)"
            params.insert(0, node_id)
        if user_id is not None:
            sql += " AND s.user_id = ?"
            params.append(user_id)
        for row in run(sql, params).fetchall():
            role, _ = resolve_grants(run, row["user_id"], row, now)
            if role is None:
                run("UPDATE mcp_sessions SET revoked_at = ? WHERE token_hash = ?", (now, row["token_hash"]))
                continue
            scope = row["scope"]
            if role in {"viewer", "commenter"}:
                scope = "read"
            elif role == "editor":
                scopes = scope.replace(",", " ").split()
                scope = ",".join(s for s in scopes if s not in {"admin", "write_any_layer"}) or "read"
            run("UPDATE mcp_sessions SET scope = ?, last_acl_check = NULL WHERE token_hash = ?",
                (scope, row["token_hash"]))

    def get_acl_node(self, res_kind, res_id, *, run=None):
        if run is None:
            with self.transaction() as read:
                return self.get_acl_node(res_kind, res_id, run=read)
        row = run("SELECT * FROM acl_nodes WHERE res_kind = ? AND res_id = ?", (res_kind, res_id)).fetchone()
        return dict(row) if row else None

    def acl_descendants(self, workspace_id, *, run=None):
        if run is None:
            with self.transaction() as read:
                return self.acl_descendants(workspace_id, run=read)
        rows = run(
            """WITH RECURSIVE children AS (
                   SELECT n.* FROM acl_nodes n JOIN acl_nodes w ON n.parent_id = w.id
                   WHERE w.res_kind = 'workspace' AND w.res_id = ?
                   UNION SELECT n.* FROM acl_nodes n JOIN children c ON n.parent_id = c.id
               ) SELECT * FROM children ORDER BY id""",
            (workspace_id,),
        )
        return [dict(row) for row in rows]

    def upsert_acl_node(self, res_kind, res_id, parent_id=None, inherit=True, *,
                        owner=None, clear_overrides=False, run=None):
        with self.acl_write(run) as write:
            previous = self.get_acl_node(res_kind, res_id, run=write)
            node_id = previous["id"] if previous else uuid4().hex
            seen = {node_id}
            ancestor = parent_id
            while ancestor:
                if ancestor in seen:
                    raise ValueError("Cyclic ACL hierarchy")
                seen.add(ancestor)
                parent = write("SELECT parent_id FROM acl_nodes WHERE id = ?", (ancestor,)).fetchone()
                if parent is None:
                    raise ValueError("Parent node does not exist")
                ancestor = parent["parent_id"]
            write("""INSERT INTO acl_nodes (id, res_kind, res_id, parent_id, inherit)
                     VALUES (?, ?, ?, ?, ?) ON CONFLICT (res_kind, res_id)
                     DO UPDATE SET parent_id = excluded.parent_id, inherit = excluded.inherit""",
                  (node_id, res_kind, res_id, parent_id, int(inherit)))
            if clear_overrides:
                write("DELETE FROM acl_entries WHERE node_id = ? AND role <> 'owner'", (node_id,))
            if owner and not previous:
                self._put_grant(write, node_id, owner, "user", "owner", owner, None)
            self.refresh_acl_sessions(write, node_id=node_id)
            return self.get_acl_node(res_kind, res_id, run=write)

    @staticmethod
    def _put_grant(run, node_id, principal_id, principal_kind, role, granted_by, expires_at):
        run("""INSERT INTO acl_entries
               (id, node_id, principal_id, principal_kind, role, granted_by, granted_at, expires_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (node_id, principal_id)
               DO UPDATE SET principal_kind = excluded.principal_kind, role = excluded.role,
               granted_by = excluded.granted_by, granted_at = excluded.granted_at, expires_at = excluded.expires_at""",
            (uuid4().hex, node_id, principal_id, principal_kind, role, granted_by, int(time.time()), expires_at))

    def upsert_acl_entry(self, node_id, principal_id, principal_kind, role, granted_by=None, expires_at=None, *, run=None):
        with self.acl_write(run) as write:
            self._put_grant(write, node_id, principal_id, principal_kind, role, granted_by, expires_at)
            self.refresh_acl_sessions(write, node_id=node_id)

    def delete_acl_entry(self, node_id, principal_id, *, run=None):
        with self.acl_write(run) as write:
            write("DELETE FROM acl_entries WHERE node_id = ? AND principal_id = ?", (node_id, principal_id))
            self.refresh_acl_sessions(write, node_id=node_id)

    def add_group_member(self, group_id, user_id):
        with self.acl_write() as run:
            run("INSERT INTO group_members (group_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING",
                (group_id, user_id))
            self.refresh_acl_sessions(run, user_id=user_id)

    def remove_group_member(self, group_id, user_id):
        with self.acl_write() as run:
            run("DELETE FROM group_members WHERE group_id = ? AND user_id = ?", (group_id, user_id))
            self.refresh_acl_sessions(run, user_id=user_id)

    @staticmethod
    def active_link(run, node_id):
        return run("""SELECT * FROM permanent_links WHERE node_id = ? AND revoked_at IS NULL
                      AND (expires_at IS NULL OR expires_at > ?)""", (node_id, int(time.time()))).fetchone()

    def set_permanent_link(self, node_id, enabled, role, expires_at, created_by, *, run=None):
        with self.acl_write(run) as write:
            active = self.active_link(write, node_id)
            if enabled and active:
                write("UPDATE permanent_links SET role = ?, expires_at = ? WHERE token = ?",
                      (role, expires_at, active["token"]))
            else:
                write("UPDATE permanent_links SET revoked_at = ? WHERE node_id = ? AND revoked_at IS NULL",
                      (int(time.time()), node_id))
                if enabled:
                    write("""INSERT INTO permanent_links (token, node_id, role, created_by, expires_at)
                             VALUES (?, ?, ?, ?, ?)""",
                          (secrets.token_urlsafe(32), node_id, role, created_by, expires_at))
            self._invalidate_acl(write)

    def resolve_permanent_link(self, token):
        with self.transaction() as run:
            return run("""SELECT l.*, n.res_kind, n.res_id FROM permanent_links l
                          JOIN acl_nodes n ON n.id = l.node_id
                          WHERE token = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)""",
                       (token, int(time.time()))).fetchone()
