// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { lazy, Suspense, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ModalErrorBoundary,
  PaneErrorBoundary,
  RootErrorBoundary,
  SharedViewErrorBoundary,
} from '../ErrorBoundary';
import { useInkStore } from '../../store/useInkStore';
import { App } from '../../App';

const mockInitializeLibrary = vi.hoisted(() => vi.fn());

vi.mock('../../store/library', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../store/library')>();
  return {
    ...actual,
    initializeLibrary: (...args: Parameters<typeof actual.initializeLibrary>) => mockInitializeLibrary(...args),
  };
});

function Bomb({ shouldThrow, message = 'Render exploded' }: { shouldThrow: () => boolean; message?: string }) {
  if (shouldThrow()) throw new Error(message);
  return <div data-testid="healthy-content">正常内容</div>;
}

describe('Tiered React 19 error boundaries', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mockInitializeLibrary.mockReset();
  });

  afterEach(() => {
    cleanup();
    consoleErrorSpy.mockRestore();
    vi.restoreAllMocks();
  });

  it('RootErrorBoundary catches render errors, hides details by default, copies details, and reloads', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const onReload = vi.fn();

    render(
      <RootErrorBoundary onReload={onReload}>
        <Bomb shouldThrow={() => true} message="Root fatal boom" />
      </RootErrorBoundary>,
    );

    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.getByText('素幅遇到了意外错误')).toBeTruthy();
    // Raw error details should be collapsed by default
    expect(screen.queryByText(/Root fatal boom/)).toBeNull();

    // Expand error details toggle
    const toggle = screen.getByRole('button', { name: /查看错误详情/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText(/Root fatal boom/)).toBeTruthy();

    // Copy error details
    fireEvent.click(screen.getByRole('button', { name: /复制错误信息/ }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    expect(writeText.mock.calls[0][0]).toContain('Root fatal boom');
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /已复制错误信息/ })).toBeTruthy();
    });

    // Reload app
    fireEvent.click(screen.getByRole('button', { name: /重新加载应用/ }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('PaneErrorBoundary isolates PDF/DOCX crashes, keeps sibling panes interactive, supports retry/close, and resets on docId change', () => {
    const onClosePane = vi.fn();
    let shouldThrow = true;

    function SplitWorkspaceHarness({ docId, kindLabel }: { docId: string; kindLabel: string }) {
      const [clicks, setClicks] = useState(0);
      return (
        <div>
          <button type="button" onClick={() => setClicks((c) => c + 1)}>
            相邻画布点击：{clicks}
          </button>
          <PaneErrorBoundary resetKey={docId} kindLabel={kindLabel} onClosePane={onClosePane}>
            <Bomb shouldThrow={() => shouldThrow} message={`${kindLabel} decode failure`} />
          </PaneErrorBoundary>
        </div>
      );
    }

    const { rerender } = render(<SplitWorkspaceHarness docId="pdf-1" kindLabel="PDF" />);

    expect(screen.getByText('此 PDF 面板加载遇到问题')).toBeTruthy();
    expect(screen.getByText(/其他面板可继续正常使用/)).toBeTruthy();
    expect(screen.queryByText(/PDF decode failure/)).toBeNull();

    // Adjacent pane remains interactive
    const siblingBtn = screen.getByRole('button', { name: /相邻画布点击：0/ });
    fireEvent.click(siblingBtn);
    expect(screen.getByRole('button', { name: /相邻画布点击：1/ })).toBeTruthy();

    // Close pane button triggers handler
    fireEvent.click(screen.getByRole('button', { name: '关闭面板' }));
    expect(onClosePane).toHaveBeenCalledTimes(1);

    // Retry recovers once the underlying error clears
    shouldThrow = false;
    fireEvent.click(screen.getByRole('button', { name: '重试加载' }));
    expect(screen.getByTestId('healthy-content')).toBeTruthy();

    // Crash a DOCX pane and verify resetKey (docId) change resets boundary automatically
    shouldThrow = true;
    rerender(<SplitWorkspaceHarness docId="docx-1" kindLabel="DOCX" />);
    expect(screen.getByText('此 DOCX 面板加载遇到问题')).toBeTruthy();

    shouldThrow = false;
    rerender(<SplitWorkspaceHarness docId="docx-2" kindLabel="DOCX" />);
    expect(screen.getByTestId('healthy-content')).toBeTruthy();
  });

  it('ModalErrorBoundary catches lazy modal failures and lets users dismiss or retry without crashing workspace', async () => {
    const LazyBrokenModal = lazy(async () => {
      throw new Error('ChunkLoadError: SettingsModal');
    });

    function WorkspaceWithModal() {
      const [open, setOpen] = useState(true);
      const [workspaceClicks, setWorkspaceClicks] = useState(0);
      return (
        <div>
          <button type="button" onClick={() => setWorkspaceClicks((c) => c + 1)}>
            工作区交互：{workspaceClicks}
          </button>
          {open && (
            <ModalErrorBoundary label="设置窗口" onClose={() => setOpen(false)}>
              <Suspense fallback={<div>正在加载设置…</div>}>
                <LazyBrokenModal />
              </Suspense>
            </ModalErrorBoundary>
          )}
        </div>
      );
    }

    render(<WorkspaceWithModal />);

    await waitFor(() => {
      expect(screen.getByText('设置窗口加载遇到问题')).toBeTruthy();
    });

    // Dismissing the broken modal closes it and leaves workspace interactive
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(screen.queryByText('设置窗口加载遇到问题')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /工作区交互：0/ }));
    expect(screen.getByRole('button', { name: /工作区交互：1/ })).toBeTruthy();
  });

  it('SharedViewErrorBoundary catches shared workspace crashes and supports close and retry', () => {
    const onClose = vi.fn();
    let shouldThrow = true;

    function SharedHarness() {
      return (
        <SharedViewErrorBoundary resetKey="share-token-1" onClose={onClose}>
          <Bomb shouldThrow={() => shouldThrow} message="Collab room crash" />
        </SharedViewErrorBoundary>
      );
    }

    render(<SharedHarness />);
    expect(screen.getByText('协作空间加载遇到问题')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '关闭协作视图' }));
    expect(onClose).toHaveBeenCalledTimes(1);

    shouldThrow = false;
    fireEvent.click(screen.getByRole('button', { name: '重试加载' }));
    expect(screen.getByTestId('healthy-content')).toBeTruthy();
  });

  it('App launch overlay displays a retryable startup error state when initializeLibrary rejects', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('matchMedia', vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })));
    useInkStore.setState({ ...useInkStore.getInitialState(), libraryReady: false, persistenceError: null }, true);

    mockInitializeLibrary
      .mockRejectedValueOnce(new Error('IndexedDB open failed: QuotaExceededError'))
      .mockImplementationOnce(async () => {
        useInkStore.setState({ libraryReady: true, persistenceError: null });
      });

    render(<App pathname="/" />);

    // Failure state replaces loading spinner
    await waitFor(() => {
      expect(screen.getByText('本地工作区加载失败')).toBeTruthy();
    });
    expect(screen.queryByText('正在载入书架与本地工作区…')).toBeNull();
    expect(document.querySelector('.ink-launch-progress-track')).toBeNull();

    // Error details hidden by default, expandable on click
    expect(screen.queryByText(/QuotaExceededError/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /查看错误详情/ }));
    expect(screen.getByText(/QuotaExceededError/)).toBeTruthy();

    // Retry clears error, re-runs initializeLibrary, and enters the app
    fireEvent.click(screen.getByRole('button', { name: '重试加载' }));
    await waitFor(() => {
      expect(mockInitializeLibrary).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(screen.queryByText('本地工作区加载失败')).toBeNull();
      expect(document.querySelector('.ink-launch-overlay')).toBeNull();
    });
    expect(useInkStore.getState().persistenceError).toBeNull();

    vi.unstubAllGlobals();
  }, 15000);
});
