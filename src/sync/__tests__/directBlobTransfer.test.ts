import { afterEach, describe, expect, it, vi } from 'vitest';
import { useTransferStore } from '../../store/transferStore';
import { uploadBlobSmart } from '../smartBlobUpload';
import { createSyncClient } from '../syncClient';

const config = { serverUrl: 'https://sync.example.test', authToken: 'owner' };
const sha256 = '1'.repeat(64);
const endpoint = `${config.serverUrl}/api/blobs/${sha256}`;
const url = 'https://storage.example.test/staged';
const blob = new Blob(['abc'], { type: 'application/pdf' });
const checksum = 'kAFQmDzST7DWlj99KOF/cg==';
const single = {
  already_exists: false, direct: true, mode: 'single', session_id: 'session', url, method: 'PUT',
  required_headers: { 'Content-Type': blob.type, 'Content-Length': '3', 'Content-MD5': checksum,
    'x-oss-forbid-overwrite': 'true', 'x-amz-meta-sha256': sha256 },
};
const download = () => ({
  url, direct: true, size: 3, supports_range: true, expires_at: Date.now() / 1000 + 1800,
});
const missing = () => new Response(null, { status: 404 });
const success = () => Response.json({ status: 'ok', sha256, stored: true });
const partial = (index: number) => new Response(new Uint8Array([index]), {
  status: 206, headers: { 'Content-Range': `bytes ${index}-${index}/3` },
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  useTransferStore.getState().resetTransferStore();
});

describe('signed upload', () => {
  it('presigns with a base64 MD5, sends only storage headers, then commits the upload session', async () => {
    const server = vi.fn().mockResolvedValueOnce(missing()).mockResolvedValueOnce(Response.json(single))
      .mockResolvedValueOnce(new Response(null, { status: 204 })).mockResolvedValueOnce(success());
    vi.stubGlobal('fetch', server);
    const onProgress = vi.fn();
    await expect(uploadBlobSmart(config, { sha256, blob, onProgress }))
      .resolves.toEqual({ deduplicated: false, chunked: false });
    expect(server.mock.calls.map(([path, init]) => [path, init.method])).toEqual([
      [endpoint, 'HEAD'], [`${endpoint}/presign-upload`, 'POST'], [url, 'PUT'], [`${endpoint}/commit`, 'POST'],
    ]);
    const [, [, presign], [, put], [, commit]] = server.mock.calls;
    expect(JSON.parse(presign.body)).toEqual({ size: 3, content_type: blob.type, content_md5: checksum,
      multipart_threshold: 16 * 1024 * 1024 });
    expect(presign.headers.get('Authorization')).toBe('Bearer owner');
    expect(put.body).toBe(blob);
    expect(put.credentials).toBe('omit');
    expect(put.headers.get('Content-MD5')).toBe(checksum);
    expect(put.headers.get('x-oss-forbid-overwrite')).toBe('true');
    expect(put.headers.get('x-amz-meta-sha256')).toBe(sha256);
    expect(put.headers.get('Content-Type')).toBe(blob.type);
    expect(put.headers.has('Authorization')).toBe(false);
    expect(JSON.parse(commit.body)).toEqual({ session_id: 'session', size: 3 });
    expect(commit.headers.get('Authorization')).toBe('Bearer owner');
    expect(onProgress).toHaveBeenLastCalledWith(3, 3);
  });

  it('uses the server part boundaries and commits the quoted ETags in order', async () => {
    const plan = { ...single, mode: 'multipart', upload_id: 'provider', part_size: 2, parts: [
      { part_number: 1, url: url + '/1', required_headers: { 'Content-Length': '2' } },
      { part_number: 2, url: url + '/2', required_headers: { 'Content-Length': '1' } },
    ] };
    const server = vi.fn().mockResolvedValueOnce(missing()).mockResolvedValueOnce(Response.json(plan))
      .mockResolvedValueOnce(new Response(null, { headers: { ETag: '"first"' } }))
      .mockResolvedValueOnce(new Response(null, { headers: { ETag: '"second"' } }))
      .mockResolvedValueOnce(success());
    vi.stubGlobal('fetch', server);
    await expect(uploadBlobSmart(config, { sha256, blob })).resolves.toMatchObject({ chunked: true });
    const puts = server.mock.calls.slice(2, 4);
    expect(await Promise.all(puts.map(([, init]) => init.body.text()))).toEqual(['ab', 'c']);
    expect(puts.map(([, init]) => init.headers.get('Content-MD5'))).toEqual(['GH70Q2Ei0cwvQNwrkvDroA==', 'SooI8J03tzeVZJA4QItfMw==']);
    expect(JSON.parse(server.mock.calls[4][1].body)).toEqual({
      session_id: 'session', size: 3, upload_id: 'provider',
      parts: [{ part_number: 1, etag: '"first"' }, { part_number: 2, etag: '"second"' }],
    });
  });

  it.each([404, 405, 501, 'proxy'] as const)('falls back to the authenticated proxy for %s', async (status) => {
    const plan = status === 'proxy' ? Response.json({ mode: 'proxy', direct: false }) : new Response(null, { status });
    const server = vi.fn().mockResolvedValueOnce(missing()).mockResolvedValueOnce(plan).mockResolvedValueOnce(success());
    vi.stubGlobal('fetch', server);
    await uploadBlobSmart(config, { sha256, blob });
    expect(server).toHaveBeenCalledTimes(3);
    expect(server.mock.calls[2]).toEqual([endpoint, expect.objectContaining({ method: 'PUT', body: blob })]);
    expect(server.mock.calls[2][1].headers.get('Authorization')).toBe('Bearer owner');
  });

  it('honors a deduplication race discovered during presign', async () => {
    const server = vi.fn().mockResolvedValueOnce(missing()).mockResolvedValueOnce(Response.json({ already_exists: true }));
    vi.stubGlobal('fetch', server);
    await expect(uploadBlobSmart(config, { sha256, blob })).resolves.toMatchObject({ deduplicated: true });
    expect(server).toHaveBeenCalledTimes(2);
  });

  it('surfaces an object verification failure at commit', async () => {
    const server = vi.fn().mockResolvedValueOnce(missing()).mockResolvedValueOnce(Response.json(single))
      .mockResolvedValueOnce(new Response()).mockResolvedValueOnce(new Response(null, { status: 409 }));
    vi.stubGlobal('fetch', server);
    await expect(uploadBlobSmart(config, { sha256, blob })).rejects.toMatchObject({ status: 409 });
    expect(server).toHaveBeenCalledTimes(4);
  });
});

describe('signed download', () => {
  it('uses export URLs for complete downloads and strips owner credentials', async () => {
    const server = vi.fn().mockResolvedValueOnce(Response.json(download())).mockResolvedValueOnce(new Response(blob));
    vi.stubGlobal('fetch', server);
    expect(await (await createSyncClient(config).downloadBlob(sha256)).text()).toBe('abc');
    expect(server.mock.calls[0][0]).toBe(`${endpoint}/url?ttl=1800&purpose=export`);
    expect(server.mock.calls[1][0]).toBe(url);
    expect(new Headers(server.mock.calls[1][1].headers).has('Authorization')).toBe(false);
  });

  it('coalesces concurrent renewals at exactly five minutes and keeps share credentials on the API', async () => {
    vi.useFakeTimers();
    const plan = download();
    const server = vi.fn().mockResolvedValueOnce(Response.json(plan)).mockResolvedValueOnce(partial(0))
      .mockResolvedValueOnce(partial(1)).mockResolvedValueOnce(Response.json({ ...plan, url: url + '/new', expires_at: plan.expires_at + 1500 }))
      .mockResolvedValueOnce(partial(1)).mockResolvedValueOnce(partial(2));
    vi.stubGlobal('fetch', server);
    const read = createSyncClient({ ...config, shareHeaders: { 'X-InkOS-Share-Token': 'guest' } })
      .createBlobRangeReader(sha256, 'thumbnail', 3);
    await read(0, 1);
    vi.setSystemTime(plan.expires_at * 1000 - 300_001);
    await read(1, 2);
    vi.setSystemTime(plan.expires_at * 1000 - 300_000);
    await Promise.all([read(1, 2), read(2, 3)]);
    const meta = `${endpoint}/url?ttl=1800&purpose=thumbnail`;
    expect(server.mock.calls.map(([path]) => path)).toEqual([meta, url, url, meta, url + '/new', url + '/new']);
    expect(server.mock.calls[0][1].headers.get('X-InkOS-Share-Token')).toBe('guest');
    expect([...new Headers(server.mock.calls[1][1].headers)]).toEqual([['range', 'bytes=0-0']]);
  });

  it.each([404, 405, 501, 'proxy'] as const)('reuses proxy mode for later reads after %s', async (status) => {
    const plan = status === 'proxy' ? Response.json({ direct: false, url: endpoint }) : new Response(null, { status });
    const server = vi.fn().mockResolvedValueOnce(plan).mockResolvedValueOnce(partial(0)).mockResolvedValueOnce(partial(1));
    vi.stubGlobal('fetch', server);
    const read = createSyncClient(config).createBlobRangeReader(sha256);
    await read(0, 1);
    await read(1, 2);
    expect(server.mock.calls.map(([path]) => path)).toEqual([`${endpoint}/url?ttl=1800&purpose=pdf_range`, endpoint, endpoint]);
    expect(server.mock.calls[2][1].headers.get('Range')).toBe('bytes=1-1');
  });

  it('recovers a rejected signed read through the proxy and retries signing on the next read', async () => {
    const server = vi.fn().mockResolvedValueOnce(Response.json(download())).mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(partial(0)).mockResolvedValueOnce(Response.json(download())).mockResolvedValueOnce(partial(1));
    vi.stubGlobal('fetch', server);
    const read = createSyncClient(config).createBlobRangeReader(sha256);
    expect(await read(0, 1)).toEqual(new Uint8Array([0]));
    expect(await read(1, 2)).toEqual(new Uint8Array([1]));
    expect(server.mock.calls[2][0]).toBe(endpoint);
    expect(server.mock.calls[4][0]).toBe(url);
  });
});
