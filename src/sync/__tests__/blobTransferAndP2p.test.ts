import { afterEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { formatTransferBytes, formatTransferSpeed, hasActiveUploads, selectActiveUploadForWorkspace,
  useTransferStore } from '../../store/transferStore';
import { CHUNKED_UPLOAD_THRESHOLD, UPLOAD_CHUNK_SIZE, uploadBlobSmart } from '../blobTransfer';

const config = { serverUrl: 'https://sync.example.test', authToken: 'test-token' };
const sha256 = 'a'.repeat(64);
const blobPath = `/api/blobs/${sha256}`;
const proxyPlan = () => Response.json({ already_exists: false, mode: 'proxy', direct: false });
const latestTransfer = () => Object.values(useTransferStore.getState().items).at(-1);

function mockXhr(timesOut = false) {
  const requests: TestXhr[] = [];
  class TestXhr {
    method = '';
    url = '';
    headers = new Headers();
    upload = { onprogress: undefined as ((event: { loaded: number }) => void) | undefined };
    status = 200;
    responseText = '{}';
    onload?: () => void;
    ontimeout?: () => void;
    body?: Blob;

    open(method: string, url: string) { Object.assign(this, { method, url }); }
    setRequestHeader(name: string, value: string) { this.headers.set(name, value); }
    send(body: Blob) {
      this.body = body;
      requests.push(this);
      if (timesOut) {
        this.ontimeout?.();
        return;
      }
      this.upload.onprogress?.({ loaded: Math.floor(body.size / 2) });
      this.onload?.();
    }
  }
  vi.stubGlobal('XMLHttpRequest', vi.fn(TestXhr));
  return requests;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useTransferStore.getState().resetTransferStore();
});

describe('smart blob uploads', () => {
  it('deduplicates a blob with one HEAD and no upload calls', async () => {
    const blob = new Blob(['data']);
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, {
      headers: { 'Content-Length': '4', ETag: `"${sha256}"` },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const xhrRequests = mockXhr();

    await expect(uploadBlobSmart(config, { sha256, blob })).resolves.toEqual({ deduplicated: true, chunked: false });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(`${config.serverUrl}${blobPath}`,
      expect.objectContaining({ method: 'HEAD' }));
    expect(xhrRequests).toHaveLength(0);
    expect(latestTransfer()).toMatchObject({ sha256, status: 'done', loadedBytes: 4, totalBytes: 4 });
  });

  it('credits resumed chunks up front and reports XHR progress on the remaining chunks', async () => {
    const total = CHUNKED_UPLOAD_THRESHOLD + 16;
    const blob = new Blob([new Uint8Array(total)], { type: 'application/pdf' });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(proxyPlan())
      .mockResolvedValueOnce(Response.json({ status: 'uploading', uploadId: 'resume', chunkSize: UPLOAD_CHUNK_SIZE, uploadedChunks: [1] }))
      .mockResolvedValueOnce(Response.json({ sha256, stored: true, size: total }));
    vi.stubGlobal('fetch', fetchMock);
    const xhrRequests = mockXhr();
    const onProgress = vi.fn((loaded: number) => expect(latestTransfer()).toMatchObject({ loadedBytes: loaded, channel: 'edge' }));

    await expect(uploadBlobSmart(config, { sha256, blob, documentId: 'doc', workspaceId: 'workspace', onProgress }))
      .resolves.toEqual({ deduplicated: false, chunked: true });
    const [, , init, complete] = fetchMock.mock.calls;
    expect(init[0]).toBe(`${config.serverUrl}/api/blobs/uploads`);
    expect(init[1].method).toBe('POST');
    expect(JSON.parse(init[1].body)).toEqual({ sha256, totalSize: total, chunkSize: UPLOAD_CHUNK_SIZE, contentType: 'application/pdf' });
    expect(complete[0]).toBe(`${config.serverUrl}/api/blobs/uploads/resume/complete`);
    expect(complete[1].method).toBe('POST');
    expect(xhrRequests.map(({ url, body }) => [url.replace(config.serverUrl, ''), body?.size])).toEqual([
      ['/api/blobs/uploads/resume/chunks/0', UPLOAD_CHUNK_SIZE], ['/api/blobs/uploads/resume/chunks/2', 16],
    ]);
    expect(onProgress.mock.calls).toEqual([
      [UPLOAD_CHUNK_SIZE, total], [UPLOAD_CHUNK_SIZE * 1.5, total], [CHUNKED_UPLOAD_THRESHOLD, total],
      [total - 8, total], [total, total],
    ]);
    expect(latestTransfer()).toMatchObject({ status: 'done', documentId: 'doc', workspaceId: 'workspace' });
  });

  it('resumes a 40%-interrupted chunked upload without resending present chunks and completes with matching sha256', async () => {
    const chunkSize = UPLOAD_CHUNK_SIZE;
    const total = chunkSize * 5;
    const blob = new Blob([new Uint8Array(total)], { type: 'application/pdf' });
    // 前 2/5（40%）已落服务端，断线重连后只续传剩余 3 块。
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(proxyPlan())
      .mockResolvedValueOnce(Response.json({ status: 'uploading', uploadId: 'resume-40', chunkSize, uploadedChunks: [0, 1] }))
      .mockResolvedValueOnce(Response.json({ sha256, stored: true, size: total }));
    vi.stubGlobal('fetch', fetchMock);
    const xhrRequests = mockXhr();

    await expect(uploadBlobSmart(config, { sha256, blob, documentId: 'doc', workspaceId: 'workspace' }))
      .resolves.toEqual({ deduplicated: false, chunked: true });

    const [head, , init, complete] = fetchMock.mock.calls;
    expect(head[1].method).toBe('HEAD');
    expect(init[0]).toBe(`${config.serverUrl}/api/blobs/uploads`);
    expect(complete[0]).toBe(`${config.serverUrl}/api/blobs/uploads/resume-40/complete`);
    expect(complete[1].method).toBe('POST');
    // 仅续传缺失块 2、3、4，已存在的 0、1 不重发。
    expect(xhrRequests.map(({ url }) => url.replace(config.serverUrl, ''))).toEqual([
      '/api/blobs/uploads/resume-40/chunks/2',
      '/api/blobs/uploads/resume-40/chunks/3',
      '/api/blobs/uploads/resume-40/chunks/4',
    ]);
    expect(xhrRequests.every(({ body }) => body instanceof Blob)).toBe(true);
    expect(latestTransfer()).toMatchObject({ status: 'done', loadedBytes: total, totalBytes: total, sha256 });
  });

  it('uses direct XHR with bearer authorization and byte progress at the chunk threshold', async () => {
    const total = CHUNKED_UPLOAD_THRESHOLD;
    const blob = new Blob([new Uint8Array(total)]);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ fallback: true })));
    const xhrRequests = mockXhr();
    const onProgress = vi.fn((loaded: number) => expect(latestTransfer()).toMatchObject({ loadedBytes: loaded, channel: 'direct' }));

    await expect(uploadBlobSmart(config, { sha256, blob, onProgress })).resolves.toEqual({ deduplicated: false, chunked: false });
    expect(xhrRequests).toHaveLength(1);
    expect(xhrRequests[0]).toMatchObject({ url: `${config.serverUrl}${blobPath}`, method: 'PUT', body: blob });
    expect(xhrRequests[0].headers.get('Authorization')).toBe('Bearer test-token');
    expect(onProgress.mock.calls).toEqual([[total / 2, total], [total, total]]);
    expect(latestTransfer()).toMatchObject({ status: 'done', channel: 'direct' });
  });

  it('falls back to fetch and reads a fresh local blob only when retrying a failed upload', async () => {
    const blob = new Blob([new Uint8Array(CHUNKED_UPLOAD_THRESHOLD + 1)]);
    const cachedBlob = new Blob(['replacement']);
    const getLocalBlob = vi.spyOn(inkDb.blobs, 'get').mockResolvedValue({ sha256, blob: cachedBlob });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 405 }))
      .mockResolvedValueOnce(proxyPlan())
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(proxyPlan())
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const xhr = class {};
    vi.stubGlobal('XMLHttpRequest', xhr);

    await expect(uploadBlobSmart(config, { sha256, blob })).rejects.toMatchObject({ status: 500 });
    expect(latestTransfer()).toMatchObject({ status: 'error', channel: 'direct' });
    expect(fetchMock.mock.calls[3]).toEqual([`${config.serverUrl}${blobPath}`, expect.objectContaining({ method: 'PUT', body: blob })]);
    expect(getLocalBlob).not.toHaveBeenCalled();
    const failed = latestTransfer();
    expect(failed?.retry).toBeTypeOf('function');
    await failed?.retry?.();
    expect(getLocalBlob).toHaveBeenCalledExactlyOnceWith(sha256);
    expect(fetchMock.mock.calls[6][1].body).toBe(cachedBlob);
    expect(Object.keys(useTransferStore.getState().items)).toEqual([failed?.id]);
    expect(latestTransfer()).toMatchObject({ status: 'done', totalBytes: cachedBlob.size, retry: undefined });
  });

  it('reports a missing local cache without attempting another HTTP request', async () => {
    const getLocalBlob = vi.spyOn(inkDb.blobs, 'get').mockResolvedValue(undefined);
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(uploadBlobSmart(config, { sha256, blob: new Blob(['data']) })).rejects.toMatchObject({ status: 500 });
    const error = '本地未找到该文献缓存，请重新导入';
    await expect(latestTransfer()?.retry?.()).rejects.toThrow(error);
    expect(getLocalBlob).toHaveBeenCalledExactlyOnceWith(sha256);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(latestTransfer()).toMatchObject({ status: 'error', error });
  });

  it.each([
    { status: 409, stage: 'chunk' }, { status: 404, stage: 'chunk' },
    { status: 409, stage: 'commit' }, { status: 404, stage: 'commit' },
  ])('deduplicates HTTP $status during $stage when one HEAD confirms the blob', async ({ status, stage }) => {
    const size = CHUNKED_UPLOAD_THRESHOLD + 1;
    const blob = new Blob([new Uint8Array(size)]);
    const uploadedChunks = stage === 'chunk' ? [] : [0];
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(proxyPlan())
      .mockResolvedValueOnce(Response.json({ status: 'uploading', uploadId: 'shared', chunkSize: size, uploadedChunks }))
      .mockResolvedValueOnce(new Response(null, { status }))
      .mockResolvedValueOnce(new Response(null, { status: 200, headers: { ETag: sha256 } }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(uploadBlobSmart(config, { sha256, blob })).resolves.toEqual({ deduplicated: true, chunked: false });
    const sessionPath = stage === 'chunk' ? 'chunks/0' : 'complete';
    expect(fetchMock.mock.calls.map(([url, init]) => [url.replace(config.serverUrl, ''), init.method])).toEqual([
      [blobPath, 'HEAD'], [`${blobPath}/presign-upload`, 'POST'], ['/api/blobs/uploads', 'POST'],
      [`/api/blobs/uploads/shared/${sessionPath}`, stage === 'chunk' ? 'PUT' : 'POST'], [blobPath, 'HEAD'],
    ]);
    expect(latestTransfer()).toMatchObject({ status: 'done', loadedBytes: size, retry: undefined });
  });

  it('serializes same-hash uploads and checks the remote blob while holding the cross-tab lock', async () => {
    const blob = new Blob(['data']);
    let finishUpload!: (response: Response) => void;
    const pendingUpload = new Promise<Response>((resolve) => { finishUpload = resolve; });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(proxyPlan())
      .mockReturnValueOnce(pendingUpload)
      .mockResolvedValueOnce(new Response(null, { status: 200, headers: { ETag: sha256 } }));
    const request = vi.fn(async (_name: string, _options: LockOptions, run: () => Promise<unknown>) => run());
    vi.stubGlobal('navigator', { locks: { request } });
    vi.stubGlobal('fetch', fetchMock);

    const first = uploadBlobSmart(config, { sha256, blob });
    const second = uploadBlobSmart(config, { sha256, blob });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(request).toHaveBeenCalledExactlyOnceWith(`inkos-blob-upload:${sha256}`, expect.any(Object), expect.any(Function));
    finishUpload(new Response(null, { status: 204 }));

    await expect(Promise.all([first, second])).resolves.toEqual([
      { deduplicated: false, chunked: false }, { deduplicated: true, chunked: false },
    ]);
    expect(fetchMock.mock.calls.map(([, init]) => init.method)).toEqual(['HEAD', 'POST', 'PUT', 'HEAD']);
    expect(request).toHaveBeenCalledTimes(2);
    expect(Object.values(useTransferStore.getState().items)).toHaveLength(1);
  });

  it('surfaces the localized reason for an upload preflight timeout', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn((_url: string, { signal }: RequestInit) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('signal is aborted without reason', 'AbortError')), { once: true });
    })));
    const error = '请求超时，请检查网络连接后重试';
    const result = uploadBlobSmart(config, { sha256, blob: new Blob(['data']) });
    const rejected = expect(result).rejects.toThrow(error);
    await vi.advanceTimersByTimeAsync(15_000);
    await rejected;
    expect(latestTransfer()).toMatchObject({ status: 'error', error });
  });

  it('surfaces a localized error when an XHR upload times out', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 404 })));
    mockXhr(true);
    const error = '上传超时，请检查网络连接后重试';

    await expect(uploadBlobSmart(config, { sha256, blob: new Blob(['data']) })).rejects.toThrow(error);
    expect(latestTransfer()).toMatchObject({ status: 'error', error });
  });
});

it('smooths speed, selects pending workspace uploads and clears finished transfers', () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(0);
  const store = useTransferStore.getState();
  const base = { loadedBytes: 0, totalBytes: 2000, direction: 'upload', channel: 'edge' } as const;
  store.startTransfer({ ...base, id: 'one', name: 'One', workspaceId: 'ws' });
  store.startTransfer({ ...base, id: 'two', name: 'Two', documentId: 'related', status: 'queued' });
  store.startTransfer({ ...base, id: 'three', name: 'Three', workspaceId: 'other' });
  now.mockReturnValue(500);
  store.updateTransferProgress('one', { loadedBytes: 500 });
  now.mockReturnValue(1000);
  store.updateTransferProgress('one', { loadedBytes: 1500 });
  let { items } = useTransferStore.getState();
  expect(items.one.speedBps).toBe(1250);
  expect(hasActiveUploads(items)).toBe(true);
  expect(selectActiveUploadForWorkspace(items, 'ws', ['related'])).toEqual({
    percent: 37.5, loadedBytes: 1500, totalBytes: 4000, activeCount: 2, channel: 'edge',
  });
  store.completeTransfer('one');
  store.failTransfer('three', 'failed');
  store.markSynced(2000);
  expect(useTransferStore.getState()).toMatchObject({ lastSyncedAt: 2000, justSyncedUntil: 4500 });
  store.clearJustSynced();
  store.clearFinishedTransfers();
  ({ items } = useTransferStore.getState());
  expect(Object.keys(items)).toEqual(['two']);
  expect(formatTransferBytes(256 * 1024)).toBe('256 KB');
  expect(formatTransferSpeed(14.2 * 1024 * 1024)).toBe('14.2 MB/s');
});
