// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { useInkStore } from '../../store/useInkStore';
import { newDocument } from '../../store/library';
import type { Folder, InkDocument } from '../../types/ink';
import { LibraryView, type LibraryFilter } from '../LibraryView';
import libraryStyles from '../libraryView.css?raw';

const noop = () => undefined;

describe('LibraryView folder navigation and context actions', () => {
  let mount: HTMLDivElement;
  let root: Root;
  let style: HTMLStyleElement;
  let parent: Folder;
  let child: Folder;
  let nested: Folder;
  let empty: Folder;
  let document: InkDocument;
  let filter: LibraryFilter;
  const onFilter = vi.fn((next: LibraryFilter) => { filter = next; });
  const onExport = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    localStorage.clear();
    useInkStore.setState(useInkStore.getInitialState(), true);
    parent = { id: 'folder-parent', name: '家教', parentId: null, createdAt: 1, updatedAt: 1 };
    child = { id: 'folder-child', name: '燕燕', parentId: parent.id, createdAt: 1, updatedAt: 1 };
    nested = { id: 'folder-nested', name: '课堂资料', parentId: child.id, createdAt: 1, updatedAt: 1 };
    empty = { id: 'folder-empty', name: '空文件夹', parentId: null, createdAt: 1, updatedAt: 1 };
    document = { ...newDocument('board', '课堂笔记', 'class-notes'), folderId: nested.id };
    filter = { kind: 'folder', value: parent.id };
    onFilter.mockClear();
    onExport.mockClear();
    useInkStore.setState({ folders: [parent, child, nested, empty], documents: [document], libraryReady: true });
    mount = documentRoot();
    style = window.document.createElement('style');
    style.textContent = libraryStyles;
    mount.before(style);
    root = createRoot(mount);
  });

  afterEach(async () => {
    if (root) await act(() => root.unmount());
    style?.remove();
    mount?.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function documentRoot() {
    return window.document.body.appendChild(window.document.createElement('div'));
  }

  async function render() {
    await act(() => root.render(createElement(CanvasInteractionProvider, { onOpenPdf: noop, children:
      createElement(LibraryView, {
        filter, onFilter, onOpen: noop, onExport, onSync: noop, onCloudAuth: noop,
      }) })));
  }

  function button(label: string) {
    const match = [...mount.querySelectorAll<HTMLButtonElement>('button')].find((item) =>
      item.getAttribute('aria-label') === label || item.textContent?.trim() === label);
    expect(match, `button ${label}`).toBeDefined();
    return match!;
  }

  it('gives only parent folders a sibling chevron and reserves an equal spacer for leaves', async () => {
    await render();
    const sidebar = mount.querySelector('#library-sidebar')!;
    expect(sidebar.querySelectorAll('.lib-folder-chevron')).toHaveLength(2);
    expect(sidebar.querySelectorAll('.lib-folder-chevron-spacer')).toHaveLength(2);
    expect(button('收起 家教').getAttribute('aria-expanded')).toBe('true');
    expect(button('收起 燕燕').querySelector('svg')?.getAttribute('width')).toBe('12');
    expect(sidebar.querySelector('button button')).toBeNull();
    const leafRow = [...sidebar.querySelectorAll('.lib-nav-row')].find((row) => row.textContent?.includes(empty.name));
    expect(leafRow?.querySelector('.lib-folder-chevron-spacer')).toBeTruthy();
  });

  it('collapses and expands descendants without selecting another folder and persists the choice', async () => {
    await render();
    await act(() => button('收起 家教').click());
    expect(onFilter).not.toHaveBeenCalled();
    expect(button('展开 家教').getAttribute('aria-expanded')).toBe('false');
    expect(mount.querySelector('#library-sidebar')?.textContent).not.toContain(child.name);
    expect(JSON.parse(localStorage.getItem('inkos.library.collapsedFolders.v1')!)).toEqual([parent.id]);
    await act(() => button('展开 家教').click());
    expect(mount.querySelector('#library-sidebar')?.textContent).toContain(nested.name);
    expect(onFilter).not.toHaveBeenCalled();
    expect(localStorage.getItem('inkos.library.collapsedFolders.v1')).toBe('[]');
  });

  it('loads collapsed IDs and reveals every ancestor when navigating to a nested folder', async () => {
    localStorage.setItem('inkos.library.collapsedFolders.v1', JSON.stringify([parent.id, child.id]));
    filter = { kind: 'all' };
    await render();
    expect(mount.querySelector('#library-sidebar')?.textContent).not.toContain(nested.name);
    filter = { kind: 'folder', value: nested.id };
    await render();
    expect(mount.querySelector('#library-sidebar')?.textContent).toContain(nested.name);
    expect(button('收起 家教').getAttribute('aria-expanded')).toBe('true');
    expect(button('收起 燕燕').getAttribute('aria-expanded')).toBe('true');
    expect(localStorage.getItem('inkos.library.collapsedFolders.v1')).toBe('[]');
  });

  it.each(['invalid JSON', '{}', '[1, null]'])('recovers safely from malformed collapsed-folder storage %s', async (value) => {
    localStorage.setItem('inkos.library.collapsedFolders.v1', value);
    await render();
    expect(mount.querySelector('#library-sidebar')?.textContent).toContain(nested.name);
    expect(button('收起 家教')).toBeTruthy();
  });

  it('auto-expands persisted ancestors on the first render of a nested folder', async () => {
    localStorage.setItem('inkos.library.collapsedFolders.v1', JSON.stringify([parent.id, child.id]));
    filter = { kind: 'folder', value: nested.id };
    await render();
    expect(mount.querySelector('#library-sidebar')?.textContent).toContain(nested.name);
    expect(localStorage.getItem('inkos.library.collapsedFolders.v1')).toBe('[]');
  });

  it('keeps the active nested folder visible when its ancestor chevron is clicked', async () => {
    filter = { kind: 'folder', value: nested.id };
    await render();
    await act(() => button('收起 家教').click());
    expect(mount.querySelector('#library-sidebar')?.textContent).toContain(nested.name);
    expect(button('收起 家教').getAttribute('aria-expanded')).toBe('true');
    expect(localStorage.getItem('inkos.library.collapsedFolders.v1')).toBe('[]');
    expect(onFilter).not.toHaveBeenCalled();
  });

  it('keeps folder disclosure usable when browser storage is unavailable', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('Storage unavailable'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Storage unavailable'); });
    await render();
    await act(() => button('收起 家教').click());
    expect(button('展开 家教').getAttribute('aria-expanded')).toBe('false');
    await act(() => button('展开 家教').click());
    expect(mount.querySelector('#library-sidebar')?.textContent).toContain(child.name);
  });

  it('shows a folder filter-no-match notice even beside child folders and restores documents in one click', async () => {
    useInkStore.setState({ documents: [{ ...document, folderId: parent.id }] });
    await render();
    const pdfFilter = mount.querySelector<HTMLButtonElement>('.ink-library-workspace-filter [role="radio"][data-option-index="3"]')!;
    await act(() => pdfFilter.click());
    expect(mount.textContent).toContain('当前筛选「PDF」下没有匹配文档');
    expect(mount.textContent).toContain('该文件夹内共有 1 份文档');
    expect(mount.textContent).not.toContain('暂无文档');
    await act(() => button('查看全部文档').click());
    expect(mount.querySelector('[data-testid="library-filter-no-match"]')).toBeNull();
    expect(mount.querySelector('.ink-library-workspace-filter [data-option-index="0"]')?.getAttribute('aria-checked')).toBe('true');
    expect(mount.textContent).toContain(document.title);
    expect(button('打开文件夹 燕燕')).toBeTruthy();
  });

  it('clears the search query together with the type filter', async () => {
    useInkStore.setState({ documents: [{ ...document, folderId: parent.id }] });
    await render();
    const search = mount.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'missing');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(mount.textContent).toContain('当前筛选条件下没有匹配文档');
    await act(() => button('查看全部文档').click());
    expect(search.value).toBe('');
    expect(mount.querySelector('[data-testid="library-filter-no-match"]')).toBeNull();
    expect(mount.textContent).toContain(document.title);
  });

  it('shows child folders when the parent has no directly assigned documents', async () => {
    await render();

    const card = button('打开文件夹 燕燕');
    expect(card.textContent).toContain('1 个子文件夹 · 0 份文档');
    expect(card.querySelector('.lib-folder-preview-tile .lucide-folder')).toBeTruthy();
    expect(card.querySelector('.lib-folder-preview.is-empty')).toBeNull();
    expect(mount.textContent).toContain('子文件夹');
    expect(mount.textContent).not.toContain('「家教」暂无文档');
    expect(mount.textContent).not.toContain('创建你的第一个专题工作区');

    await act(() => button('打开文件夹 燕燕').click());
    expect(onFilter).toHaveBeenCalledWith({ kind: 'folder', value: child.id });
  });

  it('draws a raised sloped tab above the folder body without taking a thumbnail slot', () => {
    const rules = Array.from(style.sheet!.cssRules) as CSSStyleRule[];
    const previewRule = (suffix: string) => rules.find((rule) => rule.selectorText === `.lib-folder-preview${suffix}`)!.style;
    const tab = previewRule('::before');
    const body = previewRule('::after');
    expect(tab.content).toMatch(/^(""|'')$/);
    expect(tab.position).toBe('absolute');
    expect(Number.parseFloat(tab.top)).toBe(0);
    expect(tab.clipPath).toContain('polygon(');
    expect(tab.height).toContain('var(--folder-tab-height)');
    expect(body.position).toBe('absolute');
    expect(body.inset).toMatch(/^var\(--folder-tab-height\)/);
    expect(previewRule('').padding).toContain('calc(var(--folder-tab-height) + var(--folder-inset))');
  });

  it.each(['网格视图', '列表视图'])('reserves tab space on both empty and populated folders in %s', async (view) => {
    useInkStore.setState({ folders: [parent, child, { ...empty, parentId: parent.id }],
      documents: [{ ...document, folderId: child.id }] });
    await render();
    await act(() => button(view).click());
    const list = view === '列表视图';
    const card = button('打开文件夹 燕燕');
    expect(card.closest('.lib-folder-grid')?.classList.contains('is-list')).toBe(list);
    if (list) expect(getComputedStyle(card).gridTemplateColumns).toContain('clamp(64px, 32%, 84px)');
    const preview = card.querySelector<HTMLElement>('.lib-folder-preview')!;
    const emptyPreview = button('打开文件夹 空文件夹').querySelector<HTMLElement>('.lib-folder-preview.is-empty')!;
    for (const element of [preview, emptyPreview]) {
      const rules = getComputedStyle(element);
      expect(rules.position).toBe('relative');
      expect(rules.isolation).toBe('isolate');
      expect(rules.boxSizing).toBe('border-box');
      expect(rules.aspectRatio).toBe('16 / 10');
      expect(rules.getPropertyValue('--folder-tab-height')).toBe(list ? '7px' : 'clamp(10px, 7cqi, 18px)');
    }

    const rules = getComputedStyle(preview);
    expect(rules.display).toBe('grid');
    expect(rules.gridTemplateColumns).toBe('repeat(2, minmax(0, 1fr))');
    expect(rules.gridTemplateRows).toBe('repeat(2, minmax(0, 1fr))');
    const tiles = preview.querySelectorAll('.lib-folder-preview-tile');
    expect(tiles).toHaveLength(4);
    const tile = getComputedStyle(tiles[0]);
    expect(tile.overflow).toBe('hidden');
    expect(Number.parseFloat(tile.minWidth)).toBe(0);
    expect(Number.parseFloat(tile.minHeight)).toBe(0);
    expect(preview.querySelectorAll('.lib-notebook-cover')).toHaveLength(1);
    expect(preview.querySelectorAll('.lib-folder-preview-tile:empty')).toHaveLength(3);
  });

  it('previews only the first four live workspace covers in document order without truncating the count', async () => {
    const notes = Array.from({ length: 5 }, (_, index) => ({
      ...document, id: `note-${index}`, folderId: child.id, lastOpenedAt: index, coverDataUrl: `cover-${index}`,
    }));
    useInkStore.setState({ documents: [
      ...notes,
      { ...notes[0], id: 'deleted', pinned: true, trashedAt: 1 },
      { ...notes[0], id: 'resource', pinned: true, parentWorkspaceId: notes[0].id },
      { ...document, pinned: true },
    ] });
    await render();

    const card = button('打开文件夹 燕燕');
    expect(card.textContent).toContain('1 个子文件夹 · 5 份文档');
    expect(card.querySelectorAll('.lib-folder-preview-tile')).toHaveLength(4);
    expect([...card.querySelectorAll('img')].map((image) => image.getAttribute('src')))
      .toEqual(['cover-4', 'cover-3', 'cover-2', 'cover-1']);
  });

  it('uses a distinct empty folder visual when there are no live items', async () => {
    useInkStore.setState({ folders: [parent, { ...empty, parentId: parent.id }],
      documents: [{ ...document, folderId: empty.id, trashedAt: 1 }] });
    await render();

    const card = button('打开文件夹 空文件夹');
    expect(card.textContent).toContain('0 份文档');
    expect(card.querySelector('.lib-folder-preview.is-empty .lucide-folder')).toBeTruthy();
    expect(card.querySelector('.lib-folder-preview-tile')).toBeNull();
    await act(() => card.click());
    expect(onFilter).toHaveBeenCalledWith({ kind: 'folder', value: empty.id });
  });

  it('opens an accessible folder menu from mouse and keyboard and exports nested documents', async () => {
    await render();
    const card = button('打开文件夹 燕燕');
    await act(() => card.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: 180, clientY: 140,
    })));
    let menu = mount.ownerDocument.querySelector<HTMLElement>('[role="menu"][aria-label="燕燕 文件夹操作"]');
    expect(menu).toBeTruthy();
    expect(menu?.textContent).toContain('新建子文件夹');
    expect(menu?.textContent).toContain('导出文件夹');

    const exportAction = [...menu!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find((item) => item.textContent?.includes('导出文件夹'))!;
    await act(() => exportAction.click());
    expect(onExport).toHaveBeenCalledWith([document], child.name);
    expect(mount.ownerDocument.querySelector('[role="menu"][aria-label="燕燕 文件夹操作"]')).toBeNull();

    const row = [...mount.querySelectorAll<HTMLButtonElement>('.lib-nav-item')]
      .find((item) => item.textContent?.includes(child.name))!;
    await act(() => row.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'F10', shiftKey: true })));
    menu = mount.ownerDocument.querySelector<HTMLElement>('[role="menu"][aria-label="燕燕 文件夹操作"]');
    expect(menu).toBeTruthy();
    await act(() => {
      for (let index = 0; index < 4; index++) {
        mount.ownerDocument.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }));
      }
    });
    expect(mount.ownerDocument.activeElement?.textContent ?? '').toContain('删除文件夹');
    await act(() => menu!.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' })));
    expect(mount.ownerDocument.querySelector('[role="menu"][aria-label="燕燕 文件夹操作"]')).toBeNull();

    const emptyRow = [...mount.querySelectorAll<HTMLButtonElement>('.lib-nav-item')]
      .find((item) => item.textContent?.includes(empty.name))!;
    await act(() => emptyRow.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'F10', shiftKey: true })));
    const emptyMenu = mount.ownerDocument.querySelector<HTMLElement>('[role="menu"][aria-label="空文件夹 文件夹操作"]');
    expect(emptyMenu?.querySelector('[role="menuitem"]:disabled')?.textContent).toContain('导出文件夹');
    await act(() => {
      for (let index = 0; index < 3; index++) {
        mount.ownerDocument.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }));
      }
    });
    expect(mount.ownerDocument.activeElement?.textContent ?? '').toContain('删除文件夹');
  });
});
