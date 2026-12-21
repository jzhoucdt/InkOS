import { invoke } from '@tauri-apps/api/core';
import { liveQuery } from 'dexie';
import { inkDb, type AccountOwned } from '../db/inkDb';
import type { InkDocument } from '../types/ink';
import { hasPendingLibraryWrites } from '../store/library';
import { hasActiveUploads, useTransferStore } from '../store/transferStore';
import { useInkStore } from '../store/useInkStore';
import { isExitDirty, type ExitDirtyState } from './exitSyncGuard';
import { stripSyncOperationLegacyPayload } from './legacySyncPayload';
import { createSyncClient, type SyncConfig, type SyncOperation } from './syncClient';
import { blockedSyncDocumentIds, cleanDocumentForSync, cloudDocumentSources, documentBlobHashes, localOnlyDocumentIds,
  trashedDocumentIds } from './workspaceBlobReferences';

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
  const documents = useInkStore.getState().documents;
  const blocked = localOnlyDocumentIds(documents);
  const trashed = trashedDocumentIds(documents);
  for (const op of ops) {
    if (op.collection === 'documents' && op.action === 'put' && op.value && typeof op.value === 'object' &&
      'syncState' in op.value && op.value.syncState === 'local-only') blocked.add(op.documentId);
  }
  for (const op of ops) {
    if (blocked.has(op.documentId) || trashed.has(op.documentId)) continue;
    if (op.lastConflict || op.collection === 'workspaceSnapshots' || op.collection === 'sessionState') continue;
    let operation = stripSyncOperationLegacyPayload(op);
    if (op.collection === 'documents' && op.action === 'put') {
      const doc = op.value === undefined ? undefined : cloudDocumentSources(op.value as InkDocument);
      // Required files must wait for blob upload. Cover hashes can travel before the optional cache bytes.
      if (!doc || doc.trashedAt != null || documentBlobHashes(doc).length || (op.entityId === 'default' && doc.updatedAt === 0)) continue;
      const { ownerAccountId: _owner, ...wire } = operation as SyncOperation & AccountOwned;
      operation = { ...wire, value: cleanDocumentForSync(doc) };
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
      const blocked = await blockedSyncDocumentIds(operations.map((op) => op.documentId));
      if (!disposed && generation === refreshGeneration) body = keepaliveBody(operations.filter((op) => !blocked.has(op.documentId)));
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
    const currentBody = keepaliveBody((JSON.parse(body) as { operations: SyncOperation[] }).operations);
    if (currentBody) void createSyncClient(config).pushKeepalive(currentBody).catch(() => undefined);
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
