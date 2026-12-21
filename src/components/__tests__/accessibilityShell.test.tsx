// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { getLibraryFilterTitle, LibraryView } from '../LibraryView';
import { VersionUpdateBanner } from '../VersionUpdateBanner';
import { announceLiveMessage, LiveAnnouncer } from '../LiveAnnouncer';
import { DEFAULT_APP_TITLE, formatDocumentTitle, useDocumentTitle } from '../../runtime/useDocumentTitle';
import { LiquidModal } from '../../ui/glass/LiquidModal';
import type { DesktopUpdaterController } from '../../runtime/useDesktopUpdater';
import { useCollabStore } from '../../store/collabStore';
import { useInkStore } from '../../store/useInkStore';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { StudyWorkspaceView } from '../StudyWorkspaceView';
import type { Folder, InkDocument } from '../../types/ink';
import markdownNoteStyles from '../markdownNoteLayer.css?raw';
import liquidModalStyles from '../../ui/glass/liquidModal.css?raw';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createDoc(overrides: Partial<InkDocument> = {}): InkDocument {
  return {
    id: 'ws-a11y-1',
    title: '量子力学导论',
    kind: 'board',
    createdAt: 1,
    updatedAt: 1,
    lastOpenedAt: 1,
    folderId: null,
    parentWorkspaceId: null,
    tags: [],
    starred: false,
    pinned: false,
    trashedAt: null,
    syncState: 'local-only',
    readingState: { zoom: 1, page: 1 },
    workspace: { mode: 'workspace', resources: [], dockPreset: 'single' },
    ...overrides,
  } as InkDocument;
}

describe('Folven Canvas accessibility shell', () => {
  beforeEach(() => {
    document.title = DEFAULT_APP_TITLE;
    useCollabStore.setState({ mode: 'idle', workspaceId: null });
    useInkStore.setState({
      documents: [],
      folders: [],
      recentIds: [],
      activeTabId: null,
      libraryReady: true,
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    useCollabStore.setState({ mode: 'idle', workspaceId: null });
    document.body.innerHTML = '';
  });

  it('does not render a nested <main> landmark inside LibraryView', () => {
    const { container } = render(
      <CanvasInteractionProvider onOpenPdf={vi.fn()}>
        <main className="ink-workspace">
          <LibraryView
            filter={{ kind: 'all' }}
            onFilter={vi.fn()}
            onOpen={vi.fn()}
            onExport={vi.fn()}
            onSync={vi.fn()}
            onCloudAuth={vi.fn()}
          />
        </main>
      </CanvasInteractionProvider>,
    );

    expect(container.querySelectorAll('main')).toHaveLength(1);
    expect(container.querySelector('div.lib-fullbleed-stage')).not.toBeNull();
    expect(container.querySelector('main.lib-fullbleed-stage')).toBeNull();
  });

  it('places role="status" on an inner span rather than on h2 in VersionUpdateBanner', () => {
    const updater = {
      supported: true,
      available: true,
      showBanner: true,
      currentVersion: '0.9.0',
      update: { version: '0.9.1', notes: 'Bug fixes' },
      installing: false,
      readyToRestart: false,
      installerStarted: false,
      compatibilityChecking: false,
      selfHostedBlocked: null,
      installError: null,
      progress: null,
      check: vi.fn(),
      install: vi.fn(),
      restartToApply: vi.fn(),
      dismissBanner: vi.fn(),
    } as unknown as DesktopUpdaterController;

    const { container } = render(<VersionUpdateBanner updater={updater} onDismiss={vi.fn()} />);
    const heading = container.querySelector('h2');
    expect(heading).not.toBeNull();
    expect(heading?.getAttribute('role')).toBeNull();
    const statusSpan = heading?.querySelector('span[role="status"]');
    expect(statusSpan?.textContent).toBe('发现 素幅 新版本');
  });

  it('renders a visually hidden h1 in StudyWorkspaceView for personal workspaces and omits duplicate h1 in guest mode', () => {
    const doc = createDoc({ title: '线性代数笔记' });
    useInkStore.setState({ documents: [doc], activeTabId: doc.id });

    const { container, rerender } = render(
      <CanvasInteractionProvider onOpenPdf={vi.fn()}>
        <StudyWorkspaceView doc={doc} documents={[doc]} />
      </CanvasInteractionProvider>,
    );

    const h1 = container.querySelector('h1');
    expect(h1).not.toBeNull();
    expect(h1?.classList.contains('sr-only')).toBe(true);
    expect(h1?.textContent).toBe('线性代数笔记');
    const h2Texts = Array.from(container.querySelectorAll('h2')).map((el) => el.textContent);
    expect(h2Texts).toContain('当前工作区暂无资料或画布');

    act(() => {
      useCollabStore.setState({ mode: 'guest', workspaceId: doc.id });
    });
    rerender(
      <CanvasInteractionProvider onOpenPdf={vi.fn()}>
        <StudyWorkspaceView doc={doc} documents={[doc]} />
      </CanvasInteractionProvider>,
    );
    expect(container.querySelector('h1')).toBeNull();
  });

  it('updates document.title dynamically via useDocumentTitle across filters, folders, and workspaces', () => {
    const folders: Folder[] = [{ id: 'f-1', name: '物理讲义', parentId: null, createdAt: 1, updatedAt: 1 }];
    expect(getLibraryFilterTitle({ kind: 'all' }, folders)).toBe('全部文档');
    expect(getLibraryFilterTitle({ kind: 'recent' }, folders)).toBe('最近打开');
    expect(getLibraryFilterTitle({ kind: 'starred' }, folders)).toBe('收藏');
    expect(getLibraryFilterTitle({ kind: 'trash' }, folders)).toBe('回收站');
    expect(getLibraryFilterTitle({ kind: 'shared' }, folders)).toBe('与我共享');
    expect(getLibraryFilterTitle({ kind: 'tag', value: '量子' }, folders)).toBe('#量子');
    expect(getLibraryFilterTitle({ kind: 'folder', value: 'f-1' }, folders)).toBe('物理讲义');
    expect(formatDocumentTitle(null)).toBe(DEFAULT_APP_TITLE);

    function TitleHarness({ title }: { title: string | null }) {
      useDocumentTitle(title);
      return null;
    }

    const { rerender } = render(<TitleHarness title={getLibraryFilterTitle({ kind: 'folder', value: 'f-1' }, folders)} />);
    expect(document.title).toBe(`物理讲义 · ${DEFAULT_APP_TITLE}`);

    rerender(<TitleHarness title="Transformer 论文批注" />);
    expect(document.title).toBe(`Transformer 论文批注 · ${DEFAULT_APP_TITLE}`);

    rerender(<TitleHarness title={null} />);
    expect(document.title).toBe(DEFAULT_APP_TITLE);
  });

  it('mounts polite and assertive regions in LiveAnnouncer and re-announces repeated messages', async () => {
    vi.useFakeTimers();
    const mount = document.createElement('div');
    document.body.appendChild(mount);
    const root: Root = createRoot(mount);

    await act(async () => {
      root.render(<LiveAnnouncer />);
    });

    const polite = mount.querySelector('[data-testid="live-announcer-polite"]');
    const assertive = mount.querySelector('[data-testid="live-announcer-assertive"]');
    expect(polite?.getAttribute('role')).toBe('status');
    expect(polite?.getAttribute('aria-live')).toBe('polite');
    expect(assertive?.getAttribute('role')).toBe('alert');
    expect(assertive?.getAttribute('aria-live')).toBe('assertive');

    await act(async () => {
      announceLiveMessage('已保存工作区', 'polite');
    });
    expect(polite?.textContent).toBe('已保存工作区');

    await act(async () => {
      announceLiveMessage('已保存工作区', 'polite');
    });
    expect(polite?.textContent).toBe('');
    await act(async () => {
      vi.advanceTimersByTime(25);
    });
    expect(polite?.textContent).toBe('已保存工作区');

    await act(async () => {
      announceLiveMessage('同步失败', 'assertive');
    });
    expect(assertive?.textContent).toBe('同步失败');

    await act(async () => {
      root.unmount();
    });
    mount.remove();
  });

  it('guards ink-image-shimmer and LiquidModal keyframes with prefers-reduced-motion and removes inline style injection', () => {
    const { container } = render(
      <LiquidModal open onClose={vi.fn()} ariaLabel="设置弹窗" className="custom-panel">
        内容
      </LiquidModal>,
    );

    expect(container.querySelector('style')).toBeNull();
    expect(container.querySelector('.lg-modal-scrim')).not.toBeNull();
    const dialog = screen.getByRole('dialog', { name: '设置弹窗' });
    expect(dialog.classList.contains('lg-modal-panel')).toBe(true);
    expect(dialog.classList.contains('custom-panel')).toBe(true);

    expect(markdownNoteStyles).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.ink-image-state\.is-loading::before[\s\S]*animation:\s*none/);
    expect(liquidModalStyles).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.lg-modal-scrim[\s\S]*\.lg-modal-panel[\s\S]*animation:\s*none/);
  });
});
