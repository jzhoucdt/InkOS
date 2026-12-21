// @vitest-environment jsdom
import { invoke } from '@tauri-apps/api/core';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { suiteConfig } from '../../config/suiteConfig';
import { useInkStore } from '../../store/useInkStore';
import { LibraryView } from '../LibraryView';
import { AppSwitcher } from '../SuiteControls';

vi.mock('@tauri-apps/api/core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tauri-apps/api/core')>(), invoke: vi.fn(),
}));

const noop = () => undefined;
const welcome = '欢迎。你的数据存在本地，第一天就是这样，之后也是。先建一个工作区，或者拖入一份 PDF 随手写点什么——随你。';
const downloadUrl = 'https://github.com/jzhoucdt/folven-day';

describe('Folven standalone shell', () => {
  let mount: HTMLDivElement;
  let root: Root;
  const originalApps = suiteConfig.apps;
  const originalLanguage = document.documentElement.lang;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.mocked(invoke).mockReset();
    document.documentElement.lang = 'zh-CN';
    localStorage.clear();
    useInkStore.setState(useInkStore.getInitialState(), true);
    useInkStore.setState({ documents: [], folders: [], libraryReady: true });
    suiteConfig.apps = [];
    mount = document.body.appendChild(document.createElement('div'));
    root = createRoot(mount);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    mount.remove();
    document.documentElement.lang = originalLanguage;
    suiteConfig.apps = originalApps;
    vi.unstubAllGlobals();
  });

  function trigger() { return mount.querySelector<HTMLButtonElement>('.fv-suite-trigger')!; }

  async function openSwitcher() {
    await act(() => root.render(createElement(AppSwitcher)));
    await act(() => trigger().click());
    return document.querySelector<HTMLElement>('.fv-suite-menu')!;
  }
  const dayItem = (menu: HTMLElement) => [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    .find((item) => item.textContent?.includes('Folven Day'))!;

  it('opens the standalone 2-app switcher and returns focus with Escape', async () => {
    const menu = await openSwitcher();
    expect(trigger().getAttribute('aria-haspopup')).toBe('menu');
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    expect(menu.textContent).toContain('素幅 · Folven Canvas');
    expect(menu.textContent).toContain('行板 · Folven Day');
    expect(menu.textContent).toContain('织野账号 · Folven ID');
    const day = dayItem(menu);
    expect(day.textContent).toContain('日程与专注');
    expect(day.textContent).toContain('了解与获取 ↗');
    expect(day.getAttribute('href')).toBe(downloadUrl);
    expect(day.getAttribute('target')).toBe('_blank');
    expect(day.getAttribute('rel')).toBe('noopener noreferrer');
    expect(menu.textContent).not.toContain(['未连接', '套件'].join(''));
    expect(menu.querySelector('[aria-disabled="true"]')).toBeNull();
    expect(menu.outerHTML).not.toContain('jzhou.' + 'zj.cn');
    await act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(document.querySelector('.fv-suite-menu')).toBeNull();
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger());
  });

  it('uses the configured Day link and scales additional apps into two columns', async () => {
    suiteConfig.apps = [
      { id: 'day', label: '行板', url: 'https://day.example.test' },
      { id: 'one', label: 'One', url: 'https://one.example.test' },
      { id: 'two', label: 'Two', url: 'https://two.example.test' },
      { id: 'three', label: 'Three', url: 'https://three.example.test' },
    ];
    const menu = await openSwitcher();
    expect(menu.querySelector('.fv-suite-apps.is-grid')).toBeTruthy();
    expect(dayItem(menu).getAttribute('href')).toBe('https://day.example.test');
    expect(dayItem(menu).textContent).toContain('打开 ↗');
    await act(() => document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })));
    expect(document.querySelector('.fv-suite-menu')).toBeNull();
  });

  it('offers the download on web when only a desktop protocol is configured', async () => {
    suiteConfig.apps = [{ id: 'day', label: '行板', desktopProtocol: 'folven-day://open', downloadUrl: 'https://day.example.test/download' }];
    const day = dayItem(await openSwitcher());
    expect(day.getAttribute('href')).toBe('https://day.example.test/download');
    expect(day.textContent).toContain('了解与获取 ↗');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('opens the configured protocol only after clicking the desktop entry', async () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    const desktopProtocol = 'folven-day://open';
    suiteConfig.apps = [{ id: 'day', label: '行板', desktopProtocol }];
    const day = dayItem(await openSwitcher());
    expect(day.tagName).toBe('BUTTON');
    expect(day.textContent).toContain('打开桌面端 ↗');
    expect(invoke).not.toHaveBeenCalled();
    await act(() => day.click());
    expect(invoke).toHaveBeenCalledExactlyOnceWith('open_suite_desktop_url', { url: desktopProtocol });
    expect(document.querySelector('.fv-suite-menu')).toBeNull();
  });

  it('prefers a linked web app when a desktop protocol is also set', async () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    suiteConfig.apps = [{ id: 'day', label: '行板', url: 'https://day.example.test', desktopProtocol: 'folven-day://open' }];
    const day = dayItem(await openSwitcher());
    expect(day.getAttribute('href')).toBe('https://day.example.test');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('routes the local account entry to cloud and server settings', async () => {
    const settings = vi.fn();
    window.addEventListener('folven-open-sync-settings', settings);
    const menu = await openSwitcher();
    expect(menu.querySelector('.fv-suite-account .fv-suite-label')?.textContent).toBe('织野账号 · Folven ID');
    expect(menu.querySelector('.fv-suite-account .fv-suite-subtitle')?.textContent).toBe('多端同步 · 协作 · AI MCP');
    await act(() => menu.querySelector<HTMLButtonElement>('.fv-suite-account')!.click());
    expect(settings).toHaveBeenCalledOnce();
    expect(document.querySelector('.fv-suite-menu')).toBeNull();
    window.removeEventListener('folven-open-sync-settings', settings);
  });

  it.each([
    { syncEnabled: false, authToken: '', syncMode: 'local' as const, language: 'en', expected: 'Sync · Collab · AI MCP' },
    { syncEnabled: true, authToken: '', syncMode: 'cloud' as const, language: 'zh-CN', expected: '多端同步 · 协作 · AI MCP' },
    { syncEnabled: true, authToken: 'token', syncMode: 'cloud' as const, language: 'zh-CN', expected: '织野云已连接' },
    { syncEnabled: true, authToken: 'token', syncMode: 'self-hosted' as const, language: 'zh-CN', expected: '自托管已连接' },
    { syncEnabled: true, authToken: 'token', syncMode: 'cloud' as const, language: 'en-US', expected: 'Folven Cloud connected' },
    { syncEnabled: true, authToken: 'token', syncMode: 'self-hosted' as const, language: 'en', expected: 'Self-hosted connected' },
  ])('shows the account connection subtitle $expected', async ({ language, expected, ...settings }) => {
    document.documentElement.lang = language;
    useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings, ...settings } });
    const listener = vi.fn();
    window.addEventListener('folven-open-sync-settings', listener);
    const menu = await openSwitcher();
    expect(menu.querySelector('.fv-suite-account .fv-suite-subtitle')?.textContent).toBe(expected);
    await act(() => menu.querySelector<HTMLButtonElement>('.fv-suite-account')!.click());
    expect(listener).toHaveBeenCalledOnce();
    window.removeEventListener('folven-open-sync-settings', listener);
  });

  it('renders the exact welcome, imports locally, and persists dismissal', async () => {
    const onOpen = vi.fn();
    useInkStore.setState({ folders: [{ id: 'empty-folder', name: '资料', parentId: null, createdAt: 1, updatedAt: 1 }] });
    const renderLibrary = () => act(() => root.render(createElement(CanvasInteractionProvider, {
      onOpenPdf: noop,
      children: createElement(LibraryView, {
        filter: { kind: 'all' }, onFilter: noop, onOpen, onExport: noop, onSync: noop, onCloudAuth: noop,
      }),
    })));
    await renderLibrary();
    expect(mount.querySelector('.fv-welcome-copy')?.textContent).toBe(welcome);
    expect(mount.querySelector('.fv-welcome')?.textContent).not.toContain('Welcome.');
    const brandBadges = mount.querySelectorAll('.lib-sidebar-brand .folven-beta-badge, .fv-mobile-suite .folven-beta-badge');
    expect(brandBadges).toHaveLength(2);
    expect([...brandBadges].map((badge) => badge.textContent)).toEqual(['Beta', 'Beta']);
    await act(() => mount.querySelector<HTMLButtonElement>('.fv-welcome-secondary')!.click());
    expect(onOpen).toHaveBeenCalledOnce();
    await act(() => mount.querySelector<HTMLButtonElement>('[aria-label="关闭欢迎"]')!.click());
    expect(mount.querySelector('.fv-welcome')).toBeNull();
    expect(localStorage.getItem('folven-canvas-welcome-dismissed')).toBe('true');
    await act(() => root.unmount());
    root = createRoot(mount);
    await renderLibrary();
    expect(mount.querySelector('.fv-welcome')).toBeNull();
  });
});
