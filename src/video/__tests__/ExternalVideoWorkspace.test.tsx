// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useCollabStore } from '../../store/collabStore';
import { useInkStore } from '../../store/useInkStore';
import type { ExternalDriveSource, WorkspaceResource } from '../../types/ink';
import { VideoWorkspace } from '../VideoWorkspace';
import videoWorkspaceCss from '../videoWorkspace.css?raw';

const serverUrl = 'https://sync.example.test';
const baidu: ExternalDriveSource = { provider: 'baidu', fsId: '23', path: '/lesson.mp4' };
const webdav: ExternalDriveSource = { provider: 'webdav', connectionId: 'nas', path: '/lesson.mp4' };
const ticket = (stream_url: string) => Response.json({ ticket: 'short-lived', stream_url, expires_in: 100 });
let testNumber = 0;
const language = document.documentElement.lang;

function show(source: ExternalDriveSource, paneId = 'p0') {
  const externalSource = source.provider === 'baidu'
    ? { ...source, fsId: source.fsId + String(testNumber) }
    : { ...source, path: '/lesson-' + testNumber + '.mp4' };
  const resource: WorkspaceResource = { id: 'lesson-' + testNumber, kind: 'video', label: '课程', createdAt: 1, externalSource };
  return { ...render(<VideoWorkspace workspaceId="workspace" paneId={paneId} resource={resource} />), resource };
}

function loadVideo(video: HTMLVideoElement, duration = 240) {
  Object.defineProperty(video, 'duration', { configurable: true, value: duration });
  fireEvent.loadedMetadata(video);
}

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const desktopRefusal = () => Response.json({
  code: 'DESKTOP_REQUIRED', detail: { code: 'DESKTOP_REQUIRED', message: 'Use InkOS desktop' },
}, { status: 403 });
const isBaiduStatus = (input: RequestInfo | URL) => String(input).endsWith('/api/integrations/baidu/status');
const baiduStatus = (allowed: boolean) => Response.json({ connected: true, web_video_proxy_allowed: allowed });

function mockAllowedBaidu() {
  const request = vi.fn<typeof fetch>((input) => Promise.resolve(
    isBaiduStatus(input) ? baiduStatus(true) : ticket('/stream?ticket=short-lived'),
  ));
  vi.stubGlobal('fetch', request);
  return request;
}

beforeEach(() => {
  document.documentElement.lang = 'zh-CN';
  testNumber += 1;
  const { workspaceSettings } = useInkStore.getInitialState();
  useInkStore.setState({ workspaceSettings: { ...workspaceSettings, serverUrl, authToken: 'test-account-' + testNumber, syncEnabled: true } });
  useCollabStore.setState(useCollabStore.getInitialState(), true);
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function (this: HTMLMediaElement) {
    Object.defineProperty(this, 'paused', { configurable: true, value: false });
    fireEvent.play(this);
  });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
    Object.defineProperty(this, 'paused', { configurable: true, value: true });
    fireEvent.pause(this);
  });
});

afterEach(async () => {
  cleanup();
  if (vi.isFakeTimers()) await advance(8_000);
  useInkStore.setState(useInkStore.getInitialState(), true);
  useCollabStore.setState(useCollabStore.getInitialState(), true);
  window.localStorage.clear();
  document.documentElement.lang = language;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('External video playback', () => {
  it('distinguishes a pending Baidu ticket, initial buffering, seeking, and a ready pause', async () => {
    let finishTicket!: (response: Response) => void;
    const mintTicket = vi.fn(() => new Promise<Response>((resolve) => { finishTicket = resolve; }));
    const request = vi.fn<typeof fetch>((input) => String(input).includes('/stream-ticket/')
      ? mintTicket() : Promise.resolve(baiduStatus(true)));
    vi.stubGlobal('fetch', request);
    const { container } = show(baidu);
    const overlay = () => container.querySelector('.video-loading[data-visible]');
    expect(overlay()?.textContent).toBe('正在解析网盘播放流…');
    await waitFor(() => expect(mintTicket).toHaveBeenCalledOnce());
    await act(async () => { finishTicket(ticket('/stream?ticket=ready')); });
    await waitFor(() => expect(overlay()?.textContent).toBe('正在缓冲视频…'));

    const video = container.querySelector('video')!;
    let readyState = 3;
    let bufferedEnd = 60;
    Object.defineProperties(video, {
      readyState: { get: () => readyState },
      buffered: { get: () => ({ length: 1, start: () => 24, end: () => bufferedEnd }) },
    });
    loadVideo(video);
    fireEvent.canPlay(video);
    expect(overlay()).toBeNull();
    const progress = () => container.querySelector<HTMLElement>('.video-buffer')?.style;
    expect(progress()?.left).toBe('10%');
    expect(progress()?.width).toBe('15%');

    bufferedEnd = 72;
    fireEvent.progress(video);
    expect(progress()?.width).toBe('20%');
    bufferedEnd = 84;
    fireEvent.timeUpdate(video);
    expect(progress()?.width).toBe('25%');

    fireEvent.pause(video);
    fireEvent.waiting(video);
    expect(overlay()).toBeNull();
    readyState = 1;
    fireEvent.seeking(video);
    expect(overlay()?.textContent).toBe('正在缓冲视频…');
    readyState = 3;
    fireEvent.seeked(video);
    expect(overlay()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '播放' }));
    readyState = 1;
    fireEvent.waiting(video);
    expect(overlay()?.textContent).toBe('正在缓冲视频…');
    fireEvent.playing(video);
    expect(overlay()).toBeNull();
  });

  it('shows reconnecting while retrying a failed stream on a paused player, then gives the error priority', async () => {
    vi.useFakeTimers();
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(ticket('/stream?ticket=initial'))
      .mockImplementation(async () => Response.json({ detail: 'Network failure' }, { status: 500 }));
    vi.stubGlobal('fetch', request);
    const { container } = show(webdav);
    await advance(0);
    const video = container.querySelector('video')!;
    fireEvent.error(video);
    expect(container.querySelector('.video-loading[data-visible]')?.textContent).toBe('正在重连播放流…');
    await advance(2000);
    expect(request).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('alert').textContent).toContain('WebDAV 连接异常');
    expect(container.querySelector('.video-loading')).toBeNull();
  });

  it('keeps the speed trigger, portaled menu, and source badge readable on the dark video surface in light mode', async () => {
    document.documentElement.className = '';
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.removeAttribute('data-optical-tier');
    mockAllowedBaidu();
    const { container } = show(baidu);
    const trigger = screen.getByRole('combobox', { name: '播放速度' });
    expect(trigger.classList.contains('video-speed-select-trigger')).toBe(true);
    expect(trigger.closest('.video-controls')?.getAttribute('data-glass-tone')).toBe('dark');
    expect(screen.getByText('百度网盘流式').closest('.video-source-badge')?.getAttribute('data-glass-tone')).toBe('dark');

    fireEvent.click(trigger);
    await waitFor(() => expect(screen.getByRole('listbox', { name: '播放速度' })).toBeTruthy());
    const menu = screen.getByRole('listbox', { name: '播放速度' });
    expect(menu.classList.contains('video-speed-select-menu')).toBe(true);
    expect(menu.closest('.lg-select-portal-host')?.parentElement).toBe(document.body);
    expect(menu.getAttribute('data-glass-tone')).toBe('dark');
    expect(screen.getByRole('option', { name: '0.5×' })).toBeTruthy();

    expect(videoWorkspaceCss).toMatch(/\.video-workspace \.video-speed-select-trigger\s*\{[^}]*background:\s*rgba\(18,\s*20,\s*24,\s*0\.94\)[^}]*color:\s*#f4f4f6/s);
    expect(videoWorkspaceCss).toMatch(/\.lg-select-portal-host \.video-speed-select-menu\.lg-control\s*\{[^}]*background:\s*rgba\(18,\s*20,\s*24,\s*0\.94\)[^}]*color:\s*#f4f4f6/s);
    expect(videoWorkspaceCss).toMatch(/\.video-source-badge\s*\{[^}]*background:\s*rgba\(16,\s*17,\s*20,\s*0\.88\)[^}]*color:\s*#ECEDEF/s);
    expect(container.querySelector('.video-controls')?.getAttribute('data-glass-tone')).toBe('dark');
  });

  it.each([
    { source: baidu, path: '/api/integrations/baidu/stream-ticket/', badge: '百度网盘流式' },
    { source: webdav, path: '/api/integrations/webdav/nas/stream-ticket', badge: 'WebDAV 流式' },
  ])('streams directly from $source.provider using a fresh ticket', async ({ source, path, badge }) => {
    const request = vi.fn<typeof fetch>((input, _init) => Promise.resolve(
      isBaiduStatus(input) ? baiduStatus(true) : ticket('/stream?ticket=short-lived'),
    ));
    vi.stubGlobal('fetch', request);
    const { container, resource } = show(source);
    await waitFor(() => expect(container.querySelector('video')?.src).toBe(`${serverUrl}/stream?ticket=short-lived`));
    expect(container.querySelector('video')?.crossOrigin).toBe('anonymous');
    expect(screen.getByText(badge)).toBeTruthy();
    const ticketPath = source.provider === 'baidu' ? path + resource.externalSource?.fsId : path;
    expect(request.mock.calls.map(([input]) => input)).toContain(`${serverUrl}${ticketPath}`);
    const ticketRequest = request.mock.calls.find(([input]) => String(input).endsWith(ticketPath));
    expect(ticketRequest?.[1]).toEqual(expect.objectContaining({ method: 'POST' }));
    if (source.provider === 'webdav') expect(JSON.parse(String(ticketRequest?.[1]?.body)))
      .toEqual({ path: resource.externalSource?.path });
  });

  it('displays the privacy notice and never requests playback for a guest', () => {
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    useCollabStore.setState({ mode: 'guest', shareToken: 'workspace-share' });
    const { container } = show(baidu);
    expect(screen.getByRole('note').textContent).toBe('该视频来自所有者私有外部云盘，未随分享同步；您的笔记与截帧引用可正常查看');
    expect(container.querySelector('video')).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it('offers retry when the drive rejects ticket creation and uses the next ticket', async () => {
    const mintTicket = vi.fn().mockResolvedValueOnce(Response.json({ detail: 'Disconnected' }, { status: 403 }))
      .mockResolvedValueOnce(ticket('/stream?ticket=reconnected'));
    const request = vi.fn<typeof fetch>((input) => isBaiduStatus(input) ? Promise.resolve(baiduStatus(true)) : mintTicket());
    vi.stubGlobal('fetch', request);
    const { container } = show(baidu);
    expect((await screen.findByRole('alert')).textContent).toContain('百度网盘授权已失效或已断开，请重新连接');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(container.querySelector('video')?.src).toBe(`${serverUrl}/stream?ticket=reconnected`));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('force-renews an external stream before resuming after a long pause and preserves the playhead', async () => {
    vi.useFakeTimers();
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(ticket('/stream?ticket=first'))
      .mockResolvedValueOnce(ticket('/stream?ticket=renewed'));
    vi.stubGlobal('fetch', request);
    const { container } = show(webdav);
    await advance(0);
    const video = container.querySelector('video')!;
    video.currentTime = 47;
    fireEvent.pause(video);
    await advance(60_000);

    fireEvent.click(container.querySelector('.video-actions button')!);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(request).toHaveBeenCalledTimes(2);
    expect(video.currentTime).toBe(47);
    expect(container.querySelectorAll('video')).toHaveLength(2);
  });

  it('renews at 80% of the ticket lifetime and stops after unmount', async () => {
    vi.useFakeTimers();
    const request = vi.fn().mockResolvedValueOnce(ticket('/stream?ticket=first'))
      .mockResolvedValueOnce(ticket('/stream?ticket=next'));
    vi.stubGlobal('fetch', request);
    const { container, unmount } = show(webdav);
    await advance(0);
    expect(container.querySelector('video')?.src).toBe(`${serverUrl}/stream?ticket=first`);
    await advance(79_999);
    expect(request).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(request).toHaveBeenCalledTimes(2);
    expect(Array.from(container.querySelectorAll('video'), (video) => video.src)).toEqual([
      `${serverUrl}/stream?ticket=first`, `${serverUrl}/stream?ticket=next`,
    ]);
    unmount();
    await advance(100_000);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each(['status', 'ticket', 'range'] as const)('hands off Baidu video when the %s denies web playback', async (denial) => {
    const request = vi.fn<typeof fetch>(async (input) => {
      if (isBaiduStatus(input)) return baiduStatus(denial !== 'status');
      if (String(input).includes('/stream-ticket/')) {
        return denial === 'ticket' ? desktopRefusal() : ticket('/api/integrations/baidu/stream/23?ticket=short-lived');
      }
      return desktopRefusal();
    });
    vi.stubGlobal('fetch', request);
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const configuredDownload = denial === 'status' ? 'https://downloads.example.test/latest' : undefined;
    vi.stubEnv('VITE_DESKTOP_DOWNLOAD_URL', configuredDownload);
    const { container, resource } = show(baidu);
    if (denial === 'range') {
      const video = await waitFor(() => {
        expect(container.querySelector('video[src]')).toBeTruthy();
        return container.querySelector<HTMLVideoElement>('video[src]')!;
      });
      fireEvent.error(video);
      fireEvent.error(video);
    }
    const title = '百度网盘高清视频需使用 素幅 桌面端直连播放';
    const heading = await screen.findByRole('heading', { name: title });
    expect(heading.closest('.video-desktop-handoff.lg-modal')).toBeTruthy();
    expect(screen.getByText('桌面端直连网盘 CDN，享满速播放且零云端带宽占用')).toBeTruthy();
    const link = screen.getByRole('link', { name: '在 素幅 桌面端打开' });
    const target = `${serverUrl}/w/workspace?resource=${resource.id}`;
    expect(link.getAttribute('href')).toBe(`inkos://open?url=${encodeURIComponent(target)}`);
    fireEvent.click(screen.getByRole('button', { name: '下载 素幅 桌面端' }));
    expect(open).toHaveBeenCalledWith(configuredDownload || 'https://github.com/jzhoucdt/folven-canvas/releases/latest',
      '_blank', 'noopener,noreferrer');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(container.querySelector('video[src]')).toBeNull();
    expect(container.querySelector('[data-controls-hidden]')).toBeNull();
    if (denial === 'status') expect(request.mock.calls.every(([input]) => isBaiduStatus(input))).toBe(true);
    if (denial === 'range') {
      const check = request.mock.calls.find(([input]) => String(input).includes('/baidu/stream/'));
      expect(new Headers(check?.[1]?.headers).get('range')).toBe('bytes=0-0');
    }
  });

  it('moves the same playing video to another pane without replacing its ticket or decoder', async () => {
    vi.useFakeTimers();
    const request = mockAllowedBaidu();
    const first = show(baidu);
    await advance(0);
    const video = first.container.querySelector('video')!;
    loadVideo(video);
    fireEvent.click(screen.getByRole('button', { name: '播放' }));
    video.currentTime = 47.125;
    video.playbackRate = 1.5;
    video.volume = 0.4;
    video.muted = true;
    const url = video.src;
    first.unmount();
    expect(video.isConnected).toBe(false);
    expect(video.src).toBe(url);
    await advance(4_000);
    const second = show(baidu, 'p1');
    expect(second.container.querySelector('video')).toBe(video);
    expect(video.src).toBe(url);
    expect(video.currentTime).toBe(47.125);
    expect(video.paused).toBe(false);
    expect(screen.getByRole('button', { name: '暂停' })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: '播放速度' }).getAttribute('data-value')).toBe('1.5');
    expect(screen.getByRole('button', { name: '取消静音' })).toBeTruthy();
    expect(video.volume).toBe(0.4);
    expect(video.load).not.toHaveBeenCalled();
    await advance(4_001);
    expect(video.src).toBe(url);
    expect(request.mock.calls.filter(([input]) => String(input).includes('/stream-ticket/'))).toHaveLength(1);
  });

  it('hides both overlays after 2500ms and reveals them on activity, pause or end', async () => {
    vi.useFakeTimers();
    mockAllowedBaidu();
    const { container } = show(baidu);
    await advance(0);
    const stage = container.querySelector<HTMLElement>('.video-workspace')!;
    const video = container.querySelector('video')!;
    expect(stage.querySelector('.video-controls')).toBeTruthy();
    expect(stage.querySelector('.video-source-badge')).toBeTruthy();
    loadVideo(video);
    await advance(10_000);
    expect(stage.hasAttribute('data-controls-hidden')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '播放' }));
    await advance(2499);
    expect(stage.hasAttribute('data-controls-hidden')).toBe(false);
    await advance(1);
    expect(stage.hasAttribute('data-controls-hidden')).toBe(true);
    for (const reveal of [fireEvent.pointerMove, fireEvent.mouseMove, fireEvent.pointerEnter, fireEvent.touchStart, fireEvent.keyDown]) {
      reveal(stage, { key: 'ArrowRight' });
      expect(stage.hasAttribute('data-controls-hidden')).toBe(false);
      await advance(2500);
      expect(stage.hasAttribute('data-controls-hidden')).toBe(true);
    }
    fireEvent.pause(video);
    await advance(2500);
    expect(stage.hasAttribute('data-controls-hidden')).toBe(false);
    fireEvent.play(video);
    await advance(2500);
    expect(stage.hasAttribute('data-controls-hidden')).toBe(true);
    fireEvent.ended(video);
    expect(stage.hasAttribute('data-controls-hidden')).toBe(false);
  });

  it('suspends auto-hide during hover, scrubbing, and an open portaled speed menu', async () => {
    vi.useFakeTimers();
    mockAllowedBaidu();
    const { container } = show(baidu);
    await advance(0);
    const stage = container.querySelector<HTMLElement>('.video-workspace')!;
    const video = container.querySelector('video')!;
    loadVideo(video);
    fireEvent.click(screen.getByRole('button', { name: '播放' }));

    for (const selector of ['.video-controls', '.video-source-badge']) {
      const overlay = stage.querySelector<HTMLElement>(selector)!;
      fireEvent.pointerEnter(overlay);
      await advance(5000);
      expect(stage.hasAttribute('data-controls-hidden')).toBe(false);
      fireEvent.pointerLeave(overlay);
    }

    const slider = screen.getByRole('slider', { name: '播放进度' });
    fireEvent.pointerDown(slider);
    fireEvent.change(slider, { target: { value: 20 } });
    await advance(5000);
    expect(stage.hasAttribute('data-controls-hidden')).toBe(false);
    expect(video.currentTime).toBe(20);
    fireEvent.pointerUp(window);
    await advance(2500);
    expect(stage.hasAttribute('data-controls-hidden')).toBe(true);

    fireEvent.pointerMove(stage);
    fireEvent.click(screen.getByRole('combobox', { name: '播放速度' }));
    await advance(0);
    expect(screen.getByRole('listbox')).toBeTruthy();
    await advance(5000);
    expect(stage.hasAttribute('data-controls-hidden')).toBe(false);
    fireEvent.click(screen.getByRole('option', { name: '1.5×' }));
    await advance(0);
    expect(video.playbackRate).toBe(1.5);
    await advance(2500);
    expect(stage.hasAttribute('data-controls-hidden')).toBe(true);
  });
});
