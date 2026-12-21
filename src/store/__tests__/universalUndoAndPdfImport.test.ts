// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import Dexie, { type Table, type Transaction } from 'dexie';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { emptySelection, transformSelection, translate } from '../../canvas/geometry';
import { InkCanvas } from '../../canvas/InkCanvas';
import { WorkspaceExplorer } from '../../components/WorkspaceExplorer';
import { inkDb } from '../../db/inkDb';
import { insertImportedPageFrames } from '../../pdf/canvasPageFrameImport';
import { listPdfPages } from '../../pdf/pdfPageOrder';
import type { SyncCollection } from '../../sync/syncClient';
import { encodeStrokeForWire } from '../../sync/strokeCompactCodec';
import type {
  CanvasImage, CanvasPageFrame, CanvasTargetId, DocRefCard, InkDocument, MarkdownNote, PdfClipCard, SpatialLink, Stroke, VirtualPdfPage,
} from '../../types/ink';
import { useCollabStore } from '../collabStore';
import { autoLayerIdForBrush, createDefaultLayers } from '../layers';
import {
  addNamedCanvasToWorkspace, createWorkspaceGroup, deleteWorkspaceGroup, moveWorkspaceResourceToGroup, newDocument,
  removeWorkspaceResource, renameWorkspaceGroup, renameWorkspaceResource, reorderWorkspaceResources,
  setWorkspaceDockPreset, toggleWorkspaceGroupCollapsed,
} from '../library';
import { clipLinkId, docRefLinkId } from '../spatialLinks';
import { selectCanRedo, selectCanUndo, selectDocumentLayers, useInkStore } from '../useInkStore';
import { resolveStudyWorkspace } from '../workspaceModel';

vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

const get = useInkStore.getState;
const workspaceId = 'universal-undo';
const sourceId = 'chapter';
const targetId = 'board:universal-undo';
const otherTarget = 'workspace-canvas:universal-undo:second';
const bbox = { minX: 0, minY: 0, maxX: 20, maxY: 30 };
const brushKeys = ['highlighter', 'pencil', 'gel', 'fountain', 'engineering', 'neon'] as const;
const image: CanvasImage = {
  id: 'image', targetId, x: 10, y: 20, width: 200, height: 120,
  imageDataUrl: 'data:image/png;base64,AA==', createdAt: 1,
};
const frame: CanvasPageFrame = {
  id: 'frame', targetId, docId: sourceId, page: 1, x: 10, y: 20, w: 612, h: 792, z: 0, createdAt: 1,
};
const clip: PdfClipCard = { ...image, id: 'clip', sourceDocId: sourceId, sourcePage: 1, sourceRect: bbox };
const note: MarkdownNote = {
  id: 'note', targetId, x: 5, y: 12, width: 200, height: 120, content: 'Original note', collapsed: false,
  createdAt: 1, updatedAt: 1,
};
const ref: DocRefCard = {
  id: 'reference', targetId, docId: sourceId, titleSnapshot: 'Chapter', x: 40, y: 60, width: 240, height: 144,
  createdAt: 1, updatedAt: 1,
};
const link: SpatialLink = {
  id: 'spatial-link', workspaceId, label: 'Original link', kind: 'link', createdAt: 1,
  from: { docId: workspaceId, targetId, bbox, kind: 'canvas-selection' },
  to: { docId: sourceId, targetId: 'pdf-page:chapter:1', bbox, kind: 'pdf-region', pageNumber: 1 },
};

function stroke(id: string, target: CanvasTargetId = targetId): Stroke {
  return {
    id, targetId: target, layerId: 'tool:gel', brush: get().brushSlots.find(({ kind }) => kind === 'gel')!,
    points: [{ x: 10, y: 15, pressure: 0.5, timestamp: 1, tiltX: 0, tiltY: 0 }],
    bbox, cluster_id: null, dirty: false, createdAt: 1, updatedAt: 1,
  };
}

function currentDocument(id = workspaceId): InkDocument {
  return get().documents.find((doc) => doc.id === id)!;
}

function layers() {
  return selectDocumentLayers(get(), workspaceId);
}

function selection() {
  return get().selectionByTarget[targetId] ?? [];
}

function toolSnapshot() {
  const { activeTool, activeBrushPreset, activeWheelSlotIndex } = get();
  return { activeTool, activeBrushPreset, activeWheelSlotIndex };
}

function structure() {
  const { resources, groups } = resolveStudyWorkspace(currentDocument(), get().documents);
  return { resources, groups: groups ?? [] };
}

async function pendingOperation(collection: SyncCollection, entityId: string) {
  const operations = await inkDb.syncOps.where('[collection+entityId]').equals([collection, entityId]).toArray();
  expect(operations).toHaveLength(1);
  return operations[0];
}

async function expectPersisted<T extends { id: string }>(
  collection: SyncCollection, table: Pick<Table<T, string>, 'get'>, id: string, value: T | undefined,
) {
  const persisted = await table.get(id);
  const inlineImage = value && (collection === 'images' || collection === 'clips') &&
    'imageDataUrl' in value && typeof value.imageDataUrl === 'string' && value.imageDataUrl.startsWith('data:image/');
  if (inlineImage) {
    expect(persisted).toMatchObject({ ...value, imageDataUrl: '',
      imageSha256: expect.stringMatching(/^[a-f0-9]{64}$/), imageMime: expect.stringMatching(/^image\//),
      imageBytes: expect.any(Number) });
    expect((persisted as unknown as { imageBytes: number }).imageBytes).toBeGreaterThan(0);
  } else expect(persisted).toEqual(value);
  const operation = await pendingOperation(collection, id);
  expect(operation).toMatchObject({ documentId: workspaceId, action: value ? 'put' : 'delete' });
  expect(operation.value).toEqual(collection === 'strokes' && value
    ? encodeStrokeForWire(value as unknown as Stroke) : persisted);
}

async function expectPersistedStructure() {
  const expected = structure();
  await get().flushPersistence();
  expect((await inkDb.documents.get(workspaceId))?.workspace).toMatchObject(expected);
  expect(await pendingOperation('documents', workspaceId)).toMatchObject({
    action: 'put', value: { workspace: expected },
  });
}

beforeEach(async () => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  useInkStore.setState(useInkStore.getInitialState(), true);
  await inkDb.open();
  const board = { ...newDocument('board', 'Canvas', workspaceId), layers: createDefaultLayers(),
    layerMode: 'auto' as const, activeLayerId: 'tool:gel' };
  const source = { ...newDocument('pdf', '第12章 振动.pdf', sourceId), parentWorkspaceId: workspaceId, pageCount: 4 };
  const documents = [board, source];
  await inkDb.documents.bulkPut(documents);
  useInkStore.setState({ documents, activeTabId: workspaceId, libraryReady: true, hydrated: true });
});

describe('content-addressed image persistence', () => {
  it('stores image bytes separately while retaining inline pixels in the live canvas state', async () => {
    const imageDataUrl = `data:image/png;base64,${'aGVsbG8A'.repeat(16_384)}`;
    const canvasImage = { ...image, id: 'content-addressed-image', imageDataUrl };
    const clipCard = { ...clip, id: 'content-addressed-clip', imageDataUrl };
    expect(get().addImage(canvasImage)).toBe(true);
    expect(get().addClipCard(clipCard)).toBe(true);
    await get().flushPersistence();

    const imageOp = await pendingOperation('images', canvasImage.id);
    const clipOp = await pendingOperation('clips', clipCard.id);
    const imageValue = imageOp.value as CanvasImage;
    const clipValue = clipOp.value as PdfClipCard;
    expect(imageValue).toMatchObject({ imageDataUrl: '', imageSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      imageMime: 'image/png', imageBytes: expect.any(Number) });
    expect(clipValue).toMatchObject({ imageDataUrl: '', imageSha256: imageValue.imageSha256,
      imageMime: 'image/png', imageBytes: imageValue.imageBytes });
    expect(imageValue.imageBytes).toBeGreaterThan(90_000);
    expect(JSON.stringify(imageOp)).not.toContain('base64');
    expect(JSON.stringify(clipOp)).not.toContain('base64');
    expect(1 - JSON.stringify(imageOp).length / JSON.stringify(canvasImage).length).toBeGreaterThan(0.99);
    expect(1 - JSON.stringify(clipOp).length / JSON.stringify(clipCard).length).toBeGreaterThan(0.99);
    expect(await inkDb.blobs.get(imageValue.imageSha256!)).toBeDefined();
    expect(get().imagesByTarget[targetId].find(({ id }) => id === canvasImage.id)?.imageDataUrl).toBe(imageDataUrl);
    expect(get().clipsByTarget[targetId].find(({ id }) => id === clipCard.id)?.imageDataUrl).toBe(imageDataUrl);
  });
});

afterEach(async () => {
  useCollabStore.setState(useCollabStore.getInitialState(), true);
  await get().flushPersistence();
  await inkDb.delete();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('PDF page history', () => {
  const visiblePages = () => {
    const { pageCount, virtualPages, hiddenPages } = currentDocument(sourceId);
    return listPdfPages(pageCount, virtualPages, hiddenPages).map(({ id }) => id);
  };

  it('replays page insertion and deletion through workspace and target undo while preserving stable annotations', async () => {
    const pageTarget = `pdf-page:${sourceId}:1`;
    const annotation = stroke('pdf-page-ink', pageTarget);
    const virtual: VirtualPdfPage = { id: 5, afterPage: 1, paper: 'grid' };
    expect(get().addStroke(annotation)).toBe(true);
    const originalAnnotations = get().strokesByTarget[pageTarget];

    expect(get().updatePdfPages(sourceId, { virtualPages: [virtual] })).toBe(true);
    virtual.afterPage = 4;
    expect(visiblePages()).toEqual([1, 5, 2, 3, 4]);
    expect(get().updatePdfPages(sourceId, { hiddenPages: [1] })).toBe(true);
    expect(visiblePages()).toEqual([5, 2, 3, 4]);
    expect(get().updatePdfPages(sourceId, { virtualPages: [], hiddenPages: [3, 2, 1, 3, 0, 1.5, 5] })).toBe(true);
    expect(visiblePages()).toEqual([4]);
    expect(currentDocument(sourceId).hiddenPages).toEqual([1, 2, 3]);

    for (const pages of [[5, 2, 3, 4], [1, 5, 2, 3, 4], [1, 2, 3, 4]]) {
      get().undo(pageTarget);
      expect(visiblePages()).toEqual(pages);
      expect(get().strokesByTarget[pageTarget]).toEqual(originalAnnotations);
    }
    for (const pages of [[1, 5, 2, 3, 4], [5, 2, 3, 4], [4]]) {
      get().redo(undefined, workspaceId);
      expect(visiblePages()).toEqual(pages);
      expect(get().strokesByTarget[pageTarget]).toEqual(originalAnnotations);
    }

    await get().flushPersistence();
    expect(await inkDb.documents.get(sourceId)).toMatchObject({ pageCount: 4, virtualPages: [], hiddenPages: [1, 2, 3] });
    expect(await pendingOperation('documents', sourceId)).toMatchObject({ action: 'put', value: { hiddenPages: [1, 2, 3] } });
    expect(await inkDb.strokes.get(annotation.id)).toEqual(originalAnnotations[0]);
  });

  it('rejects removing the final original or virtual page and avoids adding no-op history', () => {
    const allOriginalPages = [1, 2, 3, 4];
    expect(get().updatePdfPages(sourceId, { hiddenPages: allOriginalPages })).toBe(false);
    expect(visiblePages()).toEqual(allOriginalPages);
    expect(selectCanUndo(get(), undefined, workspaceId)).toBe(false);

    expect(get().updatePdfPages(sourceId, {
      virtualPages: [{ id: 5, afterPage: 2, paper: 'blank' }], hiddenPages: allOriginalPages,
    })).toBe(true);
    expect(get().updatePdfPages(sourceId, { virtualPages: [] })).toBe(false);
    expect(get().updatePdfPages(sourceId, { hiddenPages: [4, 3, 2, 1, 1, -1, 5] })).toBe(false);
    expect(visiblePages()).toEqual([5]);
    expect(get().workspaceUndoById[workspaceId]).toHaveLength(1);
  });
});

describe('PDF import to canvas', () => {
  it.each(['auto', 'manual'] as const)('puts PDF pages below ink in %s mode and atomically replays layers, frames and selection', async (mode) => {
    const custom = get().createLayer();
    get().reorderLayer(custom, 'tool:images');
    get().selectLayer(custom);
    expect(get().addStroke(stroke('existing-ink'))).toBe(true);
    get().setLayerMode(mode);
    get().setActiveTool('fountain');
    expect(get().addPageFrame(frame)).toBe(true);
    get().setTargetSelection(targetId, ['existing-ink', frame.id]);

    const beforeLayers = layers();
    const beforeTool = toolSnapshot();
    const beforeDocument = currentDocument();
    const beforeHistory = get().undoByTarget[targetId].length;
    const handwritingLayer = mode === 'manual' ? custom : autoLayerIdForBrush(beforeTool.activeBrushPreset.kind);

    expect(insertImportedPageFrames(targetId, sourceId, [
      { page: 1, w: 612, h: 792 }, { page: 2, w: 612, h: 792 },
    ], { center: { x: 50, y: 100 } })).toBe(true);
    const afterLayers = layers();
    const pdfLayer = afterLayers.find(({ isPdfImportLayer }) => isPdfImportLayer)!;
    expect(pdfLayer).toEqual({
      id: expect.stringMatching(/^pdf:/), name: '第12章 振动', visible: true, locked: false, opacity: 1, isPdfImportLayer: true,
    });
    for (const layerId of [custom, handwritingLayer, ...brushKeys.map((key) => `tool:${key}`)]) {
      expect(afterLayers.indexOf(pdfLayer)).toBeLessThan(afterLayers.findIndex(({ id }) => id === layerId));
    }
    expect(currentDocument()).toMatchObject({ layerMode: mode, activeLayerId: beforeDocument.activeLayerId });
    const [existing, ...imported] = get().pageFramesByTarget[targetId];
    expect(existing.id).toBe(frame.id);
    expect(imported.map(({ page, layerId }) => ({ page, layerId }))).toEqual([
      { page: 1, layerId: pdfLayer.id }, { page: 2, layerId: pdfLayer.id },
    ]);
    const importedIds = imported.map(({ id }) => id);
    expect(selection()).toEqual(importedIds);
    const afterTool = toolSnapshot();
    expect(afterTool.activeTool).toBe('select-lasso');
    expect(get().undoByTarget[targetId]).toHaveLength(beforeHistory + 1);
    expect(get().undoByTarget[targetId].at(-1)?.map(({ collection }) => collection)).toEqual(['layers', 'pageFramesByTarget', 'selection']);

    await get().flushPersistence();
    for (const page of imported) await expectPersisted('pageFrames', inkDb.pageFrames, page.id, page);
    get().undo(targetId);
    expect(layers()).toEqual(beforeLayers);
    expect(get().pageFramesByTarget[targetId]).toEqual([existing]);
    expect(selection()).toEqual(['existing-ink', frame.id]);
    expect(toolSnapshot()).toEqual(beforeTool);
    await get().flushPersistence();
    for (const id of importedIds) await expectPersisted('pageFrames', inkDb.pageFrames, id, undefined);
    expect(await inkDb.documents.get(workspaceId)).toMatchObject({
      layers: beforeLayers, layerMode: mode, activeLayerId: beforeDocument.activeLayerId,
    });
    expect(await pendingOperation('documents', workspaceId)).toMatchObject({ action: 'put', value: { layers: beforeLayers } });

    get().redo(targetId);
    expect(layers()).toEqual(afterLayers);
    expect(get().pageFramesByTarget[targetId]).toEqual([existing, ...imported]);
    expect(selection()).toEqual(importedIds);
    expect(toolSnapshot()).toEqual(afterTool);
    await get().flushPersistence();
    for (const page of imported) await expectPersisted('pageFrames', inkDb.pageFrames, page.id, page);
    expect(await inkDb.documents.get(workspaceId)).toMatchObject({ layers: afterLayers });
    expect(await pendingOperation('documents', workspaceId)).toMatchObject({ action: 'put', value: { layers: afterLayers } });

    get().setActiveTool('select-rect');
    expect(get().importPageFramesToCanvas(targetId, sourceId, [{ ...frame, id: 'repeat-import' }])).toBe(true);
    expect(layers().filter(({ isPdfImportLayer }) => isPdfImportLayer).map(({ name }) => name).sort())
      .toEqual(['第12章 振动', '第12章 振动 (2)']);
    expect(selection()).toEqual(['repeat-import']);
    expect(get().activeTool).toBe('select-rect');
    expect(get().addStroke(stroke('new-ink'))).toBe(true);
    expect(get().strokesByTarget[targetId].at(-1)?.layerId).toBe(mode === 'manual' ? custom : 'tool:gel');
  });

  it('preserves the handwriting fallback when the previous manual active layer is missing', () => {
    const before = currentDocument();
    useInkStore.setState(({ documents }) => ({ documents: documents.map((doc) => doc === before
      ? { ...doc, layerMode: 'manual', activeLayerId: 'missing-layer' } : doc) }));
    expect(get().importPageFramesToCanvas(targetId, sourceId, [frame])).toBe(true);
    expect(currentDocument()).toMatchObject({ layerMode: 'manual', activeLayerId: 'missing-layer' });
    expect(get().addStroke(stroke('new-ink'))).toBe(true);
    const order = layers().map(({ id }) => id);
    const pdfId = get().pageFramesByTarget[targetId][0].layerId!;
    expect(order.indexOf(pdfId)).toBeLessThan(order.indexOf(get().strokesByTarget[targetId][0].layerId));
  });

  it('recreates a missing auto brush layer above the imported PDF on an older layer layout', () => {
    const defaults = createDefaultLayers();
    const legacyOrder = ['base', 'tool:text', 'tool:gel'].map((id) => defaults.find((layer) => layer.id === id)!);
    useInkStore.setState(({ documents }) => ({ documents: documents.map((doc) => doc.id === workspaceId
      ? { ...doc, layers: legacyOrder } : doc) }));
    get().setActiveTool('gel');
    expect(get().importPageFramesToCanvas(targetId, sourceId, [frame])).toBe(true);
    const pdfId = get().pageFramesByTarget[targetId][0].layerId!;
    expect(layers().map(({ id }) => id)).toEqual(['base', 'tool:text', pdfId, 'tool:gel']);

    const brush = get().brushSlots.find(({ kind }) => kind === 'fountain')!;
    expect(get().addStroke({ ...stroke('new-fountain-ink'), brush })).toBe(true);
    const order = layers().map(({ id }) => id);
    expect(get().strokesByTarget[targetId][0].layerId).toBe('tool:fountain');
    expect(order.indexOf(pdfId)).toBeLessThan(order.indexOf('tool:fountain'));
  });

  it('rejects empty, invalid, repeated and read-only imports without changing history or content', async () => {
    expect(get().addPageFrame(frame)).toBe(true);
    const next = { ...frame, id: 'new-frame' };
    const before = get();
    expect(get().importPageFramesToCanvas(targetId, sourceId, [])).toBe(false);
    expect(get().importPageFramesToCanvas(targetId, sourceId, [next, next])).toBe(false);
    expect(get().importPageFramesToCanvas(targetId, sourceId, [next, frame])).toBe(false);
    expect(get().importPageFramesToCanvas(targetId, sourceId, [{ ...next, targetId: otherTarget }])).toBe(false);
    expect(get().importPageFramesToCanvas(targetId, 'missing', [next])).toBe(false);
    expect(get().importPageFramesToCanvas(targetId, workspaceId, [next])).toBe(false);
    useCollabStore.setState({ mode: 'guest', permission: 'view' });
    expect(get().importPageFramesToCanvas(targetId, sourceId, [next])).toBe(false);
    expect(get()).toBe(before);
    useCollabStore.setState(useCollabStore.getInitialState(), true);
    await get().flushPersistence();
    expect(await inkDb.pageFrames.toArray()).toEqual(get().pageFramesByTarget[targetId]);
    expect(await inkDb.syncOps.where('[collection+entityId]').equals(['pageFrames', next.id]).count()).toBe(0);
  });
});

describe('canvas object and spatial link history', () => {
  it('round-trips image drops, mixed transforms, individual updates and deletes through IndexedDB and sync', async () => {
    const secondImage = { ...image, id: 'second-image', x: 200 };
    expect(get().addImagesBatch(targetId, [image, secondImage])).toBe(true);
    expect(get().undoByTarget[targetId]).toHaveLength(1);
    await get().flushPersistence();
    get().undo(targetId);
    expect(get().imagesByTarget[targetId]).toEqual([]);
    await get().flushPersistence();
    for (const id of [image.id, secondImage.id]) await expectPersisted('images', inkDb.images, id, undefined);
    get().redo(targetId);
    expect(get().imagesByTarget[targetId].map(({ id }) => id)).toEqual([image.id, secondImage.id]);
    await get().flushPersistence();
    for (const value of get().imagesByTarget[targetId]) await expectPersisted('images', inkDb.images, value.id, value);

    expect(get().addPageFrame(frame)).toBe(true);
    expect(get().addClipCard(clip)).toBe(true);
    expect(get().addDocRefCard(ref)).toBe(true);
    expect(get().addNote(note)).toBe(true);
    const read = () => ({
      ...emptySelection, images: get().imagesByTarget[targetId], pageFrames: get().pageFramesByTarget[targetId],
      clips: get().clipsByTarget[targetId], docRefs: get().docRefsByTarget[targetId], notes: get().notesByTarget[targetId],
    });
    const linkedIds = [clipLinkId(clip.id), docRefLinkId(ref.id)];
    const assertStored = async (value: ReturnType<typeof read>) => {
      await get().flushPersistence();
      await expectPersisted('images', inkDb.images, image.id, value.images[0]);
      await expectPersisted('images', inkDb.images, secondImage.id, value.images[1]);
      await expectPersisted('pageFrames', inkDb.pageFrames, frame.id, value.pageFrames[0]);
      await expectPersisted('clips', inkDb.clips, clip.id, value.clips[0]);
      await expectPersisted('docRefs', inkDb.docRefs, ref.id, value.docRefs[0]);
      await expectPersisted('notes', inkDb.notes, note.id, value.notes[0]);
      for (const id of linkedIds) {
        await expectPersisted('spatialLinks', inkDb.spatialLinks, id, get().spatialLinks.find((entry) => entry.id === id));
      }
    };
    const before = read();
    const shifted = transformSelection(before, translate(32, 48));
    get().transformSelection(targetId, shifted);
    const moved = read();
    const collections = ['images', 'pageFrames', 'clips', 'docRefs', 'notes'] as const;
    for (const collection of collections) {
      expect(moved[collection].map(({ x, y }) => ({ x, y }))).toEqual(
        before[collection].map(({ x, y }) => ({ x: x + 32, y: y + 48 })),
      );
    }
    const roundTrip = async (previous: ReturnType<typeof read>, next: ReturnType<typeof read>) => {
      get().undo(targetId);
      expect(read()).toEqual(previous);
      await assertStored(previous);
      get().redo(targetId);
      expect(read()).toEqual(next);
      await assertStored(next);
    };
    await roundTrip(before, moved);

    const updates = [
      () => get().updateImage(targetId, image.id, { width: 260 }),
      () => get().updatePageFrame(targetId, frame.id, { rotation: 0.4 }),
      () => get().updateClipCard(targetId, clip.id, { y: 440 }),
      () => get().updateDocRefCard(targetId, ref.id, { previewMode: 'fit' }),
      () => get().updateNote(targetId, note.id, { content: 'Updated note' }),
    ];
    for (const update of updates) {
      const previous = read();
      update();
      const next = read();
      expect(next).not.toEqual(previous);
      await roundTrip(previous, next);
    }
    const updated = read();
    expect(updated.images[0].width).toBe(260);
    expect(updated.pageFrames[0].rotation).toBe(0.4);
    expect(updated.clips[0].y).toBe(440);
    expect(updated.docRefs[0].previewMode).toBe('fit');
    expect(updated.notes[0].content).toBe('Updated note');
    get().deleteSelection(targetId, [image.id, secondImage.id, frame.id, clip.id, ref.id, note.id]);
    const deleted = read();
    for (const collection of collections) expect(deleted[collection]).toEqual([]);
    expect(get().spatialLinks).toEqual([]);
    await roundTrip(updated, deleted);
    expect(get().spatialLinks).toEqual([]);
  });

  it('replays every direct spatial link mutation and coalesces the pending sync state for each link', async () => {
    const read = () => get().spatialLinks.find(({ id }) => id === link.id);
    const roundTrip = async (edit: () => unknown, expected?: Partial<SpatialLink>) => {
      const before = read();
      edit();
      const after = read();
      if (expected) expect(after).toMatchObject(expected);
      else expect(after).toBeUndefined();
      expect(after).not.toEqual(before);
      get().undo(targetId);
      expect(read()).toEqual(before);
      await get().flushPersistence();
      await expectPersisted('spatialLinks', inkDb.spatialLinks, link.id, before);
      get().redo(targetId);
      expect(read()).toEqual(after);
      await get().flushPersistence();
      await expectPersisted('spatialLinks', inkDb.spatialLinks, link.id, after);
    };
    await roundTrip(() => get().addSpatialLink(link), link);
    await roundTrip(() => get().updateSpatialAnchorOffset(link.id, 'from', { dx: 11, dy: -8 }),
      { from: { ...link.from, badgeOffset: { dx: 11, dy: -8 } } });
    await roundTrip(() => get().renameSpatialLink(link.id, ' Renamed '), { label: 'Renamed' });
    await roundTrip(() => get().updateSpatialLink(link.id, { label: 'Updated' }), { label: 'Updated' });
    await roundTrip(() => get().updateSpatialAnchorRegion(link.id, 'from', bbox, ['reference']),
      { from: { ...read()!.from, elementIds: ['reference'] } });
    const reboxed = { ...bbox, maxX: 70, maxY: 90 };
    await roundTrip(() => {
      get().startSpatialLinkRebox({ linkId: link.id, side: 'to', targetId: link.to.targetId });
      expect(get().commitSpatialLinkRebox(link.to.targetId, reboxed)).toBe(true);
    }, { to: { ...link.to, bbox: reboxed } });
    const depth = get().workspaceUndoById[workspaceId].length;
    get().updateSpatialLink(link.id, { label: 'Updated' });
    get().updateSpatialAnchorOffset(link.id, 'from', { dx: 11, dy: -8 });
    expect(get().workspaceUndoById[workspaceId]).toHaveLength(depth);
    await roundTrip(() => get().deleteSpatialLink(link.id));
    get().addSpatialLink({ ...link, id: 'lazy-clip-link', kind: 'clip' }, { recordHistory: false });
    expect(get().workspaceUndoById[workspaceId]).toHaveLength(depth + 1);

    get().startLinkingDraft({ workspaceId, source: link.from, suggestedLabel: 'Draft' });
    const completed = get().completeLinkingDraft(link.to, 'Completed')!;
    expect(completed.label).toBe('Completed');
    get().undo(targetId);
    await get().flushPersistence();
    await expectPersisted('spatialLinks', inkDb.spatialLinks, completed.id, undefined);
    get().redo(targetId);
    await get().flushPersistence();
    await expectPersisted('spatialLinks', inkDb.spatialLinks, completed.id, completed);
  });

  it('restores a deleted clip with its edited link metadata and keeps its chronology after a silent image upgrade', async () => {
    expect(get().addClipCard(clip)).toBe(true);
    const id = clipLinkId(clip.id);
    const readLink = () => get().spatialLinks.find((entry) => entry.id === id);
    get().renameSpatialLink(id, 'Annotated source');
    get().updateSpatialAnchorOffset(id, 'to', { dx: 27, dy: -14 });
    const editedLink = readLink();
    expect(editedLink).toMatchObject({ label: 'Annotated source', to: { badgeOffset: { dx: 27, dy: -14 } } });

    get().deleteClipCard(targetId, clip.id);
    expect(get().clipsByTarget[targetId]).toEqual([]);
    expect(readLink()).toBeUndefined();
    await get().flushPersistence();
    await expectPersisted('clips', inkDb.clips, clip.id, undefined);
    await expectPersisted('spatialLinks', inkDb.spatialLinks, id, undefined);

    get().undo(targetId);
    expect(readLink()).toEqual(editedLink);
    const imageDataUrl = 'data:image/png;base64,AQ==';
    get().updateClipCard(targetId, clip.id, { imageDataUrl }, { silentImageUpgrade: true });
    const upgraded = get().clipsByTarget[targetId][0];
    expect(upgraded.imageDataUrl).toBe(imageDataUrl);
    expect(readLink()).toEqual(editedLink);
    get().undo(targetId);
    expect(readLink()?.to.badgeOffset).toBeUndefined();
    expect(readLink()?.label).toBe('Annotated source');
    expect(get().clipsByTarget[targetId]).toEqual([upgraded]);
    get().redo(targetId);
    expect(readLink()).toEqual(editedLink);

    get().redo(targetId);
    expect(get().clipsByTarget[targetId]).toEqual([]);
    expect(readLink()).toBeUndefined();
    get().undo(targetId);
    expect(get().clipsByTarget[targetId]).toEqual([upgraded]);
    expect(readLink()).toEqual(editedLink);
    await get().flushPersistence();
    await expectPersisted('clips', inkDb.clips, clip.id, upgraded);
    await expectPersisted('spatialLinks', inkDb.spatialLinks, id, editedLink);
  });
});

describe('workspace history', () => {
  it('replays Explorer structure in chronological order with strokes and preserves the current dock layout', async () => {
    const undo = () => get().undo(targetId);
    const redo = () => get().redo(targetId);
    const before = structure();
    const history: Array<{ structure: ReturnType<typeof structure>; strokes: string[] }> = [];
    const capture = () => ({
      structure: structure(), strokes: (get().strokesByTarget[targetId] ?? []).map(({ id }) => id),
    });
    history.push(capture());

    const group = (await createWorkspaceGroup(workspaceId, 'Reading'))!;
    expect(structure().groups.map(({ name }) => name)).toEqual(['Reading']);
    history.push(capture());

    const depth = get().workspaceUndoById[workspaceId].length;
    await createWorkspaceGroup(workspaceId, 'Reading', { reuseExisting: true });
    await setWorkspaceDockPreset(workspaceId, 'split-2');
    expect(get().workspaceUndoById[workspaceId]).toHaveLength(depth);
    const dockRoot = currentDocument().workspace?.dockRoot;
    expect(currentDocument().workspace?.dockPreset).toBe('split-2');

    expect(get().addStroke(stroke('between-groups'))).toBe(true);
    history.push(capture());
    await moveWorkspaceResourceToGroup(workspaceId, sourceId, group.id);
    expect(structure().resources.find(({ id }) => id === sourceId)?.groupId).toBe(group.id);
    history.push(capture());
    const orderedIds = [sourceId, ...structure().resources.filter(({ id }) => id !== sourceId).map(({ id }) => id)];
    await reorderWorkspaceResources(workspaceId, orderedIds);
    expect(structure().resources.map(({ id }) => id)).toEqual(orderedIds);
    history.push(capture());
    await renameWorkspaceGroup(workspaceId, group.id, 'Reference');
    expect(structure().groups[0].name).toBe('Reference');
    history.push(capture());
    await renameWorkspaceResource(workspaceId, sourceId, 'Chapter notes');
    expect(structure().resources.find(({ id }) => id === sourceId)?.label).toBe('Chapter notes');
    history.push(capture());
    await deleteWorkspaceGroup(workspaceId, group.id);
    expect(structure().groups).toEqual([]);
    history.push(capture());
    const added = await addNamedCanvasToWorkspace(workspaceId, 'Spare canvas');
    expect(structure().resources.find(({ id }) => id === added.id)?.label).toBe('Spare canvas');
    history.push(capture());
    await removeWorkspaceResource(workspaceId, added.id);
    expect(structure().resources.some(({ id }) => id === added.id)).toBe(false);
    history.push(capture());

    expect(selectCanUndo(get(), targetId)).toBe(true);
    expect(selectCanRedo(get(), targetId)).toBe(false);
    for (const expected of history.slice(0, -1).reverse()) {
      undo();
      expect(capture()).toEqual(expected);
      await expectPersistedStructure();
      if (!expected.strokes.length) await expectPersisted('strokes', inkDb.strokes, 'between-groups', undefined);
    }
    expect(structure()).toEqual(before);
    expect((await inkDb.documents.get(workspaceId))?.workspace?.groups).toEqual([]);
    expect(currentDocument().workspace?.dockRoot).toEqual(dockRoot);
    expect(selectCanUndo(get(), targetId)).toBe(false);
    expect(selectCanRedo(get(), targetId)).toBe(true);

    for (const expected of history.slice(1)) {
      redo();
      expect(capture()).toEqual(expected);
      await expectPersistedStructure();
      if (expected.strokes.length) {
        await expectPersisted('strokes', inkDb.strokes, 'between-groups', get().strokesByTarget[targetId][0]);
      }
    }
    expect(selectCanRedo(get(), targetId)).toBe(false);
    await createWorkspaceGroup(workspaceId, 'Local view preference');
    const expanded = structure().groups[0];
    const groupDepth = get().workspaceUndoById[workspaceId].length;
    await toggleWorkspaceGroupCollapsed(workspaceId, expanded.id);
    expect(structure().groups[0].collapsed).toBe(true);
    expect(get().workspaceUndoById[workspaceId]).toHaveLength(groupDepth);
  });

  it('restores or trashes a child and updates its workspace in the same document transaction', async () => {
    const group = (await createWorkspaceGroup(workspaceId, 'Chapter group'))!;
    await moveWorkspaceResourceToGroup(workspaceId, sourceId, group.id);
    const before = structure();
    await removeWorkspaceResource(workspaceId, sourceId);
    const trashedAt = currentDocument(sourceId).trashedAt;
    expect(trashedAt).toEqual(expect.any(Number));
    expect(structure().resources.some(({ id }) => id === sourceId)).toBe(false);
    const after = structure();
    await expectPersistedStructure();

    const transactions = new Map<string, Transaction>();
    const put = inkDb.documents.put.bind(inkDb.documents);
    vi.spyOn(inkDb.documents, 'put').mockImplementation((document, key) => {
      let transaction = Dexie.currentTransaction;
      while (transaction?.parent) transaction = transaction.parent;
      if (transaction) transactions.set(document.id, transaction);
      return put(document, key);
    });
    const assertReplay = async (expected: ReturnType<typeof structure>, expectedTrash: number | null) => {
      expect(currentDocument(sourceId).trashedAt).toBe(expectedTrash);
      expect(structure()).toEqual(expected);
      await expectPersistedStructure();
      expect(await inkDb.documents.get(sourceId)).toMatchObject({ trashedAt: expectedTrash });
      expect(await pendingOperation('documents', sourceId)).toMatchObject({ action: 'put', value: { trashedAt: expectedTrash } });
      expect(transactions.get(sourceId)).toBeDefined();
      expect(transactions.get(workspaceId)).toBe(transactions.get(sourceId));
      expect(transactions.get(workspaceId)?.storeNames).toEqual(expect.arrayContaining(['documents', inkDb.syncOps.name]));
      transactions.clear();
    };
    get().undo(undefined, workspaceId);
    await assertReplay(before, null);
    get().redo(undefined, workspaceId);
    await assertReplay(after, trashedAt);

    get().undo(undefined, workspaceId);
    const saved = removeWorkspaceResource(workspaceId, sourceId);
    expect(currentDocument(sourceId).trashedAt).toEqual(expect.any(Number));
    get().undo(undefined, workspaceId);
    await saved;
    await assertReplay(before, null);
  });

  it('clears cross-scope redo in the edited workspace and preserves batch ordering after a silent clip upgrade', async () => {
    await createWorkspaceGroup(workspaceId, 'Older edit');
    expect(get().addClipCard(clip)).toBe(true);
    get().updateClipCard(targetId, clip.id, { imageDataUrl: 'data:image/png;base64,AQ==' }, { silentImageUpgrade: true });
    get().undo(targetId);
    expect(get().clipsByTarget[targetId]).toEqual([]);
    expect(structure().groups.map(({ name }) => name)).toEqual(['Older edit']);
    get().undo(targetId);
    expect(structure().groups).toEqual([]);
    get().redo(targetId);
    expect(structure().groups.map(({ name }) => name)).toEqual(['Older edit']);
    get().redo(targetId);
    expect(get().clipsByTarget[targetId][0].imageDataUrl).toBe('data:image/png;base64,AQ==');

    get().undo(targetId);
    get().undo(targetId);
    await createWorkspaceGroup(workspaceId, 'New workspace edit');
    expect(selectCanRedo(get(), targetId)).toBe(false);
    get().undo(targetId);
    expect(get().addStroke(stroke('new-target-edit'))).toBe(true);
    expect(selectCanRedo(get(), targetId)).toBe(false);
    expect(get().workspaceRedoById[workspaceId] ?? []).toEqual([]);
  });

  it('routes Ctrl+Z and Ctrl+Y from the Explorer without a mounted canvas and leaves text editing shortcuts native', async () => {
    const group = (await createWorkspaceGroup(workspaceId, 'Keyboard history'))!;
    expect(get().addStroke(stroke('unmounted-stroke'))).toBe(true);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const container = document.createElement('div');
    container.className = 'study-workspace';
    document.body.append(container);
    const root = createRoot(container);
    const shortcut = (element: HTMLElement, key: string, shiftKey = false) => {
      const event = new KeyboardEvent('keydown', { key, ctrlKey: true, shiftKey, bubbles: true, cancelable: true });
      act(() => { element.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    try {
      await act(async () => root.render(createElement(CanvasInteractionProvider, {
        onOpenPdf: vi.fn(),
        children: createElement(WorkspaceExplorer, {
          workspaceId, config: resolveStudyWorkspace(currentDocument(), get().documents), documents: get().documents,
        }),
      })));
      const explorer = container.querySelector<HTMLElement>('#workspace-explorer')!;
      const input = document.createElement('input');
      const textarea = document.createElement('textarea');
      const select = document.createElement('select');
      const editable = document.createElement('div');
      const editableChild = document.createElement('span');
      const textbox = document.createElement('div');
      editable.setAttribute('contenteditable', 'true');
      editable.append(editableChild);
      textbox.setAttribute('role', 'textbox');
      explorer.append(input, textarea, select, editable, textbox);
      for (const control of [input, textarea, select, editableChild, textbox]) {
        expect(shortcut(control, 'z')).toBe(false);
        expect(structure().groups.map(({ id }) => id)).toEqual([group.id]);
      }
      expect(shortcut(explorer, 'z')).toBe(true);
      expect(structure().groups).toEqual([]);
      expect(get().strokesByTarget[targetId].map(({ id }) => id)).toEqual(['unmounted-stroke']);
      expect(shortcut(explorer, 'z')).toBe(false);
      expect(shortcut(input, 'y')).toBe(false);
      expect(shortcut(textarea, 'z', true)).toBe(false);
      expect(structure().groups).toEqual([]);
      expect(shortcut(explorer, 'y')).toBe(true);
      expect(structure().groups.map(({ id }) => id)).toEqual([group.id]);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});

describe('layer history', () => {
  it('replays layer properties, order and mode while coalescing a drag on the opacity slider', async () => {
    const snapshot = () => ({
      layers: layers(), layerMode: currentDocument().layerMode, activeLayerId: currentDocument().activeLayerId,
    });
    const history = [snapshot()];
    const id = get().createLayer();
    expect(currentDocument()).toMatchObject({ layerMode: 'manual', activeLayerId: id });
    history.push(snapshot());
    get().renameLayer(id, 'Sketches');
    expect(layers().find((layer) => layer.id === id)?.name).toBe('Sketches');
    history.push(snapshot());
    get().toggleLayerVisibility(id);
    expect(layers().find((layer) => layer.id === id)?.visible).toBe(false);
    history.push(snapshot());
    get().setLayerVisibility(id, true);
    expect(layers().find((layer) => layer.id === id)?.visible).toBe(true);
    history.push(snapshot());
    get().setLayerLocked(id, true);
    expect(layers().find((layer) => layer.id === id)?.locked).toBe(true);
    history.push(snapshot());
    const opacityDepth = get().workspaceUndoById[workspaceId].length;
    get().setLayerOpacity(id, 0.83);
    get().setLayerOpacity(id, 0.48);
    get().setLayerOpacity(id, 0.22);
    expect(layers().find((layer) => layer.id === id)?.opacity).toBe(0.22);
    expect(get().workspaceUndoById[workspaceId]).toHaveLength(opacityDepth + 1);
    history.push(snapshot());
    get().reorderLayer(id, 'tool:images');
    expect(layers()[1].id).toBe(id);
    history.push(snapshot());
    get().setLayerMode('auto');
    expect(currentDocument().layerMode).toBe('auto');
    history.push(snapshot());
    get().setLayerMode('auto');
    get().setLayerOpacity(id, 0.22);
    get().setLayerLocked(id, true);
    expect(get().workspaceUndoById[workspaceId]).toHaveLength(history.length - 1);

    for (const expected of history.slice(0, -1).reverse()) {
      get().undo(targetId);
      expect(snapshot()).toEqual(expected);
    }
    expect(selectCanUndo(get(), targetId)).toBe(false);
    await get().flushPersistence();
    expect(await inkDb.documents.get(workspaceId)).toMatchObject(history[0]);
    expect(await pendingOperation('documents', workspaceId)).toMatchObject({ action: 'put', value: history[0] });
    for (const expected of history.slice(1)) {
      get().redo(targetId);
      expect(snapshot()).toEqual(expected);
    }
    await get().flushPersistence();
    expect(await inkDb.documents.get(workspaceId)).toMatchObject(history.at(-1)!);
    expect(await pendingOperation('documents', workspaceId)).toMatchObject({ action: 'put', value: history.at(-1)! });
    expect(selectCanRedo(get(), targetId)).toBe(false);
    const depth = get().workspaceUndoById[workspaceId].length;
    get().selectLayer('tool:fountain');
    expect(currentDocument()).toMatchObject({ layerMode: 'manual', activeLayerId: 'tool:fountain' });
    expect(get().workspaceUndoById[workspaceId]).toHaveLength(depth);
  });

  it('restores a deleted layer and all its entities across targets without erasing target history', async () => {
    const id = get().createLayer();
    const other = stroke('second-stroke', otherTarget);
    const main = stroke('main-stroke');
    expect(get().addStroke(main)).toBe(true);
    expect(get().addStroke(other)).toBe(true);
    expect(get().addPageFrame({ ...frame, layerId: id })).toBe(true);
    expect(get().addImage(image)).toBe(true);
    expect(get().addNote(note)).toBe(true);
    expect(get().addClipCard(clip)).toBe(true);
    expect(get().addDocRefCard(ref)).toBe(true);
    const before = get();
    const storedLayers = layers();
    await before.flushPersistence();

    const assertEntities = async (restored: boolean) => {
      await get().flushPersistence();
      const state = get();
      expect(state.strokesByTarget[targetId]).toEqual(restored ? before.strokesByTarget[targetId] : []);
      expect(state.strokesByTarget[otherTarget]).toEqual(restored ? before.strokesByTarget[otherTarget] : []);
      expect(state.pageFramesByTarget[targetId]).toEqual(restored ? before.pageFramesByTarget[targetId] : []);
      expect(state.imagesByTarget[targetId]).toEqual(restored ? before.imagesByTarget[targetId] : []);
      expect(state.notesByTarget[targetId]).toEqual(restored ? before.notesByTarget[targetId] : []);
      expect(state.clipsByTarget[targetId]).toEqual(restored ? before.clipsByTarget[targetId] : []);
      expect(state.docRefsByTarget[targetId]).toEqual(restored ? before.docRefsByTarget[targetId] : []);
      await expectPersisted('strokes', inkDb.strokes, main.id, state.strokesByTarget[targetId][0]);
      await expectPersisted('strokes', inkDb.strokes, other.id, state.strokesByTarget[otherTarget][0]);
      await expectPersisted('pageFrames', inkDb.pageFrames, frame.id, state.pageFramesByTarget[targetId][0]);
      await expectPersisted('images', inkDb.images, image.id, state.imagesByTarget[targetId][0]);
      await expectPersisted('notes', inkDb.notes, note.id, state.notesByTarget[targetId][0]);
      await expectPersisted('clips', inkDb.clips, clip.id, state.clipsByTarget[targetId][0]);
      await expectPersisted('docRefs', inkDb.docRefs, ref.id, state.docRefsByTarget[targetId][0]);
      expect((await inkDb.documents.get(workspaceId))?.layers).toEqual(layers());
      expect(await pendingOperation('documents', workspaceId)).toMatchObject({ action: 'put', value: { layers: layers() } });
    };

    get().deleteLayer(id);
    expect(layers().some((layer) => layer.id === id)).toBe(false);
    expect(get().undoByTarget[targetId]).toEqual(before.undoByTarget[targetId]);
    expect(get().undoByTarget[otherTarget]).toEqual(before.undoByTarget[otherTarget]);
    await assertEntities(false);
    get().undo(otherTarget);
    expect(layers()).toEqual(storedLayers);
    expect(currentDocument().activeLayerId).toBe(id);
    await assertEntities(true);
    get().redo(targetId);
    expect(layers().some((layer) => layer.id === id)).toBe(false);
    await assertEntities(false);
    get().undo(targetId);
    get().undo(otherTarget);
    expect(get().strokesByTarget[otherTarget]).toEqual([]);
    expect(get().strokesByTarget[targetId]).toEqual(before.strokesByTarget[targetId]);
  });
});

describe('selection history', () => {
  it('restores accidental deselection, clears on redo, and leaves the preceding content edit immediately reachable', () => {
    expect(get().addStroke(stroke('first'))).toBe(true);
    expect(get().addStroke(stroke('second'))).toBe(true);
    get().setActiveTool('gel');
    get().setTargetSelection(targetId, ['first', 'second', 'first']);
    expect(selection()).toEqual(['first', 'second']);
    get().setTargetSelection(targetId, ['second', 'first']);
    expect(get().undoByTarget[targetId]).toHaveLength(2);
    get().setTargetSelection(targetId, []);
    expect(selection()).toEqual([]);
    expect(get().undoByTarget[targetId]).toHaveLength(3);
    get().undo(targetId);
    expect(new Set(selection())).toEqual(new Set(['first', 'second']));
    expect(get().activeTool).toBe('select-lasso');
    get().redo(targetId);
    expect(selection()).toEqual([]);
    get().undo(targetId);
    get().undo(targetId);
    expect(get().strokesByTarget[targetId].map(({ id }) => id)).toEqual(['first']);
  });

  it('restores the previous non-empty selection if a new lasso replaces it or a button lasso clears it', () => {
    for (const id of ['first', 'second', 'third']) expect(get().addStroke(stroke(id))).toBe(true);
    get().setTargetSelection(targetId, ['first', 'second']);
    get().setTargetSelection(targetId, ['third']);
    get().undo(targetId);
    expect(selection()).toEqual(['first', 'second']);
    get().redo(targetId);
    expect(selection()).toEqual(['third']);
    const previousIds = selection();
    get().setTargetSelection(targetId, [], { recordHistory: false });
    get().setTargetSelection(targetId, [], { previousIds });
    get().undo(targetId);
    expect(selection()).toEqual(['third']);
  });

  it('recovers an accidental empty stylus-button lasso from the mounted canvas with one Ctrl+Z', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    expect(get().addStroke(stroke('first'))).toBe(true);
    expect(get().addStroke(stroke('second'))).toBe(true);
    get().setTargetSelection(targetId, ['first', 'second']);
    get().setActiveTool('gel');
    const mount = document.createElement('div');
    document.body.append(mount);
    const root = createRoot(mount);
    try {
      await act(async () => root.render(createElement(CanvasInteractionProvider, {
        onOpenPdf: vi.fn(),
        children: createElement(InkCanvas, { targetId, zoom: 1, initialOrigin: { x: 0, y: 0 } }),
      })));
      const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
      Object.assign(canvas, { setPointerCapture: vi.fn(), hasPointerCapture: () => true, releasePointerCapture: vi.fn() });
      const pointer = (type: string, clientX: number, clientY: number, button: number, buttons: number) => {
        canvas.dispatchEvent(new PointerEvent(type, {
          pointerType: 'pen', pointerId: 1, clientX, clientY, button, buttons, bubbles: true, cancelable: true,
        }));
      };
      act(() => pointer('pointerdown', 180, 180, 2, 2));
      expect(selection()).toEqual([]);
      expect(get().undoByTarget[targetId]).toHaveLength(2);
      act(() => {
        pointer('pointermove', 210, 180, -1, 2);
        pointer('pointermove', 210, 210, -1, 2);
        pointer('pointermove', 180, 210, -1, 2);
        pointer('pointerup', 180, 180, 2, 0);
      });
      expect(get().undoByTarget[targetId]).toHaveLength(3);
      const undo = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true });
      act(() => { canvas.dispatchEvent(undo); });
      expect(undo.defaultPrevented).toBe(true);
      expect(selection()).toEqual(['first', 'second']);
      expect(get().activeTool).toBe('select-lasso');
      expect(mount.querySelector('.ink-selection-interior')).toBeTruthy();
    } finally {
      await act(async () => root.unmount());
      mount.remove();
    }
  });

  it('filters missing or non-editable entities and restores a surviving spatial anchor on the target', () => {
    const lockedImage = { ...image, layerId: 'base' };
    const first = stroke('first');
    const erased = stroke('erased');
    expect(get().addStroke(first)).toBe(true);
    expect(get().addStroke(erased)).toBe(true);
    get().addSpatialLink(link);
    const anchorId = `spatial-anchor:from:${link.id}`;
    get().setTargetSelection(targetId, [first.id, erased.id, image.id, anchorId, `spatial-anchor:to:${link.id}`]);
    get().setTargetSelection(targetId, []);
    useInkStore.setState({
      strokesByTarget: { [targetId]: [first] }, imagesByTarget: { [targetId]: [lockedImage] },
    });
    get().undo(targetId);
    expect(selection()).toEqual([first.id, anchorId]);
    expect(get().activeTool).toBe('select-lasso');
  });

  it('skips dead selection steps on undo and redo', () => {
    const first = stroke('first');
    const lost = stroke('lost');
    expect(get().addStroke(first)).toBe(true);
    useInkStore.setState({ strokesByTarget: { [targetId]: [first, lost] } });
    get().setTargetSelection(targetId, [lost.id]);
    get().setTargetSelection(targetId, []);
    useInkStore.setState({ strokesByTarget: { [targetId]: [first] } });
    get().undo(targetId);
    expect(selection()).toEqual([]);
    expect(get().strokesByTarget[targetId]).toEqual([]);
    expect(get().undoByTarget[targetId]).toEqual([]);
    get().redo(targetId);
    expect(get().strokesByTarget[targetId]).toEqual([first]);

    useInkStore.setState({ strokesByTarget: { [targetId]: [first, lost] } });
    get().setTargetSelection(targetId, [lost.id]);
    get().setTargetSelection(targetId, []);
    const later = stroke('later');
    expect(get().addStroke(later)).toBe(true);
    get().undo(targetId);
    get().undo(targetId);
    expect(selection()).toEqual([lost.id]);
    useInkStore.setState({ strokesByTarget: { [targetId]: [first] }, selectionByTarget: {} });
    get().redo(targetId);
    expect(selection()).toEqual([]);
    expect(get().strokesByTarget[targetId]).toEqual([first, later]);
  });

  it('undoes continuous writing stroke by stroke with no selection history', () => {
    const ids = ['first', 'second', 'third', 'fourth'];
    for (const id of ids) {
      get().setTargetSelection(targetId, []);
      expect(get().addStroke(stroke(id))).toBe(true);
    }
    expect(get().undoByTarget[targetId]).toHaveLength(ids.length);
    expect(get().undoByTarget[targetId].flat().map(({ collection }) => collection))
      .toEqual(ids.map(() => 'strokesByTarget'));
    for (let count = ids.length - 1; count >= 0; count--) {
      get().undo(targetId);
      expect(get().strokesByTarget[targetId].map(({ id }) => id)).toEqual(ids.slice(0, count));
    }
    expect(selectCanUndo(get(), targetId)).toBe(false);
  });
});
