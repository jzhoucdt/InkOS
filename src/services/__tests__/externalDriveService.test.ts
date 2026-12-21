import { afterEach, describe, expect, it, vi } from 'vitest';
import { probeBaiduRangePlayback } from '../externalDriveService';

describe('externalDriveService network helpers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns true when range probe returns 403 DESKTOP_REQUIRED', async () => {
    const controller = new AbortController();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      status: 403,
      json: async () => ({ detail: { code: 'DESKTOP_REQUIRED' } }),
    } as Response);

    await expect(probeBaiduRangePlayback('https://stream.example.com/video', controller.signal)).resolves.toBe(true);
    expect(fetchSpy).toHaveBeenCalledWith('https://stream.example.com/video', expect.objectContaining({
      headers: { Range: 'bytes=0-0' },
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
    }));
  });

  it('cancels body and returns false on non-403 status or network failure', async () => {
    const controller = new AbortController();
    const cancel = vi.fn(async () => undefined);
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({ status: 206, body: { cancel } } as unknown as Response)
      .mockRejectedValueOnce(new TypeError('network down'));

    await expect(probeBaiduRangePlayback('https://stream.example.com/video', controller.signal)).resolves.toBe(false);
    expect(cancel).toHaveBeenCalledTimes(1);
    await expect(probeBaiduRangePlayback('https://stream.example.com/video', controller.signal)).resolves.toBe(false);
  });
});
