"""Transactional share policy, workspace forks and detached private drafts."""

from bisect import bisect_right
from contextlib import nullcontext
import json
import time
from uuid import uuid4

from .access_guard import AccessError
from .cloud_storage_db import WORKSPACE_COLLECTIONS, WorkspaceInventory, blob_references
from .collab_canvas import CanvasPrivacy
from .services.collab_policy import explicit_role


DETACHED_DRAFT_SECONDS = 7 * 86400
_LINK_EDIT = 'auth_edit'
_SHARE_SELECT = """SELECT s.*, p.link_access, p.allow_fork_export, p.protect_owner_layer, p.unified_token
                   FROM workspace_shares s LEFT JOIN workspace_share_policies p ON p.share_id = s.id"""
_REFERENCE_KEYS = frozenset({
    'id', 'documentId', 'docId', 'workspaceId', 'parentWorkspaceId', 'sourceWorkspaceId',
    'sourceDocumentId', 'targetDocumentId', 'targetDocId', 'parentId', 'pageId', 'rootPageId',
    'entityId', 'strokeId', 'elementId', 'targetId', 'legacyTargetId', 'sourceId', 'startId', 'endId',
})
_REFERENCE_LISTS = frozenset({'documentIds', 'pageIds', 'strokeIds', 'elementIds', 'selectedIds'})
_DOCUMENT_TARGETS = frozenset({'board', 'doc', 'pdf-scratch-doc'})
_PAGE_TARGETS = frozenset({'pdf-page', 'pdf-scratch-page', 'docx-page', 'workspace-canvas'})
_BOOKSHELF_FOLDERS = frozenset({'folderId', 'parentFolderId'})


def _canvas_items(value, collections, collection=None):
    if isinstance(value, list):
        for item in value:
            yield from _canvas_items(item, collections, collection)
    elif isinstance(value, dict):
        if collection in collections and isinstance(value.get('id'), str):
            yield collection, value
        for key, child in value.items():
            if key not in {'points', 'versions'}:
                yield from _canvas_items(child, collections, key)


def _remap_canvas(value, ids, key=None):
    if isinstance(value, dict):
        return {ids.get(name, name): _remap_canvas(child, ids, name) for name, child in value.items()}
    if isinstance(value, list):
        item_key = 'id' if key in _REFERENCE_LISTS else None
        return [_remap_canvas(child, ids, item_key) for child in value]
    if isinstance(value, str) and key in _REFERENCE_KEYS:
        if value in ids:
            return ids[value]
        if key in {'id', 'targetId', 'legacyTargetId'}:
            prefix, _, tail = value.partition(':')
            if prefix in _DOCUMENT_TARGETS and tail in ids:
                return f'{prefix}:{ids[tail]}'
            if prefix in _PAGE_TARGETS:
                document, _, suffix = tail.rpartition(':')
                if document in ids:
                    return f'{prefix}:{ids[document]}:{suffix}'
    return value


def _with_author(op, fallback, fallback_name=None):
    """Rehydrate column authors for old persisted annotations."""
    value = op.get('value') if isinstance(op.get('value'), dict) else {}
    author = op.get('authorUserId') or fallback or value.get('authorUserId')
    original_author = value.get('authorUserId') or author
    name = op.get('authorName') or (value.get('authorName') if original_author == author else None) or fallback_name or author
    if author:
        op = {**op, 'authorUserId': author, 'authorName': name}
        if isinstance(op.get('value'), dict):
            op['value'] = {**value, 'authorUserId': original_author,
                           'authorName': value.get('authorName') or (name if original_author == author else original_author)}
    return op


class CollaborationDatabaseMixin:
    _share_select = _SHARE_SELECT

    @staticmethod
    def _migrate_collaboration(run):
        # Keep in sync with migrations/0003_collab_governance.sql. Runtime packages
        # may contain the application without the standalone migration directory.
        run("""CREATE TABLE IF NOT EXISTS workspace_share_policies (
            owner TEXT NOT NULL, workspace_id TEXT NOT NULL, share_id TEXT NOT NULL UNIQUE,
            unified_token TEXT NOT NULL UNIQUE,
            link_access TEXT NOT NULL CHECK (link_access IN ('off', 'invited_only', 'auth_view', 'auth_edit', 'public_view')),
            allow_fork_export INTEGER CHECK (allow_fork_export IN (0, 1)),
            protect_owner_layer INTEGER NOT NULL DEFAULT 0 CHECK (protect_owner_layer IN (0, 1)),
            password_hash TEXT, expires_at BIGINT, PRIMARY KEY (owner, workspace_id)
        )""")
        run("""CREATE TABLE IF NOT EXISTS collaboration_member_profiles (
            user_id TEXT PRIMARY KEY, display_name TEXT, avatar_url TEXT, masked_contact TEXT
        )""")
        run("""CREATE TABLE IF NOT EXISTS workspace_private_canvas (
            owner TEXT NOT NULL, document_id TEXT NOT NULL, PRIMARY KEY (owner, document_id)
        )""")
        run("""CREATE TABLE IF NOT EXISTS detached_private_drafts (
            id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, workspace_title TEXT NOT NULL,
            owner_user_id TEXT NOT NULL, source_workspace_owner TEXT NOT NULL, payload_json TEXT NOT NULL,
            detached_reason TEXT NOT NULL CHECK (detached_reason IN ('member_removed', 'share_revoked', 'link_closed')),
            created_at BIGINT NOT NULL, expires_at BIGINT NOT NULL
        )""")
        run("CREATE INDEX IF NOT EXISTS detached_drafts_owner_expiry ON detached_private_drafts (owner_user_id, expires_at)")
        run("CREATE INDEX IF NOT EXISTS detached_drafts_expiry ON detached_private_drafts (expires_at)")

    def current_workspace_share(self, owner, workspace_id, *, run=None):
        with (self.transaction() if run is None else nullcontext(run)) as read:
            row = read(_SHARE_SELECT + """ WHERE s.owner = ? AND s.workspace_id = ?
                        AND (s.revoked_at IS NULL OR p.share_id IS NOT NULL)
                        ORDER BY CASE WHEN p.share_id IS NULL THEN 1 ELSE 0 END,
                                 s.created_at DESC, s.id DESC LIMIT 1""", (owner, workspace_id)).fetchone()
        return dict(row) if row else None

    def set_workspace_share_policy(self, owner, workspace_id, *, new_id, token, token_hash, changes, run=None):
        now = int(time.time())
        with self.acl_write(run) as write:
            share = self.current_workspace_share(owner, workspace_id, run=write)
            was_off = share is not None and share['link_access'] == 'off'
            existing = share is not None and share['link_access'] is not None and share['revoked_at'] is None
            previous = share or {}
            mode = changes.get('link_access', previous.get('link_access') or 'off')
            permission = 'edit' if mode == _LINK_EDIT else 'view'
            allow = changes.get('allow_fork_export')
            protection = changes.get('protect_owner_layer', previous.get('protect_owner_layer') or False)
            password_salt = changes.get('password_salt', previous.get('password_salt'))
            password_hash = changes.get('password_hash', previous.get('password_hash'))
            expires_at = changes.get('expires_at', previous.get('expires_at'))

            if existing:
                new_id, token = share['id'], share['unified_token']
                write("""UPDATE workspace_shares SET permission = ?, password_salt = ?, password_hash = ?,
                         expires_at = ?, expires_in_hours = NULL, updated_at = ? WHERE id = ?""",
                      (permission, password_salt, password_hash, expires_at, now, new_id))
            else:
                write("""UPDATE workspace_shares SET revoked_at = ?, updated_at = ?
                         WHERE owner = ? AND workspace_id = ? AND revoked_at IS NULL""",
                      (now, now, owner, workspace_id))
                write("""INSERT INTO workspace_shares (id, owner, workspace_id, token_hash, permission,
                         allow_math_ocr, password_salt, password_hash, expires_at, created_at, updated_at)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                      (new_id, owner, workspace_id, token_hash, permission, previous.get('allow_math_ocr', 0),
                       password_salt, password_hash, expires_at, now, now))
            write("""INSERT INTO workspace_share_policies (owner, workspace_id, share_id, unified_token, link_access,
                     allow_fork_export, protect_owner_layer, password_hash, expires_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (owner, workspace_id) DO UPDATE SET
                     share_id = excluded.share_id, unified_token = excluded.unified_token, link_access = excluded.link_access,
                     allow_fork_export = excluded.allow_fork_export, protect_owner_layer = excluded.protect_owner_layer,
                     password_hash = excluded.password_hash, expires_at = excluded.expires_at""",
                  (owner, workspace_id, new_id, token, mode, None if allow is None else int(allow),
                   int(protection), password_hash, expires_at))
            if mode == 'off' and not was_off:
                self.detach_link_drafts(owner, workspace_id, 'link_closed', run=write)
            return self.get_share_by_id(new_id, run=write)

    @staticmethod
    def _close_workspace_policy(run, owner, workspace_id):
        run("""UPDATE workspace_share_policies SET link_access = 'off'
               WHERE owner = ? AND workspace_id = ?""", (owner, workspace_id))

    def _workspace_collaboration_data(self, run, owner, workspace_id, *, old_snapshots=False):
        metadata = self._workspace_metadata(run, owner)
        inventory = WorkspaceInventory(metadata)
        members = inventory.members({workspace_id})
        members.update(node['res_id'] for node in self.acl_descendants(workspace_id, run=run)
                       if node['res_kind'] in ('document', 'canvas'))
        documents = [record for (collection, entity), record in metadata.items()
                     if entity in members and collection in WORKSPACE_COLLECTIONS]
        ids, args = self._ids(members)
        personal, personal_args = self._personal_workspace_cursors(owner, members, {workspace_id})
        canonical_owner = self.workspace_owner(run, workspace_id, None) == owner
        ops = run(f"""SELECT cursor, owner, payload, author_user_id, author_name, previous_value FROM operations
                      WHERE cursor IN (
                          {personal}
                          UNION SELECT cursor FROM operations WHERE ops_namespace = 'shared' AND namespace_id = ?
                              AND (owner = ? OR ? = 1)
                      ) ORDER BY cursor""", (*personal_args, workspace_id, owner, int(canonical_owner))).fetchall()
        operations = [(row, json.loads(row['payload'])) for row in ops]
        from .db import _SNAPSHOT_METADATA

        snapshot_status = '' if old_snapshots else 'AND s.tombstone_at IS NULL'
        stored = run(f"""SELECT {_SNAPSHOT_METADATA}, state, payload AS extras, tombstone_at
                      FROM snapshots s LEFT JOIN snapshot_extras USING (owner, doc_id, id)
                      WHERE s.owner = ? AND s.doc_id IN ({ids}) {snapshot_status}
                      ORDER BY created_at, id""", (owner, args)).fetchall()
        snapshots = []
        for row in stored:
            try:
                state, extras = self._snapshot_contents(owner, row)
            except FileNotFoundError:
                if row['tombstone_at'] is None:
                    raise
                continue
            snapshots.append((row, state, extras))
        historical_ops = []
        for row, op in operations:
            if row['previous_value'] is not None:
                historical_ops.append({**op, 'value': json.loads(row['previous_value'])})
            historical_ops.append(op)
        privacy = CanvasPrivacy(documents, historical_ops, [item for _, state, extras in snapshots
                                                            for item in (state, extras)])
        title = inventory.workspaces.get(workspace_id, {}).get('title') or workspace_id
        return metadata, members, title, operations, snapshots, privacy

    def fork_workspace(self, source_owner, workspace_id, caller, *, title=None, access, authorize=None, now=None):
        from .db import SHARE_ANNOTATIONS

        now = int(time.time()) if now is None else now
        new_workspace = uuid4().hex
        with self._documents_lock, self._cloud_workspace_write({source_owner, caller}, lock_media=True) as run:
            if authorize:
                authorize(run)
            metadata, members, source_title, operations, snapshots, privacy = self._workspace_collaboration_data(
                run, source_owner, workspace_id,
            )
            title = title or f'{source_title} (副本)'
            ids = {identifier: uuid4().hex for identifier in members}
            ids[workspace_id] = new_workspace
            visible = []
            source_cursors = []
            references = {source_owner: set()}
            for row, op in operations:
                filtered = privacy.filter_op(op, None)
                if filtered is not None:
                    if filtered['collection'] in SHARE_ANNOTATIONS or filtered['collection'] == 'elements':
                        filtered = _with_author(filtered, row['author_user_id'] or row['owner'], row['author_name'])
                    ids.setdefault(op['entityId'], uuid4().hex)
                    visible.append(filtered)
                    source_cursors.append(row['cursor'])
                    references.setdefault(row['owner'], set()).update(blob_references(filtered.get('value')))
                    references[source_owner].update(blob_references(filtered.get('value')))
            copied_snapshots = [(row, privacy.filter_snapshot(state, None), privacy.filter_snapshot(extras, None))
                                for row, state, extras in snapshots]
            copied_metadata = {(collection, entity): privacy.filter_snapshot(value, None)
                               for (collection, entity), value in metadata.items() if entity in members}
            for value in copied_metadata.values():
                references[source_owner].update(blob_references(value))
            for _, state, extras in copied_snapshots:
                references[source_owner].update(blob_references(state) | blob_references(extras))
                for payload in (state, extras):
                    for _, item in _canvas_items(payload, {*SHARE_ANNOTATIONS, 'elements'}):
                        ids.setdefault(item['id'], uuid4().hex)
            digests = set().union(*references.values())
            for digest in sorted(digests):
                self._cloud_lock(run, 'blob', digest)
            blob_sizes = {}
            for account, referenced in references.items():
                if referenced:
                    blob_sizes.update({digest: size for digest, size in self._sizes(run, (account,), persist=False).items()
                                       if digest in referenced})
            refs = blob_sizes.keys()
            caller_sizes = self._sizes(run, (caller,), persist=False)
            charged = sum(blob_sizes[digest] for digest in refs - caller_sizes.keys())
            used = access.dailyos_used_bytes + sum(caller_sizes.values())
            quota = access.quota_bytes
            if quota is not None and charged and used + charged > quota:
                raise AccessError(413, 'QUOTA_EXCEEDED', 'Cloud storage quota exceeded',
                                  used_bytes=used, quota_bytes=quota, incoming_bytes=charged)

            parent = self.upsert_acl_node('workspace', new_workspace, owner=caller, run=run)
            for member in sorted(members - {workspace_id}):
                for kind in ('document', 'canvas'):
                    if self.get_acl_node(kind, member, run=run):
                        self.upsert_acl_node(kind, ids[member], parent['id'], run=run)
                        break
            source_ops = sorted(range(len(visible)), key=lambda index: (visible[index]['opId'], -index))
            op_ids = {position: f'{new_workspace}-{index:016x}' for index, position in enumerate(source_ops)}
            version_op_ids = {}
            cloned = []
            for position, op in enumerate(visible):
                copied = _remap_canvas(op, ids)
                copied['opId'] = op_ids[position]
                version_op_ids.setdefault((op['collection'], copied['entityId'], op['opId']), copied['opId'])
                copied.pop('baseVersion', None)
                copied.pop('batchId', None)
                copied.pop('via', None)
                if op['entityId'] == workspace_id and copied['collection'] in WORKSPACE_COLLECTIONS:
                    if isinstance(copied.get('value'), dict):
                        copied['value'] = {key: value for key, value in copied['value'].items() if key not in _BOOKSHELF_FOLDERS}
                        copied['value']['title'] = title
                cloned.append(copied)
            if ('documents', workspace_id) not in copied_metadata:
                copied_metadata['documents', workspace_id] = copied_metadata.get(('workspaces', workspace_id), {})
            projected = {(op['collection'], op['entityId']) for op in cloned}
            for (collection, entity), value in copied_metadata.items():
                target = ids[entity]
                if (collection, target) in projected:
                    continue
                copied = {**_remap_canvas(value, ids), 'id': target}
                if entity == workspace_id:
                    for key in _BOOKSHELF_FOLDERS:
                        copied.pop(key, None)
                    copied['title'] = title
                stamp = value.get('updatedAt')
                cloned.append({'opId': uuid4().hex, 'collection': collection, 'action': 'put',
                               'entityId': target, 'documentId': target, 'timestamp': stamp if type(stamp) is int else now * 1000,
                               'value': copied})

            def fork_attributes(_run, op):
                return (op.get('authorUserId') or caller, 'fork', None, None, None, 'personal', caller)

            cursors = self._append_operations(caller, cloned, ready=[], prepare=fork_attributes, persist_snapshots=True, run=run)
            for row, state, extras in copied_snapshots:
                doc_id = ids[row['doc_id']]
                state = _remap_canvas(state, ids)
                extras = _remap_canvas(extras, ids)
                through = bisect_right(source_cursors, row['head_cursor'] or 0)
                head = cursors[through - 1] if through else cursors[0] - 1
                if row['kind'] == 'bundle' and isinstance(state, dict):
                    state['cursor'] = head
                    versions = state.get('versions')
                    if isinstance(versions, dict):
                        for collection, entries in versions.items():
                            if not isinstance(entries, dict):
                                continue
                            for entity, item in entries.items():
                                key = collection, entity, item.get('opId') if isinstance(item, dict) else None
                                if key in version_op_ids:
                                    item['opId'] = version_op_ids[key]
                self._insert_inline_collab_snapshot(run, caller, doc_id, uuid4().hex, row, state, extras, head)
            for digest in sorted(refs):
                run("""INSERT INTO blob_owners (owner, sha256, created_at) VALUES (?, ?, ?)
                       ON CONFLICT (owner, sha256) DO NOTHING""", (caller, digest, now * 1000))
                run('UPDATE blobs SET unreferenced_since = NULL WHERE sha256 = ?', (digest,))
            self._upsert_workspace_refs(run, caller, new_workspace, refs, now)
        self._documents_versions[caller] = self._documents_versions.get(caller, 0) + 1
        return {'workspace_id': new_workspace, 'title': title, 'source_workspace_id': workspace_id,
                'copied_blob_count': len(refs), 'charged_bytes': charged}

    @staticmethod
    def _insert_inline_collab_snapshot(run, owner, doc_id, snapshot_id, row, state, extras, head):
        serialized = json.dumps(state)
        run("""INSERT INTO snapshots (doc_id, id, owner, created_at, kind, label, head_cursor, byte_size,
                 state, blob_refs_json, canvas_private) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)""",
            (doc_id, snapshot_id, owner, row['created_at'], row['kind'], row['label'], head, len(serialized.encode()),
             serialized, json.dumps(sorted(blob_references(state) | blob_references(extras)))))
        if extras:
            run('INSERT INTO snapshot_extras (owner, doc_id, id, payload) VALUES (?, ?, ?, ?)',
                (owner, doc_id, snapshot_id, json.dumps(extras)))

    def list_detached_private_drafts(self, owner, *, now=None):
        now = int(time.time()) if now is None else now
        with self.transaction() as run:
            rows = run("""SELECT * FROM detached_private_drafts WHERE owner_user_id = ? AND expires_at > ?
                          ORDER BY created_at DESC, id DESC""", (owner, now)).fetchall()
        return [self._draft_metadata(row) for row in rows]

    @staticmethod
    def _draft_metadata(row):
        payload = json.loads(row['payload_json'])
        return {**{field: row[field] for field in ('id', 'workspace_id', 'workspace_title', 'detached_reason',
                                                'created_at', 'expires_at')},
                'layer_count': len(payload['layers']), 'stroke_count': len(payload['strokes'])}

    def get_detached_private_draft(self, owner, draft_id, *, now=None):
        now = int(time.time()) if now is None else now
        with self.transaction() as run:
            row = run('SELECT * FROM detached_private_drafts WHERE owner_user_id = ? AND id = ? AND expires_at > ?',
                      (owner, draft_id, now)).fetchone()
        return {**self._draft_metadata(row), **json.loads(row['payload_json'])} if row else None

    def purge_expired_detached_drafts(self, *, now):
        with self.transaction(write=True) as run:
            return run('DELETE FROM detached_private_drafts WHERE expires_at <= ?', (now,)).rowcount

    def detach_link_drafts(self, owner, workspace_id, reason, *, run=None, include_members=False, rewrite=True):
        with self.acl_write(run) as write:
            self._lock_snapshot_owner(write, owner, shared=False)
            metadata = self._workspace_metadata(write, owner)
            members = WorkspaceInventory(metadata).members({workspace_id})
            members.update(node['res_id'] for node in self.acl_descendants(workspace_id, run=write)
                           if node['res_kind'] in ('document', 'canvas'))
            identifiers, args = self._ids(members)
            if not (any(CanvasPrivacy(documents=(value,)).has_private for (_, key), value in metadata.items() if key in members)
                    or write(f"SELECT 1 FROM workspace_private_canvas WHERE owner = ? AND document_id IN ({identifiers}) LIMIT 1",
                             (owner, args)).fetchone()
                    or write(f"""SELECT 1 FROM snapshots WHERE owner = ? AND doc_id IN ({identifiers})
                                 AND (canvas_private IS NULL OR canvas_private <> 0) LIMIT 1""",
                             (owner, args)).fetchone()):
                return {}
            data = self._workspace_collaboration_data(write, owner, workspace_id, old_snapshots=True)
            privacy = data[-1]
            users = privacy.private_owners
            users = {user for user in users if user and user != owner and (
                include_members or not explicit_role(self, workspace_id, user, run=write)
            )}
            return self._detach_private_drafts(write, owner, workspace_id, users, reason, data, rewrite=rewrite)

    def remove_workspace_member(self, owner, workspace_id, target_id, stroke_policy, *, run=None,
                                pending_operations=None):
        now = int(time.time())
        with self.acl_write(run) as write:
            self._lock_snapshot_owner(write, owner, shared=False)
            data = self._workspace_collaboration_data(write, owner, workspace_id, old_snapshots=True)
            removed = self._public_member_elements(data, target_id) if stroke_policy == 'remove' else {}
            drafts = self._detach_private_drafts(write, owner, workspace_id, {target_id}, 'member_removed', data,
                                                  remove_public=removed, now=now)
            node = self.get_acl_node('workspace', workspace_id, run=write)
            if node:
                write("""WITH RECURSIVE nodes(id) AS (
                             SELECT id FROM acl_nodes WHERE id = ?
                             UNION SELECT n.id FROM acl_nodes n JOIN nodes p ON n.parent_id = p.id
                         ) DELETE FROM acl_entries WHERE principal_kind = 'user' AND principal_id = ?
                             AND node_id IN (SELECT id FROM nodes)""", (node['id'], target_id))
                self.refresh_acl_sessions(write, node_id=node['id'])
            if removed:
                author = self.collaboration_profile(write, owner) or {}
                tombstones = [
                    {'opId': uuid4().hex, 'collection': collection, 'action': 'delete', 'value': None,
                     'documentId': prior['documentId'], 'entityId': entity, 'workspaceId': workspace_id,
                     'authorUserId': owner, 'authorName': author.get('display_name') or owner,
                     'timestamp': max(now * 1000, prior['timestamp'] + 1)}
                    for (collection, entity), prior in sorted(removed.items())
                ]

                def removal_attributes(_run, _op):
                    return (owner, 'governance', None, None, None,
                            'shared' if node else 'personal', workspace_id if node else owner)

                self._append_operations(owner, tombstones, ready=[], prepare=removal_attributes, run=write,
                                        persist_snapshots=False)
                if pending_operations is not None:
                    pending_operations.extend(tombstones)
        draft = drafts.get(target_id)
        return {'removed': True, 'user_id': target_id, 'stroke_policy': stroke_policy,
                'removed_stroke_count': sum(collection == 'strokes' for collection, _ in removed),
                'detached_private_draft_id': draft['id'] if draft else None,
                'detached_expires_at': draft['expires_at'] if draft else None}

    def _public_member_elements(self, data, target_id):
        from .db import SHARE_ANNOTATIONS

        _, _, _, operations, snapshots, privacy = data
        collections = {*SHARE_ANNOTATIONS, 'elements'}
        winners = {}
        for row, state, extras in snapshots:
            if row['tombstone_at'] is not None:
                continue
            for snapshot in (state, extras):
                visible = privacy.filter_snapshot(snapshot, None)
                for collection, item in _canvas_items(visible, collections):
                    key = collection, item['id']
                    versions = visible.get('versions') if isinstance(visible, dict) else None
                    entries = versions.get(collection) if isinstance(versions, dict) else None
                    version = entries.get(item['id']) if isinstance(entries, dict) else None
                    version = version if isinstance(version, dict) else {}
                    stamp = version.get('timestamp') or item.get('updatedAt')
                    winners[key] = {'value': item, 'documentId': version.get('documentId') or item.get('documentId') or row['doc_id'],
                                    'action': 'put', 'timestamp': stamp if type(stamp) is int else 0,
                                    'opId': str(version.get('opId', '')), 'authorUserId': item.get('authorUserId')}
        for row, op in operations:
            if op['collection'] not in collections or privacy.private_owner(op) is not None:
                continue
            key = op['collection'], op['entityId']
            old = winners.get(key)
            if old is None or (op['timestamp'], op['opId']) >= (old['timestamp'], old['opId']):
                winners[key] = _with_author(op, row['author_user_id'] or row['owner'], row['author_name'])
        return {key: op for key, op in winners.items() if op['action'] == 'put' and op.get('value')
                and op['value'].get('deleted') is not True and op['value'].get('authorUserId') == target_id}

    def _detach_private_drafts(self, run, owner, workspace_id, users, reason, data, *, remove_public=None,
                               now=None, rewrite=True):
        metadata, members, title, operations, snapshots, privacy = data
        remove_public = remove_public or {}
        now = int(time.time()) if now is None else now
        drafts = {}
        for user in sorted(users):
            payload = self._private_draft_payload(user, data)
            if payload is None:
                continue
            draft_id = uuid4().hex
            expires = now + DETACHED_DRAFT_SECONDS
            run("""INSERT INTO detached_private_drafts (id, workspace_id, workspace_title, owner_user_id,
                     source_workspace_owner, payload_json, detached_reason, created_at, expires_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (draft_id, workspace_id, title, user, owner, json.dumps(payload), reason, now, expires))
            drafts[user] = {'id': draft_id, 'expires_at': expires}
        if not rewrite or not (users or remove_public):
            return drafts

        def keep_private(user):
            return user not in users

        retired = []
        for row, op in operations:
            filtered = privacy.filter_op(op, keep_private)
            if filtered is None:
                retired.append(row['cursor'])
                continue
            previous = json.loads(row['previous_value']) if row['previous_value'] is not None else None
            former_op = privacy.filter_op({**op, 'value': previous}, keep_private) if previous is not None else None
            new_previous = former_op.get('value') if former_op else None
            if filtered != op or new_previous != previous:
                run('UPDATE operations SET payload = ?, previous_value = ? WHERE cursor = ?',
                    (json.dumps(filtered), json.dumps(new_previous) if new_previous is not None else None, row['cursor']))
        if retired:
            if self.postgres:
                self._retire_operations(run, 'o.cursor = ANY(?)', (retired,))
            else:
                ids, identifiers = self._ids(retired)
                self._retire_operations(run, f'o.cursor IN ({ids})', (identifiers,))

        # Snapshot-only values must be removed too. Mark just these entity keys
        # for the same traversal; the public oplog retains its explicit tombstones.
        for key in remove_public:
            privacy.private_entities[key] = ''

        def keep_snapshot_item(user):
            return keep_private(user) and not (remove_public and user == '')

        for (collection, entity), value in metadata.items():
            if entity in members and (cleaned := privacy.filter_snapshot(value, keep_snapshot_item)) != value:
                run('UPDATE metadata SET payload = ? WHERE owner = ? AND kind = ? AND id = ?',
                    (json.dumps(cleaned), owner, collection, entity))
        for row, state, extras in snapshots:
            cleaned = privacy.filter_snapshot(state, keep_snapshot_item)
            cleaned_extras = privacy.filter_snapshot(extras, keep_snapshot_item)
            if cleaned != state or cleaned_extras != extras:
                self._rewrite_collab_snapshot(run, owner, row, cleaned, cleaned_extras)
        self._reconcile_workspace_blobs_indexed(run, owner)
        return drafts

    @staticmethod
    def _private_draft_payload(user, data):
        from .db import SHARE_ANNOTATIONS

        metadata, members, _, operations, snapshots, privacy = data
        private_items = {}
        for row, state, extras in snapshots:
            if row['tombstone_at'] is None:
                for snapshot in (state, extras):
                    for collection, value, document_id in privacy.private_items(
                        snapshot, user, with_document=True, document_id=row['doc_id'],
                    ):
                        private_items[collection, value['id'], document_id] = value
        for (collection, entity), document in metadata.items():
            if entity in members and collection in WORKSPACE_COLLECTIONS:
                for name, value, document_id in privacy.private_items(document, user, with_document=True, document_id=entity):
                    private_items[name, value['id'], document_id] = value
        winners = {}
        for row, op in operations:
            if privacy.private_owner(op) != user:
                continue
            key = op['collection'], op['entityId'], op['documentId']
            old = winners.get(key)
            if old is None or (op['timestamp'], op['opId']) > (old['timestamp'], old['opId']):
                winners[key] = _with_author(op, row['author_user_id'] or row['owner'], row['author_name'])
        for key, op in winners.items():
            if op['action'] == 'put' and isinstance(op.get('value'), dict) and not op['value'].get('deleted'):
                filtered = privacy.filter_op(op, user)
                if filtered is not None:
                    private_items[key] = {**filtered['value'], 'id': key[1]}
            else:
                private_items.pop(key, None)
        if not private_items:
            return None
        export = {'format': 'inkos-canvas', 'version': 1, 'layers': [], 'strokes': [], 'elements': []}
        for (collection, entity, document_id), value in sorted(private_items.items(), key=lambda item: (
            item[0][0], item[0][1], item[0][2] or '',
        )):
            if collection in {*SHARE_ANNOTATIONS, 'layers', 'elements'}:
                export.setdefault(collection, []).append({**value, 'id': entity, 'documentId': document_id})
        return export if any(isinstance(value, list) and value for value in export.values()) else None

    @staticmethod
    def _rewrite_collab_snapshot(run, owner, row, state, extras):
        if row['storage_path'] or row['storage_key']:
            backend, key = row['storage_backend'], row['storage_key']
            if row['storage_path']:
                backend, key = 'legacy-local', json.dumps([owner, row['storage_path']])
            run("""INSERT INTO detached_snapshot_objects (storage_backend, storage_key) VALUES (?, ?)
                   ON CONFLICT (storage_backend, storage_key) DO NOTHING""", (backend, key))
        serialized = json.dumps(state)
        private = int(CanvasPrivacy(snapshots=(state, extras)).has_private)
        run("""UPDATE snapshots SET state = ?, byte_size = ?, storage_path = NULL, storage_key = NULL,
                 checksum_sha256 = NULL, summary = NULL, blob_refs_json = ?, canvas_private = ?
                 WHERE owner = ? AND doc_id = ? AND id = ?""",
            (serialized, len(serialized.encode()), json.dumps(sorted(blob_references(state) | blob_references(extras))),
             private, owner, row['doc_id'], row['id']))
        run('DELETE FROM snapshot_extras WHERE owner = ? AND doc_id = ? AND id = ?', (owner, row['doc_id'], row['id']))
        if extras:
            run('INSERT INTO snapshot_extras (owner, doc_id, id, payload) VALUES (?, ?, ?, ?)',
                (owner, row['doc_id'], row['id'], json.dumps(extras)))
