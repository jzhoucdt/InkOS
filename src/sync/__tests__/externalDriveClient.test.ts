// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
const { invokeMock, isTauriMock } = vi.hoisted(() => ({ invokeMock: vi.fn(), isTauriMock: vi.fn(() => false) }));
vi.mock('@tauri-apps/api/core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tauri-apps/api/core')>(),
  invoke: invokeMock,
  isTauri: isTauriMock,
}));
import {
  createBaiduStreamTicket, createWebDavConnection, createWebDavStreamTicket, downloadBaiduFile, downloadWebDavFile,
  disconnectBaidu, getBaiduDirectLink, getBaiduStatus, getIntegrationsStatus, getWebDavDirectLink,
  listBaiduFiles, listBaiduTree, listWebDavTree, resolveIntegrationsConfig,
} from '../externalDriveClient';
import { useInkStore } from '../../store/useInkStore';

const settings = useInkStore.getInitialState().workspaceSettings;
const fetchMock = vi.fn<typeof fetch>();
const config = { serverUrl: '/sync/', authToken: 'test-session', accountId: 'test-user', syncEnabled: true };

afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockReset();
  invokeMock.mockReset();
  isTauriMock.mockReset().mockReturnValue(false);
  useInkStore.setState({ workspaceSettings: settings });
});

describe('external drive client', () => {
  it('uses the stored server prefix, bearer auth, cookie credentials, and encoded query parameters', async () => {
    vi.stubGlobal('fetch', fetchMock.mockResolvedValue(Response.json({ items: [] })));
    useInkStore.setState({ workspaceSettings: { ...settings, ...config } });
    const activeConfig = resolveIntegrationsConfig();
    expect(activeConfig).toEqual(config);
    await listBaiduFiles(activeConfig, { dir: '/课程 / 线代', page: 2, limit: 40, search: 'A&B' });

    const [input, options] = fetchMock.mock.calls[0];
    const url = new URL(String(input));
    expect(url.pathname).toBe('/sync/api/integrations/baidu/files');
    expect(Object.fromEntries(url.searchParams)).toEqual({ dir: '/课程 / 线代', page: '2', limit: '40', search: 'A&B' });
    expect(options?.credentials).toBe('include');
    expect(new Headers(options?.headers).get('Authorization')).toBe('Bearer test-session');
    expect(new Headers(options?.headers).has('X-Requested-With')).toBe(false);
  });

  it('uses same-origin cookies and exposes the backend error code', async () => {
    vi.stubGlobal('fetch', fetchMock.mockResolvedValue(Response.json({
      code: 'BAIDU_OWNER_ONLY', detail: 'Restricted to the owner',
    }, { status: 403 })));

    await expect(getIntegrationsStatus({ serverUrl: '' })).rejects.toMatchObject({
      name: 'ExternalDriveError', status: 403, code: 'BAIDU_OWNER_ONLY', message: 'Restricted to the owner',
    });
    const [input, options] = fetchMock.mock.calls[0];
    expect(input).toBe(`${location.origin}/api/integrations/status`);
    expect(options?.credentials).toBe('include');
    expect(new Headers(options?.headers).has('Authorization')).toBe(false);
  });

  it('checks cross-origin desktop credentials before submitting the connection once', async () => {
    vi.stubGlobal('isTauri', true);
    const connection = { label: 'NAS', base_url: 'https://nas.example.test/dav', username: '', password: '' };
    vi.stubGlobal('fetch', fetchMock
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(Response.json({ webdav: [] }))
      .mockResolvedValueOnce(Response.json({ id: 'nas', ...connection }, { status: 201 })));
    const desktop = { ...config, serverUrl: 'https://desktop-sync.example.test' };

    await expect(createWebDavConnection(desktop, connection)).resolves.toMatchObject({ id: 'nas' });
    expect(fetchMock.mock.calls.map(([url, options]) => [new URL(String(url)).pathname, options?.method, options?.credentials]))
      .toEqual([
        ['/api/integrations/status', undefined, 'include'],
        ['/api/integrations/status', undefined, 'omit'],
        ['/api/integrations/webdav/connections', 'POST', 'omit'],
      ]);
    expect(new Headers(fetchMock.mock.calls[2][1]?.headers).get('Authorization')).toBe('Bearer test-session');
    expect(new Headers(fetchMock.mock.calls[2][1]?.headers).get('X-Requested-With')).toBe('InkOS');
  });

  it('reads Baidu policy from both status endpoints and forwards the abort signal', async () => {
    const signal = new AbortController().signal;
    const baidu = { configured: true, allowed_for_user: true, connected: true, account: null,
      web_video_proxy_allowed: false, web_stream_proxy_mode: 'disabled' };
    vi.stubGlobal('fetch', fetchMock.mockResolvedValueOnce(Response.json({ baidu, webdav: [] }))
      .mockResolvedValueOnce(Response.json(baidu)));

    await expect(getIntegrationsStatus(config, signal)).resolves.toMatchObject({ baidu });
    await expect(getBaiduStatus(config, signal)).resolves.toEqual(baidu);

    expect(fetchMock.mock.calls.map(([input, options]) => [new URL(String(input)).pathname, options?.signal])).toEqual([
      ['/sync/api/integrations/status', signal], ['/sync/api/integrations/baidu/status', signal],
    ]);
  });

  it('downloads Baidu and WebDAV files through Tauri direct streams and always unregisters them', async () => {
    isTauriMock.mockReturnValue(true);
    invokeMock.mockResolvedValue({ streamId: 'stream-1', localUrl: 'http://127.0.0.1:4312/s/secret/stream-1' });
    const signal = new AbortController().signal;
    const progress = vi.fn();
    const baiduLink = { headers: { Cookie: 'baidu' }, filename: 'server.pdf', size: 3, content_type: 'application/pdf', dlink: 'https://baidu.test/file' };
    const webDavLink = { headers: { Authorization: 'Basic abc' }, filename: 'server.png', size: 2, content_type: 'image/png', url: 'https://dav.test/file' };
    vi.stubGlobal('fetch', fetchMock
      .mockResolvedValueOnce(Response.json(baiduLink))
      .mockResolvedValueOnce(new Response(Uint8Array.of(1, 2, 3), { headers: { 'Content-Length': '3', 'Content-Type': 'application/octet-stream' } }))
      .mockResolvedValueOnce(Response.json(webDavLink))
      .mockResolvedValueOnce(new Response(Uint8Array.of(4, 5), { headers: { 'Content-Length': '2', 'Content-Type': 'image/png' } })));

    const baiduFile = await downloadBaiduFile(config, 'fs-1', 'local.pdf', { signal, onProgress: progress });
    const webDavFile = await downloadWebDavFile(config, 'nas', '/local.png', 'local.png', { signal, onProgress: progress });

    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual([
      `${location.origin}/sync/api/integrations/baidu/direct-link`,
      'http://127.0.0.1:4312/s/secret/stream-1',
      `${location.origin}/sync/api/integrations/webdav/nas/direct-link`,
      'http://127.0.0.1:4312/s/secret/stream-1',
    ]);
    expect(baiduFile.name).toBe('local.pdf');
    expect(baiduFile.type).toBe('application/pdf');
    expect(webDavFile.name).toBe('local.png');
    expect(webDavFile.type).toBe('image/png');
    expect(progress).toHaveBeenCalledWith(0, 3);
    expect(progress).toHaveBeenCalledWith(3, 3);
    expect(invokeMock.mock.calls.map(([command]) => command)).toEqual([
      'register_direct_stream', 'unregister_direct_stream', 'register_direct_stream', 'unregister_direct_stream',
    ]);
    expect(invokeMock.mock.calls[0][1]).toMatchObject({ request: { url: baiduLink.dlink, headers: baiduLink.headers, size: 3 } });
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ signal });
  });

  it('sends the direct-link bodies and the write header on POST and DELETE', async () => {
    const signal = new AbortController().signal;
    const baidu = { dlink: 'https://cdn.example.test/lecture', headers: { 'User-Agent': 'pan.baidu.com' }, filename: 'lecture.mp4' };
    const webdav = { url: 'https://dav.example.test/lecture.mp4', headers: {}, filename: 'lecture.mp4' };
    vi.stubGlobal('fetch', fetchMock.mockResolvedValueOnce(Response.json(baidu))
      .mockResolvedValueOnce(Response.json(webdav)).mockResolvedValueOnce(Response.json({ ok: true })));

    await expect(getBaiduDirectLink(config, '9007199254740993', signal)).resolves.toEqual(baidu);
    await expect(getWebDavDirectLink(config, 'dav/一', '/课/A & B.mp4', signal)).resolves.toEqual(webdav);
    await disconnectBaidu(config);

    expect(fetchMock.mock.calls.map(([input, options]) => [new URL(String(input)).pathname, options?.method,
      options?.body, options?.signal, new Headers(options?.headers).get('X-Requested-With')])).toEqual([
      ['/sync/api/integrations/baidu/direct-link', 'POST', JSON.stringify({ fs_id: '9007199254740993' }), signal, 'InkOS'],
      ['/sync/api/integrations/webdav/dav%2F%E4%B8%80/direct-link', 'POST', JSON.stringify({ path: '/课/A & B.mp4' }), signal, 'InkOS'],
      ['/sync/api/integrations/baidu/disconnect', 'DELETE', undefined, undefined, 'InkOS'],
    ]);
  });

  it('encodes tree paths and uses default or caller-specified limits', async () => {
    const signal = new AbortController().signal;
    const tree = { root_path: '/课程 & 资料', root_name: '课程 & 资料', folders: ['课一'], files: [], total_count: 0, truncated: true };
    vi.stubGlobal('fetch', fetchMock.mockResolvedValueOnce(Response.json({ ...tree, provider: 'baidu' }))
      .mockResolvedValueOnce(Response.json({ ...tree, provider: 'webdav' })));

    await expect(listBaiduTree(config, tree.root_path)).resolves.toEqual({ ...tree, provider: 'baidu' });
    await expect(listWebDavTree(config, 'dav/一', tree.root_path, { maxDepth: 3, maxItems: 42, signal }))
      .resolves.toEqual({ ...tree, provider: 'webdav' });

    const [baidu, webdav] = fetchMock.mock.calls.map(([input]) => new URL(String(input)));
    expect(baidu.pathname).toBe('/sync/api/integrations/baidu/tree');
    expect(Object.fromEntries(baidu.searchParams)).toEqual({ dir: tree.root_path, max_depth: '8', max_items: '500' });
    expect(webdav.pathname).toBe('/sync/api/integrations/webdav/dav%2F%E4%B8%80/tree');
    expect(Object.fromEntries(webdav.searchParams)).toEqual({ path: tree.root_path, max_depth: '3', max_items: '42' });
    expect(fetchMock.mock.calls[1][1]?.signal).toBe(signal);
  });

  it('walks Baidu listings within the item limit when the tree route is missing', async () => {
    const folder = { id: 'd1', name: '课一', path: '/课程/课一', is_dir: true, size: 0, mtime: 1, supported_kind: null };
    const video = { id: '7', name: '视频.mp4', path: '/课程/课一/视频.mp4', is_dir: false, size: 1, mtime: 1, supported_kind: 'video' };
    vi.stubGlobal('fetch', fetchMock.mockResolvedValueOnce(Response.json({ detail: 'Not Found' }, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ items: [folder] }))
      .mockResolvedValueOnce(Response.json({ items: [video, { ...video, id: '8', name: '额外.mp4', path: '/课程/课一/额外.mp4' }] })));

    await expect(listBaiduTree(config, '/课程', { maxItems: 2 })).resolves.toEqual({
      provider: 'baidu', root_path: '/课程', root_name: '课程', folders: ['', '课一'],
      files: [{ ...video, relative_path: '课一/视频.mp4', parent_relative_path: '课一' }], total_count: 1, truncated: true,
    });

    expect(fetchMock.mock.calls.slice(1).map(([input]) => {
      const url = new URL(String(input));
      return [url.pathname, url.searchParams.get('dir'), url.searchParams.get('limit')];
    })).toEqual([
      ['/sync/api/integrations/baidu/files', '/课程', '3'], ['/sync/api/integrations/baidu/files', '/课程/课一', '2'],
    ]);
  });

  it('preserves Baidu tree authorization errors without requesting individual directories', async () => {
    vi.stubGlobal('fetch', fetchMock.mockResolvedValue(Response.json({
      code: 'BAIDU_OWNER_ONLY', detail: 'Restricted to the owner',
    }, { status: 403 })));

    await expect(listBaiduTree(config, '/课程')).rejects.toMatchObject({ status: 403, code: 'BAIDU_OWNER_ONLY' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('unwraps a nested DESKTOP_REQUIRED response on the ticket request', async () => {
    vi.stubGlobal('fetch', fetchMock.mockResolvedValue(Response.json({
      detail: { code: 'DESKTOP_REQUIRED', message: 'Desktop required' },
    }, { status: 403 })));

    await expect(createBaiduStreamTicket(config, '7')).rejects.toMatchObject({ status: 403, code: 'DESKTOP_REQUIRED' });
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get('X-Requested-With')).toBe('InkOS');
  });

  it('resolves ticket URLs through the configured prefix and sends the WebDAV path as JSON', async () => {
    const baidu = '/api/integrations/baidu/stream/7?ticket=example';
    const webdav = '/api/integrations/webdav/nas/stream?ticket=example';
    vi.stubGlobal('fetch', fetchMock
      .mockResolvedValueOnce(Response.json({ stream_url: baidu, expires_in: 900 }))
      .mockResolvedValueOnce(Response.json({ stream_url: webdav, expires_in: 900 })));

    await expect(createBaiduStreamTicket(config, '7')).resolves.toMatchObject({ stream_url: `${location.origin}/sync${baidu}` });
    await expect(createWebDavStreamTicket(config, 'nas', '/课程/线代.mp4')).resolves.toMatchObject({
      stream_url: `${location.origin}/sync${webdav}`,
    });
    const [input, options] = fetchMock.mock.calls[1];
    expect(new URL(String(input)).pathname).toBe('/sync/api/integrations/webdav/nas/stream-ticket');
    expect(options?.method).toBe('POST');
    expect(options?.body).toBe(JSON.stringify({ path: '/课程/线代.mp4' }));
  });

  it('reports download progress and supplies the correct MIME type for a generic response', async () => {
    vi.stubGlobal('fetch', fetchMock.mockResolvedValue(new Response('test pdf', {
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '8' },
    })));
    const onProgress = vi.fn();
    const file = await downloadWebDavFile(config, 'nas', '/课程/A & B.pdf', 'A & B.pdf', { onProgress });

    const [input] = fetchMock.mock.calls[0];
    expect(Object.fromEntries(new URL(String(input)).searchParams)).toEqual({ path: '/课程/A & B.pdf', download: '1' });
    expect(file).toBeInstanceOf(File);
    expect(file).toMatchObject({ name: 'A & B.pdf', type: 'application/pdf', size: 8 });
    expect(onProgress).toHaveBeenNthCalledWith(1, 0, 8);
    expect(onProgress).toHaveBeenLastCalledWith(8, 8);
  });
});
