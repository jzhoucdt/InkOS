import { describe, expect, it } from 'vitest';
import { create } from 'zustand';
import { createEntitiesSlice } from '../entitiesSlice';
import { createHistorySlice } from '../historySlice';
import { createHydrationSlice, MAX_HYDRATED_WORKSPACES } from '../hydrationSlice';
import { createLayersSlice } from '../layersSlice';
import { createRemoteSyncSlice } from '../remoteSyncSlice';
import { createSpatialLinksSlice } from '../spatialLinksSlice';
import type { InkStore } from '../types';
import type { Stroke } from '../../../types/ink';
import { createTestRuntime } from './testHelpers';

function makeStore() {
  const runtime = createTestRuntime();
  const store = create<InkStore>()((set, get) => ({
    documents: [{ id: 'ws-1', title: 'WS', kind: 'board', parentId: null, trashedAt: null } as never],
    activeTabId: 'ws-1',
    openTabs: ['ws-1'],
    ...createLayersSlice(set, get, runtime),
    ...createHistorySlice(set, get, runtime),
    ...createSpatialLinksSlice(set, get, runtime),
    ...createEntitiesSlice(set, get, runtime),
    ...createHydrationSlice(set, get, runtime),
    ...createRemoteSyncSlice(set, get, runtime),
  }) as unknown as InkStore);
  return { store, runtime };
}

describe('hydrationSlice & remoteSyncSlice', () => {
  it('exports MAX_HYDRATED_WORKSPACES and tracks hydrated workspace state', () => {
    expect(MAX_HYDRATED_WORKSPACES).toBeGreaterThanOrEqual(2);
    const { store } = makeStore();
    expect(store.getState().hydrated).toBe(false);
    expect(store.getState().hydratedWorkspaceIds).toEqual([]);
  });

  it('reconciles remote workspace stroke batches (puts and deletes)', () => {
    const { store } = makeStore();
    const targetId = 'doc:ws-1';
    store.setState({ hydratedWorkspaceIds: ['ws-1'] });
    store.getState().beginRemoteWorkspaceBatches('ws-1');

    const remoteStroke: Stroke = {
      id: 'remote-s1',
      targetId,
      layerId: 'tool:pen',
      points: [{ x: 0, y: 0, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 100 }],
      brush: { id: 'gel-1', name: 'Gel', kind: 'gel', color: '#000000', size: 2, opacity: 1, smoothing: 0.2 },
      bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
      cluster_id: null,
      dirty: false,
      createdAt: 100,
      updatedAt: 100,
    };

    store.getState().applyRemoteWorkspaceBatch('ws-1', {
      collection: 'strokes',
      puts: [remoteStroke],
      documentIds: new Set(['ws-1']),
    });
    expect(store.getState().strokesByTarget[targetId]).toHaveLength(1);
    expect(store.getState().strokesByTarget[targetId]?.[0]?.id).toBe('remote-s1');

    store.getState().applyRemoteWorkspaceBatch('ws-1', {
      collection: 'strokes',
      deleteIds: ['remote-s1'],
      documentIds: new Set(['ws-1']),
    });
    expect(store.getState().strokesByTarget[targetId] ?? []).toHaveLength(0);
  });
});
