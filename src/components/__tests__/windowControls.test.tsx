// @vitest-environment jsdom
import { act, cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react';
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

const windowsUserAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';

function mockNavigator(platform: string, userAgent: string, maxTouchPoints = 0) {
  vi.spyOn(window, 'navigator', 'get').mockReturnValue({ platform, userAgent, maxTouchPoints } as Navigator);
}

function getAppRegionSelectors(mode: 'drag' | 'no-drag') {
  const declarations = new RegExp(`^\\s*app-region\\s*:\\s*${mode}\\s*;`, 'm');
  const prefixedDeclarations = new RegExp(`^\\s*-webkit-app-region\\s*:\\s*${mode}\\s*;`, 'm');
  return [...stylesheet.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, , body]) => declarations.test(body) && prefixedDeclarations.test(body))
    .map(([, selectors]) => selectors.trim())
    .join('\n');
}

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
    mockNavigator('Win32', windowsUserAgent);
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
    mockNavigator(mobile.platform, mobile.userAgent, mobile.maxTouchPoints);
    const { container } = render(<><WindowDragRegion /><WindowControls /></>);
    expect(container.childElementCount).toBe(0);
    expect(getCurrentWindow).not.toHaveBeenCalled();
  });

  it('provides a dedicated drag surface and invokes native button actions', async () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    mockNavigator('Win32', windowsUserAgent);
    const { container } = render(<header><WindowDragRegion /><WindowControls /></header>);
    expect(container.querySelector('header > [data-window-drag-mode="native-region"]')).not.toBeNull();
    const group = screen.getByRole('group', { name: '窗口控制' });
    expect(group.closest('.folven-window-drag-region')).toBeNull();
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

  it('excludes native controls from generic drag-host stacking rules', () => {
    expect(stylesheet).toMatch(/\.folven-window-drag-host:has\(> \.folven-window-drag-region\) > :not\(\.folven-window-drag-region, \.folven-window-controls\)/);
    expect(stylesheet).toMatch(/header:has\(> \.folven-window-drag-region\) > :not\(\.folven-window-drag-region, \.folven-window-controls\)/);
    expect(stylesheet).toMatch(/:where\([^)]*\.ink-launch-window-controls[^)]*\)[\s\S]*z-index:\s*61/);
  });

  it('declares native CSS dragging only on the dedicated Windows region', () => {
    expect(getAppRegionSelectors('drag')).toBe('.folven-window-drag-region[data-window-drag-mode="native-region"]');
  });

  it('excludes controls, host content, dialogs, and floating panels from native dragging', () => {
    const selectors = getAppRegionSelectors('no-drag');
    expect(selectors).toMatch(/\.folven-window-controls\s*(?:,|\)|$)/m);
    expect(selectors).toContain('.folven-window-controls > button');
    expect(selectors).toMatch(/header:has\([^\n]+> :not\(\.folven-window-drag-region\b/);
    expect(selectors).toMatch(/\.folven-window-drag-host:has\([^\n]+> :not\(\.folven-window-drag-region\b/);
    expect(selectors).toMatch(/\.shared-standalone-shell:has\([^\n]+> :not\(\.folven-window-drag-region\b/);
    expect(selectors).toContain('.zen-exit-pill');
    expect(selectors).toMatch(/\bdialog\b/);
    expect(selectors).toContain('.ink-popover-panel');
    expect(selectors).toContain('.ink-spotlight-backdrop');
    expect(selectors).toContain('.ink-spotlight-scrim');
    expect(selectors).toContain('[data-no-drag]');
  });

  it('keeps the modal backdrop and Aliyun captcha overlays interactive', () => {
    const selectors = getAppRegionSelectors('no-drag');
    expect(selectors).toContain(':root:has(dialog:modal, dialog[data-cloud-captcha]) .folven-window-drag-region[data-window-drag-mode="native-region"]');
    expect(selectors).toContain('#aliyunCaptcha-mask');
    expect(selectors).toContain('#aliyunCaptcha-window-popup');
  });

  it('extends workspace and bookshelf drag surfaces through top-bar blank space', () => {
    expect(stylesheet).toMatch(/header\.ink-top-bar\[data-workspace-stage="true"\] > \.folven-window-drag-region[\s\S]*top:\s*-14px[\s\S]*bottom:\s*0[\s\S]*left:\s*-12px/);
    expect(stylesheet).toMatch(/header\.lib-floating-topbar > \.folven-window-drag-region[\s\S]*top:\s*-14px[\s\S]*bottom:\s*0[\s\S]*left:\s*-284px/);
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

  it.each([
    { source: 'platform', platform: 'Win32', userAgent: 'Mozilla/5.0' },
    { source: 'user agent', platform: '', userAgent: windowsUserAgent },
  ])('lets WebView2 handle dragging and double-click on Windows ($source)', ({ platform, userAgent }) => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    mockNavigator(platform, userAgent);
    const { container } = render(<WindowDragRegion />);
    const region = container.querySelector('.folven-window-drag-region')!;
    expect(region.getAttribute('data-window-drag-mode')).toBe('native-region');
    expect(region.hasAttribute('data-tauri-drag-region')).toBe(false);
    expect(region.getAttribute('aria-hidden')).toBe('true');

    for (const pointerType of ['mouse', 'pen', 'touch']) {
      expect(fireEvent.pointerDown(region, { pointerType, button: 0, isPrimary: true })).toBe(true);
    }
    expect(fireEvent.mouseDown(region, { button: 0 })).toBe(true);
    expect(fireEvent.doubleClick(region)).toBe(true);

    expect(getCurrentWindow).not.toHaveBeenCalled();
    expect(nativeWindow.startDragging).not.toHaveBeenCalled();
    expect(nativeWindow.toggleMaximize).not.toHaveBeenCalled();
  });

  describe.each([
    { os: 'macOS', platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)' },
    { os: 'Linux', platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' },
  ])('Tauri drag fallback on $os', ({ platform, userAgent }) => {
    beforeEach(() => {
      vi.stubGlobal('__TAURI_INTERNALS__', {});
      mockNavigator(platform, userAgent);
    });

    it('lets Tauri handle mouse dragging and double-click', () => {
      const { container } = render(<WindowDragRegion />);
      const region = container.querySelector('.folven-window-drag-region')!;
      expect(region.hasAttribute('data-tauri-drag-region')).toBe(true);
      expect(region.hasAttribute('data-window-drag-mode')).toBe(false);

      expect(fireEvent.pointerDown(region, { pointerType: 'mouse', button: 0, isPrimary: true })).toBe(true);
      expect(fireEvent.mouseDown(region, { button: 0 })).toBe(true);
      expect(fireEvent.doubleClick(region)).toBe(true);

      expect(nativeWindow.startDragging).not.toHaveBeenCalled();
      expect(nativeWindow.toggleMaximize).not.toHaveBeenCalled();
    });

    it.each(['pen', 'touch'])('starts dragging once and prevents default for primary %s input', async (pointerType) => {
      const { container } = render(<WindowDragRegion />);
      const region = container.querySelector('.folven-window-drag-region')!;
      const event = createEvent.pointerDown(region, { pointerType, button: 0, isPrimary: true });
      const preventDefault = vi.spyOn(event, 'preventDefault');

      await act(async () => {
        fireEvent(region, event);
      });

      expect(preventDefault).toHaveBeenCalledOnce();
      expect(event.defaultPrevented).toBe(true);
      expect(nativeWindow.startDragging).toHaveBeenCalledOnce();
      expect(stylesheet).toContain('touch-action: none');
    });

    it('ignores non-primary contacts, non-left buttons and interactive descendants without canceling them', () => {
      const { container } = render(<WindowDragRegion />);
      const region = container.querySelector('.folven-window-drag-region')!;
      const interactiveChild = document.createElement('button');
      region.append(interactiveChild);

      expect(fireEvent.pointerDown(region, { pointerType: 'pen', button: 2, isPrimary: true })).toBe(true);
      expect(fireEvent.pointerDown(region, { pointerType: 'pen', button: 0, isPrimary: false })).toBe(true);
      expect(fireEvent.pointerDown(interactiveChild, { pointerType: 'pen', button: 0, isPrimary: true })).toBe(true);
      expect(nativeWindow.startDragging).not.toHaveBeenCalled();
    });
  });
});
