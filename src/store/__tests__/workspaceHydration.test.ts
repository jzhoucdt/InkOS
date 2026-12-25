import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import * as workspaceContent from '../../db/workspaceContent';
import type { CanvasImage, CanvasTargetId, MarkdownNote, PdfClipCard, SpatialLink, Stroke } from '../../types/ink';
import { newDocument } from '../library';
import { BUILT_IN_TOOL_SETS } from '../toolSets';
import { MAX_HYDRATED_WORKSPACES, useInkStore } from '../useInkStore';
import { resolveStudyWorkspace } from '../workspaceModel';

const state = useInkStore.getState;
const target = 'board:room';
const outsideTarget = 'board:outside';
const bbox = { minX: 0, minY: 0, maxX: 2, maxY: 2 };
const geometry = { x: 0, y: 0, width: 2, height: 2 };
const stroke = (id: string, targetId: CanvasTargetId = target): Stroke => ({
  id, targetId, layerId: 'tool:gel', points: [{ x: 1, y: 1, pressure: 0.5, timestamp: 1, tiltX: 0, tiltY: 0 }],
  bbox, brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 1, opacity: 1, smoothing: 0 },
  cluster_id: null, dirty: false, createdAt: 1, updatedAt: 1,
});
const note = (id: string, targetId: CanvasTargetId = target): MarkdownNote => ({
  id, targetId, ...geometry, content: 'Note', collapsed: false, createdAt: 1, updatedAt: 1,
});
const image = (id: string, targetId: CanvasTargetId = target): CanvasImage => ({
  id, targetId, ...geometry, imageDataUrl: 'data:image/png;base64,AA==', createdAt: 1,
});
const clip = (id: string, targetId: CanvasTargetId = target): PdfClipCard => ({
  ...image(id, targetId), sourceDocId: 'child', sourcePage: 1, sourceRect: bbox,
});
const link = (id: string, workspaceId = 'room'): SpatialLink => ({
  id, workspaceId, kind: 'link', createdAt: 1,
  from: { docId: workspaceId, targetId: `board:${workspaceId}`, bbox, kind: 'canvas-selection' },
  to: { docId: workspaceId, targetId: `pdf-scratch-doc:${workspaceId}`, bbox, kind: 'canvas-selection' },
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function pauseNextWorkspaceRead() {
  const started = deferred();
  const resume = deferred();
  const read = workspaceContent.readWorkspaceContent;
  const spy = vi.spyOn(workspaceContent, 'readWorkspaceContent').mockImplementationOnce(async (...args) => {
    const snapshot = await read(...args);
    started.resolve();
    await resume.promise;
    return snapshot;
  });
  return { started, resume, spy };
}

beforeEach(async () => {
  useInkStore.setState(useInkStore.getInitialState(), true);
  await inkDb.open();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await state().flushPersistence();
  await inkDb.delete();
  useInkStore.setState(useInkStore.getInitialState(), true);
});

it('loads shelf settings and tool sets with zero target reads while preserving edits made at startup', async () => {
  await inkDb.strokes.bulkPut([stroke('saved-room'), stroke('saved-outside', outsideTarget)]);
  await inkDb.notes.put(note('saved-note'));
  await inkDb.clips.put(clip('saved-clip'));
  await inkDb.images.put(image('saved-image'));
  await inkDb.spatialLinks.put(link('saved-link'));
  await inkDb.toolSets.put({ ...BUILT_IN_TOOL_SETS[0], id: 'custom', builtIn: false });
  const tables = [inkDb.strokes, inkDb.notes, inkDb.clips, inkDb.images, inkDb.spatialLinks];
  const wholeTableReads = tables.map((table) => vi.spyOn(table, 'toArray'));
  const indexReads = tables.map((table) => vi.spyOn(table, 'where'));
  const loading = state().hydrateFromDb();
  expect(state().addStroke(stroke('fresh', 'board:fresh'))).toBe(true);
  await loading;

  expect(state()).toMatchObject({ hydrated: true, hydratedWorkspaceIds: [], hydratingWorkspaceIds: [],
    strokesByTarget: { 'board:fresh': [{ id: 'fresh' }] }, notesByTarget: {}, clipsByTarget: {}, imagesByTarget: {}, spatialLinks: [] });
  expect(Object.keys(state().strokesByTarget)).toEqual(['board:fresh']);
  expect(state().toolSets.some(({ id }) => id === 'custom')).toBe(true);
  for (const read of [...wholeTableReads, ...indexReads]) expect(read).not.toHaveBeenCalled();
  await state().flushPersistence();
  useInkStore.setState(useInkStore.getInitialState(), true);
  await state().hydrateFromDb();
  expect(Object.keys(state().strokesByTarget)).toEqual([]);
});

it('loads indexed targets for the root, children and resource references without loading prefix lookalikes', async () => {
  const root = newDocument('board', 'Room', 'room');
  const child = { ...newDocument('pdf', 'Child', 'child'), parentWorkspaceId: root.id };
  const docx = { ...newDocument('docx', 'Word document', 'word'), parentWorkspaceId: root.id };
  const config = resolveStudyWorkspace(root, [root, child, docx]);
  const extraTarget = 'workspace-canvas:outside:explicit';
  const legacyTarget = 'pdf-page:outside:80';
  await inkDb.documents.bulkPut([{
    ...root, workspace: { ...config, resources: [...config.resources,
      { id: 'extra', kind: 'canvas', label: 'Extra', targetId: extraTarget, legacyTargetId: legacyTarget, createdAt: 1 },
      { id: 'shared', kind: 'pdf', label: 'Shared', docId: 'shared', createdAt: 1 },
    ] },
  }, child, docx, newDocument('board', 'Outside', 'outside')]);
  const expectedStrokes = [
    stroke('root'), stroke('child', 'pdf-page:child:1'), stroke('shared', 'pdf-scratch-page:shared:2'),
    stroke('legacy', legacyTarget),
  ];
  await inkDb.strokes.bulkPut([...expectedStrokes, stroke('foreign', outsideTarget),
    stroke('prefix-lookalike', 'pdf-page:child:unrelated:1' as CanvasTargetId)]);
  await inkDb.notes.bulkPut([note('canvas', extraTarget), note('foreign', outsideTarget)]);
  await inkDb.images.bulkPut([image('scratch', 'pdf-scratch-doc:room'), image('foreign', outsideTarget)]);
  await inkDb.clips.bulkPut([clip('docx', 'docx-page:word:4'), clip('wrong-kind', 'docx-page:child:4'), clip('foreign', outsideTarget)]);
  await inkDb.spatialLinks.bulkPut([link('room-link'), link('foreign-link', 'outside')]);
  const { started, resume, spy } = pauseNextWorkspaceRead();
  const first = state().hydrateWorkspace('room');
  const second = state().hydrateWorkspace('room');
  expect(state().hydratingWorkspaceIds).toEqual(['room']);
  await started.promise;
  const unsaved = stroke('unsaved');
  expect(state().addStroke(unsaved)).toBe(true);
  resume.resolve();
  await Promise.all([first, second]);

  expect(spy).toHaveBeenCalledTimes(1);
  expect(state().hydratedWorkspaceIds).toEqual(['room']);
  expect(state().hydratingWorkspaceIds).toEqual([]);
  expect(Object.values(state().strokesByTarget).flat()).toHaveLength(expectedStrokes.length + 1);
  expect(Object.values(state().strokesByTarget).flat()).toEqual(expect.arrayContaining([...expectedStrokes, unsaved]));
  expect(state().notesByTarget).toEqual({ [extraTarget]: [note('canvas', extraTarget)] });
  expect(state().imagesByTarget).toEqual({ 'pdf-scratch-doc:room': [image('scratch', 'pdf-scratch-doc:room')] });
  expect(state().clipsByTarget).toEqual({ 'docx-page:word:4': [clip('docx', 'docx-page:word:4')] });
  expect(state().spatialLinks).toEqual([link('room-link')]);
  state().undo(target);
  expect(state().strokesByTarget[target]).toEqual([stroke('root')]);
});

it('reconciles edits committed while an indexed hydration snapshot is in flight', async () => {
  await inkDb.strokes.put(stroke('old'));
  await state().hydrateWorkspace('room');
  const { started, resume, spy } = pauseNextWorkspaceRead();
  const refresh = state().hydrateWorkspace('room', { force: true });
  await started.promise;
  state().deleteSelection(target, ['old']);
  state().addStroke(stroke('new'));
  await state().flushPersistence();
  resume.resolve();
  await refresh;

  expect(spy).toHaveBeenCalledTimes(2);
  expect(state().strokesByTarget[target]).toEqual([stroke('new')]);
  expect(await inkDb.strokes.get('old')).toBeUndefined();
});

it('rereads a concurrent incremental update without refreshing unopened workspaces', async () => {
  await inkDb.strokes.bulkPut([stroke('old'), stroke('outside', outsideTarget)]);
  const { started, resume, spy } = pauseNextWorkspaceRead();
  const opening = state().hydrateWorkspace('room');
  await started.promise;
  await inkDb.strokes.delete('old');
  await inkDb.strokes.put(stroke('new'));
  await state().refreshContent();
  expect(state().strokesByTarget).toEqual({});
  resume.resolve();
  await opening;

  expect(spy.mock.calls.map(([id]) => id)).toEqual(['room', 'room']);
  expect(state().strokesByTarget).toEqual({ [target]: [stroke('new')] });
});

it('flushes buffered rows before LRU eviction and restores them from IndexedDB when reopened', async () => {
  expect(MAX_HYDRATED_WORKSPACES).toBe(2);
  await state().hydrateWorkspace('room');
  await state().hydrateWorkspace('outside');
  state().addStroke(stroke('stroke', 'workspace-canvas:room:new'));
  state().addNote(note('note'));
  state().addClipCard(clip('clip'));
  state().addImage(image('image'));
  state().addSpatialLink(link('link'));
  const flush = state().flushPersistence;
  const flushObserved = vi.fn(async () => {
    expect(state().strokesByTarget['workspace-canvas:room:new']).toHaveLength(1);
    await flush();
  });
  useInkStore.setState({ flushPersistence: flushObserved });
  await state().hydrateWorkspace('third');
  useInkStore.setState({ flushPersistence: flush });

  expect(flushObserved).toHaveBeenCalledTimes(1);
  expect(state()).toMatchObject({ hydratedWorkspaceIds: ['outside', 'third'], spatialLinks: [] });
  for (const items of [state().strokesByTarget, state().notesByTarget, state().imagesByTarget, state().clipsByTarget,
    state().undoByTarget, state().redoByTarget, state().erasePreviewByTarget]) expect(Object.keys(items)).toEqual([]);
  expect(await inkDb.strokes.get('stroke')).toBeDefined();
  expect(await inkDb.notes.get('note')).toBeDefined();
  expect(await inkDb.images.get('image')).toBeDefined();
  expect(await inkDb.clips.get('clip')).toBeDefined();
  expect(await inkDb.spatialLinks.get('link')).toBeDefined();

  await state().hydrateWorkspace('room');
  expect(state().hydratedWorkspaceIds).toEqual(['third', 'room']);
  expect(state().strokesByTarget['workspace-canvas:room:new'][0].id).toBe('stroke');
  expect(state().notesByTarget[target][0].id).toBe('note');
  expect(state().imagesByTarget[target][0].id).toBe('image');
  expect(state().clipsByTarget[target][0].id).toBe('clip');
  expect(state().spatialLinks).toEqual([expect.objectContaining({ id: 'clip-link:clip' }), link('link')]);
});

it('maintains MRU order and protects active, pinned and explicitly protected workspaces', async () => {
  state().setActiveWorkspaceId('room');
  const unpin = state().pinWorkspace('outside');
  const unpinAgain = state().pinWorkspace('outside');
  await state().hydrateWorkspace('room');
  await state().hydrateWorkspace('outside');
  await state().hydrateWorkspace('third');
  expect(state().hydratedWorkspaceIds).toEqual(['room', 'outside', 'third']);
  unpin();
  expect(state().hydratedWorkspaceIds).toHaveLength(3);
  await state().hydrateWorkspace('room');
  expect(state().hydratedWorkspaceIds).toEqual(['outside', 'room']);
  state().setActiveWorkspaceId(null);
  await state().hydrateWorkspace('fourth', { protectWorkspaceIds: ['room'] });
  expect(state().hydratedWorkspaceIds).toEqual(['outside', 'room', 'fourth']);
  unpinAgain();
  await vi.waitFor(() => expect(state().hydratedWorkspaceIds).toEqual(['room', 'fourth']));
});

it('aborts eviction after a new request arrives during the flush or an erase session is active', async () => {
  await inkDb.strokes.put(stroke('saved'));
  await state().hydrateWorkspace('room');
  const entered = deferred();
  const resume = deferred();
  const flush = state().flushPersistence;
  useInkStore.setState({ flushPersistence: async () => {
    await flush();
    entered.resolve();
    await resume.promise;
  } });
  const eviction = state().evictWorkspaceFromMemory('room');
  await entered.promise;
  await state().hydrateWorkspace('room');
  resume.resolve();
  await eviction;
  useInkStore.setState({ flushPersistence: flush });
  expect(state().strokesByTarget[target]).toEqual([stroke('saved')]);

  state().beginEraseSession(target);
  await state().evictWorkspaceFromMemory('room');
  expect(state().hydratedWorkspaceIds).toEqual(['room']);
  state().cancelEraseSession(target);
  await state().evictWorkspaceFromMemory('room');
  expect(state().hydratedWorkspaceIds).toEqual([]);
  expect(state().strokesByTarget[target]).toBeUndefined();
  expect(await inkDb.strokes.get('saved')).toEqual(stroke('saved'));
});

it('refreshes only hydrated workspaces and ignores cross-window notifications for shelf-only workspaces', async () => {
  await inkDb.strokes.bulkPut([stroke('delete'), stroke('unopened', outsideTarget)]);
  await inkDb.spatialLinks.bulkPut([link('delete-link'), link('unopened-link', 'outside')]);
  expect(await state().refreshWindowContent([target, outsideTarget], ['room', 'outside'], () => true)).toBe(true);
  expect(state().strokesByTarget).toEqual({});
  await state().hydrateWorkspace('room');
  await inkDb.strokes.delete('delete');
  await inkDb.spatialLinks.delete('delete-link');
  await inkDb.notes.put(note('remote-note'));
  await inkDb.toolSets.put({ ...BUILT_IN_TOOL_SETS[0], id: 'downloaded', builtIn: false });
  const documents = [newDocument('board', 'Room', 'room')];
  useInkStore.setState({ documents });
  const reader = vi.spyOn(workspaceContent, 'readWorkspaceContent');
  const readDocuments = vi.spyOn(inkDb.documents, 'toArray');
  await state().refreshContent();

  expect(reader).toHaveBeenCalledExactlyOnceWith('room', inkDb, documents);
  expect(readDocuments).not.toHaveBeenCalled();
  expect(state()).toMatchObject({ strokesByTarget: {}, spatialLinks: [], hydratedWorkspaceIds: ['room'],
    notesByTarget: { [target]: [note('remote-note')] } });
  expect(state().toolSets.some(({ id }) => id === 'downloaded')).toBe(true);
  await inkDb.strokes.put(stroke('window-update'));
  expect(await state().refreshWindowContent([target, outsideTarget], ['room', 'outside'], () => true)).toBe(true);
  expect(state().strokesByTarget).toEqual({ [target]: [stroke('window-update')] });
  expect(state().spatialLinks).toEqual([]);
});

it('refreshes strokes structurally while preserving unchanged references without stringify', async () => {
  const unchanged = stroke('unchanged');
  const changed = stroke('changed');
  const transcribed = stroke('transcribed');
  await inkDb.strokes.bulkPut([unchanged, changed, transcribed]);
  const documents = [newDocument('board', 'Room', 'room')];
  useInkStore.setState({ documents });
  await state().hydrateWorkspace('room');
  const unchangedRef = state().strokesByTarget[target].find(({ id }) => id === 'unchanged');
  const changedRef = state().strokesByTarget[target].find(({ id }) => id === 'changed');
  const transcribedRef = state().strokesByTarget[target].find(({ id }) => id === 'transcribed');
  const stringifySpy = vi.spyOn(JSON, 'stringify');

  await inkDb.strokes.put({ ...changed, updatedAt: 2, points: [{ ...changed.points[0], x: 2 }] });
  await inkDb.strokes.put({ ...transcribed, transcription: {
    clusterId: 'cluster', text: 'recognized', source: 'local-ocr', bbox, updatedAt: 2,
  } });
  await state().refreshContent();

  const refreshed = state().strokesByTarget[target];
  expect(refreshed.find(({ id }) => id === 'unchanged')).toBe(unchangedRef);
  expect(refreshed.find(({ id }) => id === 'changed')).not.toBe(changedRef);
  expect(refreshed.find(({ id }) => id === 'transcribed')).not.toBe(transcribedRef);
  expect(refreshed.find(({ id }) => id === 'changed')).toMatchObject({ updatedAt: 2, points: [{ x: 2 }] });
  expect(refreshed.find(({ id }) => id === 'transcribed')?.transcription?.text).toBe('recognized');
  expect(stringifySpy).not.toHaveBeenCalled();
});

it('drops stale in-flight reads and workspace pins when resetting to the initial state', async () => {
  await inkDb.strokes.put(stroke('persisted'));
  const unpin = state().pinWorkspace('room');
  state().setActiveWorkspaceId('room');
  const { started, resume } = pauseNextWorkspaceRead();
  const stale = state().hydrateWorkspace('room');
  await started.promise;
  useInkStore.setState(useInkStore.getInitialState(), true);
  await state().hydrateWorkspace('room');
  await state().hydrateWorkspace('outside');
  await state().hydrateWorkspace('third');
  resume.resolve();
  await stale;
  unpin();

  expect(state().hydratedWorkspaceIds).toEqual(['outside', 'third']);
  expect(state().hydratingWorkspaceIds).toEqual([]);
  expect(state().strokesByTarget[target]).toBeUndefined();
});

it('allows permanent deletion to clear a formerly pinned workspace without reviving an in-flight snapshot', async () => {
  await inkDb.strokes.put(stroke('removed'));
  await state().hydrateWorkspace('room');
  const unpin = state().pinWorkspace('room');
  state().setActiveWorkspaceId('room');
  const { started, resume } = pauseNextWorkspaceRead();
  const stale = state().hydrateWorkspace('room', { force: true });
  await started.promise;
  await inkDb.strokes.delete('removed');
  await state().evictWorkspaceFromMemory('room', { deleted: true });
  resume.resolve();
  await stale;
  unpin();

  expect(state().hydratedWorkspaceIds).toEqual([]);
  expect(state().hydratingWorkspaceIds).toEqual([]);
  expect(state().strokesByTarget).toEqual({});
});

it('invalidates previewBitmapCache for evicted workspace documents while preserving shared hydrated documents', async () => {
  const { pdfRasterPool, PdfRasterPriority } = await import('../../pdf/pdfRasterPool');
  const { pageFrameBitmapKey, previewBitmapCache } = await import('../../pdf/previewBitmapCache');

  const exclusivePdf = newDocument('pdf', 'Exclusive.pdf', 'pdf-exclusive');
  const sharedPdf = newDocument('pdf', 'Shared.pdf', 'pdf-shared');
  const ratios = { 'split-2': [0.5, 0.5] as [number, number], 'split-3-t': { leftWidth: 0.5, leftTopHeight: 0.5 }, 'split-3-col': [0.33, 0.34, 0.33] as [number, number, number] };
  const wsEvicted = {
    ...newDocument('board', 'Evicted WS', 'ws-evicted'),
    workspace: {
      version: 1 as const,
      isStudyWorkspace: true as const,
      layout: 'single' as const,
      ratios,
      panes: [],
      focusedPaneId: 'pane-1',
      focusedDocId: null,
      resources: [
        { id: 'res-ex', kind: 'pdf' as const, title: 'Exclusive', label: 'Exclusive', createdAt: 1, docId: exclusivePdf.id },
        { id: 'res-sh', kind: 'pdf' as const, title: 'Shared', label: 'Shared', createdAt: 1, docId: sharedPdf.id },
      ],
    },
  };
  const wsKept = {
    ...newDocument('board', 'Kept WS', 'ws-kept'),
    workspace: {
      version: 1 as const,
      isStudyWorkspace: true as const,
      layout: 'single' as const,
      ratios,
      panes: [],
      focusedPaneId: 'pane-2',
      focusedDocId: null,
      resources: [
        { id: 'res-sh-2', kind: 'pdf' as const, title: 'Shared', label: 'Shared', createdAt: 1, docId: sharedPdf.id },
      ],
    },
  };
  const docs = [wsEvicted, wsKept, exclusivePdf, sharedPdf];
  useInkStore.setState({ documents: docs });
  await state().hydrateWorkspace(wsEvicted.id);
  await state().hydrateWorkspace(wsKept.id);

  const registerCached = async (cacheDocId: string, page: number, pixels: number) => {
    const surface = { priority: PdfRasterPriority.CachedPreview };
    const canvas = { width: pixels, height: 1 } as unknown as HTMLCanvasElement;
    await pdfRasterPool.schedule({
      pixels,
      priority: PdfRasterPriority.Visible,
      surface,
      signal: new AbortController().signal,
      run: (_, retain) => retain(() => {
        previewBitmapCache.delete(cacheDocId, page, canvas);
        canvas.width = 0;
        canvas.height = 0;
      }),
    }).promise;
    previewBitmapCache.set(cacheDocId, {
      canvas,
      metadata: { page, zoom: 1, revision: 1 },
      borrowed: true,
      surface,
      releasePool: () => pdfRasterPool.release(surface),
    });
    return canvas;
  };

  try {
    const exCanvas = await registerCached(exclusivePdf.id, 1, 1000);
    const exFrameCanvas = await registerCached(pageFrameBitmapKey(exclusivePdf.id), 1, 2000);
    const shCanvas = await registerCached(sharedPdf.id, 1, 3000);
    const shFrameCanvas = await registerCached(pageFrameBitmapKey(sharedPdf.id), 1, 4000);
    expect(pdfRasterPool.usage.retainedPixels).toBe(10000);

    await state().evictWorkspaceFromMemory(wsEvicted.id);

    expect(previewBitmapCache.get(exclusivePdf.id, 1)).toBeUndefined();
    expect(previewBitmapCache.get(pageFrameBitmapKey(exclusivePdf.id), 1)).toBeUndefined();
    expect([exCanvas.width, exCanvas.height]).toEqual([0, 0]);
    expect([exFrameCanvas.width, exFrameCanvas.height]).toEqual([0, 0]);

    expect(previewBitmapCache.get(sharedPdf.id, 1)?.canvas).toBe(shCanvas);
    expect(previewBitmapCache.get(pageFrameBitmapKey(sharedPdf.id), 1)?.canvas).toBe(shFrameCanvas);
    expect(pdfRasterPool.usage.retainedPixels).toBe(7000);
  } finally {
    previewBitmapCache.clear();
  }
  expect(pdfRasterPool.usage.totalPixels).toBe(0);
});
