import { afterEach, describe, expect, it, vi } from 'vitest';
import { drawStroke } from '../strokeRenderer';
import { rasterizeInkTile, type InkRasterMessage, type InkRasterRequest, type InkRasterResponse } from '../../workers/inkRaster';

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
  postMessage = vi.fn<(message: InkRasterMessage) => void>();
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
    const message = worker.postMessage.mock.calls[0][0];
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
});
