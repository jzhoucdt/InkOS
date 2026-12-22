import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { computePointsBBox, StrokeSpatialIndex } from '../../engine/spatialIndex';
import type { CanvasImage, MarkdownNote, PdfClipCard, Stroke, StrokePoint } from '../../types/ink';
import { newDocument } from '../library';
import { applyChanges, strokesWithErasePreview, useInkStore, type ErasePreviewChange } from '../useInkStore';

const target = 'pdf-page:erase-test:1';
const otherPage = 'pdf-page:erase-test:2';
const state = useInkStore.getState;
const readStrokes = () => state().strokesByTarget[target];
const readLiveStrokes = () => strokesWithErasePreview(readStrokes() ?? [], state().erasePreviewByTarget[target]);

function line(id: string, y: number, layerId: Stroke['layerId'] = 'annotation'): Stroke {
  const points: StrokePoint[] = [
    { x: 0, y, pressure: 0.3, timestamp: 0, tiltX: 0, tiltY: 0 },
    { x: 100, y, pressure: 0.7, timestamp: 100, tiltX: 0, tiltY: 0 },
  ];
  return {
    id, targetId: target, layerId, points, bbox: computePointsBBox(points, 1),
    brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: 0.4 },
    cluster_id: null, dirty: false, createdAt: 1, updatedAt: 1,
  };
}

function mockEraseFrames() {
  const frames = new Map<number, FrameRequestCallback>();
  let next = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++next, callback);
    return next;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id); });
  return {
    frames,
    flush() {
      const callbacks = [...frames.values()];
      frames.clear();
      for (const callback of callbacks) callback(0);
    },
  };
}

describe('live stroke erase sessions', () => {
  beforeEach(async () => {
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
  });

  afterEach(async () => {
    state().cancelEraseSession(target);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await state().flushPersistence();
    await inkDb.delete();
  });

  it('starts with partial erasing and allows switching to whole-stroke mode', () => {
    expect(state().brushSlots.find((slot) => slot.kind === 'eraser')?.eraserMode).toBe('partial');

    state().setActiveTool('eraser');
    expect(state().eraserMode).toBe('partial');
    state().setEraserMode('stroke');
    expect(state().activeBrushPreset.eraserMode).toBe('stroke');
    expect(state().wheelSlots[state().activeWheelSlotIndex]).toMatchObject({ tool: 'eraser', eraserMode: 'stroke' });
    expect(state().brushSlots.find((slot) => slot.kind === 'eraser')?.eraserMode).toBe('partial');
  });

  it.each([false, true])('splits a long two-point line and undoes both fragments together (snapped=%s)', (snapped) => {
    const original = line('long-line', 100);
    original.points[0].x = 50;
    original.points[1].x = 450;
    original.bbox = computePointsBBox(original.points, 1);
    if (snapped) original.snappedShape = { kind: 'line', points: original.points };
    useInkStore.setState({ strokesByTarget: { [target]: [original] } });

    const { beginEraseSession, applyLiveErase, commitEraseSession, undo } = state();
    const radius = 10;
    const effectiveRadius = radius + original.brush.size * 0.25;
    beginEraseSession(target);
    applyLiveErase(target, [{ x: 250, y: 60 }, { x: 250, y: 140 }], radius, 'partial');

    const fragments = readLiveStrokes();
    expect(fragments).toHaveLength(2);
    const [left, right] = fragments;
    expect(new Set([original.id, left.id, right.id]).size).toBe(3);
    expect(left.points[0]).toEqual(original.points[0]);
    expect(left.points.at(-1)?.x).toBeCloseTo(250 - effectiveRadius);
    expect(right.points[0].x).toBeCloseTo(250 + effectiveRadius);
    expect(right.points.at(-1)).toEqual(original.points.at(-1));
    for (const { points } of fragments) {
      expect(points.length).toBeGreaterThan(2);
      for (let index = 1; index < points.length; index += 1) {
        expect(points[index].x - points[index - 1].x).toBeLessThanOrEqual(6);
      }
    }
    expect(readStrokes()).toEqual([original]);

    commitEraseSession(target);
    expect(readStrokes()).toEqual(fragments);
    expect(state().undoByTarget[target]).toHaveLength(1);
    undo(target);
    expect(readStrokes()).toEqual([original]);
  });

  it('shows each new cut immediately and undoes and redoes the entire swipe in one step', async () => {
    const first = line('first', 0);
    const second = line('second', -30);
    const missed = line('missed', 80);
    const locked = line('locked', 0, 'custom:locked');
    const hidden = line('hidden', 0, 'ai-notes');
    const initial = [first, missed, locked, second, hidden];
    const onOtherPage = { ...line('other-page', 0), targetId: otherPage } as const;
    const page = {
      ...newDocument('pdf', 'Erase test', 'erase-test'),
      pageCount: 2, sourceSha256: 'erase-test-pdf',
      virtualPages: [{ id: 3, afterPage: 1, paper: 'blank' as const }],
      layers: [...state().layers.map((layer) => ({ ...layer, visible: layer.id !== 'ai-notes' })),
        { id: 'custom:locked', name: 'Locked', visible: true, locked: true, opacity: 1 }],
    };
    const position = { targetId: target, x: 0, y: -50, width: 100, height: 100, createdAt: 1 } as const;
    const image: CanvasImage = { ...position, id: 'image', imageDataUrl: 'data:image/png;base64,AA==' };
    const clip: PdfClipCard = {
      ...position, id: 'clip', sourceDocId: page.id, sourcePage: 1,
      sourceRect: { minX: 0, minY: 0, maxX: 100, maxY: 100 }, imageDataUrl: image.imageDataUrl,
    };
    const note: MarkdownNote = { ...position, id: 'note', content: 'Keep me', collapsed: false, updatedAt: 1 };
    const pageBlob = new Blob(['PDF test source'], { type: 'application/pdf' });
    await Promise.all([
      inkDb.strokes.bulkPut([...initial, onOtherPage]),
      inkDb.documents.put(page),
      inkDb.blobs.put({ sha256: page.sourceSha256, blob: pageBlob }),
      inkDb.images.put(image),
      inkDb.clips.put(clip),
      inkDb.notes.put(note),
    ]);
    useInkStore.setState({
      hydrated: true, activeTabId: page.id, documents: [page],
      strokesByTarget: { [target]: initial, [otherPage]: [onOtherPage] },
      imagesByTarget: { [target]: [image] }, clipsByTarget: { [target]: [clip] }, notesByTarget: { [target]: [note] },
    });

    const { beginEraseSession, applyLiveErase, commitEraseSession, flushPersistence, undo, redo } = state();
    beginEraseSession(target);
    applyLiveErase(target, [{ x: 30, y: -10 }, { x: 30, y: 20 }], 6, 'partial');

    const [left, right, ...remaining] = readLiveStrokes();
    expect(new Set([first.id, left.id, right.id]).size).toBe(3);
    expect(left.points[0]).toEqual(first.points[0]);
    expect(left.points.at(-1)?.x).toBeLessThanOrEqual(24);
    expect(right.points[0].x).toBeGreaterThanOrEqual(36);
    expect(right.points.at(-1)).toEqual(first.points.at(-1));
    expect(remaining).toEqual(initial.slice(1));
    expect(state().undoByTarget[target] ?? []).toHaveLength(0);

    applyLiveErase(target, [{ x: 30, y: 20 }, { x: 75, y: 20 }], 6, 'partial');
    applyLiveErase(target, [{ x: 75, y: 20 }, { x: 75, y: -40 }], 6, 'partial');
    const final = readLiveStrokes();
    expect(final).toHaveLength(8);
    expect(final[0]).toBe(left);
    expect(final[3]).toBe(missed);
    expect(final[4]).toBe(locked);
    expect(final.at(-1)).toBe(hidden);
    expect(final).not.toContain(right);
    expect(final).not.toContain(second);
    expect(state().undoByTarget[target] ?? []).toHaveLength(0);
    expect(readStrokes()).toBe(initial);
    await flushPersistence();
    expect(await inkDb.strokes.get(first.id)).toEqual(first);
    expect(await inkDb.strokes.get(left.id)).toBeUndefined();

    commitEraseSession(target);
    expect(readStrokes()).toEqual(final);
    expect(state().undoByTarget[target]).toHaveLength(1);
    await flushPersistence();
    expect(await inkDb.strokes.get(first.id)).toBeUndefined();
    expect(await inkDb.strokes.get(right.id)).toBeUndefined();
    expect(await inkDb.strokes.get(left.id)).toEqual(left);

    undo(target);
    expect(readStrokes()).toEqual(initial);
    expect(state().undoByTarget[target]).toHaveLength(0);
    await flushPersistence();
    expect(await inkDb.strokes.get(first.id)).toEqual(first);
    expect(await inkDb.strokes.get(second.id)).toEqual(second);
    expect(await inkDb.strokes.get(left.id)).toBeUndefined();

    redo(target);
    expect(readStrokes()).toEqual(final);
    expect(state().redoByTarget[target]).toHaveLength(0);
    expect(state().strokesByTarget[otherPage][0]).toBe(onOtherPage);
    expect(state().imagesByTarget[target][0]).toBe(image);
    expect(state().clipsByTarget[target][0]).toBe(clip);
    expect(state().notesByTarget[target][0]).toBe(note);
    await flushPersistence();
    expect(await inkDb.images.get(image.id)).toEqual(image);
    expect(await inkDb.clips.get(clip.id)).toEqual(clip);
    expect(await inkDb.notes.get(note.id)).toEqual(note);
    expect(await inkDb.documents.get(page.id)).toEqual(page);
    expect(await (await inkDb.blobs.get(page.sourceSha256))?.blob.text()).toBe(await pageBlob.text());
  });

  it('preserves redo history on a miss or when a live whole-stroke removal is canceled', () => {
    const original = line('keep', 0);
    const added = line('previously-added', 30, 'tool:gel');
    const { addStroke, beginEraseSession, applyLiveErase, commitEraseSession, cancelEraseSession, undo, redo } = state();
    useInkStore.setState({ strokesByTarget: { [target]: [original] } });
    addStroke(added);
    undo(target);

    beginEraseSession(target);
    applyLiveErase(target, [{ x: 50, y: 100 }], 6, 'partial');
    commitEraseSession(target);
    expect(readStrokes()).toEqual([original]);
    expect(state().undoByTarget[target]).toHaveLength(0);
    expect(state().redoByTarget[target]).toHaveLength(1);

    beginEraseSession(target);
    applyLiveErase(target, [{ x: 50, y: 0 }], 6, 'stroke');
    expect(readLiveStrokes()).toEqual([]);
    expect(readStrokes()).toEqual([original]);
    cancelEraseSession(target);
    expect(readLiveStrokes()[0]).toBe(original);
    expect(readStrokes()[0]).toBe(original);
    expect(state().undoByTarget[target]).toHaveLength(0);
    expect(state().redoByTarget[target]).toHaveLength(1);

    redo(target);
    expect(readStrokes()).toEqual([original, added]);
  });

  it('publishes only each move’s hit delta across frames and coalesces moves within a frame', () => {
    const { frames, flush } = mockEraseFrames();
    const initial = Array.from({ length: 128 }, (_, index) => line(`line-${index}`, index * 20));
    useInkStore.setState({ strokesByTarget: { [target]: initial } });
    const { beginEraseSession, applyLiveErase, getPublishedErasePreview, subscribeErasePreview } = state();
    const observed: (readonly ErasePreviewChange[])[] = [];
    const unsubscribe = subscribeErasePreview(target, (changes) => observed.push(changes));
    beginEraseSession(target);
    const storeChanged = vi.fn();
    const unsubscribeStore = useInkStore.subscribe(storeChanged);
    const fullScan = vi.spyOn(initial, 'flatMap');
    const fullDiff = vi.spyOn(initial, 'map');

    const moves = 12;
    for (let index = 0; index < moves; index++) {
      applyLiveErase(target, [{ x: 50, y: index * 20 }], 4, 'stroke');
      expect(frames.size).toBe(1);
      flush();
      expect(observed.at(-1)).toEqual([
        { original: initial[index], previous: [initial[index]], current: [], removed: [initial[index]], inserted: [] },
      ]);
    }
    expect(observed).toHaveLength(moves);
    applyLiveErase(target, [{ x: 30, y: moves * 20 }], 4, 'partial');
    const [transientLeft, transientRight] = state().erasePreviewByTarget[target]!.get(initial[moves])!;
    applyLiveErase(target, [{ x: 70, y: moves * 20 }], 4, 'partial');
    expect(observed).toHaveLength(moves);
    expect(getPublishedErasePreview(target)?.size).toBe(moves);
    expect(frames.size).toBe(1);

    flush();
    expect(observed).toHaveLength(moves + 1);
    const [combined] = observed[moves];
    expect(combined.removed).toEqual([initial[moves]]);
    expect(combined.inserted).toEqual(combined.current);
    expect(combined.current[0]).toBe(transientLeft);
    expect(combined.current).not.toContain(transientRight);
    expect(combined.current).toHaveLength(3);
    expect(getPublishedErasePreview(target)?.get(initial[moves])).toBe(combined.current);
    expect(fullScan).not.toHaveBeenCalled();
    expect(fullDiff).not.toHaveBeenCalled();
    expect(storeChanged).toHaveBeenCalledTimes(1);
    unsubscribeStore();
    unsubscribe();
  });

  it('commits pending cuts before the next frame while preserving a concurrent replacement and insertion', () => {
    const { frames, flush } = mockEraseFrames();
    const first = line('first', 0);
    const second = line('second', 20);
    const remoteFirst = { ...first, updatedAt: 2 };
    const remoteAddition = line('remote', 40);
    useInkStore.setState({ strokesByTarget: { [target]: [first, second] } });
    const { beginEraseSession, applyLiveErase, commitEraseSession, getPublishedErasePreview, subscribeErasePreview, undo } = state();
    const observed: { changes: readonly ErasePreviewChange[]; committed: Stroke[] }[] = [];
    const unsubscribe = subscribeErasePreview(target, (changes) => observed.push({ changes, committed: readStrokes() }));
    beginEraseSession(target);
    applyLiveErase(target, [{ x: 50, y: 0 }], 4, 'partial');
    flush();
    const publishedFirst = observed[0].changes[0].current;

    useInkStore.setState({ strokesByTarget: { [target]: [remoteFirst, remoteAddition, second] } });
    applyLiveErase(target, [{ x: 50, y: 20 }], 4, 'partial');
    const [, , left, right] = readLiveStrokes();
    expect(frames.size).toBe(1);
    commitEraseSession(target);

    expect(frames.size).toBe(0);
    expect(getPublishedErasePreview(target)).toBeUndefined();
    expect(readStrokes()).toEqual([remoteFirst, remoteAddition, left, right]);
    expect(observed).toHaveLength(2);
    expect(observed[1].committed).toBe(readStrokes());
    expect(observed[1].changes).toEqual([
      { original: first, previous: publishedFirst, current: [first], removed: publishedFirst, inserted: [first] },
    ]);
    expect(state().undoByTarget[target]).toHaveLength(1);
    undo(target);
    expect(readStrokes()).toEqual([remoteFirst, remoteAddition, second]);
    unsubscribe();
  });

  it('discards pending cuts and restores only the published preview on cancellation', () => {
    const { frames, flush } = mockEraseFrames();
    const first = line('first', 0);
    const second = line('second', 20);
    useInkStore.setState({ strokesByTarget: { [target]: [first, second] } });
    const { beginEraseSession, applyLiveErase, cancelEraseSession, subscribeErasePreview } = state();
    const onPreview = vi.fn();
    const unsubscribe = subscribeErasePreview(target, onPreview);
    beginEraseSession(target);
    applyLiveErase(target, [{ x: 50, y: 0 }], 4, 'stroke');
    flush();
    applyLiveErase(target, [{ x: 50, y: 20 }], 4, 'stroke');
    cancelEraseSession(target);

    expect(frames.size).toBe(0);
    expect(onPreview).toHaveBeenCalledTimes(2);
    expect(onPreview).toHaveBeenLastCalledWith([
      { original: first, previous: [], current: [first], removed: [], inserted: [first] },
    ]);
    expect(readLiveStrokes()).toEqual([first, second]);
    expect(state().undoByTarget[target]).toBeUndefined();
    unsubscribe();
  });

  it('reuses cached target StrokeSpatialIndex with zero full rebuilds across repeated erase sessions, commits, adds, undo, and redo', () => {
    const initial = Array.from({ length: 200 }, (_, index) => line(`s-${index}`, index * 15));
    useInkStore.setState({ strokesByTarget: { [target]: initial } });

    const loadSpy = vi.spyOn(StrokeSpatialIndex.prototype, 'load');
    const { beginEraseSession, applyLiveErase, commitEraseSession, cancelEraseSession, addStroke, undo, redo } = state();

    beginEraseSession(target);
    expect(loadSpy).toHaveBeenCalledTimes(1);
    cancelEraseSession(target);

    beginEraseSession(target);
    expect(loadSpy).toHaveBeenCalledTimes(1);
    applyLiveErase(target, [{ x: 50, y: 0 }], 5, 'partial');
    commitEraseSession(target);

    beginEraseSession(target);
    expect(loadSpy).toHaveBeenCalledTimes(1);
    applyLiveErase(target, [{ x: 10, y: 0 }], 5, 'stroke');
    const afterFragmentErase = readLiveStrokes();
    expect(afterFragmentErase.filter((candidate) => candidate.points[0].y === 0)).toHaveLength(1);
    commitEraseSession(target);

    const added = line('added-after', -40);
    addStroke(added);
    beginEraseSession(target);
    expect(loadSpy).toHaveBeenCalledTimes(1);
    applyLiveErase(target, [{ x: 50, y: -40 }], 5, 'stroke');
    expect(readLiveStrokes()).not.toContain(added);
    cancelEraseSession(target);

    undo(target);
    beginEraseSession(target);
    expect(loadSpy).toHaveBeenCalledTimes(1);
    cancelEraseSession(target);

    redo(target);
    beginEraseSession(target);
    expect(loadSpy).toHaveBeenCalledTimes(1);
    applyLiveErase(target, [{ x: 50, y: -40 }], 5, 'stroke');
    expect(readLiveStrokes()).not.toContain(added);
    cancelEraseSession(target);
  });

  it('reverts temporary preview fragments on cancelEraseSession so the next session hits restored originals with no ghost hits', () => {
    const first = line('first', 0);
    useInkStore.setState({ strokesByTarget: { [target]: [first] } });
    const { beginEraseSession, applyLiveErase, cancelEraseSession, commitEraseSession } = state();

    beginEraseSession(target);
    applyLiveErase(target, [{ x: 50, y: 0 }], 5, 'partial');
    expect(readLiveStrokes()).toHaveLength(2);
    cancelEraseSession(target);
    expect(readStrokes()).toEqual([first]);

    beginEraseSession(target);
    applyLiveErase(target, [{ x: 50, y: 0 }], 4, 'stroke');
    expect(readLiveStrokes()).toEqual([]);
    commitEraseSession(target);
    expect(readStrokes()).toEqual([]);
  });

  it('clears cached target spatial indexes on evictWorkspaceFromMemory and clearAccountWorkspaceMemory', async () => {
    const doc = newDocument('pdf', 'Evict test', 'evict-doc');
    const evictTarget = `pdf-page:${doc.id}:1` as const;
    const strokeOnEvict = { ...line('evict-stroke', 0), targetId: evictTarget };
    useInkStore.setState({
      documents: [doc],
      hydratedWorkspaceIds: [doc.id],
      strokesByTarget: { [evictTarget]: [strokeOnEvict] },
    });

    const loadSpy = vi.spyOn(StrokeSpatialIndex.prototype, 'load');
    const { beginEraseSession, cancelEraseSession, evictWorkspaceFromMemory, clearAccountWorkspaceMemory } = state();

    beginEraseSession(evictTarget);
    cancelEraseSession(evictTarget);
    expect(loadSpy).toHaveBeenCalledTimes(1);

    await evictWorkspaceFromMemory(doc.id, { deleted: true });
    useInkStore.setState({ strokesByTarget: { [evictTarget]: [strokeOnEvict] } });
    beginEraseSession(evictTarget);
    cancelEraseSession(evictTarget);
    expect(loadSpy).toHaveBeenCalledTimes(2);

    clearAccountWorkspaceMemory();
    useInkStore.setState({ strokesByTarget: { [evictTarget]: [strokeOnEvict] } });
    beginEraseSession(evictTarget);
    cancelEraseSession(evictTarget);
    expect(loadSpy).toHaveBeenCalledTimes(3);
  });

  it('keeps a same-ID replacement when canceling a partial erase after an external update', () => {
    const first = line('changed', 0);
    const moved = line('changed', 50);
    const { beginEraseSession, applyLiveErase, cancelEraseSession } = state();
    useInkStore.setState({ strokesByTarget: { [target]: [first] } });
    beginEraseSession(target);
    applyLiveErase(target, [{ x: 50, y: 0 }], 5, 'partial');
    expect(readLiveStrokes()).toHaveLength(2);
    useInkStore.setState({ strokesByTarget: { [target]: [moved] } });
    applyLiveErase(target, [{ x: 50, y: 0 }], 5, 'stroke');
    cancelEraseSession(target);
    beginEraseSession(target);
    applyLiveErase(target, [{ x: 50, y: 50 }], 5, 'stroke');
    expect(readLiveStrokes()).toEqual([]);
  });
});

describe('applyChanges parity with legacy splice', () => {
  type Item = { id: string; value: number };
  type Change = { entity: Item; index: number };
  const item = (id: string, value = 0): Item => ({ id, value });
  const base = Array.from({ length: 10 }, (_, index) => item(`s-${index}`, index));

  function referenceSplice(items: Item[] | undefined, removed: Change[], inserted: Change[]): Item[] {
    const replacedIds = new Set([...removed, ...inserted].map(({ entity }) => entity.id));
    const next = (items ?? []).filter(({ id }) => !replacedIds.has(id));
    for (const { entity, index } of inserted) next.splice(index, 0, entity);
    return next;
  }

  it.each([
    { name: 'empty source', items: undefined, indices: [0] },
    { name: 'ordered inserts', items: base, indices: [0, 4, 9] },
    { name: 'beyond the end', items: base, indices: [99, 100] },
    { name: 'duplicate indices', items: base, indices: [2, 2] },
    { name: 'non-monotonic indices', items: base, indices: [6, 1, 4] },
    { name: 'negative indices', items: base, indices: [2, -1, -20] },
    { name: 'fractional indices', items: base, indices: [1.5, 3] },
  ])('matches splice for $name', ({ items, indices }) => {
    const inserted = indices.map((index, order) => ({ entity: item(`insert-${order}`), index }));
    const expected = referenceSplice(items, [], inserted);
    expect(applyChanges(items, [], inserted)).toStrictEqual(expected);
  });

  it('matches erase-only and same-ID replacement edits', () => {
    const removed = [2, 5].map((index) => ({ entity: base[index], index }));
    const inserted = [{ entity: item(base[3].id, 42), index: 4 }];
    expect(applyChanges(base, removed, [])).toStrictEqual(referenceSplice(base, removed, []));
    expect(applyChanges(base, removed, inserted)).toStrictEqual(referenceSplice(base, removed, inserted));
  });

  it('matches splice through a 2,000-stroke erase, undo and redo', () => {
    const source = Array.from({ length: 2000 }, (_, index) => item(`s-${index}`, index));
    const removed: Change[] = [];
    const inserted: Change[] = [];
    for (let index = 0; index < source.length; index += 8) {
      const position = index + removed.length;
      removed.push({ entity: source[index], index });
      inserted.push({ entity: item(`left-${index}`), index: position });
      inserted.push({ entity: item(`right-${index}`), index: position + 1 });
    }
    const expectedErase = referenceSplice(source, removed, inserted);
    const expectedUndo = referenceSplice(expectedErase, inserted, removed);
    const expectedRedo = referenceSplice(expectedUndo, removed, inserted);
    const erased = applyChanges(source, removed, inserted);
    expect(erased).toStrictEqual(expectedErase);
    const undone = applyChanges(erased, inserted, removed);
    expect(undone).toStrictEqual(expectedUndo);
    expect(undone).toStrictEqual(source);
    expect(applyChanges(undone, removed, inserted)).toStrictEqual(expectedRedo);
  });
});
