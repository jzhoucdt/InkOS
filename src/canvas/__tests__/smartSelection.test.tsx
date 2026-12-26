// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newDocument } from '../../store/library';
import { DOC_REF_MIME } from '../../store/docRefCards';
import { useInkStore } from '../../store/useInkStore';
import type { CanvasImage, CanvasPageFrame, InkSelection, MarkdownNote, PdfClipCard, SpatialLink, Stroke } from '../../types/ink';
import { CanvasInteractionProvider, useCanvasInteraction } from '../canvasInteraction';
import { boxCorners } from '../geometry';
import { InkCanvas } from '../InkCanvas';
import { areaSelectionIds, selectedElementIds } from '../selection';
import { ROUTED_WHEEL_EVENT, type WheelInput } from '../wheelRouter';

const targetId = 'board:smart-selection';
const board = newDocument('board', 'Smart selection', 'smart-selection');
const image: CanvasImage = {
  id: 'image', targetId, x: 0, y: 0, width: 100, height: 100,
  imageDataUrl: 'data:image/png;base64,aW5r', createdAt: 0,
};
const clip: PdfClipCard = {
  ...image, id: 'clip', sourceDocId: 'pdf', sourcePage: 2, sourceRect: { minX: 0, minY: 0, maxX: 100, maxY: 100 },
};
const pageFrame: CanvasPageFrame = { id: 'page-frame', targetId, docId: 'pdf', page: 2, x: 0, y: 0, w: 100, h: 100, z: 4, createdAt: 0 };
const stroke: Stroke = {
  id: 'stroke', targetId, layerId: 'main', cluster_id: null, dirty: true, createdAt: 0, updatedAt: 0,
  brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: 0 },
  bbox: { minX: 9, minY: 14, maxX: 21, maxY: 16 },
  points: [10, 20].map((x) => ({ x, y: 15, pressure: .5, tiltX: 0, tiltY: 0, timestamp: x })),
};
const note: MarkdownNote = {
  id: 'note', targetId, x: 10, y: 25, width: 20, height: 15,
  content: 'Text', collapsed: false, createdAt: 0, updatedAt: 0,
};
const bothCards = { images: [image], clips: [clip] };
const smallClip = { ...clip, id: 'small-clip', x: 8, y: 9, width: 14, height: 14 };
const tools = ['select-lasso', 'select-rect'] as const;
const noop = () => undefined;
type SelectionTool = (typeof tools)[number];
type Coordinate = readonly [number, number];

describe('smart selection in the mounted ink canvas', () => {
  let mount: HTMLDivElement;
  let root: Root;
  let selection: () => InkSelection;

  beforeEach(() => {
    useInkStore.setState({ ...useInkStore.getInitialState(), documents: [board], activeTabId: board.id }, true);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    await useInkStore.getState().flushPersistence();
    mount.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function Canvas({ onZoomChange, zoom = 1, onClipSource }: { onZoomChange?: (zoom: number) => void; zoom?: number;
    onClipSource?: (docId: string, page: number) => void }) {
    const { getSelection } = useCanvasInteraction();
    useEffect(() => { selection = () => getSelection(targetId)!; }, [getSelection]);
    return <InkCanvas targetId={targetId} zoom={zoom} initialOrigin={{ x: 0, y: 0 }} onZoomChange={onZoomChange} onClipSource={onClipSource} />;
  }

  async function render(tool: SelectionTool, { strokes = [stroke], notes = [], images = [], clips = [], pageFrames = [] }: Partial<InkSelection>,
    onZoomChange?: (zoom: number) => void, onClipSource?: (docId: string, page: number) => void) {
    useInkStore.setState({ activeTool: tool, strokesByTarget: { [targetId]: strokes }, notesByTarget: { [targetId]: notes },
      imagesByTarget: { [targetId]: images }, clipsByTarget: { [targetId]: clips }, pageFramesByTarget: { [targetId]: pageFrames } });
    await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
      <Canvas onZoomChange={onZoomChange} onClipSource={onClipSource} />
    </CanvasInteractionProvider>));
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    Object.assign(canvas, { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop });
    return canvas;
  }

  function pointer(target: Element, type: string, [clientX, clientY]: Coordinate, pointerType = 'mouse',
    buttons = type === 'pointerup' ? 0 : 1, button = 0) {
    target.dispatchEvent(new PointerEvent(type, {
      pointerType, pointerId: 1, clientX, clientY, button, buttons,
      bubbles: true, cancelable: true,
    }));
  }

  function gesture(canvas: HTMLElement, start: Coordinate, end: Coordinate, via: Coordinate[] = [], pointerType = 'mouse') {
    act(() => {
      pointer(canvas, 'pointerdown', start, pointerType);
      for (const point of via) pointer(canvas, 'pointermove', point, pointerType);
      pointer(canvas, 'pointerup', end, pointerType);
    });
  }

  function dragBox(tool: SelectionTool, canvas: HTMLElement, [left, top]: Coordinate, [right, bottom]: Coordinate) {
    if (tool === 'select-rect') gesture(canvas, [left, top], [right, bottom], [[right, bottom]]);
    else gesture(canvas, [left, top], [left, top], [[right, top], [right, bottom], [left, bottom]]);
  }

  function selectedIds() {
    return selectedElementIds(selection());
  }

  const filterButton = () => mount.querySelector<HTMLButtonElement>('.ink-selection-foreground-filter');
  const toolbar = () => mount.querySelector('[role="toolbar"]');
  const toolbarButton = (label: string) => toolbar()?.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
  const undoHistory = () => useInkStore.getState().undoByTarget[targetId] ?? [];
  const undoCount = () => undoHistory().length;
  const contentUndoCount = () => undoHistory().filter((batch) => batch.some((edit) => edit.collection !== 'selection')).length;

  describe.each(tools)('%s', (tool) => {
    it('keeps only handwriting from a small drag over an image and a PDF clip', async () => {
      const canvas = await render(tool, bothCards);
      dragBox(tool, canvas, [5, 8], [22, 20]);
      expect(selectedIds()).toEqual(['stroke']);
      expect(filterButton()).toBeNull();
    });

    it('applies coverage gating when a note is the only foreground hit', async () => {
      const canvas = await render(tool, { ...bothCards, notes: [note] });
      dragBox(tool, canvas, [5, 24], [20, 35]);
      expect(selectedIds()).toEqual(['note']);
    });

    it.each([[54.99, ['stroke']], [55, ['stroke', 'image', 'clip']], [80, ['stroke', 'image', 'clip']]])(
      'gates each card at %s percent coverage', async (right, expected) => {
        const canvas = await render(tool, bothCards);
        dragBox(tool, canvas, [0, 0], [right, 100]);
        expect(selectedIds()).toEqual(expected);
      });

    it.each([{ strokes: [], foreground: 'absent' }, { strokes: [stroke], foreground: 'present' }])(
      'excludes the large backdrop when the small overlapping clip is covered and foreground is $foreground', async ({ strokes }) => {
        const canvas = await render(tool, { strokes, clips: [clip, smallClip] });
        dragBox(tool, canvas, [8, 9], [22, 23]);
        expect(selectedIds()).toEqual([...strokes.map(({ id }) => id), smallClip.id]);
      });

    it('picks only the latest clip when the gesture grazes stacked cards', async () => {
      const topClip = { ...clip, id: 'top-clip' };
      const canvas = await render(tool, { strokes: [], images: [image], clips: [clip, topClip] });
      dragBox(tool, canvas, [90, 70], [110, 80]);
      expect(selectedIds()).toEqual([topClip.id]);
    });

    it.each([
      { id: 'image', images: [image] }, { id: 'clip', clips: [clip] },
      { id: pageFrame.id, pageFrames: [pageFrame] },
    ])('selects $id on a mouse click, touch tap, or drag away from foreground', async ({ id, ...cards }) => {
      const canvas = await render(tool, cards);
      gesture(canvas, [75, 75], [76, 76]);
      expect(selectedIds()).toEqual([id]);
      gesture(canvas, [110, 110], [110, 110]);
      expect(selectedIds()).toEqual([]);
      gesture(canvas, [75, 75], [75, 75], [], 'touch');
      expect(selectedIds()).toEqual([id]);
      dragBox(tool, canvas, [95, 70], [105, 80]);
      expect(selectedIds()).toEqual([id]);
      expect(filterButton()).toBeNull();
    });

    it.each([[54, [stroke.id]], [55, [stroke.id, pageFrame.id]]] as const)(
      'gates a page frame at %s percent coverage with foreground present', async (right, expected) => {
        const canvas = await render(tool, { pageFrames: [pageFrame] });
        dragBox(tool, canvas, [0, 0], [right, 100]);
        expect(selectedIds()).toEqual(expected);
        expect(Boolean(filterButton())).toBe(expected.length > 1);
      });

    it('filters a mixed selection via the toolbar and keeps both handwriting and text', async () => {
      const canvas = await render(tool, { ...bothCards, notes: [note] });
      dragBox(tool, canvas, [0, 0], [100, 100]);
      expect(selectedIds()).toEqual(['stroke', 'note', 'image', 'clip']);
      const button = filterButton()!;
      expect(button.textContent).toBe('仅笔迹');
      expect(button.getAttribute('aria-label')).toBe('仅笔迹');

      const pointerDown = vi.fn();
      document.body.addEventListener('pointerdown', pointerDown, { once: true });
      act(() => {
        pointer(button, 'pointerdown', [40, 30]);
        pointer(button, 'pointerup', [40, 30]);
        button.click();
      });
      document.body.removeEventListener('pointerdown', pointerDown);
      expect(pointerDown).not.toHaveBeenCalled();
      expect(selectedIds()).toEqual(['stroke', 'note']);
      expect(filterButton()).toBeNull();
      expect(useInkStore.getState().imagesByTarget[targetId]).toEqual([image]);
      expect(useInkStore.getState().clipsByTarget[targetId]).toEqual([clip]);
    });
  });

  it('uses the freeform lasso area even when its bounding box covers the cards', async () => {
    const canvas = await render('select-lasso', bothCards);
    gesture(canvas, [0, 0], [0, 0], [[100, 0], [0, 100]]);
    expect(selectedIds()).toEqual(['stroke']);
  });

  it('measures each backdrop independently', async () => {
    const canvas = await render('select-rect', { images: [image], clips: [{ ...clip, width: 200 }] });
    dragBox('select-rect', canvas, [0, 0], [70, 100]);
    expect(selectedIds()).toEqual(['stroke', 'image']);
  });

  it('uses layer order before card paint order for a grazing selection', () => {
    const region = { minX: 90, minY: 70, maxX: 110, maxY: 80 };
    const getCardLayerRank = (card: { id: string }) => card.id === image.id ? 2 : 1;
    expect(areaSelectionIds(boxCorners(region), region, [], { ...bothCards, notes: [], pageFrames: [] }, { getCardLayerRank })).toEqual([image.id]);
  });

  it('opens the top page frame at its source page from the selection interior on double-click', async () => {
    const onClipSource = vi.fn();
    const bottom = { ...pageFrame, id: 'bottom', page: 1, z: 1 };
    const canvas = await render('select-rect', { strokes: [], pageFrames: [pageFrame, bottom] }, undefined, onClipSource);
    gesture(canvas, [25, 25], [25, 25]);
    expect(selectedIds()).toEqual([pageFrame.id]);
    const interior = mount.querySelector('.ink-selection-interior')!;
    act(() => interior.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: 25, clientY: 25 })));
    expect(onClipSource).toHaveBeenCalledExactlyOnceWith(pageFrame.docId, pageFrame.page);
  });

  it('snaps a dragged page frame to a nearby canvas card while leaving the card in place', async () => {
    const targetImage = { ...image, x: 120, y: 30 };
    const canvas = await render('select-rect', { strokes: [], images: [targetImage], pageFrames: [pageFrame] });
    gesture(canvas, [25, 25], [25, 25]);
    act(() => useInkStore.setState({ activeTool: 'gel', magneticSnapEnabled: true }));
    gesture(canvas, [25, 25], [43, 53], [[43, 53]]);
    expect(useInkStore.getState().pageFramesByTarget[targetId][0]).toMatchObject({ x: 20, y: 30, z: pageFrame.z });
    expect(useInkStore.getState().imagesByTarget[targetId]).toEqual([targetImage]);
  });

  it('mounts nearby page frames and releases them when the canvas pans out of range', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(250);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(250);
    const near = { ...pageFrame, id: 'near', x: 300 };
    const far = { ...pageFrame, id: 'far', x: -600 };
    const canvas = await render('select-rect', { strokes: [], pageFrames: [pageFrame, near, far] });
    const mounted = () => [...canvas.querySelectorAll('[data-page-frame-id]')].map((node) => node.getAttribute('data-page-frame-id'));
    expect(mounted()).toEqual([pageFrame.id, near.id]);

    act(() => useInkStore.setState({ activeTool: 'pan' }));
    gesture(canvas, [30, 30], [700, 30], [[200, 30], [400, 30], [600, 30], [700, 30]]);
    expect(mounted()).toEqual([far.id]);
    expect(useInkStore.getState().pageFramesByTarget[targetId]).toEqual([pageFrame, near, far]);
  });

  it('dismisses focus on an outside tap and moves the selection on an outside drag', async () => {
    const canvas = await render('select-lasso', bothCards);
    dragBox('select-lasso', canvas, [5, 8], [22, 20]);
    expect(selectedIds()).toEqual(['stroke']);

    act(() => useInkStore.setState({ activeTool: 'gel' }));
    // Short tap (< 6px) outside selection clears selection and discards stray dot
    gesture(canvas, [150, 150], [154, 153], [[154, 153]], 'pen');
    expect(selectedIds()).toEqual([]);
    expect(useInkStore.getState().strokesByTarget[targetId]).toEqual([stroke]);
    expect(contentUndoCount()).toBe(0);
    expect(undoHistory()).toEqual([[{ collection: 'selection', targetId, beforeIds: ['stroke'], afterIds: [] }]]);
    act(() => useInkStore.getState().undo(targetId));
    expect(selectedIds()).toEqual(['stroke']);
    expect(useInkStore.getState().activeTool).toBe('select-lasso');
    act(() => useInkStore.getState().redo(targetId));
    expect(selectedIds()).toEqual([]);

    // Without an active selection, tapping normally commits a punctuation dot
    act(() => useInkStore.setState({ activeTool: 'gel' }));
    gesture(canvas, [170, 170], [170, 170], [], 'pen');
    expect(useInkStore.getState().strokesByTarget[targetId]).toHaveLength(2);

    act(() => useInkStore.setState({ activeTool: 'select-lasso' }));
    dragBox('select-lasso', canvas, [5, 8], [22, 20]);
    expect(selectedIds()).toEqual(['stroke']);
    act(() => useInkStore.setState({ activeTool: 'gel' }));
    expect(toolbar()).not.toBeNull();
    act(() => {
      pointer(canvas, 'pointerdown', [150, 150], 'pen');
      pointer(canvas, 'pointermove', [156, 150], 'pen');
    });
    await act(() => new Promise<void>((resolve) => { requestAnimationFrame(() => resolve()); }));
    expect(toolbar()).toBeNull();
    expect(contentUndoCount()).toBe(1);
    expect(undoCount()).toBe(2);
    act(() => pointer(canvas, 'pointerup', [156, 150], 'pen'));
    expect(selectedIds()).toEqual(['stroke']);
    expect(toolbar()).not.toBeNull();
    expect(useInkStore.getState().strokesByTarget[targetId]).toHaveLength(2);
    expect(selection().strokes[0].points).toEqual(stroke.points.map((point) => ({ ...point, x: point.x + 6 })));
    expect(contentUndoCount()).toBe(2);
    expect(undoCount()).toBe(3);
    act(() => useInkStore.getState().undo(targetId));
    expect(selection().strokes[0]).toEqual(stroke);
  });

  it('starts a fresh lasso with stylus side button 1 while handwriting is selected', async () => {
    const otherStroke = { ...stroke, id: 'other', bbox: { minX: 79, minY: 44, maxX: 91, maxY: 46 },
      points: stroke.points.map((point) => ({ ...point, x: point.x + 70, y: point.y + 30 })) };
    const canvas = await render('select-rect', { strokes: [stroke, otherStroke] });
    dragBox('select-rect', canvas, [5, 8], [22, 20]);
    expect(selectedIds()).toEqual(['stroke']);
    act(() => useInkStore.setState({ activeTool: 'gel' }));

    act(() => pointer(canvas, 'pointerdown', [75, 40], 'pen', 2, 2));
    expect(selectedIds()).toEqual([]);
    act(() => {
      for (const point of [[95, 40], [95, 50], [75, 50]] as const) {
        pointer(canvas, 'pointermove', point, 'pen', 2, -1);
      }
      pointer(canvas, 'pointerup', [75, 40], 'pen', 0, 2);
    });
    expect(selectedIds()).toEqual(['other']);
    expect(useInkStore.getState().strokesByTarget[targetId]).toEqual([stroke, otherStroke]);
    expect(contentUndoCount()).toBe(0);
    expect(undoHistory()).toEqual([[{ collection: 'selection', targetId, beforeIds: ['stroke'], afterIds: ['other'] }]]);
    act(() => useInkStore.getState().undo(targetId));
    expect(selectedIds()).toEqual(['stroke']);
    expect(useInkStore.getState().activeTool).toBe('select-lasso');
    act(() => useInkStore.getState().redo(targetId));
    expect(selectedIds()).toEqual(['other']);
  });

  it('spreads the four visible corners of a 10 × 10 selection without changing its outline', async () => {
    const smallNote = { ...note, x: 40, y: 40, width: 10, height: 10 };
    const canvas = await render('select-rect', { strokes: [], notes: [smallNote] });
    dragBox('select-rect', canvas, [38, 38], [52, 52]);
    expect(selectedIds()).toEqual(['note']);
    const corners = [...mount.querySelectorAll<HTMLButtonElement>('.ink-corner-handle')];
    expect(corners).toHaveLength(4);
    expect(corners.map(({ style }) => [parseFloat(style.left), parseFloat(style.top)])).toEqual([
      [27, 27], [63, 27], [63, 63], [27, 63],
    ]);
    expect(mount.querySelector('.ink-selection-interior')?.getAttribute('points')).toBe('40,40 50,40 50,50 40,50');
  });

  it.each([
    { label: '水平翻转', axis: 'x', sum: 90, dimension: 'width' },
    { label: '垂直翻转', axis: 'y', sum: 85, dimension: 'height' },
  ] as const)('reflects mixed selection from the $label toolbar action in one undo entry', async ({ label, axis, sum, dimension }) => {
    const smallImage = { ...image, x: 35, y: 20, width: 15, height: 10 };
    const smallClip = { ...clip, x: 55, y: 31, width: 26, height: 40 };
    const canvas = await render('select-rect', { notes: [note], images: [smallImage], clips: [smallClip] });
    dragBox('select-rect', canvas, [0, 0], [85, 75]);
    expect(selectedIds()).toEqual(['stroke', 'note', 'image', 'clip']);

    act(() => toolbarButton(label)!.click());
    const flipped = selection();
    expect(flipped.strokes[0].points).toEqual(stroke.points.map((point) => ({ ...point, [axis]: sum - point[axis] })));
    expect(flipped.strokes[0].brush.size).toBe(stroke.brush.size);
    for (const [before, after] of [[note, flipped.notes[0]], [smallImage, flipped.images[0]], [smallClip, flipped.clips[0]]]) {
      expect(after[axis]).toBe(sum - before[axis] - before[dimension]);
      expect(after).toMatchObject({ width: before.width, height: before.height });
      const otherAxis = axis === 'x' ? 'y' : 'x';
      expect(after[otherAxis]).toBe(before[otherAxis]);
    }
    expect(flipped.clips[0]).toMatchObject({ sourcePage: clip.sourcePage, sourceRect: clip.sourceRect });
    expect(undoCount()).toBe(1);
    act(() => useInkStore.getState().undo(targetId));
    expect(selection()).toEqual({ strokes: [stroke], notes: [note], images: [smallImage], clips: [smallClip], pageFrames: [] });
    expect(undoCount()).toBe(0);
  });

  it.each([
    ['fine', 0.00042], ['normal', 0.0007], ['fast', 0.0012],
  ] as const)('applies %s wheel sensitivity to the mounted canvas and its selection', async (wheelZoomSensitivity, factor) => {
    const onZoomChange = vi.fn();
    const canvas = await render('select-rect', {}, onZoomChange);
    act(() => useInkStore.setState((state) => ({ workspaceSettings: { ...state.workspaceSettings, wheelZoomSensitivity } })));
    const wheel = (deltaY: number) => canvas.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true }));
    const scale = Math.exp(120 * factor);
    vi.useFakeTimers();
    try {
      act(() => {
        expect(wheel(-120)).toBe(false);
        vi.advanceTimersByTime(16);
      });
      expect(onZoomChange).toHaveBeenLastCalledWith(expect.closeTo(scale, 8));
      act(() => {
        expect(wheel(120)).toBe(false);
        vi.advanceTimersByTime(16);
      });
      expect(onZoomChange).toHaveBeenLastCalledWith(expect.closeTo(1, 8));

      dragBox('select-rect', canvas, [5, 8], [22, 20]);
      expect(selectedIds()).toEqual(['stroke']);
      onZoomChange.mockClear();
      act(() => {
        expect(wheel(-120)).toBe(false);
        vi.advanceTimersByTime(350);
      });
      expect(selection().strokes[0].points[0].x).toBeCloseTo(15 - 5 * scale, 8);
      expect(onZoomChange).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])('merges native and routed scale into one undo with stroke-width lock %s', async (locked) => {
    const canvas = await render('select-rect', {});
    dragBox('select-rect', canvas, [5, 8], [22, 20]);
    expect(canvas.classList.contains('ink-selection-focus')).toBe(true);
    const lockButton = () => toolbarButton('锁定线宽')!;
    expect(lockButton().getAttribute('aria-pressed')).toBe('true');
    if (!locked) act(() => lockButton().click());
    expect(lockButton().getAttribute('aria-pressed')).toBe(String(locked));
    expect(useInkStore.getState().selectionLockStrokeWidth).toBe(locked);
    const input: WheelInput = { deltaX: 0, deltaY: -100, deltaMode: 0, clientX: 25, clientY: 25,
      ctrlKey: false, metaKey: false, shiftKey: false, altKey: false };
    vi.useFakeTimers();
    try {
      act(() => {
        expect(canvas.dispatchEvent(new WheelEvent('wheel', { ...input, bubbles: true, cancelable: true }))).toBe(false);
        expect(canvas.dispatchEvent(new CustomEvent(ROUTED_WHEEL_EVENT, { detail: input, bubbles: true, cancelable: true }))).toBe(false);
        vi.advanceTimersByTime(349);
      });
      expect(selection().strokes[0]).toBe(stroke);
      expect(mount.querySelector('output')?.textContent?.trim()).toBe('115%');
      expect(mount.querySelector('.ink-selection-actions')).toBeNull();
      act(() => { vi.advanceTimersByTime(1); });
      expect(undoCount()).toBe(1);
      expect(toolbar()).not.toBeNull();
      const scaled = selection().strokes[0];
      const scale = Math.exp(200 * 0.0007);
      expect(scaled.brush.size).toBeCloseTo(locked ? 2 : 2 * scale);
      expect(scaled.points[0].x).toBeCloseTo(15 - 5 * scale);
      expect(scaled.points[1].x).toBeCloseTo(15 + 5 * scale);
      expect(scaled.points.map(({ y }) => y)).toEqual([15, 15]);
      act(() => useInkStore.getState().undo(targetId));
      expect(selection().strokes[0]).toEqual(stroke);
      if (!locked) {
        act(() => lockButton().click());
        expect(lockButton().getAttribute('aria-pressed')).toBe('true');
        expect(useInkStore.getState().selectionLockStrokeWidth).toBe(true);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('lasso-selects an anchor, moves and scales it with ink, and restores both after deletion', async () => {
    const canvas = await render('select-lasso', {});
    const bbox = { minX: 5, minY: 8, maxX: 25, maxY: 22 };
    const link: SpatialLink = {
      id: 'lasso-link', workspaceId: board.id, kind: 'link', createdAt: 0,
      from: { docId: board.id, targetId, bbox, badgeOffset: { dx: 6, dy: 4 }, kind: 'canvas-selection' },
      to: { docId: board.id, targetId: 'pdf-page:another-doc:1', bbox, kind: 'pdf-region' },
    };
    act(() => useInkStore.setState({ spatialLinks: [link] }));
    dragBox('select-lasso', canvas, [4, 7], [28, 24]);
    const outline = () => mount.querySelector('[data-selection-anchor="lasso-link"]');
    const currentLink = () => useInkStore.getState().spatialLinks[0];
    expect(outline()).not.toBeNull();
    expect(selectedIds()).toEqual(['stroke']);

    act(() => {
      const interior = mount.querySelector('.ink-selection-interior')!;
      Object.assign(interior, { setPointerCapture: noop });
      pointer(interior, 'pointerdown', [15, 15]);
      pointer(canvas, 'pointermove', [65, 45]);
      pointer(canvas, 'pointerup', [65, 45]);
    });
    expect(currentLink().from.bbox).toEqual({ minX: 55, minY: 38, maxX: 75, maxY: 52 });
    expect(selection().strokes[0].points[0]).toMatchObject({ x: 60, y: 45 });
    expect(currentLink().to).toEqual(link.to);

    vi.useFakeTimers();
    try {
      act(() => {
        canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true }));
        vi.advanceTimersByTime(350);
      });
    } finally {
      vi.useRealTimers();
    }
    const scale = Math.exp(100 * 0.0007);
    expect(currentLink().from.bbox.minX).toBeCloseTo(65 - 10 * scale);
    expect(currentLink().from.badgeOffset?.dx).toBeCloseTo(6 * scale);
    expect(currentLink().from.badgeOffset?.dy).toBeCloseTo(4 * scale);
    expect(selection().strokes[0].points[0].x).toBeCloseTo(65 - 5 * scale);

    const scaled = currentLink();
    act(() => toolbarButton('删除')!.click());
    expect(useInkStore.getState().spatialLinks).toEqual([]);
    expect(useInkStore.getState().strokesByTarget[targetId]).toEqual([]);
    act(() => useInkStore.getState().undo(targetId));
    expect(currentLink()).toEqual(scaled);
    expect(useInkStore.getState().strokesByTarget[targetId]).toHaveLength(1);
  });

  it('does not pull a full-page spatial anchor when lassoing a small stroke on a page frame, while still selecting it at >=55% coverage', async () => {
    const cornerStroke: Stroke = {
      ...stroke,
      id: 'corner-stroke',
      bbox: { minX: 77, minY: 81, maxX: 89, maxY: 87 },
      points: [78, 88].map((x) => ({ x, y: 84, pressure: .5, tiltX: 0, tiltY: 0, timestamp: x })),
    };
    const fullPageBox = { minX: 0, minY: 0, maxX: 100, maxY: 100 };
    const boundLink: SpatialLink = {
      id: 'bound-page-link', workspaceId: board.id, kind: 'link', createdAt: 0,
      from: { docId: board.id, targetId, bbox: fullPageBox, elementIds: [pageFrame.id], kind: 'canvas-selection' },
      to: { docId: board.id, targetId: 'pdf-page:pdf:14', bbox: fullPageBox, kind: 'pdf-region' },
    };
    const unboundLink: SpatialLink = {
      id: 'unbound-page-link', workspaceId: board.id, kind: 'link', createdAt: 0,
      from: { docId: board.id, targetId, bbox: fullPageBox, kind: 'canvas-selection' },
      to: { docId: board.id, targetId: 'pdf-page:pdf:14', bbox: fullPageBox, kind: 'pdf-region' },
    };
    const canvas = await render('select-lasso', { strokes: [cornerStroke], pageFrames: [pageFrame] });
    act(() => useInkStore.setState({ spatialLinks: [boundLink, unboundLink] }));

    dragBox('select-lasso', canvas, [74, 78], [92, 90]);
    expect(selectedIds()).toEqual(['corner-stroke']);
    expect(mount.querySelector('[data-selection-anchor="bound-page-link"]')).toBeNull();
    expect(mount.querySelector('[data-selection-anchor="unbound-page-link"]')).toBeNull();
    expect(mount.querySelector('.ink-selection-interior')?.getAttribute('points')).toBe('77,81 89,81 89,87 77,87');

    act(() => {
      const interior = mount.querySelector('.ink-selection-interior')!;
      Object.assign(interior, { setPointerCapture: noop });
      pointer(interior, 'pointerdown', [83, 84]);
      pointer(canvas, 'pointermove', [103, 94]);
      pointer(canvas, 'pointerup', [103, 94]);
    });
    expect(useInkStore.getState().strokesByTarget[targetId][0].points[0]).toMatchObject({ x: 98, y: 94 });
    expect(useInkStore.getState().spatialLinks.map((item) => item.from.bbox)).toEqual([fullPageBox, fullPageBox]);

    gesture(canvas, [150, 150], [150, 150]);
    expect(selectedIds()).toEqual([]);
    dragBox('select-lasso', canvas, [-1, -1], [70, 100]);
    expect(selectedIds()).toEqual([pageFrame.id]);
    expect(mount.querySelector('[data-selection-anchor="bound-page-link"]')).not.toBeNull();
    expect(mount.querySelector('[data-selection-anchor="unbound-page-link"]')).not.toBeNull();
    act(() => {
      const interior = mount.querySelector('.ink-selection-interior')!;
      Object.assign(interior, { setPointerCapture: noop });
      pointer(interior, 'pointerdown', [50, 50]);
      pointer(canvas, 'pointermove', [80, 70]);
      pointer(canvas, 'pointerup', [80, 70]);
    });
    const movedBox = { minX: 30, minY: 20, maxX: 130, maxY: 120 };
    expect(useInkStore.getState().pageFramesByTarget[targetId][0]).toMatchObject({ x: 30, y: 20 });
    expect(useInkStore.getState().spatialLinks.map((item) => item.from.bbox)).toEqual([movedBox, movedBox]);
  });

  it.each(['shiftKey', 'altKey'] as const)('rotates around the selection center with %s and debounces from the last input', async (modifier) => {
    const canvas = await render('select-rect', {});
    dragBox('select-rect', canvas, [5, 8], [22, 20]);
    vi.useFakeTimers();
    try {
      const wheel = () => expect(canvas.dispatchEvent(new WheelEvent('wheel', {
        bubbles: true, cancelable: true, [modifier]: true, deltaY: -900, clientX: 190, clientY: 80,
      }))).toBe(false);
      act(() => {
        wheel();
        vi.advanceTimersByTime(100);
        wheel();
        vi.advanceTimersByTime(349);
      });
      expect(mount.querySelector('output')?.textContent).toBe('90°');
      expect(toolbar()).toBeNull();
      expect(selection().strokes[0]).toBe(stroke);
      expect(undoCount()).toBe(0);

      act(() => { vi.advanceTimersByTime(1); });
      const rotated = selection().strokes[0];
      expect(rotated.points[0].x).toBeCloseTo(15);
      expect(rotated.points[0].y).toBeCloseTo(10);
      expect(rotated.points[1].x).toBeCloseTo(15);
      expect(rotated.points[1].y).toBeCloseTo(20);
      expect(rotated.brush.size).toBe(stroke.brush.size);
      expect(undoCount()).toBe(1);
      act(() => useInkStore.getState().undo(targetId));
      expect(selection().strokes[0]).toEqual(stroke);
    } finally {
      vi.useRealTimers();
    }
  });

  it('commits a wheel burst before Escape dismisses the selection', async () => {
    const canvas = await render('select-rect', {});
    dragBox('select-rect', canvas, [5, 8], [22, 20]);
    act(() => {
      canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true }));
      canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(selectedIds()).toEqual([]);
    expect(contentUndoCount()).toBe(1);
    expect(undoCount()).toBe(2);
    expect(undoHistory().at(-1)).toEqual([{ collection: 'selection', targetId, beforeIds: ['stroke'], afterIds: [] }]);
    const transformed = useInkStore.getState().strokesByTarget[targetId][0];
    expect(transformed).not.toEqual(stroke);
    act(() => useInkStore.getState().undo(targetId));
    expect(selection().strokes).toEqual([transformed]);
    act(() => useInkStore.getState().undo(targetId));
    expect(selection().strokes).toEqual([stroke]);
  });
  it('drops a document reference and changes its preview from crop to fit in the selection toolbar', async () => {
    const source = { ...newDocument('pdf', 'Reference PDF', 'reference'), coverDataUrl: image.imageDataUrl };
    useInkStore.setState({ documents: [board, source] });
    const canvas = await render('select-rect', { strokes: [] });
    const drop = new MouseEvent('drop', { clientX: 50, clientY: 70, bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', { value: { types: [DOC_REF_MIME], getData: () => source.id } });
    act(() => { canvas.dispatchEvent(drop); });

    const [card] = useInkStore.getState().docRefsByTarget[targetId];
    expect(card).toMatchObject({ docId: source.id, titleSnapshot: source.title, previewMode: 'crop', x: 50, y: 70 });
    const preview = () => mount.querySelector<HTMLImageElement>('.ink-doc-ref-preview img');
    expect(preview()?.style.objectFit).toBe('cover');
    gesture(canvas, [65, 105], [65, 105]);
    expect(selection().docRefs).toEqual([card]);
    act(() => toolbarButton('文档引用卡设置')?.click());
    const mode = mount.querySelector<HTMLButtonElement>('.ink-doc-ref-settings [role="combobox"][aria-label="预览"]')!;
    expect(mode.dataset.value).toBe('crop');
    await act(() => mode.click());
    await act(() => mode.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(mode.getAttribute('aria-expanded')).toBe('false');
    expect(selection().docRefs).toEqual([card]);
    await act(() => mode.click());
    const option = document.querySelector<HTMLButtonElement>('[role="option"][data-value="fit"]')!;
    await act(() => option.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' })));
    expect(option.isConnected).toBe(true);
    await act(() => option.click());
    expect(preview()?.style.objectFit).toBe('contain');
    await act(() => useInkStore.getState().flushPersistence());
  });

  it('resizes only the preview of a rotated document reference at canvas zoom', async () => {
    const source = newDocument('pdf', 'Reference PDF', 'reference');
    useInkStore.setState({ documents: [board, source], activeTool: 'note' });
    const state = useInkStore.getState;
    state().createDocRefCard(targetId, source.id, { x: 50, y: 70 });
    const [{ id }] = state().docRefsByTarget[targetId];
    state().updateDocRefCard(targetId, id, { rotation: Math.PI / 2 });
    const [card] = state().docRefsByTarget[targetId];
    await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}><Canvas zoom={2} /></CanvasInteractionProvider>));

    const preview = mount.querySelector<HTMLElement>('.ink-doc-ref-preview')!;
    const grip = preview.querySelector<HTMLButtonElement>('.ink-doc-ref-preview-grip')!;
    const capture = vi.fn();
    Object.assign(grip, { setPointerCapture: capture });
    expect(preview.style.height).toBe(`${card.height - 28}px`);

    const start: Coordinate = [80, 200];
    const end: Coordinate = [140, 200];
    act(() => {
      pointer(grip, 'pointerdown', start);
      pointer(grip, 'pointermove', end);
    });
    expect(capture).toHaveBeenCalledWith(1);
    expect(preview.style.height).toBe(`${card.height - 28 - 30}px`);
    expect(state().docRefsByTarget[targetId][0]).toBe(card);

    act(() => pointer(grip, 'pointercancel', end));
    expect(preview.style.height).toBe(`${card.height - 28}px`);
    expect(state().docRefsByTarget[targetId][0]).toBe(card);

    act(() => {
      pointer(grip, 'pointerdown', start);
      pointer(grip, 'pointermove', end);
      pointer(grip, 'pointerup', end);
    });
    const [updated] = state().docRefsByTarget[targetId];
    expect(updated).toEqual({ ...card, previewHeight: card.height - 28 - 30, updatedAt: updated.updatedAt });
    expect(preview.style.height).toBe(`${updated.previewHeight}px`);

    act(() => {
      pointer(grip, 'pointerdown', start);
      pointer(grip, 'pointermove', end);
    });
    expect(preview.style.height).toBe(`${card.height - 28 - 60}px`);
    act(() => useInkStore.setState({ activeTool: 'select-rect' }));
    expect(preview.querySelector('.ink-doc-ref-preview-grip')).toBeNull();
    expect(preview.style.height).toBe(`${updated.previewHeight}px`);
    expect(state().docRefsByTarget[targetId][0]).toBe(updated);
    await act(() => state().flushPersistence());
  });

});
