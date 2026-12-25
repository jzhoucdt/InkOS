// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { dispatchResourceJump } from '../../store/resourceAnchors';
import { useCollabStore } from '../../store/collabStore';
import { useInkStore } from '../../store/useInkStore';
import type { WorkspaceResource } from '../../types/ink';
import { VideoWorkspace } from '../VideoWorkspace';
import { getVideoResumeKeys } from '../videoResumeMemory';

const serverUrl = 'https://sync.example.test';
const localSha = 'a'.repeat(64);
const localResource: WorkspaceResource = {
  id: 'vid-local',
  kind: 'video',
  label: '本地课程.mp4',
  blobId: localSha,
  mimeType: 'video/mp4',
  createdAt: 1,
};
const baiduResource: WorkspaceResource = {
  id: 'vid-baidu',
  kind: 'video',
  label: '网盘课程.mp4',
  mimeType: 'video/mp4',
  externalSource: { provider: 'baidu', fsId: '998877', path: '/courses/lecture1.mp4' },
  createdAt: 2,
};

function setVideoDuration(video: HTMLVideoElement, duration: number) {
  Object.defineProperty(video, 'duration', { configurable: true, value: duration });
}

beforeEach(async () => {
  window.localStorage.clear();
  await inkDb.open();
  vi.spyOn(inkDb.blobs, 'get').mockResolvedValue({
    sha256: localSha,
    blob: new Blob(['fake-video'], { type: 'video/mp4' }),
  });
  const { workspaceSettings } = useInkStore.getInitialState();
  useInkStore.setState({ workspaceSettings: { ...workspaceSettings, serverUrl, authToken: 'token', syncEnabled: true } });
  useCollabStore.setState(useCollabStore.getInitialState(), true);
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:local-video');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
});

afterEach(async () => {
  cleanup();
  window.localStorage.clear();
  useInkStore.setState(useInkStore.getInitialState(), true);
  useCollabStore.setState(useCollabStore.getInitialState(), true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Video playback resume memory (续播记忆)', () => {
  it('persists playback position for local video and auto-resumes with one-click restart', async () => {
    const first = render(<VideoWorkspace workspaceId="ws-1" paneId="p0" resource={localResource} />);
    const video = await waitFor(() => {
      const el = first.container.querySelector('video');
      expect(el?.src).toBe('blob:local-video');
      return el!;
    });

    setVideoDuration(video, 600);
    fireEvent.loadedMetadata(video);
    video.currentTime = 125;
    fireEvent.pause(video);
    vi.useFakeTimers();
    first.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
    vi.useRealTimers();

    const keys = getVideoResumeKeys('ws-1', localResource);
    expect(JSON.parse(window.localStorage.getItem(keys[0]) ?? '{}')).toEqual(
      expect.objectContaining({ currentTime: 125, duration: 600 }),
    );

    const reopened = render(<VideoWorkspace workspaceId="ws-1" paneId="p0" resource={localResource} />);
    const resumedVideo = await waitFor(() => {
      const el = reopened.container.querySelector('video');
      expect(el?.src).toBe('blob:local-video');
      return el!;
    });
    setVideoDuration(resumedVideo, 600);
    fireEvent.loadedMetadata(resumedVideo);

    expect(resumedVideo).not.toBe(video);
    expect(video.hasAttribute('src')).toBe(false);
    expect(resumedVideo.currentTime).toBe(125);
    expect(screen.getByText(/已续播至 02:05/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '从头播放' }));
    expect(resumedVideo.currentTime).toBe(0);
    expect(screen.queryByText(/已续播至/)).toBeNull();
    expect(window.localStorage.getItem(keys[0])).toBeNull();
  });

  it('periodically saves playback and restores the last valid time after disconnect and retry', async () => {
    const view = render(<VideoWorkspace workspaceId="ws-retry" paneId="p0" resource={localResource} />);
    const video = await waitFor(() => {
      const el = view.container.querySelector('video');
      expect(el?.src).toBe('blob:local-video');
      return el!;
    });
    setVideoDuration(video, 600);
    fireEvent.loadedMetadata(video);
    vi.useFakeTimers();
    video.currentTime = 83;
    fireEvent.play(video);
    await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
    const keys = getVideoResumeKeys('ws-retry', localResource);
    expect(JSON.parse(window.localStorage.getItem(keys[0]) ?? '{}').currentTime).toBe(83);

    video.currentTime = 91;
    fireEvent.waiting(video);
    video.currentTime = 0;
    fireEvent.error(video);
    expect(JSON.parse(window.localStorage.getItem(keys[0]) ?? '{}').currentTime).toBe(91);

    vi.useRealTimers();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(video.getAttribute('src')).toBe('blob:local-video'));
    setVideoDuration(video, 600);
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(91);
    vi.useRealTimers();
  });

  it('persists and restores external Baidu stream video position and honors explicit timestamp jumps first', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(() => Promise.resolve(
      Response.json({ ticket: 'tk', stream_url: '/api/integrations/baidu/stream/998877?ticket=tk', expires_in: 900 }),
    )));

    // Pre-save position at 240s out of 1000s
    const keys = getVideoResumeKeys('ws-ext', baiduResource);
    window.localStorage.setItem(keys[0], JSON.stringify({ currentTime: 240, duration: 1000, updatedAt: Date.now() }));

    // Trigger an explicit timestamp jump to 45s BEFORE mounting / loadedmetadata
    dispatchResourceJump('ws-ext', 'p0', {
      docId: 'ws-ext',
      targetId: 'doc:ws-ext',
      resourceId: baiduResource.id,
      kind: 'video-timestamp',
      timestampSec: 45,
      bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
    });

    const view = render(<VideoWorkspace workspaceId="ws-ext" paneId="p0" resource={baiduResource} />);
    const video = await waitFor(() => {
      const el = view.container.querySelector('video');
      expect(el?.src).toContain('/api/integrations/baidu/stream/998877?ticket=tk');
      return el!;
    });
    setVideoDuration(video, 1000);
    fireEvent.loadedMetadata(video);

    // Explicit jump target MUST override saved resume position
    expect(video.currentTime).toBe(45);
    expect(screen.queryByText(/已续播至/)).toBeNull();
  });

  it('resets saved position when video reaches ended or within the last 5 seconds (>= 98%)', async () => {
    const view = render(<VideoWorkspace workspaceId="ws-ended" paneId="p0" resource={localResource} />);
    const video = await waitFor(() => {
      const el = view.container.querySelector('video');
      expect(el?.src).toBe('blob:local-video');
      return el!;
    });

    setVideoDuration(video, 200);
    fireEvent.loadedMetadata(video);

    // Save at 60s via seeked
    video.currentTime = 60;
    fireEvent.seeked(video);
    const keys = getVideoResumeKeys('ws-ended', localResource);
    expect(window.localStorage.getItem(keys[0])).not.toBeNull();

    // Near-end (196s >= 200 - 5) clears saved resume position
    video.currentTime = 196;
    fireEvent.timeUpdate(video);
    expect(window.localStorage.getItem(keys[0])).toBeNull();

    // Re-save at 50s then trigger ended
    video.currentTime = 50;
    fireEvent.pause(video);
    expect(window.localStorage.getItem(keys[0])).not.toBeNull();

    await act(async () => {
      fireEvent.ended(video);
    });
    expect(window.localStorage.getItem(keys[0])).toBeNull();
  });
});
