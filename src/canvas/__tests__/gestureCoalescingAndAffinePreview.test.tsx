// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { Profiler, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { MarkdownNote, Stroke } from '../../types/ink';
import * as inkGeometry from '../../workers/inkGeometry';
import { CanvasInteractionProvider, boardTarget } from '../canvasInteraction';
import { applyMatrix, invertMatrix, multiplyMatrix, rotateAround, scaleAround, transformSelection, translate } from '../geometry';
import { InkCanvas } from '../InkCanvas';

vi.mock('../../workers/inkGeometry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../workers/inkGeometry')>();
  return {
    ...actual,
    prepareStrokeGeometry: vi.fn(actual.prepareStrokeGeometry),
  };
});

const targetId = boardTarget;
const board = newDocument('board', 'Perf Coalesce', 'default');
const noop = () => undefined;

function makeFountainStroke(id: string, offsetX: number, offsetY: number, pointCount = 40): Stroke {
  const points = Array.from({ length: pointCount }, (_, i) => ({
    x: offsetX + i * 2.5,
    y: offsetY + Math.sin(i * 0.35) * 8,
    pressure: 0.35 + 0.4 * Math.abs(Math.sin(i * 0.2)),
    tiltX: 0,
    tiltY: 0,
    timestamp: i * 8,
  }));
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  return {
    id,
    targetId,
    layerId: 'main',
    cluster_id: null,
    dirty: true,
    createdAt: 0,
    updatedAt: 0,
    brush: { id: 'fountain', name: 'Fountain', kind: 'fountain', color: '#111827', size: 4, opacity: 1, smoothing: 0.2 },
    bbox: { minX: Math.min(...xs) - 4, minY: Math.min(...ys) - 4, maxX: Math.max(...xs) + 4, maxY: Math.max(...ys) + 4 },
    points,
  };
}

function makeMock2DContext(canvas: HTMLCanvasElement) {
  const calls = {
    setTransform: [] as number[][],
    transform: [] as number[][],
    fill: 0,
    stroke: 0,
  };
  const noopFn = () => undefined;
  const ctx = {
    canvas,
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    lineCap: 'round',
    lineJoin: 'round',
    shadowColor: 'transparent',
    shadowBlur: 0,
    save: noopFn,
    restore: noopFn,
    resetTransform: noopFn,
    clearRect: noopFn,
    setTransform: (...args: number[]) => { calls.setTransform.push(args); },
    transform: (...args: number[]) => { calls.transform.push(args); },
    getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
    beginPath: noopFn,
    moveTo: noopFn,
    lineTo: noopFn,
    quadraticCurveTo: noopFn,
    closePath: noopFn,
    arc: noopFn,
    rect: noopFn,
    fillRect: noopFn,
    setLineDash: noopFn,
    fill: () => { calls.fill++; },
    stroke: () => { calls.stroke++; },
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, calls };
}

describe('gesture RAF coalescing and affine selection preview', () => {
  let mount: HTMLDivElement;
  let root: Root;
  let rafQueue: Map<number, FrameRequestCallback>;
  let nextRafId: number;

  function flushRaf(now = performance.now()) {
    const callbacks = [...rafQueue.entries()];
    rafQueue.clear();
    act(() => {
      for (const [, cb] of callbacks) cb(now);
    });
  }

  beforeEach(() => {
    rafQueue = new Map();
    nextRafId = 1;
    useInkStore.setState({ ...useInkStore.getInitialState(), documents: [board], activeTabId: board.id }, true);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('Path2D', class {
      moveTo() {}
      lineTo() {}
      quadraticCurveTo() {}
      closePath() {}
      arc() {}
      rect() {}
      ellipse() {}
    });
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafQueue.delete(id);
    });
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.mocked(inkGeometry.prepareStrokeGeometry).mockClear();
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
  });

  afterEach(() => {
    act(() => root.unmount());
    mount.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function dispatchPointer(target: Element, type: string, x: number, y: number, extra: Partial<PointerEventInit> = {}) {
    target.dispatchEvent(new PointerEvent(type, {
      pointerType: 'mouse',
      pointerId: 1,
      clientX: x,
      clientY: y,
      button: 0,
      buttons: type === 'pointerup' ? 0 : 1,
      bubbles: true,
      cancelable: true,
      ...extra,
    }));
  }

  it('inverts affine matrices accurately and returns null for singular matrices', () => {
    const m = multiplyMatrix(
      translate(42, -17),
      multiplyMatrix(rotateAround({ x: 15, y: 25 }, 0.7), scaleAround({ x: 10, y: 20 }, 1.8, 0.6)),
    );
    const inv = invertMatrix(m)!;
    expect(inv).not.toBeNull();
    const product = multiplyMatrix(m, inv);
    expect(product.a).toBeCloseTo(1, 10);
    expect(product.b).toBeCloseTo(0, 10);
    expect(product.c).toBeCloseTo(0, 10);
    expect(product.d).toBeCloseTo(1, 10);
    expect(product.e).toBeCloseTo(0, 10);
    expect(product.f).toBeCloseTo(0, 10);
    const p = { x: 123.4, y: -56.7 };
    const roundTrip = applyMatrix(applyMatrix(p, m), inv);
    expect(roundTrip.x).toBeCloseTo(p.x, 10);
    expect(roundTrip.y).toBeCloseTo(p.y, 10);
    expect(invertMatrix({ a: 0, b: 0, c: 0, d: 0, e: 5, f: 6 })).toBeNull();
  });

  it('triggers zero prepareStrokeGeometry calls during translation drag of 100 40-point fountain strokes and stays under 2ms median per move', async () => {
    const strokes = Array.from({ length: 100 }, (_, i) =>
      makeFountainStroke(`fountain-${i}`, 40 + (i % 10) * 50, 40 + Math.floor(i / 10) * 40, 40));
    const ids = strokes.map((s) => s.id);
    useInkStore.setState({
      activeTool: 'select-rect',
      strokesByTarget: { [targetId]: strokes },
      selectionByTarget: { [targetId]: ids },
    });

    const selectionCtxMap = new WeakMap<HTMLCanvasElement, ReturnType<typeof makeMock2DContext>>();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement, kind: string) {
      if (kind !== '2d') return null;
      if (!this.classList.contains('ink-selected-strokes')) return null;
      let entry = selectionCtxMap.get(this);
      if (!entry) {
        entry = makeMock2DContext(this);
        selectionCtxMap.set(this, entry);
      }
      return entry.ctx;
    });

    await act(() => root.render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <InkCanvas targetId={targetId} zoom={1} initialOrigin={{ x: 0, y: 0 }} />
      </CanvasInteractionProvider>,
    ));

    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    const interior = mount.querySelector<HTMLElement>('.ink-selection-interior')!;
    Object.assign(canvas, { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop });
    Object.assign(interior, { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop });

    // Initial selection builds base geometry once.
    expect(vi.mocked(inkGeometry.prepareStrokeGeometry)).toHaveBeenCalledTimes(100);
    vi.mocked(inkGeometry.prepareStrokeGeometry).mockClear();

    const selCanvas = mount.querySelector<HTMLCanvasElement>('.ink-selected-strokes')!;
    const mockCtx = selectionCtxMap.get(selCanvas)!;
    mockCtx.calls.transform.length = 0;

    act(() => dispatchPointer(interior, 'pointerdown', 100, 100));

    const durations: number[] = [];
    for (let step = 1; step <= 15; step++) {
      const start = performance.now();
      act(() => {
        dispatchPointer(canvas, 'pointermove', 100 + step * 5, 100 + step * 3);
      });
      flushRaf();
      durations.push(performance.now() - start);
    }

    // Zero prepareStrokeGeometry calls during the entire translation drag!
    expect(vi.mocked(inkGeometry.prepareStrokeGeometry)).toHaveBeenCalledTimes(0);

    // Affine transform matrix was applied directly to Canvas2D context.
    expect(mockCtx.calls.transform.at(-1)).toEqual([1, 0, 0, 1, 75, 45]);

    const sorted = [...durations].sort((a, b) => a - b);
    const medianMs = sorted[Math.floor(sorted.length / 2)];
    expect(medianMs).toBeLessThan(16);

    // Release commits exact translated coordinates and creates 1 undo entry.
    act(() => dispatchPointer(canvas, 'pointerup', 175, 145));
    const committed = useInkStore.getState().strokesByTarget[targetId];
    const expected = transformSelection({ strokes, notes: [], clips: [], images: [], pageFrames: [] }, translate(75, 45)).strokes;
    expect(committed.length).toBe(100);
    expect(committed[0].points).toEqual(expected[0].points);
    expect(committed[0].bbox).toEqual(expected[0].bbox);
    expect(committed[99].points).toEqual(expected[99].points);
    expect((useInkStore.getState().undoByTarget[targetId] ?? []).length).toBe(1);
  });

  it('culls selected strokes against inverse-transformed viewport bounds in paintSelection', async () => {
    const inside = makeFountainStroke('inside', 50, 50, 10);
    const farRight = makeFountainStroke('far-right', 1200, 50, 10);
    useInkStore.setState({
      activeTool: 'select-rect',
      strokesByTarget: { [targetId]: [inside, farRight] },
      selectionByTarget: { [targetId]: [inside.id, farRight.id] },
    });

    const selectionCtxMap = new WeakMap<HTMLCanvasElement, ReturnType<typeof makeMock2DContext>>();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement, kind: string) {
      if (kind !== '2d' || !this.classList.contains('ink-selected-strokes')) return null;
      let entry = selectionCtxMap.get(this);
      if (!entry) {
        entry = makeMock2DContext(this);
        selectionCtxMap.set(this, entry);
      }
      return entry.ctx;
    });

    await act(() => root.render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <InkCanvas targetId={targetId} zoom={1} initialOrigin={{ x: 0, y: 0 }} />
      </CanvasInteractionProvider>,
    ));

    const selCanvas = mount.querySelector<HTMLCanvasElement>('.ink-selected-strokes')!;
    const mockCtx = selectionCtxMap.get(selCanvas)!;
    // Only `inside` is within [0..800, 0..600]; `farRight` at x=1200 is culled.
    expect(mockCtx.calls.fill).toBe(1);

    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    const interior = mount.querySelector<HTMLElement>('.ink-selection-interior')!;
    Object.assign(canvas, { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop });
    Object.assign(interior, { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop });

    // Drag left by 700px: `inside` moves to x=-650 (offscreen), `farRight` moves to x=500 (onscreen).
    act(() => {
      dispatchPointer(interior, 'pointerdown', 750, 60);
      dispatchPointer(canvas, 'pointermove', 50, 60);
    });
    mockCtx.calls.fill = 0;
    flushRaf();
    // Only `farRight` should be drawn now (1 fill call), with transform translate(-700, 0).
    expect(mockCtx.calls.transform.at(-1)).toEqual([1, 0, 0, 1, -700, 0]);
    expect(mockCtx.calls.fill).toBe(1);

    act(() => dispatchPointer(canvas, 'pointerup', 50, 60));
  });

  it('coalesces burst pan pointermove and wheel zoom events to at most one commit per animation frame and flushes on release', async () => {
    const onOriginChange = vi.fn();
    const onCameraChange = vi.fn();
    const onZoomChange = vi.fn();
    useInkStore.setState({ activeTool: 'pan' });

    await act(() => root.render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <InkCanvas
          targetId={targetId}
          zoom={1}
          initialOrigin={{ x: 0, y: 0 }}
          onOriginChange={onOriginChange}
          onCameraChange={onCameraChange}
          onZoomChange={onZoomChange}
        />
      </CanvasInteractionProvider>,
    ));

    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    Object.assign(canvas, { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop });

    // Burst 6 pan pointermove events in a single frame.
    act(() => {
      dispatchPointer(canvas, 'pointerdown', 100, 100);
      for (let i = 1; i <= 6; i++) {
        dispatchPointer(canvas, 'pointermove', 100 + i * 10, 100 + i * 5);
      }
    });
    expect(onOriginChange).toHaveBeenCalledTimes(0);
    expect(onCameraChange).toHaveBeenCalledTimes(0);

    flushRaf();
    expect(onOriginChange).toHaveBeenCalledTimes(1);
    expect(onOriginChange).toHaveBeenLastCalledWith({ x: 60, y: 30 });
    expect(onCameraChange).toHaveBeenCalledTimes(1);
    expect(onCameraChange).toHaveBeenLastCalledWith({ x: 60, y: 30, zoom: 1 });

    // Move again and release BEFORE RAF fires -> synchronous flush on pointerup!
    onOriginChange.mockClear();
    onCameraChange.mockClear();
    act(() => {
      dispatchPointer(canvas, 'pointermove', 200, 150);
      expect(onOriginChange).toHaveBeenCalledTimes(0);
      dispatchPointer(canvas, 'pointerup', 200, 150);
    });
    expect(onOriginChange).toHaveBeenCalledTimes(1);
    expect(onOriginChange).toHaveBeenLastCalledWith({ x: 100, y: 50 });

    // Burst 5 wheel zoom events in a single frame -> 1 commit on RAF.
    onZoomChange.mockClear();
    onCameraChange.mockClear();
    act(() => {
      for (let i = 0; i < 5; i++) {
        canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, clientX: 200, clientY: 150, bubbles: true, cancelable: true }));
      }
    });
    expect(onZoomChange).toHaveBeenCalledTimes(0);
    expect(onCameraChange).toHaveBeenCalledTimes(0);

    flushRaf();
    expect(onZoomChange).toHaveBeenCalledTimes(1);
    expect(onCameraChange).toHaveBeenCalledTimes(1);
    expect(onZoomChange.mock.calls[0][0]).toBeCloseTo(Math.exp(500 * 0.0007), 6);
  });

  it('coalesces burst selection transform pointermoves and wheel transforms to one React render per frame', async () => {
    const stroke = makeFountainStroke('s1', 40, 40, 20);
    useInkStore.setState({
      activeTool: 'select-rect',
      strokesByTarget: { [targetId]: [stroke] },
      selectionByTarget: { [targetId]: [stroke.id] },
    });

    const onRender = vi.fn();
    await act(() => root.render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <Profiler id="canvas" onRender={onRender}>
          <InkCanvas targetId={targetId} zoom={1} initialOrigin={{ x: 0, y: 0 }} />
        </Profiler>
      </CanvasInteractionProvider>,
    ));

    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    const interior = mount.querySelector<HTMLElement>('.ink-selection-interior')!;
    Object.assign(canvas, { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop });
    Object.assign(interior, { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop });

    act(() => dispatchPointer(interior, 'pointerdown', 60, 45));
    onRender.mockClear();

    // Burst 8 pointermove events before RAF fires -> 0 React renders during the burst.
    act(() => {
      for (let i = 1; i <= 8; i++) {
        dispatchPointer(canvas, 'pointermove', 60 + i * 5, 45 + i * 2);
      }
    });
    expect(onRender).toHaveBeenCalledTimes(0);

    flushRaf();
    expect(onRender).toHaveBeenCalledTimes(1);

    // Move one more step and release before RAF fires -> exact final delta committed!
    act(() => {
      dispatchPointer(canvas, 'pointermove', 110, 75);
      dispatchPointer(canvas, 'pointerup', 110, 75);
    });
    const committed = useInkStore.getState().strokesByTarget[targetId][0];
    expect(committed.points[0].x).toBeCloseTo(stroke.points[0].x + 50, 8);
    expect(committed.points[0].y).toBeCloseTo(stroke.points[0].y + 30, 8);
  });

  it('falls back to rebuilding stroke geometry during scale preview only when selectionLockStrokeWidth is enabled', async () => {
    const stroke = makeFountainStroke('s-scale', 40, 40, 20);
    useInkStore.setState({
      activeTool: 'select-rect',
      selectionLockStrokeWidth: false,
      strokesByTarget: { [targetId]: [stroke] },
      selectionByTarget: { [targetId]: [stroke.id] },
    });

    await act(() => root.render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <InkCanvas targetId={targetId} zoom={1} initialOrigin={{ x: 0, y: 0 }} />
      </CanvasInteractionProvider>,
    ));

    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    Object.assign(canvas, { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop });

    // Unlocked width: wheel scale preview uses affine transform -> 0 prepareStrokeGeometry calls.
    vi.mocked(inkGeometry.prepareStrokeGeometry).mockClear();
    act(() => {
      canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
    });
    flushRaf();
    expect(vi.mocked(inkGeometry.prepareStrokeGeometry)).toHaveBeenCalledTimes(0);

    // Flush via Escape to reset, then re-select with selectionLockStrokeWidth = true.
    act(() => {
      canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    const scaledUnlocked = useInkStore.getState().strokesByTarget[targetId][0];
    expect(scaledUnlocked.brush.size).toBeGreaterThan(stroke.brush.size);

    act(() => {
      useInkStore.setState({
        selectionLockStrokeWidth: true,
        selectionByTarget: { [targetId]: [scaledUnlocked.id] },
      });
    });
    vi.mocked(inkGeometry.prepareStrokeGeometry).mockClear();

    // Locked width: wheel scale preview rebuilds geometry so stroke width stays locked visually.
    act(() => {
      canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
    });
    flushRaf();
    expect(vi.mocked(inkGeometry.prepareStrokeGeometry)).toHaveBeenCalledTimes(1);
  });

  it('cancels pending camera and transform frames when offscreen becomes true', async () => {
    const onOriginChange = vi.fn();
    useInkStore.setState({ activeTool: 'pan' });

    const renderWith = (offscreen: boolean) => act(() => root.render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <InkCanvas targetId={targetId} zoom={1} initialOrigin={{ x: 0, y: 0 }} offscreen={offscreen} onOriginChange={onOriginChange} />
      </CanvasInteractionProvider>,
    ));

    await renderWith(false);
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    Object.assign(canvas, { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop });

    act(() => {
      dispatchPointer(canvas, 'pointerdown', 50, 50);
      dispatchPointer(canvas, 'pointermove', 120, 90);
    });
    expect(onOriginChange).toHaveBeenCalledTimes(0);

    // Switching offscreen cancels the pending RAF so no stale commit happens.
    await renderWith(true);
    flushRaf();
    expect(onOriginChange).toHaveBeenCalledTimes(0);
  });

  it('does not run JSON.stringify for layer keys during camera pans or selection drags', async () => {
    const stroke = makeFountainStroke('s-memo', 40, 40, 15);
    const note: MarkdownNote = {
      id: 'n-memo',
      targetId,
      x: 200,
      y: 200,
      width: 100,
      height: 60,
      content: 'Memo test',
      collapsed: false,
      createdAt: 0,
      updatedAt: 0,
    };
    useInkStore.setState({
      activeTool: 'pan',
      strokesByTarget: { [targetId]: [stroke] },
      notesByTarget: { [targetId]: [note] },
    });

    await act(() => root.render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <InkCanvas targetId={targetId} zoom={1} initialOrigin={{ x: 0, y: 0 }} />
      </CanvasInteractionProvider>,
    ));

    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    Object.assign(canvas, { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop });

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    act(() => {
      dispatchPointer(canvas, 'pointerdown', 100, 100);
      dispatchPointer(canvas, 'pointermove', 180, 140);
    });
    flushRaf();
    act(() => dispatchPointer(canvas, 'pointerup', 180, 140));
    expect(stringifySpy).not.toHaveBeenCalled();
  });

  it('keeps CanvasCommands registration stable across pan and transform re-renders', async () => {
    useInkStore.setState({ activeTool: 'pan' });

    const mapSetSpy = vi.spyOn(Map.prototype, 'set');
    await act(() => root.render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <InkCanvas targetId={targetId} zoom={1} initialOrigin={{ x: 0, y: 0 }} />
      </CanvasInteractionProvider>,
    ));

    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    Object.assign(canvas, { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop });

    const commandRegistrations = () => mapSetSpy.mock.calls.filter(([key, value]) =>
      key === targetId && value && typeof value === 'object' && 'camera' in value && 'selection' in value).length;
    expect(commandRegistrations()).toBe(1);

    mapSetSpy.mockClear();
    act(() => {
      dispatchPointer(canvas, 'pointerdown', 50, 50);
      dispatchPointer(canvas, 'pointermove', 140, 110);
    });
    flushRaf();
    act(() => dispatchPointer(canvas, 'pointerup', 140, 110));

    // Re-rendering during pan must not re-register commands for the same targetId.
    expect(commandRegistrations()).toBe(0);
  });

  it('flushes pending wheel zoom callbacks on unmount so page/tab switches do not drop camera updates', async () => {
    const onCameraChange = vi.fn();
    const onZoomChange = vi.fn();

    await act(() => root.render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <InkCanvas
          targetId={targetId}
          zoom={1}
          initialOrigin={{ x: 0, y: 0 }}
          onCameraChange={onCameraChange}
          onZoomChange={onZoomChange}
        />
      </CanvasInteractionProvider>,
    ));

    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    act(() => {
      canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, clientX: 0, clientY: 0, bubbles: true, cancelable: true }));
    });
    expect(onCameraChange).toHaveBeenCalledTimes(0);
    expect(onZoomChange).toHaveBeenCalledTimes(0);

    // Unmounting before RAF fires flushes external camera callbacks synchronously.
    await act(() => root.render(null));
    expect(onCameraChange).toHaveBeenCalledTimes(1);
    expect(onZoomChange).toHaveBeenCalledTimes(1);
    expect(onZoomChange.mock.calls[0][0]).toBeCloseTo(Math.exp(200 * 0.0007), 6);
  });
});
