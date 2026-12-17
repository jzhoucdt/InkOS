import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { MAX_PDF_MARGIN_PX } from '../../pdf/margin';
import { addNamedCanvasToWorkspace, addSource, flushLibrary, newDocument, openTab, refreshLibrary,
  setWorkspaceDockPreset, updateReadingState } from '../library';
import { resolveStudyWorkspace } from '../workspaceModel';
import { initialLibrary } from '../libraryState';
import { readCanvasCamera, saveCanvasCamera } from '../canvasCameraStore';
import { useInkStore } from '../useInkStore';

const firstPage = { x: -124.25, y: 65.5, zoom: 1.75 };
const secondPage = { x: 30, y: -82, zoom: 0.62 };
const wholeDocument = { x: 700, y: 120, zoom: 2.4 };

describe('saved reading state', () => {
  beforeEach(async () => {
    useInkStore.setState({ ...initialLibrary, persistenceError: null });
    await inkDb.open();
  });

  it('keeps docked scratchpad cameras local and scoped to the stable page target', () => {
    const book = newDocument('pdf', 'Book', 'page-camera');
    book.readingState.pageScratchpadCameras = { 7: firstPage };
    book.readingState.docScratchpadCamera = wholeDocument;
    expect(readCanvasCamera('pdf-scratch-page:page-camera:7', book)).toEqual(firstPage);
    expect(readCanvasCamera('pdf-scratch-page:page-camera:8', book)).toEqual({ x: 0, y: 0, zoom: 1 });
    saveCanvasCamera('pdf-scratch-page:page-camera:7', secondPage);
    expect(readCanvasCamera('pdf-scratch-page:page-camera:7', book)).toEqual(secondPage);
    expect(book.readingState.pageScratchpadCameras[7]).toEqual(firstPage);
  });

  it('keeps a targeted jump intact through previous reader measurements and destination activation', () => {
    const state = useInkStore.getState();
    state.setActivePdf('Previous', 'previous', 3);
    const bbox = { minX: 800, minY: 120, maxX: 850, maxY: 170 };
    state.requestPdfJump(19, bbox, 'next', 'right');
    const pending = useInkStore.getState().pdfJumpRequest!;
    state.setPdfPageCount(2);
    state.setActivePdf('Next', 'next');
    expect(useInkStore.getState().pdfJumpRequest).toEqual({ ...pending, page: 19, bbox, paneId: 'right' });
    state.setPdfPageCount(12);
    expect(useInkStore.getState().pdfJumpRequest?.page).toBe(12);
    state.clearPdfJumpRequest(pending.nonce);
    state.setActivePdf(null, null);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await flushLibrary();
    await inkDb.delete();
  });

  it('keeps new imports independent while sharing the source blob', async () => {
    const source = new Blob(['PDF fixture'], { type: 'application/pdf' });
    expect(newDocument('pdf', 'New PDF').readingState).toMatchObject({ scratchpadOpen: false, scratchpadSplitRatio: 0.34 });

    const imported = await addSource('pdf', 'Imported PDF', source);
    expect(imported.readingState).toMatchObject({ scratchpadOpen: false, scratchpadSplitRatio: 0.34 });

    updateReadingState(imported.id, { scratchpadOpen: true });
    const second = await addSource('pdf', 'Imported PDF', source);
    expect(second.id).not.toBe(imported.id);
    expect(second.readingState.scratchpadOpen).toBe(false);
    expect((await inkDb.documents.get(imported.id))?.readingState.scratchpadOpen).toBe(true);
    expect(await inkDb.blobs.count()).toBe(1);
    expect(await inkDb.documents.count()).toBe(4);
  });

  it('keeps a legacy board camera local without publishing the old workspace structure', async () => {
    const board = newDocument('board', 'Board', 'local-camera');
    await inkDb.documents.put(board);
    useInkStore.setState({ documents: [board] });
    updateReadingState(board.id, { cameraX: 250, cameraY: 120, zoom: 2 });
    updateReadingState(board.id, { cameraX: 320 });
    await flushLibrary();
    expect(readCanvasCamera('board:local-camera')).toEqual({ x: 320, y: 120, zoom: 2 });
    expect(await inkDb.documents.get(board.id)).toEqual(board);
    expect(await inkDb.syncOps.count()).toBe(0);
  });

  it('keeps opening, navigating and splitting a legacy PDF local while syncing margin and resource edits', async () => {
    const book = newDocument('pdf', 'Book', 'legacy-pdf');
    const root = { ...book, workspace: resolveStudyWorkspace(book, []) };
    await inkDb.documents.put(root);
    useInkStore.setState({ documents: [root] });

    openTab(root.id);
    updateReadingState(root.id, { page: 3, zoom: 2, pageScratchpadCameras: { 3: firstPage } });
    await setWorkspaceDockPreset(root.id, 'split-2');
    await flushLibrary();
    const saved = await inkDb.documents.get(root.id);
    expect(saved?.readingState).toMatchObject({ page: 3, zoom: 2, pageScratchpadCameras: { 3: firstPage } });
    expect(saved?.toolWheel?.activeWheelSlotIndex).toBeDefined();
    expect(saved?.workspace?.dockPreset).toBe('split-2');
    expect(saved?.updatedAt).toBe(root.updatedAt);
    expect(await inkDb.syncOps.count()).toBe(0);

    updateReadingState(root.id, { marginPx: 32, page: 4 });
    await flushLibrary();
    expect(await inkDb.syncOps.toArray()).toMatchObject([{
      collection: 'documents', entityId: root.id, value: { readingState: { marginPx: 32, page: 4 } },
    }]);

    await inkDb.syncOps.clear();
    const canvas = await addNamedCanvasToWorkspace(root.id, 'Notes');
    expect(await inkDb.syncOps.toArray()).toMatchObject([{
      collection: 'documents', entityId: root.id,
      value: { workspace: { resources: expect.arrayContaining([expect.objectContaining({ id: canvas.id })]) } },
    }]);
  });

  it('persists one bounded document margin and queues one document sync operation', async () => {
    const book = newDocument('pdf', 'Book', 'book');
    const other = newDocument('docx', 'Other book', 'other');
    await inkDb.documents.bulkPut([book, other]);
    useInkStore.setState({ documents: [book, other] });
    const persist = vi.spyOn(inkDb.documents, 'update');

    updateReadingState(book.id, { marginPx: MAX_PDF_MARGIN_PX + 1 });
    await flushLibrary();
    expect(persist).toHaveBeenCalledTimes(1);
    expect((await inkDb.documents.get(book.id))?.readingState.marginPx).toBe(MAX_PDF_MARGIN_PX);
    expect((await inkDb.documents.get(other.id))?.readingState).not.toHaveProperty('marginPx');
    const ops = await inkDb.syncOps.toArray();
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({
      collection: 'documents', action: 'put', entityId: book.id,
      value: { readingState: { marginPx: MAX_PDF_MARGIN_PX } },
    });

    updateReadingState(book.id, { marginPx: MAX_PDF_MARGIN_PX });
    await flushLibrary();
    expect(persist).toHaveBeenCalledTimes(1);
    expect(await inkDb.syncOps.toArray()).toEqual(ops);
  });

  it('merges page camera patches within and across writes while keeping document scope independent', async () => {
    const book = newDocument('pdf', 'Book', 'book');
    const other = newDocument('pdf', 'Other book', 'other');
    await inkDb.documents.bulkPut([book, other]);
    useInkStore.setState({ documents: [book, other] });

    updateReadingState(book.id, { pageScratchpadCameras: { 1: firstPage } });
    updateReadingState(book.id, { pageScratchpadCameras: { 2: secondPage } });
    updateReadingState(book.id, { docScratchpadCamera: wholeDocument });
    updateReadingState(other.id, { pageScratchpadCameras: { 1: secondPage } });
    expect(useInkStore.getState().documents[0].readingState).toMatchObject({
      pageScratchpadCameras: { 1: firstPage, 2: secondPage }, docScratchpadCamera: wholeDocument,
    });
    await flushLibrary();

    const updatedFirstPage = { x: -12, y: 31, zoom: 3 };
    updateReadingState(book.id, { pageScratchpadCameras: { 1: updatedFirstPage } });
    await refreshLibrary();

    const expected = { pageScratchpadCameras: { 1: updatedFirstPage, 2: secondPage }, docScratchpadCamera: wholeDocument };
    expect((await inkDb.documents.get(book.id))?.readingState).toMatchObject(expected);
    expect(useInkStore.getState().documents.find(({ id }) => id === book.id)?.readingState).toMatchObject(expected);
    expect((await inkDb.documents.get(other.id))?.readingState.pageScratchpadCameras).toEqual({ 1: secondPage });
  });

  it('retains the latest camera patches after a failed write', async () => {
    const book = newDocument('pdf', 'Book', 'book');
    await inkDb.documents.put(book);
    useInkStore.setState({ documents: [book] });
    updateReadingState(book.id, { pageScratchpadCameras: { 1: firstPage, 2: secondPage } });
    vi.spyOn(inkDb.documents, 'update').mockRejectedValueOnce(new Error('IndexedDB write failed'));
    await flushLibrary();
    expect(useInkStore.getState().persistenceError).toBe('IndexedDB write failed');

    const updatedFirstPage = { x: -4, y: -18, zoom: 1.2 };
    updateReadingState(book.id, { pageScratchpadCameras: { 1: updatedFirstPage }, docScratchpadCamera: wholeDocument });
    await flushLibrary();
    expect((await inkDb.documents.get(book.id))?.readingState).toMatchObject({
      pageScratchpadCameras: { 1: updatedFirstPage, 2: secondPage }, docScratchpadCamera: wholeDocument,
    });
  });

  it('reuses document and array references after an unchanged library reload', async () => {
    const workspace = newDocument('board', 'Workspace', 'stable-workspace');
    workspace.workspace = resolveStudyWorkspace(workspace, [workspace]);
    await inkDb.documents.put(workspace);
    useInkStore.setState({ documents: [workspace] });

    await refreshLibrary();
    const first = useInkStore.getState().documents;
    await refreshLibrary();
    const second = useInkStore.getState().documents;

    expect(second).toBe(first);
    expect(second[0]).toBe(first[0]);
    expect(second[0].workspace).toBe(first[0].workspace);
    expect(second[0].readingState).toBe(first[0].readingState);
  });
});
