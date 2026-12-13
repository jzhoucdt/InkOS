// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { useInkStore } from '../../store/useInkStore';
import { newDocument } from '../../store/library';
import type { Folder, InkDocument } from '../../types/ink';
import { LibraryView, type LibraryFilter } from '../LibraryView';

const noop = () => undefined;

describe('LibraryView folder navigation and context actions', () => {
  let mount: HTMLDivElement;
  let root: Root;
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
    root = createRoot(mount);
  });

  afterEach(async () => {
    if (root) await act(() => root.unmount());
    mount?.remove();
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

  it('shows child folders when the parent has no directly assigned documents', async () => {
    await render();

    expect(button('打开文件夹 燕燕')).toBeTruthy();
    expect(mount.textContent).toContain('子文件夹');
    expect(mount.textContent).not.toContain('「家教」暂无文档');
    expect(mount.textContent).not.toContain('创建你的第一个专题工作区');

    await act(() => button('打开文件夹 燕燕').click());
    expect(onFilter).toHaveBeenCalledWith({ kind: 'folder', value: child.id });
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
