import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVideoRangeSource } from '../videoRangeSource';

const get = vi.hoisted(() => vi.fn());
vi.mock('../../db/inkDb', () => ({ inkDb: { blobs: { get } } }));
vi.mock('../../sync/workspaceSync', () => ({ assertWorkspaceSyncAccount: vi.fn() }));

const sha256 = '8'.repeat(64);
const sync = { serverUrl: 'https://sync.example.test', authToken: 'owner' };
const url = 'https://media.example.test/lesson.mp4';
const signed = (suffix: string) => Response.json({
  direct: true, url: url + suffix, size: 2048, supports_range: true, expires_at: Date.now() / 1000 + 100,
});

describe('video playback sources', () => {
  beforeEach(() => {
    get.mockReset();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('prefers a cached blob offline and releases the object URL exactly once', async () => {
    const blob = new Blob(['cached'], { type: 'video/mp4' });
    get.mockResolvedValue({ sha256, blob });
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:local');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', vi.fn());
    const onUrl = vi.fn();
    const source = createVideoRangeSource(sha256, sync, onUrl);
    await source.ready;
    expect(get).toHaveBeenCalledWith(sha256);
    expect(create).toHaveBeenCalledWith(blob);
    expect(onUrl).toHaveBeenCalledWith('blob:local');
    expect(fetch).not.toHaveBeenCalled();
    source.dispose();
    source.dispose();
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:local');
  });

  it('resolves a signed Range URL for the media element and renews before expiry without reloading unchanged URLs', async () => {
    const server = vi.fn().mockImplementationOnce(() => signed('?first'))
      .mockImplementationOnce(() => signed('?first')).mockImplementationOnce(() => signed('?next'));
    vi.stubGlobal('fetch', server);
    const onUrl = vi.fn();
    const source = createVideoRangeSource(sha256, sync, onUrl);
    await source.ready;
    const firstExpiry = source.expiresAt!;
    expect(server.mock.calls[0][0]).toBe(sync.serverUrl + '/api/blobs/' + sha256 + '/url?ttl=1800&purpose=export');
    expect(server.mock.calls[0][1].headers.get('Authorization')).toBe('Bearer owner');
    expect(onUrl).toHaveBeenCalledWith(url + '?first');
    await vi.advanceTimersByTimeAsync(80_000);
    expect(Date.now()).toBeLessThan(firstExpiry);
    expect(source.expiresAt).toBeGreaterThan(firstExpiry);
    expect(onUrl).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(80_000);
    expect(onUrl).toHaveBeenLastCalledWith(url + '?next');
    source.dispose();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(server).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('restores the workspace MIME type on generic backup blobs without changing the bytes', async () => {
    get.mockResolvedValue({ sha256, blob: new Blob(['cached'], { type: 'application/octet-stream' }) });
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:local');
    const source = createVideoRangeSource(sha256, undefined, vi.fn(), 'video/webm');
    await source.ready;
    const restored = create.mock.calls[0][0] as Blob;
    expect(restored.type).toBe('video/webm');
    expect(await restored.text()).toBe('cached');
    source.dispose();
  });

  it('retries a failed renewal in the background and cancels an in-flight request on dispose', async () => {
    const server = vi.fn().mockImplementationOnce(() => signed('?first'))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockImplementationOnce((_url, init) => new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
      }));
    vi.stubGlobal('fetch', server);
    const onUrl = vi.fn();
    const source = createVideoRangeSource(sha256, sync, onUrl);
    await source.ready;
    await vi.advanceTimersByTimeAsync(90_000);
    expect(server).toHaveBeenCalledTimes(3);
    expect(onUrl).toHaveBeenCalledExactlyOnceWith(url + '?first');
    source.dispose();
    expect(server.mock.calls[2][1].signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(100_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not publish a source if disposed during the local lookup', async () => {
    get.mockResolvedValue({ sha256, blob: new Blob(['cached']) });
    const onUrl = vi.fn();
    const source = createVideoRangeSource(sha256, undefined, onUrl);
    source.dispose();
    await expect(source.ready).rejects.toMatchObject({ name: 'AbortError' });
    expect(onUrl).not.toHaveBeenCalled();
  });
});
