// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as clipboard from '../../canvas/clipboard';
import { inkDb } from '../../db/inkDb';
import { newDocument } from '../../store/library';
import { dispatchResourceJump } from '../../store/resourceAnchors';
import { openResourceAnchor } from '../../store/spatialLinkNavigation';
import { formatSpatialAnchorLabel } from '../../store/spatialLinks';
import { useInkStore } from '../../store/useInkStore';
import { addResourceToConfig, resolveStudyWorkspace } from '../../store/workspaceModel';
import type { WorkspaceResource } from '../../types/ink';
import { VideoWorkspace, type VideoNavigation } from '../VideoWorkspace';
import videoWorkspaceCss from '../videoWorkspace.css?raw';

const workspaceId = 'video-workspace';
let resource: WorkspaceResource = {
  id: 'lesson', kind: 'video', label: '示例课程', createdAt: 1, blobId: 'f'.repeat(64),
};
let testNumber = 0;
const paneId = 'p0';
const dispose = vi.fn();
const language = document.documentElement.lang;
let rotate: (url: string) => void;
vi.mock('../videoRangeSource', () => ({
  createVideoRangeSource: (_hash: string, _sync: unknown, onUrl: (url: string) => void) => {
    rotate = onUrl;
    onUrl('https://media.example.test/video');
    return { ready: Promise.resolve(), dispose };
  },
}));

beforeEach(async () => {
  document.documentElement.lang = 'zh-CN';
  window.localStorage.clear();
  resource = { ...resource, id: 'lesson-' + ++testNumber };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  useInkStore.setState(useInkStore.getInitialState(), true);
  const doc = newDocument('board', '课程', workspaceId);
  doc.workspace = addResourceToConfig(resolveStudyWorkspace(doc, []), resource);
  await inkDb.open();
  await inkDb.documents.put(doc);
  useInkStore.setState({ documents: [doc], activeTabId: workspaceId, hydrated: true });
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
  vi.useRealTimers();
  document.documentElement.lang = language;
  window.localStorage.clear();
  await useInkStore.getState().flushPersistence();
  await inkDb.delete();
  vi.restoreAllMocks();
  dispose.mockClear();
});

function show(readOnly = false, navigation?: VideoNavigation) {
  const view = render(<VideoWorkspace {...{ workspaceId, paneId, resource, readOnly, navigation }} />);
  const video = view.container.querySelector('video')!;
  Object.defineProperties(video, {
    duration: { configurable: true, value: 4000 }, readyState: { configurable: true, value: 4 },
    buffered: { configurable: true, value: { length: 2, start: (i: number) => i * 200, end: (i: number) => i * 200 + 100 } },
  });
  fireEvent.loadedMetadata(video);
  return { video, ...view };
}

function nextEpisode() {
  const nextResource = { ...resource, id: `${resource.id}-next`, label: '02. 下一集.mp4' };
  return { key: nextResource.id, label: nextResource.label, resource: nextResource };
}

function seek(video: HTMLVideoElement, seconds: number) {
  video.currentTime = seconds;
  fireEvent.timeUpdate(video);
}

describe('VideoWorkspace', () => {
  it('counts down from three and starts the destination when the decoder can play', () => {
    vi.useFakeTimers();
    const next = nextEpisode();
    const select = vi.fn();
    const { video, container, rerender } = show(false, { previous: null, next, select });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '上一集' }).disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '下一集' }).disabled).toBe(false);
    fireEvent.ended(video);
    expect(screen.getByText(`3 秒后播放下一集：${next.label}`)).toBeTruthy();
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.getByText(`2 秒后播放下一集：${next.label}`)).toBeTruthy();
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.getByText(`1 秒后播放下一集：${next.label}`)).toBeTruthy();
    expect(select).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1000); });
    expect(select).toHaveBeenCalledExactlyOnceWith(next);

    const onAutoplayHandled = vi.fn();
    rerender(<VideoWorkspace workspaceId={workspaceId} paneId={paneId} resource={next.resource} onAutoplayHandled={onAutoplayHandled} />);
    const destination = container.querySelector('video')!;
    expect(onAutoplayHandled).toHaveBeenCalledOnce();
    expect(destination.play).not.toHaveBeenCalled();
    Object.defineProperty(destination, 'readyState', { value: HTMLMediaElement.HAVE_FUTURE_DATA });
    fireEvent.canPlay(destination);
    fireEvent.canPlayThrough(destination);
    expect(destination.play).toHaveBeenCalledOnce();
  });

  it.each(['cancel', 'scrub', 'replay', 'seek', 'switch'] as const)('cancels an ended countdown on %s', (action) => {
    vi.useFakeTimers();
    const select = vi.fn();
    const { video, rerender } = show(false, { previous: null, next: nextEpisode(), select });
    fireEvent.ended(video);
    const cancel = screen.getByRole('button', { name: '取消' });
    if (action === 'cancel') fireEvent.click(cancel);
    if (action === 'scrub') fireEvent.pointerDown(screen.getByRole('slider', { name: '播放进度' }));
    if (action === 'replay') fireEvent.click(screen.getByRole('button', { name: '播放' }));
    if (action === 'seek') fireEvent.seeking(video);
    if (action === 'switch') rerender(<VideoWorkspace workspaceId={workspaceId} paneId={paneId} resource={nextEpisode().resource} />);
    expect(cancel.isConnected).toBe(false);
    act(() => { vi.advanceTimersByTime(3000); });
    expect(select).not.toHaveBeenCalled();
  });

  it.each(['wait', 'replay', 'seek', 'disable'] as const)('handles %s while an ended episode is waiting on a remote directory', (action) => {
    vi.useFakeTimers();
    const select = vi.fn();
    const pending = { previous: null, next: null, nextPending: true, select };
    const { video, rerender } = show(false, pending);
    fireEvent.ended(video);
    act(() => { vi.advanceTimersByTime(5000); });
    expect(screen.queryByRole('button', { name: '立即播放' })).toBeNull();
    if (action === 'replay') fireEvent.click(screen.getByRole('button', { name: '播放' }));
    if (action === 'seek') fireEvent.seeking(video);
    if (action === 'disable') fireEvent.click(screen.getByRole('button', { name: '自动连播' }));
    const next = nextEpisode();
    rerender(<VideoWorkspace workspaceId={workspaceId} paneId={paneId} resource={resource}
      navigation={{ previous: null, next, select }} />);
    if (action === 'wait') expect(screen.getByText(`3 秒后播放下一集：${next.label}`)).toBeTruthy();
    else expect(screen.queryByRole('button', { name: '立即播放' })).toBeNull();
    act(() => { vi.advanceTimersByTime(3000); });
    if (action === 'wait') expect(select).toHaveBeenCalledExactlyOnceWith(next);
    else expect(select).not.toHaveBeenCalled();
  });

  it('supports immediate and manual episode selection and persists disabled autoplay across mounts', () => {
    vi.useFakeTimers();
    const next = nextEpisode();
    const previous = { ...next, key: 'previous', label: '00.mp4' };
    const select = vi.fn();
    const navigation = { previous, next, select };
    const { video, unmount } = show(false, navigation);
    fireEvent.ended(video);
    fireEvent.click(screen.getByRole('button', { name: '立即播放' }));
    expect(select).toHaveBeenCalledExactlyOnceWith(next);
    fireEvent.click(screen.getByRole('button', { name: '上一集' }));
    expect(select).toHaveBeenLastCalledWith(previous);
    fireEvent.click(screen.getByRole('button', { name: '下一集' }));
    expect(select).toHaveBeenLastCalledWith(next);
    fireEvent.click(screen.getByRole('button', { name: '自动连播' }));
    unmount();

    const reopened = show(false, navigation);
    expect(screen.getByRole('button', { name: '自动连播' }).getAttribute('aria-pressed')).toBe('false');
    fireEvent.ended(reopened.video);
    act(() => { vi.advanceTimersByTime(3000); });
    expect(screen.queryByRole('button', { name: '立即播放' })).toBeNull();
    expect(select).toHaveBeenCalledTimes(3);
  });
  it('keeps prominent video controls paired with their token foreground', () => {
    expect(videoWorkspaceCss).not.toMatch(/background:\s*var\(--lg-prominent-bg\)[\s\S]{0,160}color:\s*(?:white|#fff)\b/i);
    expect(videoWorkspaceCss).toContain('color: var(--lg-prominent-fg)');
  });

  it('keeps the video full-bleed and overlays the controls', () => {
    expect(videoWorkspaceCss).toMatch(/\.video-workspace\s*\{[^}]*grid-template-rows:\s*minmax\(0,\s*1fr\);/s);
    expect(videoWorkspaceCss).not.toMatch(/grid-template-rows:\s*minmax\(0,\s*1fr\)\s+auto/);
    expect(videoWorkspaceCss).toMatch(/\.video-workspace \.video-controls\s*\{[^}]*position:\s*absolute;/s);
  });

  it('requests and exits section fullscreen with the action button', async () => {
    const { container } = show();
    const section = container.querySelector('.video-workspace') as HTMLElement & { requestFullscreen: () => Promise<void> };
    const request = vi.fn(async () => {
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: section });
      document.dispatchEvent(new Event('fullscreenchange'));
    });
    const exit = vi.fn(async () => {
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null });
      document.dispatchEvent(new Event('fullscreenchange'));
    });
    section.requestFullscreen = request;
    document.exitFullscreen = exit;
    fireEvent.click(screen.getByRole('button', { name: '全屏' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '退出全屏' }).getAttribute('aria-pressed')).toBe('true'));
    expect(request).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: '退出全屏' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '全屏' }).getAttribute('aria-pressed')).toBe('false'));
    expect(exit).toHaveBeenCalledOnce();
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null });
  });

  it('toggles fullscreen from screen double-click and F, while ignoring focused inputs', async () => {
    const { container } = show();
    const section = container.querySelector('.video-workspace') as HTMLElement & { requestFullscreen: () => Promise<void> };
    const request = vi.fn(async () => {
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: section });
      document.dispatchEvent(new Event('fullscreenchange'));
    });
    const exit = vi.fn(async () => {
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null });
      document.dispatchEvent(new Event('fullscreenchange'));
    });
    section.requestFullscreen = request;
    document.exitFullscreen = exit;
    fireEvent.doubleClick(container.querySelector('.video-screen')!);
    await waitFor(() => expect(request).toHaveBeenCalledOnce());
    fireEvent.keyDown(window, { key: 'f' });
    await waitFor(() => expect(exit).toHaveBeenCalledOnce());
    fireEvent.keyDown(window, { key: 'F' });
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    const input = container.querySelector('input')!;
    fireEvent.keyDown(input, { key: 'f' });
    expect(request).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(exit).toHaveBeenCalledTimes(2));
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null });
  });

  it('blocks F fullscreen toggle when single-key shortcuts are disabled, a modal is open, or focus is in a textbox', async () => {
    const { container } = show();
    const section = container.querySelector('.video-workspace') as HTMLElement & { requestFullscreen: () => Promise<void> };
    const request = vi.fn(async () => {
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: section });
      document.dispatchEvent(new Event('fullscreenchange'));
    });
    const exit = vi.fn(async () => {
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null });
      document.dispatchEvent(new Event('fullscreenchange'));
    });
    section.requestFullscreen = request;
    document.exitFullscreen = exit;

    useInkStore.setState((state) => ({
      workspaceSettings: { ...state.workspaceSettings, singleKeyShortcutsEnabled: false },
    }));
    expect(fireEvent.keyDown(window, { key: 'f' })).toBe(true);
    expect(request).not.toHaveBeenCalled();

    // Entering fullscreen via button and exiting with Escape still works when single-key shortcuts are off.
    fireEvent.click(screen.getByRole('button', { name: '全屏' }));
    await waitFor(() => expect(request).toHaveBeenCalledOnce());
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(exit).toHaveBeenCalledOnce());

    useInkStore.setState((state) => ({
      workspaceSettings: { ...state.workspaceSettings, singleKeyShortcutsEnabled: true },
    }));

    const dialog = document.createElement('dialog');
    dialog.setAttribute('open', '');
    document.body.append(dialog);
    expect(fireEvent.keyDown(window, { key: 'f' })).toBe(true);
    expect(request).toHaveBeenCalledOnce();
    dialog.remove();

    const ariaModal = document.createElement('div');
    ariaModal.setAttribute('aria-modal', 'true');
    document.body.append(ariaModal);
    expect(fireEvent.keyDown(window, { key: 'f' })).toBe(true);
    expect(request).toHaveBeenCalledOnce();
    ariaModal.remove();

    const textbox = document.createElement('div');
    textbox.setAttribute('role', 'textbox');
    document.body.append(textbox);
    expect(fireEvent.keyDown(textbox, { key: 'f' })).toBe(true);
    expect(request).toHaveBeenCalledOnce();
    textbox.remove();

    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null });
  });

  it('uses Safari video fullscreen when the section fullscreen API is unavailable', async () => {
    const { container } = show();
    const video = container.querySelector('video') as HTMLVideoElement & {
      webkitEnterFullscreen: () => void;
      webkitExitFullscreen: () => void;
      webkitDisplayingFullscreen: boolean;
    };
    const enter = vi.fn(() => { video.webkitDisplayingFullscreen = true; });
    const exit = vi.fn(() => { video.webkitDisplayingFullscreen = false; });
    video.webkitEnterFullscreen = enter;
    video.webkitExitFullscreen = exit;
    video.webkitDisplayingFullscreen = false;
    const section = container.querySelector('.video-workspace')!;
    Object.defineProperty(section, 'requestFullscreen', { configurable: true, value: undefined });
    fireEvent.click(screen.getByRole('button', { name: '全屏' }));
    await waitFor(() => expect(enter).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('button', { name: '退出全屏' }));
    expect(exit).toHaveBeenCalledOnce();
  });

  it('uses Liquid Glass controls, shows disjoint buffered ranges and supports 0.5× to 3.0×', () => {
    const { container, video, unmount } = show();
    expect(video.hasAttribute('controls')).toBe(false);
    expect(container.querySelector('.video-controls.lg-surface')).toBeTruthy();
    expect(container.querySelectorAll('.video-buffer')).toHaveLength(2);
    fireEvent.click(screen.getByLabelText('播放'));
    expect(video.paused).toBe(false);
    fireEvent.click(screen.getByLabelText('暂停'));
    expect(video.paused).toBe(true);
    fireEvent.change(screen.getByLabelText('播放进度'), { target: { value: '67.75' } });
    expect(video.currentTime).toBe(67.75);
    expect(screen.getByText('01:07 / 1:06:40')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('音量'), { target: { value: '0.3' } });
    expect(video.volume).toBe(0.3);
    fireEvent.click(screen.getByLabelText('静音'));
    expect(video.muted).toBe(true);
    fireEvent.click(screen.getByRole('combobox'));
    const options = screen.getAllByRole('option');
    expect(options.map(({ textContent }) => textContent)).toEqual(['0.5×', '0.75×', '1.0×', '1.25×', '1.5×', '2.0×', '2.5×', '3.0×']);
    fireEvent.click(options[7]);
    expect(video.playbackRate).toBe(3);
    unmount();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('rejects reversed endpoints, loops at B, and clears A-B', () => {
    const { video } = show();
    seek(video, 5.125);
    fireEvent.click(screen.getByLabelText('设置 A 点'));
    seek(video, 4);
    expect((screen.getByLabelText('设置 B 点') as HTMLButtonElement).disabled).toBe(true);
    seek(video, 15);
    fireEvent.click(screen.getByLabelText('设置 B 点'));
    fireEvent.click(screen.getByLabelText('A-B 循环'));
    expect(video.currentTime).toBe(5.125);
    seek(video, 15.1);
    expect(video.currentTime).toBe(5.125);
    fireEvent.click(screen.getByLabelText('清除 A-B'));
    seek(video, 16);
    expect(video.currentTime).toBe(16);
    expect(screen.getByLabelText('A-B 循环').getAttribute('aria-pressed')).toBe('false');
  });

  it('creates a linked note for a tainted frame and responds to precise timestamp jumps while mounted', async () => {
    const { video } = show();
    Object.defineProperties(video, { videoWidth: { value: 800 }, videoHeight: { value: 600 } });
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(() => { throw new DOMException('Tainted', 'SecurityError'); });
    seek(video, 91.25);
    fireEvent.click(screen.getByLabelText('截帧到画布'));
    await waitFor(() => expect(useInkStore.getState().spatialLinks).toHaveLength(1));
    expect(drawImage).toHaveBeenCalledWith(video, 0, 0);
    const [link] = useInkStore.getState().spatialLinks;
    expect(link).toMatchObject({
      label: '▶ 01:31', from: { kind: 'note', targetId: 'board:video-workspace' },
      to: { kind: 'video-timestamp', resourceId: resource.id, timestampSec: 91.25 },
    });
    expect(formatSpatialAnchorLabel({ ...link.to, timestampSec: 3662.99 }, [resource], [])).toBe('▶ 1:01:02');
    seek(video, 200);
    await act(async () => {
      expect(await openResourceAnchor(workspaceId, link.to, paneId)).toBe(true);
    });
    expect(useInkStore.getState().documents[0].workspace?.panes[0]).toMatchObject({ paneId, resourceId: resource.id });
    expect(video.currentTime).toBe(91.25);
    expect(video.paused).toBe(false);
  });

  it('links the actual captured PNG card at the frame time, even if playback advances during encoding', async () => {
    const { video } = show();
    Object.defineProperties(video, { videoWidth: { value: 1920 }, videoHeight: { value: 1080 } });
    const frame = new Blob(['png'], { type: 'image/png' });
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((resolve) => {
      video.currentTime += 1;
      resolve(frame);
    });
    const create = vi.spyOn(clipboard, 'createCanvasImage').mockResolvedValue({
      id: 'frame', targetId: 'board:video-workspace', x: 20, y: 30, width: 640, height: 360,
      imageDataUrl: 'data:image/png;base64,cG5n', createdAt: 1,
    });
    seek(video, 3723.125);
    fireEvent.click(screen.getByLabelText('截帧到画布'));
    await waitFor(() => expect(useInkStore.getState().spatialLinks).toHaveLength(1));
    expect(drawImage).toHaveBeenCalledWith(video, 0, 0);
    expect(create).toHaveBeenCalledWith(frame, 'board:video-workspace', expect.anything());
    const { imagesByTarget, spatialLinks } = useInkStore.getState();
    expect(imagesByTarget['board:video-workspace']?.[0].id).toBe('frame');
    expect(spatialLinks[0]).toMatchObject({
      label: '▶ 1:02:03', from: { elementIds: ['frame'] }, to: { timestampSec: 3723.125 },
    });
  });

  it('holds a cold jump until metadata and hands off a renewed source with time, rate, volume and play state', async () => {
    dispatchResourceJump(workspaceId, paneId, {
      docId: workspaceId, targetId: 'doc:video-workspace', resourceId: resource.id, kind: 'video-timestamp',
      timestampSec: 32.5, bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
    });
    const { container } = render(<VideoWorkspace {...{ workspaceId, paneId, resource }} readOnly />);
    await act(async () => {});
    expect(screen.queryByLabelText('截帧到画布')).toBeNull();
    const active = container.querySelector('video')!;
    fireEvent.loadedMetadata(active);
    expect(active.currentTime).toBe(32.5);
    expect(active.paused).toBe(false);
    active.playbackRate = 1.5;
    active.volume = 0.6;
    act(() => rotate('https://media.example.test/renewed'));
    const next = container.querySelectorAll('video')[1];
    fireEvent.loadedMetadata(next);
    expect(active.paused).toBe(false);
    seek(active, 33.25);
    await act(async () => { fireEvent.canPlay(next); });
    expect(container.querySelectorAll('video')).toHaveLength(1);
    expect(container.querySelector('video')).toBe(next);
    expect(next.paused).toBe(false);
    expect(next.currentTime).toBe(33.25);
    expect(next.playbackRate).toBe(1.5);
    expect(next.volume).toBe(0.6);
    fireEvent.click(screen.getByLabelText('暂停'));
    act(() => rotate('https://media.example.test/paused'));
    const paused = container.querySelectorAll('video')[1];
    fireEvent.loadedMetadata(paused);
    fireEvent.canPlay(paused);
    expect(container.querySelector('video')).toBe(paused);
    expect(paused.currentTime).toBe(33.25);
    expect(paused.paused).toBe(true);
  });

  it('focuses the video panel on screen clicks and takes over Space without a second button action', () => {
    const { container, video } = show();
    const section = container.querySelector<HTMLElement>('.video-workspace')!;
    fireEvent.click(video);
    expect(document.activeElement).toBe(section);
    expect(video.paused).toBe(false);

    const pauseEvent = new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true });
    let pauseAllowed = true;
    act(() => { pauseAllowed = section.dispatchEvent(pauseEvent); });
    expect(pauseAllowed).toBe(false);
    expect(pauseEvent.defaultPrevented).toBe(true);
    expect(video.paused).toBe(true);
    expect(container.querySelector('.video-osd')?.textContent?.trim()).toBe('暂停');

    const playButton = screen.getByRole('button', { name: '播放' });
    fireEvent.click(playButton);
    playButton.focus();
    const playEvent = new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true });
    let playAllowed = true;
    act(() => { playAllowed = playButton.dispatchEvent(playEvent); });
    expect(playAllowed).toBe(false);
    expect(playEvent.defaultPrevented).toBe(true);
    expect(video.paused).toBe(true);
    expect(video.pause).toHaveBeenCalledTimes(2);
  });

  it('seeks five seconds with arrows and clamps to the available duration', () => {
    const { container, video } = show();
    const section = container.querySelector<HTMLElement>('.video-workspace')!;
    section.focus();
    video.currentTime = 2;
    fireEvent.keyDown(section, { key: 'ArrowLeft', code: 'ArrowLeft' });
    expect(video.currentTime).toBe(0);
    expect(container.querySelector('.video-osd')?.textContent?.trim()).toBe('-5s');
    fireEvent.keyDown(section, { key: 'ArrowRight', code: 'ArrowRight' });
    expect(video.currentTime).toBe(5);
    video.currentTime = 3998;
    fireEvent.keyDown(section, { key: 'ArrowRight', code: 'ArrowRight' });
    expect(video.currentTime).toBe(4000);
    fireEvent.keyDown(section, { key: 'ArrowLeft', code: 'ArrowLeft' });
    expect(video.currentTime).toBe(3995);

    Object.defineProperty(video, 'duration', { configurable: true, value: Number.NaN });
    video.currentTime = 20;
    fireEvent.keyDown(section, { key: 'ArrowRight', code: 'ArrowRight' });
    expect(video.currentTime).toBe(20);
    Object.defineProperty(video, 'duration', { configurable: true, value: 0 });
    fireEvent.keyDown(section, { key: 'ArrowLeft', code: 'ArrowLeft' });
    expect(video.currentTime).toBe(20);
  });

  it('adjusts, clamps and persists volume for later video instances', () => {
    const { container, rerender, video } = show();
    const section = container.querySelector<HTMLElement>('.video-workspace')!;
    section.focus();
    video.volume = 0.8;
    video.muted = true;
    fireEvent.keyDown(section, { key: 'ArrowUp', code: 'ArrowUp' });
    expect(video.volume).toBe(0.85);
    expect(video.muted).toBe(false);
    expect(window.localStorage.getItem('inkos:video-volume')).toBe('0.85');
    expect(container.querySelector('.video-osd')?.textContent?.trim()).toBe('音量 85%');

    video.volume = 0.99;
    fireEvent.keyDown(section, { key: 'ArrowUp', code: 'ArrowUp' });
    expect(video.volume).toBe(1);
    video.volume = 0.9;
    fireEvent.keyDown(section, { key: 'ArrowDown', code: 'ArrowDown' });
    expect(video.volume).toBe(0.85);
    video.volume = 0.03;
    fireEvent.keyDown(section, { key: 'ArrowDown', code: 'ArrowDown' });
    expect(video.volume).toBe(0);
    expect(window.localStorage.getItem('inkos:video-volume')).toBe('0');

    video.volume = 0.85;
    fireEvent.keyDown(section, { key: 'ArrowUp', code: 'ArrowUp' });
    const nextResource = { ...resource, id: `${resource.id}-volume-check` };
    rerender(<VideoWorkspace workspaceId={workspaceId} paneId={paneId} resource={nextResource} readOnly />);
    const nextVideo = container.querySelector('video')!;
    expect(nextVideo).not.toBe(video);
    expect(nextVideo.volume).toBe(0.9);
  });

  it('toggles mute with M and displays an OSD that fades out after 800ms', () => {
    vi.useFakeTimers();
    const { container, video } = show();
    const section = container.querySelector<HTMLElement>('.video-workspace')!;
    section.focus();
    video.volume = 0.85;
    fireEvent.keyDown(section, { key: 'm', code: 'KeyM' });
    expect(video.muted).toBe(true);
    expect(container.querySelector('.video-osd')?.textContent?.trim()).toBe('已静音');
    fireEvent.keyDown(section, { key: 'M', code: 'KeyM' });
    expect(video.muted).toBe(false);
    expect(container.querySelector('.video-osd')?.textContent?.trim()).toBe('取消静音 · 85%');

    fireEvent.keyDown(section, { key: 'ArrowRight', code: 'ArrowRight' });
    const osd = container.querySelector('.video-osd')!;
    expect(osd.textContent?.trim()).toBe('+5s');
    act(() => { vi.advanceTimersByTime(619); });
    expect(osd.hasAttribute('data-fading')).toBe(false);
    act(() => { vi.advanceTimersByTime(180); });
    expect(osd.hasAttribute('data-fading')).toBe(true);
    act(() => { vi.advanceTimersByTime(1); });
    expect(container.querySelector('.video-osd')).toBeNull();
  });

  it('leaves text-editable targets and modified shortcuts untouched', () => {
    const { container, video } = show();
    const section = container.querySelector<HTMLElement>('.video-workspace')!;
    video.currentTime = 20;
    video.volume = 0.4;
    const editableTargets: HTMLElement[] = [document.createElement('input'), document.createElement('textarea')];
    const contentEditable = document.createElement('div');
    contentEditable.setAttribute('contenteditable', 'true');
    editableTargets.push(contentEditable);
    for (const target of editableTargets) {
      section.append(target);
      target.focus();
      for (const [key, code] of [[' ', 'Space'], ['ArrowLeft', 'ArrowLeft'], ['ArrowRight', 'ArrowRight'],
        ['ArrowUp', 'ArrowUp'], ['ArrowDown', 'ArrowDown'], ['m', 'KeyM']]) {
        const event = new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true });
        expect(target.dispatchEvent(event)).toBe(true);
        expect(event.defaultPrevented).toBe(false);
      }
      target.remove();
    }
    expect(video.paused).toBe(true);
    expect(video.currentTime).toBe(20);
    expect(video.volume).toBe(0.4);
    expect(video.muted).toBe(false);

    section.focus();
    for (const keyEvent of [
      { key: ' ', code: 'Space' }, { key: 'ArrowLeft', code: 'ArrowLeft' }, { key: 'ArrowRight', code: 'ArrowRight' },
      { key: 'ArrowUp', code: 'ArrowUp' }, { key: 'ArrowDown', code: 'ArrowDown' }, { key: 'm', code: 'KeyM' },
    ]) {
      for (const modifier of ['ctrlKey', 'metaKey', 'altKey'] as const) {
        const event = new KeyboardEvent('keydown', {
          ...keyEvent, bubbles: true, cancelable: true, [modifier]: true,
        });
        expect(section.dispatchEvent(event)).toBe(true);
        expect(event.defaultPrevented).toBe(false);
      }
    }
    expect(video.paused).toBe(true);
    expect(video.currentTime).toBe(20);
    expect(video.volume).toBe(0.4);
    expect(video.muted).toBe(false);
    expect(container.querySelector('.video-osd')).toBeNull();
  });

  it.each([
    ['Space', ' '], ['ArrowLeft', 'ArrowLeft'],
  ] as const)('cancels the episode countdown when %s resumes or replays video', (key, eventKey) => {
    vi.useFakeTimers();
    const next = nextEpisode();
    const select = vi.fn();
    const { container, video } = show(false, { previous: null, next, select });
    const section = container.querySelector<HTMLElement>('.video-workspace')!;
    fireEvent.ended(video);
    expect(container.querySelector('.video-next-toast')).toBeTruthy();
    section.focus();
    fireEvent.keyDown(section, { key: eventKey, code: key === 'Space' ? 'Space' : key });
    expect(container.querySelector('.video-next-toast')).toBeNull();
    act(() => { vi.advanceTimersByTime(3000); });
    expect(select).not.toHaveBeenCalled();
  });

  it('takes over Space on a closed speed control and leaves its open menu keyboard behavior intact', () => {
    const { video } = show();
    const speedControl = screen.getByRole('combobox');
    speedControl.focus();
    fireEvent.keyDown(speedControl, { key: ' ', code: 'Space' });
    expect(video.paused).toBe(false);
    expect(speedControl.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(speedControl);
    expect(speedControl.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(speedControl, { key: ' ', code: 'Space' });
    expect(speedControl.getAttribute('aria-expanded')).toBe('false');
    expect(video.paused).toBe(false);
  });

  it('does not activate a recently clicked episode button when Space controls playback', () => {
    const next = nextEpisode();
    const select = vi.fn();
    const { container, video } = show(false, { previous: null, next, select });
    const nextButton = screen.getByRole('button', { name: '下一集' });
    fireEvent.click(nextButton);
    expect(select).toHaveBeenCalledExactlyOnceWith(next);
    nextButton.focus();
    const space = new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true });
    let allowed = true;
    act(() => { allowed = nextButton.dispatchEvent(space); });
    expect(allowed).toBe(false);
    expect(select).toHaveBeenCalledExactlyOnceWith(next);
    expect(video.paused).toBe(false);
    expect(container.querySelector('.video-osd')?.textContent?.trim()).toBe('播放');
  });

  it('routes keyboard shortcuts only to the focused video pane', () => {
    const secondResource = { ...resource, id: `${resource.id}-second-pane` };
    const view = render(<>
      <VideoWorkspace workspaceId={workspaceId} paneId="p0" resource={resource} />
      <VideoWorkspace workspaceId={workspaceId} paneId="p1" resource={secondResource} />
    </>);
    const sections = view.container.querySelectorAll<HTMLElement>('.video-workspace');
    const videos = view.container.querySelectorAll('video');
    expect(sections).toHaveLength(2);
    expect(videos).toHaveLength(2);
    for (const video of videos) {
      Object.defineProperties(video, {
        duration: { configurable: true, value: 4000 }, readyState: { configurable: true, value: 4 },
        buffered: { configurable: true, value: { length: 0, start: () => 0, end: () => 0 } },
      });
      video.currentTime = 20;
      fireEvent.loadedMetadata(video);
    }
    sections[1].focus();
    fireEvent.keyDown(sections[1], { key: 'ArrowRight', code: 'ArrowRight' });
    expect(videos[0].currentTime).toBe(20);
    expect(videos[1].currentTime).toBe(25);
  });
});
