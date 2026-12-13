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
import { VideoWorkspace } from '../VideoWorkspace';

const workspaceId = 'video-workspace';
const resource: WorkspaceResource = {
  id: 'lesson', kind: 'video', label: '示例课程', createdAt: 1, blobId: 'f'.repeat(64),
};
const paneId = 'p0';
const dispose = vi.fn();
let rotate: (url: string) => void;
vi.mock('../videoRangeSource', () => ({
  createVideoRangeSource: (_hash: string, _sync: unknown, onUrl: (url: string) => void) => {
    rotate = onUrl;
    onUrl('https://media.example.test/video');
    return { ready: Promise.resolve(), dispose };
  },
}));

beforeEach(async () => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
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
  await useInkStore.getState().flushPersistence();
  await inkDb.delete();
  vi.restoreAllMocks();
  dispose.mockClear();
});

function show(readOnly = false) {
  const view = render(<VideoWorkspace {...{ workspaceId, paneId, resource, readOnly }} />);
  const video = view.container.querySelector('video')!;
  Object.defineProperties(video, {
    duration: { value: 4000 }, readyState: { value: 4 },
    buffered: { value: { length: 2, start: (i: number) => i * 200, end: (i: number) => i * 200 + 100 } },
  });
  fireEvent.loadedMetadata(video);
  return { video, ...view };
}

function seek(video: HTMLVideoElement, seconds: number) {
  video.currentTime = seconds;
  fireEvent.timeUpdate(video);
}

describe('VideoWorkspace', () => {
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
});
