import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { exportDocuments, readInkOSPackage } from '../../export/exportEngine';
import type { CanvasImage, CanvasTargetId, DocRefCard, MarkdownNote, PdfClipCard, SpatialLink, Stroke } from '../../types/ink';
import { findGroup } from '../dockLayout';
import { copyDocument, deleteForever, documentContent, flushLibrary, initializeLibrary, newDocument, openDockTarget, refreshLibrary } from '../library';
import { formatSpatialAnchorLabel, resolveSpatialLinkJump } from '../spatialLinks';
import { useInkStore } from '../useInkStore';
import { DEFAULT_GLOBAL_CANVAS_TITLE, resolveCanvasTargetId, resolveClipDestination, resolveStudyWorkspace } from '../workspaceModel';

const root = newDocument('pdf', 'Workbook.pdf', 'workbook');
const rootTarget = 'pdf-scratch-doc:workbook';
const pageTarget = 'pdf-page:workbook:1';
const bbox = { minX: 0, minY: 0, maxX: 20, maxY: 15 };
const brush: Stroke['brush'] = { id: 'gel', name: 'Gel', kind: 'gel', color: '#111111', size: 2, opacity: 1, smoothing: 0 };
const stroke = (targetId: CanvasTargetId): Stroke => ({ id: 'stroke', targetId, layerId: 'annotation',
  bbox, points: [], cluster_id: null, dirty: false, brush, createdAt: 1, updatedAt: 1 });
const image = (targetId: CanvasTargetId): CanvasImage => ({ id: 'image', targetId, x: 0, y: 0, width: 20, height: 15,
  imageDataUrl: 'data:image/png;base64,AA==', createdAt: 1 });
const note = (targetId: CanvasTargetId): MarkdownNote => ({ id: 'note', targetId, x: 0, y: 0, width: 20, height: 15,
  collapsed: false, content: 'Saved note', createdAt: 1, updatedAt: 1 });
const clip = (targetId: CanvasTargetId): PdfClipCard => ({ ...image(targetId), id: 'clip',
  sourceDocId: root.id, sourcePage: 1, sourceRect: bbox });
const link = (targetId: CanvasTargetId, docId: string): SpatialLink => ({
  id: 'anchor', workspaceId: root.id, kind: 'link', createdAt: 1,
  from: { docId: root.id, targetId: pageTarget, bbox, kind: 'pdf-region' },
  to: { docId, targetId, bbox, kind: 'canvas-selection' },
});

function savedWorkspace() {
  const { documents } = useInkStore.getState();
  return resolveStudyWorkspace(documents[0], documents);
}

describe('legacy canvas promotion with IndexedDB content', () => {
  beforeEach(async () => {
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
  });

  afterEach(async () => {
    await flushLibrary();
    await useInkStore.getState().flushPersistence();
    await inkDb.delete();
  });

  it.each(['strokes', 'clips', 'notes', 'images', 'spatialLinks'] as const)(
    'binds the empty default canvas using saved %s alone', async (kind) => {
      const fixtures = {
        strokes: () => inkDb.strokes.put(stroke(rootTarget)),
        clips: () => inkDb.clips.put(clip(rootTarget)),
        notes: () => inkDb.notes.put(note(rootTarget)),
        images: () => inkDb.images.put(image(rootTarget)),
        spatialLinks: () => inkDb.spatialLinks.put(link(rootTarget, root.id)),
      };
      await Promise.all([inkDb.documents.put(root), fixtures[kind]()]);
      await initializeLibrary();
      const canvas = savedWorkspace().resources.filter(({ kind }) => kind === 'canvas');
      expect(canvas).toMatchObject([{ label: DEFAULT_GLOBAL_CANVAS_TITLE, legacyTargetId: rootTarget }]);
      expect((await inkDb.documents.get(root.id))?.workspace?.resources).toContainEqual(canvas[0]);
      await refreshLibrary();
      expect(savedWorkspace().resources.filter(({ kind }) => kind === 'canvas')).toEqual(canvas);
    },
  );

  it('preserves both canvases and routes clipping, saved ink, and links through the original child target', async () => {
    const child = { ...newDocument('pdf', 'Worksheet.pdf', 'worksheet'), parentWorkspaceId: root.id };
    const childTarget = 'pdf-scratch-doc:worksheet';
    const initial = resolveStudyWorkspace(root, [child]);
    const defaultCanvas = initial.resources.find(({ kind }) => kind === 'canvas')!;
    const defaultTarget = resolveCanvasTargetId(defaultCanvas)!;
    await Promise.all([
      inkDb.documents.bulkPut([{ ...root, workspace: initial }, child]),
      inkDb.strokes.put(stroke(childTarget)),
      inkDb.notes.bulkPut([note(childTarget), { ...note(defaultTarget), id: 'default-note' }]),
      inkDb.clips.put(clip(childTarget)),
      inkDb.images.put(image(childTarget)),
      inkDb.spatialLinks.put(link(childTarget, child.id)),
    ]);
    await initializeLibrary();
    const config = savedWorkspace();
    const globalCanvases = config.resources.filter(({ kind }) => kind === 'canvas');
    expect(globalCanvases.map(resolveCanvasTargetId)).toEqual([defaultTarget, childTarget]);
    const promoted = globalCanvases[1];
    const groupId = await openDockTarget(root.id, childTarget);
    expect(groupId).toBeDefined();
    await useInkStore.getState().hydrateWorkspace(root.id);
    const next = savedWorkspace();
    const group = findGroup(next.dockRoot, groupId!)!;
    expect(group.tabs.find(({ id }) => id === group.activeTabId)).toMatchObject({ kind: 'canvas', canvasId: promoted.id });
    const state = useInkStore.getState();
    expect(resolveClipDestination(next, root.id, 1, state.documents)).toEqual({ targetId: childTarget, paneId: groupId });
    expect(state.strokesByTarget[childTarget]).toEqual([stroke(childTarget)]);
    expect(state.clipsByTarget[childTarget]).toEqual([clip(childTarget)]);
    expect(state.imagesByTarget[childTarget]).toEqual([image(childTarget)]);
    expect(state.notesByTarget[defaultTarget]).toMatchObject([{ id: 'default-note', targetId: defaultTarget }]);
    const [anchor] = state.spatialLinks;
    expect(anchor).toEqual(link(childTarget, child.id));
    expect(formatSpatialAnchorLabel(anchor.to, next.resources, state.documents)).toBe(promoted.label);
    expect(resolveSpatialLinkJump(next, anchor.to, undefined, state.documents)).toMatchObject({ paneId: groupId, targetId: childTarget });
    state.updateNote(childTarget, 'note', { content: 'Updated legacy note' });
    await state.flushPersistence();
    expect(await inkDb.notes.get('note')).toMatchObject({ targetId: childTarget, content: 'Updated legacy note' });
    expect(await inkDb.notes.count()).toBe(2);
  });

  it('promotes imported legacy content under the copy’s own target', async () => {
    await Promise.all([inkDb.documents.put(root), inkDb.notes.put(note(rootTarget))]);
    const copy = await copyDocument(root, { strokes: [], clips: [], notes: [note(rootTarget)], images: [], pageFrames: [] });
    const copiedTarget = `pdf-scratch-doc:${copy.id}`;
    expect(copy.workspace?.resources.filter(({ kind }) => kind === 'canvas')).toMatchObject([
      { label: DEFAULT_GLOBAL_CANVAS_TITLE, legacyTargetId: copiedTarget },
    ]);
    expect(await inkDb.notes.where('targetId').equals(copiedTarget).first()).toMatchObject({ content: 'Saved note' });
    expect(await inkDb.notes.get('note')).toEqual(note(rootTarget));
  });

  it('copies and exports persisted shelf content without hydrating the workspace', async () => {
    const board = newDocument('board', 'Shelf board', 'shelf-board');
    const savedNote = note('board:shelf-board');
    const savedRef: DocRefCard = { id: 'reference', docId: board.id, titleSnapshot: board.title, targetId: 'board:shelf-board',
      x: 10, y: 20, width: 160, height: 96, createdAt: 1, updatedAt: 1 };
    await Promise.all([inkDb.documents.put(board), inkDb.notes.put(savedNote), inkDb.docRefs.put(savedRef)]);
    await initializeLibrary();

    const copied = await copyDocument(board, await documentContent(board.id));
    const content = await documentContent(copied.id);
    expect(content.notes).toMatchObject([{ content: savedNote.content, targetId: `board:${copied.id}` }]);
    expect(content.docRefs).toMatchObject([{ docId: copied.id, targetId: `board:${copied.id}` }]);
    expect(await inkDb.spatialLinks.where('workspaceId').equals(copied.id).first()).toMatchObject({
      from: { targetId: `board:${copied.id}`, elementIds: [content.docRefs?.[0].id] },
      to: { kind: 'document', targetId: `doc:${copied.id}` },
    });
    const exported = await exportDocuments([board], {
      mode: 'inkos', format: 'svg', canvasScope: 'content', pageScope: 'all', padding: 0, scale: 1, paper: false, scratchpad: true, range: '',
    });
    expect((await readInkOSPackage(exported.blob)).content).toMatchObject({ notes: [savedNote], docRefs: [savedRef] });
    expect(useInkStore.getState().hydratedWorkspaceIds).toEqual([]);
    expect(useInkStore.getState().notesByTarget).toEqual({});
  });

  it('clears the cache when a workspace is permanently deleted', async () => {
    const board = { ...newDocument('board', 'Trashed board', 'trashed-board'), trashedAt: 1 };
    await Promise.all([inkDb.documents.put(board), inkDb.notes.put(note('board:trashed-board'))]);
    const state = useInkStore.getState();
    const unpin = state.pinWorkspace(board.id);
    try {
      await state.hydrateWorkspace(board.id);
      expect(useInkStore.getState().notesByTarget['board:trashed-board']).toHaveLength(1);
      await deleteForever([board.id]);
      expect(useInkStore.getState().hydratedWorkspaceIds).toEqual([]);
      expect(useInkStore.getState().notesByTarget['board:trashed-board']).toBeUndefined();
      expect(await inkDb.notes.get('note')).toBeUndefined();
    } finally {
      unpin();
    }
  });
});
