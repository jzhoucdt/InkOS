import { describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import { createDefaultLayers } from '../../layers';
import { createEntitiesSlice } from '../entitiesSlice';
import { createEraseSessionSlice } from '../eraseSessionSlice';
import { createHistorySlice } from '../historySlice';
import { createLayersSlice } from '../layersSlice';
import type { InkStore } from '../types';
import type { CanvasTargetId, Stroke } from '../../../types/ink';
import { createTestRuntime } from './testHelpers';

function makeStroke(id: string, targetId: CanvasTargetId = 'board:erase'): Stroke {
  return {
    id,
    targetId,
    layerId: 'tool:pen',
    points: [
      { x: 0, y: 0, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1 },
      { x: 50, y: 0, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 2 },
      { x: 100, y: 0, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 3 },
    ],
    brush: { id: 'gel-1', name: 'Gel', kind: 'gel', color: '#000000', size: 2, opacity: 1, smoothing: 0.2 },
    bbox: { minX: 0, minY: 0, maxX: 100, maxY: 0 },
    cluster_id: null,
    dirty: false,
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeEraseStore() {
  const runtime = createTestRuntime();
  return create<InkStore>()((set, get) => ({
    documents: [],
    activeTabId: null,
    hydratedWorkspaceIds: [],
    spatialLinks: [],
    layers: createDefaultLayers(),
    layerMode: 'auto',
    activeLayerId: null,
    ...createLayersSlice(set, get, runtime),
    ...createHistorySlice(set, get, runtime),
    ...createEntitiesSlice(set, get, runtime),
    ...createEraseSessionSlice(set, get, runtime),
  }) as unknown as InkStore);
}

describe('eraseSessionSlice', () => {
  it('applies live whole-stroke erase and commits changes to target strokes', () => {
    const store = makeEraseStore();
    const targetId = 'board:erase';
    store.getState().addStroke(makeStroke('s1', targetId));

    const listener = vi.fn();
    const unsub = store.getState().subscribeErasePreview(targetId, listener);

    store.getState().beginEraseSession(targetId);
    store.getState().applyLiveErase(targetId, [{ x: 50, y: 0 }], 12, 'stroke');
    expect(store.getState().getPublishedErasePreview(targetId)?.size).toBe(1);

    store.getState().commitEraseSession(targetId);
    expect(store.getState().strokesByTarget[targetId] ?? []).toHaveLength(0);
    expect(store.getState().getPublishedErasePreview(targetId)).toBeUndefined();
    unsub();
  });

  it('cancels an active erase session without modifying committed strokes', () => {
    const store = makeEraseStore();
    const targetId = 'board:erase-cancel';
    store.getState().addStroke(makeStroke('s1', targetId));

    store.getState().beginEraseSession(targetId);
    store.getState().applyLiveErase(targetId, [{ x: 50, y: 0 }], 12, 'stroke');
    store.getState().cancelEraseSession(targetId);

    expect(store.getState().strokesByTarget[targetId]).toHaveLength(1);
    expect(store.getState().getPublishedErasePreview(targetId)).toBeUndefined();
  });
});
