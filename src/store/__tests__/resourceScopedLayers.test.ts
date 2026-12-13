import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inkDb } from '../../db/inkDb';
import type { CanvasTargetId, Stroke } from '../../types/ink';
import { newDocument } from '../library';
import { selectCanUndo, selectDocumentLayers, useInkStore } from '../useInkStore';

const get = useInkStore.getState;
const workspaceId = 'layer-workspace';
const sourceId = 'layer-source';
const otherWorkspaceId = 'other-workspace';
const sourcePage = `pdf-page:${sourceId}:1` as const;
const companionPage = `pdf-scratch-page:${sourceId}:1` as const;
const canvasTarget = `workspace-canvas:${workspaceId}:notes` as const;

function document(docId: string) {
  return get().documents.find(({ id }) => id === docId)!;
}

function layers(docId: string) {
  return selectDocumentLayers(get(), docId);
}

function layer(docId: string, layerId: string) {
  return layers(docId).find(({ id }) => id === layerId);
}

function stroke(targetId: CanvasTargetId): Stroke {
  return {
    id: `ink:${targetId}`, targetId, layerId: 'tool:gel',
    brush: get().brushSlots.find(({ kind }) => kind === 'gel')!,
    points: [{ x: 1, y: 1, pressure: .5, timestamp: 1, tiltX: 0, tiltY: 0 }],
    bbox: { minX: 0, minY: 0, maxX: 2, maxY: 2 }, cluster_id: null, dirty: false, createdAt: 1, updatedAt: 1,
  };
}

describe('resource-scoped layer actions', () => {
  beforeEach(async () => {
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
    const documents = [
      newDocument('board', 'Workspace', workspaceId),
      { ...newDocument('pdf', 'Source', sourceId), parentWorkspaceId: workspaceId, pageCount: 1 },
      newDocument('board', 'Other workspace', otherWorkspaceId),
    ];
    await inkDb.documents.bulkPut(documents);
    useInkStore.setState({ documents, activeTabId: workspaceId, hydrated: true });
  });

  afterEach(async () => {
    await get().flushPersistence();
    await inkDb.delete();
  });

  it('uses the explicit owner for layer settings, selection, creation, naming and order', async () => {
    const activeDocument = document(workspaceId);
    const activeLayers = layers(workspaceId);
    get().toggleLayerVisibility('base', sourceId);
    expect(layer(sourceId, 'base')?.visible).toBe(false);
    get().setLayerVisibility('tool:pencil', false, sourceId);
    get().setLayerLocked('tool:pencil', true, sourceId);
    get().setLayerOpacity('tool:pencil', .35, sourceId);
    expect(layer(sourceId, 'tool:pencil')).toMatchObject({ visible: false, locked: true, opacity: .35 });

    const custom = get().createLayer(sourceId);
    expect(document(sourceId)).toMatchObject({ layerMode: 'manual', activeLayerId: custom });
    get().setLayerMode('auto', sourceId);
    expect(document(sourceId).layerMode).toBe('auto');
    get().selectLayer('tool:fountain', sourceId);
    expect(document(sourceId)).toMatchObject({ layerMode: 'manual', activeLayerId: 'tool:fountain' });
    get().renameLayer(custom, ' Source notes ', sourceId);
    get().reorderLayer(custom, 'tool:gel', sourceId);
    expect(document(sourceId).activeLayerId).toBe(custom);
    const sourceLayers = layers(sourceId);
    expect(sourceLayers[sourceLayers.findIndex(({ id }) => id === 'tool:gel') - 1]).toMatchObject({
      id: custom, name: 'Source notes',
    });
    expect(document(workspaceId)).toBe(activeDocument);
    expect(layers(workspaceId)).toEqual(activeLayers);

    await get().flushPersistence();
    expect(await inkDb.documents.get(sourceId)).toMatchObject({ layers: sourceLayers, layerMode: 'manual', activeLayerId: custom });
    expect(await inkDb.documents.get(workspaceId)).toEqual(activeDocument);
  });

  it('deletes and replays only ink owned by the explicit document in its workspace history', async () => {
    const pageInk = stroke(sourcePage);
    const companionInk = stroke(companionPage);
    const canvasInk = stroke(canvasTarget);
    for (const item of [pageInk, companionInk, canvasInk]) expect(get().addStroke(item)).toBe(true);
    useInkStore.setState({ activeTabId: otherWorkspaceId });

    get().deleteLayer('tool:gel', sourceId);
    expect(layer(sourceId, 'tool:gel')).toBeUndefined();
    expect(layer(workspaceId, 'tool:gel')).toBeDefined();
    expect(get().strokesByTarget[sourcePage]).toEqual([]);
    expect(get().strokesByTarget[companionPage]).toEqual([]);
    expect(get().strokesByTarget[canvasTarget]).toEqual([canvasInk]);
    expect(selectCanUndo(get())).toBe(false);
    expect(selectCanUndo(get(), undefined, workspaceId)).toBe(true);

    await get().flushPersistence();
    expect((await inkDb.documents.get(sourceId))?.layers?.some(({ id }) => id === 'tool:gel')).toBe(false);
    expect(await inkDb.strokes.get(pageInk.id)).toBeUndefined();
    expect(await inkDb.strokes.get(companionInk.id)).toBeUndefined();
    expect(await inkDb.strokes.get(canvasInk.id)).toEqual(canvasInk);

    get().undo(sourcePage);
    expect(layer(sourceId, 'tool:gel')).toBeDefined();
    expect(get().strokesByTarget[sourcePage]).toEqual([pageInk]);
    expect(get().strokesByTarget[companionPage]).toEqual([companionInk]);
    await get().flushPersistence();
    expect((await inkDb.documents.get(sourceId))?.layers?.some(({ id }) => id === 'tool:gel')).toBe(true);
    expect(await inkDb.strokes.get(pageInk.id)).toEqual(pageInk);
    expect(await inkDb.strokes.get(companionInk.id)).toEqual(companionInk);

    get().redo(companionPage);
    expect(layer(sourceId, 'tool:gel')).toBeUndefined();
    expect(get().strokesByTarget[sourcePage]).toEqual([]);
    expect(get().strokesByTarget[companionPage]).toEqual([]);
    expect(get().strokesByTarget[canvasTarget]).toEqual([canvasInk]);
    await get().flushPersistence();
    expect((await inkDb.documents.get(sourceId))?.layers?.some(({ id }) => id === 'tool:gel')).toBe(false);
  });

  it('keeps legacy action calls scoped to the active document', () => {
    const source = document(sourceId);
    get().setLayerOpacity('tool:gel', .6);
    const custom = get().createLayer();
    get().selectLayer('tool:pencil');

    expect(layer(workspaceId, 'tool:gel')?.opacity).toBe(.6);
    expect(layer(workspaceId, custom)).toBeDefined();
    expect(document(workspaceId)).toMatchObject({ layerMode: 'manual', activeLayerId: 'tool:pencil' });
    expect(document(sourceId)).toBe(source);
    expect(layer(sourceId, 'tool:gel')?.opacity).toBe(1);
  });
});
