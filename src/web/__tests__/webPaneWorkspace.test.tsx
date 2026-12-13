// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runtimeAdapter, TauriRuntimeAdapter } from '../../runtime/adapter';
import * as library from '../../store/library';
import * as anchors from '../../store/resourceAnchors';
import type { SpatialAnchor, WorkspaceResource } from '../../types/ink';
import { WebPaneWorkspace } from '../WebPaneWorkspace';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', async (original) => ({
  ...await original<typeof import('@tauri-apps/api/core')>(), invoke,
}));

const resource: WorkspaceResource = {
  kind: 'web', id: 'lecture', url: 'https://example.org/lesson', label: '讲义', createdAt: 1,
};
const props = { workspaceId: 'study', paneId: 'pane-1', resource };
const position = { url: 'https://example.org/detail', timestampSec: 72.8, scrollY: 250 };
const anchor: SpatialAnchor = {
  kind: 'web-anchor', targetId: 'doc:study', docId: 'study', resourceId: resource.id,
  bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 }, ...position,
};

function desktop() {
  Object.assign(runtimeAdapter, { webPane: new TauriRuntimeAdapter().webPane });
  const bounds = new DOMRect(20, 30, 640, 420);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(bounds);
  invoke.mockImplementation(async (command: string) => {
    if (command === 'web_pane_get_anchor') return position;
    if (command === 'web_pane_capture_region') return 'data:image/png;base64,AAAA';
  });
  return bounds;
}

beforeEach(() => {
  invoke.mockReset();
  vi.spyOn(anchors, 'captureResourceAnchor').mockResolvedValue(undefined);
  vi.spyOn(library, 'updateWorkspaceConfig').mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  Object.assign(runtimeAdapter, { webPane: undefined });
  vi.restoreAllMocks();
});

describe('web learning pane', () => {
  it.each([
    ['https://youtu.be/dQw4w9WgXcQ', 'https://www.youtube.com/embed/dQw4w9WgXcQ'],
    ['https://b23.tv/av123', 'https://player.bilibili.com/player.html?aid=123&autoplay=0'],
  ])('renders an official sandboxed player for %s with desktop guidance', (url, expected) => {
    const { container } = render(<WebPaneWorkspace {...props} resource={{ ...resource, url }} />);
    const iframe = screen.getByTitle(resource.label);
    expect(iframe.getAttribute('src')).toBe(expected);
    expect(iframe.getAttribute('sandbox')).toContain('allow-scripts');
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-top-navigation');
    expect(container.querySelector('video, source')).toBeNull();
    expect(screen.getByText(/InkOS 桌面版/)).toBeTruthy();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('offers an external link for ordinary sites and refuses unsafe input', () => {
    const { container } = render(<WebPaneWorkspace {...props} />);
    const link = screen.getByRole('link', { name: /新标签页/ });
    expect(link.getAttribute('href')).toBe(resource.url);
    expect(link.getAttribute('rel')).toContain('noopener');
    expect(container.querySelector('iframe')).toBeNull();
    expect(screen.getByText(/桌面版/)).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'javascript:alert(1)' } });
    fireEvent.click(screen.getByRole('button', { name: '前往' }));
    expect(screen.getByRole('alert').textContent).toContain('HTTP');
    expect(library.updateWorkspaceConfig).not.toHaveBeenCalled();
  });

  it('opens, resizes, navigates, saves, jumps inside an existing child and closes it', async () => {
    const bounds = desktop();
    const { container, unmount } = render(<WebPaneWorkspace {...props} />);
    const paneId = invoke.mock.calls[0][1].paneId;
    expect(invoke).toHaveBeenCalledWith('web_pane_open', {
      paneId, url: resource.url, bounds: { x: 20, y: 30, width: 640, height: 420 },
    });
    expect(container.querySelector('iframe')).toBeNull();
    bounds.width = 320;
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('web_pane_set_bounds', {
      paneId, bounds: { x: 20, y: 30, width: 320, height: 420 },
    }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'example.org/page2' } });
    fireEvent.click(screen.getByRole('button', { name: '前往' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('web_pane_navigate', { paneId, url: 'https://example.org/page2' }));
    expect(library.updateWorkspaceConfig).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: '将当前位置链接到画布' }));
    await waitFor(() => expect(anchors.captureResourceAnchor).toHaveBeenCalledWith('study', resource,
      { kind: 'web-anchor', ...position }, undefined, undefined));
    expect(invoke).toHaveBeenCalledWith('web_pane_get_anchor', { paneId });
    await act(async () => anchors.dispatchResourceJump('study', props.paneId, anchor));
    expect(invoke).toHaveBeenCalledWith('web_pane_seek_anchor', { paneId, anchor: position });
    expect(invoke.mock.calls.filter(([name]) => name === 'web_pane_open')).toHaveLength(1);
    unmount();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('web_pane_close', { paneId }));
  });

  it('replays a queued jump after mounting and keeps read-only resources immutable', async () => {
    desktop();
    anchors.dispatchResourceJump('study', props.paneId, anchor);
    render(<WebPaneWorkspace {...props} readOnly />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('web_pane_seek_anchor',
      { paneId: expect.any(String), anchor: position }));
    expect(screen.queryByRole('button', { name: '截取区域到画布' })).toBeNull();
    expect(library.updateWorkspaceConfig).not.toHaveBeenCalled();
  });

  it('closes a late native open even when its tab was removed during creation', async () => {
    desktop();
    let completeOpen!: () => void;
    invoke.mockImplementationOnce(() => new Promise<void>((resolve) => { completeOpen = resolve; }));
    const { unmount } = render(<WebPaneWorkspace {...props} />);
    const { paneId } = invoke.mock.calls[0][1];
    unmount();
    expect(invoke).toHaveBeenCalledOnce();
    completeOpen();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('web_pane_close', { paneId }));
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('records scroll-only pages without inventing a playback time', async () => {
    desktop();
    render(<WebPaneWorkspace {...props} />);
    invoke.mockResolvedValueOnce({ url: resource.url, scrollY: 432 });
    fireEvent.click(screen.getByRole('button', { name: '将当前位置链接到画布' }));
    await waitFor(() => expect(anchors.captureResourceAnchor).toHaveBeenCalledWith('study', resource, {
      kind: 'web-anchor', url: resource.url, scrollY: 432,
    }, undefined, undefined));
  });

  it('freezes only visible pixels, crops a reverse drag in physical pixels and saves a linked PNG', async () => {
    desktop();
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    const png = new Blob(['pixels'], { type: 'image/png' });
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (this: HTMLCanvasElement, callback) {
      expect([this.width, this.height]).toEqual([640, 420]);
      callback(png);
    });
    render(<WebPaneWorkspace {...props} />);
    fireEvent.click(screen.getByRole('button', { name: '截取区域到画布' }));
    const image = await screen.findByAltText('网页截图');
    Object.defineProperties(image, { naturalWidth: { value: 1280 }, naturalHeight: { value: 840 } });
    expect(invoke).toHaveBeenCalledWith('web_pane_capture_region', expect.objectContaining({ paneId: expect.any(String) }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('web_pane_set_bounds',
      expect.objectContaining({ bounds: { x: 0, y: 0, width: 0, height: 0 } })));
    const overlay = image.parentElement!;
    fireEvent.pointerDown(overlay, { pointerId: 1, button: 0, clientX: 500, clientY: 345 });
    fireEvent.pointerUp(overlay, { pointerId: 1, button: 0, clientX: 180, clientY: 135 });
    await waitFor(() => expect(anchors.captureResourceAnchor).toHaveBeenCalledWith(
      'study', resource, { kind: 'web-anchor', ...position }, png, undefined));
    expect(drawImage).toHaveBeenCalledWith(image, -320, -210);
    expect(screen.queryByAltText('网页截图')).toBeNull();
  });
});
