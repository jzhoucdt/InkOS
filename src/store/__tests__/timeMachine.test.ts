import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb, openGuestInkDb, personalInkDb } from '../../db/inkDb';
import { collectSnapshotMediaGarbage, encodeStoredWorkspaceSnapshot } from '../snapshotMedia';
import * as snapshotMedia from '../snapshotMedia';
import { enterWritingFreeze, exitWritingFreeze, resetWritingFreezeForTest } from '../../runtime/writingFreeze';
import { createSyncOperation } from '../../sync/syncClient';
import type { CanvasImage, CanvasPageFrame, CanvasTargetId, DocRefCard, MarkdownNote, PdfClipCard, SpatialLink, Stroke } from '../../types/ink';
import { flushLibrary, newDocument, refreshLibrary, updateWorkspaceConfig } from '../library';
import {
  AUTO_SNAPSHOT_MAX_COUNT, AUTO_SNAPSHOT_MIN_EDITS, AUTO_SNAPSHOT_MIN_INTERVAL_MS, captureWorkspaceSnapshot, computeTargetStrokeDiff,
  deleteWorkspaceSnapshot, formatSnapshotSummary, listWorkspaceSnapshots, MAX_AUTO_SNAPSHOTS, planEntityRestore, previewWorkspaceSnapshot,
  pruneAllWorkspaceSnapshots, recordWorkspaceEditForAutoSnapshot, restoreWorkspaceSnapshot, type RestoreProgress,
} from '../timeMachine';
import { useInkStore } from '../useInkStore';

const root = newDocument('board', 'Workspace', 'root');
const child = { ...newDocument('pdf', 'Lesson', 'child'), parentWorkspaceId: root.id };
const foreign = newDocument('board', 'Foreign', 'foreign');
const target = 'pdf-page:child:1';
const secondPage = 'pdf-page:child:2';
const canvas = 'workspace-canvas:root:diagram';
const foreignTarget = 'board:foreign';
const bbox = { minX: 0, minY: 0, maxX: 10, maxY: 10 };
const state = useInkStore.getState;

async function hash(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function stroke(id: string, targetId: CanvasTargetId, size = 1): Stroke {
  return {
    id, targetId, layerId: 'annotation', bbox, points: [], cluster_id: null, dirty: false,
    brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#000000', size, opacity: 1, smoothing: 0 }, createdAt: 1, updatedAt: 1,
  };
}

function note(id: string, targetId: CanvasTargetId, content: string): MarkdownNote {
  return { id, targetId, content, x: 0, y: 0, width: 10, height: 10, collapsed: false, createdAt: 1, updatedAt: 1 };
}

function image(id: string, targetId: CanvasTargetId): CanvasImage {
  return { id, targetId, imageDataUrl: '', x: 0, y: 0, width: 10, height: 10, createdAt: 1 };
}

function clip(id: string, targetId: CanvasTargetId): PdfClipCard {
  return { ...image(id, targetId), sourceDocId: child.id, sourcePage: 1, sourceRect: bbox };
}

function link(id: string, workspaceId: string, from: CanvasTargetId, to: CanvasTargetId, label?: string): SpatialLink {
  return {
    id, workspaceId, from: { docId: child.id, targetId: from, bbox, kind: 'pdf-region' },
    to: { docId: workspaceId, targetId: to, bbox, kind: 'canvas-selection' }, kind: 'link', createdAt: 1, label,
  };
}

describe('workspace Time Machine', () => {
  beforeEach(async () => {
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
    await inkDb.documents.bulkPut([root, child, foreign]);
  });

  afterEach(async () => {
    resetWritingFreezeForTest();
    vi.useRealTimers();
    vi.restoreAllMocks();
    await flushLibrary();
    await state().flushPersistence();
    await inkDb.delete();
  });

  it('captures scoped content, patches the root, and preserves the live workspace in a safety snapshot', async () => {
    await inkDb.strokes.bulkPut([stroke('old', target), stroke('diagram', canvas), stroke('other', foreignTarget)]);
    await inkDb.notes.put(note('memo', canvas, 'before'));
    await inkDb.spatialLinks.bulkPut([link('original', root.id, target, canvas), link('other', foreign.id, foreignTarget, foreignTarget)]);
    const snapshot = await captureWorkspaceSnapshot(root.id, 'manual', 'Original');
    expect(snapshot.payload.childDocs).toEqual([child]);
    expect(Object.keys(snapshot.payload.strokesByTarget).sort()).toEqual([target, canvas].sort());
    expect(snapshot.payload.spatialLinks.map(({ id }) => id)).toEqual(['original']);
    expect(snapshot.summary).toMatchObject({ strokesDelta: 2, notesDelta: 1, linksDelta: 1, totalStrokes: 2 });

    const inserted = { ...newDocument('pdf', 'Extra', 'extra'), parentWorkspaceId: root.id };
    await inkDb.documents.bulkPut([{ ...root, title: 'Changed', starred: true }, inserted]);
    await inkDb.documents.delete(child.id);
    await inkDb.strokes.delete('old');
    await inkDb.strokes.bulkPut([stroke('new', canvas), stroke('extra', 'pdf-page:extra:1')]);
    await inkDb.notes.put(note('memo', canvas, 'after'));
    await inkDb.spatialLinks.delete('original');
    await Promise.all([state().hydrateWorkspace(root.id), state().hydrateWorkspace(foreign.id)]);
    const { safetySnapshot } = await restoreWorkspaceSnapshot(root.id, snapshot.id, 'workspace');
    expect(safetySnapshot).toMatchObject({ kind: 'safety', label: '恢复前自动备份', summary: { strokesDelta: 1, linksDelta: -1 } });
    expect(safetySnapshot.payload.rootDoc.title).toBe('Changed');
    expect(safetySnapshot.payload.childDocs.map(({ id }) => id)).toEqual(['extra']);
    expect((await inkDb.documents.get(root.id))).toMatchObject({ title: 'Workspace', starred: true });
    expect((await inkDb.documents.get(child.id))?.parentWorkspaceId).toBe(root.id);
    expect(await inkDb.documents.get(inserted.id)).toBeUndefined();
    expect(await inkDb.documents.get(foreign.id)).toEqual(foreign);
    expect(await inkDb.strokes.toCollection().primaryKeys()).toEqual(['diagram', 'old', 'other']);
    expect(state().notesByTarget[canvas]?.[0].content).toBe('before');
    expect(state().strokesByTarget[target]?.[0].id).toBe('old');
    expect(state().spatialLinks.map(({ id }) => id).sort()).toEqual(['original', 'other']);
    expect((await listWorkspaceSnapshots(root.id)).map(({ id }) => id)).toEqual([safetySnapshot.id, snapshot.id]);
    expect(await inkDb.syncOps.where('documentId').equals(foreign.id).count()).toBe(0);
  });

  it('restores the root PDF page order while keeping hidden original page annotations', async () => {
    const annotation = stroke('hidden-original-ink', 'pdf-page:root:1');
    const pdf = { ...root, kind: 'pdf' as const, pageCount: 2, hiddenPages: [1],
      virtualPages: [{ id: 3, afterPage: 1, paper: 'blank' as const }] };
    await inkDb.documents.put(pdf);
    await inkDb.strokes.put(annotation);
    const snapshot = await captureWorkspaceSnapshot(root.id, 'manual');
    expect(snapshot.payload.rootDoc).toMatchObject({ hiddenPages: pdf.hiddenPages, virtualPages: pdf.virtualPages });
    expect(snapshot.payload.strokesByTarget[annotation.targetId]).toHaveLength(1);

    await inkDb.documents.update(root.id, { hiddenPages: [], virtualPages: [] });
    await restoreWorkspaceSnapshot(root.id, snapshot.id, 'workspace');
    expect(await inkDb.documents.get(root.id)).toMatchObject({ pageCount: 2, hiddenPages: pdf.hiddenPages, virtualPages: pdf.virtualPages });
    expect(await inkDb.strokes.get(annotation.id)).toMatchObject({ id: annotation.id, targetId: annotation.targetId });
  });

  it('restores only the selected target and its links in page scope', async () => {
    await inkDb.strokes.bulkPut([stroke('one', target), stroke('two', secondPage)]);
    await inkDb.notes.put(note('one-note', target, 'before'));
    await inkDb.clips.put(clip('one-clip', target));
    await inkDb.images.put(image('one-image', target));
    const docRef: DocRefCard = { id: 'one-doc-ref', docId: foreign.id, titleSnapshot: foreign.title,
      targetId: target, x: 10, y: 20, width: 160, height: 96, preset: 'S', previewMode: 'fit', createdAt: 1, updatedAt: 1 };
    await inkDb.docRefs.put(docRef);
    const pageFrame: CanvasPageFrame = { id: 'one-frame', targetId: target, docId: child.id, page: 2,
      x: 30, y: 40, w: 122, h: 158, z: 0, createdAt: 1 };
    const otherFrame: CanvasPageFrame = { ...pageFrame, id: 'two-frame', targetId: secondPage };
    await inkDb.pageFrames.bulkPut([pageFrame, otherFrame]);
    await inkDb.spatialLinks.bulkPut([link('one-link', root.id, target, canvas, 'before'), link('two-link', root.id, secondPage, canvas, 'before')]);
    const before = await captureWorkspaceSnapshot(root.id, 'manual');
    expect(before.payload.docRefsByTarget?.[target]).toEqual([docRef]);
    expect(before.summary).toMatchObject({ pageFramesDelta: 2, totalPageFrames: 2 });
    expect((await previewWorkspaceSnapshot(before)).payload.pageFramesByTarget?.[target]).toEqual([pageFrame]);

    await inkDb.documents.update(root.id, { title: 'Live title' });
    await inkDb.strokes.bulkPut([stroke('one', target, 9), stroke('two', secondPage, 9)]);
    await inkDb.notes.put(note('one-note', target, 'after'));
    await inkDb.clips.delete('one-clip');
    await inkDb.images.delete('one-image');
    await inkDb.docRefs.delete(docRef.id);
    await inkDb.pageFrames.delete(pageFrame.id);
    await inkDb.pageFrames.update(otherFrame.id, { x: 200 });
    await inkDb.spatialLinks.bulkPut([link('one-link', root.id, target, canvas, 'after'), link('two-link', root.id, secondPage, canvas, 'after')]);
    await state().hydrateWorkspace(root.id);
    await expect(restoreWorkspaceSnapshot(root.id, before.id, 'page', foreignTarget)).rejects.toThrow();
    expect(await inkDb.workspaceSnapshots.count()).toBe(1);
    await restoreWorkspaceSnapshot(root.id, before.id, 'page', target);

    expect((await inkDb.documents.get(root.id))?.title).toBe('Live title');
    expect(state().strokesByTarget[target]?.[0].brush.size).toBe(1);
    expect(state().strokesByTarget[secondPage]?.[0].brush.size).toBe(9);
    expect(state().notesByTarget[target]?.[0].content).toBe('before');
    expect(state().clipsByTarget[target]?.[0].id).toBe('one-clip');
    expect(state().imagesByTarget[target]?.[0].id).toBe('one-image');
    expect(state().docRefsByTarget[target]?.[0]).toEqual(docRef);
    expect(state().pageFramesByTarget[target]).toEqual([pageFrame]);
    expect(state().pageFramesByTarget[secondPage]).toEqual([{ ...otherFrame, x: 200 }]);
    expect(state().spatialLinks.map(({ id, label }) => [id, label])).toEqual([['one-link', 'before'], ['two-link', 'after']]);
  });

  it('plans one change per entity ID using the final row from each collection', () => {
    const same = note('same', canvas, 'unchanged');
    const moved = note('moved', secondPage, 'saved final');
    const deleted = note('deleted', target, 'live final');
    const added = note('added', canvas, 'saved');

    expect(planEntityRestore(
      [same, note('moved', target, 'live'), note('deleted', canvas, 'live earlier'), deleted],
      [{ ...same, content: 'saved earlier' }, { ...same }, note('moved', canvas, 'saved earlier'), moved, added],
    )).toEqual({ puts: [moved, added], deletes: [deleted] });
    expect(planEntityRestore([{ id: 'same', x: 1, y: 2 }], [{ y: 2, x: 1, id: 'same' }]))
      .toEqual({ puts: [], deletes: [] });
  });

  it('rolls back the first committed batch when cancelled before the second', async () => {
    const savedRows = Array.from({ length: 102 }, (_, index) => stroke(`saved-${index}`, target));
    const liveRows = [stroke('live-only', target, 2), stroke('saved-0', target, 3), stroke('foreign', foreignTarget)];
    await inkDb.strokes.bulkPut(savedRows);
    const snapshot = await captureWorkspaceSnapshot(root.id, 'manual');
    await inkDb.strokes.clear();
    await inkDb.strokes.bulkPut(liveRows);
    await inkDb.syncOps.put(createSyncOperation('strokes', child.id, liveRows[0].id, liveRows[0]));
    await state().hydrateWorkspace(root.id);
    const before = await inkDb.strokes.toArray();
    const pendingBefore = await inkDb.syncOps.toArray();
    const controller = new AbortController();
    const progress: RestoreProgress[] = [];

    await expect(restoreWorkspaceSnapshot(root.id, snapshot.id, 'workspace', undefined, {
      signal: controller.signal,
      onProgress: (update) => {
        progress.push(update);
        controller.abort();
      },
    })).rejects.toMatchObject({ name: 'AbortError', rollback: 'restored' });

    expect(progress).toEqual([{ collection: 'strokes', processed: 100, total: 103 }]);
    expect(await inkDb.strokes.toArray()).toEqual(before);
    expect(state().strokesByTarget[target]?.map(({ id }) => id)).toEqual(['live-only', 'saved-0']);
    expect(await inkDb.syncOps.toArray()).toEqual(pendingBefore);
    expect(await listWorkspaceSnapshots(root.id)).toEqual([
      expect.objectContaining({ kind: 'safety' }), expect.objectContaining({ id: snapshot.id }),
    ]);
  });

  it('reports committed row counts by collection and only queues changes at completion', async () => {
    const common = stroke('same', target);
    const savedRows = Array.from({ length: 202 }, (_, index) => stroke(`saved-${index}`, target));
    const savedNote = note('memo', target, 'saved');
    await inkDb.strokes.bulkPut([...savedRows, common]);
    await inkDb.notes.put(savedNote);
    const snapshot = await captureWorkspaceSnapshot(root.id, 'manual');
    await inkDb.strokes.bulkDelete(savedRows.map(({ id }) => id));
    await inkDb.strokes.bulkPut([stroke('live-only', target), stroke('saved-0', target, 2)]);
    await inkDb.notes.put(note(savedNote.id, target, 'live'));
    const onProgress = vi.fn<(update: RestoreProgress) => void>();

    await restoreWorkspaceSnapshot(root.id, snapshot.id, 'page', target, { onProgress });

    expect(onProgress.mock.calls.map(([update]) => update)).toEqual([
      { collection: 'strokes', processed: 100, total: 203 },
      { collection: 'strokes', processed: 200, total: 203 },
      { collection: 'strokes', processed: 203, total: 203 },
      { collection: 'notes', processed: 1, total: 1 },
    ]);
    expect(await inkDb.strokes.count()).toBe(savedRows.length + 1);
    expect(await inkDb.notes.get(savedNote.id)).toEqual(savedNote);
    const pending = await inkDb.syncOps.toArray();
    expect(pending).toHaveLength(204);
    expect(pending).not.toContainEqual(expect.objectContaining({ entityId: common.id }));
    expect(pending).toContainEqual(expect.objectContaining({ entityId: 'live-only', action: 'delete' }));
  });

  it('compensates earlier collections when a later batch fails', async () => {
    await refreshLibrary();
    await inkDb.notes.put(note('saved', target, 'saved'));
    const snapshot = await captureWorkspaceSnapshot(root.id, 'manual');
    await inkDb.documents.update(root.id, { title: 'Live title' });
    await inkDb.notes.delete('saved');
    const foreignNote = note('saved', foreignTarget, 'foreign');
    await inkDb.notes.put(foreignNote);
    const before = await inkDb.documents.get(root.id);
    const onProgress = vi.fn<(update: RestoreProgress) => void>();

    await expect(restoreWorkspaceSnapshot(root.id, snapshot.id, 'workspace', undefined, { onProgress }))
      .rejects.toMatchObject({ message: '快照记录与当前工作区之外的数据冲突', rollback: 'restored' });

    expect(onProgress.mock.calls.map(([update]) => update)).toEqual([{ collection: 'documents', processed: 1, total: 1 }]);
    expect(await inkDb.documents.get(root.id)).toEqual(before);
    expect(await inkDb.notes.toArray()).toEqual([foreignNote]);
    expect(await inkDb.syncOps.count()).toBe(0);
  });

  it('restores the final placement of a duplicated saved ID while keeping page scope', async () => {
    const original = stroke('moved', target);
    const final = stroke('moved', secondPage, 3);
    await inkDb.strokes.put(original);
    const snapshot = await captureWorkspaceSnapshot(root.id, 'manual');
    await inkDb.workspaceSnapshots.put({ ...snapshot, payload: { ...snapshot.payload,
      strokesByTarget: { [target]: [original], [secondPage]: [final] },
    } });

    await restoreWorkspaceSnapshot(root.id, snapshot.id, 'page', target);
    expect(await inkDb.strokes.toArray()).toEqual([]);
    await inkDb.strokes.put(original);
    await restoreWorkspaceSnapshot(root.id, snapshot.id, 'workspace');

    expect(await inkDb.strokes.toArray()).toEqual([final]);
    expect(await inkDb.syncOps.filter(({ collection, entityId }) => collection === 'strokes' && entityId === final.id).toArray())
      .toEqual([expect.objectContaining({ action: 'put', value: final })]);
  });

  it('keeps manual milestones and caps the combined auto and safety history by count', async () => {
    expect(AUTO_SNAPSHOT_MAX_COUNT).toBe(40);
    expect(MAX_AUTO_SNAPSHOTS).toBe(AUTO_SNAPSHOT_MAX_COUNT);
    const tenDaysAgo = Date.now() - 10 * 24 * 60 * 60 * 1000;
    const manual = await captureWorkspaceSnapshot(root.id, 'manual');
    await inkDb.workspaceSnapshots.bulkPut([
      ...Array.from({ length: 41 }, (_, index) => ({ ...manual, id: `backup-${index}`,
        kind: index % 2 === 0 ? 'auto' as const : 'safety' as const, createdAt: tenDaysAgo + index })),
      ...Array.from({ length: 41 }, (_, index) => ({ ...manual, id: `foreign-${String(index).padStart(2, '0')}`,
        workspaceId: foreign.id, kind: 'auto' as const, createdAt: tenDaysAgo })),
      { ...manual, id: 'old-manual', createdAt: 0 },
    ]);
    await inkDb.documents.update(root.id, { title: 'Changed after manual snapshot' });
    const auto = await captureWorkspaceSnapshot(root.id, 'auto');
    const safety = await captureWorkspaceSnapshot(root.id, 'safety');
    const snapshots = await listWorkspaceSnapshots(root.id);
    expect(snapshots.map(({ id }) => id).slice(0, 3)).toEqual([safety.id, auto.id, manual.id]);
    expect(snapshots.filter(({ kind }) => kind !== 'manual')).toHaveLength(40);
    expect(snapshots.at(-1)?.id).toBe('old-manual');
    expect(snapshots.at(-2)?.id).toBe('backup-3');
    expect(await inkDb.workspaceSnapshots.bulkGet(['backup-0', 'backup-1', 'backup-2'])).toEqual([undefined, undefined, undefined]);
    await pruneAllWorkspaceSnapshots();
    const foreignSnapshots = await listWorkspaceSnapshots(foreign.id);
    expect(foreignSnapshots).toHaveLength(40);
    expect(foreignSnapshots.at(-1)?.id).toBe('foreign-01');
    await deleteWorkspaceSnapshot(manual.id);
    expect(await inkDb.workspaceSnapshots.get(manual.id)).toBeUndefined();
    expect(await inkDb.syncOps.filter(({ collection }) => collection === 'workspaceSnapshots').count()).toBe(0);
  });

  it('deduplicates large clip and canvas image data and previews and restores exact pixels', async () => {
    const pixels = `data:image/png;base64,${'AAEC'.repeat(262_144)}`;
    const liveClip = { ...clip('media-clip', target), imageDataUrl: pixels, rotation: 3, sourceLabel: 'p. 1' };
    const liveImage = { ...image('media-image', canvas), imageDataUrl: pixels, skew: 4, crop: { x: 1, y: 2, width: 3, height: 4 } };
    const hashValue = await hash(pixels);
    const key = `snapshot-media:${hashValue}`;
    await Promise.all([inkDb.clips.put(liveClip), inkDb.images.put(liveImage)]);
    const manual = await captureWorkspaceSnapshot(root.id, 'manual');
    const auto = await captureWorkspaceSnapshot(root.id, 'auto');

    expect(JSON.stringify(manual.payload)).not.toContain('data:image/');
    expect(JSON.stringify(manual.payload).length).toBeLessThan(pixels.length / 100);
    expect(manual.payload.clipsByTarget[target]).toEqual([{ ...liveClip, imageBlobHash: hashValue, imageDataUrl: '' }]);
    expect(manual.payload.imagesByTarget[canvas]).toEqual([{ ...liveImage, imageBlobHash: hashValue, imageDataUrl: '' }]);
    expect(await inkDb.kv.where('key').startsWith('snapshot-media:').primaryKeys()).toEqual([key]);
    await state().enterTimeMachinePreview(manual);
    expect(state().timeMachinePreview?.snapshot.payload.clipsByTarget[target][0].imageDataUrl).toBe(pixels);
    expect(state().timeMachinePreview?.snapshot.payload.imagesByTarget[canvas][0].imageDataUrl).toBe(pixels);
    await restoreWorkspaceSnapshot(root.id, manual.id, 'workspace');

    await Promise.all([inkDb.clips.delete(liveClip.id), inkDb.images.delete(liveImage.id)]);
    await state().enterTimeMachinePreview(auto);
    expect(state().timeMachinePreview?.snapshot.payload.clipsByTarget[target][0].imageDataUrl).toBe(pixels);
    expect(state().timeMachinePreview?.snapshot.payload.imagesByTarget[canvas][0].imageDataUrl).toBe(pixels);
    await restoreWorkspaceSnapshot(root.id, auto.id, 'workspace');
    expect(await inkDb.clips.get(liveClip.id)).toEqual({ ...liveClip, imageBlobHash: hashValue });
    expect(await inkDb.images.get(liveImage.id)).toEqual({ ...liveImage, imageBlobHash: hashValue });
    expect(await inkDb.syncOps.filter(({ collection }) => collection === 'workspaceSnapshots').count()).toBe(0);

    await deleteWorkspaceSnapshot(manual.id);
    expect(await inkDb.kv.get(key)).toEqual({ key, value: pixels });
    for (const snapshot of await listWorkspaceSnapshots(root.id)) await deleteWorkspaceSnapshot(snapshot.id);
    expect(await inkDb.kv.get(key)).toBeUndefined();
  });

  it('collects snapshot media from cached metadata and lazily backfills legacy rows once', async () => {
    const pixels = 'data:image/png;base64,AAEC';
    await inkDb.images.put({ ...image('gc-media', canvas), imageDataUrl: pixels });
    const snapshot = await captureWorkspaceSnapshot(root.id, 'manual');
    const referenced = snapshot.payload.imagesByTarget[canvas][0].imageBlobHash!;
    const orphan = 'orphan-hash';
    await inkDb.kv.put({ key: `snapshot-media:${orphan}`, value: pixels });

    const getSpy = vi.spyOn(inkDb.workspaceSnapshots, 'get');
    await collectSnapshotMediaGarbage();
    expect(getSpy).not.toHaveBeenCalled();
    expect(await inkDb.kv.get(`snapshot-media:${referenced}`)).toBeDefined();
    expect(await inkDb.kv.get(`snapshot-media:${orphan}`)).toBeUndefined();

    const legacy = { ...snapshot, id: 'legacy-media-metadata', createdAt: snapshot.createdAt + 1 };
    await inkDb.workspaceSnapshots.put(legacy);
    await inkDb.kv.delete(`workspace-snapshot-meta:v1:${legacy.id}`);
    getSpy.mockClear();
    await collectSnapshotMediaGarbage();
    expect(getSpy).toHaveBeenCalledTimes(1);
    getSpy.mockClear();
    await collectSnapshotMediaGarbage();
    expect(getSpy).not.toHaveBeenCalled();
  });

  it('skips duplicate automatic snapshots and transparently reads compressed and legacy payloads', async () => {
    const first = await captureWorkspaceSnapshot(root.id, 'auto');
    const duplicate = await captureWorkspaceSnapshot(root.id, 'auto');
    expect(duplicate.id).toBe(first.id);
    expect(await inkDb.workspaceSnapshots.where('workspaceId').equals(root.id).count()).toBe(1);

    const large = { ...first, payload: { ...first.payload, rootDoc: { ...first.payload.rootDoc, title: 'x'.repeat(100_000) } } };
    await inkDb.workspaceSnapshots.put(await encodeStoredWorkspaceSnapshot(large, JSON.stringify(large.payload)));
    const stored = await inkDb.workspaceSnapshots.get(large.id);
    if (typeof CompressionStream === 'function' && typeof DecompressionStream === 'function') {
      expect(stored).toHaveProperty('payloadGzip');
      expect((await previewWorkspaceSnapshot(large)).payload.rootDoc.title).toBe('x'.repeat(100_000));
    }
    const legacyId = 'legacy-uncompressed-snapshot';
    await inkDb.workspaceSnapshots.put({ ...first, id: legacyId, payload: first.payload });
    await expect(previewWorkspaceSnapshot({ ...first, id: legacyId })).resolves.toMatchObject({ payload: first.payload });
  });

  it('does not count session layout changes as automatic snapshot edits', async () => {
    useInkStore.setState({ documents: [root] });
    await inkDb.documents.put(root);
    for (let edit = 0; edit < AUTO_SNAPSHOT_MIN_EDITS; edit++) {
      await updateWorkspaceConfig(root.id, (config) => ({ ...config,
        focusedDocId: config.focusedDocId === root.id ? null : root.id }), { sessionLayout: true });
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(await inkDb.workspaceSnapshots.count()).toBe(0);
  });

  it('schedules media collection after snapshot writes instead of running it in the write transaction', async () => {
    const collect = vi.spyOn(snapshotMedia, 'collectSnapshotMediaGarbage');
    await captureWorkspaceSnapshot(root.id, 'manual');
    expect(collect).not.toHaveBeenCalled();
  });

  it('uses the same SHA-256 key without Web Crypto support and collects media when listing prunes', async () => {
    const pixels = 'data:image/png;base64,AAEC';
    const liveImage = { ...image('old-media', canvas), imageDataUrl: pixels };
    const hashValue = await hash(pixels);
    await inkDb.images.put(liveImage);
    vi.stubGlobal('crypto', { randomUUID: crypto.randomUUID.bind(crypto) });
    let oldest;
    try {
      oldest = await captureWorkspaceSnapshot(root.id, 'auto');
    } finally {
      vi.unstubAllGlobals();
    }
    expect(oldest.payload.imagesByTarget[canvas][0].imageBlobHash).toBe(hashValue);
    await inkDb.workspaceSnapshots.bulkPut(Array.from({ length: 40 }, (_, index) => ({ ...oldest,
      id: `more-recent-${index}`, createdAt: oldest.createdAt + index + 1, payload: { ...oldest.payload, imagesByTarget: {} },
    })));
    expect(await listWorkspaceSnapshots(root.id)).toHaveLength(40);
    expect(await inkDb.kv.get(`snapshot-media:${hashValue}`)).toBeUndefined();
  });

  it('compares edits to existing IDs and formats signed summary deltas', () => {
    const kept = stroke('same', target);
    const before = stroke('edited', target);
    const removed = stroke('removed', target);
    const diff = computeTargetStrokeDiff([structuredClone(kept), stroke('added', target), stroke('edited', target, 2)], [kept, before, removed]);
    expect(diff).toEqual({ addedIds: new Set(['added', 'edited']), removedStrokes: [before, removed], unchangedIds: new Set(['same']) });
    expect(formatSnapshotSummary({ strokesDelta: 18, notesDelta: -3, clipsDelta: 2, linksDelta: 1,
      totalStrokes: 18, totalNotes: 2, totalClips: 2, totalLinks: 1 })).toBe('+18 笔迹 · -3 笔记 · +2 摘录 · +1 关联');
  });

  it('defers automatic captures per workspace and includes edits made during the freeze', async () => {
    const first = newDocument('board', 'First', 'freeze-first');
    const second = newDocument('board', 'Second', 'freeze-second');
    await inkDb.documents.bulkPut([first, second]);
    enterWritingFreeze();
    for (const workspace of [first, second]) {
      for (let edit = 0; edit < AUTO_SNAPSHOT_MIN_EDITS; edit++) recordWorkspaceEditForAutoSnapshot(workspace.id);
    }
    await Promise.resolve();
    await inkDb.notes.put(note('late', 'board:freeze-first', 'latest edit'));
    recordWorkspaceEditForAutoSnapshot(first.id);
    expect(await inkDb.workspaceSnapshots.count()).toBe(0);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    exitWritingFreeze();
    vi.advanceTimersByTime(499);
    expect(await inkDb.workspaceSnapshots.count()).toBe(0);
    vi.advanceTimersByTime(3);
    vi.useRealTimers();
    await vi.waitFor(async () => {
      const snapshots = await inkDb.workspaceSnapshots.toArray();
      expect(snapshots).toHaveLength(2);
      expect(snapshots).toEqual(expect.arrayContaining([
        expect.objectContaining({ workspaceId: first.id, kind: 'auto', summary: expect.objectContaining({ totalNotes: 1 }) }),
        expect.objectContaining({ workspaceId: second.id, kind: 'auto' }),
      ]));
    });
  });

  it('applies both the minimum edit count and the minimum capture interval', async () => {
    const now = 4_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const workspace = newDocument('board', 'Automatic', 'automatic');
    await inkDb.documents.put(workspace);
    await captureWorkspaceSnapshot(workspace.id, 'manual');
    await inkDb.documents.update(workspace.id, { title: 'Changed after manual snapshot' });
    for (let edit = 0; edit < AUTO_SNAPSHOT_MIN_EDITS; edit++) recordWorkspaceEditForAutoSnapshot(workspace.id);
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    expect(await listWorkspaceSnapshots(workspace.id)).toHaveLength(1);

    clock.mockReturnValue(now + AUTO_SNAPSHOT_MIN_INTERVAL_MS);
    recordWorkspaceEditForAutoSnapshot(workspace.id);
    await vi.waitFor(async () => {
      const snapshots = await listWorkspaceSnapshots(workspace.id);
      expect(snapshots.map(({ kind }) => kind)).toEqual(['auto', 'manual']);
    });
  });

  it('allows concurrent stroke writes while snapshot encoding is in flight', async () => {
    await inkDb.strokes.put(stroke('before-capture', target));
    const originalEncode = snapshotMedia.encodeStoredWorkspaceSnapshot;
    let signalEncodingStarted!: () => void;
    let releaseEncoding!: () => void;
    const encodingStarted = new Promise<void>((resolve) => { signalEncodingStarted = resolve; });
    const encodingGate = new Promise<void>((resolve) => { releaseEncoding = resolve; });
    let txDuringEncode: unknown = 'not-called';

    vi.spyOn(snapshotMedia, 'encodeStoredWorkspaceSnapshot').mockImplementation(async (snapshot, json) => {
      txDuringEncode = Dexie.currentTransaction;
      signalEncodingStarted();
      await encodingGate;
      return originalEncode(snapshot, json);
    });

    const capturePromise = captureWorkspaceSnapshot(root.id, 'manual', 'Concurrent');
    await encodingStarted;
    expect(txDuringEncode).toBeNull();

    // If capture still held a 10-table rw transaction across encoding, this write would block
    // waiting for encodingGate and deadlock until the timeout fires.
    const liveWrite = stroke('during-encode', target);
    await Promise.race([
      inkDb.strokes.put(liveWrite),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('inkDb.strokes write blocked by snapshot transaction')), 500)),
    ]);
    expect(await inkDb.strokes.get(liveWrite.id)).toEqual(liveWrite);

    releaseEncoding();
    const snapshot = await capturePromise;
    expect(snapshot.payload.strokesByTarget[target]?.map(({ id }) => id)).toEqual(['before-capture']);
    expect(await inkDb.strokes.get(liveWrite.id)).toEqual(liveWrite);
    expect((await listWorkspaceSnapshots(root.id)).map(({ id }) => id)).toEqual([snapshot.id]);
  });

  it('uses the v9 parentWorkspaceId index, avoids rw locks on live tables, and runs hashing/encoding off-lock', async () => {
    const liveTables = new Set(['documents', 'strokes', 'notes', 'clips', 'images', 'docRefs', 'pageFrames', 'spatialLinks']);
    const rwTablesSeen: string[][] = [];
    const originalTransaction = inkDb.transaction.bind(inkDb);
    vi.spyOn(inkDb, 'transaction').mockImplementation(((...args: unknown[]) => {
      const mode = args[0];
      const tables = args[1];
      if (mode === 'rw' || mode === 'rw!' || mode === 'rw?') {
        const names = (Array.isArray(tables) ? tables : [tables]).map((table) =>
          typeof table === 'string' ? table : (table as { name: string }).name,
        );
        rwTablesSeen.push(names);
      }
      return (originalTransaction as (...callArgs: unknown[]) => unknown)(...args);
    }) as typeof inkDb.transaction);

    const waitForSpy = vi.spyOn(Dexie, 'waitFor');
    const filterSpy = vi.spyOn(inkDb.documents, 'filter');
    const whereSpy = vi.spyOn(inkDb.documents, 'where');
    const txStates: Array<unknown> = [];
    const originalHash = snapshotMedia.snapshotContentHash;
    vi.spyOn(snapshotMedia, 'snapshotContentHash').mockImplementation((json) => {
      txStates.push(Dexie.currentTransaction);
      return originalHash(json);
    });
    const originalEncode = snapshotMedia.encodeStoredWorkspaceSnapshot;
    vi.spyOn(snapshotMedia, 'encodeStoredWorkspaceSnapshot').mockImplementation((snapshot, json) => {
      txStates.push(Dexie.currentTransaction);
      return originalEncode(snapshot, json);
    });

    await inkDb.images.put({ ...image('inline-img', canvas), imageDataUrl: 'data:image/png;base64,AAEC' });
    await captureWorkspaceSnapshot(root.id, 'manual');
    await inkDb.strokes.put(stroke('changed-for-auto', target));
    await captureWorkspaceSnapshot(root.id, 'auto');

    const now = 8_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const autoWs = newDocument('board', 'AutoIndexed', 'auto-indexed');
    await inkDb.documents.put(autoWs);
    for (let edit = 0; edit < AUTO_SNAPSHOT_MIN_EDITS; edit++) recordWorkspaceEditForAutoSnapshot(autoWs.id);
    await vi.waitFor(async () => {
      expect(await inkDb.workspaceSnapshots.where('workspaceId').equals(autoWs.id).count()).toBe(1);
    });
    clock.mockRestore();

    expect(rwTablesSeen.length).toBeGreaterThan(0);
    for (const names of rwTablesSeen) {
      expect(names.some((name) => liveTables.has(name))).toBe(false);
    }
    expect(waitForSpy).not.toHaveBeenCalled();
    expect(txStates.length).toBeGreaterThan(0);
    expect(txStates.every((tx) => tx === null)).toBe(true);
    expect(whereSpy).toHaveBeenCalledWith('parentWorkspaceId');
    expect(filterSpy).not.toHaveBeenCalled();
  });

  it('preserves monotonic timestamps, content-hash deduplication, and interval throttling when captures race', async () => {
    const originalEncode = snapshotMedia.encodeStoredWorkspaceSnapshot;

    // 1. Overlapping manual captures preserve strictly monotonic createdAt.
    let started!: () => void;
    let release!: () => void;
    let firstPaused = true;
    const manualStarted = new Promise<void>((resolve) => { started = resolve; });
    const manualGate = new Promise<void>((resolve) => { release = resolve; });
    const encodeSpy = vi.spyOn(snapshotMedia, 'encodeStoredWorkspaceSnapshot').mockImplementation(async (snapshot, json) => {
      if (firstPaused) {
        firstPaused = false;
        started();
        await manualGate;
      }
      return originalEncode(snapshot, json);
    });

    const firstCapture = captureWorkspaceSnapshot(root.id, 'manual', 'First');
    await manualStarted;
    const secondCapture = await captureWorkspaceSnapshot(root.id, 'manual', 'Second');
    release();
    const finishedFirst = await firstCapture;
    expect(finishedFirst.createdAt).toBeGreaterThan(secondCapture.createdAt);
    expect((await listWorkspaceSnapshots(root.id)).map(({ id }) => id)).toEqual([finishedFirst.id, secondCapture.id]);

    // 2. Overlapping auto captures with identical content deduplicate in Phase 3.
    await inkDb.strokes.put(stroke('auto-race-stroke', target));
    let autoStartedResolve!: () => void;
    let autoRelease!: () => void;
    let pauseFirstAuto = true;
    const autoStarted = new Promise<void>((resolve) => { autoStartedResolve = resolve; });
    const autoGate = new Promise<void>((resolve) => { autoRelease = resolve; });
    encodeSpy.mockImplementation(async (snapshot, json) => {
      if (pauseFirstAuto) {
        pauseFirstAuto = false;
        autoStartedResolve();
        await autoGate;
      }
      return originalEncode(snapshot, json);
    });

    const autoA = captureWorkspaceSnapshot(root.id, 'auto');
    await autoStarted;
    const autoB = await captureWorkspaceSnapshot(root.id, 'auto');
    autoRelease();
    const resolvedAutoA = await autoA;
    expect(resolvedAutoA.id).toBe(autoB.id);
    expect((await listWorkspaceSnapshots(root.id)).filter(({ kind }) => kind === 'auto')).toHaveLength(1);

    // 3. Background captureAutomatically aborts commit if another snapshot lands within AUTO_SNAPSHOT_MIN_INTERVAL_MS.
    const now = 12_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const racedWs = newDocument('board', 'RacedAuto', 'raced-auto');
    await inkDb.documents.put(racedWs);
    let bgStartedResolve!: () => void;
    let bgRelease!: () => void;
    let pauseBg = true;
    const bgStarted = new Promise<void>((resolve) => { bgStartedResolve = resolve; });
    const bgGate = new Promise<void>((resolve) => { bgRelease = resolve; });
    encodeSpy.mockImplementation(async (snapshot, json) => {
      if (pauseBg && snapshot.workspaceId === racedWs.id && snapshot.kind === 'auto') {
        pauseBg = false;
        bgStartedResolve();
        await bgGate;
      }
      return originalEncode(snapshot, json);
    });

    for (let edit = 0; edit < AUTO_SNAPSHOT_MIN_EDITS; edit++) recordWorkspaceEditForAutoSnapshot(racedWs.id);
    await bgStarted;
    const manualDuringBg = await captureWorkspaceSnapshot(racedWs.id, 'manual', 'Interleaved');
    bgRelease();
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    expect((await listWorkspaceSnapshots(racedWs.id)).map(({ id }) => id)).toEqual([manualDuringBg.id]);
    clock.mockRestore();
  });

  it('aborts snapshot commit cleanly without writing if inkDb switches between read and write phases', async () => {
    await inkDb.images.put({ ...image('switch-img', canvas), imageDataUrl: 'data:image/png;base64,AAEC' });
    const originalEncode = snapshotMedia.encodeStoredWorkspaceSnapshot;
    let started!: () => void;
    let release!: () => void;
    const encodingStarted = new Promise<void>((resolve) => { started = resolve; });
    const encodingGate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(snapshotMedia, 'encodeStoredWorkspaceSnapshot').mockImplementation(async (snapshot, json) => {
      started();
      await encodingGate;
      return originalEncode(snapshot, json);
    });

    const guest = openGuestInkDb();
    try {
      const capturePromise = captureWorkspaceSnapshot(root.id, 'manual', 'ShouldAbort');
      await encodingStarted;
      await guest.db.open();
      guest.activate();
      release();

      await expect(capturePromise).rejects.toThrow('快照保存期间工作区数据库已切换');
      expect(await personalInkDb.workspaceSnapshots.count()).toBe(0);
      expect(await personalInkDb.kv.where('key').startsWith('snapshot-media:').count()).toBe(0);
      expect(await guest.db.workspaceSnapshots.count()).toBe(0);
      expect(await guest.db.kv.where('key').startsWith('snapshot-media:').count()).toBe(0);
    } finally {
      await guest.dispose();
    }
  });
});
