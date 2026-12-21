// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { useInkStore } from '../../store/useInkStore';
import { LibraryView } from '../LibraryView';
import type { ImportFolders } from '../FolderImportPicker';

const noop = () => undefined;

describe('LibraryView mobile controls', () => {
  let mount: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useInkStore.setState(useInkStore.getInitialState(), true);
    useInkStore.setState({ documents: [], folders: [], libraryReady: true });
    mount = document.body.appendChild(document.createElement('div'));
    root = createRoot(mount);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    mount.remove();
    vi.unstubAllGlobals();
  });

  async function renderLibrary(onOpen = vi.fn(), onJoinCollab = vi.fn()) {
    const onImportFolders: ImportFolders = async () => undefined;
    await act(() => root.render(createElement(CanvasInteractionProvider, {
      onOpenPdf: noop,
      children: createElement(LibraryView, {
        filter: { kind: 'all' }, onFilter: noop, onOpen, onExport: noop, onSync: noop, onCloudAuth: noop,
        onCommand: noop, onJoinCollab, onImportFolders,
      }),
    })));
    return { onOpen, onJoinCollab };
  }

  it('keeps mobile search collapsed until toggled and exposes clear and global search', async () => {
    await renderLibrary();
    const searchButton = mount.querySelector<HTMLButtonElement>('.lib-mobile-topbar [aria-label="搜索"]')!;
    const searchBar = mount.querySelector<HTMLElement>('.lib-mobile-search')!;
    expect(searchButton.getAttribute('aria-expanded')).toBe('false');
    expect(searchBar.getAttribute('aria-hidden')).toBe('true');
    expect(searchBar.querySelector('input')).toBeTruthy();
    expect(searchBar.textContent).toContain('全局搜索');
    await act(() => searchButton.click());
    expect(searchButton.getAttribute('aria-expanded')).toBe('true');
    expect(searchBar.getAttribute('aria-hidden')).toBe('false');
    expect(document.activeElement).toBe(searchBar.querySelector('input'));
  });

  it('shows a single mobile filter strip and closes the overflow after actions', async () => {
    const { onOpen, onJoinCollab } = await renderLibrary();
    expect(mount.querySelectorAll('.lib-mobile-filters > button').length).toBe(4);
    expect(mount.querySelectorAll('.lib-mobile-filters > button').length).toBe(4);
    const more = mount.querySelector<HTMLButtonElement>('[data-testid="mobile-library-more-btn"]')!;
    expect(more.getAttribute('aria-expanded')).toBe('false');
    await act(() => more.click());
    expect(more.getAttribute('aria-expanded')).toBe('true');
    const menu = document.querySelector<HTMLElement>('[role="group"][aria-label="更多操作"]')!;
    expect(menu.textContent).toContain('导入资料');
    expect(menu.textContent).toContain('导入文件夹');
    expect(menu.textContent).toContain('加入协作');
    expect(menu.textContent).toContain('多选');
    expect(menu.textContent).toContain('排序');
    expect(menu.textContent).toContain('视图');
    await act(() => [...menu.querySelectorAll<HTMLButtonElement>('[data-menu-item]')]
      .find((button) => button.textContent?.includes('导入资料'))!.click());
    expect(onOpen).toHaveBeenCalledOnce();
    expect(more.getAttribute('aria-expanded')).toBe('false');

    await act(() => more.click());
    const openJoin = [...document.querySelectorAll<HTMLButtonElement>('[data-menu-item]')]
      .find((button) => button.textContent?.includes('加入协作'))!;
    await act(() => openJoin.click());
    expect(onJoinCollab).toHaveBeenCalledOnce();
    expect(more.getAttribute('aria-expanded')).toBe('false');
  });

  it('closes the overflow on Escape and supports the multi-select action', async () => {
    await renderLibrary();
    const more = mount.querySelector<HTMLButtonElement>('[data-testid="mobile-library-more-btn"]')!;
    await act(() => more.click());
    await act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(more.getAttribute('aria-expanded')).toBe('false');
    await act(() => more.click());
    await act(() => [...document.querySelectorAll<HTMLButtonElement>('[data-menu-item]')]
      .find((button) => button.textContent === '多选')!.click());
    expect([...mount.querySelectorAll<HTMLButtonElement>('.lib-primary-actions button')]
      .some((button) => button.textContent?.includes('完成'))).toBe(true);
    expect(more.getAttribute('aria-expanded')).toBe('false');
  });
});
