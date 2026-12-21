import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import type { Stroke } from '../../types/ink';
import * as library from '../library';
import { useInkStore } from '../useInkStore';
import { registerRuntimeAdapters } from '../../bootstrap/registerRuntimeAdapters';

registerRuntimeAdapters();

afterEach(async () => {
  vi.restoreAllMocks();
  await inkDb.delete();
  useInkStore.setState(useInkStore.getInitialState(), true);
});

function makeStroke(id: string): Stroke {
  return {
    id, targetId: 'board:default', layerId: 'tool:gel',
    points: [{ x: 3, y: 6, pressure: 0.5, timestamp: 1, tiltX: 0, tiltY: 0 }],
    brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: 0.4 },
    bbox: { minX: 2, minY: 5, maxX: 4, maxY: 7 }, cluster_id: null, dirty: false, createdAt: 1, updatedAt: 1,
  };
}

it('rolls back entities when the atomic sync queue write fails and retries the whole batch', async () => {
  await useInkStore.getState().hydrateFromDb();
  const stroke = makeStroke('durable-stroke');
  const failure = new Error('sync queue write failed');
  const scopes: string[][] = [];
  const enqueue = vi.spyOn(inkDb.syncOps, 'bulkPut').mockImplementationOnce(() => {
    scopes.push(Dexie.currentTransaction?.storeNames ?? []);
    return Dexie.Promise.reject(failure);
  });
  expect(useInkStore.getState().addStroke(stroke)).toBe(true);
  await expect(useInkStore.getState().flushPersistence()).rejects.toThrow(failure);
  expect(enqueue).toHaveBeenCalledOnce();
  expect(scopes[0]).toEqual(expect.arrayContaining(['strokes', 'syncOpsV2']));
  expect(await inkDb.strokes.get(stroke.id)).toBeUndefined();
  expect(await inkDb.syncOps.count()).toBe(0);
  await useInkStore.getState().flushPersistence();
  expect(await inkDb.strokes.get(stroke.id)).toEqual(stroke);
  expect(await inkDb.syncOps.count()).toBe(1);
});

it('persists a stroke when its debounce fires during the library flush', async () => {
  await inkDb.open();
  await useInkStore.getState().hydrateFromDb();
  const libraryStarted = new Promise<void>((resolve) => {
    vi.spyOn(library, 'flushLibrary').mockImplementationOnce(async () => {
      resolve();
      await new Promise<void>((finish) => setTimeout(finish, 200));
    });
  });

  const flush = useInkStore.getState().flushPersistence();
  await libraryStarted;
  const stroke = makeStroke('stroke-during-library-flush');
  expect(useInkStore.getState().addStroke(stroke)).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 100));
  await flush;

  expect(await inkDb.strokes.get(stroke.id)).toEqual(stroke);
});

it('rolls back a local deletion when its tombstone cannot commit', async () => {
  await inkDb.open();
  await useInkStore.getState().hydrateFromDb();
  const stroke = makeStroke('atomic-delete');
  useInkStore.getState().addStroke(stroke);
  await useInkStore.getState().flushPersistence();
  await inkDb.syncOps.clear();
  vi.spyOn(inkDb.syncOps, 'bulkPut').mockImplementationOnce(() => Dexie.Promise.reject(new Error('tombstone failed')));
  useInkStore.getState().deleteSelection(stroke.targetId, [stroke.id]);
  await expect(useInkStore.getState().flushPersistence()).rejects.toThrow('tombstone failed');
  expect(await inkDb.strokes.get(stroke.id)).toEqual(stroke);
  expect(await inkDb.syncOps.count()).toBe(0);
  await useInkStore.getState().flushPersistence();
  expect(await inkDb.strokes.get(stroke.id)).toBeUndefined();
  expect(await inkDb.syncOps.toArray()).toEqual([expect.objectContaining({ action: 'delete', entityId: stroke.id })]);
});
