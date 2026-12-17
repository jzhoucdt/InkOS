import Dexie, { type Table } from 'dexie';
import { inkDb, type InkOSDB } from '../db/inkDb';
import { readWorkspaceDocuments, workspaceContainsTarget, workspaceContentScope } from '../db/workspaceContent';
import { flushLibrary } from '../store/library';
import { defaultReadingState } from '../store/libraryState';
import { normalizePageFrame } from '../store/pageFrames';
import { dehydrateSnapshotMedia, rehydrateSnapshotMedia } from '../store/snapshotMedia';
import { createDocRefSpatialLink, docRefLinkId } from '../store/spatialLinks';
import { useTransferStore } from '../store/transferStore';
import { emitWorkspaceDiagnostic, workspaceDiagnosticsEnabled } from './workspaceDiagnostic';
import { parseSelectionColors, useInkStore } from '../store/useInkStore';
import { retainMissingWorkspaceGroups } from '../store/workspaceModel';
import type { CanvasTargetId, Folder, InkDocument, InkSelection, SpatialLink, Stroke, ToolSet } from '../types/ink';
import { stripLegacyTranscriptionStrokeIds } from '../engine/transcriptionFingerprint';
import { multiWindowSync } from './multiWindowSync';
import { assemblePdf, cachedPdfLength } from './pdfChunkCache';
import { uploadBlobSmart } from './smartBlobUpload';
import {
  isRemoteSessionState, isSessionStateOperation, persistRemoteSessionState, processRemoteSessionHandoff, REMOTE_SESSION_KV_KEY,
} from './sessionHandoff';
import {
  createSyncClient, createSyncOperation, documentIdForTarget, isCursorGapError, isMissingSyncEndpoint,
  normalizeSyncUrl, SyncHttpError,
  type BlobDownloadProgress, type MetadataBootstrapResponse, type SyncCollection, type SyncConfig,
  type SyncEntityVersionMeta, type SyncOperation, type SyncSnapshot, type SyncVersion,
  type SyncProgress,
  type WorkspaceBootstrapResponse, type WorkspaceSyncResponse,
  type WorkspaceStreamEvent,
} from './syncClient';
import { compactPendingSyncOps, putCoalescedSyncOps, readLatestPendingSyncOps } from './pendingSyncOps';
import { registerLocalDevice, updateDeviceRecord } from './deviceSyncState';
import { stripSyncOperationLegacyPayload } from './legacySyncPayload';
import { WorkspacePullPreview } from './workspaceSyncUiState';

type Client = ReturnType<typeof createSyncClient>;
type WorkspaceSnapshotState = Omit<InkSelection, 'pageFrames'> & { document: InkDocument; pageFrames?: InkSelection['pageFrames'] };
export type WorkspaceSnapshot = SyncSnapshot<WorkspaceSnapshotState>;
const inkCollections = ['strokes', 'notes', 'clips', 'images', 'docRefs', 'pageFrames'] as const;
const workspaceCollections = [...inkCollections, 'spatialLinks'] as const;
type WorkspaceCollection = typeof workspaceCollections[number];
type WorkspacePaintBatch = Parameters<ReturnType<typeof useInkStore.getState>['applyRemoteWorkspaceBatch']>[1];

function isWorkspaceCollection(collection: SyncCollection): collection is WorkspaceCollection {
  return workspaceCollections.some((name) => name === collection);
}
const metadataCollections = ['folders', 'documents', 'toolPresets'] as const;
const extendedCollections = new Set<SyncCollection>([
  'workspaces', 'spatialLinks', 'toolPresets', 'settings', 'preferences', 'sessionState', 'docRefs', 'pageFrames',
]);
const dataTables = [inkDb.documents, inkDb.folders, ...inkCollections.map((name) => inkDb[name]),
  inkDb.spatialLinks, inkDb.toolSets];
const syncTables = [inkDb.syncOps, inkDb.syncVersions, inkDb.kv];
const seedBatchSize = 200;
const PUSH_BATCH_BYTE_BUDGET = 1.5 * 1024 * 1024;
export const LAGGING_BOOTSTRAP_CURSOR_GAP = 2000;
const blobKeyPattern = /^[a-f0-9]{64}$/;
const accountBindingKey = 'workspace-sync-account';

async function readPendingSyncOps(): Promise<SyncOperation[]> {
  return readLatestPendingSyncOps();
}

interface SyncState {
  cursor: number;
  dirtySnapshots: Record<string, string>;
  snapshotDates: Record<string, number>;
  seeded?: false;
  metadataBootstrapped?: boolean;
  metadataBootstrapGeneration?: number;
  remoteHydratedWorkspaces?: Record<string, number>;
  /** An earlier complete copy stays usable offline during a cursor reset. */
  cachedWorkspaces?: Record<string, number>;
  /** 本机新建并首次推送的工作区，已拥有完整本地内容，允许在重播种时对账删除墓碑。 */
  localWorkspaces?: Record<string, number>;
  /** 游标与服务端序列不连续（过期/超前/队列溢出），需要走显式补收/重放。 */
  needsReplay?: boolean;
  /** 离线积压被丢弃区间的边界时间戳（最旧保留条目）。 */
  overflowFromCursor?: number;
  /** 离线积压被丢弃的条数。 */
  overflowCount?: number;
  /** 单篇文档快照上传失败的可诊断记录；不阻断整次同步，等下一轮重试。 */
  snapshotFailures?: Record<string, { at: number; opId: string; message: string }>;
}

export type SyncFailureCode = 'cursor_expired' | 'cursor_ahead' | 'needs_replay' | 'queue_overflow'
  | 'conflict_409' | 'network';

const FAILURE_LABELS: Record<SyncFailureCode, string> = {
  cursor_expired: '本地游标已过期，正在补收重放',
  cursor_ahead: '本地游标超前（换库/回滚），正在对齐服务端',
  needs_replay: '离线积压待补收，需要重放对齐',
  queue_overflow: '离线积压超上限，待补收',
  conflict_409: '409 冲突：操作载荷与服务端不一致',
  network: '网络中断，稍后重试',
};

/** 把同步错误分型，供 SyncPanel 按原因展示，不再统一显示"同步失败"。 */
export function classifySyncFailure(error: unknown): { code: SyncFailureCode; label: string } {
  if (error instanceof SyncHttpError) {
    if (isCursorGapError(error)) {
      const code: SyncFailureCode = error.conflict?.code === 'cursor_ahead' ? 'cursor_ahead' : 'cursor_expired';
      return { code, label: FAILURE_LABELS[code] };
    }
    if (error.status === 409) return { code: 'conflict_409', label: FAILURE_LABELS.conflict_409 };
  }
  return { code: 'network', label: FAILURE_LABELS.network };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function entityKey({ collection, entityId }: SyncOperation): string {
  return `${collection}:${entityId}`;
}

function versionFor(scope: string, operation: SyncOperation): SyncVersion {
  const version: SyncVersion = {
    key: `${scope}:${entityKey(operation)}`,
    timestamp: operation.timestamp,
    opId: operation.opId,
    documentId: operation.documentId,
  };
  if (operation.action === 'delete') version.deleted = true;
  if (operation.deviceId) version.deviceId = operation.deviceId;
  return version;
}

export function isNewer(candidate: SyncVersion | SyncOperation, previous?: SyncVersion | SyncOperation): boolean {
  return !previous || candidate.timestamp > previous.timestamp ||
    (candidate.timestamp === previous.timestamp && candidate.opId > previous.opId);
}

function sourceHash(value: unknown): string | undefined {
  const hash = isRecord(value) ? value.sourceSha256 : undefined;
  return typeof hash === 'string' && blobKeyPattern.test(hash) ? hash : undefined;
}

async function sha256(bytes: ArrayBuffer): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function scopeFor(config: SyncConfig): Promise<string> {
  const input = JSON.stringify([normalizeSyncUrl(config.serverUrl), config.accountId?.trim() || config.authToken?.trim() || '']);
  return sha256(new TextEncoder().encode(input).buffer);
}

async function assertAccountBinding(scope?: string, db = inkDb): Promise<void> {
  const binding = await db.kv.get(accountBindingKey);
  if (binding && binding.value !== scope) {
    throw new Error('此本地工作区已关联另一个云端账户，请使用原账户同步');
  }
}

export async function assertWorkspaceSyncAccount(config: SyncConfig): Promise<void> {
  await assertAccountBinding(config.accountId?.trim() ? await scopeFor(config) : undefined);
}

function stateKey(scope: string): string {
  return `workspace-sync:${scope}`;
}

async function readState(scope: string): Promise<SyncState | undefined> {
  return (await inkDb.kv.get(stateKey(scope)))?.value as SyncState | undefined;
}

async function writeState(scope: string, value: SyncState): Promise<void> {
  await inkDb.kv.put({ key: stateKey(scope), value });
}

function cleanDocument(document: InkDocument): InkDocument {
  return { ...document, syncState: 'synced', syncError: undefined, coverDataUrl: null };
}

function isStarterBoard(document: InkDocument | undefined): document is InkDocument {
  return !!document && document.id === 'default' && document.kind === 'board' && document.updatedAt === 0;
}

async function hasStarterContent(): Promise<boolean> {
  const counts = await Promise.all([
    ...inkCollections.map((collection) => documentCollection(collection, 'default').limit(1).count()),
    inkDb.spatialLinks.where('workspaceId').equals('default').limit(1).count(),
  ]);
  return counts.some(Boolean);
}

function isStarterDocumentPut(op: SyncOperation): boolean {
  return op.collection === 'documents' && op.entityId === 'default' && op.action === 'put' && op.timestamp === 0;
}

async function seedEndpoint(scope: string, accountScope?: string, legacyScope?: string): Promise<void> {
  const stateTables = [inkDb.syncVersions, inkDb.kv];
  const needsSeed = await inkDb.transaction('rw', stateTables, async () => {
    await assertAccountBinding(accountScope);
    const state = await readState(scope);
    if (state && state.seeded !== false) return false;
    if (legacyScope && legacyScope !== scope) {
      const legacy = await readState(legacyScope);
      if (legacy) {
        const versions = (await inkDb.syncVersions.where('key').startsWith(`${legacyScope}:`).toArray())
          .map((version) => ({ ...version, key: `${scope}${version.key.slice(legacyScope.length)}` }));
        const current = await inkDb.syncVersions.bulkGet(versions.map(({ key }) => key));
        await inkDb.syncVersions.bulkPut(versions.filter((version, index) => isNewer(version, current[index])));
        const migrated = {
          ...legacy, ...state,
          cursor: Math.max(legacy.cursor, state?.cursor ?? 0),
          dirtySnapshots: { ...legacy.dirtySnapshots, ...state?.dirtySnapshots },
          snapshotDates: { ...legacy.snapshotDates, ...state?.snapshotDates },
        };
        await writeState(scope, migrated);
        return migrated.seeded === false;
      }
    }
    return true;
  });
  if (!needsSeed) return;

  const acknowledgedVersions = new Map<string, SyncVersion>();
  const pendingVersions = new Map<string, SyncOperation>();
  const starterPutIds: string[] = [];
  await Promise.all([
    inkDb.syncVersions.where('key').startsWith(`${scope}:`).each((version) => {
      acknowledgedVersions.set(version.key.slice(scope.length + 1), version);
    }),
    inkDb.syncOps.each((raw) => {
      const { collection, entityId, documentId, action, timestamp, opId } = stripSyncOperationLegacyPayload(raw);
      if (collection === 'workspaceSnapshots') return;
      const operation = { collection, entityId, documentId, action, timestamp, opId };
      const key = entityKey(operation);
      if (isNewer(operation, pendingVersions.get(key))) pendingVersions.set(key, operation);
      if (isStarterDocumentPut(operation)) starterPutIds.push(opId);
    }),
  ]);

  const seenKeys = new Set<string>();
  const seenContentDocIds = new Set<string>();
  const backfilledVersions: SyncVersion[] = [];
  const starter = await inkDb.documents.get('default');
  const skipStarter = isStarterBoard(starter) &&
    !hasPendingStarterContent([...pendingVersions.values()].filter(({ documentId }) => documentId === 'default')) &&
    !(await hasStarterContent());
  if (skipStarter && starterPutIds.length) await inkDb.syncOps.bulkDelete(starterPutIds);

  async function seedRows<Row extends { id: string; createdAt?: number; updatedAt?: number }>(
    table: Table<Row, string>, collection: SyncCollection, getDocumentId: (row: Row) => string | undefined,
  ): Promise<void> {
    let after: string | undefined;
    let read: number;
    do {
      read = 0;
      const operations: SyncOperation[] = [];
      const page = after === undefined ? table.toCollection() : table.where(':id').above(after);
      await page.limit(seedBatchSize).each((row) => {
        after = row.id;
        read++;
        const key = `${collection}:${row.id}`;
        seenKeys.add(key);
        const docId = getDocumentId(row);
        if (docId === undefined) return;
        if (workspaceCollections.some((name) => name === collection)) seenContentDocIds.add(docId);
        let timestamp = row.updatedAt ?? row.createdAt ?? 0;
        const acknowledged = acknowledgedVersions.get(key);
        if (acknowledged && !acknowledged.documentId) {
          acknowledged.documentId = docId;
          backfilledVersions.push(acknowledged);
        }
        if (acknowledged?.deleted) timestamp = Math.max(Date.now(), timestamp, acknowledged.timestamp + 1);
        const pending = pendingVersions.get(key);
        if ((!acknowledged || timestamp > acknowledged.timestamp) && (!pending || timestamp > pending.timestamp)) {
          const value = collection === 'strokes' ? stripLegacyTranscriptionStrokeIds(row as unknown as Stroke) : row;
          operations.push(createSyncOperation(collection, docId, row.id, value, timestamp));
        }
      });
      // Finish each read-only page before opening the syncOps-only write transaction.
      if (operations.length) await putCoalescedSyncOps(operations);
    } while (read === seedBatchSize);
  }

  const documentIds = new Set<string>();
  await seedRows(inkDb.folders, 'folders', ({ id }) => id);
  await seedRows(inkDb.documents, 'documents', (document) => {
    documentIds.add(document.id);
    return skipStarter && isStarterBoard(document) ? undefined : document.id;
  });
  function seedInkDocumentId({ targetId }: { targetId: CanvasTargetId }): string | undefined {
    const docId = documentIdForTarget(targetId);
    return documentIds.has(docId) ? docId : undefined;
  }
  await seedRows(inkDb.strokes, 'strokes', seedInkDocumentId);
  await seedRows(inkDb.notes, 'notes', seedInkDocumentId);
  await seedRows(inkDb.clips, 'clips', seedInkDocumentId);
  await seedRows(inkDb.images, 'images', seedInkDocumentId);
  await seedRows(inkDb.docRefs, 'docRefs', seedInkDocumentId);
  await seedRows(inkDb.pageFrames, 'pageFrames', seedInkDocumentId);
  await seedRows(inkDb.spatialLinks, 'spatialLinks', ({ workspaceId }) => workspaceId);
  await seedRows(inkDb.toolSets, 'toolPresets', ({ id }) => id);

  if (backfilledVersions.length) await inkDb.syncVersions.bulkPut(backfilledVersions);
  const syncState = await readState(scope);
  const hydrated = syncState?.remoteHydratedWorkspaces ?? {};
  const localWorkspaces = syncState?.localWorkspaces ?? {};
  const reconcilableDocIds = new Set([...Object.keys(hydrated), ...Object.keys(localWorkspaces), ...seenContentDocIds]);
  for (const doc of await inkDb.documents.toArray()) {
    const rootId = doc.parentWorkspaceId ?? doc.id;
    if (!syncState?.metadataBootstrapped || Object.hasOwn(hydrated, rootId) || Object.hasOwn(localWorkspaces, rootId) || seenContentDocIds.has(rootId)) {
      reconcilableDocIds.add(doc.id);
    }
  }
  const reconcileCollections = new Set<string>([...metadataCollections, ...workspaceCollections]);
  const tombstones: SyncOperation[] = [];
  for (const [key, ack] of acknowledgedVersions) {
    if (ack.deleted || seenKeys.has(key) || pendingVersions.has(key) || !ack.documentId) continue;
    const separator = key.indexOf(':');
    const collection = key.slice(0, separator);
    const entityId = key.slice(separator + 1);
    if (separator < 0 || !reconcileCollections.has(collection)) continue;
    if (syncState?.metadataBootstrapped && !metadataCollections.some((name) => name === collection) &&
        !reconcilableDocIds.has(ack.documentId)) continue;
    tombstones.push(createSyncOperation(collection as SyncCollection, ack.documentId, entityId, undefined,
      Math.max(Date.now(), ack.timestamp + 1)));
  }
  if (tombstones.length) await putCoalescedSyncOps(tombstones);

  await inkDb.transaction('rw', inkDb.kv, async () => {
    await assertAccountBinding(accountScope);
    const state = await readState(scope) ?? { cursor: 0, dirtySnapshots: {}, snapshotDates: {} };
    delete state.seeded;
    await writeState(scope, state);
  });
}

let activeBlobUploads = 0;
const blobUploadWaiters: Array<() => void> = [];

async function uploadWorkspaceBlob(config: SyncConfig, hash: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const document = await inkDb.documents.where('sourceSha256').equals(hash).first();
  const workspaceId = document?.parentWorkspaceId ?? document?.id;
  let name = document?.title?.trim();
  if (!name && document && workspaceId) {
    const workspace = workspaceId === document.id ? document : await inkDb.documents.get(workspaceId);
    name = workspace?.workspace?.resources.find((resource) => (resource.docId ?? resource.id) === document.id)?.label.trim();
  }
  signal?.throwIfAborted();
  const source = await inkDb.blobs.get(hash);
  if (!source) throw new Error(`同步源文件缺失（${hash.slice(0, 12)}）`);
  const { blob } = source;
  if (!name && typeof File !== 'undefined' && blob instanceof File) name = blob.name;
  await uploadBlobSmart(config, { sha256: hash, blob, name, documentId: document?.id, workspaceId, signal });
}

async function uploadDocumentBlobs(config: SyncConfig, client: Client, documents: unknown[], signal?: AbortSignal): Promise<void> {
  const sources = new Set<string>();
  const batches = new Set<string>();
  for (const value of documents) {
    const resources = isRecord(value) && isRecord(value.workspace) && value.workspace.resources;
    if (Array.isArray(resources)) {
      for (const resource of resources) {
        if ((resource?.kind === 'image' || resource?.kind === 'video') && typeof resource.blobId === 'string'
          && blobKeyPattern.test(resource.blobId)) sources.add(resource.blobId);
      }
    }
    const hash = sourceHash(value);
    if (!hash) continue;
    sources.add(hash);
    const packs = (value as InkDocument).thumbnailPacks;
    if (packs?.pdfSha256 !== hash || !Array.isArray(packs.batches)) continue;
    for (const key of packs.batches) {
      if (typeof key === 'string' && blobKeyPattern.test(key)) batches.add(key);
    }
  }
  // Imported backups and remote edits may reference optional packs absent from this device.
  if (batches.size) {
    const local = await inkDb.blobs.where('sha256').anyOf([...batches]).primaryKeys();
    for (const hash of local) sources.add(hash);
  }
  const hashes = [...sources];
  for (let start = 0; start < hashes.length; start += 250) {
    const { missing } = await client.checkBlobs(hashes.slice(start, start + 250), signal);
    for (const hash of missing) {
      // Periodic sync, live rooms and snapshots share the limit before loading a Blob.
      if (activeBlobUploads < 2) activeBlobUploads++;
      else await new Promise<void>((resolve) => blobUploadWaiters.push(resolve));
      try {
        await uploadWorkspaceBlob(config, hash, signal);
      } finally {
        const next = blobUploadWaiters.shift();
        if (next) next();
        else activeBlobUploads--;
      }
    }
  }
}

type ProgressListener = (progress: BlobDownloadProgress) => void;
interface BlobDownload {
  promise: Promise<Blob>;
  listeners: Set<ProgressListener>;
  consumers: number;
  controller: AbortController;
  settled: boolean;
  progress?: BlobDownloadProgress;
}
const blobDownloads = new Map<string, BlobDownload>();

function notifyBlobProgress(listener: ProgressListener, progress: BlobDownloadProgress): void {
  try { listener(progress); } catch { /* A progress observer cannot interrupt a shared download. */ }
}

interface BlobDownloadOptions {
  documentId?: string;
  name?: string;
  signal?: AbortSignal;
  backgroundCache?: boolean;
  totalBytes?: number;
  pdf?: boolean;
}

export async function downloadDocumentBlob(config: SyncConfig, hash: string, onProgress?: ProgressListener,
  options: BlobDownloadOptions = {}): Promise<Blob> {
  const { signal, backgroundCache, documentId, name } = options;
  signal?.throwIfAborted();
  if (!blobKeyPattern.test(hash)) throw new Error('文档信息不完整，请重新同步');
  const cached = await inkDb.blobs.get(hash);
  if (cached) {
    if (onProgress) notifyBlobProgress(onProgress, { loaded: cached.blob.size, total: cached.blob.size, percent: 100 });
    return cached.blob;
  }
  await assertWorkspaceSyncAccount(config);
  signal?.throwIfAborted();
  const key = JSON.stringify([hash, normalizeSyncUrl(config.serverUrl), config.authToken?.trim() || '']);
  let download = blobDownloads.get(key);
  if (!download || download.controller.signal.aborted) {
    const listeners = new Set<ProgressListener>();
    const controller = new AbortController();
    const transfers = useTransferStore.getState();
    const id = transfers.startTransfer({ id: crypto.randomUUID(), sha256: hash, documentId, name: name ?? hash,
      direction: 'download', channel: backgroundCache ? 'range' : 'direct', loadedBytes: 0,
      totalBytes: options.totalBytes ?? 0, backgroundCache });
    const current: BlobDownload = {
      listeners, controller, consumers: 0, settled: false,
      promise: (async () => {
        const existing = await inkDb.blobs.get(hash);
        if (existing) return existing.blob;
        controller.signal.throwIfAborted();
        const client = createSyncClient(config);
        const report = (progress: BlobDownloadProgress) => {
          current.progress = progress;
          transfers.updateTransferProgress(id, { loadedBytes: progress.loaded,
            ...(progress.total !== null ? { totalBytes: progress.total } : {}) });
          for (const listener of listeners) notifyBlobProgress(listener, progress);
        };
        let length = options.pdf ? await cachedPdfLength(inkDb, hash) : undefined;
        if (options.pdf && !length) {
          const head = await client.headBlob(hash, controller.signal).catch(() => undefined);
          if (head?.acceptRanges && head.contentLength) length = head.contentLength;
        }
        controller.signal.throwIfAborted();
        let blob: Blob;
        if (length) {
          blob = await assemblePdf(inkDb, hash, length, client.createBlobRangeReader(hash, 'export', length),
            controller.signal, report);
        } else {
          blob = await client.downloadBlob(hash, report, { signal: controller.signal, priority: backgroundCache ? 'low' : undefined });
          if (await sha256(await blob.arrayBuffer()) !== hash) throw new Error('文件校验失败，请重新下载');
        }
        controller.signal.throwIfAborted();
        await inkDb.blobs.put({ sha256: hash, blob });
        if (workspaceDiagnosticsEnabled) {
          const { documents, activeTabId } = useInkStore.getState();
          const source = documents.find((doc) => documentId ? doc.id === documentId : doc.sourceSha256 === hash);
          emitWorkspaceDiagnostic(source?.parentWorkspaceId ?? source?.id ?? activeTabId, 'source');
        }
        return blob;
      })().then((blob) => {
        transfers.updateTransferProgress(id, { loadedBytes: blob.size, totalBytes: blob.size });
        if (!current.progress) {
          for (const listener of listeners) notifyBlobProgress(listener, { loaded: blob.size, total: blob.size, percent: 100 });
        }
        transfers.completeTransfer(id);
        return blob;
      }, (error: unknown) => {
        if (controller.signal.aborted) transfers.removeTransfer(id);
        else transfers.failTransfer(id, error instanceof Error ? error.message : String(error), async () => {
          await downloadDocumentBlob(config, hash, onProgress, { ...options, signal: undefined });
          if (useTransferStore.getState().items[id]?.status === 'error') transfers.removeTransfer(id);
        });
        throw error;
      }).finally(() => {
        current.settled = true;
        if (blobDownloads.get(key) === current) blobDownloads.delete(key);
      }),
    };
    blobDownloads.set(key, current);
    download = current;
  }
  const shared = download;
  const listener = onProgress && ((progress: BlobDownloadProgress) => onProgress(progress));
  shared.consumers++;
  let abort: (() => void) | undefined;
  try {
    const result = signal ? new Promise<Blob>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      shared.promise.then(resolve, reject);
    }) : shared.promise;
    if (listener) {
      shared.listeners.add(listener);
      if (shared.progress) notifyBlobProgress(listener, shared.progress);
    }
    return await result;
  } finally {
    if (abort) signal?.removeEventListener('abort', abort);
    if (listener) shared.listeners.delete(listener);
    if (--shared.consumers === 0 && !shared.settled) shared.controller.abort(new Error('下载已取消'));
  }
}

function outgoingOperation(operation: SyncOperation): SyncOperation {
  operation = stripSyncOperationLegacyPayload(operation);
  if (operation.collection === 'documents' && operation.action === 'put') {
    return { ...operation, value: cleanDocument(operation.value as InkDocument) };
  }
  if (operation.collection === 'strokes' && operation.value && isRecord(operation.value)) {
    return { ...operation, value: stripLegacyTranscriptionStrokeIds(operation.value as unknown as Stroke) };
  }
  return operation;
}

function groupOperations(operations: SyncOperation[]) {
  const groups = new Map<string, { newest: SyncOperation; ids: string[] }>();
  for (const operation of operations) {
    const key = entityKey(operation);
    const group = groups.get(key);
    if (!group) groups.set(key, { newest: operation, ids: [operation.opId] });
    else {
      group.ids.push(operation.opId);
      if (isNewer(operation, group.newest)) group.newest = operation;
    }
  }
  return groups;
}

function hasPendingStarterContent(operations: SyncOperation[]): boolean {
  return [...groupOperations(operations).values()].some(({ newest }) => newest.documentId === 'default' && newest.action === 'put' &&
    (newest.collection === 'spatialLinks' || inkCollections.some((collection) => collection === newest.collection)));
}

function isUnsupportedCollectionResponse(error: unknown, operations: SyncOperation[]): boolean {
  if (!(error instanceof SyncHttpError) || error.status !== 422 || !error.validationIssues?.length) return false;
  return error.validationIssues.every((issue) => {
    if (!isRecord(issue) || issue.type !== 'literal_error' || !Array.isArray(issue.loc)) return false;
    const [body, operationsKey, index, collectionKey] = issue.loc;
    return body === 'body' && operationsKey === 'operations' && collectionKey === 'collection' &&
      Number.isInteger(index) && operations[index] && extendedCollections.has(operations[index].collection);
  });
}

async function pushLocalChanges(config: SyncConfig, client: Client, scope: string,
  share?: { workspaceId: string; signal: AbortSignal },
  onProgress?: (progress: SyncProgress) => void,
  syncSignal?: AbortSignal,
): Promise<boolean> {
  const signal = share?.signal ?? syncSignal;
  if (share && !isWorkspaceSyncActive(inkDb)) await compactPendingSyncOps();
  const accountScope = config.accountId?.trim() ? scope : undefined;
  const pendingTables = share ? [inkDb.documents, ...syncTables] : [...dataTables, ...syncTables];
  const pending = await inkDb.transaction('rw', pendingTables, async () => {
    signal?.throwIfAborted();
    if (share) await assertAccountBinding(accountScope);
    const queued = await readLatestPendingSyncOps();
    const legacySnapshots = queued.filter(({ collection }) => collection === 'workspaceSnapshots');
    if (legacySnapshots.length) await inkDb.syncOps.bulkDelete(legacySnapshots.map(({ opId }) => opId));
    const operations: SyncOperation[] = [];
    for (const operation of queued) {
      if (operation.collection !== 'workspaceSnapshots') operations.push(await retainQueuedWorkspaceGroups(operation, inkDb));
    }
    if (share && !operations.some((op) => op.collection === 'documents' && op.entityId === share.workspaceId && !isStarterDocumentPut(op)) &&
        !(await inkDb.syncVersions.get(`${scope}:documents:${share.workspaceId}`))) {
      let document = await inkDb.documents.get(share.workspaceId);
      signal?.throwIfAborted();
      if (document) {
        if (isStarterBoard(document)) {
          // Sharing the starter board makes it a regular workspace.
          document = { ...document, updatedAt: Date.now() };
          await inkDb.documents.put(document);
        }
        const operation = createSyncOperation('documents', document.id, document.id, document, document.updatedAt);
        await putCoalescedSyncOps([operation], inkDb.syncOps);
        operations.push(operation);
      }
    }
    const starterOps = operations.filter((operation) => operation.documentId === 'default');
    if (!starterOps.length) return operations;
    const starter = await inkDb.documents.get('default');
    if (isStarterBoard(starter) && !hasPendingStarterContent(starterOps) && (share || !(await hasStarterContent()))) {
      if (!share) await inkDb.syncOps.bulkDelete(starterOps.filter(isStarterDocumentPut).map((op) => op.opId));
      return operations.filter((op) => !isStarterDocumentPut(op));
    }
    if (starterOps.some((op) => op.action === 'put') && !starterOps.some((op) => op.collection === 'documents') &&
        !(await inkDb.syncVersions.get(`${scope}:documents:default`))) {
      // A starter board first edited after initial sync needs its document metadata on the cloud, too.
      if (starter) {
        const operation = createSyncOperation('documents', starter.id, starter.id, starter, starter.updatedAt);
        await putCoalescedSyncOps([operation], inkDb.syncOps);
        operations.push(operation);
      }
    }
    return operations;
  });
  const groups = [...groupOperations(pending).values()];
  const sessionGroup = groups.find(({ newest }) => isSessionStateOperation(newest) && isRemoteSessionState(newest.value));
  const session = sessionGroup?.newest.value;
  const operationGroups = groups.filter((group) => group !== sessionGroup && !group.newest.lastConflict);
  let batchCount = 0;
  let countedGroups = 0;
  let countedBytes = 0;
  for (const group of operationGroups) {
    const size = new TextEncoder().encode(JSON.stringify(outgoingOperation(group.newest))).length;
    if (countedGroups && (countedGroups >= 75 || countedBytes + size > PUSH_BATCH_BYTE_BUDGET)) {
      batchCount++;
      countedGroups = 0;
      countedBytes = 0;
    }
    countedGroups++;
    countedBytes += size;
    if (size > PUSH_BATCH_BYTE_BUDGET) {
      batchCount++;
      countedGroups = 0;
      countedBytes = 0;
    }
  }
  if (countedGroups) batchCount++;
  let batchIndex = 0;
  let opsProcessed = 0;
  const targetIndex = share ? operationGroups.findIndex(({ newest }) => newest.collection === 'documents' &&
    newest.entityId === share.workspaceId && newest.action === 'put') : -1;
  if (targetIndex > 0) operationGroups.unshift(...operationGroups.splice(targetIndex, 1));
  const operationHash = (operation: SyncOperation) => operation.collection === 'documents' ? sourceHash(operation.value) : undefined;
  const legacyGroup = ({ newest }: (typeof groups)[number]) => !extendedCollections.has(newest.collection);
  let sessionAcknowledged = false;
  let triedSessionWithOperations = false;
  let supportsExtendedCollections = true;
  let pushed = false;

  async function pushBatch(operations: SyncOperation[]): Promise<void> {
    const inlineSession = !triedSessionWithOperations && isRemoteSessionState(session) ? session : undefined;
    try {
      const response = await client.pushOperations(operations, inlineSession, signal);
      if (inlineSession) sessionAcknowledged = isRemoteSessionState(response.sessionState);
    } catch (error) {
      if (!inlineSession || !isMissingSyncEndpoint(error)) throw error;
      await client.pushOperations(operations, undefined, signal);
    }
    triedSessionWithOperations = true;
  }

  for (let start = 0; start < operationGroups.length;) {
    signal?.throwIfAborted();
    let batch: typeof operationGroups = [];
    let batchBytes = 0;
    while (start + batch.length < operationGroups.length && batch.length < 75) {
      const candidate = operationGroups[start + batch.length];
      const candidateBytes = new TextEncoder().encode(JSON.stringify(outgoingOperation(candidate.newest))).length;
      if (batch.length && batchBytes + candidateBytes > PUSH_BATCH_BYTE_BUDGET) break;
      batch.push(candidate);
      batchBytes += candidateBytes;
      if (candidateBytes > PUSH_BATCH_BYTE_BUDGET) break;
    }
    // Publish the workspace before preparing any unrelated source blobs.
    if (start === 0 && targetIndex >= 0 && batch.slice(1).some(({ newest }) => operationHash(newest))) batch = batch.slice(0, 1);
    start += batch.length;
    if (!supportsExtendedCollections) batch = batch.filter(legacyGroup);
    if (!batch.length) continue;
    batchIndex++;
    let operations = batch.map(({ newest }) => outgoingOperation(newest));
    onProgress?.({ stage: 'push', batchIndex, batchCount,
      opsProcessed, opsTotal: operationGroups.length, cursor: (await readState(scope))?.cursor });
    const documents = operations.filter((operation) => operation.collection === 'documents').map((operation) => operation.value);
    await uploadDocumentBlobs(config, client, documents, signal);
    try {
      await pushBatch(operations);
    } catch (error) {
      if (error instanceof SyncHttpError && error.status === 409) {
        const conflict = error.conflict ?? { code: 'conflict', opId: batch[0]?.newest.opId,
          collection: batch[0]?.newest.collection };
        await inkDb.transaction('rw', inkDb.syncOps, async () => {
          for (const group of batch) {
            for (const opId of group.ids) {
              const queued = await inkDb.syncOps.get(opId);
              if (queued) await inkDb.syncOps.put({ ...queued, lastConflict: { ...conflict,
                clientRequestId: error.clientRequestId, attempts: (queued.lastConflict?.attempts ?? 0) + 1, at: Date.now() } });
            }
          }
        });
      }
      if (!isUnsupportedCollectionResponse(error, operations)) throw error;
      supportsExtendedCollections = false;
      batch = batch.filter(legacyGroup);
      if (!batch.length) continue;
      operations = batch.map(({ newest }) => outgoingOperation(newest));
      await pushBatch(operations);
    }
    pushed = true;
    opsProcessed += batch.length;
    onProgress?.({ stage: 'push', batchIndex, batchCount,
      opsProcessed, opsTotal: operationGroups.length, cursor: (await readState(scope))?.cursor });
    await inkDb.transaction('rw', syncTables, async () => {
      if (share) {
        await assertAccountBinding(accountScope);
        if (accountScope && !(await inkDb.kv.get(accountBindingKey))) {
          await inkDb.kv.put({ key: accountBindingKey, value: accountScope });
        }
      }
      const state: SyncState = (await readState(scope)) ?? { cursor: 0, dirtySnapshots: {}, snapshotDates: {}, seeded: false };
      const versions = operations.map((operation) => versionFor(scope, operation));
      const existing = await inkDb.syncVersions.bulkGet(versions.map(({ key }) => key));
      const changed = versions.filter((version, index) => {
        if (!isNewer(version, existing[index])) return false;
        const operation = operations[index];
        if (operation.collection === 'documents' || inkCollections.some((name) => name === operation.collection)) {
          state.dirtySnapshots[operation.documentId] = operation.opId;
        }
        if (!existing[index] && operation.collection === 'documents' && operation.action === 'put'
          && isRecord(operation.value) && !operation.value.parentWorkspaceId) {
          state.localWorkspaces = { ...state.localWorkspaces, [operation.entityId]: Date.now() };
        }
        return true;
      });
      // Use the state read inside this transaction so a concurrent pull keeps its cursor.
      await inkDb.syncVersions.bulkPut(changed);
      await inkDb.syncOps.bulkDelete(batch.flatMap(({ ids }) => ids));
      await writeState(scope, state);
    });
    const workspaceId = share?.workspaceId ?? useInkStore.getState().activeTabId;
    if (workspaceDiagnosticsEnabled && workspaceId) {
      const documents = useInkStore.getState().documents;
      const ids = workspaceContentScope(workspaceId, documents).docIds;
      const confirmed = operations.filter((operation) => ids.has(operation.documentId)).length;
      if (confirmed) emitWorkspaceDiagnostic(workspaceId, 'push', confirmed);
    }
  }

  if (sessionGroup && isRemoteSessionState(session)) {
    if (share && !triedSessionWithOperations) await pushBatch([]);
    if (!sessionAcknowledged) {
      sessionAcknowledged = true;
      await client.putSessionState(session, async () => {
        const legacyOperations = [sessionGroup.newest];
        try {
          await client.pushOperations(legacyOperations, undefined, signal);
        } catch (error) {
          if (!isMissingSyncEndpoint(error) && !isUnsupportedCollectionResponse(error, legacyOperations)) throw error;
          sessionAcknowledged = false;
        }
      }, signal);
    }
    if (sessionAcknowledged) {
      await inkDb.syncOps.bulkDelete(sessionGroup.ids);
      pushed = true;
    }
  }
  return pushed;
}

export async function pushPendingOpsForShare(config: SyncConfig, workspaceId: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await Promise.all([useInkStore.getState().flushPersistence(), flushLibrary()]);
  const scope = await scopeFor(config);
  signal.throwIfAborted();
  await pushLocalChanges(config, createSyncClient(config), scope, { workspaceId, signal });
}

function remoteDocument(operation: SyncOperation, current?: InkDocument): InkDocument {
  const value = operation.value as Partial<InkDocument>;
  if (!['board', 'pdf', 'docx'].includes(value.kind ?? '') || typeof value.title !== 'string') {
    throw new Error('同步返回的文档元数据无效');
  }
  return {
    ...value,
    id: operation.entityId, kind: value.kind!, title: value.title,
    folderId: value.folderId ?? null, trashedAt: value.trashedAt ?? null,
    tags: Array.isArray(value.tags) ? value.tags.filter((tag) => typeof tag === 'string') : [],
    pinned: value.pinned === true, starred: value.starred === true,
    sourceSha256: sourceHash(value) ?? null, pageCount: value.pageCount ?? 1,
    syncState: current?.syncState ?? 'synced', syncError: current?.syncError,
    updatedAt: operation.timestamp, createdAt: value.createdAt ?? operation.timestamp,
    readingState: value.readingState ? { ...defaultReadingState, ...current?.readingState, ...value.readingState }
      : current?.readingState ?? { ...defaultReadingState },
    lastOpenedAt: current?.lastOpenedAt ?? 0, coverDataUrl: current?.coverDataUrl ?? null,
  };
}

export function retainRoomNavigation(document: InkDocument, current?: InkDocument): InkDocument {
  if (!current) return document;
  const { workspace: local, readingState } = current;
  const workspace = document.workspace && local ? {
    ...document.workspace, layout: local.layout, ratios: local.ratios, panes: local.panes,
    focusedPaneId: local.focusedPaneId, focusedDocId: local.focusedDocId,
  } : document.workspace;
  return { ...document, readingState, workspace };
}

async function retainQueuedWorkspaceGroups(operation: SyncOperation, db: InkOSDB): Promise<SyncOperation> {
  if (operation.collection !== 'documents' || operation.action !== 'put') return operation;
  const document = operation.value as InkDocument;
  if (!document.workspace || document.workspace.groups !== undefined) return operation;
  const merged = retainMissingWorkspaceGroups(document, await db.documents.get(operation.entityId));
  return merged === document ? operation : { ...operation, value: merged };
}

type InkRow = NonNullable<InkSelection[typeof inkCollections[number]]>[number];

function remoteInkRow(operation: SyncOperation): InkRow {
  const { collection, documentId, entityId, value } = operation;
  if (!isRecord(value) || typeof value.targetId !== 'string' ||
      documentIdForTarget(value.targetId as CanvasTargetId) !== documentId) {
    throw new Error('同步批注的文档目标无效');
  }
  if (collection === 'pageFrames' && (value.id !== entityId || typeof value.docId !== 'string' || !value.docId)) {
    throw new Error('同步页框的源文档或实体 ID 无效');
  }
  return collection === 'strokes' ? stripLegacyTranscriptionStrokeIds(value as unknown as Stroke) : value as unknown as InkRow;
}

async function applyOperation(operation: SyncOperation, db = inkDb, preserveNavigation = false): Promise<void> {
  const { action, collection, entityId, value } = operation;
  if (collection === 'workspaceSnapshots') return;
  if (collection === 'workspaces' || collection === 'sessionState') {
    if (!isSessionStateOperation(operation)) return;
    if (action === 'delete') {
      const current = (await inkDb.kv.get(REMOTE_SESSION_KV_KEY))?.value;
      if (!isRemoteSessionState(current) || operation.timestamp >= current.updatedAt) {
        await inkDb.kv.delete(REMOTE_SESSION_KV_KEY);
      }
    } else await persistRemoteSessionState(value);
    return;
  }
  if (collection === 'settings' || collection === 'preferences') return;
  if (collection === 'spatialLinks' || collection === 'toolPresets') {
    const table = collection === 'toolPresets' ? db.toolSets : db[collection];
    if (action === 'delete') {
      const current = await table.get(entityId);
      if (current && (!('workspaceId' in current) || current.workspaceId === operation.documentId)) await table.delete(entityId);
    } else if (isRecord(value) && value.id === entityId) {
      if (collection === 'toolPresets') await db.toolSets.put(value as unknown as ToolSet);
      else if (value.workspaceId === operation.documentId) await db.spatialLinks.put(value as unknown as SpatialLink);
    }
    return;
  }
  if (action === 'delete') {
    await db[collection].delete(entityId);
  } else if (collection === 'documents') {
    const stored = await db.documents.get(entityId);
    const document = retainMissingWorkspaceGroups(remoteDocument(operation, stored), stored);
    await db.documents.put(preserveNavigation ? retainRoomNavigation(document, stored) : document);
  } else if (collection === 'folders') {
    const folder = value as Folder;
    await db.folders.put({ ...folder, updatedAt: operation.timestamp });
  } else {
    const table: Table<InkRow, string> = db[collection];
    await table.put(remoteInkRow(operation));
  }
}

export async function prepareOwnerRoomOperation(config: SyncConfig, operation: SyncOperation): Promise<SyncOperation> {
  operation = await retainQueuedWorkspaceGroups(operation, inkDb);
  if (operation.collection === 'documents') await uploadDocumentBlobs(config, createSyncClient(config), [operation.value]);
  return outgoingOperation(operation);
}

export function ownerRoomVersionScope(config: SyncConfig): Promise<string> {
  return scopeFor(config);
}

export async function applyRoomOperation<T>(db: InkOSDB, operation: SyncOperation, scope: string, guest: boolean,
  validate: () => Promise<T | false>): Promise<T | false> {
  operation = stripSyncOperationLegacyPayload(operation);
  if (operation.collection === 'workspaceSnapshots') return false;
  const tables = [db.documents, ...inkCollections.map((name) => db[name]), db.spatialLinks, db.syncVersions, db.syncOps];
  return db.transaction('rw', guest ? tables : [...tables, db.kv], async () => {
    if (!guest) await assertAccountBinding(scope, db);
    const change = await validate();
    if (!change) return false;
    const version = versionFor(scope, operation);
    if (!isNewer(operation, await db.syncVersions.get(version.key))) return false;
    const pending: SyncOperation[] = [];
    await db.syncOps.where('[collection+entityId]').equals([operation.collection, operation.entityId]).each((local) => {
      if (local.documentId === operation.documentId) pending.push(local);
    });
    if (pending.some((local) => !isNewer(operation, local))) return false;
    await applyOperation(operation, db, true);
    await db.syncVersions.put(version);
    if (pending.length) await db.syncOps.bulkDelete(pending.map(({ opId }) => opId));
    return change;
  });
}

type BundleRow = { id: string; createdAt?: number; updatedAt?: number } &
  ({ targetId: CanvasTargetId } | { workspaceId: string } | Folder | InkDocument | ToolSet);

function bundleOperations(
  collection: SyncCollection, rows: readonly BundleRow[], versions?: Record<string, SyncEntityVersionMeta>,
  workspaceId?: string,
): SyncOperation[] {
  const activeIds = new Set(rows.map(({ id }) => id));
  const puts = rows.map((row) => bundlePut(collection, row, versions?.[row.id]));
  return puts.concat(Object.entries(versions ?? {}).filter(([id]) => !activeIds.has(id)).map(([id, version]) => ({
    collection, entityId: id, documentId: version.documentId ?? workspaceId ?? id,
    timestamp: version.timestamp, opId: version.opId, action: 'delete',
  })));
}

function bundlePut(collection: SyncCollection, row: BundleRow, version?: SyncEntityVersionMeta): SyncOperation {
  const documentId = 'targetId' in row ? documentIdForTarget(row.targetId) : 'workspaceId' in row ? row.workspaceId : row.id;
  return stripSyncOperationLegacyPayload({
    collection, entityId: row.id, documentId: version?.documentId ?? documentId,
    timestamp: version?.timestamp ?? row.updatedAt ?? row.createdAt ?? 0, opId: version?.opId ?? '',
    action: 'put', value: row,
  });
}

type RemoteRow = InkRow | InkDocument | Folder | SpatialLink | ToolSet;
type TrackRemoteChange = (operation: SyncOperation, previous?: RemoteRow) => void;
type RemoteTable = typeof workspaceCollections[number] | 'documents' | 'folders' | 'toolPresets';

async function persistSelectionColors(selectionColors: string[]): Promise<void> {
  const previous = useInkStore.getState().selectionColors;
  const settings = (await inkDb.kv.get('settings'))?.value;
  await inkDb.kv.put({ key: 'settings', value: { ...(isRecord(settings) ? settings : {}), selectionColors } });
  const publish = () => {
    if (useInkStore.getState().selectionColors === previous) useInkStore.setState({ selectionColors });
  };
  const transaction = Dexie.currentTransaction;
  if (transaction) transaction.on('complete', publish);
  else publish();
}

export async function applyRemoteOperations(
  scope: string, operations: SyncOperation[], beforeApply?: TrackRemoteChange,
  skip?: (operation: SyncOperation) => boolean,
): Promise<boolean> {
  if (!operations.length) return false;
  operations = operations.map(stripSyncOperationLegacyPayload);
  const versions = operations.map((operation) => versionFor(scope, operation));
  const [pendingRows, current] = await Promise.all([
    readPendingSyncOps(), inkDb.syncVersions.bulkGet(versions.map(({ key }) => key)),
  ]);
  const pending = groupOperations(pendingRows);
  const batches = new Map<RemoteTable, { operation: SyncOperation; track: boolean }[]>();
  const sessions: SyncOperation[] = [];
  let selectionColors: string[] | undefined;
  const versionsToPut: SyncVersion[] = [];
  const clearedPendingIds = new Set<string>();
  function collect(operation: SyncOperation, track: boolean) {
    const { collection } = operation;
    if (collection === 'workspaces' || collection === 'sessionState') sessions.push(operation);
    else if (collection !== 'settings' && collection !== 'preferences' && collection !== 'workspaceSnapshots') {
      const batch = batches.get(collection) ?? [];
      batch.push({ operation, track });
      batches.set(collection, batch);
    }
  }
  for (const [index, operation] of operations.entries()) {
    if (!isNewer(operation, current[index]) || skip?.(operation)) continue;
    const local = pending.get(entityKey(operation));
    if (local && !isNewer(operation, local.newest)) {
      if (operation.collection === 'documents' && operation.action === 'put' && local.newest.action === 'put') {
        const queued = local.newest.value as InkDocument;
        const merged = retainMissingWorkspaceGroups(queued, operation.value as InkDocument);
        if (merged !== queued) {
          collect({ ...local.newest, value: merged }, false);
          versionsToPut.push(versions[index]);
        }
      }
      continue;
    }
    if (operation.collection === 'preferences') {
      const { entityId, value } = operation;
      if (entityId !== 'selectionColors' || operation.documentId !== entityId) continue;
      const colors = operation.action === 'delete' ? [...useInkStore.getInitialState().selectionColors]
        : isRecord(value) && value.id === entityId ? parseSelectionColors(value.selectionColors) : undefined;
      if (!colors) continue;
      selectionColors = colors;
    } else collect(operation, true);
    versionsToPut.push(versions[index]);
    for (const id of local?.ids ?? []) clearedPendingIds.add(id);
  }
  if (!versionsToPut.length) return false;

  await Promise.all([...batches].map(async ([collection, batch]) => {
    const table: Table<RemoteRow, string> = inkDb[collection === 'toolPresets' ? 'toolSets' : collection];
    const deleteIds = new Set(batch.filter(({ operation }) => operation.action === 'delete')
      .map(({ operation }) => operation.entityId));
    const hasRows = deleteIds.size > 0 && await table.count() > 0;
    const readIds = new Set<string>();
    if (collection === 'documents') {
      for (const { operation } of batch) if (operation.action === 'put') readIds.add(operation.entityId);
    }
    if (hasRows && (beforeApply || collection === 'spatialLinks' || collection === 'toolPresets')) {
      for (const id of deleteIds) readIds.add(id);
    }
    const stored = new Map<string, RemoteRow | undefined>();
    if (readIds.size) {
      const ids = [...readIds];
      (await table.bulkGet(ids)).forEach((row, index) => stored.set(ids[index], row));
    }

    // Stage changes in input order so document merges and repeated IDs see earlier writes in this batch.
    const puts = new Map<string, RemoteRow>();
    const deletes = new Set<string>();
    const staged = new Map<string, RemoteRow | undefined>();
    for (const { operation, track } of batch) {
      const { action, entityId, documentId, value } = operation;
      const previous = staged.has(entityId) ? staged.get(entityId) : stored.get(entityId);
      if (track) beforeApply?.(operation, previous);
      if (action === 'delete') {
        if (collection === 'spatialLinks' && (!previous ||
            ('workspaceId' in previous && (previous as SpatialLink).workspaceId !== documentId))) continue;
        if (collection === 'toolPresets' && (!previous || ('workspaceId' in previous && previous.workspaceId !== documentId))) continue;
        puts.delete(entityId);
        if (hasRows && (!readIds.has(entityId) || stored.get(entityId))) deletes.add(entityId);
        staged.set(entityId, undefined);
        continue;
      }
      let row: RemoteRow;
      if (collection === 'documents') {
        const document = previous as InkDocument | undefined;
        row = retainMissingWorkspaceGroups(remoteDocument(operation, document), document);
      } else if (collection === 'folders') row = { ...value as Folder, updatedAt: operation.timestamp };
      else if (collection === 'spatialLinks' || collection === 'toolPresets') {
        if (!isRecord(value) || value.id !== entityId || (collection === 'spatialLinks' && value.workspaceId !== documentId)) continue;
        row = value as unknown as SpatialLink | ToolSet;
      } else row = remoteInkRow(operation);
      puts.set(row.id, row);
      deletes.delete(row.id);
      staged.set(row.id, row);
    }
    if (puts.size) await table.bulkPut([...puts.values()]);
    if (deletes.size) await table.bulkDelete([...deletes]);
  }));
  for (const operation of sessions) await applyOperation(operation);
  if (selectionColors) await persistSelectionColors(selectionColors);
  await Promise.all([
    inkDb.syncVersions.bulkPut(versionsToPut),
    clearedPendingIds.size ? inkDb.syncOps.bulkDelete([...clearedPendingIds]) : undefined,
  ]);
  return true;
}

async function bindAccount(scope?: string): Promise<void> {
  await assertAccountBinding(scope);
  if (scope && !(await inkDb.kv.get(accountBindingKey))) {
    await inkDb.kv.put({ key: accountBindingKey, value: scope });
  }
}

async function removeUntouchedStarter(): Promise<boolean> {
  const starter = await inkDb.documents.get('default');
  if (!isStarterBoard(starter) || starter.title !== '无限白板') return false;
  const starterOps: SyncOperation[] = [];
  await inkDb.syncOps.where('documentId').equals('default').each((operation) => starterOps.push(stripSyncOperationLegacyPayload(operation)));
  if (hasPendingStarterContent(starterOps) || await hasStarterContent()) return false;
  await inkDb.documents.delete(starter.id);
  await inkDb.syncOps.bulkDelete(starterOps.filter(isStarterDocumentPut).map((op) => op.opId));
  return true;
}

async function bootstrapRemoteMetadata(
  client: Client, scope: string, accountScope?: string,
  signal?: AbortSignal, resetHydration = false,
): Promise<{ cursor: number; changed: boolean } | undefined> {
  let response: MetadataBootstrapResponse;
  try {
    response = await client.bootstrapMetadata(signal);
  } catch (error) {
    if (isMissingSyncEndpoint(error)) return undefined;
    throw error;
  }
  const operations = metadataCollections.flatMap((collection) =>
    bundleOperations(collection, response[collection], response.versions?.[collection]));
  if (response.selectionColorsOp?.collection === 'preferences') operations.push(response.selectionColorsOp);
  return inkDb.transaction('rw', [...dataTables, ...syncTables], async () => {
    await bindAccount(accountScope);
    const state = (await readState(scope))!;
    const metadataChanged = await applyRemoteOperations(scope, operations);
    // An account may contain a default board with remote ink absent from this device.
    const starterRemoved = response.documents.length > 0 && response.documents.every(({ id }) => id !== 'default')
      && await removeUntouchedStarter();
    const sessionChanged = await persistRemoteSessionState(response.sessionState);
    state.cursor = resetHydration ? response.cursor : Math.max(state.cursor, response.cursor);
    state.metadataBootstrapped = true;
    if (resetHydration) {
      state.cachedWorkspaces = { ...state.cachedWorkspaces, ...state.localWorkspaces, ...state.remoteHydratedWorkspaces };
      state.remoteHydratedWorkspaces = {};
      state.metadataBootstrapGeneration = (state.metadataBootstrapGeneration ?? 0) + 1;
    }
    state.remoteHydratedWorkspaces ??= {};
    delete state.needsReplay;
    await writeState(scope, state);
    return { cursor: state.cursor, changed: metadataChanged || starterRemoved || sessionChanged };
  });
}

async function workspaceStreamLocalState(scope: string, workspaceId: string) {
  const documents = await readWorkspaceDocuments(workspaceId, inkDb);
  const contentScope = workspaceContentScope(workspaceId, documents);
  const documentIds = [...contentScope.docIds];
  const exact = [...contentScope.exactTargets, ...documentIds.flatMap((id) =>
    [`board:${id}`, `pdf-scratch-doc:${id}`, `doc:${id}`])];
  const prefixes = documentIds.flatMap((id) =>
    [`workspace-canvas:${id}:`, `pdf-page:${id}:`, `docx-page:${id}:`, `pdf-scratch-page:${id}:`]);
  return inkDb.transaction('r', [...dataTables, ...syncTables], async () => {
    const [pendingCount, rowCounts, pending, versions] = await Promise.all([
      inkDb.syncOps.where('documentId').anyOf(documentIds).limit(1).count(),
      Promise.all([
        ...inkCollections.flatMap((collection) => {
          const index = inkDb[collection];
          return [index.where('targetId').anyOf(exact).limit(1).count(), ...prefixes.map((prefix) =>
            index.where('targetId').startsWith(prefix).limit(1).count())];
        }),
        inkDb.spatialLinks.where('workspaceId').equals(workspaceId).limit(1).count(),
      ]),
      readPendingSyncOps(),
      inkDb.syncVersions.where('key').startsWithAnyOf(workspaceCollections.map((collection) => `${scope}:${collection}:`)).toArray(),
    ]);
    return {
      documentIds,
      cold: pendingCount === 0 && rowCounts.every((count) => count === 0),
      pending: groupOperations(pending),
      versions: new Map(versions.map((version) => [version.key.slice(scope.length + 1), version])),
    };
  });
}

function workspaceChangeTracker(workspaceId: string) {
  const targets = new Set<CanvasTargetId>();
  let linksChanged = false;
  const track: TrackRemoteChange = (operation, previous) => {
    if (operation.collection === 'spatialLinks') {
      linksChanged ||= operation.action === 'put' || (previous as SpatialLink | undefined)?.workspaceId === workspaceId;
    } else if (isWorkspaceCollection(operation.collection)) {
      const row = operation.action === 'delete' ? previous : operation.value;
      if (isRecord(row) && typeof row.targetId === 'string') targets.add(row.targetId as CanvasTargetId);
    }
  };
  return {
    track,
    publish() {
      const updatedAt = Date.now();
      for (const targetId of targets) multiWindowSync.publish({
        type: 'ink-target-updated', workspaceId, targetId, docId: documentIdForTarget(targetId), updatedAt,
      });
      if (linksChanged) multiWindowSync.publish({ type: 'spatial-links-updated', workspaceId });
    },
  };
}

async function rehydrateOpenWorkspace(workspaceId: string): Promise<void> {
  const store = useInkStore.getState();
  if (store.hydratedWorkspaceIds.includes(workspaceId) || store.hydratingWorkspaceIds.includes(workspaceId)) {
    await store.hydrateWorkspace(workspaceId, { force: true });
  }
}

async function streamWorkspaceBootstrap(
  client: Client, scope: string, state: SyncState, workspaceId: string,
  local: Awaited<ReturnType<typeof workspaceStreamLocalState>>,
  preview: WorkspacePullPreview, accountScope: string | undefined, focusTargetId?: CanvasTargetId, signal?: AbortSignal,
): Promise<boolean | undefined> {
  const db = inkDb;
  const { cold, pending, versions } = local;
  const store = useInkStore.getState();
  store.beginRemoteWorkspaceBatches(workspaceId);
  const changes = workspaceChangeTracker(workspaceId);
  const eligible = async () => {
    if (db !== inkDb) return false;
    await assertAccountBinding(accountScope, db);
    const latest = await readState(scope);
    return latest?.metadataBootstrapped && latest.metadataBootstrapGeneration === state.metadataBootstrapGeneration
      && typeof latest.remoteHydratedWorkspaces?.[workspaceId] !== 'number' ? latest : undefined;
  };
  let meta: Extract<WorkspaceStreamEvent, { type: 'meta' }> | undefined;
  let done: Extract<WorkspaceStreamEvent, { type: 'done' }> | undefined;
  let documentIds: ReadonlySet<string> = new Set(local.documentIds);
  let interrupted = false;
  let persistenceError: unknown;
  let persistenceFailed = false;
  let receivedStream = false;
  const streamAbort = new AbortController();
  const abort = () => streamAbort.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  let persistChain = Promise.resolve();
  const dirty = (operation: SyncOperation) => isWorkspaceCollection(operation.collection)
    && store.hasUnflushedWorkspaceEdit(workspaceId, operation.collection, operation.entityId);
  const enqueue = (operations: SyncOperation[]) => {
    for (let start = 0; start < operations.length; start += 1000) {
      const chunk = operations.slice(start, start + 1000);
      persistChain = persistChain.then(async () => {
        if (interrupted || persistenceFailed || db !== inkDb) return;
        await db.transaction('rw', [...dataTables, ...syncTables], async () => {
          if (await eligible()) await applyRemoteOperations(scope, chunk, changes.track, dirty);
          else interrupted = true;
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }).catch((error: unknown) => {
        persistenceError = error;
        persistenceFailed = true;
        streamAbort.abort(error);
      });
    }
  };
  const consume = (incoming: SyncOperation[]) => {
    const operations = [...groupOperations(incoming).values()].map(({ newest }) => newest).filter((operation) => {
      const key = entityKey(operation);
      return isWorkspaceCollection(operation.collection) && documentIds.has(operation.documentId)
        && (operation.collection !== 'spatialLinks' || operation.documentId === workspaceId)
        && isNewer(operation, versions.get(key)) && isNewer(operation, pending.get(key)?.newest) && !dirty(operation);
    });
    const grouped = new Map<WorkspaceCollection, { puts: (InkRow | SpatialLink)[]; deleteIds: string[] }>();
    const accepted: SyncOperation[] = [];
    for (const operation of operations) {
      if (!isWorkspaceCollection(operation.collection)) continue;
      const { collection, action, entityId, value } = operation;
      const group = grouped.get(collection) ?? { puts: [], deleteIds: [] };
      if (action === 'delete') group.deleteIds.push(entityId);
      else if (collection === 'spatialLinks') {
        if (!isRecord(value) || value.id !== entityId || value.workspaceId !== workspaceId) continue;
        group.puts.push(value as unknown as SpatialLink);
      } else group.puts.push(remoteInkRow(operation));
      versions.set(entityKey(operation), versionFor(scope, operation));
      grouped.set(collection, group);
      accepted.push(operation);
    }
    for (const [collection, group] of grouped) store.applyRemoteWorkspaceBatch(workspaceId, {
      collection, ...group, documentIds,
    } as WorkspacePaintBatch);
    enqueue(accepted);
  };
  try {
    signal?.throwIfAborted();
    for await (const event of client.streamWorkspace(workspaceId, {
      focusTarget: focusTargetId ?? `board:${workspaceId}`, cold, batchSize: 400, signal: streamAbort.signal,
    })) {
      if (interrupted || db !== inkDb) {
        await persistChain;
        return false;
      }
      receivedStream = true;
      if (!meta && event.type !== 'meta') throw new Error('工作区同步流事件顺序无效');
      if (event.type === 'meta') {
        if (meta || event.workspaceId !== workspaceId || !Array.isArray(event.documentIds) ||
            !Number.isSafeInteger(event.cursor) || !Number.isSafeInteger(event.snapshotCursor) ||
            event.snapshotCursor < 0 || event.cursor < event.snapshotCursor) throw new Error('工作区同步流元数据无效');
        meta = event;
        documentIds = new Set([workspaceId, ...event.documentIds]);
        if (!cold && event.cursor > (state.cachedWorkspaces?.[workspaceId] ?? 0)) {
          await preview.begin(documentIds, signal);
        }
      } else if (event.type === 'batch') {
        if (!isWorkspaceCollection(event.collection)) throw new Error('工作区同步流批次无效');
        const operations = event.items.map((row) => bundlePut(event.collection, row, event.versions?.[row.id]));
        for (const removal of event.deletes ?? []) operations.push({
          collection: event.collection, entityId: removal.entityId, documentId: removal.documentId,
          timestamp: removal.timestamp, opId: removal.opId, action: 'delete',
        });
        consume(operations);
      } else if (event.type === 'ops') {
        if (event.operations.length) await preview.begin(documentIds, signal);
        consume(event.operations.filter(({ cursor }) => cursor > meta!.snapshotCursor && cursor <= meta!.cursor)
          .map(stripSyncOperationLegacyPayload));
      } else if (event.type === 'done') {
        if (event.cursor !== meta!.cursor || event.snapshotCursor !== meta!.snapshotCursor ||
          typeof event.deltaIncluded !== 'boolean') throw new Error('工作区同步流游标无效');
        done = event;
        break;
      } else throw new Error('工作区同步流事件无效');
    }
    if (!done || !meta) throw new Error('工作区同步流意外结束');
    await persistChain;
    if (persistenceFailed) throw persistenceError;
    if (interrupted || !await eligible()) return false;
    const cursor = done.cursor;
    let caughtUp = false;
    if (!done.deltaIncluded && done.snapshotCursor < done.cursor) {
      try {
        caughtUp = (await pageRemoteChanges(client, scope, accountScope, done.snapshotCursor, false, preview, signal, undefined, {
          id: workspaceId, documentIds: new Set([workspaceId, ...meta.documentIds]), until: done.cursor, onApply: changes.track,
        })).changed;
      } catch (error) {
        if (isCursorGapError(error)) return undefined;
        throw error;
      }
    }
    const completed = await inkDb.transaction('rw', inkDb.kv, async () => {
      const latest = await eligible();
      if (!latest) return false;
      latest.remoteHydratedWorkspaces = { ...latest.remoteHydratedWorkspaces, [workspaceId]: cursor };
      await writeState(scope, latest);
      return true;
    });
    if (completed) {
      store.finishRemoteWorkspaceBatches(workspaceId);
      changes.publish();
      if (caughtUp) await rehydrateOpenWorkspace(workspaceId);
    }
    return completed;
  } catch (error) {
    await persistChain;
    if (!receivedStream && isMissingSyncEndpoint(error)) return undefined;
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
    store.finishRemoteWorkspaceBatches(workspaceId);
  }
}

const workspacePulls = new Map<string, { controller: AbortController; promise: Promise<boolean> }>();

/** A remote shelf row has a version before its ink is fetched. Local, unpublished rows have none. */
export async function workspaceDownloadState(config: SyncConfig, workspaceId: string) {
  const binding = await inkDb.kv.get(accountBindingKey);
  if (!binding && !config.serverUrl.trim()) return 'ready';
  const scope = typeof binding?.value === 'string' ? binding.value : await scopeFor(config);
  const state = await readState(scope);
  if (!state?.metadataBootstrapped || typeof state.remoteHydratedWorkspaces?.[workspaceId] === 'number') return 'ready';
  if (typeof state.cachedWorkspaces?.[workspaceId] === 'number') return 'cached';
  if (typeof state.localWorkspaces?.[workspaceId] === 'number') return 'ready';
  const version = await inkDb.syncVersions.get(`${scope}:documents:${workspaceId}`);
  return version && !version.deleted ? 'required' : 'ready';
}

export async function ensureWorkspaceSynced(
  config: SyncConfig, workspaceId: string, options?: { focusTargetId?: CanvasTargetId; signal?: AbortSignal },
): Promise<boolean> {
  const scope = await scopeFor(config);
  const key = `${scope}:${workspaceId}`;
  const signal = options?.signal;
  const previous = workspacePulls.get(key);
  if (previous?.controller.signal.aborted) await previous.promise.catch(() => undefined);
  signal?.throwIfAborted();
  const existing = workspacePulls.get(key);
  const controller = existing?.controller ?? new AbortController();
  const preview = new WorkspacePullPreview();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  const pull = existing?.promise ?? (async () => {
    const state = await readState(scope);
    if (!state?.metadataBootstrapped || typeof state.remoteHydratedWorkspaces?.[workspaceId] === 'number') return false;
    const accountScope = config.accountId?.trim() ? scope : undefined;
    await assertAccountBinding(accountScope);
    const client = createSyncClient(config);
    await useInkStore.getState().flushPersistence();
    const db = inkDb;
    const local = await workspaceStreamLocalState(scope, workspaceId);
    if (db !== inkDb) return false;
    let envelope: WorkspaceBootstrapResponse | undefined = await client.pullWorkspaceBaseline(workspaceId, controller.signal);
    if (db !== inkDb) return false;
    if (!envelope) {
      const streamed = await streamWorkspaceBootstrap(client, scope, state, workspaceId, local, preview, accountScope, options?.focusTargetId, controller.signal);
      if (streamed !== undefined) return streamed;
      try {
        envelope = await client.pullWorkspace(workspaceId, controller.signal, true);
      } catch (error) {
        if (isMissingSyncEndpoint(error)) return false;
        throw error;
      }
    }
    if (!local.cold) await preview.begin(new Set(local.documentIds), controller.signal);
    await useInkStore.getState().flushPersistence();
    const changes = workspaceChangeTracker(workspaceId);
    const applyBundle = (bundle: WorkspaceSyncResponse) => inkDb.transaction('rw', [...dataTables, ...syncTables], async () => {
      await assertAccountBinding(accountScope);
      const latest = await readState(scope);
      if (!latest?.metadataBootstrapped || latest.metadataBootstrapGeneration !== state.metadataBootstrapGeneration
        || typeof latest.remoteHydratedWorkspaces?.[workspaceId] === 'number') return false;
      const rows = { docRefs: [], pageFrames: [], ...bundle };
      const operations = workspaceCollections.flatMap((collection) =>
        bundleOperations(collection, rows[collection], bundle.versions?.[collection], workspaceId));
      await applyRemoteOperations(scope, operations, changes.track);
      return true;
    });
    if (envelope.mode === 'snapshot') {
      if (!await applyBundle(envelope.snapshot.payload)) return false;
      if (envelope.snapshot.cursor < envelope.cursor) {
        try {
          if (local.cold && preview.needsPreview(workspaceId)) await rehydrateOpenWorkspace(workspaceId);
          await preview.begin(new Set(local.documentIds), controller.signal);
          await pageRemoteChanges(client, scope, accountScope, envelope.snapshot.cursor, false, preview, controller.signal, undefined, {
            // Metadata can already include children added after the snapshot was taken.
            id: workspaceId, documentIds: new Set([...local.documentIds, ...envelope.documentIds]), until: envelope.cursor,
            onApply: changes.track,
          });
        } catch (error) {
          if (!isCursorGapError(error)) throw error;
          envelope = await client.pullWorkspace(workspaceId, controller.signal);
          if (envelope.mode === 'snapshot') throw error;
          if (!await applyBundle(envelope)) return false;
        }
      }
    } else if (!await applyBundle(envelope)) {
      return false;
    }
    await inkDb.transaction('rw', inkDb.kv, async () => {
      const latest = (await readState(scope))!;
      if (latest.metadataBootstrapGeneration !== state.metadataBootstrapGeneration) return;
      latest.remoteHydratedWorkspaces = { ...latest.remoteHydratedWorkspaces, [workspaceId]: envelope.cursor };
      await writeState(scope, latest);
    });
    changes.publish();
    await rehydrateOpenWorkspace(workspaceId);
    return true;
  })().finally(() => {
    preview.finish();
    workspacePulls.delete(key);
  });
  if (!existing) workspacePulls.set(key, { controller, promise: pull });
  try {
    return await pull;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

async function markReplayState(scope: string, needsReplay: boolean, cursor?: number): Promise<void> {
  await inkDb.transaction('rw', inkDb.kv, async () => {
    const state = (await readState(scope)) ?? { cursor: 0, dirtySnapshots: {}, snapshotDates: {} };
    const next = { ...state };
    if (needsReplay) next.needsReplay = true;
    else delete next.needsReplay;
    if (cursor !== undefined) next.cursor = cursor;
    await writeState(scope, next);
  });
}

async function pageRemoteChanges(
  client: Client, scope: string, accountScope: string | undefined, startCursor: number,
  checkSessionEndpoint: boolean, preview: WorkspacePullPreview, signal?: AbortSignal, onProgress?: (progress: SyncProgress) => void,
  workspace?: { id: string; documentIds: Set<string>; until: number; onApply: TrackRemoteChange },
): Promise<{ cursor: number; changed: boolean }> {
  let cursor = startCursor;
  let changed = false;
  let hasMore = true;
  let page = 0;
  while (hasMore) {
    signal?.throwIfAborted();
    const delta = await client.pullOperations(cursor, signal, workspace?.until, workspace?.id);
    signal?.throwIfAborted();
    page++;
    onProgress?.({ stage: 'pull', page, pageOps: delta.operations.length, cursor: delta.cursor });
    onProgress?.({ stage: 'apply', page, pageOps: delta.operations.length, cursor: delta.cursor });
    const remoteSession = workspace ? undefined : checkSessionEndpoint && delta.sessionState === undefined
      ? await client.getSessionState() : delta.sessionState;
    checkSessionEndpoint = false;
    const supported = delta.operations.filter(({ collection, documentId, cursor: operationCursor }) => workspace
      ? operationCursor > cursor && operationCursor <= workspace.until && workspace.documentIds.has(documentId)
        && workspaceCollections.some((name) => name === collection)
      : collection !== 'workspaceSnapshots')
      .map(stripSyncOperationLegacyPayload);
    const operations = [...groupOperations(supported).values()].map(({ newest }) => newest);
    // Ignore acknowledged echoes from this device. Wait outside the IDB transaction
    // so pointer-up can commit the local stroke before we take the preview snapshot.
    const visible = operations.filter((op) => (isWorkspaceCollection(op.collection) || op.collection === 'documents')
      && preview.needsPreview(op.documentId));
    if (visible.length) {
      const versions = await inkDb.syncVersions.bulkGet(visible.map((op) => versionFor(scope, op).key));
      const incoming = visible.filter((op, i) => isNewer(op, versions[i]));
      if (incoming.length) await preview.begin(new Set(incoming.map((op) => op.documentId)), signal);
    }
    const didApply = await inkDb.transaction('rw', [...dataTables, ...syncTables], async () => {
      await bindAccount(accountScope);
      const state = (await readState(scope))!;
      const rowsChanged = await applyRemoteOperations(scope, operations, workspace?.onApply);
      const starterRemoved = operations.some((op) => op.collection === 'documents' && op.action === 'put') && await removeUntouchedStarter();
      if (!workspace && delta.cursor > state.cursor) {
        await writeState(scope, { ...state, cursor: delta.cursor });
      }
      const sessionChanged = await persistRemoteSessionState(remoteSession);
      return rowsChanged || starterRemoved || sessionChanged;
    });
    changed ||= didApply;
    preview.hasCommittedChanges ||= didApply;
    hasMore = delta.hasMore && delta.cursor > cursor && (!workspace || delta.cursor < workspace.until);
    cursor = delta.cursor;
  }
  return { cursor, changed };
}

/**
 * 游标间隙先折叠元数据，旧版服务端从 cursor 0 分页重放 oplog。
 * 进入前标记 `needsReplay`，成功对齐后清除；不允许静默跳过。
 */
async function replayFromServer(
  client: Client, scope: string, preview: WorkspacePullPreview, accountScope?: string,
  signal?: AbortSignal, onProgress?: (progress: SyncProgress) => void,
): Promise<{ cursor: number; changed: boolean }> {
  await markReplayState(scope, true);
  const bootstrapped = await bootstrapRemoteMetadata(client, scope, accountScope, signal, true);
  if (bootstrapped) return { cursor: bootstrapped.cursor, changed: true };
  const result = await pageRemoteChanges(client, scope, accountScope, 0, true, preview, signal, onProgress);
  await markReplayState(scope, false, result.cursor);
  return { ...result, changed: true };
}

async function pullRemoteChanges(
  client: Client, scope: string, preview: WorkspacePullPreview, accountScope?: string, checkSessionEndpoint = true,
  signal?: AbortSignal, onProgress?: (progress: SyncProgress) => void,
): Promise<{ cursor: number; changed: boolean }> {
  try {
    return await pageRemoteChanges(client, scope, accountScope, (await readState(scope))!.cursor, checkSessionEndpoint, preview, signal, onProgress);
  } catch (error) {
    // 服务端在 oplog 区间之外返回 409（cursor_expired / cursor_ahead），
    // 进入显式重放；不允许沿用旧游标静默跳过。
    if (isCursorGapError(error)) return replayFromServer(client, scope, preview, accountScope, signal, onProgress);
    throw error;
  }
}

function documentCollection(collection: typeof inkCollections[number], docId: string) {
  const exact = [`board:${docId}`, `pdf-scratch-doc:${docId}`];
  const prefixes = [`pdf-page:${docId}:`, `docx-page:${docId}:`, `pdf-scratch-page:${docId}:`, `workspace-canvas:${docId}:`];
  return inkDb[collection].where('targetId').startsWithAnyOf(prefixes).or('targetId').anyOf(exact)
    .and(({ targetId }: { targetId: CanvasTargetId }) => documentIdForTarget(targetId) === docId);
}

async function documentRows<Kind extends typeof inkCollections[number]>(
  collection: Kind, docId: string,
): Promise<NonNullable<InkSelection[Kind]>> {
  return (await documentCollection(collection, docId).toArray()) as NonNullable<InkSelection[Kind]>;
}

async function snapshotState(docId: string): Promise<WorkspaceSnapshotState | undefined> {
  const state = await inkDb.transaction('r', dataTables, async () => {
    const document = await inkDb.documents.get(docId);
    if (!document) return;
    const [strokes, notes, clips, images, docRefs, pageFrames] = await Promise.all([
      documentRows('strokes', docId), documentRows('notes', docId),
      documentRows('clips', docId), documentRows('images', docId), documentRows('docRefs', docId),
      documentRows('pageFrames', docId),
    ]);
    return { document: cleanDocument(document), strokes, notes, clips, images, docRefs, pageFrames: pageFrames.map(normalizePageFrame) };
  });
  if (!state) return;
  const [clips, images] = await Promise.all([
    dehydrateSnapshotMedia(state.clips, false), dehydrateSnapshotMedia(state.images, false),
  ]);
  return { ...state, clips, images };
}

export async function snapshotIfDue(config: SyncConfig, client: Client, scope: string, minutes: number, signal?: AbortSignal): Promise<void> {
  if (!(minutes > 0) || !Number.isFinite(minutes)) return;
  const state = (await readState(scope))!;
  const now = Date.now();
  for (const [docId, latestEdit] of Object.entries(state.dirtySnapshots)) {
    if (now - (state.snapshotDates[docId] ?? 0) < minutes * 60_000) continue;
    // 快照是"尽力而为"的旁路：单篇失败（大包超时/服务端拒绝）不能拖垮整次 sync，
    // 保留 dirtySnapshots 让下一轮重试，并把原因记进 state 供诊断。
    try {
      const snapshot = await snapshotState(docId);
      if (snapshot) await uploadDocumentBlobs(config, client, [snapshot.document], signal);
      if (snapshot) await client.saveSnapshot(docId, { id: `auto-${latestEdit}`, createdAt: now, state: snapshot }, signal);
      await inkDb.transaction('rw', inkDb.kv, async () => {
        const next = (await readState(scope))!;
        if (next.dirtySnapshots[docId] === latestEdit) delete next.dirtySnapshots[docId];
        if (snapshot) next.snapshotDates[docId] = now;
        if (next.snapshotFailures) delete next.snapshotFailures[docId];
        await writeState(scope, next);
      });
    } catch (error) {
      signal?.throwIfAborted();
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[sync] snapshot for ${docId} failed, kept dirty for retry: ${message}`);
      try {
        await inkDb.transaction('rw', inkDb.kv, async () => {
          const next = (await readState(scope))!;
          if (next.dirtySnapshots[docId] !== latestEdit) return;
          next.snapshotFailures = { ...(next.snapshotFailures ?? {}), [docId]: { at: now, opId: latestEdit, message } };
          await writeState(scope, next);
        });
      } catch {
        /* 诊断写入失败不能影响同步主流程 */
      }
    }
  }
}

let activeSync: { db: InkOSDB; scope: string; token?: string; promise: Promise<{ cursor: number; changed: boolean }> } | undefined;
const pullCatchupListeners = new Set<() => void>();

export function isSyncPullCatchingUp(): boolean {
  return isWorkspaceSyncActive(inkDb);
}

export function onSyncPullFinished(listener: () => void): () => void {
  pullCatchupListeners.add(listener);
  return () => { pullCatchupListeners.delete(listener); };
}

export async function needsSyncReplay(scope: string): Promise<boolean> {
  return (await readState(scope))?.needsReplay === true;
}

async function recordLocalSyncStart(): Promise<void> {
  try {
    const record = await registerLocalDevice(inkDb.kv);
    updateDeviceRecord(record.deviceId, { status: 'syncing', pendingCount: await inkDb.syncOps.count() });
  } catch {
    // Device status is best effort.
  }
}

/** 把本轮同步结果回流到本机设备记录，供 SyncPanel 按分型原因展示。 */
async function recordLocalSyncOutcome(scope: string, outcome: { ok: boolean; error?: unknown }): Promise<void> {
  try {
    const record = await registerLocalDevice(inkDb.kv);
    if (outcome.ok) {
      const pendingCount = await inkDb.syncOps.count();
      updateDeviceRecord(record.deviceId, {
        pendingCount, status: 'idle', failureReason: null, retries: 0,
        ...(pendingCount ? {} : { lastSuccessAt: Date.now() }),
      });
      return;
    }
    const { code, label } = classifySyncFailure(outcome.error);
    let reason = label;
    if (code === 'queue_overflow') {
      const state = await readState(scope);
      if (state?.overflowCount) {
        reason = `${label} ${state.overflowCount} 条（自 cursor ${state.overflowFromCursor ?? 0}）`;
      }
    }
    updateDeviceRecord(record.deviceId, {
      pendingCount: await inkDb.syncOps.count(),
      status: code === 'conflict_409' ? 'conflict' : 'error',
      failureReason: reason,
      retries: record.retries + 1,
    });
  } catch {
    // 状态记录失败不阻断同步主流程。
  }
}

export function isWorkspaceSyncActive(db: InkOSDB): boolean {
  return activeSync?.db === db;
}

export async function syncWorkspace(
  config: SyncConfig, onShelfPulled?: () => void | Promise<void>,
  options: {
    signal?: AbortSignal;
    onProgress?: (progress: SyncProgress) => void;
    finishOpenWorkspace?: () => Promise<void>;
  } = {},
): Promise<{ cursor: number; changed: boolean }> {
  const scope = await scopeFor(config);
  const token = config.authToken?.trim();
  const { signal, onProgress } = options;
  while (activeSync) {
    if (activeSync.scope === scope && activeSync.token === token) return activeSync.promise;
    await activeSync.promise.catch(() => undefined);
  }
  const preview = new WorkspacePullPreview();
  const work = async () => {
    if (lockTimer) {
      clearTimeout(lockTimer);
      lockTimer = undefined;
    }
    signal?.throwIfAborted();
    await recordLocalSyncStart();
    onProgress?.({ stage: 'flush' });
    const { pruneAllWorkspaceSnapshots, syncWorkspaceDiskSnapshots } = await import('../store/timeMachine');
    await compactPendingSyncOps();
    await pruneAllWorkspaceSnapshots();
    const client = createSyncClient(config);
    const accountScope = config.accountId?.trim() ? scope : undefined;
    const legacyScope = accountScope && config.authToken?.trim() ? await scopeFor({ ...config, accountId: undefined }) : undefined;
    await seedEndpoint(scope, accountScope, legacyScope);
    const state = (await readState(scope))!;
    let bootstrapped;
    if (state.needsReplay) {
      bootstrapped = await replayFromServer(client, scope, preview, accountScope, signal, onProgress);
    } else if (state.cursor === 0 && !state.metadataBootstrapped) {
      bootstrapped = await bootstrapRemoteMetadata(client, scope, accountScope, signal);
    } else if (state.cursor > 0) {
      let window;
      try {
        window = await client.cursorWindow(signal);
      } catch (error) {
        if (!isMissingSyncEndpoint(error)) throw error;
      }
      if (!state.metadataBootstrapped || (window && (window.headCursor - state.cursor > LAGGING_BOOTSTRAP_CURSOR_GAP
        || state.cursor < window.oldestRetainedCursor || state.cursor > window.headCursor))) {
        bootstrapped = await bootstrapRemoteMetadata(client, scope, accountScope, signal, true);
      }
    }
    const result = bootstrapped ?? await pullRemoteChanges(client, scope, preview, accountScope, true, signal, onProgress);
    if (bootstrapped || result.changed) {
      preview.hasCommittedChanges = false;
      await onShelfPulled?.();
    }
    preview.finish();
    await processRemoteSessionHandoff();
    const pushed = await pushLocalChanges(config, client, scope, undefined, onProgress, signal);
    if (pushed) {
      const afterPush = await pullRemoteChanges(client, scope, preview, accountScope, false, signal, onProgress);
      result.cursor = afterPush.cursor;
      result.changed ||= afterPush.changed;
      if (afterPush.changed) {
        preview.hasCommittedChanges = false;
        await onShelfPulled?.();
      }
      preview.finish();
      await processRemoteSessionHandoff();
    }
    onProgress?.({ stage: 'snapshot' });
    await snapshotIfDue(config, client, scope, config.snapshotIntervalMinutes ?? 0, signal);
    await syncWorkspaceDiskSnapshots(config);
    await options.finishOpenWorkspace?.();
    signal?.throwIfAborted();
    await recordLocalSyncOutcome(scope, { ok: true });
    const pending = await inkDb.syncOps.count();
    onProgress?.({ stage: pending ? 'pending' : 'done', cursor: result.cursor });
    return result;
  };
  const lock = globalThis.navigator?.locks;
  let lockTimer: ReturnType<typeof setTimeout> | undefined;
  if (lock) lockTimer = setTimeout(() => { onProgress?.({ stage: 'lock' }); }, 5000);
  const lockWork = lock ? (signal ? lock.request('inkos-workspace-sync', { signal }, work) : lock.request('inkos-workspace-sync', work)) : work();
  const promise = Promise.resolve(lockWork)
    .catch(async (error: unknown) => {
      if (preview.hasCommittedChanges) await onShelfPulled?.();
      onProgress?.({ stage: signal?.aborted ? 'aborted' : 'failed' });
      await recordLocalSyncOutcome(scope, { ok: false, error });
      throw error;
    })
    .finally(() => {
      preview.finish();
      if (lockTimer) clearTimeout(lockTimer);
    })
    .finally(() => {
      activeSync = undefined;
      for (const listener of pullCatchupListeners) listener();
    });
  activeSync = { db: inkDb, scope, token, promise };
  return promise;
}

export async function listWorkspaceSnapshots(config: SyncConfig, docId: string): Promise<WorkspaceSnapshot[]> {
  return (await createSyncClient(config).listSnapshots<WorkspaceSnapshotState>(docId)).snapshots;
}

export async function saveWorkspaceSnapshot(config: SyncConfig, docId: string): Promise<WorkspaceSnapshot> {
  await assertWorkspaceSyncAccount(config);
  const state = await snapshotState(docId);
  if (!state) throw new Error('找不到要创建快照的文档');
  const client = createSyncClient(config);
  await uploadDocumentBlobs(config, client, [state.document]);
  return client.saveSnapshot(docId, { id: crypto.randomUUID(), createdAt: Date.now(), state });
}

export async function restoreWorkspaceSnapshot(
  config: SyncConfig, docId: string, snapshot: WorkspaceSnapshot,
): Promise<void> {
  const { document } = snapshot.state;
  if (!document || document.id !== docId) throw new Error('快照与当前文档不匹配');
  const documentOp = createSyncOperation('documents', docId, docId, document);
  await assertWorkspaceSyncAccount(config);
  const hash = sourceHash(document);
  if (hash) await downloadDocumentBlob(config, hash, undefined, { pdf: document.kind === 'pdf' });
  const scope = await scopeFor(config);
  await inkDb.transaction('rw', [...dataTables, ...syncTables], async () => {
    await assertAccountBinding(config.accountId?.trim() ? scope : undefined);
    const current = await inkDb.documents.get(docId);
    const allOps: SyncOperation[] = [documentOp];
    for (const collection of inkCollections) {
      const currentRows = await documentRows(collection, docId);
      let snapshotRows = collection === 'docRefs' || collection === 'pageFrames' ? snapshot.state[collection] ?? [] : snapshot.state[collection];
      if (!Array.isArray(snapshotRows) || snapshotRows.some((row) => documentIdForTarget(row.targetId) !== docId)) {
        throw new Error('快照批注的文档目标无效');
      }
      if (collection === 'clips') snapshotRows = await rehydrateSnapshotMedia(snapshot.state.clips, 'clips');
      if (collection === 'images') snapshotRows = await rehydrateSnapshotMedia(snapshot.state.images, 'images');
      const saved = new Set(snapshotRows.map(({ id }) => id));
      for (const row of currentRows) {
        if (!saved.has(row.id)) allOps.push(createSyncOperation(collection, docId, row.id));
      }
      for (const row of snapshotRows) allOps.push(createSyncOperation(collection, docId, row.id, row));
      if (collection === 'docRefs') {
        const cards = snapshot.state.docRefs ?? [];
        const deleted = currentRows.filter(({ id }) => !saved.has(id));
        const linkIds = [...deleted, ...cards].map(({ id }) => docRefLinkId(id));
        const links = await inkDb.spatialLinks.bulkGet(linkIds);
        for (const link of links.slice(0, deleted.length)) {
          if (link) allOps.push(createSyncOperation('spatialLinks', link.workspaceId, link.id));
        }
        for (const [index, card] of cards.entries()) {
          const workspaceId = links[deleted.length + index]?.workspaceId ?? document.parentWorkspaceId ?? docId;
          const link = createDocRefSpatialLink(workspaceId, card, docId);
          allOps.push(createSyncOperation('spatialLinks', workspaceId, link.id, link));
        }
      }
    }
    const versions = await inkDb.syncVersions.bulkGet(allOps.map((operation) => versionFor(scope, operation).key));
    const localRows: SyncOperation[] = [];
    const documentIds = [...new Set(allOps.map((operation) => operation.documentId))];
    await inkDb.syncOps.where('documentId').anyOf(documentIds).each((operation) => localRows.push(stripSyncOperationLegacyPayload(operation)));
    const local = groupOperations(localRows);
    for (const [index, operation] of allOps.entries()) {
      operation.timestamp = Math.max(operation.timestamp, (versions[index]?.timestamp ?? 0) + 1,
        (local.get(entityKey(operation))?.newest.timestamp ?? 0) + 1);
      await applyOperation(operation);
    }
    if (current) await inkDb.documents.update(docId, { syncState: 'unsynced', syncError: undefined });
    await putCoalescedSyncOps(allOps, inkDb.syncOps);
  });
}
