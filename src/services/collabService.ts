import * as aclClient from '../sync/aclClient';
import * as collabBridge from '../sync/collabBridge';
import * as collabClient from '../sync/collabClient';
import * as collabShareLink from '../sync/collabShareLink';
import * as shareBundle from '../sync/shareBundle';

export type {
  AclNodeState,
  AclResourceKind,
  AclRole,
  LinkPermission,
  WorkspaceCollaborator,
  WorkspaceLinkAccess,
  WorkspaceSharePolicy,
} from '../sync/aclClient';

export type { PreparedGuestRoom } from '../sync/collabBridge';

export type {
  CollabParticipant,
  ShareInfo,
  SharePermission,
  ShareSummary,
} from '../sync/collabClient';

export type { ShareSkeletonProgress } from '../sync/shareBundle';

export const CollabHttpError = collabClient.CollabHttpError;
export type CollabHttpError = collabClient.CollabHttpError;

// Collab client facade
export function createWorkspaceShare(...args: Parameters<typeof collabClient.createWorkspaceShare>) {
  return collabClient.createWorkspaceShare(...args);
}

export function fetchShareInfo(...args: Parameters<typeof collabClient.fetchShareInfo>) {
  return collabClient.fetchShareInfo(...args);
}

export function getWorkspaceShare(...args: Parameters<typeof collabClient.getWorkspaceShare>) {
  return collabClient.getWorkspaceShare(...args);
}

export function revokeWorkspaceShare(...args: Parameters<typeof collabClient.revokeWorkspaceShare>) {
  return collabClient.revokeWorkspaceShare(...args);
}

export function rotateWorkspaceShare(...args: Parameters<typeof collabClient.rotateWorkspaceShare>) {
  return collabClient.rotateWorkspaceShare(...args);
}

export function unlockShare(...args: Parameters<typeof collabClient.unlockShare>) {
  return collabClient.unlockShare(...args);
}

export function updateWorkspaceShare(...args: Parameters<typeof collabClient.updateWorkspaceShare>) {
  return collabClient.updateWorkspaceShare(...args);
}

// Guest collab bridge facade
export function getGuestRoomAccountSettings(...args: Parameters<typeof collabBridge.getGuestRoomAccountSettings>) {
  return collabBridge.getGuestRoomAccountSettings(...args);
}

export function prepareGuestCollabRoom(...args: Parameters<typeof collabBridge.prepareGuestCollabRoom>) {
  return collabBridge.prepareGuestCollabRoom(...args);
}

export async function mountOwnerCollabRoom(...args: Parameters<typeof collabBridge.mountOwnerCollabRoom>) {
  const mod = await import('../sync/collabBridge');
  return mod.mountOwnerCollabRoom(...args);
}

export async function getRoomBlobCache(...args: Parameters<typeof import('../sync/roomBlobCache').getRoomBlobCache>) {
  const mod = await import('../sync/roomBlobCache');
  return mod.getRoomBlobCache(...args);
}

// Share link token cache facade
export function cacheShareToken(...args: Parameters<typeof collabShareLink.cacheShareToken>) {
  return collabShareLink.cacheShareToken(...args);
}

export function readShareToken(...args: Parameters<typeof collabShareLink.readShareToken>) {
  return collabShareLink.readShareToken(...args);
}

export function subscribeShareTokenChanges(...args: Parameters<typeof collabShareLink.subscribeShareTokenChanges>) {
  return collabShareLink.subscribeShareTokenChanges(...args);
}

// Share bundle hydration facade
export function fetchShareSkeletonBundle(...args: Parameters<typeof shareBundle.fetchShareSkeletonBundle>) {
  return shareBundle.fetchShareSkeletonBundle(...args);
}

// ACL and shared-with-me facade
export function deleteAclEntry(...args: Parameters<typeof aclClient.deleteAclEntry>) {
  return aclClient.deleteAclEntry(...args);
}

export function exportDetachedPrivateDraft(...args: Parameters<typeof aclClient.exportDetachedPrivateDraft>) {
  return aclClient.exportDetachedPrivateDraft(...args);
}

export function fetchDetachedPrivateDrafts(...args: Parameters<typeof aclClient.fetchDetachedPrivateDrafts>) {
  return aclClient.fetchDetachedPrivateDrafts(...args);
}

export function fetchSharedWithMeWorkspaces(...args: Parameters<typeof aclClient.fetchSharedWithMeWorkspaces>) {
  return aclClient.fetchSharedWithMeWorkspaces(...args);
}

export function getAclNode(...args: Parameters<typeof aclClient.getAclNode>) {
  return aclClient.getAclNode(...args);
}

export function getWorkspaceSharePolicy(...args: Parameters<typeof aclClient.getWorkspaceSharePolicy>) {
  return aclClient.getWorkspaceSharePolicy(...args);
}

export function inviteWorkspaceMember(...args: Parameters<typeof aclClient.inviteWorkspaceMember>) {
  return aclClient.inviteWorkspaceMember(...args);
}

export function normalizeAclNode(...args: Parameters<typeof aclClient.normalizeAclNode>) {
  return aclClient.normalizeAclNode(...args);
}

export function removeWorkspaceMember(...args: Parameters<typeof aclClient.removeWorkspaceMember>) {
  return aclClient.removeWorkspaceMember(...args);
}

export function updateAclInherit(...args: Parameters<typeof aclClient.updateAclInherit>) {
  return aclClient.updateAclInherit(...args);
}

export function updatePermanentLink(...args: Parameters<typeof aclClient.updatePermanentLink>) {
  return aclClient.updatePermanentLink(...args);
}

export function updateWorkspaceSharePolicy(...args: Parameters<typeof aclClient.updateWorkspaceSharePolicy>) {
  return aclClient.updateWorkspaceSharePolicy(...args);
}

export function upsertAclEntry(...args: Parameters<typeof aclClient.upsertAclEntry>) {
  return aclClient.upsertAclEntry(...args);
}
