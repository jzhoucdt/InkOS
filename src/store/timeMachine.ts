import Dexie, { type Table } from 'dexie';
import { inkDb, type InkOSDB } from '../db/inkDb';
import { deferDuringWritingFreeze } from '../runtime/writingFreeze';
import { useCollabStore } from './collabStore';
import { createSyncClient, createSyncOperation, documentIdForTarget, SyncHttpError, type SyncConfig, type SyncOperation } from '../sync/syncClient';
import type {
  CanvasTargetId, InkDocument, SnapshotKind, SnapshotSummary, SpatialLink, Stroke,
  WorkspaceSnapshot, WorkspaceSnapshotEntry, WorkspaceSnapshotPayload,
} from '../types/ink';
import { flushLibrary, refreshLibrary } from './library';
import { useInkStore } from './useInkStore';
import { resolveCanvasTargetId, targetBelongsToWorkspace } from './workspaceModel';
import {
  cacheSnapshotMetadata, collectSnapshotMediaGarbage, decodeStoredWorkspaceSnapshot, dehydrateSnapshotPayload,
  encodeStoredWorkspaceSnapshot, extractSnapshotMediaHashes, persistSnapshotMediaBlobs, prepareDehydratedSnapshotPayload,
  readSnapshotMetadata, rehydrateSnapshotPayload, rehydrateWorkspaceSnapshot, scheduleSnapshotMediaGarbageCollection,
  snapshotContentHash, snapshotMetadata, snapshotMetaKey,
  type SnapshotMetadataRow,
} from './snapshotMedia';
import { putCoalescedSyncOps } from '../sync/pendingSyncOps';
import { cloudDocumentSources, isLocalOnlyDocument, isTrashedDocument } from '../sync/workspaceBlobReferences';
import { hasLegacyTranscriptionStrokeIds, stripLegacyTranscriptionStrokeIds } from '../engine/transcriptionFingerprint';
import { readTargetRows, readTargetStrokes, workspaceContentScope } from '../db/workspaceContent';

export const AUTO_SNAPSHOT_MAX_COUNT = 40;
export const MAX_AUTO_SNAPSHOTS = AUTO_SNAPSHOT_MAX_COUNT;
export const AUTO_SNAPSHOT_MIN_EDITS = 12;
export const AUTO_SNAPSHOT_MIN_INTERVAL_MS = 180_000;

type TargetEntity = { id: string; targetId: CanvasTargetId };
const historyTables = (db: InkOSDB = inkDb) => [db.workspaceSnapshots, db.kv];
const snapshotTables = (db: InkOSDB = inkDb) => [db.documents, db.strokes, db.notes, db.clips, db.images, db.docRefs, db.pageFrames,
  db.spatialLinks, ...historyTables(db)];
const deletionPrefix = 'snapshot-delete:';
const labels: Record<SnapshotKind, string> = { auto: '自动快照', manual: '手动快照', safety: '恢复前自动备份' };

function rootSnapshotFields(doc: Partial<InkDocument>) {
  const { workspace, paperOverride, scratchpadPaperOverride, virtualPages, hiddenPages, toolWheel, title } = doc;
  return { workspace, paperOverride, scratchpadPaperOverride, virtualPages, hiddenPages, toolWheel, title };
}

async function flushWorkspaceWrites(): Promise<void> {
  await Promise.all([flushLibrary(), useInkStore.getState().flushPersistence()]);
}

function snapshotCanvasTargets(document: Partial<InkDocument>): Set<CanvasTargetId> {
  return new Set(document.workspace?.resources.flatMap((resource) => {
    const target = resolveCanvasTargetId(resource);
    return target ? [target] : [];
  }));
}

async function rowsForWorkspace<T extends TargetEntity>(
  table: Table<T, string>, workspaceId: string, docIds: ReadonlySet<string>, canvasTargets: ReadonlySet<CanvasTargetId>,
): Promise<T[]> {
  const exact = [...canvasTargets, ...[...docIds].flatMap((id) => [`board:${id}`, `pdf-scratch-doc:${id}`])];
  const pages = [...docIds].flatMap((id) => [`pdf-page:${id}:`, `docx-page:${id}:`, `pdf-scratch-page:${id}:`]);
  return table.where('targetId').startsWithAnyOf(`workspace-canvas:${workspaceId}:`, ...pages)
    .or('targetId').anyOf(exact).filter(({ targetId }) =>
      canvasTargets.has(targetId) || targetBelongsToWorkspace(targetId, workspaceId, docIds)).toArray();
}

function groupByTarget<T extends TargetEntity>(rows: readonly T[]): Record<string, T[]> {
  const groups: Record<string, T[]> = {};
  for (const row of rows) (groups[row.targetId] ??= []).push(row);
  return groups;
}

async function workspacePayload(root: InkDocument, exactLiveRows = false, db: InkOSDB = inkDb): Promise<WorkspaceSnapshotPayload> {
  const childDocs = (await db.documents.where('parentWorkspaceId').equals(root.id).toArray())
    .filter(({ id }) => id !== root.id);
  const docIds = new Set([root.id, ...childDocs.map(({ id }) => id)]);
  const canvasTargets = snapshotCanvasTargets(root);
  const contentScope = workspaceContentScope(root.id, [root, ...childDocs], root);
  const [strokes, notes, clips, images, docRefs, pageFrames, spatialLinks] = await Promise.all([
    exactLiveRows ? readTargetRows(db.strokes, contentScope) : readTargetStrokes(db, contentScope),
    rowsForWorkspace(db.notes, root.id, docIds, canvasTargets),
    rowsForWorkspace(db.clips, root.id, docIds, canvasTargets), rowsForWorkspace(db.images, root.id, docIds, canvasTargets),
    rowsForWorkspace(db.docRefs, root.id, docIds, canvasTargets),
    rowsForWorkspace(db.pageFrames, root.id, docIds, canvasTargets),
    db.spatialLinks.where('workspaceId').equals(root.id).toArray(),
  ]);
  return {
    rootDoc: { id: root.id, ...rootSnapshotFields(root) }, childDocs,
    strokesByTarget: groupByTarget(strokes), notesByTarget: groupByTarget(notes),
    clipsByTarget: groupByTarget(clips), imagesByTarget: groupByTarget(images), docRefsByTarget: groupByTarget(docRefs),
    pageFramesByTarget: groupByTarget(pageFrames), spatialLinks,
  };
}

function summarize(payload: WorkspaceSnapshotPayload, previous?: SnapshotSummary): SnapshotSummary {
  const count = (items: Record<string, readonly TargetEntity[]>) => Object.values(items).reduce((total, rows) => total + rows.length, 0);
  const totalStrokes = count(payload.strokesByTarget);
  const totalNotes = count(payload.notesByTarget);
  const totalClips = count(payload.clipsByTarget);
  const totalDocRefs = count(payload.docRefsByTarget ?? {});
  const docRefsDelta = totalDocRefs - (previous?.totalDocRefs ?? 0);
  const totalPageFrames = count(payload.pageFramesByTarget ?? {});
  const pageFramesDelta = totalPageFrames - (previous?.totalPageFrames ?? 0);
  const totalLinks = payload.spatialLinks.length;
  return {
    strokesDelta: totalStrokes - (previous?.totalStrokes ?? 0), notesDelta: totalNotes - (previous?.totalNotes ?? 0),
    clipsDelta: totalClips - (previous?.totalClips ?? 0), linksDelta: totalLinks - (previous?.totalLinks ?? 0),
    totalStrokes, totalNotes, totalClips, totalLinks,
    ...(totalDocRefs || docRefsDelta ? { docRefsDelta, totalDocRefs } : {}),
    ...(totalPageFrames || pageFramesDelta ? { pageFramesDelta, totalPageFrames } : {}),
  };
}

function newestFirst(a: { createdAt: number; id: string }, b: { createdAt: number; id: string }): number {
  return b.createdAt - a.createdAt || b.id.localeCompare(a.id);
}

function stripSnapshotPayload(payload: WorkspaceSnapshotPayload): WorkspaceSnapshotPayload {
  let changed = false;
  const stripGroups = (groups: Record<string, Stroke[]>) => Object.fromEntries(Object.entries(groups).map(([targetId, rows]) => {
    const next = rows.map((row) => {
      if (!hasLegacyTranscriptionStrokeIds(row)) return row;
      changed = true;
      return stripLegacyTranscriptionStrokeIds(row);
    });
    return [targetId, next];
  }));
  const strokesByTarget = stripGroups(payload.strokesByTarget);
  return changed ? { ...payload, strokesByTarget } : payload;
}

async function readWorkspaceSnapshotMetadata(workspaceId: string, db: InkOSDB = inkDb): Promise<SnapshotMetadataRow[]> {
  const ids = await db.workspaceSnapshots.where('workspaceId').equals(workspaceId).primaryKeys();
  const snapshots = await readSnapshotMetadata(ids as string[], db);
  snapshots.sort(newestFirst);
  return snapshots;
}

async function readWorkspaceSnapshots(workspaceId: string, db: InkOSDB = inkDb): Promise<WorkspaceSnapshotEntry[]> {
  return (await readWorkspaceSnapshotMetadata(workspaceId, db)) as WorkspaceSnapshotEntry[];
}

function excessSnapshotIds(snapshots: readonly { id: string; kind: SnapshotKind; createdAt: number }[]): string[] {
  return snapshots.filter(({ kind }) => kind !== 'manual').sort(newestFirst)
    .slice(AUTO_SNAPSHOT_MAX_COUNT).map(({ id }) => id);
}

async function pruneSnapshotIds(ids: string[], db: InkOSDB = inkDb): Promise<void> {
  if (!ids.length) return;
  const snapshots = await readSnapshotMetadata(ids, db);
  await db.workspaceSnapshots.bulkDelete(ids);
  const tombstones = snapshots.filter(({ kind }) => kind !== 'auto')
    .map(({ id, workspaceId }) => ({ key: deletionPrefix + id, value: workspaceId }));
  if (tombstones.length) await db.kv.bulkPut(tombstones);
  await db.kv.bulkDelete(ids.map(snapshotMetaKey));
}

export async function pruneWorkspaceSnapshots(workspaceId: string): Promise<void> {
  const pruned = await inkDb.transaction('rw', historyTables(), async () => {
    const ids = excessSnapshotIds(await readWorkspaceSnapshots(workspaceId));
    await pruneSnapshotIds(ids);
    return ids.length > 0;
  });
  if (pruned) await collectSnapshotMediaGarbage();
}

export async function pruneAllWorkspaceSnapshots(): Promise<void> {
  const pruned = await inkDb.transaction('rw', historyTables(), async () => {
    // Use plain-key-range index counts (IDBObjectStore.count / IDBIndex.count)
    // instead of `.notEqual('manual').count()`, which Dexie executes via a full
    // value cursor that would deserialize gigabytes of snapshot payloads.
    const [totalCount, manualCount] = await Promise.all([
      inkDb.workspaceSnapshots.count(),
      inkDb.workspaceSnapshots.where('kind').equals('manual').count(),
    ]);
    const nonManualCount = totalCount - manualCount;
    if (nonManualCount <= AUTO_SNAPSHOT_MAX_COUNT) return false;
    const ids = await inkDb.workspaceSnapshots.toCollection().primaryKeys();
    const all = await readSnapshotMetadata(ids as string[]);
    const grouped = new Map<string, SnapshotMetadataRow[]>();
    for (const metadata of all) {
      if (metadata.kind === 'manual') continue;
      const group = grouped.get(metadata.workspaceId);
      if (group) group.push(metadata);
      else grouped.set(metadata.workspaceId, [metadata]);
    }
    const idsToPrune = [...grouped.values()].flatMap(excessSnapshotIds);
    await pruneSnapshotIds(idsToPrune);
    return idsToPrune.length > 0;
  });
  if (pruned) await collectSnapshotMediaGarbage();
}

export async function listWorkspaceSnapshots(workspaceId: string): Promise<WorkspaceSnapshotEntry[]> {
  const result = await inkDb.transaction('rw', historyTables(), async () => {
    const snapshots = await readWorkspaceSnapshots(workspaceId);
    const pruned = new Set(excessSnapshotIds(snapshots));
    await pruneSnapshotIds([...pruned]);
    return { snapshots: snapshots.filter(({ id }) => !pruned.has(id)), pruned: pruned.size > 0 };
  });
  if (result.pruned) await collectSnapshotMediaGarbage();
  return result.snapshots;
}

async function saveSnapshot(workspaceId: string, kind: SnapshotKind, payload: WorkspaceSnapshotPayload, label = labels[kind]): Promise<WorkspaceSnapshot> {
  const existing = await readWorkspaceSnapshots(workspaceId);
  const dehydratedPayload = await dehydrateSnapshotPayload(stripSnapshotPayload(payload));
  const serializedPayload = JSON.stringify(dehydratedPayload);
  const contentHash = kind === 'auto' ? await snapshotContentHash(serializedPayload) : undefined;
  if (kind === 'auto' && existing[0]) {
    const latestMetadata = await readSnapshotMetadata([existing[0].id]);
    let latestHash = latestMetadata[0]?.contentHash;
    if (!latestHash) {
      const latest = await inkDb.workspaceSnapshots.get(existing[0].id);
      if (latest && !latest.cloudOnly) {
        const decoded = await decodeStoredWorkspaceSnapshot(latest);
        latestHash = await snapshotContentHash(JSON.stringify(decoded.payload));
        await cacheSnapshotMetadata({ ...snapshotMetadata(latest), mediaHashes: extractSnapshotMediaHashes(decoded.payload), contentHash: latestHash });
      }
    }
    if (contentHash && latestHash === contentHash) return await loadWorkspaceSnapshot(existing[0]);
  }
  const snapshot: WorkspaceSnapshot = {
    id: crypto.randomUUID(), workspaceId, kind, label,
    createdAt: Math.max(Date.now(), (existing[0]?.createdAt ?? -1) + 1),
    summary: summarize(payload, existing[0]?.summary), payload: dehydratedPayload,
  };
  const stored = await encodeStoredWorkspaceSnapshot(snapshot, serializedPayload);
  await inkDb.workspaceSnapshots.add(stored);
  await cacheSnapshotMetadata({ ...snapshotMetadata(stored), mediaHashes: extractSnapshotMediaHashes(dehydratedPayload), contentHash });
  await pruneSnapshotIds(excessSnapshotIds([snapshot, ...existing]));
  return snapshot;
}

async function getRoot(workspaceId: string, db: InkOSDB = inkDb): Promise<InkDocument> {
  const root = await db.documents.get(workspaceId);
  if (!root || root.parentWorkspaceId) throw new Error('工作区不存在');
  return root;
}

class SnapshotDatabaseSwitchedError extends Error {
  constructor() {
    super('快照保存期间工作区数据库已切换');
    this.name = 'SnapshotDatabaseSwitchedError';
  }
}

function assertActiveSnapshotDb(db: InkOSDB): void {
  if (db !== inkDb) throw new SnapshotDatabaseSwitchedError();
}

async function resolveSnapshotContentHashOffLock(entry: SnapshotMetadataRow, db: InkOSDB): Promise<string | undefined> {
  if (entry.contentHash) return entry.contentHash;
  assertActiveSnapshotDb(db);
  const stored = await db.workspaceSnapshots.get(entry.id);
  if (!stored || stored.cloudOnly) return undefined;
  const decoded = await decodeStoredWorkspaceSnapshot(stored);
  const latestHash = await snapshotContentHash(JSON.stringify(decoded.payload));
  assertActiveSnapshotDb(db);
  await cacheSnapshotMetadata(
    { ...snapshotMetadata(stored), mediaHashes: extractSnapshotMediaHashes(decoded.payload), contentHash: latestHash },
    db,
  );
  return latestHash;
}

type PreparedCommitOutcome =
  | { status: 'committed'; snapshot: WorkspaceSnapshot }
  | { status: 'duplicate'; snapshot: SnapshotMetadataRow }
  | { status: 'throttled'; nextCheckAt: number };

async function encodeAndCommitSnapshot(
  db: InkOSDB,
  workspaceId: string,
  kind: SnapshotKind,
  payload: WorkspaceSnapshotPayload,
  initialExisting: readonly SnapshotMetadataRow[],
  label = labels[kind],
  minIntervalMs?: number,
): Promise<PreparedCommitOutcome> {
  assertActiveSnapshotDb(db);
  const stripped = stripSnapshotPayload(payload);
  const { payload: dehydratedPayload, mediaBlobs } = await prepareDehydratedSnapshotPayload(stripped);
  const serializedPayload = JSON.stringify(dehydratedPayload);
  const mediaHashes = extractSnapshotMediaHashes(dehydratedPayload);
  const contentHash = kind === 'auto' ? await snapshotContentHash(serializedPayload) : undefined;
  const checkedLatestIds = new Set<string>();

  if (kind === 'auto' && contentHash && initialExisting[0]) {
    const latestHash = await resolveSnapshotContentHashOffLock(initialExisting[0], db);
    checkedLatestIds.add(initialExisting[0].id);
    if (latestHash === contentHash) {
      assertActiveSnapshotDb(db);
      return { status: 'duplicate', snapshot: initialExisting[0] };
    }
  }

  assertActiveSnapshotDb(db);
  const draftSnapshot: WorkspaceSnapshot = {
    id: crypto.randomUUID(),
    workspaceId,
    kind,
    label,
    createdAt: Math.max(Date.now(), (initialExisting[0]?.createdAt ?? -1) + 1),
    summary: summarize(payload, initialExisting[0]?.summary),
    payload: dehydratedPayload,
  };
  const encodedDraft = await encodeStoredWorkspaceSnapshot(draftSnapshot, serializedPayload);

  for (;;) {
    assertActiveSnapshotDb(db);
    const outcome = await db.transaction('rw', historyTables(db), async (): Promise<
      PreparedCommitOutcome | { status: 'needs-latest-hash'; latest: SnapshotMetadataRow }
    > => {
      assertActiveSnapshotDb(db);
      const currentExisting = await readWorkspaceSnapshotMetadata(workspaceId, db);
      const latest = currentExisting[0];
      if (minIntervalMs !== undefined && latest && Date.now() - latest.createdAt < minIntervalMs) {
        return { status: 'throttled', nextCheckAt: latest.createdAt + minIntervalMs };
      }
      if (kind === 'auto' && contentHash && latest) {
        if (latest.contentHash === contentHash) {
          return { status: 'duplicate', snapshot: latest };
        }
        if (!latest.contentHash && !checkedLatestIds.has(latest.id)) {
          return { status: 'needs-latest-hash', latest };
        }
      }
      const createdAt = Math.max(Date.now(), (latest?.createdAt ?? -1) + 1);
      const summary = summarize(payload, latest?.summary);
      const finalSnapshot: WorkspaceSnapshot = { ...draftSnapshot, createdAt, summary };
      const finalStored = 'payloadGzip' in encodedDraft
        ? { ...encodedDraft, createdAt, summary }
        : finalSnapshot;
      await persistSnapshotMediaBlobs(mediaBlobs, db);
      await db.workspaceSnapshots.add(finalStored);
      await cacheSnapshotMetadata({ ...snapshotMetadata(finalStored), mediaHashes, contentHash }, db);
      await pruneSnapshotIds(excessSnapshotIds([finalSnapshot, ...currentExisting]), db);
      return { status: 'committed', snapshot: finalSnapshot };
    });

    if (outcome.status === 'needs-latest-hash') {
      const latestHash = await resolveSnapshotContentHashOffLock(outcome.latest, db);
      checkedLatestIds.add(outcome.latest.id);
      if (latestHash === contentHash) {
        assertActiveSnapshotDb(db);
        return { status: 'duplicate', snapshot: outcome.latest };
      }
      continue;
    }
    return outcome;
  }
}

export async function captureWorkspaceSnapshot(workspaceId: string, kind: SnapshotKind, label?: string): Promise<WorkspaceSnapshot> {
  await flushWorkspaceWrites();
  const db = inkDb;
  const { payload, existing } = await db.transaction('r', snapshotTables(db), async () => {
    const root = await getRoot(workspaceId, db);
    const [workspaceData, snapshots] = await Promise.all([
      workspacePayload(root, false, db),
      readWorkspaceSnapshotMetadata(workspaceId, db),
    ]);
    return { payload: workspaceData, existing: snapshots };
  });
  const outcome = await encodeAndCommitSnapshot(db, workspaceId, kind, payload, existing, label);
  const snapshot = outcome.status === 'committed'
    ? outcome.snapshot
    : await loadWorkspaceSnapshot((outcome as { status: 'duplicate'; snapshot: SnapshotMetadataRow }).snapshot as WorkspaceSnapshotEntry);
  if (db === inkDb) {
    scheduleSnapshotMediaGarbageCollection(db);
    if (kind !== 'auto') scheduleWorkspaceDiskSnapshotSync(workspaceId);
  }
  return snapshot;
}

export async function removeWorkspaceSnapshotRows(snapshots: readonly WorkspaceSnapshotEntry[]): Promise<void> {
  if (!snapshots.length) return;
  await inkDb.workspaceSnapshots.bulkDelete(snapshots.map(({ id }) => id));
  await inkDb.kv.bulkDelete(snapshots.map(({ id }) => snapshotMetaKey(id)));
  await inkDb.kv.bulkPut(snapshots.filter(({ kind }) => kind !== 'auto')
    .map(({ id, workspaceId }) => ({ key: deletionPrefix + id, value: workspaceId })));
  if (!Dexie.currentTransaction) await collectSnapshotMediaGarbage();
}

export async function removeWorkspaceSnapshotIds(ids: readonly string[]): Promise<void> {
  if (!ids.length) return;
  const autoIds = new Set((await inkDb.workspaceSnapshots.where('kind').equals('auto').primaryKeys()) as string[]);
  const nonAutoIds = ids.filter((id) => !autoIds.has(id));
  const nonAutoMeta = nonAutoIds.length ? await readSnapshotMetadata(nonAutoIds) : [];
  await inkDb.workspaceSnapshots.bulkDelete([...ids]);
  await inkDb.kv.bulkDelete(ids.map(snapshotMetaKey));
  if (nonAutoMeta.length) {
    await inkDb.kv.bulkPut(nonAutoMeta.filter(({ kind }) => kind !== 'auto')
      .map(({ id, workspaceId }) => ({ key: deletionPrefix + id, value: workspaceId })));
  }
  if (!Dexie.currentTransaction) await collectSnapshotMediaGarbage();
}

export async function deleteWorkspaceSnapshot(snapshotId: string): Promise<void> {
  const deleted = await inkDb.transaction('rw', historyTables(), async () => {
    const snapshot = await inkDb.workspaceSnapshots.get(snapshotId);
    if (snapshot) await removeWorkspaceSnapshotRows([snapshot]);
    return snapshot && { id: snapshot.id, workspaceId: snapshot.workspaceId, kind: snapshot.kind };
  });
  if (deleted) await collectSnapshotMediaGarbage();
  if (deleted && deleted.kind !== 'auto') scheduleWorkspaceDiskSnapshotSync(deleted.workspaceId);
}

function activeDiskSnapshotConfig(): SyncConfig | undefined {
  const { syncEnabled, serverUrl, authToken, accountId } = useInkStore.getState().workspaceSettings;
  if (useCollabStore.getState().mode === 'guest' || !syncEnabled || !serverUrl.trim() || !authToken.trim()) return;
  return { serverUrl, authToken, accountId };
}

export function scheduleWorkspaceDiskSnapshotSync(workspaceId?: string): void {
  const config = activeDiskSnapshotConfig();
  if (config) void syncWorkspaceDiskSnapshots(config, workspaceId);
}

async function syncDiskSnapshots(config: SyncConfig, workspaceId?: string): Promise<void> {
  const { assertWorkspaceSyncAccount } = await import('../sync/workspaceSync');
  await assertWorkspaceSyncAccount(config);
  const client = createSyncClient(config);
  const db = inkDb;
  const { snapshots: remote } = await client.listDiskSnapshots(workspaceId);
  if (db !== inkDb || !Array.isArray(remote)) return;
  const deleted = await db.kv.where('key').startsWith(deletionPrefix).toArray();
  const pending = deleted.filter(({ value }) => typeof value === 'string' && (!workspaceId || workspaceId === value));
  const remoteIds = new Set(remote.map(({ id }) => id));
  const deletedIds = new Set(deleted.map(({ key }) => key.slice(deletionPrefix.length)));
  let snapshotsChanged = false;
  const localIds = new Set((await (workspaceId
    ? db.workspaceSnapshots.where('workspaceId').equals(workspaceId)
    : db.workspaceSnapshots.toCollection()).primaryKeys()) as string[]);
  await db.transaction('rw', historyTables(), async () => {
    for (const metadata of remote) {
      if (metadata.kind === 'auto' || (workspaceId && metadata.workspaceId !== workspaceId) || deletedIds.has(metadata.id)
        || await db.kv.get(deletionPrefix + metadata.id)) continue;
      const cachedMetadata = snapshotMetadata({ ...metadata, storageSource: 'cloud', cloudOnly: localIds.has(metadata.id) ? undefined : true });
      await db.kv.put({ key: snapshotMetaKey(metadata.id), value: cachedMetadata });
      if (!localIds.has(metadata.id)) {
        await db.workspaceSnapshots.put({ ...metadata, storageSource: 'cloud', cloudOnly: true });
        snapshotsChanged = true;
      }
    }
  });
  if (snapshotsChanged) {
    if (workspaceId) await pruneWorkspaceSnapshots(workspaceId);
    else await pruneAllWorkspaceSnapshots();
  }
  for (const { key, value } of pending) {
    try {
      await client.deleteDiskSnapshot(key.slice(deletionPrefix.length), value as string);
      await db.kv.delete(key);
      snapshotsChanged = true;
    } catch (error) {
      if (error instanceof SyncHttpError && error.status === 404) await db.kv.delete(key);
    }
  }
  // Remote IDs already have a lightweight metadata record above, and `auto`
  // snapshots are local-only. Filter both out via index-only primary keys so
  // legacy 300 MB auto-snapshots are never deserialized during cloud sync.
  const autoIds = new Set((await db.workspaceSnapshots.where('kind').equals('auto').primaryKeys()) as string[]);
  const localMetadata = await readSnapshotMetadata([...localIds].filter((id) => !remoteIds.has(id) && !autoIds.has(id)));
  for (const metadata of localMetadata) {
    if (await isLocalOnlyDocument(metadata.workspaceId) || await isTrashedDocument(metadata.workspaceId)) continue;
    if (metadata.kind === 'auto' || metadata.cloudOnly || remoteIds.has(metadata.id) || deletedIds.has(metadata.id)) continue;
    const stored = await db.workspaceSnapshots.get(metadata.id);
    if (!stored || stored.cloudOnly) continue;
    const dehydrated = await db.transaction('rw', historyTables(), async () => {
      const current = await db.workspaceSnapshots.get(stored.id);
      if (!current || current.cloudOnly || current.kind === 'auto') return;
      const decoded = await decodeStoredWorkspaceSnapshot(current);
      const payload = await dehydrateSnapshotPayload(decoded.payload);
      const next = { ...decoded, payload: stripSnapshotPayload(payload) };
      const encoded = await encodeStoredWorkspaceSnapshot(next, JSON.stringify(next.payload));
      await db.workspaceSnapshots.put(encoded);
      await db.kv.put({ key: snapshotMetaKey(next.id), value: { ...snapshotMetadata(encoded),
        mediaHashes: extractSnapshotMediaHashes(next.payload) } });
      return { ...next, kind: current.kind };
    });
    if (!dehydrated || await isTrashedDocument(metadata.workspaceId)) continue;
    try {
      const { id, workspaceId, kind, label, createdAt, summary, payload } = dehydrated;
      const metadata = await client.createDiskSnapshot({ id, workspaceId, kind, label, createdAt, summary,
        payload: { ...payload, rootDoc: cloudDocumentSources(payload.rootDoc), childDocs: payload.childDocs.map(cloudDocumentSources) } });
      await db.transaction('rw', historyTables(), async () => {
        const current = await db.workspaceSnapshots.get(id);
        if (current && !current.cloudOnly) {
          const decoded = await decodeStoredWorkspaceSnapshot(current);
          const next = { ...decoded, ...metadata, summary: metadata.summary ?? current.summary, storageSource: 'cloud' as const };
          const encoded = await encodeStoredWorkspaceSnapshot(next, JSON.stringify(next.payload));
          await db.workspaceSnapshots.put(encoded);
          await db.kv.put({ key: snapshotMetaKey(id), value: { ...snapshotMetadata(encoded),
            mediaHashes: extractSnapshotMediaHashes(next.payload) } });
        }
      });
    } catch {
      // Keep the local payload for the next sync attempt.
    }
  }
  const state = useInkStore.getState();
  if (state.timeMachineOpen && state.activeTabId && (!workspaceId || state.activeTabId === workspaceId)) {
    await state.refreshWorkspaceSnapshots(state.activeTabId);
  }
}

let diskSnapshotSync = Promise.resolve();

export function syncWorkspaceDiskSnapshots(config: SyncConfig, workspaceId?: string): Promise<void> {
  diskSnapshotSync = diskSnapshotSync.then(async () => {
    try {
      await syncDiskSnapshots(config, workspaceId);
    } catch {
      // The local Time Machine remains available with offline or older servers.
    }
  });
  return diskSnapshotSync;
}

export async function loadWorkspaceSnapshot(snapshot: WorkspaceSnapshotEntry): Promise<WorkspaceSnapshot> {
  const stored = await inkDb.workspaceSnapshots.get(snapshot.id);
  if (stored && !stored.cloudOnly) {
    const decoded = await decodeStoredWorkspaceSnapshot(stored);
    const payload = stripSnapshotPayload(decoded.payload);
    return payload === decoded.payload ? decoded : { ...decoded, payload };
  }
  const config = activeDiskSnapshotConfig();
  if (!config) throw new Error('此快照存储在云端，请连接云端后重试');
  const { assertWorkspaceSyncAccount } = await import('../sync/workspaceSync');
  await assertWorkspaceSyncAccount(config);
  const remote = await createSyncClient(config).getDiskSnapshot(snapshot.id, snapshot.workspaceId);
  if (remote.id !== snapshot.id || remote.workspaceId !== snapshot.workspaceId || !remote.payload) throw new Error('云端快照与当前工作区不匹配');
  return inkDb.transaction('rw', snapshotTables(), async () => {
    const current = await inkDb.workspaceSnapshots.get(snapshot.id);
    if (!current) throw new Error('快照已删除');
    if (!current.cloudOnly) return decodeStoredWorkspaceSnapshot(current);
    const hydrated = stripSnapshotPayload(await rehydrateSnapshotPayload(remote.payload));
    const cached: WorkspaceSnapshot = { ...remote, summary: remote.summary ?? summarize(remote.payload),
      storageSource: 'cloud', payload: await dehydrateSnapshotPayload(hydrated) };
    const encoded = await encodeStoredWorkspaceSnapshot(cached, JSON.stringify(cached.payload));
    await inkDb.workspaceSnapshots.put(encoded);
    await inkDb.kv.put({ key: snapshotMetaKey(cached.id), value: { ...snapshotMetadata(encoded),
      mediaHashes: extractSnapshotMediaHashes(cached.payload) } });
    return cached;
  });
}

export async function previewWorkspaceSnapshot(snapshot: WorkspaceSnapshotEntry): Promise<WorkspaceSnapshot> {
  return rehydrateWorkspaceSnapshot(await loadWorkspaceSnapshot(snapshot));
}

type Entity = { id: string };

function sameEntityValue(first: unknown, second: unknown): boolean {
  if (Object.is(first, second)) return true;
  if (Array.isArray(first) || Array.isArray(second)) {
    return Array.isArray(first) && Array.isArray(second) && first.length === second.length
      && first.every((value, index) => sameEntityValue(value, second[index]));
  }
  if (!first || !second || typeof first !== 'object' || typeof second !== 'object') return false;
  // Snapshot rows use plain records, arrays and primitives.
  const firstFields = first as Record<string, unknown>;
  const secondFields = second as Record<string, unknown>;
  const keys = new Set([...Object.keys(firstFields), ...Object.keys(secondFields)]);
  return [...keys].every((key) => sameEntityValue(firstFields[key], secondFields[key]));
}

export function planEntityRestore<T extends Entity>(liveRows: readonly T[], savedRows: readonly T[]): { puts: T[]; deletes: T[] } {
  const live = new Map(liveRows.map((row) => [row.id, row]));
  const saved = new Map(savedRows.map((row) => [row.id, row]));
  return {
    puts: [...saved.values()].filter((row) => !sameEntityValue(live.get(row.id), row)),
    deletes: [...live.values()].filter(({ id }) => !saved.has(id)),
  };
}

export type RestoreCollection = 'documents' | 'strokes' | 'notes' | 'clips' | 'images' | 'docRefs' | 'pageFrames' | 'spatialLinks';
export type RestoreProgress = { collection: RestoreCollection; processed: number; total: number };
type RestoreOptions = { signal?: AbortSignal; onProgress?: (progress: RestoreProgress) => void };

export class SnapshotRestoreError extends Error {
  constructor(cause: unknown, readonly rollback: 'restored' | 'failed', aborted: boolean, readonly rollbackProblem?: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = aborted ? 'AbortError' : 'SnapshotRestoreError';
  }
}

export class SnapshotRestoreRefreshError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'SnapshotRestoreRefreshError';
  }
}

const RESTORE_BATCH_SIZE = 100;
const activeRestores = new WeakSet<InkOSDB>();

type RestoreBatch = {
  count: number;
  write(signal?: AbortSignal): Promise<void>;
  verify(): Promise<void>;
  compensate(): Promise<boolean>;
  syncOperations(): SyncOperation[];
};

type RestoreChange<T extends Entity> = { id: string } & (
  { kind: 'delete'; before: T; after?: never } | { kind: 'put'; before?: T; after: T }
);

function planCollectionRestore<T extends Entity>(
  collection: RestoreCollection, table: Table<T, string>, live: readonly T[], saved: readonly T[],
  operation: (row: T, deleted?: boolean) => SyncOperation, preparePut: (row: T) => T = (row) => row,
) {
  const { puts, deletes } = planEntityRestore(live, saved);
  const originals = new Map(live.map((row) => [row.id, row]));
  const changes: RestoreChange<T>[] = [
    ...deletes.map((row) => ({ id: row.id, kind: 'delete' as const, before: row })),
    ...puts.map((row) => ({ id: row.id, kind: 'put' as const, before: originals.get(row.id), after: preparePut(row) })),
  ];
  const batches: RestoreBatch[] = [];
  for (let offset = 0; offset < changes.length; offset += RESTORE_BATCH_SIZE) {
    const batch = changes.slice(offset, offset + RESTORE_BATCH_SIZE);
    const ids = batch.map(({ id }) => id);
    async function apply(rows: RestoreChange<T>[], to: 'before' | 'after') {
      const deletes = rows.filter((change) => !change[to]).map(({ id }) => id);
      const puts = rows.flatMap((change) => change[to] ?? []);
      if (deletes.length) await table.bulkDelete(deletes);
      if (puts.length) await table.bulkPut(puts);
    }
    batches.push({
      count: batch.length,
      write: (signal) => table.db.transaction('rw', table, async () => {
        signal?.throwIfAborted();
        const current = await table.bulkGet(ids);
        if (current.some((row, index) => row && !batch[index].before)) throw new Error('快照记录与当前工作区之外的数据冲突');
        if (current.some((row, index) => !sameEntityValue(row, batch[index].before))) throw new Error('恢复期间数据发生变化');
        await apply(batch, 'after');
        signal?.throwIfAborted();
      }),
      verify: async () => {
        const current = await table.bulkGet(ids);
        if (current.some((row, index) => !sameEntityValue(row, batch[index].after))) throw new Error('恢复期间数据发生变化');
      },
      compensate: async () => {
        const current = await table.bulkGet(ids);
        // Keep edits made by another window after the batch committed.
        const restorable = batch.filter(({ after }, index) => sameEntityValue(current[index], after));
        await apply(restorable, 'before');
        return restorable.length === batch.length;
      },
      syncOperations: () => batch.map((change) => change.kind === 'put' ? operation(change.after) : operation(change.before, true)),
    });
  }
  return { collection, table, total: changes.length, batches };
}

async function refreshRestoredWorkspace(workspaceId: string, restoreToolWheel: boolean): Promise<void> {
  await Promise.all([refreshLibrary(), useInkStore.getState().refreshContent()]);
  const state = useInkStore.getState();
  if (restoreToolWheel && state.activeTabId === workspaceId) {
    const wheel = state.documents.find(({ id }) => id === workspaceId)?.toolWheel;
    if (wheel) state.loadWorkspaceToolWheel(wheel);
  }
  await state.refreshWorkspaceSnapshots(workspaceId);
}

async function restoreSnapshotInBatches(
  db: InkOSDB, workspaceId: string, snapshotId: string, scope: 'workspace' | 'page', pageTargetId: CanvasTargetId | undefined,
  { signal, onProgress }: RestoreOptions,
): Promise<{ safetySnapshot: WorkspaceSnapshot }> {
  function checkRestoreActive() {
    signal?.throwIfAborted();
    if (db !== inkDb) throw new Error('恢复期间工作区数据库已切换');
  }

  checkRestoreActive();
  await flushWorkspaceWrites();
  checkRestoreActive();
  const requestedStored = await db.workspaceSnapshots.get(snapshotId);
  if (!requestedStored || requestedStored.workspaceId !== workspaceId) throw new Error('工作区快照不存在');
  const requested = requestedStored.cloudOnly ? requestedStored : await decodeStoredWorkspaceSnapshot(requestedStored);
  checkRestoreActive();
  if (requested.cloudOnly) await loadWorkspaceSnapshot(requested);
  checkRestoreActive();
  const { safetySnapshot, plans } = await db.transaction('rw', snapshotTables(), async () => {
    checkRestoreActive();
    const [stored, root] = await Promise.all([db.workspaceSnapshots.get(snapshotId), getRoot(workspaceId)]);
    const snapshot = stored && !stored.cloudOnly ? await decodeStoredWorkspaceSnapshot(stored) : stored;
    if (!snapshot || snapshot.cloudOnly || snapshot.workspaceId !== workspaceId) throw new Error('工作区快照不存在');
    checkRestoreActive();
    const live = await workspacePayload(root, true);
    checkRestoreActive();
    const saved = stripSnapshotPayload(await rehydrateSnapshotPayload(snapshot.payload));
    const restoredChildren = [...new Map(saved.childDocs.map((row) => [row.id, row])).values()]
      .filter(({ parentWorkspaceId, id }) => parentWorkspaceId === workspaceId && id !== workspaceId);
    const liveIds = new Set([workspaceId, ...live.childDocs.map(({ id }) => id)]);
    const savedIds = new Set([workspaceId, ...restoredChildren.map(({ id }) => id)]);
    const liveCanvasTargets = snapshotCanvasTargets(live.rootDoc);
    const savedCanvasTargets = snapshotCanvasTargets(saved.rootDoc);
    if (scope === 'page' && (!pageTargetId ||
      (!liveCanvasTargets.has(pageTargetId) && !targetBelongsToWorkspace(pageTargetId, workspaceId, liveIds)))) {
      throw new Error('页面不属于此工作区');
    }
    checkRestoreActive();
    const safety = await saveSnapshot(workspaceId, 'safety', live);
    const timestamp = [...live.childDocs, ...restoredChildren].reduce((latest, doc) => Math.max(latest, doc.updatedAt + 1),
      Math.max(Date.now(), root.updatedAt + 1));
    const restoredRoot = { ...root, ...rootSnapshotFields(saved.rootDoc), title: saved.rootDoc.title ?? root.title };

    const scopedRows = <T extends TargetEntity>(groups: Record<string, T[]>, ids: ReadonlySet<string>, targets: ReadonlySet<CanvasTargetId>) => {
      const finalRows = new Map(Object.values(groups).flat().map((row) => [row.id, row]));
      return [...finalRows.values()].filter(({ targetId }) => scope === 'page' ? targetId === pageTargetId
        : targets.has(targetId) || targetBelongsToWorkspace(targetId, workspaceId, ids));
    };
    const scopedLinks = (links: readonly SpatialLink[]) => [...new Map(links.map((row) => [row.id, row])).values()]
      .filter((link) => link.workspaceId === workspaceId
        && (scope === 'workspace' || link.from.targetId === pageTargetId || link.to.targetId === pageTargetId));
    const contentOp = (collection: Exclude<RestoreCollection, 'documents' | 'spatialLinks'>) => (row: TargetEntity, deleted?: boolean) =>
      createSyncOperation(collection, documentIdForTarget(row.targetId), row.id, deleted ? undefined : row, timestamp);
    const plans = [
      ...(scope === 'workspace' ? [planCollectionRestore('documents', db.documents, [root, ...live.childDocs], [restoredRoot, ...restoredChildren],
        (row, deleted) => createSyncOperation('documents', row.id, row.id, deleted ? undefined : row, timestamp),
        (row) => ({ ...row, updatedAt: timestamp, syncState: root.syncState === 'local-only' ? 'local-only' as const : 'unsynced' as const, syncError: undefined }))] : []),
      planCollectionRestore('strokes', db.strokes, scopedRows(live.strokesByTarget, liveIds, liveCanvasTargets),
        scopedRows(saved.strokesByTarget, savedIds, savedCanvasTargets), contentOp('strokes')),
      planCollectionRestore('notes', db.notes, scopedRows(live.notesByTarget, liveIds, liveCanvasTargets),
        scopedRows(saved.notesByTarget, savedIds, savedCanvasTargets), contentOp('notes')),
      planCollectionRestore('clips', db.clips, scopedRows(live.clipsByTarget, liveIds, liveCanvasTargets),
        scopedRows(saved.clipsByTarget, savedIds, savedCanvasTargets), contentOp('clips')),
      planCollectionRestore('images', db.images, scopedRows(live.imagesByTarget, liveIds, liveCanvasTargets),
        scopedRows(saved.imagesByTarget, savedIds, savedCanvasTargets), contentOp('images')),
      planCollectionRestore('docRefs', inkDb.docRefs, scopedRows(live.docRefsByTarget ?? {}, liveIds, liveCanvasTargets),
        scopedRows(saved.docRefsByTarget ?? {}, savedIds, savedCanvasTargets), contentOp('docRefs')),
      planCollectionRestore('pageFrames', db.pageFrames, scopedRows(live.pageFramesByTarget ?? {}, liveIds, liveCanvasTargets),
        scopedRows(saved.pageFramesByTarget ?? {}, savedIds, savedCanvasTargets), contentOp('pageFrames')),
      planCollectionRestore('spatialLinks', db.spatialLinks, scopedLinks(live.spatialLinks), scopedLinks(saved.spatialLinks),
        (row, deleted) => createSyncOperation('spatialLinks', workspaceId, row.id, deleted ? undefined : row, timestamp)),
    ];
    return { safetySnapshot: safety, plans };
  });

  const committed: { batch: RestoreBatch; table: Table }[] = [];
  try {
    for (const { collection, table, total, batches } of plans) {
      let processed = 0;
      for (const batch of batches) {
        checkRestoreActive();
        await batch.write(signal);
        committed.push({ table, batch });
        processed += batch.count;
        onProgress?.({ collection, processed, total });
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }
    checkRestoreActive();
    if (committed.length) {
      const tables = [...new Set(committed.map(({ table }) => table))];
      await db.transaction('rw', [...tables, db.syncOps], async () => {
        checkRestoreActive();
        for (const { batch } of committed) {
          await batch.verify();
          checkRestoreActive();
        }
        await putCoalescedSyncOps(committed.flatMap(({ batch }) => batch.syncOperations()), db.syncOps);
        checkRestoreActive();
      });
    }
  } catch (cause) {
    let rollback: 'restored' | 'failed' = 'restored';
    let rollbackProblem: unknown;
    if (committed.length) {
      try {
        const tables = [...new Set(committed.map(({ table }) => table))];
        await db.transaction('rw', tables, async () => {
          for (const { batch } of committed.reverse()) {
            if (!await batch.compensate()) rollback = 'failed';
          }
        });
      } catch (problem) {
        rollback = 'failed';
        rollbackProblem = problem;
      }
    }
    if (db === inkDb) {
      scheduleWorkspaceDiskSnapshotSync(workspaceId);
      await refreshRestoredWorkspace(workspaceId, false).catch(() => undefined);
    }
    if (!committed.length) throw cause;
    throw new SnapshotRestoreError(cause, rollback, signal?.aborted ?? false, rollbackProblem);
  }

  if (db === inkDb) {
    scheduleWorkspaceDiskSnapshotSync(workspaceId);
    try {
      await refreshRestoredWorkspace(workspaceId, scope === 'workspace');
    } catch (error) {
      throw new SnapshotRestoreRefreshError(error);
    }
  }
  return { safetySnapshot };
}

export async function restoreWorkspaceSnapshot(
  workspaceId: string, snapshotId: string, scope: 'workspace' | 'page', pageTargetId?: CanvasTargetId, options: RestoreOptions = {},
): Promise<{ safetySnapshot: WorkspaceSnapshot }> {
  const db = inkDb;
  if (activeRestores.has(db)) throw new Error('正在恢复快照');
  activeRestores.add(db);
  try {
    const restore = () => restoreSnapshotInBatches(db, workspaceId, snapshotId, scope, pageTargetId, options);
    const locks = globalThis.navigator?.locks;
    return await (locks ? locks.request('inkos-workspace-sync', { signal: options.signal }, restore) : restore());
  } finally {
    activeRestores.delete(db);
  }
}

export function computeTargetStrokeDiff(liveStrokes: readonly Stroke[], snapshotStrokes: readonly Stroke[]): { addedIds: Set<string>; removedStrokes: Stroke[]; unchangedIds: Set<string> } {
  const previous = new Map(snapshotStrokes.map((stroke) => [stroke.id, stroke]));
  const addedIds = new Set<string>();
  const unchangedIds = new Set<string>();
  for (const stroke of liveStrokes) {
    const original = previous.get(stroke.id);
    if (original && (original === stroke || JSON.stringify(original) === JSON.stringify(stroke))) unchangedIds.add(stroke.id);
    else addedIds.add(stroke.id);
  }
  return { addedIds, removedStrokes: snapshotStrokes.filter(({ id }) => !unchangedIds.has(id)), unchangedIds };
}

export function formatSnapshotSummary(summary: SnapshotSummary): string {
  const values = [
    [summary.strokesDelta, '笔迹'], [summary.notesDelta, '笔记'], [summary.clipsDelta, '摘录'],
    [summary.docRefsDelta ?? 0, '文档引用卡'], [summary.pageFramesDelta ?? 0, 'PDF 页框'], [summary.linksDelta, '关联'],
  ] as const;
  return values.filter(([delta]) => delta !== 0).map(([delta, label]) => `${delta > 0 ? '+' : ''}${delta} ${label}`).join(' · ') || '无变化';
}

interface AutoSnapshotState { edits: number; running: boolean; nextCheckAt: number }
const autoSnapshots = new Map<string, AutoSnapshotState>();

export function recordWorkspaceEditForAutoSnapshot(workspaceId: string): void {
  if (useCollabStore.getState().mode === 'guest') return;
  let counter = autoSnapshots.get(workspaceId);
  if (!counter) {
    counter = { edits: 0, running: false, nextCheckAt: 0 };
    autoSnapshots.set(workspaceId, counter);
  }
  const state = counter;
  state.edits++;
  if (state.running || state.edits < AUTO_SNAPSHOT_MIN_EDITS || Date.now() < state.nextCheckAt) return;
  state.running = true;
  queueMicrotask(() => {
    deferDuringWritingFreeze(`time-machine-auto:${workspaceId}`, () => {
      if (useCollabStore.getState().mode === 'guest') {
        state.running = false;
        return;
      }
      void captureAutomatically(workspaceId, state);
    });
  });
}

async function captureAutomatically(workspaceId: string, state: AutoSnapshotState): Promise<void> {
  const edits = state.edits;
  try {
    await flushWorkspaceWrites();
    const db = inkDb;
    const readResult = await db.transaction('r', snapshotTables(db), async () => {
      const now = Date.now();
      const recentIds = new Set((await db.workspaceSnapshots
        .where('createdAt').above(now - AUTO_SNAPSHOT_MIN_INTERVAL_MS).primaryKeys()) as string[]);
      if (recentIds.size) {
        const wsIds = (await db.workspaceSnapshots.where('workspaceId').equals(workspaceId).primaryKeys()) as string[];
        if (wsIds.some((id) => recentIds.has(id))) {
          return { status: 'skip' as const, nextCheckAt: now + Math.min(30_000, AUTO_SNAPSHOT_MIN_INTERVAL_MS) };
        }
      }
      const existing = await readWorkspaceSnapshotMetadata(workspaceId, db);
      const latest = existing[0];
      if (latest && now - latest.createdAt < AUTO_SNAPSHOT_MIN_INTERVAL_MS) {
        return { status: 'skip' as const, nextCheckAt: latest.createdAt + AUTO_SNAPSHOT_MIN_INTERVAL_MS };
      }
      const root = await db.documents.get(workspaceId);
      if (!root || root.parentWorkspaceId || root.trashedAt !== null) {
        return { status: 'remove' as const };
      }
      const payload = await workspacePayload(root, false, db);
      return { status: 'ready' as const, payload, existing };
    });
    if (readResult.status === 'remove') {
      autoSnapshots.delete(workspaceId);
      return;
    }
    if (readResult.status === 'skip') {
      state.nextCheckAt = readResult.nextCheckAt;
      return;
    }
    const outcome = await encodeAndCommitSnapshot(
      db, workspaceId, 'auto', readResult.payload, readResult.existing, labels.auto, AUTO_SNAPSHOT_MIN_INTERVAL_MS,
    );
    if (outcome.status === 'throttled') {
      state.nextCheckAt = outcome.nextCheckAt;
      return;
    }
    state.edits -= edits;
    state.nextCheckAt = outcome.snapshot.createdAt + AUTO_SNAPSHOT_MIN_INTERVAL_MS;
    if (db === inkDb) await useInkStore.getState().refreshWorkspaceSnapshots(workspaceId);
  } catch {
    // A later edit retries a background capture after a transient persistence failure.
  } finally {
    state.running = false;
  }
}
