import { inkDb } from '../db/inkDb';
import { findGroup, isDockNode } from '../store/dockLayout';
import { applyWorkspaceSession } from '../store/library';
import { useInkStore } from '../store/useInkStore';
import type { RemoteSessionState } from '../types/ink';
import { randomUuid } from '../utils/randomUuid';
import { createSyncOperation, type SyncOperation } from './syncClient';
import { putCoalescedSyncOps } from './pendingSyncOps';

export const SESSION_STATE_ENTITY_ID = '__session_state__';
export const REMOTE_SESSION_KV_KEY = 'remote-session-state';
const localSessionKey = 'local-session-state';
const deviceIdKey = 'inkos-device-id';
const handledSessionKey = 'handled-remote-session';
const pushDelayMs = 1_500;

type SessionFields = Pick<RemoteSessionState, 'view' | 'activeWorkspaceId' | 'openWorkspaceIds' | 'activeDocId' | 'activePage' | 'dockLayouts'>;
type HandoffEvaluation = { action: 'apply' | 'notify' | 'ignore'; remote?: RemoteSessionState };

let pushTimer: ReturnType<typeof setTimeout> | undefined;

export function getOrCreateDeviceId(): Promise<string> {
  return inkDb.transaction('rw', inkDb.kv, async () => {
    const stored = (await inkDb.kv.get(deviceIdKey))?.value;
    if (typeof stored === 'string' && stored) return stored;
    const id = randomUuid();
    await inkDb.kv.put({ key: deviceIdKey, value: id });
    return id;
  });
}

export function scheduleSessionStatePush(partial: SessionFields): void {
  clearTimeout(pushTimer);
  const session = { ...partial, openWorkspaceIds: [...partial.openWorkspaceIds],
    ...(partial.dockLayouts && { dockLayouts: { ...partial.dockLayouts } }), updatedAt: Date.now() };
  pushTimer = setTimeout(() => {
    pushTimer = undefined;
    void (async () => {
      const deviceId = await getOrCreateDeviceId();
      const value: RemoteSessionState = { ...session, id: SESSION_STATE_ENTITY_ID, kind: 'session-state', deviceId };
      await inkDb.transaction('rw', [inkDb.kv, inkDb.syncOps], async () => {
        const current = (await inkDb.kv.get(localSessionKey))?.value;
        if (isRemoteSessionState(current) && current.updatedAt > value.updatedAt) return;
        await inkDb.kv.put({ key: localSessionKey, value });
        // The queued record tracks unsent state and doubles as the legacy sync payload.
        await putCoalescedSyncOps([createSyncOperation('workspaces', value.id, value.id, value, value.updatedAt)], inkDb.syncOps);
      });
    })().catch((error: unknown) => {
      useInkStore.setState({ persistenceError: error instanceof Error ? error.message : String(error) });
    });
  }, pushDelayMs);
}

export function isRemoteSessionState(value: unknown): value is RemoteSessionState {
  if (!value || typeof value !== 'object') return false;
  const state = value as Partial<RemoteSessionState>;
  return state.id === SESSION_STATE_ENTITY_ID && state.kind === 'session-state' &&
    (state.view === 'library' || state.view === 'workspace') &&
    (state.activeWorkspaceId === null || typeof state.activeWorkspaceId === 'string') &&
    Array.isArray(state.openWorkspaceIds) && state.openWorkspaceIds.every((id) => typeof id === 'string') &&
    (state.activeDocId == null || typeof state.activeDocId === 'string') &&
    (state.activePage == null || (Number.isInteger(state.activePage) && state.activePage > 0)) &&
    (state.dockLayouts === undefined || isSessionDockLayouts(state.dockLayouts)) &&
    typeof state.updatedAt === 'number' && Number.isFinite(state.updatedAt) &&
    typeof state.deviceId === 'string' && state.deviceId.length > 0;
}

function isSessionDockLayouts(layouts: unknown): boolean {
  if (!layouts || typeof layouts !== 'object' || Array.isArray(layouts)) return false;
  return Object.values(layouts).every((layout) => {
    if (!layout || typeof layout !== 'object') return false;
    const { dockRoot, activeGroupId, dockPreset } = layout;
    return typeof activeGroupId === 'string' && isDockNode(dockRoot) && !!findGroup(dockRoot, activeGroupId) &&
      (dockPreset === undefined || ['single', 'split-2', 't-3', 'cols-3', 'grid-2x2'].includes(dockPreset));
  });
}

export function isSessionStateOperation({ collection, entityId, documentId }: SyncOperation): boolean {
  return (collection === 'workspaces' || collection === 'sessionState') &&
    entityId === SESSION_STATE_ENTITY_ID && documentId === SESSION_STATE_ENTITY_ID;
}

export async function persistRemoteSessionState(value: unknown): Promise<boolean> {
  if (!isRemoteSessionState(value)) return false;
  const current = (await inkDb.kv.get(REMOTE_SESSION_KV_KEY))?.value;
  if (isRemoteSessionState(current) && (current.updatedAt > value.updatedAt ||
    (current.updatedAt === value.updatedAt && current.deviceId === value.deviceId))) return false;
  await inkDb.kv.put({ key: REMOTE_SESSION_KV_KEY, value });
  return true;
}

export function evaluateSessionHandoff(
  remote: RemoteSessionState | undefined,
  localDeviceId: string,
  localLastInteractionAt: number,
  userHasNavigatedLocally: boolean,
): HandoffEvaluation {
  if (!remote || remote.deviceId === localDeviceId || remote.updatedAt <= localLastInteractionAt) return { action: 'ignore' };
  return { action: userHasNavigatedLocally ? 'notify' : 'apply', remote };
}

export async function applyRemoteSessionState(remote: RemoteSessionState): Promise<void> {
  await applyWorkspaceSession(remote);
}

export async function processRemoteSessionHandoff(): Promise<void> {
  const rows = await inkDb.kv.bulkGet([REMOTE_SESSION_KV_KEY, localSessionKey, handledSessionKey]);
  const [value, localSession, handledSession] = rows.map((row) => row?.value);
  if (!isRemoteSessionState(value)) return;
  if (!useInkStore.getState().libraryReady) return;
  const deviceId = await getOrCreateDeviceId();
  const sessionKey = JSON.stringify([deviceId, value.deviceId, value.updatedAt]);
  if (sessionKey === handledSession) return;
  const state = useInkStore.getState();
  const interactionAt = Math.max(state.localLastInteractionAt, isRemoteSessionState(localSession) ? localSession.updatedAt : 0);
  const { action } = evaluateSessionHandoff(value, deviceId, interactionAt, state.userHasNavigatedLocally);
  if (action !== 'ignore' && value.view === 'workspace' && !state.documents.some((doc) =>
    doc.id === value.activeWorkspaceId && doc.trashedAt === null && !doc.parentWorkspaceId)) return;
  if (action === 'notify') state.setPendingRemoteHandoff(value);
  if (action === 'apply') await applyWorkspaceSession(value);
  await inkDb.kv.put({ key: handledSessionKey, value: sessionKey });
}
