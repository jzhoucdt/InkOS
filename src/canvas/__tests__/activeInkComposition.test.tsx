// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, Profiler, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StrokeSpatialIndex } from '../../engine/spatialIndex';
import { filterCoalescedMicroNoise } from '../../engine/inkFilter';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { Stroke } from '../../types/ink';
import { prepareStrokeGeometry } from '../../workers/inkGeometry';
import { CanvasInteractionProvider, useCanvasInteraction } from '../canvasInteraction';
import { strokeBounds } from '../geometry';
import { getLowLatency2DContext, InkCanvas } from '../InkCanvas';
import * as strokeRenderer from '../strokeRenderer';
import { InkTileCache } from '../tileCache';

const targetId = 'board:active-composition';

function stroke(id: string, layerId: string, kind: Stroke['brush']['kind'], color: string,
  coordinates: readonly (readonly [number, number])[]): Stroke {
  const points = coordinates.map(([x, y], timestamp) => ({ x, y, pressure: .65, tiltX: 0, tiltY: 0, timestamp }));
  const brush = { id: kind, name: kind, kind, color, size: 18, opacity: .57, smoothing: .4 };
  return { id, targetId, layerId, brush, points, bbox: strokeBounds({ brush, points }), pointerType: 'pen',
    cluster_id: null, dirty: true, createdAt: 1, updatedAt: 1 };
}

function mockContext(canvas: HTMLCanvasElement | TestBitmap) {
  return {
    canvas, beginPath: vi.fn(), clearRect: vi.fn(), clip: vi.fn(), drawImage: vi.fn(), fill: vi.fn(),
    rect: vi.fn(), resetTransform: vi.fn(), restore: vi.fn(), save: vi.fn(), setTransform: vi.fn(),
    stroke: vi.fn(), setLineDash: vi.fn(),
  };
}

class TestBitmap {
  private readonly context = mockContext(this);

  constructor(public width: number, public height: number) {}

  getContext() { return this.context; }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// PDF.js installs this optional native Canvas implementation for its Node renderer.
const nativeCanvasModule = '@napi-rs/canvas';
const nativeCanvas = await import(/* @vite-ignore */ nativeCanvasModule).catch(() => undefined) as {
  Canvas: new (width: number, height: number) => HTMLCanvasElement;
  Path2D: typeof Path2D;
} | undefined;

describe('active ink composition', () => {
  it.each(['available', 'null', 'throws'])('probes the low latency context once when %s', (mode) => {
    const context = {};
    const getContext = vi.fn((_kind: string, options?: CanvasRenderingContext2DSettings) => {
      if (options && mode === 'throws') throw new TypeError();
      return options && mode === 'null' ? null : context;
    });
    const canvas = { getContext } as unknown as HTMLCanvasElement;
    expect(getLowLatency2DContext(canvas)).toBe(context);
    expect(getLowLatency2DContext(canvas)).toBe(context);
    expect(getContext).toHaveBeenNthCalledWith(1, '2d', { desynchronized: true });
    expect(getContext).toHaveBeenCalledTimes(mode === 'available' ? 1 : 2);
    if (mode !== 'available') expect(getContext).toHaveBeenLastCalledWith('2d');
  });

  it('rejects only intermediate subpixel jitter and keeps sensor changes and contact boundaries', () => {
    const point = { type: 'pointermove', clientX: 1, clientY: 1, pressure: .5, tiltX: 0, tiltY: 0 };
    const input = [point, { ...point, clientX: 1.2, pressure: .51 }, { ...point, clientX: 1.36 },
      { ...point, clientX: 1.4, tiltX: 1 }, { ...point, clientX: 1.4, tiltX: 1, pressure: .52 },
      { ...point, type: 'pointerdown' }, { ...point, type: 'pointerup' }, { ...point }];
    expect(filterCoalescedMicroNoise(input)).toEqual([point, ...input.slice(2)]);
  });

  it('keeps committed ink hot and confines frame clears while a long stroke grows at a fixed viewport', () => {
    const board = newDocument('board', 'Composition test', 'active-composition');
    const stored = Array.from({ length: 18 }, (_, i) => {
      const x = 30 + (i % 3) * 410;
      return stroke(`stored-${i}`, 'main', 'gel', '#17243a', [[x, 85 + i * 19], [x + 390, 105 + i * 19]]);
    });
    const initial = useInkStore.getInitialState();
    useInkStore.setState({ ...initial, documents: [board], activeTabId: board.id, activeTool: 'gel',
      activeBrushPreset: initial.brushSlots.find(({ kind }) => kind === 'gel')!,
      strokesByTarget: { [targetId]: stored }, magneticSnapEnabled: false,
      stylusSettings: { ...initial.stylusSettings, holdToSnapEnabled: false },
    }, true);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('OffscreenCanvas', TestBitmap);
    vi.stubGlobal('Path2D', class {
      moveTo() {}
      lineTo() {}
      quadraticCurveTo() {}
      closePath() {}
    });
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(++frameId, callback);
      return frameId;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(700);
    const contexts = new Map<HTMLCanvasElement, ReturnType<typeof mockContext>>();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      if (!contexts.has(this)) contexts.set(this, mockContext(this));
      return contexts.get(this) as unknown as CanvasRenderingContext2D;
    } as unknown as HTMLCanvasElement['getContext']);
    const query = vi.spyOn(StrokeSpatialIndex.prototype, 'queryViewport');
    const render = vi.spyOn(strokeRenderer, 'drawStroke');
    const mount = document.createElement('div');
    document.body.append(mount);
    const root = createRoot(mount);

    function frame(now: number) {
      const callbacks = [...frames.values()];
      frames.clear();
      act(() => callbacks.forEach((callback) => callback(now)));
    }

    const commits = vi.fn();
    function ActivateTarget() {
      const { setActiveTarget } = useCanvasInteraction();
      useLayoutEffect(() => setActiveTarget(targetId), [setActiveTarget]);
      return null;
    }
    const renderCanvas = (offscreen = false, zoom = 1) => {
      act(() => root.render(<CanvasInteractionProvider onOpenPdf={() => {}}>
        <ActivateTarget />
        <Profiler id="ink" onRender={commits}>
          <InkCanvas targetId={targetId} zoom={zoom} initialOrigin={{ x: 0, y: 0 }} offscreen={offscreen} />
        </Profiler>
      </CanvasInteractionProvider>));
    };

    try {
      renderCanvas();
      const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
      Object.assign(canvas, { setPointerCapture() {}, hasPointerCapture: () => true, releasePointerCapture() {} });
      let timestamp = 0;
      const point = (type: string, x: number, y: number) => {
        const event = new PointerEvent(type, {
          pointerType: 'pen', pointerId: 1, clientX: x, clientY: y, button: 0, buttons: type === 'pointerup' ? 0 : 1,
          pressure: .65, bubbles: true, cancelable: true,
        });
        Object.defineProperty(event, 'timeStamp', { value: timestamp += 8 });
        return canvas.dispatchEvent(event);
      };
      const ids = new Set(stored.map(({ id }) => id));
      expect(render.mock.calls.some(([, ink]) => ids.has(ink.id))).toBe(true);
      const layout = vi.spyOn(canvas, 'getBoundingClientRect');
      const storeChange = vi.fn();
      const unsubscribe = useInkStore.subscribe(storeChange);
      commits.mockClear();
      act(() => point('pointerdown', 35, 130));
      frame(16);
      render.mockClear();
      query.mockClear();
      for (const context of contexts.values()) context.clearRect.mockClear();
      for (let i = 1; i <= 40; i++) {
        act(() => point('pointermove', 35 + i * 7, 130 + Math.sin(i / 2) * 10));
        frame((i + 1) * 16);
      }
      expect(render.mock.calls.filter(([, ink]) => ids.has(ink.id))).toHaveLength(0);
      expect(render.mock.calls.filter(([, ink]) => !ids.has(ink.id)).length).toBeGreaterThanOrEqual(40);
      expect(query).not.toHaveBeenCalled();
      const inkClears = [...contexts].filter(([element]) => element.classList.contains('ink-static-canvas'))
        .flatMap(([, context]) => context.clearRect.mock.calls);
      expect(inkClears).toHaveLength(0);
      const liveCanvas = mount.querySelector<HTMLCanvasElement>('.ink-live-canvas')!;
      const liveClears = contexts.get(liveCanvas)!.clearRect;
      expect(liveClears.mock.calls).toHaveLength(40);
      expect(liveClears.mock.calls.every(([, , width, height]) => width < 400 && height < 100)).toBe(true);
      expect(commits).not.toHaveBeenCalled();
      expect(layout).not.toHaveBeenCalled();
      unsubscribe();
      expect(storeChange).not.toHaveBeenCalled();
      expect(render.mock.calls.some(([context, ink]) => context.canvas === liveCanvas && ink.points.at(-1)!.x > 315)).toBe(true);
      act(() => point('pointerup', 315, 130));
      const committed = useInkStore.getState().strokesByTarget[targetId];
      expect(committed).toHaveLength(stored.length + 1);
      expect(committed.at(-1)!.points).toHaveLength(41);
      expect(committed.at(-1)!.points.at(-1)!.x).toBe(315);
      expect(liveClears).toHaveBeenCalledTimes(41);
      act(() => point('pointerdown', 315, 130));
      act(() => point('pointermove', 322, 131));
      expect(frames.size).toBeGreaterThan(0);
      renderCanvas(true);
      expect(frames.size).toBe(0);
      for (const context of contexts.values()) context.clearRect.mockClear();
      render.mockClear();
      renderCanvas(true, 1.2);
      act(() => point('pointermove', 326, 134));
      frame(672);
      expect(frames.size).toBe(0);
      expect(render).not.toHaveBeenCalled();
      expect([...contexts.values()].every((context) => context.clearRect.mock.calls.length === 0)).toBe(true);

      renderCanvas(false, 1.2);
      expect(render.mock.calls.some(([, ink]) => ids.has(ink.id))).toBe(true);
      act(() => point('pointercancel', 326, 134));
      frame(688);
    } finally {
      act(() => root.unmount());
      mount.remove();
    }
  });

  it.skipIf(!nativeCanvas).each([
    { darkPaper: false, upperBrush: 'gel' },
    { darkPaper: true, upperBrush: 'gel' },
    { darkPaper: false, upperBrush: 'highlighter' },
    { darkPaper: true, upperBrush: 'neon' },
  ] as const)('matches direct pixels with $upperBrush above live ink on dark paper=$darkPaper', ({ darkPaper, upperBrush }) => {
    const { Canvas, Path2D } = nativeCanvas!;
    vi.stubGlobal('OffscreenCanvas', Canvas);
    vi.stubGlobal('Path2D', Path2D);
    const camera = { x: .31, y: .42, zoom: 1.07 };
    const dpr = 1.25;
    const scale = camera.zoom * dpr;
    const layerOrder = new Map([['lower-ink', 0], ['upper-ink', 1], ['marker', 2]]);
    const layerOpacity = new Map([['lower-ink', .61], ['upper-ink', .85], ['marker', .72]]);
    const gel = stroke('gel', 'lower-ink', 'gel', '#2a3677', [[435, 68], [573, 112]]);
    const upperInk = stroke('upper', 'upper-ink', upperBrush, '#4544ed', [[550, 58], [487, 147]]);
    const yellow = stroke('yellow', 'marker', 'highlighter', '#ffe025', [[457, 91], [570, 91]]);
    const inkLive = stroke('ink-live', 'lower-ink', 'gel', '#2a7471', [[448, 115], [567, 89]]);
    const markerLive = stroke('marker-live', 'marker', 'highlighter', '#32df6d', [[479, 65], [543, 124]]);
    const inkPreview = new Canvas(870, 230).getContext('2d')!;
    const markerPreview = new Canvas(870, 230).getContext('2d')!;
    const inkReference = new Canvas(870, 230).getContext('2d')!;
    const markerReference = new Canvas(870, 230).getContext('2d')!;
    function contents(strokes: Stroke[], layers: string[]) {
      return { strokes, index: new StrokeSpatialIndex(strokes), order: new Map(strokes.map(({ id }, i) => [id, i])),
        layers: new Set(layers), hidden: new Set<string>(), darkPaper, layerOrder, layerOpacity };
    }
    const cache = new InkTileCache();
    const markerCache = new InkTileCache();
    cache.setContent(contents([gel, upperInk], ['lower-ink', 'upper-ink']));
    markerCache.setContent(contents([yellow], ['marker']));
    cache.paint(inkPreview, camera, dpr, camera.zoom, () => {});
    markerCache.paint(markerPreview, camera, dpr, camera.zoom, () => {});

    function reference(ctx: CanvasRenderingContext2D, strokes: Stroke[], live?: Stroke) {
      ctx.resetTransform();
      ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
      ctx.setTransform(scale, 0, 0, scale, camera.x * dpr, camera.y * dpr);
      for (const stroke of strokes) {
        strokeRenderer.drawStroke(ctx, stroke, darkPaper, false, prepareStrokeGeometry(stroke, 1, { isFinal: stroke !== live }),
          layerOpacity.get(stroke.layerId));
      }
    }

    function composite(ink: CanvasRenderingContext2D, marker: CanvasRenderingContext2D): Uint8ClampedArray {
      const { width, height } = ink.canvas;
      const ctx = new Canvas(width, height).getContext('2d')!;
      ctx.fillStyle = darkPaper ? '#23262a' : '#f3efe2';
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(ink.canvas, 0, 0);
      ctx.globalCompositeOperation = darkPaper ? 'screen' : 'multiply';
      ctx.drawImage(marker.canvas, 0, 0);
      return ctx.getImageData(0, 0, width, height).data;
    }

    function expectPixelsMatch() {
      const actual = composite(inkPreview, markerPreview);
      const expected = composite(inkReference, markerReference);
      let maxDifference = 0;
      let largeDifferences = 0;
      for (let i = 0; i < actual.length; i++) {
        const difference = Math.abs(actual[i] - expected[i]);
        maxDifference = Math.max(difference, maxDifference);
        if (difference > 3) largeDifferences++;
      }
      // Tile transfers round premultiplied colors at antialiased edges and in the neon halo.
      expect(maxDifference).toBeLessThanOrEqual(12);
      expect(largeDifferences).toBeLessThan(60);
    }

    cache.paintOverlay(inkPreview, [inkLive], inkLive);
    reference(inkReference, [gel, inkLive, upperInk], inkLive);
    reference(markerReference, [yellow]);
    expectPixelsMatch();

    // The next contact replaces the first preview and intersects the committed highlighter across both tiles.
    cache.paintOverlay(inkPreview, []);
    markerCache.paintOverlay(markerPreview, [markerLive], markerLive);
    reference(inkReference, [gel, upperInk]);
    reference(markerReference, [yellow, markerLive], markerLive);
    expectPixelsMatch();

    markerCache.paintOverlay(markerPreview, []);
    reference(markerReference, [yellow]);
    expectPixelsMatch();
    cache.clear();
    markerCache.clear();
  });
});
