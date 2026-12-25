// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { Channel } from '@tauri-apps/api/core';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runtimeAdapter, TauriRuntimeAdapter } from '../../runtime/adapter';
import * as library from '../../store/library';
import * as anchors from '../../store/resourceAnchors';
import type { SpatialAnchor, WorkspaceResource } from '../../types/ink';
import { Popover } from '../../components/Popover';
import { WebPaneWorkspace } from '../WebPaneWorkspace';

const invoke = vi.fn();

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
  mockIPC(invoke);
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

afterEach(async () => {
  await act(async () => cleanup());
  clearMocks();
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
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-popups');
    expect(container.querySelector('video, source')).toBeNull();
    expect(screen.queryByRole('button', { name: '后退' })).toBeNull();
    expect(screen.queryByRole('button', { name: '在系统浏览器中打开' })).toBeNull();
    expect(screen.getByText(/素幅 桌面版/)).toBeTruthy();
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
      paneId, url: resource.url, bounds: { x: 20, y: 30, width: 640, height: 420 }, onNavigation: expect.any(Channel),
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

  it('freezes a native child while a top-bar popover is open and restores it after close', async () => {
    desktop();
    render(<><WebPaneWorkspace {...props} /><Popover label="更多操作" trigger={<span>menu</span>}><button type="button">item</button></Popover></>);
    const paneId = invoke.mock.calls.find(([name]) => name === 'web_pane_open')?.[1].paneId;
    expect(paneId).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('web_pane_set_bounds', {
      paneId, bounds: { x: 0, y: 0, width: 0, height: 0 },
    }));
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('web_pane_set_bounds', {
      paneId, bounds: { x: 20, y: 30, width: 640, height: 420 },
    }));
  });

  it('tracks the child URL and controls its history without writing read-only resources', async () => {
    desktop();
    render(<WebPaneWorkspace {...props} readOnly />);
    const { paneId, onNavigation } = invoke.mock.calls[0][1];
    const back = screen.getByRole<HTMLButtonElement>('button', { name: '后退' });
    const forward = screen.getByRole<HTMLButtonElement>('button', { name: '前进' });
    expect(back.disabled).toBe(true);
    expect(forward.disabled).toBe(true);
    act(() => onNavigation.onmessage({ url: position.url, canGoBack: true, canGoForward: false }));
    expect(screen.getByDisplayValue(position.url)).toBeTruthy();
    expect(back.disabled).toBe(false);
    expect(forward.disabled).toBe(true);
    fireEvent.click(back);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('web_pane_navigate', { paneId, action: 'back' }));
    act(() => onNavigation.onmessage({ url: resource.url, canGoBack: false, canGoForward: true }));
    expect(screen.getByDisplayValue(resource.url!)).toBeTruthy();
    expect(back.disabled).toBe(true);
    fireEvent.click(forward);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('web_pane_navigate', { paneId, action: 'forward' }));
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('web_pane_navigate', { paneId, action: 'reload' }));
    expect(invoke).toHaveBeenCalledTimes(4);
    expect(library.updateWorkspaceConfig).not.toHaveBeenCalled();
  });

  it('does not overwrite drafts, accept unsafe locations or apply a replaced pane’s events', () => {
    desktop();
    const { rerender } = render(<WebPaneWorkspace {...props} />);
    const { onNavigation } = invoke.mock.calls[0][1];
    const address = screen.getByRole<HTMLInputElement>('textbox');
    fireEvent.change(address, { target: { value: 'example.org/draft' } });
    act(() => onNavigation.onmessage({ url: position.url, canGoBack: true, canGoForward: false }));
    expect(address.value).toBe('example.org/draft');
    fireEvent.keyDown(address, { key: 'Escape' });
    expect(address.value).toBe(position.url);
    for (const url of ['javascript:alert(1)', 'file:///local', 'http://127.1', 'tauri://localhost/']) {
      act(() => onNavigation.onmessage({ url, canGoBack: false, canGoForward: true }));
      expect(address.value).toBe(position.url);
      fireEvent.change(address, { target: { value: url } });
      fireEvent.click(screen.getByRole('button', { name: '前往' }));
      expect(screen.getByRole('alert').textContent).toContain('HTTP');
      fireEvent.keyDown(address, { key: 'Escape' });
    }
    expect(invoke).toHaveBeenCalledOnce();
    rerender(<WebPaneWorkspace {...props} resource={{ ...resource, id: 'next', url: 'http://example.net/' }} />);
    expect(invoke.mock.calls[1][1].url).toBe('http://example.net/');
    act(() => onNavigation.onmessage({ url: position.url, canGoBack: true, canGoForward: false }));
    expect(screen.getByDisplayValue('http://example.net/')).toBeTruthy();
    expect(library.updateWorkspaceConfig).not.toHaveBeenCalled();
  });

  it('opens the live native pane in the system browser by ID only, never the resource or draft', async () => {
    desktop();
    const popup = vi.spyOn(window, 'open').mockReturnValue(null);
    render(<WebPaneWorkspace {...props} readOnly />);
    const { paneId, onNavigation } = invoke.mock.calls[0][1];
    act(() => onNavigation.onmessage({ url: position.url, canGoBack: true, canGoForward: false }));
    const draft = 'https://example.net/unsaved';
    fireEvent.change(screen.getByRole('textbox'), { target: { value: draft } });
    const external = screen.getByRole<HTMLButtonElement>('button', { name: '在系统浏览器中打开' });
    fireEvent.click(external);
    expect(external.disabled).toBe(true);
    await waitFor(() => expect(external.disabled).toBe(false));
    expect(invoke).toHaveBeenLastCalledWith('web_pane_open_external', { paneId });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(screen.getByDisplayValue(draft)).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
    expect(popup).not.toHaveBeenCalled();
    expect(library.updateWorkspaceConfig).not.toHaveBeenCalled();
  });

  it('disables external opening without a page and never falls back to a popup on native errors', async () => {
    desktop();
    const popup = vi.spyOn(window, 'open').mockReturnValue(null);
    const { rerender } = render(<WebPaneWorkspace {...props} resource={{ ...resource, id: 'empty', url: '' }} />);
    const external = () => screen.getByRole<HTMLButtonElement>('button', { name: '在系统浏览器中打开' });
    expect(external().disabled).toBe(true);
    expect(invoke).not.toHaveBeenCalled();
    rerender(<WebPaneWorkspace {...props} />);
    invoke.mockRejectedValueOnce(new Error('not public'));
    fireEvent.click(external());
    expect((await screen.findByRole('alert')).textContent).toContain('无法在系统浏览器中打开');
    expect(external().disabled).toBe(false);
    expect(popup).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('reports a failed history command without replacing the child or saving the current page', async () => {
    desktop();
    render(<WebPaneWorkspace {...props} />);
    const { onNavigation } = invoke.mock.calls[0][1];
    act(() => onNavigation.onmessage({ url: position.url }));
    invoke.mockRejectedValueOnce(new Error('closed'));
    fireEvent.click(screen.getByRole('button', { name: '后退' }));
    expect((await screen.findByRole('alert')).textContent).toContain('导航失败');
    expect(screen.getByDisplayValue(position.url)).toBeTruthy();
    expect(library.updateWorkspaceConfig).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledTimes(2);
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
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '刷新' }).disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '在系统浏览器中打开' }).disabled).toBe(true);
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
