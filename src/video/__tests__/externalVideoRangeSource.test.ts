import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExternalDriveSource } from '../../types/ink';
import { createExternalVideoRangeSource, createVideoRangeSource } from '../videoRangeSource';

const state = vi.hoisted(() => ({
  desktop: false,
  invoke: vi.fn(),
  blobGet: vi.fn(),
  workspaceSettings: { serverUrl: 'https://ink.example.test', accountId: '' },
}));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => state.desktop, invoke: state.invoke }));
vi.mock('../../store/useInkStore', () => ({ useInkStore: { getState: () => state } }));
vi.mock('../../sync/workspaceSync', () => ({ assertWorkspaceSyncAccount: vi.fn() }));
vi.mock('../../db/inkDb', () => ({
  inkDb: { blobs: { get: state.blobGet }, documents: { get: vi.fn() } },
}));

const baidu: ExternalDriveSource = { provider: 'baidu', fsId: '103', path: '/lesson.mp4' };
const webdav: ExternalDriveSource = { provider: 'webdav', connectionId: 'drive', path: '/lesson.mp4' };
const localUrl = 'http://127.0.0.1:60000/s/example/stream';
const upstream = 'https://cdn.example.test/lesson.mp4';
const statusUrl = '/api/integrations/baidu/status';
const streamUrl = '/api/integrations/baidu/stream/103';
const ticketUrl = '/api/integrations/baidu/stream-ticket/103';
const status = (allowed: boolean) => Response.json({ web_video_proxy_allowed: allowed });
const ticket = (stream_url = streamUrl, expires_in = 100) => Response.json({ stream_url, expires_in });
const refusal = () => Response.json({ detail: { code: 'DESKTOP_REQUIRED' } }, { status: 403 });
const connected = new Set<{ dispose(immediate?: boolean): void }>();
let account = 0;

function fetchWith(handler: (url: string) => Response | Promise<Response>) {
  const fetch = vi.fn<typeof globalThis.fetch>((input) => Promise.resolve(handler(String(input))));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

function open(source: ExternalDriveSource, onUrl = vi.fn(), onError?: (error: unknown) => void) {
  const connection = createExternalVideoRangeSource(source, onUrl, onError, 'workspace:video');
  connected.add(connection);
  return connection;
}

beforeEach(() => {
  vi.useFakeTimers();
  state.desktop = false;
  state.invoke.mockReset().mockResolvedValue(undefined);
  state.blobGet.mockReset();
  state.workspaceSettings.accountId = 'account-' + ++account;
});

afterEach(async () => {
  for (const source of connected) source.dispose(true);
  connected.clear();
  await vi.advanceTimersByTimeAsync(8000);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('desktop direct video', () => {
  it('registers Baidu CDN data, keeps the native stream across panes and renews it under the same ID', async () => {
    state.desktop = true;
    const headers = { 'User-Agent': 'pan.baidu.com' };
    let linkCount = 0;
    const request = fetchWith(() => Response.json({
      dlink: upstream, access_token_url: linkCount++ ? undefined : upstream + '?signed=example',
      filename: 'lesson.mp4', headers, size: 1024, content_type: 'video/mp4',
      expires_at: Date.now() / 1000 + 100,
    }));
    state.invoke.mockResolvedValue({ localUrl, streamId: 'stream' });
    const onUrl = vi.fn();
    const left = open(baidu, onUrl);
    await left.ready;
    expect(request.mock.calls.map(([url]) => new URL(String(url)).pathname))
      .toEqual(['/api/integrations/baidu/direct-link']);
    expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual({ fs_id: '103' });
    expect(state.invoke).toHaveBeenCalledWith('register_direct_stream', {
      request: {
        docId: expect.stringMatching(/^workspace:video:/), url: upstream + '?signed=example',
        filename: 'lesson.mp4', headers, size: 1024, contentType: 'video/mp4', expiresAt: left.expiresAt! / 1000,
      },
    });
    expect(onUrl).toHaveBeenCalledExactlyOnceWith(localUrl);
    left.dispose();
    await vi.advanceTimersByTimeAsync(7900);

    const onMove = vi.fn();
    const right = open(baidu, onMove);
    expect(onMove).toHaveBeenCalledExactlyOnceWith(localUrl);
    await right.ready;
    expect(request).toHaveBeenCalledTimes(1);
    expect(state.invoke).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(72_100);
    expect(request.mock.calls.map(([url]) => new URL(String(url)).pathname))
      .toEqual(Array(2).fill('/api/integrations/baidu/direct-link'));
    expect(state.invoke.mock.calls[1][1].request).toMatchObject({
      docId: state.invoke.mock.calls[0][1].request.docId, url: upstream,
    });
    expect(onMove).toHaveBeenCalledExactlyOnceWith(localUrl);
    right.dispose();
    await vi.advanceTimersByTimeAsync(7999);
    expect(state.invoke).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.invoke).toHaveBeenLastCalledWith('unregister_direct_stream', { streamId: 'stream' });
  });

  it('passes WebDAV headers to the native command and falls back to a ticket after registration fails', async () => {
    state.desktop = true;
    const headers = { 'X-Test-Drive': 'example' };
    const request = fetchWith((url) => url.endsWith('/direct-link')
      ? Response.json({ url: upstream, headers, filename: 'lesson.mp4' }) : ticket('/webdav-stream'));
    state.invoke.mockRejectedValueOnce(new Error('native command unavailable'));
    const onUrl = vi.fn();
    await open(webdav, onUrl).ready;
    expect(request.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      '/api/integrations/webdav/drive/direct-link', '/api/integrations/webdav/drive/stream-ticket',
    ]);
    expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual({ path: '/lesson.mp4' });
    expect(state.invoke).toHaveBeenCalledExactlyOnceWith('register_direct_stream', {
      request: expect.objectContaining({ url: upstream, headers, filename: 'lesson.mp4' }),
    });
    expect(onUrl).toHaveBeenCalledExactlyOnceWith('https://ink.example.test/webdav-stream');
  });

  it('unregisters a WebDAV stream when native registration completes after the last subscriber closes', async () => {
    state.desktop = true;
    const request = fetchWith(() => Response.json({ url: upstream, headers: {}, filename: 'lesson.mp4' }));
    let register!: (result: object) => void;
    state.invoke.mockImplementationOnce(() => new Promise((resolve) => { register = resolve; }));
    const onUrl = vi.fn();
    const source = open(webdav, onUrl);
    const result = expect(source.ready).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(0);
    expect(state.invoke).toHaveBeenCalledExactlyOnceWith('register_direct_stream', {
      request: expect.objectContaining({ url: upstream, headers: {}, filename: 'lesson.mp4' }),
    });
    source.dispose();
    await vi.advanceTimersByTimeAsync(8000);
    register({ localUrl, streamId: 'stream' });
    await result;
    expect(onUrl).not.toHaveBeenCalled();
    expect(state.invoke).toHaveBeenLastCalledWith('unregister_direct_stream', { streamId: 'stream' });
    expect(request.mock.calls.map(([url]) => new URL(String(url)).pathname))
      .toEqual(['/api/integrations/webdav/drive/direct-link']);
  });

  it('reports a Baidu direct-link failure without contacting a proxy or invoking the streamer', async () => {
    state.desktop = true;
    const request = fetchWith(() => new Response(null, { status: 503 }));
    await expect(open(baidu).ready).rejects.toMatchObject({ status: 503, code: 'HTTP_503' });

    expect(request.mock.calls.map(([url]) => new URL(String(url)).pathname))
      .toEqual(['/api/integrations/baidu/direct-link']);
    expect(state.invoke).not.toHaveBeenCalled();
  });

  it('forces a fresh Baidu direct link when the attached stream is asked to renew', async () => {
    state.desktop = true;
    const request = fetchWith(() => Response.json({
      dlink: upstream, filename: 'lesson.mp4', headers: {}, expires_at: Date.now() / 1000 + 100,
    }));
    state.invoke.mockResolvedValue({ localUrl, streamId: 'stream' });
    const source = open(baidu);
    await source.ready;

    await source.forceRenew();

    expect(JSON.parse(String(request.mock.calls[1][1]?.body))).toEqual({ fs_id: '103', force_refresh: true });
    expect(state.invoke).toHaveBeenCalledTimes(2);
    source.dispose(true);
  });
});

describe('Baidu browser policy', () => {
  it('caches a refusal for the current account and sends no ticket or stream request', async () => {
    const request = fetchWith(() => status(false));
    const onUrl = vi.fn();
    await expect(open(baidu, onUrl).ready).rejects.toMatchObject({ code: 'DESKTOP_REQUIRED' });
    await expect(open({ ...baidu, fsId: 'other' }, onUrl).ready).rejects.toMatchObject({ code: 'DESKTOP_REQUIRED' });
    expect(request.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([statusUrl]);
    expect(onUrl).not.toHaveBeenCalled();
  });

  it('surfaces a ticket refusal when the status permits browser playback', async () => {
    const request = fetchWith((url) => url.endsWith(statusUrl) ? status(true) : refusal());
    await expect(open(baidu).ready).rejects.toMatchObject({ status: 403, code: 'DESKTOP_REQUIRED' });
    expect(request.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([statusUrl, ticketUrl]);
  });

  it('rechecks policy on renewal and stops signing tickets when playback has been disabled', async () => {
    let allowed = true;
    const request = fetchWith((url) => url.endsWith(statusUrl) ? status(allowed) : ticket());
    const renewalError = vi.fn();
    await open(baidu, vi.fn(), renewalError).ready;
    allowed = false;
    await vi.advanceTimersByTimeAsync(80_000);
    expect(renewalError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 'DESKTOP_REQUIRED' }));
    expect(request.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([statusUrl, ticketUrl, statusUrl]);
  });

  it('detects only a coded stream GET refusal after a media failure and invalidates that cached URL', async () => {
    let desktopRequired = false;
    const request = fetchWith((url) => {
      if (url.endsWith(statusUrl)) return status(true);
      if (url.endsWith(ticketUrl)) return ticket();
      return desktopRequired ? refusal() : Response.json({ code: 'OTHER' }, { status: 403 });
    });
    const onUrl = vi.fn();
    const onRenewalError = vi.fn();
    const source = open(baidu, onUrl, onRenewalError);
    await source.ready;
    const url = onUrl.mock.calls[0][0];
    await expect(source.checkDesktopRequired(url)).resolves.toBe(false);
    expect(onRenewalError).not.toHaveBeenCalled();
    desktopRequired = true;
    await expect(source.checkDesktopRequired(url)).resolves.toBe(true);
    expect(request).toHaveBeenLastCalledWith(url, expect.objectContaining({
      headers: { Range: 'bytes=0-0' }, credentials: 'omit',
    }));
    expect(onRenewalError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 'DESKTOP_REQUIRED' }));
    const onRemount = vi.fn();
    await expect(open(baidu, onRemount).ready).rejects.toMatchObject({ code: 'DESKTOP_REQUIRED' });
    expect(onRemount).not.toHaveBeenCalled();
  });
});

describe('stream grace period', () => {
  it('coalesces an in-flight web ticket across a move and scopes reuse to the same authenticated account', async () => {
    let finish!: (value: Response) => void;
    const request = fetchWith((url) => url.endsWith(statusUrl) ? status(true) : new Promise((resolve) => { finish = resolve; }));
    const onLeft = vi.fn();
    const left = open(baidu, onLeft);
    await vi.advanceTimersByTimeAsync(0);
    left.dispose();
    const onRight = vi.fn();
    const right = open(baidu, onRight);
    finish(ticket(streamUrl + '?first'));
    await right.ready;
    expect(onRight).toHaveBeenCalledExactlyOnceWith('https://ink.example.test' + streamUrl + '?first');
    expect(onLeft).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(2);
    state.workspaceSettings.accountId = 'another-account';
    const onOtherAccount = vi.fn();
    const other = open(baidu, onOtherAccount);
    await vi.advanceTimersByTimeAsync(0);
    finish(ticket(streamUrl + '?second'));
    await other.ready;
    expect(request).toHaveBeenCalledTimes(4);
    expect(onOtherAccount).toHaveBeenCalledExactlyOnceWith('https://ink.example.test' + streamUrl + '?second');
  });

  it('refreshes an expired ticket during the grace period before publishing a URL to the remount', async () => {
    let issued = 0;
    const request = fetchWith(() => ticket('/webdav-stream?' + ++issued, 1));
    const left = open(webdav);
    await left.ready;
    left.dispose();
    await vi.advanceTimersByTimeAsync(1200);
    expect(request).toHaveBeenCalledTimes(1);
    const onRemount = vi.fn();
    const right = open(webdav, onRemount);
    expect(onRemount).not.toHaveBeenCalled();
    await right.ready;
    expect(onRemount).toHaveBeenCalledExactlyOnceWith('https://ink.example.test/webdav-stream?2');
  });

  it('keeps a workspace object URL alive across a move and revokes it after the final release', async () => {
    state.blobGet.mockResolvedValue({ blob: new Blob(['data'], { type: 'video/mp4' }) });
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:shared');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const left = createVideoRangeSource('blob-id', undefined, vi.fn(), 'video/mp4', 'workspace');
    await left.ready;
    left.dispose();
    await vi.advanceTimersByTimeAsync(7999);
    const onRemount = vi.fn();
    const right = createVideoRangeSource('blob-id', undefined, onRemount, 'video/mp4', 'workspace');
    expect(onRemount).toHaveBeenCalledExactlyOnceWith('blob:shared');
    expect(create).toHaveBeenCalledTimes(1);
    right.dispose();
    await vi.advanceTimersByTimeAsync(7999);
    expect(revoke).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:shared');
  });
});
