import { invoke } from '@tauri-apps/api/core';
import { liveQuery } from 'dexie';
import { inkDb } from '../db/inkDb';
import { hasPendingLibraryWrites } from '../store/library';
import { hasActiveUploads, useTransferStore } from '../store/transferStore';
import { useInkStore } from '../store/useInkStore';
import { isExitDirty, type ExitDirtyState } from './exitSyncGuard';
import { stripSyncOperationLegacyPayload } from './legacySyncPayload';
import { createSyncClient, type SyncConfig, type SyncOperation } from './syncClient';

export const pendingExitKey = 'pending-sync-on-exit';
const EXIT_KEEPALIVE_DEBOUNCE_MS = 250;
const KEEPALIVE_OPERATION_LIMIT = 75;

function localWritesPending() {
  return useInkStore.getState().hasPendingPersistence() || hasPendingLibraryWrites();
}

function exitState(pendingSyncOps: number): ExitDirtyState {
  return {
    pendingSyncOps,
    hasActiveUploads: hasActiveUploads(useTransferStore.getState().items),
    dirtyLocalPersistence: localWritesPending(),
  };
}

function flushLocal() {
  return useInkStore.getState().flushPersistence();
}

export const desktopExit = {
  async listen(handler: () => void) {
    const { listen } = await import('@tauri-apps/api/event');
    return listen('app-close-requested', handler);
  },
  exit: () => invoke<void>('exit_app'),
  async readState() {
    // A write can leave the in-memory queue after count() takes its IDB snapshot.
    const writing = localWritesPending();
    const state = exitState(await inkDb.syncOps.count());
    if (writing && !state.dirtyLocalPersistence) return exitState(await inkDb.syncOps.count());
    return state;
  },
  flush: flushLocal,
  async persistPending(dirty: ExitDirtyState) {
    await inkDb.kv.put({ key: pendingExitKey, value: { ...dirty, savedAt: Date.now() } });
  },
};

// Use the normal operations envelope. The request budget includes punctuation and UTF-8 expansion.
export function keepaliveBody(ops: SyncOperation[]): string | undefined {
  const encoder = new TextEncoder();
  let bytes = encoder.encode('{"operations":[]}').length;
  const parts: string[] = [];
  for (const op of ops) {
    if (op.lastConflict || op.collection === 'workspaceSnapshots' || op.collection === 'sessionState') continue;
    let operation = stripSyncOperationLegacyPayload(op);
    if (op.collection === 'documents' && op.action === 'put') {
      const doc = op.value as { sourceSha256?: string; updatedAt?: number } | undefined;
      // File metadata must wait for blob upload. The untouched starter board stays local.
      if (!doc || doc.sourceSha256 || (op.entityId === 'default' && doc.updatedAt === 0)) continue;
      operation = { ...op, value: { ...doc, syncState: 'synced', syncError: undefined, coverDataUrl: null } };
    }
    const part = JSON.stringify(operation);
    const size = encoder.encode(part).length + Number(parts.length > 0);
    if (bytes + size > 65_536) continue;
    bytes += size;
    parts.push(part);
  }
  if (parts.length) return '{"operations":[' + parts.join(',') + ']}';
}

export function installWebExitGuard(getConfig: () => SyncConfig | undefined, sync: () => Promise<unknown>) {
  let pending = 0;
  let body: string | undefined;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshGeneration = 0;
  let disposed = false;
  const settings = useInkStore.getState().workspaceSettings;
  const enabled = settings.syncEnabled && !!settings.serverUrl.trim();

  function cancelRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
    ++refreshGeneration;
  }

  async function refreshBody() {
    cancelRefresh();
    const generation = refreshGeneration;
    try {
      const operations = await inkDb.syncOps.limit(KEEPALIVE_OPERATION_LIMIT).toArray();
      if (!disposed && generation === refreshGeneration) body = keepaliveBody(operations);
    } catch {
      if (!disposed && generation === refreshGeneration) body = undefined;
    }
  }

  const queue = liveQuery(() => inkDb.syncOps.count()).subscribe({
    next(count) {
      const previous = pending;
      pending = count;
      if (!enabled) return;
      if (count <= previous) {
        cancelRefresh();
        body = undefined;
      }
      if (!count) return;
      if (!previous) void refreshBody();
      else {
        ++refreshGeneration;
        clearTimeout(refreshTimer);
        refreshTimer = setTimeout(refreshBody, EXIT_KEEPALIVE_DEBOUNCE_MS);
      }
    },
    error() {
      cancelRefresh();
      body = undefined;
    },
  });
  let bound = false;
  if (enabled) {
    void import('./workspaceSync').then(({ assertWorkspaceSyncAccount }) => assertWorkspaceSyncAccount(settings))
      .then(() => { bound = true; }).catch(() => undefined);
  }

  function beforeUnload(event: BeforeUnloadEvent) {
    if (!isExitDirty(exitState(pending))) return;
    event.preventDefault();
    event.returnValue = '';
  }

  function pageHide() {
    void flushLocal().catch(() => undefined);
    const config = getConfig();
    if (!body || !bound || !config || config.serverUrl !== settings.serverUrl ||
        config.authToken !== settings.authToken || config.accountId !== settings.accountId) return;
    // Only normal sync can acknowledge or remove queued operation IDs.
    void createSyncClient(config).pushKeepalive(body).catch(() => undefined);
  }

  function persistHidden() {
    if (document.visibilityState !== 'hidden') return;
    void flushLocal().then(() => {
      if (disposed || !enabled) return;
      void refreshBody();
      return sync();
    }).catch(() => undefined);
  }

  window.addEventListener('beforeunload', beforeUnload);
  window.addEventListener('pagehide', pageHide);
  document.addEventListener('visibilitychange', persistHidden);
  return () => {
    disposed = true;
    cancelRefresh();
    body = undefined;
    queue.unsubscribe();
    window.removeEventListener('beforeunload', beforeUnload);
    window.removeEventListener('pagehide', pageHide);
    document.removeEventListener('visibilitychange', persistHidden);
  };
}
