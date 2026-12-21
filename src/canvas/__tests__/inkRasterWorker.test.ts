import { afterEach, describe, expect, it, vi } from 'vitest';
import { drawStroke } from '../strokeRenderer';
import { InkRasterCache, maxCachedRasterStrokes, packRasterStrokes, rasterizeInkTile, trimRasterCache, type InkRasterMessage, type InkRasterRequest, type InkRasterResponse } from '../../workers/inkRaster';

vi.mock('../strokeRenderer', () => ({ drawStroke: vi.fn() }));

class TestOffscreenCanvas {
  static readonly context = { setTransform: vi.fn() };
  static readonly bitmap = { close: vi.fn() } as unknown as ImageBitmap;
  static readonly dimensions = vi.fn();

  constructor(width: number, height: number) { TestOffscreenCanvas.dimensions(width, height); }
  getContext() { return TestOffscreenCanvas.context; }
  transferToImageBitmap() { return TestOffscreenCanvas.bitmap; }
}

class TestWorker {
  static current: TestWorker;
  onmessage?: (event: { data: InkRasterResponse }) => void;
  onmessageerror?: () => void;
  postMessage = vi.fn<(message: InkRasterMessage, transfer?: Transferable[]) => void>();
  terminate = vi.fn();

  constructor() { TestWorker.current = this; }
}

const request: InkRasterRequest = { width: 40, height: 30, scale: 1.25, translateX: 10, translateY: -5, darkPaper: true, strokes: [] };

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('static ink raster worker', () => {
  const stroke: InkRasterRequest['strokes'][number]['stroke'] = {
    id: 'ink', targetId: 'board:test', layerId: 'main',
    brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: .4 },
    points: [{ x: 1, y: 2, pressure: .5, tiltX: 0, tiltY: 0, timestamp: 1 }],
    bbox: { minX: 0, minY: 0, maxX: 2, maxY: 3 }, cluster_id: null, dirty: true, createdAt: 1, updatedAt: 1,
  };

  it('selects the synchronous main-thread path and records missing capabilities', async () => {
    vi.stubGlobal('Worker', undefined);
    vi.stubGlobal('OffscreenCanvas', undefined);
    const client = await import('../../workers/inkRasterClient');

    expect(client.canRasterizeInWorker()).toBe(false);
    expect(client.rasterizeInkTileInWorker(request)).toBeUndefined();
    expect(client.getInkRasterWorkerStats()).toEqual({ thread: 'main', degraded: true,
      reasons: ['worker-unavailable', 'offscreen-canvas-unavailable'] });
  });

  it('rejects OffscreenCanvas without a usable 2D context', async () => {
    class No2DCanvas { getContext() { throw new Error('No 2D'); } }
    vi.stubGlobal('OffscreenCanvas', No2DCanvas);
    vi.stubGlobal('Worker', vi.fn());
    const client = await import('../../workers/inkRasterClient');

    expect(client.canRasterizeInWorker()).toBe(false);
    expect(Worker).not.toHaveBeenCalled();
    expect(client.getInkRasterWorkerStats()).toEqual({ thread: 'main', degraded: true, reasons: ['offscreen-2d-unavailable'] });
  });

  it('returns the worker bitmap and drains pending requests on message errors', async () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    vi.stubGlobal('Worker', TestWorker);
    const client = await import('../../workers/inkRasterClient');

    const ready = client.rasterizeInkTileInWorker(request);
    const worker = TestWorker.current;
    const message = worker.postMessage.mock.calls[0][0] as Extract<InkRasterMessage, { id: number; request: InkRasterRequest }>;
    expect(message.request).toBe(request);
    worker.onmessage?.({ data: { id: message.id, kind: 'bitmap', bitmap: TestOffscreenCanvas.bitmap } });
    await expect(ready).resolves.toBe(TestOffscreenCanvas.bitmap);
    expect(client.getInkRasterWorkerStats()).toEqual({ thread: 'worker', degraded: false, reasons: [] });

    const pending = [client.rasterizeInkTileInWorker(request), client.rasterizeInkTileInWorker(request)];
    worker.onmessageerror?.();
    await expect(Promise.all(pending)).resolves.toEqual([undefined, undefined]);
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(client.rasterizeInkTileInWorker(request)).toBeUndefined();
    expect(client.getInkRasterWorkerStats()).toEqual({ thread: 'main', degraded: true, reasons: ['worker-message-error'] });
  });

  it('rasterizes prepared strokes in order with the requested transform and opacity', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const stroke: InkRasterRequest['strokes'][number]['stroke'] = {
      id: 'ink', targetId: 'board:test', layerId: 'main',
      brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: .4 },
      points: [], bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 }, cluster_id: null, dirty: true, createdAt: 1, updatedAt: 1,
    };
    const geometry = { outline: [[1, 2], [3, 4]] };
    const upper = { ...stroke, id: 'upper' };
    const bitmap = rasterizeInkTile({ ...request, strokes: [{ stroke, geometry, opacity: .6 },
      { stroke: upper, opacity: 0 }, { stroke: upper, geometry }] });

    expect(bitmap).toBe(TestOffscreenCanvas.bitmap);
    expect(TestOffscreenCanvas.dimensions).toHaveBeenCalledWith(40, 30);
    expect(TestOffscreenCanvas.context.setTransform).toHaveBeenCalledWith(1.25, 0, 0, 1.25, 10, -5);
    expect(vi.mocked(drawStroke).mock.calls).toEqual([
      [TestOffscreenCanvas.context, stroke, true, false, geometry, .6],
      [TestOffscreenCanvas.context, upper, true, false, geometry, 1],
    ]);
  });

  it('packs only point columns into a transferable delta', () => {
    const precisePoint = { ...stroke.points[0], x: 123456789.12345679, timestamp: Number.MAX_SAFE_INTEGER,
      altitudeAngle: 0.123456789 };
    const preciseStroke = { ...stroke, points: [precisePoint] };
    const delta = packRasterStrokes([preciseStroke]);
    expect(delta.strokes[0]).toMatchObject({ id: 'ink', pointCount: 1 });
    expect(delta.strokes[0]).not.toHaveProperty('points');
    expect([...delta.points]).toEqual([precisePoint.x, precisePoint.y, .5, 0, 0, precisePoint.timestamp]);
    expect(delta.extended?.get(0)).toEqual(precisePoint);
  });

  it('keeps strokes in the worker cache and reports missing entries after cleanup', () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    const cache = new InkRasterCache();
    const tile = { width: 40, height: 30, scale: 1, translateX: 0, translateY: 0,
      darkPaper: false, zoom: 1, bounds: { minX: 0, minY: 0, maxX: 40, maxY: 30 } };
    const delta = packRasterStrokes([stroke]);
    expect(cache.render({ kind: 'render', id: 1, tile, strokeIds: ['ink'], delta }).kind).toBe('bitmap');
    cache.remove(['ink']);
    expect(cache.render({ kind: 'render', id: 2, tile, strokeIds: ['ink'] })).toEqual({ id: 2, kind: 'missing', strokeIds: ['ink'] });
  });

  it('resends missing strokes from the client without resending unchanged strokes', async () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    vi.stubGlobal('Worker', TestWorker);
    const client = await import('../../workers/inkRasterClient');
    const request = { tile: { width: 40, height: 30, scale: 1, translateX: 0, translateY: 0, darkPaper: false,
      zoom: 1, bounds: { minX: 0, minY: 0, maxX: 40, maxY: 30 } }, strokes: [stroke] };
    const ready = client.rasterizeInkTileIncrementally(request);
    const worker = TestWorker.current;
    const first = worker.postMessage.mock.calls[0][0] as Extract<InkRasterMessage, { kind: 'render' }>;
    expect(first).toMatchObject({ kind: 'render', strokeIds: ['ink'] });
    expect('delta' in first && first.delta?.strokes).toHaveLength(1);
    worker.onmessage?.({ data: { id: first.id, kind: 'missing', strokeIds: ['ink'] } });
    const retry = worker.postMessage.mock.calls[1][0] as Extract<InkRasterMessage, { kind: 'render' }>;
    expect('delta' in retry && retry.delta?.strokes).toHaveLength(1);
    worker.onmessage?.({ data: { id: retry.id, kind: 'bitmap', bitmap: TestOffscreenCanvas.bitmap } });
    await expect(ready).resolves.toBe(TestOffscreenCanvas.bitmap);
  });

  it('sends no unchanged stroke, then one changed stroke, and deletes removed stroke state', async () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    vi.stubGlobal('Worker', TestWorker);
    const client = await import('../../workers/inkRasterClient');
    const tile = { width: 40, height: 30, scale: 1, translateX: 0, translateY: 0, darkPaper: false,
      zoom: 1, bounds: { minX: 0, minY: 0, maxX: 40, maxY: 30 } };
    const first = client.rasterizeInkTileIncrementally({ tile, strokes: [stroke] })!;
    const worker = TestWorker.current;
    const firstMessage = worker.postMessage.mock.calls[0][0] as Extract<InkRasterMessage, { kind: 'render' }>;
    expect(firstMessage.delta?.strokes).toHaveLength(1);
    worker.onmessage?.({ data: { id: firstMessage.id, kind: 'bitmap', bitmap: TestOffscreenCanvas.bitmap } });
    await first;

    const unchanged = client.rasterizeInkTileIncrementally({ tile, strokes: [stroke] })!;
    const unchangedMessage = worker.postMessage.mock.calls[1][0] as Extract<InkRasterMessage, { kind: 'render' }>;
    expect(unchangedMessage.delta).toBeUndefined();
    worker.onmessage?.({ data: { id: unchangedMessage.id, kind: 'bitmap', bitmap: TestOffscreenCanvas.bitmap } });
    await unchanged;

    const changed = { ...stroke, points: [{ ...stroke.points[0], x: 100, timestamp: Number.MAX_SAFE_INTEGER }] };
    const updated = client.rasterizeInkTileIncrementally({ tile, strokes: [changed] })!;
    const updatedMessage = worker.postMessage.mock.calls[2][0] as Extract<InkRasterMessage, { kind: 'render' }>;
    expect(updatedMessage.delta?.strokes).toHaveLength(1);
    worker.onmessage?.({ data: { id: updatedMessage.id, kind: 'bitmap', bitmap: TestOffscreenCanvas.bitmap } });
    await updated;

    client.releaseRasterStrokes([changed]);
    expect(worker.postMessage.mock.calls[3][0]).toEqual({ kind: 'delete', strokeIds: ['ink'] });
  });

  it('drops an older bitmap when a newer stroke version is already in flight', async () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    vi.stubGlobal('Worker', TestWorker);
    const client = await import('../../workers/inkRasterClient');
    const tile = { width: 40, height: 30, scale: 1, translateX: 0, translateY: 0, darkPaper: false,
      zoom: 1, bounds: { minX: 0, minY: 0, maxX: 40, maxY: 30 } };
    const oldReady = client.rasterizeInkTileIncrementally({ tile, strokes: [stroke] })!;
    const worker = TestWorker.current;
    const oldMessage = worker.postMessage.mock.calls[0][0] as Extract<InkRasterMessage, { kind: 'render' }>;
    const newerStroke = { ...stroke, points: [{ ...stroke.points[0], x: 9 }] };
    const newReady = client.rasterizeInkTileIncrementally({ tile, strokes: [newerStroke] })!;
    const newMessage = worker.postMessage.mock.calls[1][0] as Extract<InkRasterMessage, { kind: 'render' }>;
    const staleBitmap = { close: vi.fn() } as unknown as ImageBitmap;
    worker.onmessage?.({ data: { id: oldMessage.id, kind: 'bitmap', bitmap: staleBitmap } });
    await expect(oldReady).resolves.toBeUndefined();
    expect(staleBitmap.close).toHaveBeenCalledOnce();
    worker.onmessage?.({ data: { id: newMessage.id, kind: 'bitmap', bitmap: TestOffscreenCanvas.bitmap } });
    await expect(newReady).resolves.toBe(TestOffscreenCanvas.bitmap);
  });

  it('pins all in-flight stroke IDs across concurrent incremental requests above 4,096 strokes and trims idle entries after settlement', async () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    vi.stubGlobal('Worker', TestWorker);
    const client = await import('../../workers/inkRasterClient');
    const tile = { width: 40, height: 30, scale: 1, translateX: 0, translateY: 0, darkPaper: false,
      zoom: 1, bounds: { minX: 0, minY: 0, maxX: 40, maxY: 30 } };
    const halfCount = Math.floor(maxCachedRasterStrokes / 2) + 250;
    const paneA = Array.from({ length: halfCount }, (_, i) => ({ ...stroke, id: `a-${i}` }));
    const paneB = Array.from({ length: halfCount }, (_, i) => ({ ...stroke, id: `b-${i}` }));
    expect(paneA.length + paneB.length).toBeGreaterThan(maxCachedRasterStrokes);

    const readyA = client.rasterizeInkTileIncrementally({ tile, strokes: paneA })!;
    const worker = TestWorker.current;
    const msgA = worker.postMessage.mock.calls[0][0] as Extract<InkRasterMessage, { kind: 'render' }>;
    const readyB = client.rasterizeInkTileIncrementally({ tile, strokes: paneB })!;
    const msgB = worker.postMessage.mock.calls[1][0] as Extract<InkRasterMessage, { kind: 'render' }>;

    // Both concurrent tiles must keep all of their in-flight stroke IDs in syncedStrokes
    // so neither bitmap is discarded as stale when responses arrive.
    const bitmapA = { close: vi.fn() } as unknown as ImageBitmap;
    const bitmapB = { close: vi.fn() } as unknown as ImageBitmap;
    worker.onmessage?.({ data: { id: msgA.id, kind: 'bitmap', bitmap: bitmapA } });
    await expect(readyA).resolves.toBe(bitmapA);
    expect(bitmapA.close).not.toHaveBeenCalled();

    worker.onmessage?.({ data: { id: msgB.id, kind: 'bitmap', bitmap: bitmapB } });
    await expect(readyB).resolves.toBe(bitmapB);
    expect(bitmapB.close).not.toHaveBeenCalled();

    // After both requests settle, idle strokes from the oldest batch above 4,096 should have been trimmed,
    // so requesting the oldest stroke again resends it in delta.
    const revisit = client.rasterizeInkTileIncrementally({ tile, strokes: [paneA[0]] })!;
    const revisitMsg = worker.postMessage.mock.calls[2][0] as Extract<InkRasterMessage, { kind: 'render' }>;
    expect(revisitMsg.delta?.strokes.map((item) => item.id)).toEqual(['a-0']);
    worker.onmessage?.({ data: { id: revisitMsg.id, kind: 'bitmap', bitmap: TestOffscreenCanvas.bitmap } });
    await expect(revisit).resolves.toBe(TestOffscreenCanvas.bitmap);
  });

  it('allows trimRasterCache to exceed the default cap for protected IDs and trims idle entries once unprotected', () => {
    const cache = new Map<string, number>();
    const protectedIds = new Set<string>();
    const protectedCount = maxCachedRasterStrokes + 200;
    for (let i = 0; i < protectedCount; i++) {
      const id = `p-${i}`;
      cache.set(id, i);
      protectedIds.add(id);
    }
    for (let i = 0; i < 50; i++) cache.set(`idle-${i}`, i);

    trimRasterCache(cache, protectedIds);
    expect(cache.size).toBe(protectedCount);
    for (const id of protectedIds) expect(cache.has(id)).toBe(true);
    expect(cache.has('idle-0')).toBe(false);

    trimRasterCache(cache);
    expect(cache.size).toBe(maxCachedRasterStrokes);
  });

  it('resolves repeated missing responses to undefined without disabling the worker', async () => {
    vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
    vi.stubGlobal('Worker', TestWorker);
    const client = await import('../../workers/inkRasterClient');
    const tile = { width: 40, height: 30, scale: 1, translateX: 0, translateY: 0, darkPaper: false,
      zoom: 1, bounds: { minX: 0, minY: 0, maxX: 40, maxY: 30 } };

    const ready = client.rasterizeInkTileIncrementally({ tile, strokes: [stroke] })!;
    const worker = TestWorker.current;
    const attempt0 = worker.postMessage.mock.calls[0][0] as Extract<InkRasterMessage, { kind: 'render' }>;
    worker.onmessage?.({ data: { id: attempt0.id, kind: 'missing', strokeIds: ['ink'] } });
    const attempt1 = worker.postMessage.mock.calls[1][0] as Extract<InkRasterMessage, { kind: 'render' }>;
    worker.onmessage?.({ data: { id: attempt1.id, kind: 'missing', strokeIds: ['ink'] } });
    const attempt2 = worker.postMessage.mock.calls[2][0] as Extract<InkRasterMessage, { kind: 'render' }>;
    worker.onmessage?.({ data: { id: attempt2.id, kind: 'missing', strokeIds: ['ink'] } });

    await expect(ready).resolves.toBeUndefined();
    expect(worker.terminate).not.toHaveBeenCalled();
    expect(client.getInkRasterWorkerStats()).toEqual({ thread: 'worker', degraded: false, reasons: [] });

    // Worker must still serve subsequent requests normally.
    const next = client.rasterizeInkTileIncrementally({ tile, strokes: [stroke] })!;
    const nextMsg = worker.postMessage.mock.calls[3][0] as Extract<InkRasterMessage, { kind: 'render' }>;
    worker.onmessage?.({ data: { id: nextMsg.id, kind: 'bitmap', bitmap: TestOffscreenCanvas.bitmap } });
    await expect(next).resolves.toBe(TestOffscreenCanvas.bitmap);
  });

  it('packs standard 6-field points without extended map and preserves extra or non-numeric fields losslessly', () => {
    const standardDelta = packRasterStrokes([stroke]);
    expect(standardDelta.extended).toBeUndefined();
    expect([...standardDelta.points]).toEqual([1, 2, .5, 0, 0, 1]);

    const missingTimestamp = { ...stroke.points[0] } as Record<string, unknown>;
    delete missingTimestamp.timestamp;
    const withAltitude = { ...stroke.points[0], altitudeAngle: 0.456 };
    const mixedStroke = {
      ...stroke,
      points: [stroke.points[0], withAltitude, missingTimestamp as unknown as typeof stroke.points[number]],
    };
    const mixedDelta = packRasterStrokes([mixedStroke]);
    expect(mixedDelta.extended?.has(0)).toBe(false);
    expect(mixedDelta.extended?.get(6)).toEqual(withAltitude);
    expect(mixedDelta.extended?.get(12)).toEqual(missingTimestamp);
  });

  it('reuses and clears the scratch OffscreenCanvas across consecutive tiles and resizes only on dimension changes', () => {
    const instances: ReuseCanvas[] = [];
    const clearRect = vi.fn();
    const setTransform = vi.fn();
    const bitmap = { close: vi.fn() } as unknown as ImageBitmap;
    class ReuseCanvas {
      width: number;
      height: number;
      readonly getContext = vi.fn(() => ({ setTransform, clearRect }));
      readonly transferToImageBitmap = vi.fn(() => bitmap);
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
        instances.push(this);
      }
    }
    vi.stubGlobal('OffscreenCanvas', ReuseCanvas);

    const first = rasterizeInkTile(request);
    const second = rasterizeInkTile({ ...request, translateX: 25, translateY: 15 });
    expect(first).toBe(bitmap);
    expect(second).toBe(bitmap);
    expect(instances).toHaveLength(1);
    expect(instances[0].getContext).toHaveBeenCalledOnce();
    expect(clearRect.mock.calls).toEqual([[0, 0, 40, 30], [0, 0, 40, 30]]);
    expect(setTransform.mock.calls).toEqual([
      [1, 0, 0, 1, 0, 0],
      [1.25, 0, 0, 1.25, 10, -5],
      [1, 0, 0, 1, 0, 0],
      [1.25, 0, 0, 1.25, 25, 15],
    ]);

    rasterizeInkTile({ ...request, width: 80, height: 60 });
    expect(instances).toHaveLength(1);
    expect(instances[0].width).toBe(80);
    expect(instances[0].height).toBe(60);
    expect(clearRect).toHaveBeenLastCalledWith(0, 0, 80, 60);
  });
});
