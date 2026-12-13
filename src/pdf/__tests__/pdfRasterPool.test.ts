import { describe, expect, it } from 'vitest';
import { MAX_PDF_RASTER_EDGE, MAX_PDF_RASTER_PIXELS, PdfRasterPool, PdfRasterPriority, pdfRasterSize } from '../pdfRasterPool';

const tick = () => new Promise<void>((resolve) => queueMicrotask(resolve));
const newSignal = () => new AbortController().signal;
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((finish) => { resolve = finish; });
  return { promise, resolve };
}

describe('PDF raster pool', () => {
  it('bounds both active tasks and pixel reservations, including retained rasters', async () => {
    const pool = new PdfRasterPool(2, 12, 4);
    const surface = { priority: PdfRasterPriority.Visible };
    await pool.schedule({ pixels: 4, surface, priority: surface.priority, signal: newSignal(),
      run: (_, retain) => retain(() => undefined) }).promise;

    const first = deferred();
    const second = deferred();
    const third = deferred();
    const enqueue = (pixels: number, run: () => Promise<void>) =>
      pool.schedule({ pixels, priority: PdfRasterPriority.Visible, signal: newSignal(), run }).promise;
    const jobs = [enqueue(6, () => first.promise), enqueue(4, () => second.promise), enqueue(2, () => third.promise)];
    await tick();
    expect(pool.usage).toEqual({ inFlight: 2, queued: 1, retainedPixels: 4, inFlightPixels: 8, totalPixels: 12 });

    first.resolve();
    await jobs[0];
    await tick();
    expect(pool.usage).toMatchObject({ inFlight: 2, queued: 0, totalPixels: 10 });
    second.resolve();
    third.resolve();
    await Promise.all(jobs);
    pool.release(surface);
    expect(pool.usage).toEqual({ inFlight: 0, queued: 0, retainedPixels: 0, inFlightPixels: 0, totalPixels: 0 });
  });

  it('updates queued priorities and evicts retained offscreen pixels for visible work', async () => {
    const pool = new PdfRasterPool(1, 10, 2);
    const offscreen = { priority: PdfRasterPriority.Overscan };
    const order: string[] = [];
    await pool.schedule({ pixels: 6, surface: offscreen, priority: offscreen.priority, signal: newSignal(),
      run: (_, retain) => retain((evicted) => { if (evicted) order.push('evict'); }) }).promise;

    const backlog = ['overscan', 'visible', 'focus'].map((name) => {
      const surface = { priority: name === 'visible' ? PdfRasterPriority.Visible : PdfRasterPriority.Overscan };
      const { promise } = pool.schedule({ pixels: 4, surface, priority: surface.priority, signal: newSignal(),
        run: () => { order.push(name); } });
      if (name === 'focus') pool.setPriority(surface, PdfRasterPriority.FocusedPage);
      return promise;
    });
    await Promise.all(backlog);
    expect(order).toEqual(['evict', 'focus', 'visible', 'overscan']);
  });

  it('keeps an aborted task charged until settlement and drops canceled waiters immediately', async () => {
    const pool = new PdfRasterPool(1, 10, 2);
    const controller = new AbortController();
    const queuedController = new AbortController();
    const gate = deferred();
    const order: string[] = [];
    const active = pool.schedule({ pixels: 9, priority: PdfRasterPriority.Thumbnail, signal: controller.signal,
      run: async (signal) => {
        order.push('start');
        signal.addEventListener('abort', () => order.push('cancel'), { once: true });
        await gate.promise;
      } }).promise.catch((error) => error);
    await tick();
    const waiting = pool.schedule({ pixels: 7, priority: PdfRasterPriority.Visible, signal: newSignal(),
      run: () => { order.push('next'); } }).promise;
    const canceled = pool.schedule({ pixels: 1, priority: PdfRasterPriority.FocusedPage, signal: queuedController.signal,
      run: () => { order.push('unexpected'); } }).promise.catch((error) => error);
    controller.abort();
    queuedController.abort();
    expect(await canceled).toBe(queuedController.signal.reason);
    expect(order).toEqual(['start', 'cancel']);
    expect(pool.usage).toMatchObject({ inFlight: 1, queued: 1, totalPixels: 9 });

    gate.resolve();
    expect(await active).toBe(controller.signal.reason);
    await waiting;
    expect(order).toEqual(['start', 'cancel', 'next']);
    expect(pool.usage.totalPixels).toBe(0);
  });

  it.each([[800.5, 1132.1], [9000, 0.4], [6000, 6000]])('caps rounded raster dimensions for %s × %s', (width, height) => {
    const size = pdfRasterSize(width, height, 5);
    expect(size.width * size.height).toBeLessThanOrEqual(MAX_PDF_RASTER_PIXELS);
    expect(Math.max(size.width, size.height)).toBeLessThanOrEqual(MAX_PDF_RASTER_EDGE);
    expect(size.width).toBeGreaterThanOrEqual(width * size.density - 1e-9);
    expect(size.height).toBeGreaterThanOrEqual(height * size.density - 1e-9);
  });
});
