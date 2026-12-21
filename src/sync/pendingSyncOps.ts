import Dexie, { type Table } from 'dexie';
import { inkDb, type InkDbValue, type InkOSDB } from '../db/inkDb';
import { enqueueLegacySyncOpIdsForCleanup } from '../db/legacyStrokeCleanup';
import { consumeSyncOpsDirty, markSyncOpsDirty } from '../db/syncOpsDirty';
import { coalesceSyncOperation, type SyncOperation } from './syncClient';
import { hasLegacyStrokeIdsInSyncOp, stripSyncOperationLegacyPayload } from './legacySyncPayload';
import { getSyncStoreAdapter } from './syncStoreAdapter';
import { blockedSyncDocumentIds, localOnlyDocumentIds } from './workspaceBlobReferences';

const DELETE_CHUNK_SIZE = 500;
export const MAX_PENDING_SYNC_OPS = 10_000;

function isNewer(candidate: SyncOperation, previous: SyncOperation): boolean {
  return candidate.timestamp > previous.timestamp ||
    (candidate.timestamp === previous.timestamp && candidate.opId > previous.opId);
}

function keyOf(operation: Pick<SyncOperation, 'collection' | 'entityId'>): string {
  return `${operation.collection}:${operation.entityId}`;
}

function normalize(operation: SyncOperation): SyncOperation {
  const stripped = stripSyncOperationLegacyPayload(operation);
  if (stripped.collection !== 'documents' || stripped.action !== 'put' ||
      !stripped.value || typeof stripped.value !== 'object' || Array.isArray(stripped.value)) return stripped;
  const value = stripped.value as Record<string, unknown>;
  return value.coverDataUrl === null ? stripped : { ...stripped, value: { ...value, coverDataUrl: null } };
}

async function inTransaction<T>(table: Table<SyncOperation, string>, action: () => Promise<T>): Promise<T> {
  if (Dexie.currentTransaction) return action();
  return table.db.transaction('rw', table, action);
}

export async function putCoalescedSyncOps(
  operations: readonly SyncOperation[],
  table: Table<SyncOperation, string> = inkDb.syncOps,
): Promise<SyncOperation[]> {
  const incoming = new Map<string, SyncOperation>();
  const db = table.db as unknown as InkOSDB;
  const blockedIds = db.documents && (!Dexie.currentTransaction || Dexie.currentTransaction.storeNames.includes('documents'))
    ? await blockedSyncDocumentIds(operations.map((operation) => operation.documentId), db)
    : localOnlyDocumentIds(getSyncStoreAdapter().getDocuments());
  for (const operation of operations) {
    if (operation.collection === 'documents' && operation.value && typeof operation.value === 'object' &&
      'syncState' in operation.value && operation.value.syncState === 'local-only') blockedIds.add(operation.documentId);
  }
  for (const operation of operations) {
    if (blockedIds.has(operation.documentId)) continue;
    if (operation.collection === 'workspaceSnapshots') continue;
    const normalized = normalize(operation);
    const key = keyOf(normalized);
    const previous = incoming.get(key);
    if (!previous || isNewer(normalized, previous)) incoming.set(key, coalesceSyncOperation(previous, normalized));
  }
  if (!incoming.size) return [];

  const winners = await inTransaction(table, async () => {
    const newest = new Map(incoming);
    const matched: { key: string; opId: string }[] = [];
    const reconcile = (existing: SyncOperation) => {
      if (hasLegacyStrokeIdsInSyncOp(existing)) {
        enqueueLegacySyncOpIdsForCleanup(table.db as unknown as InkOSDB, [existing.opId]);
      }
      const stripped = normalize(existing);
      const key = keyOf(stripped);
      const previous = newest.get(key);
      if (!previous) return;
      matched.push({ key, opId: stripped.opId });
      if (isNewer(stripped, previous)) newest.set(key, coalesceSyncOperation(previous, stripped));
    };
    if (table.schema?.idxByName?.['[collection+entityId]']) {
      const keys = [...incoming.values()].map(({ collection, entityId }) => [collection, entityId]);
      await table.where('[collection+entityId]').anyOf(keys).each(reconcile);
    } else {
      // Lightweight test doubles may only implement the documentId index.
      const documentIds = new Set<string>();
      for (const { documentId } of incoming.values()) documentIds.add(documentId);
      for (const documentId of documentIds) {
        await table.where('documentId').equals(documentId).each(reconcile);
      }
    }
    const deleteIds = matched.filter(({ key, opId }) => newest.get(key)?.opId !== opId).map(({ opId }) => opId);
    const winners: SyncOperation[] = [];
    for (const operation of incoming.values()) {
      if (newest.get(keyOf(operation)) === operation) winners.push(operation);
    }
    for (let start = 0; start < deleteIds.length; start += DELETE_CHUNK_SIZE) {
      await table.bulkDelete(deleteIds.slice(start, start + DELETE_CHUNK_SIZE));
    }
    if (winners.length) await table.bulkPut(winners);
    return winners;
  });
  if (winners.length) markSyncOpsDirty(table.db as unknown as InkOSDB);
  return winners;
}

export async function markAllSyncEndpointsUnseeded(kvTable: Table<InkDbValue, string> = inkDb.kv): Promise<void> {
  const mark = async () => {
    const records = await kvTable.where('key').startsWith('workspace-sync:').toArray();
    if (records.length) {
      await kvTable.bulkPut(records.map(({ key, value }) => ({ key, value: { ...(value as object), seeded: false } })));
    }
  };
  if (Dexie.currentTransaction) await mark();
  else await kvTable.db.transaction('rw', kvTable, mark);
}

export interface QueueOverflow {
  /** 被丢弃的最旧一批条数（不含同实体被更新版本顶替的旧条目）。 */
  dropped: number;
  /** 保留下来的最旧条目时间戳：被丢弃区间早于该边界。 */
  fromTimestamp: number;
}

/**
 * 队列超上限时记录溢出边界（v0.2.10）。
 *
 * 旧实现直接 `clear()` + 标记未播种，用户看到的是"同步从零开始"且没有任何
 * 失败原因。这里保留最新 {@link MAX_PENDING_SYNC_OPS} 条，只把最旧的溢出批
 * 记入 state：`needsReplay=true`、`overflowFromCursor`、`overflowCount`，
 * 由补收/重放流程显式补齐，而不是静默重 bootstrap。
 */
export async function recordQueueOverflow(kvTable: Table<InkDbValue, string>, overflow: QueueOverflow): Promise<void> {
  const mark = async () => {
    const records = await kvTable.where('key').startsWith('workspace-sync:').toArray();
    for (const record of records) {
      const value = { ...((record.value as Record<string, unknown>) ?? {}) };
      value.needsReplay = true;
      value.overflowCount = (Number(value.overflowCount) || 0) + overflow.dropped;
      value.overflowFromCursor = overflow.fromTimestamp;
      await kvTable.put({ key: record.key, value });
    }
  };
  if (Dexie.currentTransaction) await mark();
  else await kvTable.db.transaction('rw', kvTable, mark);
}

async function compactPendingSyncOpsInternal(
  table: Table<SyncOperation, string> = inkDb.syncOps,
  kvTable: Table<InkDbValue, string> = inkDb.kv,
): Promise<number> {
  const count = await table.count();
  if (count > MAX_PENDING_SYNC_OPS) {
    return table.db.transaction('rw', [table, kvTable], async () => {
      // Another tab may have cleared the queue while this transaction was waiting.
      const currentCount = await table.count();
      if (currentCount <= MAX_PENDING_SYNC_OPS) return 0;
      // Coalesce per entity (newest wins), then keep only the newest MAX_PENDING
      // entries. The oldest overflow batch is recorded as a replay boundary
      // instead of being dropped silently with a full queue clear.
      const winners = new Map<string, SyncOperation>();
      const removeIds: string[] = [];
      const legacyOpIds: string[] = [];
      await table.each((operation) => {
        if (operation.collection === 'workspaceSnapshots') {
          removeIds.push(operation.opId);
          return;
        }
        if (hasLegacyStrokeIdsInSyncOp(operation)) legacyOpIds.push(operation.opId);
        const normalized = normalize(operation);
        const key = keyOf(normalized);
        const previous = winners.get(key);
        if (!previous) {
          winners.set(key, normalized);
          return;
        }
        if (isNewer(normalized, previous)) {
          winners.set(key, normalized);
          removeIds.push(previous.opId);
        } else {
          removeIds.push(normalized.opId);
        }
      });
      const ranked = [...winners.values()].sort((a, b) =>
        a.timestamp - b.timestamp || (a.opId < b.opId ? -1 : a.opId > b.opId ? 1 : 0));
      const deletes = ranked.filter((op) => op.action === 'delete');
      const puts = ranked.filter((op) => op.action !== 'delete');
      const keptDeletes = deletes.slice(-MAX_PENDING_SYNC_OPS);
      const remaining = MAX_PENDING_SYNC_OPS - keptDeletes.length;
      const keep = [...keptDeletes, ...(remaining ? puts.slice(-remaining) : [])];
      const keepIds = new Set(keep.map((op) => op.opId));
      for (const op of winners.values()) {
        if (!keepIds.has(op.opId)) removeIds.push(op.opId);
      }
      const uniqueRemove = [...new Set(removeIds)];
      for (let start = 0; start < uniqueRemove.length; start += DELETE_CHUNK_SIZE) {
        await table.bulkDelete(uniqueRemove.slice(start, start + DELETE_CHUNK_SIZE));
      }
      if (legacyOpIds.length) enqueueLegacySyncOpIdsForCleanup(table.db as unknown as InkOSDB, legacyOpIds);
      const dropped = currentCount - keep.length;
      if (dropped > 0) {
        await recordQueueOverflow(kvTable, { dropped, fromTimestamp: keep[0]?.timestamp ?? 0 });
        // Dropped entities are still present in local tables; reseed them on the
        // next sync so no local edit is lost. The overflow marker above keeps
        // this reseed explicit and visible rather than a silent bootstrap.
        await markAllSyncEndpointsUnseeded(kvTable);
      }
      return dropped;
    });
  }
  if (!count) return 0;

  const newest = new Map<string, { opId: string; timestamp: number }>();
  const legacyOpIds: string[] = [];
  let deleted = 0;
  let after: string | undefined;
  for (let start = 0; start < count; start += DELETE_CHUNK_SIZE) {
    const deleteIds: string[] = [];
    let read = 0;
    const page = after === undefined ? table.orderBy(':id') : table.where(':id').above(after);
    await page.limit(DELETE_CHUNK_SIZE).each((operation) => {
      after = operation.opId;
      read++;
      if (hasLegacyStrokeIdsInSyncOp(operation)) legacyOpIds.push(operation.opId);
      if (operation.collection === 'workspaceSnapshots') {
        deleteIds.push(operation.opId);
        return;
      }
      const key = keyOf(operation);
      const previous = newest.get(key);
      if (!previous || operation.timestamp > previous.timestamp ||
          (operation.timestamp === previous.timestamp && operation.opId > previous.opId)) {
        if (previous) deleteIds.push(previous.opId);
        newest.set(key, { opId: operation.opId, timestamp: operation.timestamp });
      } else {
        deleteIds.push(operation.opId);
      }
    });
    if (deleteIds.length) await table.bulkDelete(deleteIds);
    deleted += deleteIds.length;
    if (read < DELETE_CHUNK_SIZE) break;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  if (legacyOpIds.length) enqueueLegacySyncOpIdsForCleanup(table.db as unknown as InkOSDB, legacyOpIds);
  return deleted;
}

export async function compactPendingSyncOps(
  table: Table<SyncOperation, string> = inkDb.syncOps,
  kvTable: Table<InkDbValue, string> = inkDb.kv,
): Promise<number> {
  const db = table.db as unknown as InkOSDB;
  if (!consumeSyncOpsDirty(db)) return 0;
  try {
    return await compactPendingSyncOpsInternal(table, kvTable);
  } catch (error) {
    markSyncOpsDirty(db);
    throw error;
  }
}

export async function forEachPendingSyncOps(
  callback: (operations: SyncOperation[]) => void | Promise<void>,
  table: Table<SyncOperation, string> = inkDb.syncOps,
  chunkSize = DELETE_CHUNK_SIZE,
): Promise<void> {
  let chunk: SyncOperation[] = [];
  await table.each(async (operation) => {
    if (hasLegacyStrokeIdsInSyncOp(operation)) {
      enqueueLegacySyncOpIdsForCleanup(table.db as unknown as InkOSDB, [operation.opId]);
    }
    chunk.push(normalize(operation));
    if (chunk.length < chunkSize) return;
    const current = chunk;
    chunk = [];
    await callback(current);
  });
  if (chunk.length) await callback(chunk);
}

export async function readLatestPendingSyncOps(
  table: Table<SyncOperation, string> = inkDb.syncOps,
  documentIds?: string | readonly string[],
): Promise<SyncOperation[]> {
  const latest = new Map<string, SyncOperation>();
  const db = table.db as unknown as InkOSDB;
  const legacyOpIds: string[] = [];
  const collection = documentIds === undefined ? table : Array.isArray(documentIds)
    ? table.where('documentId').anyOf(documentIds)
    : table.where('documentId').equals(documentIds);
  await collection.each((operation) => {
    if (operation.collection === 'workspaceSnapshots') return;
    if (hasLegacyStrokeIdsInSyncOp(operation)) legacyOpIds.push(operation.opId);
    const stripped = normalize(operation);
    const key = keyOf(stripped);
    const previous = latest.get(key);
    if (!previous || isNewer(stripped, previous)) latest.set(key, stripped);
  });
  if (legacyOpIds.length) enqueueLegacySyncOpIdsForCleanup(table.db as unknown as InkOSDB, legacyOpIds);
  const operations = [...latest.values()];
  const blockedIds = db.documents && (!Dexie.currentTransaction || Dexie.currentTransaction.storeNames.includes('documents'))
    ? await blockedSyncDocumentIds(operations.map((operation) => operation.documentId), db)
    : localOnlyDocumentIds(getSyncStoreAdapter().getDocuments());
  return operations.filter((operation) => !blockedIds.has(operation.documentId));
}

