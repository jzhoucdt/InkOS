import { describe, expect, it, vi } from 'vitest';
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
});
