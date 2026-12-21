// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WindowControls, WindowDragRegion } from '../WindowControls';

const { nativeWindow, getCurrentWindow } = vi.hoisted(() => {
  const nativeWindow = {
    minimize: vi.fn(async () => undefined),
    toggleMaximize: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    isMaximized: vi.fn(async () => false),
    onResized: vi.fn<(listener: () => void) => Promise<() => void>>(),
  };
  return { nativeWindow, getCurrentWindow: vi.fn(() => nativeWindow) };
});

vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow }));

describe('Native window controls', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    nativeWindow.isMaximized.mockResolvedValue(false);
    nativeWindow.onResized.mockResolvedValue(() => undefined);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders neither controls nor drag targets in the browser', () => {
    const { container } = render(<><WindowDragRegion /><WindowControls /></>);
    expect(container.childElementCount).toBe(0);
    expect(getCurrentWindow).not.toHaveBeenCalled();
  });

  it.each([
    { userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)', platform: 'Linux armv8l', maxTouchPoints: 5 },
    { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', platform: 'iPhone', maxTouchPoints: 5 },
    { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)', platform: 'MacIntel', maxTouchPoints: 5 },
  ])('omits native chrome on mobile Tauri ($platform)', (mobile) => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    vi.spyOn(window, 'navigator', 'get').mockReturnValue(mobile as Navigator);
    const { container } = render(<><WindowDragRegion /><WindowControls /></>);
    expect(container.childElementCount).toBe(0);
    expect(getCurrentWindow).not.toHaveBeenCalled();
  });

  it('provides a dedicated drag surface and invokes native button actions', async () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    const { container } = render(<header><WindowDragRegion /><WindowControls /></header>);
    expect(container.querySelector('header > [data-tauri-drag-region]')).not.toBeNull();
    const group = screen.getByRole('group', { name: '窗口控制' });
    expect(group.closest('[data-tauri-drag-region]')).toBeNull();
    expect(group.querySelectorAll('button')).toHaveLength(3);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '最小化窗口' }));
      fireEvent.click(screen.getByRole('button', { name: '关闭窗口' }));
    });
    expect(nativeWindow.minimize).toHaveBeenCalledOnce();
    expect(nativeWindow.close).toHaveBeenCalledOnce();

    nativeWindow.isMaximized.mockResolvedValue(true);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '最大化窗口' })); });
    expect(nativeWindow.toggleMaximize).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: '还原窗口' })).toBeTruthy();
  });

  it('updates on native resize and removes the listener when the header unmounts', async () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    const unlisten = vi.fn();
    nativeWindow.onResized.mockResolvedValue(unlisten);
    nativeWindow.isMaximized.mockResolvedValue(true);
    const { unmount } = render(<WindowControls />);
    expect(await screen.findByRole('button', { name: '还原窗口' })).toBeTruthy();

    nativeWindow.isMaximized.mockResolvedValue(false);
    await act(async () => { nativeWindow.onResized.mock.calls[0][0](); });
    expect(screen.getByRole('button', { name: '最大化窗口' })).toBeTruthy();
    unmount();
    expect(unlisten).toHaveBeenCalledOnce();
  });
});
