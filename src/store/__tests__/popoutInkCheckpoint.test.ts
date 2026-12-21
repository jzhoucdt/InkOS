// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { createSyncOperation } from '../../sync/syncClient';
import type { Stroke } from '../../types/ink';
import { markPopoutBatchCommitted, readPopoutInkCheckpoint, writePopoutInkCheckpoint } from '../popoutInkCheckpoint';

const checkpoint = { winId: 'popout-checkpoint', writerId: 'checkpoint-test', revision: 1 };
const targetId = 'board:checkpoint-board';
const stroke: Stroke = {
  id: 'checkpoint-stroke', targetId, layerId: 'annotation',
  points: [{ x: 3, y: 6, pressure: 0.5, timestamp: 1, tiltX: 0, tiltY: 0 }],
  brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: 0.4 },
  bbox: { minX: 2, minY: 5, maxX: 4, maxY: 7 }, cluster_id: null, dirty: false, createdAt: 1, updatedAt: 1,
};

describe('Web popout ink checkpoint', () => {
  beforeEach(async () => {
    localStorage.clear();
    await inkDb.open();
  });

  afterEach(async () => {
    await inkDb.delete();
  });

  it('replays buffered strokes and their sync operations exactly once', async () => {
    const op = createSyncOperation('strokes', 'checkpoint-board', stroke.id, stroke);
    writePopoutInkCheckpoint(checkpoint, [{ revision: 1, ops: [op], targetIds: [targetId] }]);
    expect(await inkDb.strokes.get(stroke.id)).toBeUndefined();
    const recovered = await readPopoutInkCheckpoint(checkpoint.winId);
    expect(recovered.targets.get(targetId)).toBe('checkpoint-board');
    expect(await inkDb.strokes.get(stroke.id)).toEqual(stroke);
    expect(await inkDb.syncOps.get(op.opId)).toEqual(op);
    expect((await readPopoutInkCheckpoint(checkpoint.winId)).targets.size).toBe(0);
    expect(await inkDb.syncOps.count()).toBe(1);
  });

  it('skips a committed revision and applies a newer deletion', async () => {
    const outdated = createSyncOperation('strokes', 'checkpoint-board', stroke.id, stroke);
    const newer = { ...stroke, updatedAt: 2 };
    await inkDb.strokes.put(newer);
    await markPopoutBatchCommitted(checkpoint);
    writePopoutInkCheckpoint(checkpoint, [{ revision: 1, ops: [outdated], targetIds: [targetId] }]);
    await readPopoutInkCheckpoint(checkpoint.winId);
    expect(await inkDb.strokes.get(stroke.id)).toEqual(newer);
    expect(await inkDb.syncOps.get(outdated.opId)).toBeUndefined();

    const deletion = createSyncOperation('strokes', 'checkpoint-board', stroke.id);
    writePopoutInkCheckpoint(checkpoint, [{ revision: 2, ops: [deletion], targetIds: [targetId] }]);
    expect((await readPopoutInkCheckpoint(checkpoint.winId)).targets.get(targetId)).toBe('checkpoint-board');
    expect(await inkDb.strokes.get(stroke.id)).toBeUndefined();
    expect(await inkDb.syncOps.get(deletion.opId)).toEqual(deletion);
  });

  it('uses the safe in-memory fallback without throwing when localStorage throws SecurityError', async () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('Local storage blocked', 'SecurityError');
      },
    });
    try {
      const op = createSyncOperation('strokes', 'checkpoint-board', stroke.id, stroke);
      expect(() => writePopoutInkCheckpoint(checkpoint, [{ revision: 1, ops: [op], targetIds: [targetId] }])).not.toThrow();
      const recovered = await readPopoutInkCheckpoint(checkpoint.winId);
      expect(recovered.targets.get(targetId)).toBe('checkpoint-board');
      expect(await inkDb.strokes.get(stroke.id)).toEqual(stroke);
      // Cleanup after replay also does not throw and removes the in-memory checkpoint.
      expect((await readPopoutInkCheckpoint(checkpoint.winId)).targets.size).toBe(0);
    } finally {
      if (originalDescriptor) Object.defineProperty(window, 'localStorage', originalDescriptor);
    }
  });
});
