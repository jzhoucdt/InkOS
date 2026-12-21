import { describe, expect, it } from 'vitest';
import { create } from 'zustand';
import { createDefaultLayers } from '../../layers';
import { createEntitiesSlice } from '../entitiesSlice';
import { createHistorySlice, MAX_HISTORY_BATCHES } from '../historySlice';
import { createLayersSlice } from '../layersSlice';
import type { InkStore } from '../types';
import type { CanvasTargetId, MarkdownNote, Stroke } from '../../../types/ink';
import { createTestRuntime } from './testHelpers';

function makeStroke(id: string, targetId: CanvasTargetId = 'board:test'): Stroke {
  return {
    id,
    targetId,
    layerId: 'tool:pen',
    points: [
      { x: 0, y: 0, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1 },
      { x: 10, y: 10, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 2 },
    ],
    brush: { id: 'gel-1', name: 'Gel', kind: 'gel', color: '#000000', size: 2, opacity: 1, smoothing: 0.2 },
    bbox: { minX: 0, minY: 0, maxX: 10, maxY: 10 },
    cluster_id: null,
    dirty: false,
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeNote(id: string, targetId: CanvasTargetId = 'board:test'): MarkdownNote {
  return {
    id,
    targetId,
    x: 20,
    y: 30,
    width: 200,
    height: 80,
    content: 'hello',
    collapsed: false,
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeComposedStore() {
  const runtime = createTestRuntime();
  return create<InkStore>()((set, get) => ({
    documents: [],
    activeTabId: null,
    spatialLinks: [],
    layers: createDefaultLayers(),
    layerMode: 'auto',
    activeLayerId: null,
    activeBrushPreset: { id: 'gel-1', name: 'Gel', kind: 'gel', color: '#000000', size: 2, opacity: 1, smoothing: 0.2 },
    brushSlots: [],
    wheelSlots: [],
    activeTool: 'gel',
    activeWheelSlotIndex: 0,
    magneticSnapEnabled: true,
    ...createLayersSlice(set, get, runtime),
    ...createHistorySlice(set, get, runtime),
    ...createEntitiesSlice(set, get, runtime),
  }) as unknown as InkStore);
}

describe('entitiesSlice & historySlice', () => {
  it('adds, selects, updates, and deletes strokes and notes with undo/redo', () => {
    const store = makeComposedStore();
    const targetId = 'board:test';
    const stroke = makeStroke('s1', targetId);
    const note = makeNote('n1', targetId);

    expect(store.getState().addStroke(stroke)).not.toBe(false);
    expect(store.getState().strokesByTarget[targetId]).toHaveLength(1);

    expect(store.getState().addNote(note)).not.toBe(false);
    expect(store.getState().notesByTarget[targetId]).toHaveLength(1);

    store.getState().updateNote(targetId, 'n1', { content: 'updated' });
    expect(store.getState().notesByTarget[targetId]?.[0]?.content).toBe('updated');

    store.getState().setTargetSelection(targetId, ['s1', 'n1']);
    expect(store.getState().selectionByTarget[targetId]).toEqual(['s1', 'n1']);

    store.getState().deleteSelection(targetId, ['s1', 'n1']);
    expect(store.getState().strokesByTarget[targetId] ?? []).toHaveLength(0);
    expect(store.getState().notesByTarget[targetId] ?? []).toHaveLength(0);

    // Undo deletion restores both stroke and note
    store.getState().undo(targetId);
    expect(store.getState().strokesByTarget[targetId]).toHaveLength(1);
    expect(store.getState().notesByTarget[targetId]).toHaveLength(1);

    // Redo re-applies deletion
    store.getState().redo(targetId);
    expect(store.getState().strokesByTarget[targetId] ?? []).toHaveLength(0);
  });

  it('caps undo history batches at MAX_HISTORY_BATCHES', () => {
    const store = makeComposedStore();
    const targetId = 'board:cap';
    for (let i = 0; i < MAX_HISTORY_BATCHES + 10; i++) {
      store.getState().addStroke(makeStroke(`s-${i}`, targetId));
    }
    const past = store.getState().undoByTarget[targetId] ?? [];
    expect(past.length).toBeLessThanOrEqual(MAX_HISTORY_BATCHES);
  });
});
