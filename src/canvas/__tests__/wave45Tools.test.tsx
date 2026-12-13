// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shapeMaskBadge, shapeStrokePoints } from '../../engine/shapeStroke';
import { newDocument } from '../../store/library';
import { DEFAULT_SHAPE_CONFIG } from '../../store/toolSets';
import { useInkStore } from '../../store/useInkStore';
import type { ArtboardConfig, InkTool, PaperConfig, ShapeToolKind } from '../../types/ink';
import { CanvasInteractionProvider, useCanvasInteraction } from '../canvasInteraction';
import { boxCorners, emptySelection, scaleAround, strokeBounds, transformSelection, translate } from '../geometry';
import { InkCanvas } from '../InkCanvas';
import { LASER_TRAIL_DURATION } from '../laserTrail';
import { areaSelectionIds } from '../selection';

const targetId = 'board:wave45-tools';
const board = newDocument('board', 'Canvas tools', 'wave45-tools');
const noop = () => undefined;
type Coordinate = readonly [number, number];

describe('Wave 4.5 canvas tools', () => {
  let mount: HTMLDivElement;
  let root: Root;
  let now: number;
  let nextFrame: number;
  let frames: Map<number, FrameRequestCallback>;
  let active: ReturnType<typeof overlay>;

  function overlay() {
    return {
      resetTransform: vi.fn(), clearRect: vi.fn(), setTransform: vi.fn(), save: vi.fn(), restore: vi.fn(),
      beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), arc: vi.fn(), fill: vi.fn(), stroke: vi.fn(),
      setLineDash: vi.fn(), closePath: vi.fn(), globalAlpha: 1,
    };
  }

  beforeEach(() => {
    useInkStore.setState({ ...useInkStore.getInitialState(), documents: [board], activeTabId: board.id }, true);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('Path2D', class {
      moveTo() {}
      lineTo() {}
      quadraticCurveTo() {}
      bezierCurveTo() {}
      ellipse() {}
      closePath() {}
    });
    now = 0;
    nextFrame = 1;
    frames = new Map();
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      const id = nextFrame++;
      frames.set(id, callback);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    active = overlay();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      return this.classList.contains('ink-active-canvas') ? { ...active, canvas: this } as unknown as CanvasRenderingContext2D : null;
    } as HTMLCanvasElement['getContext']);
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
  });

  afterEach(() => {
    act(() => root.unmount());
    mount.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function frame(time: number) {
    now = time;
    const ready = [...frames.values()];
    frames.clear();
    act(() => ready.forEach((callback) => callback(time)));
  }

  function render(tool: InkTool, surface: { paper?: PaperConfig; artboard?: ArtboardConfig } = {}, children?: ReactNode) {
    useInkStore.setState({ activeTool: tool });
    act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
      <InkCanvas targetId={targetId} zoom={1} initialOrigin={{ x: 0, y: 0 }} {...surface} />
      {children}
    </CanvasInteractionProvider>));
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    Object.assign(canvas, { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop });
    return canvas;
  }

  function pointer(target: HTMLElement, type: string, [clientX, clientY]: Coordinate, shiftKey = false, pointerType = 'mouse') {
    act(() => target.dispatchEvent(new PointerEvent(type, {
      pointerType, pointerId: 1, clientX, clientY, shiftKey, button: 0,
      pressure: type === 'pointerup' ? 0 : .25, buttons: type === 'pointerup' ? 0 : 1, bubbles: true, cancelable: true,
    })));
  }

  const strokes = () => useInkStore.getState().strokesByTarget[targetId] ?? [];
  const undoCount = () => useInkStore.getState().undoByTarget[targetId]?.length ?? 0;
  const guide = () => mount.querySelector<HTMLElement>('[data-snap-guide-label]');

  it('uses the existing camera to pan, zoom and fit a read-only snapshot', () => {
    useInkStore.setState({
      timeMachinePreview: {
        workspaceId: board.id, showDiff: false,
        snapshot: {
          id: 'preview', workspaceId: board.id, kind: 'manual', label: 'Preview', createdAt: 1,
          summary: { strokesDelta: 0, notesDelta: 0, clipsDelta: 0, linksDelta: 0, totalStrokes: 0, totalNotes: 0, totalClips: 0, totalLinks: 0 },
          payload: { rootDoc: board, childDocs: [], strokesByTarget: {}, notesByTarget: {}, clipsByTarget: {}, imagesByTarget: {}, spatialLinks: [] },
        },
      },
    });
    let interaction: ReturnType<typeof useCanvasInteraction>;
    function CameraProbe() {
      interaction = useCanvasInteraction();
      return null;
    }
    const canvas = render('gel', {}, <CameraProbe />);
    expect(canvas.classList.contains('ink-pan')).toBe(true);
    expect(canvas.classList.contains('ink-canvas-disabled')).toBe(false);
    pointer(canvas, 'pointerdown', [20, 30]);
    pointer(canvas, 'pointermove', [120, 90]);
    pointer(canvas, 'pointerup', [120, 90]);
    expect(interaction!.getCanvasCamera(targetId)).toEqual({ x: 100, y: 60, zoom: 1 });
    expect(strokes()).toEqual([]);

    act(() => {
      canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, clientX: 20, clientY: 30, bubbles: true, cancelable: true }));
    });
    const wheelZoom = interaction!.getCanvasCamera(targetId)!.zoom;
    expect(wheelZoom).toBeGreaterThan(1);
    act(() => interaction.zoomCanvas(targetId, 1.25));
    expect(interaction!.getCanvasCamera(targetId)?.zoom).toBeCloseTo(wheelZoom * 1.25);
    act(() => interaction.fitCanvas(targetId));
    expect(interaction!.getCanvasCamera(targetId)).toEqual({ x: 0, y: 0, zoom: 1 });
  });

  it('shows a dashed guide and clears the magnetic pill on release, pointerup, and cancel', () => {
    useInkStore.setState({ shapeConfig: { ...DEFAULT_SHAPE_CONFIG, shapeKind: 'line' } });
    const canvas = render('shape');
    pointer(canvas, 'pointerdown', [20, 30]);
    pointer(canvas, 'pointermove', [120, 38]);
    frame(20);
    expect(guide()?.dataset.snapGuideLabel).toBe('0° 水平');
    expect(active.setLineDash).toHaveBeenCalledWith([4, 4]);
    pointer(canvas, 'pointermove', [120, 43]);
    frame(40);
    expect(guide()).toBeNull();
    pointer(canvas, 'pointermove', [120, 38]);
    frame(60);
    expect(guide()?.textContent).toBe('0° 水平');
    pointer(canvas, 'pointerup', [120, 38]);
    expect(guide()).toBeNull();
    expect(strokes()[0].shape).toMatchObject({ y1: 30, y2: 30 });

    pointer(canvas, 'pointerdown', [20, 90]);
    pointer(canvas, 'pointermove', [120, 92]);
    frame(80);
    expect(guide()).toBeTruthy();
    pointer(canvas, 'pointercancel', [120, 92]);
    expect(guide()).toBeNull();
    expect(strokes()).toHaveLength(1);
  });

  it('releases a magnetic aspect lock when disabled and still commits a Shift-constrained shape', () => {
    useInkStore.setState({ shapeConfig: { ...DEFAULT_SHAPE_CONFIG, shapeKind: 'ellipse' } });
    const canvas = render('shape');
    pointer(canvas, 'pointerdown', [20, 30]);
    pointer(canvas, 'pointermove', [120, 124]);
    frame(20);
    expect(guide()?.dataset.snapGuideLabel).toBe('1:1');
    act(() => useInkStore.getState().setMagneticSnapEnabled(false));
    expect(guide()).toBeNull();
    pointer(canvas, 'pointerup', [120, 124]);
    expect(strokes()[0].shape).toMatchObject({ x2: 120, y2: 124 });
    pointer(canvas, 'pointerdown', [20, 30], true);
    pointer(canvas, 'pointerup', [120, 124], true);
    expect(strokes()[1].shape).toMatchObject({ x2: 120, y2: 130 });
  });

  it('uses the active artboard paper to align a horizontal arrow preview and its committed geometry', () => {
    useInkStore.setState({ shapeConfig: { ...DEFAULT_SHAPE_CONFIG, shapeKind: 'arrow' } });
    const canvas = render('shape', {
      paper: { pattern: 'dot-ruled', tone: 'kokuyo', spacing: 24, opacity: .8 },
      artboard: { preset: 'custom', x: 8, y: 15, width: 220, height: 200 },
    });
    pointer(canvas, 'pointerdown', [20, 28]);
    pointer(canvas, 'pointermove', [120, 33]);
    frame(20);
    expect(guide()?.dataset.snapGuideLabel).toBe('0° 水平');
    expect(active.moveTo).toHaveBeenCalledWith(expect.any(Number), 24.5);
    pointer(canvas, 'pointerup', [120, 33]);
    expect(strokes()[0].shape).toMatchObject({ y1: 24.5, y2: 24.5 });
  });

  it('flashes the Hold-to-Snap guide and commits the recognized line after the flash fades', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const canvas = render('gel');
    pointer(canvas, 'pointerdown', [20, 30]);
    pointer(canvas, 'pointermove', [60, 32]);
    pointer(canvas, 'pointermove', [120, 36]);
    act(() => vi.advanceTimersByTime(useInkStore.getState().stylusSettings.holdToSnapDelayMs));
    frame(20);
    expect(guide()?.dataset.snapGuideLabel).toBe('0° 水平');
    frame(480);
    expect(guide()).toBeNull();
    pointer(canvas, 'pointerup', [120, 36]);
    expect(strokes()[0].snappedShape).toMatchObject({ kind: 'line', points: [
      { x: 20, y: 30 }, { x: expect.any(Number), y: 30 },
    ] });
  });

  it('guides a new 100% smoothing stroke, preserves raw points, and releases at a free angle', () => {
    const preset = useInkStore.getState().brushSlots.find(({ kind }) => kind === 'gel')!;
    useInkStore.setState({ activeBrushPreset: { ...preset, smoothing: 1 } });
    const canvas = render('gel');
    pointer(canvas, 'pointerdown', [20, 30]);
    pointer(canvas, 'pointermove', [60, 32]);
    pointer(canvas, 'pointermove', [120, 36]);
    frame(20);
    expect(guide()?.dataset.snapGuideLabel).toBe('0° 水平');
    pointer(canvas, 'pointerup', [120, 36]);
    expect(guide()).toBeNull();
    expect(strokes()[0].rulerSnap).toMatchObject({ start: { x: 20, y: 30 }, end: { y: 30 } });
    expect(strokes()[0].points.at(-1)).toMatchObject({ x: 120, y: 36 });

    pointer(canvas, 'pointerdown', [20, 80]);
    pointer(canvas, 'pointermove', [120, 86]);
    frame(40);
    expect(guide()?.dataset.snapGuideLabel).toBe('0° 水平');
    pointer(canvas, 'pointermove', [120, 95]);
    frame(60);
    expect(guide()).toBeNull();
    pointer(canvas, 'pointerup', [120, 95]);
    expect(strokes()[1].rulerSnap).toBeUndefined();

    act(() => useInkStore.getState().setMagneticSnapEnabled(false));
    pointer(canvas, 'pointerdown', [20, 130]);
    pointer(canvas, 'pointermove', [120, 136]);
    frame(80);
    expect(guide()).toBeNull();
    pointer(canvas, 'pointerup', [120, 136]);
    expect(strokes()[2].rulerSnap).toBeUndefined();
  });

  it('paints a transient laser trail, fades after release, and stops scheduling frames', () => {
    const canvas = render('laser');
    pointer(canvas, 'pointerdown', [10, 10]);
    frame(12);
    expect(active.fill).toHaveBeenCalledTimes(3);
    now = 36;
    pointer(canvas, 'pointermove', [45, 28]);
    frame(40);
    expect(active.stroke).toHaveBeenCalledTimes(3);
    pointer(canvas, 'pointerup', [45, 28]);
    const releasedAt = now;
    expect(strokes()).toEqual([]);
    expect(undoCount()).toBe(0);
    frame(releasedAt + 900);
    expect(active.stroke).toHaveBeenCalledTimes(6);
    expect(frames.size).toBe(1);
    active.clearRect.mockClear();
    frame(releasedAt + LASER_TRAIL_DURATION);
    expect(active.stroke).toHaveBeenCalledTimes(6);
    expect(active.clearRect).toHaveBeenCalledTimes(1);
    expect(frames.size).toBe(0);
    expect(strokes()).toEqual([]);
    expect(undoCount()).toBe(0);
    expect(useInkStore.getState().notesByTarget[targetId]).toBeUndefined();
  });

  it.each<ShapeToolKind>(['rect', 'rounded-rect', 'ellipse', 'line', 'arrow', 'triangle'])(
    'previews and commits a constrained %s with fallback points and bounds', (shapeKind) => {
      useInkStore.setState({ shapeConfig: { ...DEFAULT_SHAPE_CONFIG, shapeKind, fillMode: 'both', maskReveal: false } });
      const canvas = render('shape');
      pointer(canvas, 'pointerdown', [20, 30], true);
      pointer(canvas, 'pointermove', [65, 48], true);
      frame(20);
      expect(active.stroke).toHaveBeenCalled();
      expect(strokes()).toEqual([]);
      pointer(canvas, 'pointerup', [65, 48], true);
      const [stroke] = strokes();
      expect(stroke.layerId).toBe('tool:shape');
      expect(stroke.shape?.kind).toBe(shapeKind);
      const shape = stroke.shape!;
      const dx = shape.x2 - shape.x1, dy = shape.y2 - shape.y1;
      if (shapeKind === 'line' || shapeKind === 'arrow') expect(dy).toBeCloseTo(0);
      else expect(dy / dx).toBeCloseTo(shapeKind === 'triangle' ? Math.sqrt(3) / 2 : 1);
      expect(stroke.points).toEqual(shapeStrokePoints(shape, stroke.createdAt));
      expect(stroke.bbox).toEqual(strokeBounds(stroke));
      expect(undoCount()).toBe(1);
      act(() => useInkStore.getState().undo(targetId));
      expect(strokes()).toEqual([]);
      act(() => useInkStore.getState().redo(targetId));
      expect(strokes()[0].shape).toEqual(shape);
    },
  );

  it('discards a shape drag below three pixels and cancellation', () => {
    const canvas = render('shape');
    pointer(canvas, 'pointerdown', [20, 30]);
    pointer(canvas, 'pointerup', [22, 30]);
    pointer(canvas, 'pointerdown', [20, 30]);
    pointer(canvas, 'pointermove', [80, 90]);
    pointer(canvas, 'pointercancel', [80, 90]);
    expect(strokes()).toEqual([]);
    expect(undoCount()).toBe(0);
  });

  it.each<InkTool>(['gel', 'shape', 'pan', 'select-lasso', 'select-rect'])(
    'toggles masking tape with the %s tool without emitting a dot', (tool) => {
      useInkStore.setState({ shapeConfig: { ...DEFAULT_SHAPE_CONFIG, shapeKind: 'rect', maskReveal: true } });
      const canvas = render('shape');
      pointer(canvas, 'pointerdown', [20, 30]);
      pointer(canvas, 'pointerup', [90, 80]);
      expect(strokes()).toHaveLength(1);
      act(() => useInkStore.setState({ activeTool: tool }));
      const badge = shapeMaskBadge(strokes()[0].shape!)!;
      pointer(canvas, 'pointerdown', [badge.x, badge.y]);
      pointer(canvas, 'pointerup', [badge.x, badge.y]);
      expect(strokes()).toHaveLength(1);
      expect(strokes()[0].shape?.revealed).toBe(true);
      pointer(canvas, 'pointerdown', [36, 40], false, 'touch');
      pointer(canvas, 'pointerup', [36, 40], false, 'touch');
      expect(strokes()).toHaveLength(1);
      expect(strokes()[0].shape?.revealed).toBe(false);
    },
  );

  it('selects the interior of filled shapes and translates and scales the entire geometry', () => {
    useInkStore.setState({ shapeConfig: { ...DEFAULT_SHAPE_CONFIG, shapeKind: 'rounded-rect', fillMode: 'fill', maskReveal: false } });
    const canvas = render('shape');
    pointer(canvas, 'pointerdown', [20, 30]);
    pointer(canvas, 'pointerup', [90, 80]);
    const [stroke] = strokes();
    const region = { minX: 45, minY: 45, maxX: 55, maxY: 55 };
    expect(areaSelectionIds(boxCorners(region), region, [stroke], emptySelection)).toEqual([stroke.id]);
    const selection = { ...emptySelection, strokes: [stroke] };
    const [moved] = transformSelection(selection, translate(10, -5)).strokes;
    expect(moved.shape).toMatchObject({ x1: 30, y1: 25, x2: 100, y2: 75 });
    expect(moved.bbox).toEqual({ minX: stroke.bbox.minX + 10, maxX: stroke.bbox.maxX + 10,
      minY: stroke.bbox.minY - 5, maxY: stroke.bbox.maxY - 5 });
    const [scaled] = transformSelection(selection, scaleAround({ x: 20, y: 30 }, 2, 3), { scaleStrokeWidth: true }).strokes;
    expect(scaled.shape).toMatchObject({ x1: 20, y1: 30, x2: 160, y2: 180 });
    expect(scaled.shape?.strokeWidth).toBeCloseTo(stroke.shape!.strokeWidth * Math.sqrt(6));
    expect(scaled.points).toEqual(shapeStrokePoints(scaled.shape!, stroke.createdAt));
    expect(scaled.bbox).toEqual(strokeBounds(scaled));
  });
});
