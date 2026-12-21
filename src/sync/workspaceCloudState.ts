import { inkDb } from '../db/inkDb';
import { readWorkspaceContent, readWorkspaceDocuments } from '../db/workspaceContent';
import { flushLibrary } from '../store/library';
import { useInkStore } from '../store/useInkStore';
import { useTransferStore } from '../store/transferStore';
import type { InkDocument } from '../types/ink';
import { sha256Bytes } from '../utils/folderDropImport';
import { emitCloudQuotaNotice } from './cloudQuotaNotice';
import { removeWorkspaceOnDemandCache } from './onDemandCache';
import { createSyncClient, createSyncOperation, documentIdForTarget, isCloudQuotaError, type SyncConfig } from './syncClient';
import { putCoalescedSyncOps } from './pendingSyncOps';
import { documentBlobHashes, isTrashedDocument, localDocumentBlobHashes } from './workspaceBlobReferences';
import { ensureWorkspaceSynced, saveWorkspaceSnapshot, syncWorkspace, uploadDocumentBlobs, waitForWorkspaceSyncIdle, workspaceDownloadState } from './workspaceSync';
import { cancelBlobUploadsForDocuments } from './smartBlobUpload';
import { PDF_CACHE_BYTES_KEY } from './pdfChunkCache';

export function configuredCloudSync(config?: SyncConfig): SyncConfig | undefined {
  if (config) return config.serverUrl.trim() ? config : undefined;
  const settings = useInkStore.getState().workspaceSettings;
  return settings.syncEnabled && settings.serverUrl.trim() ? {
    serverUrl: settings.serverUrl, authToken: settings.authToken, accountId: settings.accountId,
    snapshotIntervalMinutes: settings.snapshotInterval,
  } : undefined;
}

const transitions = new Map<string, Promise<unknown>>();

function transition<T>(workspaceId: string, action: () => Promise<T>): Promise<T> {
  const next = (transitions.get(workspaceId) ?? Promise.resolve()).catch(() => undefined).then(action);
  transitions.set(workspaceId, next);
  void next.finally(() => { if (transitions.get(workspaceId) === next) transitions.delete(workspaceId); }).catch(() => undefined);
  return next;
}

async function updateWorkspace(workspaceId: string, patch: Partial<InkDocument>): Promise<void> {
  const documents = await readWorkspaceDocuments(workspaceId, inkDb);
  await inkDb.documents.bulkPut(documents.map((doc) => ({ ...doc, ...patch })));
  const ids = new Set(documents.map((doc) => doc.id));
  useInkStore.setState((state) => ({ documents: state.documents.map((doc) => ids.has(doc.id) ? { ...doc, ...patch } : doc) }));
}

async function verifyLocalWorkspace(workspaceId: string, config?: SyncConfig): Promise<InkDocument[]> {
  await useInkStore.getState().flushPersistence();
  await flushLibrary();
  if (config && await workspaceDownloadState(config, workspaceId) !== 'ready') await ensureWorkspaceSynced(config, workspaceId);
  if (config && await workspaceDownloadState(config, workspaceId) !== 'ready') throw new Error('工作区内容尚未完整下载，保留云端副本');
  const documents = await readWorkspaceDocuments(workspaceId, inkDb);
  const root = documents.find((doc) => doc.id === workspaceId);
  if (!root) throw new Error('找不到工作区');
  for (const resource of root.workspace?.resources ?? []) {
    if (resource.docId && !documents.some((doc) => doc.id === resource.docId)) throw new Error('工作区文档缺失，保留云端副本');
  }
  // Read every lightweight content table successfully before withdrawing the remote copy.
  await readWorkspaceContent(workspaceId, inkDb, documents);
  for (const hash of [...new Set(documents.flatMap(documentBlobHashes))]) {
    let blob = (await inkDb.blobs.get(hash))?.blob;
    if (!blob) {
      if (!config) throw new Error('源文件尚未下载，请连接云端后重试');
      blob = await createSyncClient(config).downloadBlob(hash);
    }
    if (await sha256Bytes(await blob.arrayBuffer()) !== hash) throw new Error('源文件 SHA-256 校验失败，保留云端副本');
    await inkDb.blobs.put({ sha256: hash, blob });
  }
  return documents;
}

export function setWorkspaceLocalOnly(workspaceId: string, config?: SyncConfig): Promise<void> {
  return transition(workspaceId, async () => {
    const sync = configuredCloudSync(config);
    const documents = await verifyLocalWorkspace(workspaceId, sync);
    const ids = new Set(documents.map((doc) => doc.id));
    // Block subsequent upload batches before waiting for any already-running batch.
    const previous = new Map(documents.map((doc) => [doc.id, doc]));
    await updateWorkspace(workspaceId, { syncState: 'local-only', pinnedOffline: false, syncError: undefined });
    cancelBlobUploadsForDocuments(ids);
    try {
      await waitForWorkspaceSyncIdle();
      if (sync) await createSyncClient(sync).evictWorkspaceFromCloud(workspaceId);
    } catch (error) {
      const restoreState = (doc: InkDocument): InkDocument => {
        const original = previous.get(doc.id);
        return original ? { ...doc, syncState: original.syncState, pinnedOffline: original.pinnedOffline,
          syncError: original.syncError, onDemandCachedAt: original.onDemandCachedAt } : doc;
      };
      const latest = await readWorkspaceDocuments(workspaceId, inkDb);
      await inkDb.documents.bulkPut(latest.map(restoreState));
      useInkStore.setState((state) => ({ documents: state.documents.map(restoreState) }));
      throw error;
    }
    await inkDb.transaction('rw', [inkDb.documents, inkDb.syncOps, inkDb.kv], async () => {
      await updateWorkspace(workspaceId, { syncState: 'local-only', pinnedOffline: false, onDemandCachedAt: null, syncError: undefined });
      await inkDb.syncOps.where('documentId').anyOf([...ids]).delete();
      await removeWorkspaceOnDemandCache(workspaceId);
    });
    const transfers = useTransferStore.getState();
    for (const item of Object.values(transfers.items)) {
      if (item.direction === 'upload' && (item.workspaceId === workspaceId || !!item.documentId && ids.has(item.documentId))) transfers.removeTransfer(item.id);
    }
  });
}

export function uploadWorkspaceToCloud(workspaceId: string, config?: SyncConfig): Promise<void> {
  return transition(workspaceId, async () => {
    const sync = configuredCloudSync(config);
    if (!sync) throw new Error('请先配置云端同步');
    if (await isTrashedDocument(workspaceId)) return;
    const documents = await verifyLocalWorkspace(workspaceId, sync);
    await updateWorkspace(workspaceId, { syncState: 'syncing', syncError: undefined });
    try {
      const content = await readWorkspaceContent(workspaceId, inkDb, documents);
      await uploadDocumentBlobs(sync, createSyncClient(sync), documents.map((document) => ({ ...document, syncState: 'syncing' })));
      if (await isTrashedDocument(workspaceId)) return;
      const operations = documents.map((doc) => createSyncOperation('documents', doc.id, doc.id, { ...doc, syncState: 'synced' }, doc.updatedAt));
      for (const key of ['strokes', 'notes', 'clips', 'images', 'docRefs', 'pageFrames'] as const) {
        for (const row of content[key]) operations.push(createSyncOperation(key, documentIdForTarget(row.targetId), row.id, row));
      }
      for (const link of content.spatialLinks) operations.push(createSyncOperation('spatialLinks', workspaceId, link.id, link));
      await putCoalescedSyncOps(operations);
      await syncWorkspace(sync);
      await saveWorkspaceSnapshot(sync, workspaceId);
      await updateWorkspace(workspaceId, { syncState: 'synced', pinnedOffline: false, syncError: undefined });
      await removeWorkspaceOnDemandCache(workspaceId);
    } catch (error) {
      await updateWorkspace(workspaceId, { syncState: 'error', syncError: error instanceof Error ? error.message : String(error) });
      if (isCloudQuotaError(error)) emitCloudQuotaNotice(error, workspaceId);
      throw error;
    }
  });
}

export function evictWorkspaceLocalBlobs(workspaceId: string): Promise<void> {
  return transition(workspaceId, async () => {
    await useInkStore.getState().flushPersistence();
    await flushLibrary();
    const root = await inkDb.documents.get(workspaceId);
    if (!root || !['synced', 'pinned-offline'].includes(root.syncState)) throw new Error('请先将工作区完整上传至云端');
    const documents = await readWorkspaceDocuments(workspaceId, inkDb);
    const ids = new Set(documents.map((doc) => doc.id));
    if ((await inkDb.syncOps.where('documentId').anyOf([...ids]).count()) > 0) throw new Error('工作区仍有待上传修改，请先同步');
    await inkDb.transaction('rw', [inkDb.documents, inkDb.blobs, inkDb.blob_chunks, inkDb.kv], async () => {
      await inkDb.kv.delete(PDF_CACHE_BYTES_KEY);
      const others = (await inkDb.documents.toArray()).filter((doc) => !ids.has(doc.id));
      const protectedIds = new Set(others.filter((doc) => doc.pinnedOffline || doc.syncState !== 'cloud-only').map((doc) => doc.id));
      for (const doc of others) {
        if (doc.parentWorkspaceId && protectedIds.has(doc.parentWorkspaceId)) protectedIds.add(doc.id);
        if (protectedIds.has(doc.id)) for (const resource of doc.workspace?.resources ?? []) if (resource.docId) protectedIds.add(resource.docId);
      }
      const protectedHashes = new Set(others.filter((doc) => protectedIds.has(doc.id)).flatMap(documentBlobHashes));
      for (const hash of [...documents, ...others].flatMap(localDocumentBlobHashes)) protectedHashes.add(hash);
      for (const hash of new Set(documents.flatMap(documentBlobHashes))) if (!protectedHashes.has(hash)) {
        await inkDb.blobs.delete(hash);
        await inkDb.blob_chunks.where('[sha256+chunkIndex]').between([hash, 0], [hash, Infinity]).delete();
      }
      await updateWorkspace(workspaceId, { syncState: 'cloud-only', pinnedOffline: false, onDemandCachedAt: null, syncError: undefined });
    });
    await removeWorkspaceOnDemandCache(workspaceId);
  });
}

export function pinWorkspaceOffline(workspaceId: string, config?: SyncConfig): Promise<void> {
  return transition(workspaceId, async () => {
    const root = await inkDb.documents.get(workspaceId);
    if (root?.syncState === 'local-only') throw new Error('请先上传至云端，再固定离线保存');
    await verifyLocalWorkspace(workspaceId, configuredCloudSync(config));
    await updateWorkspace(workspaceId, { pinnedOffline: true, syncState: 'pinned-offline', onDemandCachedAt: null, syncError: undefined });
    await removeWorkspaceOnDemandCache(workspaceId);
  });
}
