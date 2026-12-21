import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchLocalAssetBlob, fetchLocalAssetBytes } from '../assetFetchService';

describe('assetFetchService', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('fetches bundled asset blob and returns null on non-OK or network failure', async () => {
    const blob = new Blob(['font-bytes'], { type: 'font/woff2' });
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({ ok: true, blob: async () => blob } as Response)
      .mockResolvedValueOnce({ ok: false } as Response)
      .mockRejectedValueOnce(new TypeError('offline'));

    await expect(fetchLocalAssetBlob('/assets/katex.woff2')).resolves.toBe(blob);
    await expect(fetchLocalAssetBlob('/assets/missing.woff2')).resolves.toBeNull();
    await expect(fetchLocalAssetBlob('/assets/offline.woff2')).resolves.toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('fetches PDF resource bytes and throws a descriptive error on failure', async () => {
    const data = new Uint8Array([1, 2, 3, 4]);
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({ ok: true, arrayBuffer: async () => data.buffer } as Response)
      .mockResolvedValueOnce({ ok: false, status: 404 } as Response);

    await expect(fetchLocalAssetBytes('/pdf/Adobe-GB1.bcmap', 'Adobe-GB1.bcmap')).resolves.toEqual(data);
    await expect(fetchLocalAssetBytes('/pdf/missing.bcmap', 'missing.bcmap'))
      .rejects.toThrow('Could not load PDF resource: missing.bcmap');
  });
});
