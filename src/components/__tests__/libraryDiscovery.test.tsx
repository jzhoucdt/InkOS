// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { SyncProgressState } from '../../sync/syncProgress';
import { LibraryView } from '../LibraryView';

const noop = () => undefined;

describe('local-first bookshelf discovery', () => {
  let root: Root;
  let mount: HTMLDivElement;
  const settingsOpened = vi.fn();
  const originalLanguage = document.documentElement.lang;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    document.documentElement.lang = 'zh-CN';
    localStorage.clear();
    settingsOpened.mockClear();
    window.addEventListener('folven-open-sync-settings', settingsOpened);
    useInkStore.setState(useInkStore.getInitialState(), true);
    useInkStore.setState({ documents: [], folders: [], libraryReady: true });
    mount = document.body.appendChild(document.createElement('div'));
    root = createRoot(mount);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    mount.remove();
    document.documentElement.lang = originalLanguage;
    window.removeEventListener('folven-open-sync-settings', settingsOpened);
    vi.unstubAllGlobals();
  });

  async function render(extra: Partial<Parameters<typeof LibraryView>[0]> = {}) {
    await act(() => root.render(createElement(CanvasInteractionProvider, { onOpenPdf: noop, children:
      createElement(LibraryView, {
        filter: { kind: 'all' }, onFilter: noop, onOpen: noop, onExport: noop,
        onSync: noop, onCloudAuth: noop, ...extra,
      }),
    })));
  }

  it('offers a local welcome footer and persistent sidebar card that both open sync settings', async () => {
    await render();
    const discovery = mount.querySelector('.fv-welcome-discovery')!;
    expect(discovery.previousElementSibling?.className).toBe('fv-welcome-actions');
    expect(discovery.textContent).toContain('需要多端同步、多人实时协作，或连接 AI 助手？');
    expect(discovery.textContent).toContain('配置同步与 AI →');
    await act(() => discovery.querySelector('button')!.click());
    const status = mount.querySelector<HTMLButtonElement>('#library-sidebar .lib-sidebar-sync-card')!;
    expect(status.nextElementSibling?.className).toBe('lib-sidebar-footer');
    expect(status.textContent).toContain('仅本机运行');
    expect(status.textContent).toContain('开启同步 · 协作 · AI 助手 →');
    expect(status.querySelector('svg')?.getAttribute('width')).toBe('15');
    await act(() => status.click());
    expect(settingsOpened).toHaveBeenCalledTimes(2);
    await act(() => mount.querySelector<HTMLButtonElement>('[aria-label="关闭欢迎"]')!.click());
    expect(mount.querySelector('.fv-welcome-discovery')).toBeNull();
    expect(mount.querySelector('.lib-sidebar-sync-card')).toBeTruthy();
  });

  it('removes welcome discovery after creating a document while keeping the status card', async () => {
    await render();
    await act(() => useInkStore.setState({ documents: [newDocument('board', '本机笔记')] }));
    expect(mount.querySelector('.fv-welcome-discovery')).toBeNull();
    expect(mount.querySelector('.lib-sidebar-sync-card')?.textContent).toContain('仅本机运行');
  });

  it.each(['cloud', 'self-hosted', 'hydrating'] as const)('hides the welcome footer in %s state', async (state) => {
    useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings,
      syncEnabled: true, syncMode: state === 'self-hosted' ? 'self-hosted' : 'cloud',
      authToken: 'token', serverUrl: '',
    } });
    await render({ isInitialCloudHydrating: state === 'hydrating' });
    expect(mount.querySelector('.fv-welcome')?.getAttribute('data-welcome-state')).toBe(state);
    expect(mount.querySelector('.fv-welcome-discovery')).toBeNull();
    expect(mount.querySelector('.lib-sidebar-sync-card')?.textContent).toContain(state === 'self-hosted' ? '自托管已同步' : '织野云已同步 · AI 助手就绪');
  });

  it('keeps the same connected status card in the mobile sidebar drawer', async () => {
    useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings,
      syncEnabled: true, syncMode: 'cloud', authToken: 'token', serverUrl: '',
    } });
    await render({ syncStatus: '正在同步 · 拉取' });
    expect(mount.querySelector('.lib-sidebar-sync-card')?.textContent).toBe('织野云同步中…');
    await act(() => mount.querySelector<HTMLButtonElement>('[aria-label="打开侧栏"]')!.click());
    expect(mount.querySelector('#library-sidebar')?.classList.contains('is-open')).toBe(true);
    const status = mount.querySelector<HTMLButtonElement>('#library-sidebar .lib-sidebar-sync-card')!;
    await act(() => status.click());
    expect(settingsOpened).toHaveBeenCalledOnce();
    await render({ syncStatus: '同步失败 · 网络不可用' });
    expect(status.textContent).toBe('织野云同步异常');
    expect(status.getAttribute('data-sync-state')).toBe('attention');
    expect(status.querySelector('.lib-sidebar-sync-attention')).toBeTruthy();
  });

  it('shows active progress and missing-auth attention without notification badges', async () => {
    useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings,
      syncEnabled: true, syncMode: 'self-hosted', authToken: 'token', serverUrl: '',
    } });
    const progress: SyncProgressState = { stage: 'workspace', stageLabel: '正在下载工作区内容', retries: 0,
      conflictBlocked: false, aborted: false };
    await render({ syncProgress: progress });
    expect(mount.querySelector('.lib-sidebar-sync-card')?.textContent).toBe('自托管同步中…');
    await act(() => useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings, authToken: '' } }));
    expect(mount.querySelector('.lib-sidebar-sync-card')?.textContent).toBe('自托管待处理');
    expect(mount.querySelector('.lib-sidebar-sync-card [role="alert"]')).toBeNull();
  });

  it('uses English discovery copy when the document language is English', async () => {
    document.documentElement.lang = 'en-US';
    await render();
    expect(mount.querySelector('.fv-welcome-discovery')?.textContent).toContain('Need multi-device sync, live collaboration, or AI assistant integration?');
    expect(mount.querySelector('.fv-welcome-discovery button')?.textContent).toBe('Set up sync & AI →');
    expect(mount.querySelector('.lib-sidebar-sync-card')?.textContent).toBe('Local-onlySync · Collab · AI Assistant →');
  });
});
