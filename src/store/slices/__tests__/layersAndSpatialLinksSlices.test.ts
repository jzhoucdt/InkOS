import { describe, expect, it } from 'vitest';
import { create } from 'zustand';
import { createDefaultLayers } from '../../layers';
import { createHistorySlice } from '../historySlice';
import { authorFilterHelper, createLayersSlice, selectDocumentLayers } from '../layersSlice';
import { createSpatialLinksSlice } from '../spatialLinksSlice';
import type { InkStore } from '../types';
import type { SpatialLink, Stroke } from '../../../types/ink';
import { createTestRuntime } from './testHelpers';

function makeStore() {
  const runtime = createTestRuntime();
  return create<InkStore>()((set, get) => {
    runtime.savePreferences = (patch) => set(patch as Partial<InkStore>);
    return {
      documents: [],
      activeTabId: null,
      layers: createDefaultLayers(),
      layerMode: 'auto',
      activeLayerId: null,
      ...createLayersSlice(set, get, runtime),
      ...createHistorySlice(set, get, runtime),
      ...createSpatialLinksSlice(set, get, runtime),
    } as unknown as InkStore;
  });
}

describe('layersSlice & spatialLinksSlice', () => {
  it('toggles layer visibility, opacity, lock, and filters authors', () => {
    const store = makeStore();
    const layers = selectDocumentLayers(store.getState(), 'default');
    expect(layers.length).toBeGreaterThan(0);

    const penLayer = layers.find((l) => l.id === 'tool:pen') ?? layers[0];
    store.getState().setLayerVisibility(penLayer.id, false);
    expect(store.getState().layers.find((l) => l.id === penLayer.id)?.visible).toBe(false);

    store.getState().setLayerOpacity(penLayer.id, 0.5);
    expect(store.getState().layers.find((l) => l.id === penLayer.id)?.opacity).toBe(0.5);

    store.getState().setLayerLocked(penLayer.id, true);
    expect(store.getState().layers.find((l) => l.id === penLayer.id)?.locked).toBe(true);

    const filter = authorFilterHelper(['user-a'], store.getState().layers);
    const strokeA = { id: 'a', authorUserId: 'user-a', layerId: penLayer.id } as Stroke;
    const strokeB = { id: 'b', authorUserId: 'user-b', layerId: penLayer.id } as Stroke;
    expect(filter(strokeA)).toBe(false);
    expect(filter(strokeB)).toBe(true);
  });

  it('creates, reboxes, and deletes spatial links', () => {
    const store = makeStore();
    const link: SpatialLink = {
      id: 'link-1',
      workspaceId: 'ws-1',
      kind: 'link',
      from: { docId: 'doc-1', targetId: 'doc:doc-1', bbox: { minX: 0, minY: 0, maxX: 40, maxY: 40 }, kind: 'canvas-selection' },
      to: { docId: 'doc-2', targetId: 'doc:doc-2', bbox: { minX: 10, minY: 10, maxX: 50, maxY: 50 }, kind: 'canvas-selection' },
      label: 'Link 1',
      createdAt: 1000,
    };
    store.getState().addSpatialLink(link);
    expect(store.getState().spatialLinks).toHaveLength(1);

    store.getState().startSpatialLinkRebox({ linkId: link.id, side: 'from', targetId: 'doc:doc-1' });
    expect(store.getState().reboxingLink?.linkId).toBe(link.id);

    const updated = store.getState().commitSpatialLinkRebox('doc:doc-1', { minX: 5, minY: 5, maxX: 60, maxY: 60 });
    expect(updated).toBe(true);
    expect(store.getState().reboxingLink).toBeNull();
    expect(store.getState().spatialLinks[0]?.from.bbox.maxX).toBe(60);

    store.getState().deleteSpatialLink(link.id);
    expect(store.getState().spatialLinks).toHaveLength(0);
  });
});
