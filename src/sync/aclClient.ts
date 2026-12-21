import { requestShareApi } from './collabClient';
import type { SharedWorkspaceItem, SyncConfig } from './syncClient';

type AclConfig = Pick<SyncConfig, 'serverUrl' | 'authToken'>;

export interface RevertBatchResult {
  batchId: string;
  reverted: string[];
  skipped: Array<{ entityId: string; reason: string }>;
}

export function revertBatch(serverUrl: string, token: string, batchId: string, skipModified = true) {
  return requestShareApi<RevertBatchResult>(
    { serverUrl, authToken: token }, `/api/sync/batches/${encodeURIComponent(batchId)}/revert`, { method: 'POST' }, { skipModified },
  );
}

export type AclResourceKind = 'folder' | 'workspace' | 'document' | 'canvas';
export type AclRole = 'owner' | 'admin' | 'editor' | 'commenter' | 'viewer';
export type LinkPermission = 'off' | 'view' | 'edit';

export interface AclEntry {
  principalId: string;
  principalKind?: 'user' | 'group' | 'public';
  role: AclRole;
  displayName?: string;
}

export interface AclNodeState {
  resKind?: AclResourceKind;
  resId?: string;
  nodeId?: string;
  parentId?: string | null;
  inherit?: boolean;
  isOverridden?: boolean;
  entries?: AclEntry[];
  permanentLink?: { token: string; role: 'viewer' | 'commenter' | 'editor'; expiresAt?: number | null } | null;
  link?: { permission: LinkPermission } | null;
  linkPermission?: LinkPermission;
}

export interface AccessibleWorkspaceNodes {
  workspaceId: string;
  allowedResourceIds?: string[] | null;
  allowedDocumentIds?: string[] | null;
  nodes?: { resKind: AclResourceKind; resId: string }[];
}

export type WorkspaceLinkAccess = 'off' | 'invited_only' | 'auth_view' | 'auth_edit' | 'public_view';
export type WorkspaceMemberRole = 'viewer' | 'editor' | 'admin' | 'owner';

export interface WorkspaceCollaborator {
  user_id: string;
  role: WorkspaceMemberRole;
  display_name?: string | null;
  avatar_url?: string | null;
  masked_contact?: string | null;
  granted_at?: number;
  expires_at?: number | null;
}

export interface WorkspaceSharePolicy {
  workspace_id: string;
  link_access: WorkspaceLinkAccess;
  allow_fork_export: boolean;
  protect_owner_layer: boolean;
  has_password: boolean;
  expires_at: number | null;
  share_token: string | null;
  share_url: string | null;
  share_id: string | null;
  members: WorkspaceCollaborator[];
}

export interface DetachedPrivateDraft {
  id: string;
  workspace_id: string;
  workspace_title: string;
  detached_reason: string;
  created_at: number;
  expires_at: number;
  layer_count: number;
  stroke_count: number;
}

function workspacePath(workspaceId: string) {
  return `/api/workspaces/${encodeURIComponent(workspaceId)}`;
}

export function getWorkspaceSharePolicy(config: AclConfig, workspaceId: string, signal?: AbortSignal) {
  return requestShareApi<WorkspaceSharePolicy>(config, `${workspacePath(workspaceId)}/share-policy`, { method: 'GET', signal });
}

export function updateWorkspaceSharePolicy(config: AclConfig, workspaceId: string, input: {
  link_access: WorkspaceLinkAccess;
  allow_fork_export: boolean;
  protect_owner_layer: boolean;
  password?: string | null;
  expires_at?: number | null;
}) {
  return requestShareApi<WorkspaceSharePolicy>(config, `${workspacePath(workspaceId)}/share-policy`, { method: 'PUT' }, input);
}

export async function inviteWorkspaceMember(config: AclConfig, workspaceId: string, input: {
  contact: string;
  role: 'viewer' | 'editor';
}) {
  const result = await requestShareApi<{ member: WorkspaceCollaborator }>(
    config, `${workspacePath(workspaceId)}/members/invite`, { method: 'POST' }, input,
  );
  return result.member;
}

export function removeWorkspaceMember(config: AclConfig, workspaceId: string, userId: string, strokePolicy: 'keep' | 'remove') {
  const query = new URLSearchParams({ stroke_policy: strokePolicy });
  return requestShareApi<{ removed: boolean; user_id: string; stroke_policy: 'keep' | 'remove'; detached_private_draft_id?: string | null; detached_expires_at?: number | null }>(
    config, `${workspacePath(workspaceId)}/members/${encodeURIComponent(userId)}?${query}`, { method: 'DELETE' },
  );
}

export function fetchDetachedPrivateDrafts(config: AclConfig, signal?: AbortSignal) {
  return requestShareApi<{ drafts: DetachedPrivateDraft[] }>(config, '/api/private-drafts/detached', { method: 'GET', signal });
}

export async function fetchSharedWithMeWorkspaces(config: AclConfig, signal?: AbortSignal) {
  const result = await requestShareApi<SharedWorkspaceItem[] | { workspaces: SharedWorkspaceItem[] }>(
    config, '/api/workspaces/shared-with-me', { method: 'GET', signal },
  );
  const workspaces = Array.isArray(result) ? result : result.workspaces ?? [];
  return workspaces.map((item) => ({ ...item, token: item.token ?? item.share_token ?? undefined }));
}

export function exportDetachedPrivateDraft(config: AclConfig, draftId: string) {
  return requestShareApi<Record<string, unknown>>(
    config, `/api/private-drafts/detached/${encodeURIComponent(draftId)}/export`, { method: 'POST' }, { format: 'json' },
  );
}

function nodePath(resKind: AclResourceKind, resId: string) {
  return `/api/acl/nodes/${encodeURIComponent(resKind)}/${encodeURIComponent(resId)}`;
}

export function normalizeAclNode(node: AclNodeState): AclNodeState {
  const { permanentLink } = node;
  if (permanentLink === undefined) return node;
  const permission = permanentLink === null ? 'off' : permanentLink.role === 'editor' ? 'edit' : 'view';
  return { ...node, linkPermission: permission, link: { permission } };
}

export async function getAclNode(config: AclConfig, resKind: AclResourceKind, resId: string, signal?: AbortSignal) {
  const result = await requestShareApi<AclNodeState & { node?: AclNodeState }>(
    config, nodePath(resKind, resId), { method: 'GET', signal },
  );
  const { node, ...fields } = result;
  return normalizeAclNode({ ...node, ...fields });
}

async function mutateAclNode(config: AclConfig, path: string, method: 'PUT' | 'POST' | 'DELETE', body?: unknown) {
  const result = await requestShareApi<void | AclNodeState>(config, path, { method }, body);
  return result && normalizeAclNode(result);
}

export function updateAclInherit(config: AclConfig, resKind: AclResourceKind, resId: string, body: { inherit: boolean }) {
  return mutateAclNode(config, `${nodePath(resKind, resId)}/inherit`, 'PUT', body);
}

export function upsertAclEntry(config: AclConfig, resKind: AclResourceKind, resId: string, body: AclEntry) {
  return mutateAclNode(config, `${nodePath(resKind, resId)}/entries`, 'POST', {
    ...body, principalKind: body.principalKind ?? 'user',
  });
}

export function deleteAclEntry(config: AclConfig, resKind: AclResourceKind, resId: string, principalId: string) {
  return mutateAclNode(config, `${nodePath(resKind, resId)}/entries/${encodeURIComponent(principalId)}`, 'DELETE');
}

export function updatePermanentLink(config: AclConfig, resKind: AclResourceKind, resId: string, { permission }: { permission: LinkPermission }) {
  return mutateAclNode(config, `${nodePath(resKind, resId)}/link`, 'PUT', {
    enabled: permission !== 'off', role: permission === 'edit' ? 'editor' : 'viewer',
  });
}

export function getAccessibleWorkspaceNodes(config: AclConfig, workspaceId: string, signal?: AbortSignal) {
  return requestShareApi<AccessibleWorkspaceNodes>(
    config, `/api/acl/workspaces/${encodeURIComponent(workspaceId)}/accessible-nodes`, { method: 'GET', signal },
  );
}
