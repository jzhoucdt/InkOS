import { requestShareApi } from './collabClient';
import type { SyncConfig } from './syncClient';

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
