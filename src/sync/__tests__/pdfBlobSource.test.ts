import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb, InkOSDB } from '../../db/inkDb';
import { useCollabStore } from '../../store/collabStore';
import { useTransferStore } from '../../store/transferStore';
import { CollabRoomClient, type CollabEvents } from '../collabClient';
import { InkPdfRangeTransport, openPdfSourceWithWaterfall } from '../pdfBlobSource';
import { bindRoomBlobCache, getRoomBlobCache } from '../roomBlobCache';
import { createSyncClient, SyncHttpError } from '../syncClient';
import { RANGE_STREAM_THRESHOLD } from '../transferConstants';

const config = { serverUrl: 'https://sync.example.test', authToken: 'test-session' };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

async function makePdf(length: number) {
  const bytes = new Uint8Array(length).fill(4);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const sha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return { bytes, sha256, options: { docId: 'paper', name: 'Paper.pdf', sha256 } };
}

function pdfServer(bytes: Uint8Array<ArrayBuffer>, { acceptRanges = true, headStatus = 200 } = {}) {
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    const headers = { 'Content-Length': String(bytes.length), 'Content-Type': 'application/pdf',
      ...(acceptRanges ? { 'Accept-Ranges': 'bytes' } : {}) };
    if (init?.method === 'HEAD') return new Response(null, { status: headStatus, headers });
    if (_url.includes('/url?')) return new Response(null, { status: 404 });
    return new Response(bytes, { headers });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('PDF byte ranges', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('fetches authenticated byte ranges, uses an inclusive HTTP end, and delivers the chunk to PDF.js', async () => {
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), {
      status: 206, headers: { 'Content-Range': 'bytes 7-9/10' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const client = createSyncClient(config);
    const onChunkLoaded = vi.fn();
    const transport = new InkPdfRangeTransport(10,
      async (begin, end, signal) => (await client.getBlobRange('hash', begin, end - 1, signal)).bytes, { onChunkLoaded });
    const listener = vi.fn();
    transport.transportReady(listener);
    transport.requestDataRange(7, 12);
    await vi.waitFor(() => expect(listener).toHaveBeenCalledExactlyOnceWith({
      type: 'range', begin: 7, chunk: new Uint8Array([1, 2, 3]),
    }));
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(`${config.serverUrl}/api/blobs/hash`, expect.objectContaining({
      headers: new Headers({ Authorization: 'Bearer test-session', Range: 'bytes=7-9' }),
    }));
    expect(onChunkLoaded).toHaveBeenCalledExactlyOnceWith(3);
  });

  it('falls back to the token endpoint without sending owner credentials or caching room PDFs', async () => {
    const shareHeaders = { 'X-InkOS-Share-Token': 'guest-test-link', 'X-InkOS-Share-Session': 'guest-test-session' };
    const edgeUrl = `${config.serverUrl}/api/blobs/shared-pdf`;
    const shareUrl = `${config.serverUrl}/api/share/guest-test-link/blobs/shared-pdf`;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === edgeUrl) return new Response(null, { status: 403 });
      if (init?.method === 'HEAD') return new Response(null, { headers: { 'Accept-Ranges': 'bytes', 'Content-Length': '10' } });
      if (url.includes('/url?')) return new Response(null, { status: 404 });
      return new Response(new Uint8Array([1, 2, 3]), { status: 206, headers: { 'Content-Range': 'bytes 7-9/10' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const source = await openPdfSourceWithWaterfall({ ...config, shareHeaders }, {
      docId: 'shared-paper', sha256: 'shared-pdf', name: 'Shared paper.pdf',
    });
    expect(source.mode).toBe('range');
    if (source.mode !== 'range') throw new Error('Expected a shared PDF range source');
    const listener = vi.fn();
    source.rangeTransport.transportReady(listener);
    source.rangeTransport.requestDataRange(7, 10);
    await vi.waitFor(() => expect(listener).toHaveBeenCalledExactlyOnceWith({ type: 'range', begin: 7, chunk: new Uint8Array([1, 2, 3]) }));
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([edgeUrl, shareUrl,
      edgeUrl + '/url?ttl=1800&purpose=pdf_range', shareUrl]);
    expect(fetchMock).toHaveBeenLastCalledWith(shareUrl, expect.objectContaining({
      referrerPolicy: 'no-referrer', credentials: 'omit', headers: new Headers({ ...shareHeaders, Range: 'bytes=7-9' }),
    }));
  });

  it('uses the share endpoint when an edge response does not advertise byte ranges', async () => {
    const shareHeaders = { 'X-InkOS-Share-Token': 'guest-test-link' };
    const fetchMock = vi.fn(async (url: string) => new Response(null, { headers: {
      'Content-Length': '100', ...(url.includes('/api/share/') ? { 'Accept-Ranges': 'bytes' } : {}),
    } }));
    vi.stubGlobal('fetch', fetchMock);
    const client = createSyncClient({ serverUrl: config.serverUrl, shareHeaders });
    await expect(client.headBlob('shared-pdf')).resolves.toMatchObject({ exists: true, acceptRanges: true });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `${config.serverUrl}/api/blobs/shared-pdf`, `${config.serverUrl}/api/share/guest-test-link/blobs/shared-pdf`,
    ]);
  });

  it('aborts in-flight requests and suppresses late chunks', async () => {
    const { promise, resolve } = deferred<Uint8Array>();
    const fetchRange = vi.fn((_begin: number, _end: number, _signal: AbortSignal) => promise);
    const transport = new InkPdfRangeTransport(10, fetchRange);
    const listener = vi.fn();
    transport.transportReady(listener);
    transport.requestDataRange(0, 5);
    transport.requestDataRange(5, 10);
    transport.abort();
    expect(fetchRange.mock.calls.every(([, , signal]) => signal.aborted)).toBe(true);
    await expect(transport.failure).resolves.toMatchObject({ message: '已关闭文档' });
    resolve(new Uint8Array(5));
    await promise;
    transport.requestDataRange(0, 5);
    expect(fetchRange).toHaveBeenCalledTimes(2);
    expect(listener).not.toHaveBeenCalled();
  });

  it('reports incomplete ranges so the caller can fall back', async () => {
    const onError = vi.fn();
    const transport = new InkPdfRangeTransport(10, async () => new Uint8Array(2), { onError });
    transport.requestDataRange(0, 5);
    const error = await transport.failure;
    expect(error).toEqual(new Error('Incomplete PDF byte range'));
    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
  });
});

describe('PDF source waterfall', () => {
  beforeEach(async () => {
    useTransferStore.getState().resetTransferStore();
    await inkDb.open();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await inkDb.delete();
  });

  it('returns local bytes without calling the server', async () => {
    const { bytes, sha256, options } = await makePdf(12);
    await inkDb.blobs.put({ sha256, blob: new Blob([bytes]) });
    const fetchMock = pdfServer(bytes);
    expect(await openPdfSourceWithWaterfall(config, options)).toEqual({ mode: 'bytes', channel: 'local', bytes });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('clears a zombie download error when opening a local PDF source', async () => {
    const { bytes, sha256, options } = await makePdf(12);
    await inkDb.blobs.put({ sha256, blob: new Blob([bytes]) });
    useTransferStore.getState().startTransfer({ id: 'zombie', sha256, name: options.name,
      direction: 'download', channel: 'direct', loadedBytes: 0, totalBytes: bytes.length });
    useTransferStore.getState().failTransfer('zombie', 'Failed to fetch');
    await expect(openPdfSourceWithWaterfall(config, options)).resolves.toMatchObject({ mode: 'bytes', channel: 'local' });
    expect(useTransferStore.getState().items.zombie).toBeUndefined();
  });

  it('opens cached PDF chunks as a range source when HEAD is offline', async () => {
    const { bytes, sha256, options } = await makePdf(RANGE_STREAM_THRESHOLD + 1);
    const chunkSize = 512 * 1024;
    for (let begin = 0; begin < bytes.length; begin += chunkSize) {
      await inkDb.blob_chunks.put({ sha256, chunkIndex: begin / chunkSize, totalLength: bytes.length,
        data: new Blob([bytes.slice(begin, Math.min(begin + chunkSize, bytes.length))]), cachedAt: Date.now(), lastAccessedAt: Date.now() });
    }
    useTransferStore.getState().startTransfer({ id: 'zombie-range', sha256, name: options.name,
      direction: 'download', channel: 'direct', loadedBytes: 0, totalBytes: bytes.length });
    useTransferStore.getState().failTransfer('zombie-range', 'Failed to fetch');
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    vi.stubGlobal('fetch', fetchMock);
    const source = await openPdfSourceWithWaterfall(config, options);
    expect(source.mode).toBe('range');
    if (source.mode !== 'range') throw new Error('Expected cached range source');
    const event = deferred<unknown>();
    source.rangeTransport.transportReady(event.resolve);
    source.rangeTransport.requestDataRange(0, bytes.length);
    expect(await event.promise).toMatchObject({ type: 'range', begin: 0 });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(useTransferStore.getState().items['zombie-range']).toBeUndefined();
  });

  it('passes PDF metadata to full downloads and seeds transfer totalBytes', async () => {
    const { bytes, sha256, options } = await makePdf(128);
    const fetchMock = pdfServer(bytes);
    await openPdfSourceWithWaterfall(config, options);
    expect(fetchMock.mock.calls.filter(([url]) => !url.includes('/url?'))).toHaveLength(2);
    expect(Object.values(useTransferStore.getState().items)).toContainEqual(expect.objectContaining({
      sha256, direction: 'download', totalBytes: bytes.length, status: 'done',
    }));
  });

  it('opens two viewers without starting any whole-file downloads', async () => {
    const { bytes, sha256, options } = await makePdf(RANGE_STREAM_THRESHOLD + 1);
    const fetchMock = pdfServer(bytes);
    const first = await openPdfSourceWithWaterfall(config, options);
    const second = await openPdfSourceWithWaterfall(config, { ...options, docId: 'second-paper' });
    if (first.mode !== 'range' || second.mode !== 'range') throw new Error('Expected PDF range sources');
    expect(first.rangeTransport).toBeInstanceOf(InkPdfRangeTransport);
    expect(first.totalLength).toBe(bytes.length);
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['HEAD', 'HEAD']);
    expect(await inkDb.blobs.get(sha256)).toBeUndefined();
    expect(Object.values(useTransferStore.getState().items)).toEqual([]);
  });

  it('silently swaps signed links at exactly five minutes remaining, including across forks', async () => {
    const { bytes, options } = await makePdf(2 * RANGE_STREAM_THRESHOLD);
    const now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const urls: string[] = [];
    let issued = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'HEAD') return new Response(null, { headers: {
        'Accept-Ranges': 'bytes', 'Content-Length': String(bytes.length),
      } });
      if (url.includes('/url?')) {
        expect(url).toContain('ttl=1800&purpose=pdf_range');
        return Response.json({ direct: true, supports_range: true, size: bytes.length,
          url: 'https://files.example.test/' + ++issued, expires_at: Date.now() / 1000 + 1800 });
      }
      urls.push(url);
      const range = new Headers(init?.headers).get('Range')!;
      const [start, end] = range.slice(6).split('-').map(Number);
      return new Response(bytes.slice(start, end + 1), { status: 206,
        headers: { 'Content-Range': 'bytes ' + start + '-' + end + '/' + bytes.length } });
    }));
    const source = await openPdfSourceWithWaterfall(config, options);
    if (source.mode !== 'range') throw new Error('Expected range source');
    async function read(transport: InkPdfRangeTransport, offset: number) {
      const event = deferred<unknown>();
      transport.transportReady(event.resolve);
      transport.requestDataRange(offset, offset + 1);
      expect(await Promise.race([event.promise, transport.failure])).toMatchObject({ type: 'range', begin: offset });
    }
    await read(source.rangeTransport, 0);
    clock.mockReturnValue(now + 1_499_999);
    await read(source.rangeTransport.fork(), 524288);
    clock.mockReturnValue(now + 1_500_000);
    await read(source.rangeTransport.fork(), 1048576);
    expect(urls).toEqual(['https://files.example.test/1', 'https://files.example.test/1', 'https://files.example.test/2']);
  });

  it.each([
    { length: RANGE_STREAM_THRESHOLD + 1, acceptRanges: false, headStatus: 200 },
    { length: RANGE_STREAM_THRESHOLD, acceptRanges: true, headStatus: 200 },
    { length: RANGE_STREAM_THRESHOLD + 1, acceptRanges: true, headStatus: 405 },
  ])('downloads full bytes for unsupported or unnecessary ranges ($length $acceptRanges $headStatus)',
    async ({ length, acceptRanges, headStatus }) => {
      const { bytes, options } = await makePdf(length);
      const fetchMock = pdfServer(bytes, { acceptRanges, headStatus });
      const source = await openPdfSourceWithWaterfall(config, options);
      expect(source).toEqual({ mode: 'bytes', channel: 'direct', bytes });
      expect(fetchMock.mock.calls.filter(([url]) => !url.includes('/url?')))
        .toHaveLength(headStatus === 405 ? 3 : 2);
    });

  it('propagates a HEAD 401 for the existing reauthentication flow', async () => {
    const { bytes, options } = await makePdf(8);
    const fetchMock = pdfServer(bytes, { headStatus: 401 });
    await expect(openPdfSourceWithWaterfall(config, options)).rejects.toMatchObject({
      name: SyncHttpError.name, status: 401,
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('keeps corrupt fallback bytes out of IndexedDB', async () => {
    const { bytes, sha256, options } = await makePdf(RANGE_STREAM_THRESHOLD + 1);
    bytes[0] = 255;
    pdfServer(bytes);
    const source = await openPdfSourceWithWaterfall(config, options);
    if (source.mode !== 'range') throw new Error('Expected PDF range source');
    await expect(source.fallbackDownload()).rejects.toThrow('文件校验失败');
    expect(await inkDb.blobs.get(sha256)).toBeUndefined();
  });
});

describe('PDF source in a share room', () => {
  const workspaceId = 'shared-workspace';
  const shareHeaders = { 'X-InkOS-Share-Token': 'guest-test-link', 'X-InkOS-Share-Session': 'guest-test-session' };
  const shared = { serverUrl: config.serverUrl, shareHeaders };
  let db: InkOSDB;
  let stop: (() => void) | undefined;
  let client: CollabRoomClient;

  class RoomSocket {
    static OPEN = 1;
    static current: RoomSocket;
    readyState = RoomSocket.OPEN;
    onmessage?: (event: { data: string }) => void;
    readonly send = vi.fn();
    constructor() { RoomSocket.current = this; }
    close() { this.readyState = 3; }
    receive(message: CollabEvents[keyof CollabEvents]) { this.onmessage?.({ data: JSON.stringify(message) }); }
  }

  async function bind(sha256: string) {
    vi.stubGlobal('WebSocket', RoomSocket);
    db = new InkOSDB('PdfRoomWaterfall');
    await db.open();
    useCollabStore.setState({ mode: 'guest', workspaceId, serverUrl: shared.serverUrl,
      shareToken: shareHeaders['X-InkOS-Share-Token'], shareSessionToken: shareHeaders['X-InkOS-Share-Session'] });
    client = new CollabRoomClient({ mode: 'guest', serverUrl: shared.serverUrl, nickname: 'Guest',
      token: shareHeaders['X-InkOS-Share-Token'], sessionToken: shareHeaders['X-InkOS-Share-Session'] });
    stop = bindRoomBlobCache(client, { db, workspaceId, listAllowedBlobHashes: async () => new Set([sha256]) });
    client.connect();
    RoomSocket.current.receive({
      type: 'welcome', workspaceId, shareId: 'share', clientId: 'guest', nickname: 'Guest', role: 'guest',
      color: '#3b82f6', permission: 'view', allowMathOcr: false, expiresAt: null, participants: [], blobHashes: [sha256],
    });
  }

  afterEach(async () => {
    stop?.();
    client?.disconnect();
    await db?.delete();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    useCollabStore.setState(useCollabStore.getInitialState(), true);
    useTransferStore.getState().resetTransferStore();
  });

  it('uses the scoped guest cache without issuing any HTTP requests', async () => {
    const { bytes, sha256, options } = await makePdf(12);
    await bind(sha256);
    await db.blobs.put({ sha256, blob: new Blob([bytes]) });
    const fetchMock = pdfServer(bytes);
    const request = { ...options, workspaceId };
    await expect(openPdfSourceWithWaterfall(shared, request)).resolves.toEqual({ mode: 'bytes', channel: 'local', bytes });
    expect(useCollabStore.getState().lastBlobSource).toMatchObject({ channel: 'local', sha256 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('isolates the guest cache by workspace and hash and stops using it on room exit', async () => {
    const { bytes, sha256, options } = await makePdf(12);
    await bind(sha256);
    const blob = new Blob([bytes]);
    expect(await getRoomBlobCache(sha256, options.docId, 'other-workspace')).toBeUndefined();
    const otherHash = 'b'.repeat(64);
    const unrelated = await getRoomBlobCache(otherHash, options.docId, workspaceId);
    await unrelated!.write(blob);
    expect(await db.blobs.get(otherHash)).toBeUndefined();
    const cache = await getRoomBlobCache(sha256, options.docId, workspaceId);
    await cache!.write(blob);
    expect(await cache!.read()).toBeDefined();
    stop!();
    expect(cache!.signal.aborted).toBe(true);
    expect(await cache!.read()).toBeUndefined();
    expect(await getRoomBlobCache(sha256, options.docId, workspaceId)).toBeUndefined();
  });

  it('streams through the edge range route and caches only after a verified explicit download', async () => {
    const { bytes, sha256, options } = await makePdf(10);
    await bind(sha256);
    const headers = { 'Content-Length': String(bytes.length), 'Content-Type': 'application/pdf', 'Accept-Ranges': 'bytes' };
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'HEAD') return new Response(null, { headers });
      if (_url.includes('/url?')) return new Response(null, { status: 404 });
      if (new Headers(init?.headers).has('Range')) {
        return new Response(bytes, { status: 206, headers: { 'Content-Range': 'bytes 0-9/10' } });
      }
      return new Response(bytes, { headers });
    });
    vi.stubGlobal('fetch', fetchMock);

    const source = await openPdfSourceWithWaterfall(shared, { ...options, workspaceId });
    if (source.mode !== 'range') throw new Error('Expected a range source');
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['HEAD']);
    expect(useCollabStore.getState().lastBlobSource).toMatchObject({ channel: 'range', sha256 });
    const listener = vi.fn();
    source.rangeTransport.transportReady(listener);
    source.rangeTransport.requestDataRange(7, 10);
    await vi.waitFor(() => expect(listener).toHaveBeenCalledWith({ type: 'range', begin: 7, chunk: bytes.slice(7) }));
    expect(fetchMock).toHaveBeenLastCalledWith(`${config.serverUrl}/api/blobs/${sha256}`, expect.objectContaining({
      headers: new Headers({ ...shareHeaders, Range: 'bytes=0-9' }),
    }));
    expect(await db.blobs.get(sha256)).toBeUndefined();

    expect(await db.blob_chunks.count()).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await source.fallbackDownload();
    expect(new Uint8Array(await (await db.blobs.get(sha256))!.blob.arrayBuffer())).toEqual(bytes);
    await inkDb.open();
    expect(await inkDb.blobs.get(sha256)).toBeUndefined();
    inkDb.close();
    const calls = fetchMock.mock.calls.length;
    await expect(source.fallbackDownload()).resolves.toEqual(bytes);
    expect(fetchMock).toHaveBeenCalledTimes(calls);
  });
});
