import { describe, expect, it, vi } from 'vitest';
import { PdfRasterPool, PdfRasterPriority, type PdfRasterSurface } from '../pdfRasterPool';
import { PreviewBitmapCache } from '../previewBitmapCache';

function bitmap(page: number) {
  return { canvas: { page } as unknown as HTMLCanvasElement,
    metadata: { page, zoom: 1, sourceSha: 'source-a', revision: 1 } };
}

describe('preview bitmap LRU cache', () => {
  it('starts empty and evicts the least recently used bitmap, releasing its canvas', () => {
    const release = vi.fn();
    const cache = new PreviewBitmapCache(3, release);
    expect(cache.get('book', 1)).toBeUndefined();
    cache.set('book', bitmap(1));
    cache.set('book', bitmap(2));
    cache.set('book', bitmap(3));
    cache.get('book', 1);
    cache.set('book', bitmap(4));
    expect(cache.get('book', 2)).toBeUndefined();
    expect(cache.get('book', 1)).toBeDefined();
    expect(cache.get('book', 3)).toBeDefined();
    expect(cache.get('book', 4)).toBeDefined();
    expect(release).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ page: 2 }));
  });

  it('releases entries when visual metadata invalidates them', () => {
    const release = vi.fn();
    const cache = new PreviewBitmapCache(2, release);
    cache.set('book', bitmap(1));
    expect(cache.get('book', 1, { zoom: 2 })).toBeUndefined();
    expect(cache.size).toBe(0);
    expect(release).toHaveBeenCalledOnce();
  });

  it('synchronizes eviction and invalidation bidirectionally with PdfRasterPool', async () => {
    const pool = new PdfRasterPool(1, 16, 4);
    const release = vi.fn();
    const cache = new PreviewBitmapCache(2, release);

    const retainCached = async (docId: string, page: number, pixels: number) => {
      const surface: PdfRasterSurface = { priority: PdfRasterPriority.CachedPreview };
      const canvas = { page, width: pixels, height: 1 } as unknown as HTMLCanvasElement;
      await pool.schedule({
        pixels,
        priority: PdfRasterPriority.Visible,
        surface,
        signal: new AbortController().signal,
        run: (_, retain) => retain(() => {
          cache.delete(docId, page, canvas);
          release(canvas);
        }),
      }).promise;
      cache.set(docId, {
        canvas,
        metadata: { page, zoom: 1, sourceSha: 'sha', revision: 1 },
        borrowed: true,
        surface,
        releasePool: () => pool.release(surface),
      });
      return { surface, canvas };
    };

    const first = await retainCached('doc-a', 1, 6);
    const second = await retainCached('doc-a', 2, 6);
    expect(pool.usage.retainedPixels).toBe(12);
    expect(cache.size).toBe(2);

    // Invalidating the cache entry releases its pool reservation and canvas.
    cache.invalidate('doc-a', 1);
    expect(cache.size).toBe(1);
    expect(pool.usage.retainedPixels).toBe(6);
    expect(release).toHaveBeenCalledExactlyOnceWith(first.canvas);

    // Pool eviction under memory pressure removes the remaining cache entry and releases its canvas.
    const visible: PdfRasterSurface = { priority: PdfRasterPriority.Visible };
    await pool.schedule({
      pixels: 10,
      priority: visible.priority,
      surface: visible,
      signal: new AbortController().signal,
      run: (_, retain) => retain(() => undefined),
    }).promise;

    expect(cache.size).toBe(0);
    expect(cache.get('doc-a', 2)).toBeUndefined();
    expect(release).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenLastCalledWith(second.canvas);
    pool.release(visible);
    expect(pool.usage.totalPixels).toBe(0);
  });
});
