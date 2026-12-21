import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InkOSDB } from '../../db/inkDb';
import { compactPendingSyncOps, MAX_PENDING_SYNC_OPS, putCoalescedSyncOps } from '../pendingSyncOps';
import { createSyncOperation } from '../syncClient';

let db: InkOSDB | undefined;

afterEach(async () => {
  if (!db) return;
  vi.restoreAllMocks();
  db.close();
  await db.delete();
  db = undefined;
});

describe('pending sync operation coalescing', () => {
  it('uses the collection/entity compound index and keeps the newest operation', async () => {
    db = new InkOSDB(`pending-sync-${crypto.randomUUID()}`);
    await db.open();
    expect(db.syncOps.schema.idxByName['[collection+entityId]']).toBeDefined();

    const oldStroke = createSyncOperation('strokes', 'doc-1', 'stroke-1', { id: 'stroke-1' }, 1);
    const unrelatedStroke = createSyncOperation('strokes', 'doc-1', 'stroke-2', { id: 'stroke-2' }, 100);
    const movedStroke = createSyncOperation('strokes', 'doc-2', 'stroke-1', { id: 'stroke-1' }, 3);
    const staleDuplicate = createSyncOperation('strokes', 'doc-1', 'stroke-1', { id: 'stroke-1' }, 0);
    await db.syncOps.bulkPut([oldStroke, unrelatedStroke, movedStroke, staleDuplicate]);
    const where = vi.spyOn(db.syncOps, 'where');

    const newerStroke = createSyncOperation('strokes', 'doc-1', 'stroke-1', { id: 'stroke-1', x: 2 }, 2);
    const winners = await putCoalescedSyncOps([newerStroke], db.syncOps);

    expect(where.mock.calls).toEqual([['[collection+entityId]']]);
    expect(winners).toEqual([]);
    expect(await db.syncOps.toArray()).toEqual([unrelatedStroke, movedStroke]);

    const latestStroke = createSyncOperation('strokes', 'doc-2', 'stroke-1', { id: 'stroke-1', x: 4 }, 4);
    await expect(putCoalescedSyncOps([latestStroke], db.syncOps)).resolves.toEqual([latestStroke]);
    expect(await db.syncOps.toArray()).toEqual([unrelatedStroke, latestStroke]);
  });

  it('keeps the newest batch on overflow and records a replay boundary instead of clearing', async () => {
    db = new InkOSDB(`pending-sync-${crypto.randomUUID()}`);
    await db.open();
    const older = createSyncOperation('notes', 'doc-1', 'note-1', { id: 'note-1' }, 1);
    const newer = createSyncOperation('notes', 'doc-1', 'note-1', { id: 'note-1', text: 'x' }, 2);
    const other = createSyncOperation('strokes', 'doc-1', 'stroke-1', { id: 'stroke-1' }, 3);
    await db.syncOps.bulkPut([older, newer, other]);
    const state = { cursor: 19, dirtySnapshots: { 'doc-1': 'operation' }, snapshotDates: { 'doc-1': 100 } };
    await db.kv.bulkPut([
      { key: 'workspace-sync:first', value: state },
      { key: 'workspace-sync:second', value: { cursor: 2 } },
    ]);
    vi.spyOn(db.syncOps, 'count').mockResolvedValue(10_003);
    const clear = vi.spyOn(db.syncOps, 'clear');

    const removed = await compactPendingSyncOps(db.syncOps, db.kv);

    // 队列不再被整体清空：同实体旧条目被顶替，最新一批保留。
    expect(clear).not.toHaveBeenCalled();
    expect(await db.syncOps.toArray()).toEqual([newer, other]);
    expect(removed).toBe(10_001);
    const first = (await db.kv.get('workspace-sync:first'))!.value as Record<string, unknown>;
    expect(first).toMatchObject({
      seeded: false, needsReplay: true, overflowCount: 10_001, overflowFromCursor: 2,
    });
    const second = (await db.kv.get('workspace-sync:second'))!.value as Record<string, unknown>;
    expect(second).toMatchObject({ seeded: false, needsReplay: true, overflowCount: 10_001 });
  });

  it('compacts stale operations and workspace snapshots in chunks', async () => {
    db = new InkOSDB(`pending-sync-${crypto.randomUUID()}`);
    await db.open();
    const older = createSyncOperation('notes', 'doc-1', 'note-1', { id: 'note-1' }, 1);
    const unrelated = Array.from({ length: 499 }, (_, index) =>
      createSyncOperation('notes', 'doc-1', `other-${index}`, { id: `other-${index}` }, 1));
    const newer = createSyncOperation('notes', 'doc-1', 'note-1', { id: 'note-1', text: 'new' }, 2);
    const snapshot = createSyncOperation('workspaceSnapshots', 'workspace-1', 'snapshot-1', { id: 'snapshot-1' }, 3);
    await db.syncOps.bulkPut([older, ...unrelated, newer, snapshot]);

    await expect(compactPendingSyncOps(db.syncOps)).resolves.toBe(2);
    expect(await db.syncOps.toArray()).toEqual([...unrelated, newer]);
  });

  it('skips the queue scan after a clean pass and scans again after a new write', async () => {
    db = new InkOSDB(`pending-sync-${crypto.randomUUID()}`);
    await db.open();
    await db.syncOps.put(createSyncOperation('notes', 'doc-1', 'note-1', { id: 'note-1' }, 1));
    const count = vi.spyOn(db.syncOps, 'count');
    const orderBy = vi.spyOn(db.syncOps, 'orderBy');

    await compactPendingSyncOps(db.syncOps, db.kv);
    expect(count).toHaveBeenCalledTimes(1);
    expect(orderBy).toHaveBeenCalledTimes(1);

    await compactPendingSyncOps(db.syncOps, db.kv);
    expect(count).toHaveBeenCalledTimes(1);
    expect(orderBy).toHaveBeenCalledTimes(1);

    await db.syncOps.put(createSyncOperation('notes', 'doc-1', 'note-2', { id: 'note-2' }, 2));
    await compactPendingSyncOps(db.syncOps, db.kv);
    expect(count).toHaveBeenCalledTimes(2);
    expect(orderBy).toHaveBeenCalledTimes(2);
  });
});

it('retains old delete tombstones before newer puts on overflow', async () => {
  db = new InkOSDB(`pending-sync-${crypto.randomUUID()}`);
  await db.open();
  const tombstone = createSyncOperation('strokes', 'doc', 'deleted', undefined, 1);
  const puts = Array.from({ length: MAX_PENDING_SYNC_OPS }, (_, index) =>
    createSyncOperation('strokes', 'doc', `put-${index}`, { id: `put-${index}` }, index + 2));
  await db.syncOps.bulkPut([tombstone, ...puts]);
  await compactPendingSyncOps(db.syncOps, db.kv);
  expect(await db.syncOps.count()).toBe(MAX_PENDING_SYNC_OPS);
  expect(await db.syncOps.get(tombstone.opId)).toEqual(tombstone);
  expect(await db.syncOps.get(puts[0].opId)).toBeUndefined();
});
