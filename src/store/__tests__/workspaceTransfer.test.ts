import 'fake-indexeddb/auto';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { exportDocuments, readInkOSPackage } from '../../export/exportEngine';
import type { InkDocument, MarkdownNote, SpatialLink } from '../../types/ink';
import { addBoard, addNamedCanvasToWorkspace, addResourceToWorkspace, addSource, convertQuickPdf, duplicateWorkspace,
  flushLibrary, hashSource, newDocument, refreshLibrary, setWorkspaceDockPreset,
  removeWorkspaceResource, restoreWorkspacePackage, workspaceTransfer } from '../library';
import { useInkStore } from '../useInkStore';
import { resolveStudyWorkspace } from '../workspaceModel';

const state = useInkStore.getState;
const bbox = { minX: 1, minY: 2, maxX: 3, maxY: 4 };
const options = { mode: 'inkos', format: 'png', canvasScope: 'content', pageScope: 'all', padding: 0,
  scale: 1, paper: true, scratchpad: true, range: '' } as const;

describe('workspace containers and archives', () => {
  beforeEach(async () => {
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
  });
  afterEach(async () => {
    await flushLibrary();
    await state().flushPersistence();
    await inkDb.delete();
  });

  it.each(['pdf', 'docx'] as const)('creates a neutral root, removes and restores its first %s', async (kind) => {
    const root = await addSource(kind, 'Test', new Blob(['source']));
    const [child] = await inkDb.documents.where('parentWorkspaceId').equals(root.id).toArray();
    expect(root).toMatchObject({ kind: 'board', pageCount: 0, sourceSha256: null, workspace: { focusedDocId: child.id } });
    expect(child.kind).toBe(kind);
    expect(root.id).not.toBe(child.sourceSha256);
    await removeWorkspaceResource(root.id, child.id);
    expect((await inkDb.documents.get(child.id))?.trashedAt).toEqual(expect.any(Number));
    state().undo(undefined, root.id);
    await flushLibrary();
    expect((await inkDb.documents.get(child.id))?.trashedAt).toBeNull();
    expect((await inkDb.documents.get(root.id))?.workspace?.focusedDocId).toBe(child.id);
  });

  it.each(['manual', 'attachment', 'canvas', 'split'] as const)('upgrades a quick PDF in place via %s', async (action) => {
    const root = await addSource('pdf', 'Quick', new Blob(['source']), undefined, 'pdf', undefined, { mode: 'quick-pdf' });
    const childId = root.workspace!.resources[0].docId!;
    expect(root.workspace?.resources.map(({ kind }) => kind)).toEqual(['pdf']);
    await refreshLibrary();
    expect(state().documents.find(({ id }) => id === root.id)?.workspace?.mode).toBe('quick-pdf');
    if (action === 'manual') await convertQuickPdf(root.id);
    if (action === 'attachment') await addResourceToWorkspace(root.id, { kind: 'pdf', title: 'Second', blob: new Blob(['other']) });
    if (action === 'canvas') await addNamedCanvasToWorkspace(root.id, 'Another');
    if (action === 'split') await setWorkspaceDockPreset(root.id, 'split-2');
    await flushLibrary();
    await refreshLibrary();
    const config = resolveStudyWorkspace((await inkDb.documents.get(root.id))!, state().documents);
    expect(config.mode).toBe('workspace');
    expect(config.resources.map(({ kind }) => kind)).toContain('canvas');
    expect(config.resources.map(({ kind }) => kind)).toContain('companion');
    expect(config.resources.filter(({ kind }) => kind === 'pdf')).toHaveLength(action === 'attachment' ? 2 : 1);
    expect(config.resources[0].docId).toBe(childId);
    expect((await inkDb.documents.get(childId))?.parentWorkspaceId).toBe(root.id);
  });

  it('clears the only quick PDF into a full empty workspace and restores its mode on undo', async () => {
    const root = await addSource('pdf', 'Quick', new Blob(['source']), undefined, 'pdf', undefined, { mode: 'quick-pdf' });
    const child = root.workspace!.resources[0];
    await removeWorkspaceResource(root.id, child.id);
    expect((await inkDb.documents.get(root.id))?.workspace).toMatchObject({ mode: 'workspace', resources: [] });
    state().undo(undefined, root.id);
    await flushLibrary();
    expect((await inkDb.documents.get(root.id))?.workspace).toMatchObject({ mode: 'quick-pdf', resources: [child] });
  });

  it('restores the clip slot on first document attachment to a board', async () => {
    const board = await addBoard();
    const hasClip = () => state().wheelSlots?.some((slot) => slot.kind === 'tool' && slot.tool === 'clip');
    expect(hasClip()).toBe(false);
    await addResourceToWorkspace(board.id, { kind: 'pdf', title: 'First', blob: new Blob(['first']) });
    expect(hasClip()).toBe(true);
    await refreshLibrary();
    expect(hasClip()).toBe(true);
  });

  it('detaches an old source without changing IDs and undoes the page structure and source atomically', async () => {
    const source = new Blob(['test']);
    const hash = await hashSource(await source.arrayBuffer());
    const doc: InkDocument = { ...newDocument('pdf', 'Legacy', hash), sourceSha256: hash,
      pageCount: 5, virtualPages: [{ id: 8, afterPage: 3, paper: 'ruled' }], hiddenPages: [2] };
    const root = { ...doc, workspace: resolveStudyWorkspace(doc, []) };
    await inkDb.documents.put(root);
    await inkDb.blobs.put({ sha256: hash, blob: source });
    useInkStore.setState({ documents: [root], activeTabId: hash });
    await removeWorkspaceResource(hash, hash);
    expect(await inkDb.documents.get(hash)).toMatchObject({ kind: 'board', sourceSha256: null, pageCount: 0,
      workspace: { legacyRootSourceDetached: true } });
    expect(await inkDb.blobs.count()).toBe(1);
    state().undo(undefined, hash);
    await flushLibrary();
    expect(await inkDb.documents.get(hash)).toMatchObject({ id: hash, kind: 'pdf', pageCount: 5,
      virtualPages: doc.virtualPages, hiddenPages: [2], sourceSha256: hash, workspace: { focusedDocId: hash } });
    state().redo(undefined, hash);
    await flushLibrary();
    expect((await inkDb.documents.get(hash))?.sourceSha256).toBeNull();
  });

  it('keeps an empty workspace empty across reload', async () => {
    const root = await addBoard();
    await removeWorkspaceResource(root.id, root.id);
    await refreshLibrary();
    const stored = (await inkDb.documents.get(root.id))!;
    expect(resolveStudyWorkspace(stored, []).resources).toEqual([]);
    state().undo(undefined, root.id);
    await flushLibrary();
    expect((await inkDb.documents.get(root.id))?.workspace?.resources).toEqual(root.workspace?.resources);
  });

  it('round-trips 100 sources and all links, deduplicates blobs and remaps internal references in each copy', async () => {
    const source = new Blob(['test PDF']);
    const hash = await hashSource(await source.arrayBuffer());
    const root = newDocument('board', 'Collection', 'root');
    const children = Array.from({ length: 100 }, (_, index) => ({
      ...newDocument('pdf', 'Document ' + index), sourceSha256: hash, parentWorkspaceId: root.id, pageCount: 1,
    }));
    root.workspace = resolveStudyWorkspace(root, children);
    const notes: MarkdownNote[] = children.map((child) => ({
      id: 'note-' + child.id, targetId: `pdf-page:${child.id}:1`, content: child.title, x: 1, y: 1, width: 30, height: 20,
      collapsed: false, createdAt: 1, updatedAt: 1,
    }));
    const links: SpatialLink[] = children.map((child, index) => ({
      id: 'link-' + index, workspaceId: root.id, createdAt: 1, kind: 'link',
      from: { kind: 'note', docId: child.id, targetId: notes[index].targetId, bbox, elementIds: [notes[index].id] },
      to: { kind: 'canvas-selection', docId: root.id, targetId: 'board:root', bbox },
    }));
    await inkDb.documents.bulkPut([root, ...children]);
    await inkDb.notes.bulkPut(notes);
    await inkDb.spatialLinks.bulkPut(links);
    await inkDb.blobs.put({ sha256: hash, blob: source });
    const file = await exportDocuments([root], options);
    const zip = await JSZip.loadAsync(await file.blob.arrayBuffer());
    expect(zip.file(/^sources\/.+\.pdf$/)).toHaveLength(1);
    const archive = await readInkOSPackage(file.blob);
    expect(archive.childDocs).toHaveLength(100);
    const restored = await restoreWorkspacePackage(archive);
    const copied = await duplicateWorkspace(root);
    for (const workspace of [copied, restored]) {
      const transfer = await workspaceTransfer(workspace.id);
      expect(transfer.childDocs).toHaveLength(100);
      expect(transfer.content.notes).toHaveLength(100);
      expect(transfer.spatialLinks).toHaveLength(100);
      const ids = new Set(transfer.childDocs.map(({ id }) => id));
      for (const { from, to } of transfer.spatialLinks) {
        expect(ids.has(from.docId)).toBe(true);
        expect(to.targetId).toBe(`board:${workspace.id}`);
        expect(transfer.content.notes.find((note) => note.id === from.elementIds![0])?.targetId).toBe(from.targetId);
      }
    }
    expect(await inkDb.blobs.count()).toBe(1);
    zip.file(`sources/${hash}.pdf`, 'changed');
    await expect(readInkOSPackage(await zip.generateAsync({ type: 'uint8array' }))).rejects.toThrow('校验失败');
    expect(await inkDb.documents.count()).toBe(303);
  }, 30000);
});
