import { inkDb, type InkOSDB } from '../db/inkDb';
import { signOutAccount } from '../db/accountSessionGuard';
import { readWorkspaceContent, readWorkspaceDocuments, workspaceContainsTarget, workspaceContentScope } from '../db/workspaceContent';
import { flushLibrary, refreshLibrary } from '../store/library';
import { useInkStore } from '../store/useInkStore';
import { useTransferStore } from '../store/transferStore';
import { createOfflineDetachSafetySnapshot } from '../sync/localSafetySnapshot';
import { clearActiveSuiteProfile } from '../sync/ssoClient';
import type { SharedWorkspaceItem, SyncConfig } from '../sync/syncClient';
import { documentBlobHashes } from '../sync/workspaceBlobReferences';
import { abortAccountWorkspaceSync, downloadDocumentBlob, ensureWorkspaceSynced, workspaceDownloadState } from '../sync/workspaceSync';

export interface MissingOfflineBlob {
  hash: string;
  estimatedBytes: number;
  workspaceIds: string[];
}

export interface OfflineDetachAudit {
  localCompleteCount: number;
  cloudOnlyCount: number;
  missingBlobCount: number;
  estimatedMissingBytes: number;
  pendingUploadCount: number;
  sharedWithMeCount: number;
  localCompleteWorkspaceIds: string[];
  remoteStubWorkspaceIds: string[];
  missingBlobWorkspaceIds: string[];
  missingBlobs: MissingOfflineBlob[];
  remoteSharedWorkspaceIds: string[];
}

export interface OfflineDetachProgress {
  completed: number;
  total: number;
  downloadedBytes: number;
  totalBytes: number;
  currentLabel: string;
}

export interface OfflineDetachDependencies {
  db: InkOSDB;
  flush(): Promise<void>;
  workspaceState(config: SyncConfig, id: string): Promise<string>;
  hydrateWorkspace(config: SyncConfig, id: string, signal?: AbortSignal): Promise<unknown>;
  downloadBlob(config: SyncConfig, hash: string, signal: AbortSignal | undefined,
    progress: (loaded: number, total: number | null) => void): Promise<Blob>;
  snapshot(config: SyncConfig): Promise<unknown>;
  stopSync(): Promise<void>;
  detach(wipeLocalDevice?: boolean): Promise<void>;
  refresh(): Promise<void>;
}

export interface OfflineDetachOptions {
  config?: SyncConfig;
  signal?: AbortSignal;
  onProgress?(progress: OfflineDetachProgress): void;
  sharedWorkspaces?: readonly SharedWorkspaceItem[];
  estimatedBlobBytes?: Readonly<Record<string, number>>;
  estimatedWorkspaceBytes?: Readonly<Record<string, number>>;
  deps?: Partial<OfflineDetachDependencies>;
}

export interface ExecuteOfflineDetachOptions extends OfflineDetachOptions {
  mode: 'download-all' | 'keep-local-only';
  wipeLocalDevice?: boolean;
}

function dependencies(options: OfflineDetachOptions): OfflineDetachDependencies {
  return {
    db: inkDb,
    flush: async () => { await useInkStore.getState().flushPersistence(); await flushLibrary(); },
    workspaceState: workspaceDownloadState,
    hydrateWorkspace: (config, id, signal) => ensureWorkspaceSynced(config, id, { signal }),
    downloadBlob: (config, hash, signal, progress) => downloadDocumentBlob(config, hash,
      (event) => progress(event.loaded, event.total), { signal }),
    snapshot: createOfflineDetachSafetySnapshot,
    stopSync: abortAccountWorkspaceSync,
    detach: async (wipeLocalDevice) => {
      await signOutAccount(wipeLocalDevice ? 'wipe-device' : 'keep-local');
      useInkStore.getState().setWorkspaceSettings({ syncEnabled: false, syncMode: 'local',
        defaultSyncMode: 'local', authToken: '', accountId: undefined, accountProfile: undefined });
      clearActiveSuiteProfile();
      await useInkStore.getState().flushPersistence();
    },
    refresh: async () => { await refreshLibrary(); useInkStore.setState({ libraryReady: true }); },
    ...options.deps,
  };
}

function currentConfig(options: OfflineDetachOptions): SyncConfig {
  return options.config ?? useInkStore.getState().workspaceSettings;
}

/** Read only local records. The optional shared shelf can be supplied from an existing account listing. */
export async function auditOfflineDetachReadiness(options: OfflineDetachOptions = {}): Promise<OfflineDetachAudit> {
  const { db, workspaceState } = dependencies(options);
  const config = currentConfig(options);
  options.signal?.throwIfAborted();
  const documents = await db.documents.toArray();
  const roots = documents.filter((doc) => !doc.parentWorkspaceId && doc.trashedAt == null);
  const sharedIds = new Set((options.sharedWorkspaces ?? []).filter((item) => item.role !== 'owner' &&
    (!config.accountId || item.owner_user_id !== config.accountId)).map((item) => item.workspace_id));
  const own = roots.filter((doc) => !sharedIds.has(doc.id) && (!doc.ownerAccountId || doc.ownerAccountId === config.accountId));
  const localCompleteWorkspaceIds: string[] = [];
  const remoteStubWorkspaceIds: string[] = [];
  const missingBlobWorkspaceIds: string[] = [];
  const missing = new Map<string, MissingOfflineBlob>();
  for (const root of own) {
    options.signal?.throwIfAborted();
    const rows = await readWorkspaceDocuments(root.id, db);
    const content = await readWorkspaceContent(root.id, db, rows);
    const state = config.serverUrl.trim() ? await workspaceState(config, root.id) : 'ready';
    const missingDocument = root.workspace?.resources.some((resource) => resource.docId && !rows.some((row) => row.id === resource.docId));
    const remote = state !== 'ready' || missingDocument || root.syncState === 'cloud-only' && !root.onDemandCachedAt;
    if (remote) remoteStubWorkspaceIds.push(root.id);
    // Covers hydrate independently of the source files and attachments needed for offline use.
    const hashes = new Set(rows.flatMap(documentBlobHashes));
    for (const item of [...content.images, ...content.clips]) {
      if (item.imageSha256) hashes.add(item.imageSha256);
      if (item.imageBlobHash) hashes.add(item.imageBlobHash);
    }
    let hasMissingBlob = false;
    for (const hash of hashes) {
      if ((await db.blobs.get(hash))?.blob) continue;
      hasMissingBlob = true;
      const sourceEstimate = rows.flatMap((row) => row.workspace?.resources ?? [])
        .find((resource) => resource.blobId === hash || resource.originalSourceSha256 === hash)?.sourceBytes ?? 0;
      const estimate = Math.max(0, options.estimatedBlobBytes?.[hash] ?? sourceEstimate);
      const entry = missing.get(hash) ?? { hash, estimatedBytes: estimate, workspaceIds: [] };
      entry.estimatedBytes = Math.max(entry.estimatedBytes, estimate);
      if (!entry.workspaceIds.includes(root.id)) entry.workspaceIds.push(root.id);
      missing.set(hash, entry);
    }
    if (hasMissingBlob) missingBlobWorkspaceIds.push(root.id);
    if (!remote && !hasMissingBlob) localCompleteWorkspaceIds.push(root.id);
  }
  const remoteSharedWorkspaceIds: string[] = [];
  for (const root of roots.filter((doc) => sharedIds.has(doc.id))) {
    if (root.syncState === 'cloud-only' || await workspaceState(config, root.id) !== 'ready') remoteSharedWorkspaceIds.push(root.id);
  }
  const missingBlobs = [...missing.values()];
  return {
    localCompleteCount: localCompleteWorkspaceIds.length,
    cloudOnlyCount: new Set([...remoteStubWorkspaceIds, ...missingBlobWorkspaceIds]).size,
    missingBlobCount: missingBlobs.length,
    estimatedMissingBytes: missingBlobs.reduce((sum, item) => sum + item.estimatedBytes, 0) +
      remoteStubWorkspaceIds.reduce((sum, id) => sum + Math.max(0, options.estimatedWorkspaceBytes?.[id] ?? 0), 0),
    pendingUploadCount: await db.syncOps.count(),
    sharedWithMeCount: sharedIds.size,
    localCompleteWorkspaceIds, remoteStubWorkspaceIds, missingBlobWorkspaceIds, missingBlobs, remoteSharedWorkspaceIds,
  };
}

/** Download, verify, then checkpoint. Every failure leaves the account attached. */
export async function hydrateAllWorkspacesForOffline(config: SyncConfig, audit: OfflineDetachAudit,
  options: OfflineDetachOptions = {}): Promise<OfflineDetachAudit> {
  const deps = dependencies(options);
  const nextOptions = { ...options, config };
  let completed = 0;
  let downloadedBytes = 0;
  let total = audit.remoteStubWorkspaceIds.length + audit.missingBlobCount;
  let totalBytes = audit.estimatedMissingBytes;
  const report = (currentLabel: string, loaded = 0) => options.onProgress?.({ completed, total,
    downloadedBytes: downloadedBytes + loaded, totalBytes: Math.max(totalBytes, downloadedBytes + loaded), currentLabel });
  try {
    options.signal?.throwIfAborted();
    for (const id of audit.remoteStubWorkspaceIds) {
      report((await deps.db.documents.get(id))?.title ?? id);
      await deps.hydrateWorkspace(config, id, options.signal);
      options.signal?.throwIfAborted();
      const root = await deps.db.documents.get(id);
      if (await deps.workspaceState(config, id) !== 'ready' || !root || root.syncState === 'cloud-only') {
        throw new Error('工作区内容尚未完整下载，无法确认云端原件已保存到本机');
      }
      completed++;
    }
    const hydrated = await auditOfflineDetachReadiness(nextOptions);
    total = completed + hydrated.missingBlobCount;
    totalBytes = Math.max(totalBytes, hydrated.estimatedMissingBytes);
    for (const item of hydrated.missingBlobs) {
      options.signal?.throwIfAborted();
      const title = (await deps.db.documents.get(item.workspaceIds[0]))?.title ?? item.hash;
      report(title);
      const blob = await deps.downloadBlob(config, item.hash, options.signal, (loaded, expected) => {
        totalBytes = Math.max(totalBytes, downloadedBytes + (expected ?? item.estimatedBytes));
        report(title, loaded);
      });
      options.signal?.throwIfAborted();
      await deps.db.blobs.put({ sha256: item.hash, blob });
      downloadedBytes += blob.size;
      completed++;
      report(title);
    }
    const verified = await auditOfflineDetachReadiness(nextOptions);
    if (verified.cloudOnlyCount || verified.missingBlobCount) throw new Error('下载后的本机完整性检查未通过');
    options.signal?.throwIfAborted();
    await deps.snapshot(config);
    options.signal?.throwIfAborted();
    report('本机内容已完整保存');
    return verified;
  } catch (error) {
    if (options.signal?.aborted || error instanceof DOMException && error.name === 'AbortError') throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`下载未完成，请检查网络后重试。${message}`, { cause: error });
  }
}

/** Remove local cache records directly, without generating sync operations or server tombstones. */
async function pruneWorkspaceCaches(db: InkOSDB, workspaceIds: readonly string[]): Promise<void> {
  const documents = await db.documents.toArray();
  const scopes = workspaceIds.map((id) => workspaceContentScope(id, documents));
  const selected = new Set(workspaceIds);
  const retainedScopes = documents.filter((doc) => !selected.has(doc.id) && !selected.has(doc.parentWorkspaceId ?? ''))
    .filter((doc) => !doc.parentWorkspaceId).map(({ id }) => workspaceContentScope(id, documents));
  const ids = new Set(scopes.flatMap((scope) => [...scope.docIds]));
  for (const scope of retainedScopes) for (const id of scope.docIds) ids.delete(id);
  const removeTarget = (targetId: Parameters<typeof workspaceContainsTarget>[1]) =>
    scopes.some((scope) => workspaceContainsTarget(scope, targetId)) &&
    !retainedScopes.some((scope) => workspaceContainsTarget(scope, targetId));
  await db.transaction('rw', db.tables, async () => {
    for (const table of [db.strokes, db.notes, db.clips, db.images, db.docRefs, db.pageFrames]) {
      await table.filter((row) => removeTarget(row.targetId)).delete();
    }
    await db.documents.bulkDelete([...ids]);
    await db.syncOps.filter((op) => ids.has(op.documentId)).delete();
    await db.ftsEntries.filter((row) => ids.has(row.docId)).delete();
    await db.workspaceSnapshots.filter((row) => ids.has(row.workspaceId)).delete();
    await db.spatialLinks.filter((row) => ids.has(row.workspaceId) || removeTarget(row.from.targetId) || removeTarget(row.to.targetId)).delete();
  });
}

export async function executeSafeOfflineDetach(options: ExecuteOfflineDetachOptions): Promise<OfflineDetachAudit> {
  const deps = dependencies(options);
  const config = currentConfig(options);
  options.signal?.throwIfAborted();
  await deps.flush();
  let audit = await auditOfflineDetachReadiness(options);
  if (options.mode === 'download-all' && !options.wipeLocalDevice) {
    audit = await hydrateAllWorkspacesForOffline(config, audit, options);
  } else if (!options.wipeLocalDevice) {
    await deps.snapshot(config);
  }
  options.signal?.throwIfAborted();
  await deps.stopSync();
  await deps.flush();
  options.signal?.throwIfAborted();
  // Re-check immediately before the irreversible local session transition.
  audit = await auditOfflineDetachReadiness(options);
  if (options.mode === 'download-all' && !options.wipeLocalDevice && (audit.cloudOnlyCount || audit.missingBlobCount)) {
    throw new Error('本机内容仍未完整保存，请重试下载。');
  }
  if (!options.wipeLocalDevice) {
    await pruneWorkspaceCaches(deps.db, [...(options.mode === 'keep-local-only'
      ? [...audit.remoteStubWorkspaceIds, ...audit.missingBlobWorkspaceIds] : []), ...audit.remoteSharedWorkspaceIds]);
  }
  await deps.detach(options.wipeLocalDevice);
  if (options.wipeLocalDevice) {
    useInkStore.getState().discardPrivatePendingEdits(new Set());
    useInkStore.getState().clearAccountWorkspaceMemory();
    useTransferStore.getState().resetTransferStore();
    await deps.flush();
    await deps.db.transaction('rw', deps.db.tables, async () => {
      for (const table of deps.db.tables) if (table.name !== deps.db.kv.name) await table.clear();
      await deps.db.kv.filter(({ key }) => key !== 'settings' && key !== 'account-session:applied-event').delete();
    });
    useInkStore.setState({ documents: [], folders: [], openTabIds: [], activeTabId: null, recentIds: [], libraryReady: true });
  } else {
    const retainedIds = new Set(audit.localCompleteWorkspaceIds);
    await deps.db.documents.filter((doc) => retainedIds.has(doc.id) || retainedIds.has(doc.parentWorkspaceId ?? '')).modify((doc) => {
      doc.syncState = 'local-only';
      doc.ownerAccountId = undefined;
      doc.serverRevision = undefined;
      doc.remoteUpdatedAt = undefined;
      doc.pinnedOffline = false;
      doc.syncError = undefined;
      doc.onDemandCachedAt = null;
    });
  }
  await deps.refresh();
  return audit;
}
