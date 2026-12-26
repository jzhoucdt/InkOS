// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { inkDb } from '../../db/inkDb';
import { DEEP_LINK_FALLBACK_TIMEOUT_MS, launchDesktopDeepLink } from '../../runtime/deepLink';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { FloatingPenBox } from '../FloatingPenBox';
import { RadialPenWheel } from '../RadialPenWheel';
import { TopBar } from '../TopBar';

const noop = () => undefined;

describe('streamlined TopBar, pen-box undo/redo visibility, and desktop deep-link fallback', () => {
  beforeEach(async () => {
    await inkDb.open();
    useInkStore.setState(useInkStore.getInitialState(), true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: noop, removeEventListener: noop }));
    window.history.replaceState({}, '', '/w/workspace-1');
  });

  afterEach(async () => {
    cleanup();
    vi.useRealTimers();
    await useInkStore.getState().flushPersistence();
    await inkDb.delete();
    window.history.replaceState({}, '', '/');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function renderTopBar(extra?: React.ReactNode) {
    const doc = newDocument('board', '测试工作区', 'workspace-1');
    useInkStore.setState({ documents: [doc], openTabIds: [doc.id], activeTabId: doc.id });
    return render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <TopBar
          document={doc}
          zoom={1}
          historyTarget={`board:${doc.id}`}
          onZoomChange={noop}
          onFit={noop}
          onOpen={noop}
          onSettings={noop}
          onCloudAuth={noop}
          onAbout={noop}
          onExport={noop}
          onCommand={noop}
          onScratchpad={noop}
          onAttachResource={noop}
        />
        {extra}
      </CanvasInteractionProvider>,
    );
  }

  it('trims the right top-bar capsule to Search, Share, Settings, and More Actions with zero duplication in ws-more-actions', () => {
    const { container } = renderTopBar();
    const rightCapsule = container.querySelector('.ws-capsule-right')!;
    const directActionLabels = Array.from(rightCapsule.querySelectorAll<HTMLButtonElement>('button')).map(
      (btn) => btn.getAttribute('aria-label') ?? btn.textContent?.trim(),
    );

    expect(directActionLabels).toEqual([
      '搜索 (Ctrl+K / Ctrl+F)',
      '分享',
      '设置',
      '更多操作',
    ]);
    expect(rightCapsule.textContent).not.toContain('在桌面端打开');

    // Open More Actions popover
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    const menu = screen.getByRole('group', { name: '更多操作' });
    const menuText = menu.textContent ?? '';

    // Secondary actions live exclusively in ws-more-actions
    expect(menuText).toContain('添加资料到工作区');
    expect(menuText).toContain('时光机');
    expect(menuText).toContain('引用清单');
    expect(menuText).toContain('导出');
    expect(menuText).toContain('在桌面端打开');
    expect(menuText).toContain('禅模式');

    // None of the four visible right-capsule actions repeat inside ws-more-actions
    const menuItems = Array.from(menu.querySelectorAll<HTMLButtonElement>('button[data-menu-item]'))
      .map((btn) => btn.textContent?.trim() ?? '');
    expect(menuItems.some((label) => label.includes('搜索与命令'))).toBe(false);
    expect(menuItems.some((label) => label === '分享')).toBe(false);
    expect(menuItems.some((label) => label === '设置')).toBe(false);
  });

  it('hides TopBar undo and redo when RadialPenWheel or FloatingPenBox is mounted and shows them when absent', () => {
    // Non-canvas pane (no pen wheel / floating pen box mounted) -> TopBar undo/redo visible
    const { rerender } = renderTopBar();
    expect(screen.getByRole('button', { name: '撤销 (Ctrl+Z)' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '重做 (Ctrl+Y)' })).toBeTruthy();

    // Mount RadialPenWheel -> TopBar undo/redo hidden
    const doc = useInkStore.getState().documents[0]!;
    rerender(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <TopBar
          document={doc}
          zoom={1}
          historyTarget={`board:${doc.id}`}
          onZoomChange={noop}
          onFit={noop}
          onOpen={noop}
          onSettings={noop}
          onCloudAuth={noop}
          onAbout={noop}
          onExport={noop}
          onCommand={noop}
          onScratchpad={noop}
        />
        <RadialPenWheel historyTarget={`board:${doc.id}`} />
      </CanvasInteractionProvider>,
    );
    const header = document.querySelector('header.ink-top-bar')!;
    expect(header.querySelector('button[aria-label="撤销 (Ctrl+Z)"]')).toBeNull();
    expect(header.querySelector('button[aria-label="重做 (Ctrl+Y)"]')).toBeNull();

    // Switch to FloatingPenBox (capsule style) -> TopBar undo/redo still hidden
    act(() => { useInkStore.setState({ penBoxStyle: 'capsule' }); });
    rerender(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <TopBar
          document={doc}
          zoom={1}
          historyTarget={`board:${doc.id}`}
          onZoomChange={noop}
          onFit={noop}
          onOpen={noop}
          onSettings={noop}
          onCloudAuth={noop}
          onAbout={noop}
          onExport={noop}
          onCommand={noop}
          onScratchpad={noop}
        />
        <FloatingPenBox historyTarget={`board:${doc.id}`} />
      </CanvasInteractionProvider>,
    );
    expect(header.querySelector('button[aria-label="撤销 (Ctrl+Z)"]')).toBeNull();
    expect(header.querySelector('button[aria-label="重做 (Ctrl+Y)"]')).toBeNull();

    // Unmount pen box -> TopBar undo/redo reappear
    rerender(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <TopBar
          document={doc}
          zoom={1}
          historyTarget={`board:${doc.id}`}
          onZoomChange={noop}
          onFit={noop}
          onOpen={noop}
          onSettings={noop}
          onCloudAuth={noop}
          onAbout={noop}
          onExport={noop}
          onCommand={noop}
          onScratchpad={noop}
        />
      </CanvasInteractionProvider>,
    );
    expect(header.querySelector('button[aria-label="撤销 (Ctrl+Z)"]')).not.toBeNull();
    expect(header.querySelector('button[aria-label="重做 (Ctrl+Y)"]')).not.toBeNull();
  });

  it('triggers a timeout-based fallback notice when desktop protocol launch does not blur the window', () => {
    vi.useFakeTimers();
    const navigate = vi.fn();
    const onFallback = vi.fn();

    launchDesktopDeepLink({
      targetUrl: 'https://canvas.folven.app/w/demo',
      navigate,
      onFallback,
    });

    expect(navigate).toHaveBeenCalledWith('inkos://open?url=https%3A%2F%2Fcanvas.folven.app%2Fw%2Fdemo');
    vi.advanceTimersByTime(DEEP_LINK_FALLBACK_TIMEOUT_MS - 1);
    expect(onFallback).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onFallback).toHaveBeenCalledOnce();
    expect(onFallback.mock.calls[0][0]).toMatchObject({
      targetUrl: 'https://canvas.folven.app/w/demo',
      deepLinkUrl: 'inkos://open?url=https%3A%2F%2Fcanvas.folven.app%2Fw%2Fdemo',
    });
  });

  it('cancels the fallback notice if the browser window blurs before the timeout', () => {
    vi.useFakeTimers();
    const navigate = vi.fn();
    const onFallback = vi.fn();

    launchDesktopDeepLink({
      targetUrl: 'https://canvas.folven.app/w/demo',
      navigate,
      onFallback,
    });

    window.dispatchEvent(new Event('blur'));
    vi.advanceTimersByTime(DEEP_LINK_FALLBACK_TIMEOUT_MS + 500);
    expect(onFallback).not.toHaveBeenCalled();
  });
});
