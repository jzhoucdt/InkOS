// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import stylesheet from '../windowControls.css?raw';
import { WindowControls, WindowDragRegion } from '../WindowControls';

const { nativeWindow, getCurrentWindow } = vi.hoisted(() => {
  const nativeWindow = {
    minimize: vi.fn(async () => undefined),
    toggleMaximize: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    isMaximized: vi.fn(async () => false),
    startDragging: vi.fn(async () => undefined),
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

  it('keeps workspace controls absolutely pinned above the drag surface', () => {
    const interactiveChildrenRule = stylesheet.match(
      /header:has\(> \.folven-window-drag-region\) > :not\([^)]*\)\s*\{([\s\S]*?)\}/,
    );
    expect(interactiveChildrenRule).not.toBeNull();
    expect(interactiveChildrenRule?.[1]).toContain('z-index: 1');
    expect(interactiveChildrenRule?.[1]).not.toMatch(/position\s*:/);
    expect(interactiveChildrenRule?.[0]).not.toContain('.ws-window-controls');
    expect(interactiveChildrenRule?.[0]).not.toContain('.ws-capsule-center');

    const controlsRule = stylesheet.match(
      /header\.ink-top-bar[^\{]*> \.ws-window-controls\s*\{([\s\S]*?)\}/,
    );
    expect(controlsRule).not.toBeNull();
    expect(controlsRule?.[1]).toMatch(/position\s*:\s*absolute/);
    expect(controlsRule?.[1]).toMatch(/right\s*:\s*0/);
    expect(controlsRule?.[1]).toMatch(/z-index\s*:\s*1/);
  });

  it('renders workspace controls as a direct header child beside the drag region', async () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    const { container } = render(<header className="ink-top-bar"><WindowDragRegion /><WindowControls className="ws-window-controls" /></header>);
    const header = container.querySelector('header.ink-top-bar');
    expect(header?.querySelector(':scope > .folven-window-drag-region')).not.toBeNull();
    const controls = header?.querySelector(':scope > .ws-window-controls');
    expect(controls).not.toBeNull();
    expect(controls?.querySelectorAll('button')).toHaveLength(3);
  });

  it('pins bookshelf controls to the window edge at desktop, medium, and mobile widths', () => {
    const desktopRule = stylesheet.match(
      /header\.lib-floating-topbar:has\(> \.folven-window-controls\) > \.folven-window-controls\s*\{([\s\S]*?)\}/,
    );
    expect(desktopRule?.[1]).toMatch(/right\s*:\s*-28px/);
    expect(desktopRule?.[1]).toMatch(/position\s*:\s*absolute/);
    expect(desktopRule?.[1]).toMatch(/top\s*:\s*50%/);

    const mediumRule = stylesheet.match(
      /@media \(768px <= width < 1200px\)\s*\{([\s\S]*?)\n\}/,
    );
    expect(mediumRule?.[1]).toContain('top: 16px');
    expect(mediumRule?.[1]).toContain('height: 26px');

    const mobileRule = stylesheet.match(
      /header\.lib-mobile-topbar:has\(> \.folven-window-controls\) > \.folven-window-controls\s*\{([\s\S]*?)\}/,
    );
    expect(mobileRule?.[1]).toMatch(/right\s*:\s*0/);
    expect(mobileRule?.[1]).toMatch(/top\s*:\s*50%/);
    expect(stylesheet).toMatch(/header\.lib-mobile-topbar:has\(> \.folven-window-controls\)\s*\{[^}]*padding-right:\s*calc\(16px \+ var\(--folven-native-controls-space\)\)/s);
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

  it('starts native dragging on primary pen pointerdown without duplicating mouse drag or hitting interactive controls', async () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    const { container } = render(
      <header>
        <WindowDragRegion />
        <button type="button">Toolbar</button>
      </header>,
    );
    const region = container.querySelector('.folven-window-drag-region')!;

    // Mouse relies on data-tauri-drag-region (no duplicate startDragging call)
    fireEvent.pointerDown(region, { pointerType: 'mouse', button: 0, isPrimary: true });
    expect(nativeWindow.startDragging).not.toHaveBeenCalled();

    // Windows Ink pen triggers native startDragging immediately
    await act(async () => {
      fireEvent.pointerDown(region, { pointerType: 'pen', button: 0, isPrimary: true });
    });
    expect(nativeWindow.startDragging).toHaveBeenCalledOnce();

    // Double-click toggles maximize
    await act(async () => { fireEvent.doubleClick(region); });
    expect(nativeWindow.toggleMaximize).toHaveBeenCalledOnce();

    // Secondary / non-primary pen contact is ignored
    fireEvent.pointerDown(region, { pointerType: 'pen', button: 2, isPrimary: true });
    fireEvent.pointerDown(region, { pointerType: 'pen', button: 0, isPrimary: false });
    expect(nativeWindow.startDragging).toHaveBeenCalledOnce();
    expect(stylesheet).toContain('touch-action: none');
  });
});
