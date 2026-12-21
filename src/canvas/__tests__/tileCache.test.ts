import { afterEach, describe, expect, it, vi } from 'vitest';
import { StrokeSpatialIndex } from '../../engine/spatialIndex';
import type { Stroke } from '../../types/ink';
import { prepareStrokeGeometry } from '../../workers/inkGeometry';
import { strokeBounds } from '../geometry';
import { drawStroke } from '../strokeRenderer';
import { InkTileCache, registerTileCache, setTileCacheVisibility } from '../tileCache';

vi.mock('../strokeRenderer', () => ({ drawStroke: vi.fn() }));

class TestOffscreenCanvas {
  readonly context = { setTransform: vi.fn(), resetTransform: vi.fn(), clearRect: vi.fn() };

  constructor(readonly width: number, readonly height: number) {}

  getContext() { return this.context; }
}

function makeStroke(length = 2): Stroke {
  const stroke: Stroke = {
    id: 'ink', targetId: 'board:test', layerId: 'main',
    brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: .4 },
    points: Array.from({ length }, (_, i) => ({
      x: 500 + i / (length - 1) * 30, y: 30, pressure: .6, tiltX: 0, tiltY: 0, timestamp: i,
    })),
    pointerType: 'pen',
    bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
    cluster_id: null, dirty: true, createdAt: 1, updatedAt: 1,
  };
  return { ...stroke, bbox: strokeBounds(stroke) };
}

function makeContext() {
  return {
    canvas: { width: 800, height: 600 },
    clearRect: vi.fn(), resetTransform: vi.fn(), save: vi.fn(), restore: vi.fn(),
    beginPath: vi.fn(), rect: vi.fn(), clip: vi.fn(), setTransform: vi.fn(),
    drawImage: vi.fn<(canvas: TestOffscreenCanvas, sx: number, sy: number, sw: number, sh: number,
      dx: number, dy: number, dw: number, dh: number) => void>(),
  };
}

function setContent(cache: InkTileCache, strokes: Stroke[]) {
  cache.setContent({ strokes, index: new StrokeSpatialIndex(strokes), order: new Map(strokes.map((stroke, i) => [stroke.id, i])),
    layers: new Set(['main']), hidden: new Set(), darkPaper: false });
}

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('static ink tiles', () => {
  it.each([2.5, 3])('keeps full native 2x DPR when zoomed to %sx', (zoom) => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const context = makeContext();
    setContent(cache, [makeStroke()]);
    cache.paint(context as unknown as CanvasRenderingContext2D, { x: -500 * zoom, y: 0, zoom }, 2, zoom, vi.fn());
    const transforms = context.drawImage.mock.calls.map(([bitmap]) => bitmap.context.setTransform.mock.calls[0]);
    if (!transforms.length) transforms.push(...context.setTransform.mock.calls);
    expect(transforms.length).toBeGreaterThan(0);
    for (const transform of transforms) expect(transform.slice(0, 4)).toEqual([zoom * 2, 0, 0, zoom * 2]);
    cache.clear();
  });

  it('multiplies only new stroke alpha by the layer opacity and restores fully opaque tiles', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const strokes = [makeStroke(), { ...makeStroke(), id: 'incoming' }];
    const content = { strokes, index: new StrokeSpatialIndex(strokes), order: new Map(strokes.map((s, i) => [s.id, i])),
      layerOpacity: new Map([['main', .6]]), layers: new Set(['main']), hidden: new Set<string>(), darkPaper: false };
    const fade = { ids: new Set(['incoming']), startedAt: 100, bounds: [strokes[1].bbox] };
    const paint = () => cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 },
      1, 1, vi.fn(), [], undefined, undefined, fade.bounds);
    const now = vi.spyOn(performance, 'now').mockReturnValue(100);
    try {
      cache.setContent({ ...content, fade });
      paint();
      expect(vi.mocked(drawStroke).mock.calls.map(([, stroke]) => stroke.id)).toEqual(['ink']);
      vi.mocked(drawStroke).mockClear();
      now.mockReturnValue(300);
      paint();
      const opacity = (id: string) => vi.mocked(drawStroke).mock.calls.find(([, stroke]) => stroke.id === id)?.[5];
      expect(opacity('ink')).toBe(.6);
      expect(opacity('incoming')).toBeCloseTo(.525);
      expect(ctx.drawImage).not.toHaveBeenCalled();
      vi.mocked(drawStroke).mockClear();
      cache.setContent(content);
      paint();
      expect(opacity('incoming')).toBe(.6);
      expect(ctx.drawImage).toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it('uses resolved layer order and opacity and invalidates cached bitmaps after a layer edit', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const camera = { x: 0, y: 0, zoom: 1 };
    const gel = { ...makeStroke(), id: 'gel', layerId: 'main' };
    const marker = { ...gel, id: 'marker', layerId: 'annotation', brush: { ...gel.brush, kind: 'highlighter' as const } };
    const last = { ...gel, id: 'last' };
    const strokes = [gel, marker, last];
    const content = { strokes, index: new StrokeSpatialIndex(strokes), order: new Map(strokes.map((stroke, i) => [stroke.id, i])),
      layers: new Set(['tool:gel', 'tool:highlighter']), hidden: new Set<string>(), darkPaper: false,
      resolveLayer: (stroke: Stroke) => `tool:${stroke.brush.kind}` };
    const alpha = new Map([['tool:highlighter', .4], ['tool:gel', 1]]);
    const layerOrder = new Map([['tool:highlighter', 0], ['tool:gel', 1]]);
    const paint = (overlay?: Stroke[]) => cache.paint(ctx as unknown as CanvasRenderingContext2D, camera, 1, 1, vi.fn(), overlay);
    const drawn = () => vi.mocked(drawStroke).mock.calls.slice(0, 3).map(([, stroke, , , , opacity]) => [stroke.id, opacity]);

    cache.setContent({ ...content, layerOrder, layerOpacity: alpha });
    paint();
    expect(drawn()).toEqual([['marker', .4], ['gel', 1], ['last', 1]]);

    vi.mocked(drawStroke).mockClear();
    cache.setContent({ ...content, layerOrder: new Map([['tool:gel', 0], ['tool:highlighter', 1]]),
      layerOpacity: new Map([['tool:gel', 1], ['tool:highlighter', .7]]) });
    paint();
    expect(drawn()).toEqual([['gel', 1], ['last', 1], ['marker', .7]]);

    vi.mocked(drawStroke).mockClear();
    ctx.drawImage.mockClear();
    paint([{ ...marker, id: 'live' }]);
    expect(vi.mocked(drawStroke).mock.calls.map(([, stroke, , , , opacity]) => [stroke.id, opacity]))
      .toEqual([['live', .7]]);
    expect(ctx.drawImage).toHaveBeenCalled();
    expect(ctx.drawImage.mock.invocationCallOrder.at(-1)!).toBeLessThan(vi.mocked(drawStroke).mock.invocationCallOrder[0]);
  });

  it('uses the live fractional transform across tiled bitmaps without resampling', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const camera = { x: .21, y: .41, zoom: 1.07 };
    const dpr = 1.25;
    setContent(cache, [makeStroke()]);

    cache.paint(ctx as unknown as CanvasRenderingContext2D, camera, dpr, camera.zoom, vi.fn());

    const blits = ctx.drawImage.mock.calls;
    expect(blits).toHaveLength(2);
    expect(blits[0][5] + blits[0][7]).toBe(blits[1][5]);
    for (const [bitmap, sx, sy, sw, sh, x, y, width, height] of blits) {
      const [a, b, c, d, e, f] = bitmap.context.setTransform.mock.calls[0];
      expect([a, b, c, d]).toEqual([camera.zoom * dpr, 0, 0, camera.zoom * dpr]);
      expect([sw, sh]).toEqual([width, height]);
      expect(e + x - sx).toBeCloseTo(camera.x * dpr, 12);
      expect(f + y - sy).toBeCloseTo(camera.y * dpr, 12);
    }

    const firstBitmap = blits[0][0];
    const panned = { ...camera, x: camera.x + .04 };
    cache.paint(ctx as unknown as CanvasRenderingContext2D, panned, dpr, camera.zoom, vi.fn());

    expect(ctx.drawImage.mock.calls[2][0]).toBe(firstBitmap);
    expect(firstBitmap.context.clearRect).toHaveBeenCalledOnce();
    expect(firstBitmap.context.setTransform.mock.lastCall?.[4] - blits[2][1]).toBeCloseTo(panned.x * dpr, 12);
  });

  it('invalidates both tile bounds of a moved stroke and keeps an unrelated bitmap', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    ctx.canvas.width = 1400;
    const camera = { x: 0, y: 0, zoom: 1 };
    const ink = makeStroke();
    const shifted = (id: string, offset: number) => {
      const points = ink.points.map((point) => ({ ...point, x: point.x + offset }));
      return { ...ink, id, points, bbox: strokeBounds({ ...ink, points }) };
    };
    const fixed = shifted('fixed', 650);
    const layers = new Set(['main']);
    const hidden = new Set<string>();
    const order = new Map([[ink.id, 0], [fixed.id, 1]]);
    const resolveLayer = vi.fn((stroke: Stroke) => stroke.layerId);
    const paint = (strokes: Stroke[]) => {
      resolveLayer.mockClear();
      cache.setContent({ strokes, index: new StrokeSpatialIndex(strokes), order, layers, hidden, darkPaper: false, resolveLayer });
      expect(resolveLayer).not.toHaveBeenCalledWith(fixed);
      cache.paint(ctx as unknown as CanvasRenderingContext2D, camera, 1, 1, vi.fn());
    };

    paint([shifted(ink.id, -400), fixed]);
    expect(ctx.drawImage.mock.calls.map((call) => call[5])).toEqual([0, 1024]);
    ctx.drawImage.mockClear();
    ctx.clearRect.mockClear();
    vi.mocked(drawStroke).mockClear();

    paint([shifted(ink.id, 130), fixed]);
    expect(ctx.clearRect.mock.calls.map(([x]) => x).sort((a, b) => a - b)).toEqual([96, 626]);
    expect(ctx.drawImage.mock.calls.map((call) => call[5])).toEqual([626]);
    expect(vi.mocked(drawStroke).mock.calls.map(([, stroke]) => stroke.id)).toEqual([ink.id]);
  });

  it('rebuilds only the dirty tile for an erase delta on the same committed array', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const camera = { x: 0, y: 0, zoom: 1 };
    const ink = makeStroke();
    const fixedPoints = ink.points.map((point) => ({ ...point, x: point.x + 100 }));
    const fixed = { ...ink, points: fixedPoints, bbox: strokeBounds({ ...ink, points: fixedPoints }) };
    const points = ink.points.map((point) => ({ ...point, x: point.x - 350 }));
    const original = { ...ink, id: 'original', points, bbox: strokeBounds({ ...ink, points }) };
    const fragmentPoints = [{ ...points[0] }, { ...points[1], x: points[1].x - 10 }];
    const fragment = { ...original, id: 'fragment', points: fragmentPoints,
      bbox: strokeBounds({ ...original, points: fragmentPoints }) };
    const strokes = [original, fixed];
    const index = new StrokeSpatialIndex(strokes);
    const order = new Map([[original.id, 0], [fixed.id, 1]]);
    const content = { strokes, index, order, layers: new Set(['main']), hidden: new Set<string>(), darkPaper: false };
    const paint = (dirty?: readonly Stroke['bbox'][]) => cache.paint(ctx as unknown as CanvasRenderingContext2D,
      camera, 1, 1, vi.fn(), [], undefined, undefined, dirty);
    cache.setContent(content);
    paint();
    const queries = vi.spyOn(index, 'queryViewport');
    vi.mocked(drawStroke).mockClear();
    ctx.drawImage.mockClear();
    ctx.clearRect.mockClear();

    index.remove(original.id);
    index.insert(fragment);
    order.set(fragment.id, 0);
    paint(cache.setContent(content, { removed: [original], inserted: [fragment] }));

    expect(queries).toHaveBeenCalledOnce();
    expect(vi.mocked(drawStroke).mock.calls.map(([, stroke]) => stroke.id)).toEqual([fragment.id]);
    expect(ctx.drawImage).toHaveBeenCalledOnce();
    expect(ctx.drawImage.mock.lastCall![5]).toBeLessThan(512);
    expect(ctx.clearRect.mock.calls.every(([, , width]) => width < 100)).toBe(true);
  });

  it('draws newly committed ink directly while tile geometry is pending', async () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const camera = { x: .25, y: .5, zoom: 1 };
    const dpr = 1.25;
    const stroke = makeStroke(1801);
    const ready = vi.fn();
    setContent(cache, []);
    cache.paint(ctx as unknown as CanvasRenderingContext2D, camera, dpr, camera.zoom, ready);

    setContent(cache, [stroke]);
    cache.paint(ctx as unknown as CanvasRenderingContext2D, camera, dpr, camera.zoom, ready);

    expect(ready).not.toHaveBeenCalled();
    expect(ctx.drawImage).not.toHaveBeenCalled();
    expect(ctx.setTransform).toHaveBeenCalledWith(dpr, 0, 0, dpr, camera.x * dpr, camera.y * dpr);
    expect(drawStroke).toHaveBeenCalledWith(ctx, stroke, false, true, undefined);
    expect(drawStroke).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());

    cache.paint(ctx as unknown as CanvasRenderingContext2D, camera, dpr, camera.zoom, ready);
    expect(ctx.drawImage).toHaveBeenCalledTimes(2);
  });

  it('keeps the live fountain pen lean while drawing a released tap with finalized geometry', () => {
    const cache = new InkTileCache();
    const ctx = makeContext();
    const baseline = makeStroke();
    const contact: Stroke = { ...baseline, brush: { ...baseline.brush, kind: 'fountain', size: 4 },
      points: baseline.points.map((point, i) => ({ ...point, x: 15 + i, pressure: .05 })) };
    const released = { ...contact, id: 'released' };
    setContent(cache, []);
    cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1,
      vi.fn(), [released, contact], undefined, contact);

    const finals = prepareStrokeGeometry(released, 1);
    const live = prepareStrokeGeometry(contact, 1, { isFinal: false });
    expect(live.outline).not.toEqual(finals.outline);
    expect(drawStroke).toHaveBeenCalledWith(ctx, released, false, false, finals);
    expect(drawStroke).toHaveBeenCalledWith(ctx, contact, false, false, live);
  });

  it('rasterizes neon glow into the adjacent tile using a blur-sized gutter', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const baseline = makeStroke();
    const brush = { ...baseline.brush, kind: 'neon' as const, size: 13 };
    const points = baseline.points.map((point) => ({ ...point, x: point.x - 50 }));
    const stroke = { ...baseline, brush, points, bbox: strokeBounds({ ...baseline, brush, points }) };
    setContent(cache, [stroke]);
    cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1, vi.fn());

    expect(stroke.points.every(({ x }) => x < 512)).toBe(true);
    expect(stroke.bbox.maxX).toBeGreaterThan(512);
    expect(ctx.drawImage.mock.calls).toHaveLength(2);
    for (const [, gutter] of ctx.drawImage.mock.calls) expect(gutter).toBeGreaterThan(brush.size * 3.9);
    expect(drawStroke).toHaveBeenCalledTimes(2);
  });

  it('counts viewport candidates once and excludes hidden, transparent and offscreen strokes', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    ctx.canvas.width = 200;
    const base = makeStroke();
    const points = base.points.map((point) => ({ ...point, x: point.x - 400 }));
    const shown = { ...base, points, bbox: strokeBounds({ ...base, points }) };
    const strokes = [shown, { ...shown, id: 'hidden' }, { ...shown, id: 'other', layerId: 'other' },
      { ...shown, id: 'transparent', layerId: 'transparent' }, { ...base, id: 'outside' }];
    cache.setContent({ strokes, index: new StrokeSpatialIndex(strokes), order: new Map(),
      layers: new Set(['main', 'transparent']), layerOpacity: new Map([['transparent', 0]]),
      hidden: new Set(['hidden']), darkPaper: false });
    cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1, vi.fn());

    expect(cache.renderStats()).toMatchObject({ indexScanned: 4, indexHit: 1, indexHitRate: .25, drawStrokeCalls: 1,
      raster: { thread: 'main', degraded: true, reasons: ['worker-unavailable'] } });
    expect(vi.mocked(drawStroke).mock.calls.map(([, stroke]) => stroke.id)).toEqual([shown.id]);
  });

  it('uses synchronous main-thread tile rasterization when the worker is unavailable', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    vi.stubGlobal('Worker', undefined);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const stroke = makeStroke();
    setContent(cache, [stroke]);

    cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1, vi.fn());

    expect(drawStroke).toHaveBeenCalledWith(expect.any(Object), stroke, false, true, expect.objectContaining({ outline: expect.any(Array) }));
    expect(cache.renderStats()).toMatchObject({ raster: { thread: 'main', degraded: true, reasons: ['worker-unavailable'] } });
    expect(cache.renderStats().drawStrokeCalls).toBeGreaterThan(0);
    expect(ctx.drawImage).toHaveBeenCalled();
  });

  it('retains overlapping device pixels on an integer pan when placement still matches', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    setContent(cache, [makeStroke()]);
    const paint = (x: number) => cache.paint(ctx as unknown as CanvasRenderingContext2D, { x, y: 0, zoom: 1 }, 1, 1, vi.fn());
    paint(0);
    ctx.clearRect.mockClear();
    ctx.drawImage.mockClear();
    vi.mocked(drawStroke).mockClear();

    paint(10);

    expect(ctx.drawImage.mock.calls[0]).toEqual([ctx.canvas, 0, 0, 790, 600, 10, 0, 790, 600]);
    expect(ctx.clearRect.mock.calls).toEqual([[0, 0, 10, 600]]);
    expect(cache.renderStats().repaintPixels).toBe(10 * 600);
    expect(drawStroke).not.toHaveBeenCalled();
  });

  it('reorders overlapping strokes in the static tile when committed order changes', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkTileCache();
    const ctx = makeContext();
    const baseline = makeStroke();
    const points = baseline.points.map((point) => ({ ...point, x: point.x - 400 }));
    const lower = { ...baseline, id: 'lower', points, bbox: strokeBounds({ ...baseline, points }) };
    const upper = { ...lower, id: 'upper', brush: { ...lower.brush, color: '#c04040' } };
    const paint = (strokes: Stroke[], order: Map<string, number>) => {
      cache.setContent({ strokes, index: new StrokeSpatialIndex(strokes), order, layers: new Set(['main']),
        hidden: new Set(), darkPaper: false });
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: 0, y: 0, zoom: 1 }, 1, 1, vi.fn());
    };
    paint([lower, upper], new Map([['lower', 0], ['upper', 1]]));
    vi.mocked(drawStroke).mockClear();

    paint([upper, lower], new Map([['upper', 0], ['lower', 1]]));

    expect(vi.mocked(drawStroke).mock.calls.slice(-2).map(([, stroke]) => stroke.id)).toEqual(['upper', 'lower']);
    expect(cache.renderStats().repaintPixels).toBeGreaterThan(0);
  });

  it('evicts a later-mounted offscreen cache before earlier-mounted visible caches when exceeding globalPixelBudget', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const coords = [[200, 200], [550, 200], [200, 550], [550, 550]] as const;
    const strokes: Stroke[] = coords.map(([x, y], i) => {
      const base = makeStroke();
      const points = [
        { ...base.points[0], x, y },
        { ...base.points[1], x: x + 20, y: y + 20 },
      ];
      return { ...base, id: `s-${i}`, points, bbox: strokeBounds({ ...base, points }) };
    });
    const fillCache = (cache: InkTileCache) => {
      const ctx = makeContext();
      ctx.canvas.width = 512 * 5;
      ctx.canvas.height = 512 * 5;
      setContent(cache, strokes);
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: -100, y: -100, zoom: 1 }, 5, 1, vi.fn());
    };

    const visibleCaches = Array.from({ length: 4 }, () => new InkTileCache());
    const offscreenCache = new InkTileCache();
    const cleanups: (() => void)[] = [];
    try {
      for (const cache of visibleCaches) {
        cleanups.push(registerTileCache(cache, vi.fn(), false));
        fillCache(cache);
      }
      const expectedFullBytes = visibleCaches[0].stats().bytes;
      expect(expectedFullBytes).toBeGreaterThan(100_000_000);

      // Mount offscreen cache AFTER all visible caches and mark it offscreen.
      cleanups.push(registerTileCache(offscreenCache, vi.fn(), true));
      fillCache(offscreenCache);

      // Total exceeds 128,000,000 px (512 MiB); offscreen cache must be evicted first.
      expect(offscreenCache.stats().bytes).toBeLessThan(expectedFullBytes);
      for (const cache of visibleCaches) {
        expect(cache.stats().bytes).toBe(expectedFullBytes);
      }
    } finally {
      cleanups.forEach((cleanup) => cleanup());
    }
  });

  it('evicts the least-recently-used visible cache instead of the earliest-mounted cache (LRU over FIFO)', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const coords = [[200, 200], [550, 200], [200, 550], [550, 550]] as const;
    const strokes: Stroke[] = coords.map(([x, y], i) => {
      const base = makeStroke();
      const points = [
        { ...base.points[0], x, y },
        { ...base.points[1], x: x + 20, y: y + 20 },
      ];
      return { ...base, id: `lru-${i}`, points, bbox: strokeBounds({ ...base, points }) };
    });
    const fillCache = (cache: InkTileCache) => {
      const ctx = makeContext();
      ctx.canvas.width = 512 * 5;
      ctx.canvas.height = 512 * 5;
      setContent(cache, strokes);
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: -100, y: -100, zoom: 1 }, 5, 1, vi.fn());
      return ctx;
    };

    let clock = 100;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const caches = Array.from({ length: 5 }, () => new InkTileCache());
    const cleanups: (() => void)[] = [];
    try {
      const contexts = caches.slice(0, 4).map((cache) => {
        clock += 100;
        cleanups.push(registerTileCache(cache, vi.fn(), false));
        return fillCache(cache);
      });
      const fullBytes = caches[0].stats().bytes;
      expect(fullBytes).toBeGreaterThan(100_000_000);

      // Re-use the earliest-mounted cache (caches[0]) so caches[1] becomes the LRU visible cache.
      clock += 100;
      caches[0].paint(contexts[0] as unknown as CanvasRenderingContext2D, { x: -100, y: -100, zoom: 1 }, 5, 1, vi.fn());

      // Mount and paint the 5th visible cache, exceeding globalPixelBudget.
      clock += 100;
      cleanups.push(registerTileCache(caches[4], vi.fn(), false));
      fillCache(caches[4]);

      expect(caches[0].stats().bytes).toBe(fullBytes);
      expect(caches[1].stats().bytes).toBeLessThan(fullBytes);
      expect(caches[2].stats().bytes).toBe(fullBytes);
      expect(caches[3].stats().bytes).toBe(fullBytes);
      expect(caches[4].stats().bytes).toBe(fullBytes);
    } finally {
      now.mockRestore();
      cleanups.forEach((cleanup) => cleanup());
    }
  });

  it('evicts offscreen caches in LRU order before touching visible caches', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const coords = [[200, 200], [550, 200], [200, 550], [550, 550]] as const;
    const strokes: Stroke[] = coords.map(([x, y], i) => {
      const base = makeStroke();
      const points = [
        { ...base.points[0], x, y },
        { ...base.points[1], x: x + 20, y: y + 20 },
      ];
      return { ...base, id: `off-lru-${i}`, points, bbox: strokeBounds({ ...base, points }) };
    });
    const fillCache = (cache: InkTileCache) => {
      const ctx = makeContext();
      ctx.canvas.width = 512 * 5;
      ctx.canvas.height = 512 * 5;
      setContent(cache, strokes);
      cache.paint(ctx as unknown as CanvasRenderingContext2D, { x: -100, y: -100, zoom: 1 }, 5, 1, vi.fn());
      return ctx;
    };

    let clock = 100;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const visible = Array.from({ length: 3 }, () => new InkTileCache());
    const offscreenOlder = new InkTileCache();
    const offscreenNewer = new InkTileCache();
    const cleanups: (() => void)[] = [];
    try {
      for (const cache of visible.slice(0, 2)) {
        clock += 100;
        cleanups.push(registerTileCache(cache, vi.fn(), false));
        fillCache(cache);
      }
      const fullBytes = visible[0].stats().bytes;

      clock += 100;
      cleanups.push(registerTileCache(offscreenNewer, vi.fn(), false));
      const newerCtx = fillCache(offscreenNewer);

      clock += 100;
      cleanups.push(registerTileCache(offscreenOlder, vi.fn(), false));
      fillCache(offscreenOlder);

      // Refresh offscreenNewer so offscreenOlder is the LRU offscreen cache, then move both offscreen.
      clock += 100;
      offscreenNewer.paint(newerCtx as unknown as CanvasRenderingContext2D, { x: -100, y: -100, zoom: 1 }, 5, 1, vi.fn());
      setTileCacheVisibility(offscreenNewer, true);
      setTileCacheVisibility(offscreenOlder, true);

      // Painting a 5th cache pushes total above globalPixelBudget and must evict offscreenOlder first.
      clock += 100;
      cleanups.push(registerTileCache(visible[2], vi.fn(), false));
      fillCache(visible[2]);

      expect(offscreenOlder.stats().bytes).toBeLessThan(fullBytes);
      expect(offscreenNewer.stats().bytes).toBe(fullBytes);
      for (const cache of visible) expect(cache.stats().bytes).toBe(fullBytes);
    } finally {
      now.mockRestore();
      cleanups.forEach((cleanup) => cleanup());
    }
  });
});
