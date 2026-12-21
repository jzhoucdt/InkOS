// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { findGroup, listAllTabs } from '../../store/dockLayout';
import * as library from '../../store/library';
import {
  createWorkspaceGroup, deleteWorkspaceGroup, flushLibrary, moveWorkspaceGroupToParent, moveWorkspaceResourceToGroup,
  newDocument, openResourceInDropZone,
  renameWorkspaceGroup, toggleWorkspaceGroupCollapsed,
} from '../../store/library';
import { MIN_WORKSPACE_SIDEBAR_WIDTH, useInkStore } from '../../store/useInkStore';
import {
  createNamedCanvasResource, getVisiblePanes, getWorkspaceGroupResources, resolveStudyWorkspace,
  type WorkspaceDropZone,
} from '../../store/workspaceModel';
import type { InkDocument, WorkspaceResource } from '../../types/ink';
import type { ImportFolders } from '../FolderImportPicker';
import { bindWorkspaceSidebarShortcut, readWorkspaceResourceDrag, WORKSPACE_FOLDER_MIME,
  WORKSPACE_RESOURCE_MIME, WorkspaceExplorer } from '../WorkspaceExplorer';
import explorerStyles from '../workspaceExplorer.css?raw';

const workspaceId = 'explorer-test';
const study = newDocument('board', 'Studio', workspaceId);
const pdf = { ...newDocument('pdf', 'Guide.pdf', 'guide'), parentWorkspaceId: workspaceId, pageCount: 24, syncState: 'synced' as const };
const deck = { ...newDocument('pdf', 'Deck.pdf', 'deck'), parentWorkspaceId: workspaceId, pageCount: 8 };
const resource = createNamedCanvasResource(workspaceId, 'Ideas', 1, 'ideas');
const base = resolveStudyWorkspace(study, [study, pdf, deck]);
const config = { ...base, resources: [...base.resources, resource] };
const workspace = { ...study, workspace: config };
const currentConfig = () => useInkStore.getState().documents.find(({ id }) => id === workspaceId)!.workspace!;
const paneResources = () => getVisiblePanes(currentConfig()).map(({ resourceId }) => resourceId);

function dragEvent(type: string, transfer: Pick<DataTransfer, 'files' | 'types'> & Partial<DataTransfer>, clientY = 0): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, { dataTransfer: { value: transfer }, clientY: { value: clientY } });
  return event;
}

describe('Workspace Explorer', () => {
  let container: HTMLDivElement;
  let root: Root;
  let unbind: (() => void) | undefined;

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
    await inkDb.documents.bulkPut([workspace, pdf, deck]);
    useInkStore.setState({ documents: [workspace, pdf, deck] });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    unbind?.();
    unbind = undefined;
    await act(async () => root.unmount());
    container.remove();
    await Promise.all([flushLibrary(), useInkStore.getState().flushPersistence()]);
    await inkDb.delete();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('defaults open, handles Ctrl and Cmd backslash, and reloads saved preferences', async () => {
    expect(useInkStore.getState()).toMatchObject({ workspaceSidebarOpen: true, workspaceSidebarWidth: 244 });
    unbind = bindWorkspaceSidebarShortcut();
    const shortcut = (modifiers: KeyboardEventInit) => new KeyboardEvent('keydown', {
      key: '\\', bubbles: true, cancelable: true, ...modifiers,
    });
    const input = document.createElement('input');
    container.append(input);
    input.dispatchEvent(shortcut({ ctrlKey: true }));
    expect(useInkStore.getState().workspaceSidebarOpen).toBe(true);
    window.dispatchEvent(shortcut({ ctrlKey: true }));
    expect(useInkStore.getState().workspaceSidebarOpen).toBe(false);
    window.dispatchEvent(shortcut({ metaKey: true }));
    expect(useInkStore.getState().workspaceSidebarOpen).toBe(true);
    window.dispatchEvent(shortcut({ ctrlKey: true, repeat: true }));
    expect(useInkStore.getState().workspaceSidebarOpen).toBe(true);
    window.dispatchEvent(shortcut({ ctrlKey: true }));
    useInkStore.getState().setWorkspaceSidebarWidth(999);
    await useInkStore.getState().flushPersistence();
    expect((await inkDb.kv.get('settings'))?.value).toMatchObject({ workspaceSidebarOpen: false, workspaceSidebarWidth: 340 });
    useInkStore.setState({ workspaceSidebarOpen: true, workspaceSidebarWidth: 244, hydrated: false });
    await useInkStore.getState().hydrateFromDb();
    expect(useInkStore.getState()).toMatchObject({ workspaceSidebarOpen: false, workspaceSidebarWidth: 340 });
  });

  it('places 画布, 块文档 and an icon-only plus beside the title at minimum sidebar width', async () => {
    useInkStore.setState({ workspaceSidebarWidth: MIN_WORKSPACE_SIDEBAR_WIDTH });
    await act(() => root.render(<><style>{explorerStyles}</style>
      <WorkspaceExplorer workspaceId={workspaceId} config={config} documents={[workspace]} /></>));
    const header = container.querySelector('.workspace-explorer-header')!;
    expect(header.parentElement?.style.width).toBe(`${MIN_WORKSPACE_SIDEBAR_WIDTH}px`);
    expect(getComputedStyle(header).display).toBe('grid');
    expect(getComputedStyle(header).gridTemplateColumns).toBe('minmax(0, 1fr) auto auto 28px');
    expect(Array.from(header.children, (child) => child.textContent)).toEqual(['工作区资料', '画布', '块文档', '']);
    const buttons = header.querySelectorAll('button');
    expect(buttons).toHaveLength(3);
    const [canvas, block, plus] = buttons;
    expect(plus.querySelectorAll('svg')).toHaveLength(1);
    expect(plus.querySelector('svg.lucide-plus')).not.toBeNull();
    expect(plus.getAttribute('aria-haspopup')).toBe('menu');
    await act(() => canvas.click());
    expect(container.querySelector<HTMLInputElement>('[aria-label="画布名称"]')?.value).toBe('全局画布');
    await act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    await act(() => block.click());
    expect(container.querySelector<HTMLInputElement>('[aria-label="块文档名称"]')?.value).toBe('块文档');
    expect(header.querySelector('[role="menu"]')).toBeNull();
  });

  it('lists the ordered plus actions, skips disabled imports and focuses the inline editor', async () => {
    await act(() => root.render(<WorkspaceExplorer workspaceId={workspaceId} config={config} documents={[workspace]} />));
    const header = container.querySelector('.workspace-explorer-header')!;
    const trigger = header.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!;
    const item = (label: string) => header.querySelector<HTMLButtonElement>(`[role="menuitem"][aria-label="${label}"]`)!;
    const press = (key: string) => act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    trigger.focus();
    await press('ArrowDown');
    expect(header.querySelector('[role="menu"]')?.id).toBe(trigger.getAttribute('aria-controls'));
    expect(Array.from(header.querySelectorAll('[role="menuitem"]'), (button) => button.textContent))
      .toEqual(['浏览器', '新建文件夹', '导入资料', '导入文件夹', '从云盘挂载']);
    expect(item('导入资料').disabled).toBe(true);
    expect(item('导入文件夹').disabled).toBe(true);
    expect(item('从云盘挂载').disabled).toBe(true);
    expect(document.activeElement).toBe(item('浏览器'));
    await press('ArrowDown');
    expect(document.activeElement).toBe(item('新建文件夹'));
    await press('ArrowDown');
    expect(document.activeElement).toBe(item('浏览器'));
    await press('ArrowUp');
    expect(document.activeElement).toBe(item('新建文件夹'));
    await press('Escape');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
    await act(() => trigger.click());
    await act(() => item('新建文件夹').click());
    expect(header.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement?.getAttribute('aria-label')).toBe('文件夹名称');
  });

  it('opens the cloud drive picker and labels mounted videos without an upload action', async () => {
    const onOpenExternalDrive = vi.fn();
    const externalVideo: WorkspaceResource = {
      id: 'cloud-lecture', kind: 'video', label: '课程.mp4', createdAt: 1, sourceLocalOnly: true,
      externalSource: { provider: 'webdav', connectionId: 'nas', label: '家庭 NAS', path: '/课程.mp4' },
    };
    await act(() => root.render(<WorkspaceExplorer workspaceId={workspaceId} documents={[workspace]}
      config={{ ...config, resources: [...config.resources, externalVideo] }} onOpenExternalDrive={onOpenExternalDrive} />));
    const trigger = container.querySelector<HTMLButtonElement>('.workspace-explorer-header [aria-haspopup="menu"]')!;
    await act(() => trigger.click());
    const action = container.querySelector<HTMLButtonElement>('[role="menuitem"][aria-label="从云盘挂载"]')!;
    expect(action.disabled).toBe(false);
    await act(() => action.click());
    expect(onOpenExternalDrive).toHaveBeenCalledOnce();
    const row = container.querySelector('[data-workspace-resource="cloud-lecture"]')!;
    expect(row.querySelector('.workspace-explorer-pane-badge')?.textContent).toBe('WebDAV');
    expect(row.querySelector('.workspace-explorer-pane-badge')?.getAttribute('title')).toBe('家庭 NAS · /课程.mp4');
    expect(row.querySelector('[aria-label="上传至云端"]')).toBeNull();
  });

  it('dismisses the menu on outside press, attachment, sidebar close or loss of edit access', async () => {
    const attach = vi.fn();
    const render = (readOnly: boolean) => act(() => root.render(<WorkspaceExplorer workspaceId={workspaceId}
      config={config} documents={[workspace]} onAttach={attach} readOnly={readOnly} />));
    await render(false);
    const trigger = () => container.querySelector<HTMLButtonElement>('.workspace-explorer-header [aria-haspopup="menu"]')!;
    const menu = () => container.querySelector('.workspace-explorer-header [role="menu"]');
    await act(() => trigger().click());
    await act(() => { document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); });
    expect(menu()).toBeNull();
    await act(() => trigger().click());
    await act(async () => menu()!.querySelector<HTMLButtonElement>('[aria-label="导入资料"]')!.click());
    expect(attach).toHaveBeenCalledOnce();
    expect(menu()).toBeNull();
    await act(() => trigger().click());
    await act(() => useInkStore.setState({ workspaceSidebarOpen: false }));
    await act(() => useInkStore.setState({ workspaceSidebarOpen: true }));
    expect(menu()).toBeNull();
    await act(() => trigger().click());
    await render(true);
    expect(menu()).toBeNull();
    expect(container.querySelector('.workspace-explorer-header button')).toBeNull();
  });

  it('keeps the closed sidebar inert and synchronizes the workspace through resize and unmount', async () => {
    expect(explorerStyles).toMatch(/\.workspace-explorer\s*\{[^}]*background:\s*var\(--structural-sidebar-bg\)[^}]*backdrop-filter:\s*none/s);
    expect(explorerStyles).not.toContain('.workspace-explorer > .lg-refract-backdrop');
    container.className = 'study-workspace';
    useInkStore.setState({ workspaceSidebarOpen: false });
    await act(async () => root.render(<WorkspaceExplorer workspaceId={workspaceId} config={currentConfig()}
      documents={[workspace, pdf, deck]} />));
    const sidebar = container.querySelector<HTMLElement>('#workspace-explorer')!;
    const sash = sidebar.querySelector('[role="separator"]')!;
    const workspaceWidth = () => container.style.getPropertyValue('--workspace-sidebar-width');
    const pointer = (type: string, clientX: number) => sash.dispatchEvent(new PointerEvent(type, {
      bubbles: true, button: 0, clientX, pointerId: 1,
    }));

    expect(container.dataset.sidebarOpen).toBe('false');
    expect(sidebar.dataset.open).toBe('false');
    expect(sidebar.getAttribute('aria-hidden')).toBe('true');
    expect(sidebar.hasAttribute('inert')).toBe(true);
    expect(workspaceWidth()).toBe('244px');

    await act(async () => useInkStore.setState({ workspaceSidebarOpen: true }));
    expect(container.querySelector('#workspace-explorer')).toBe(sidebar);
    expect(container.dataset.sidebarOpen).toBe('true');
    expect(sidebar.dataset.open).toBe('true');
    expect(sidebar.hasAttribute('aria-hidden')).toBe(false);
    expect(sidebar.hasAttribute('inert')).toBe(false);

    await act(async () => { pointer('pointerdown', 244); pointer('pointermove', 280); });
    expect(container.dataset.sidebarResizing).toBe('true');
    expect(workspaceWidth()).toBe('280px');
    await act(async () => { pointer('pointerup', 280); });
    expect(container.dataset.sidebarResizing).toBeUndefined();
    expect(workspaceWidth()).toBe('280px');

    await act(async () => useInkStore.setState({ workspaceSidebarOpen: false }));
    expect(container.querySelector('#workspace-explorer')).toBe(sidebar);
    expect(container.dataset.sidebarOpen).toBe('false');
    expect(workspaceWidth()).toBe('280px');

    await act(async () => root.render(null));
    expect(container.dataset.sidebarOpen).toBeUndefined();
    expect(workspaceWidth()).toBe('');
  });

  it('persists group creation, rename, collapse, reorder and deletion with every resource intact', async () => {
    const group = (await createWorkspaceGroup(workspaceId, '  Reading  '))!;
    const other = (await createWorkspaceGroup(workspaceId, 'Reference'))!;
    await renameWorkspaceGroup(workspaceId, group.id, '  Sources ');
    await toggleWorkspaceGroupCollapsed(workspaceId, group.id);
    await moveWorkspaceResourceToGroup(workspaceId, pdf.id, group.id);
    await moveWorkspaceResourceToGroup(workspaceId, deck.id, group.id, pdf.id);
    expect(getWorkspaceGroupResources(currentConfig(), group.id).map(({ id }) => id)).toEqual([deck.id, pdf.id]);
    await moveWorkspaceResourceToGroup(workspaceId, pdf.id, other.id);
    expect(currentConfig().groups).toEqual([
      { id: group.id, name: 'Sources', order: 0, collapsed: true },
      { id: other.id, name: 'Reference', order: 1 },
    ]);
    await deleteWorkspaceGroup(workspaceId, group.id);
    expect(getWorkspaceGroupResources(currentConfig(), null).map(({ id }) => id))
      .toEqual([workspaceId, `companion:${workspaceId}`, resource.id, deck.id]);
    expect(getWorkspaceGroupResources(currentConfig(), other.id).map(({ id }) => id)).toEqual([pdf.id]);
    expect((await inkDb.documents.get(workspaceId))?.workspace?.groups).toEqual([{ id: other.id, name: 'Reference', order: 1 }]);
    expect((await inkDb.documents.get(deck.id))?.trashedAt).toBeNull();
  });

  it('keeps nested folder moves acyclic and promotes direct children and resources when a folder is deleted', async () => {
    const parent = (await createWorkspaceGroup(workspaceId, 'Parent'))!;
    const child = (await createWorkspaceGroup(workspaceId, 'Child', parent.id))!;
    const leaf = (await createWorkspaceGroup(workspaceId, 'Leaf', child.id))!;
    const nested = (await createWorkspaceGroup(workspaceId, 'Nested', leaf.id))!;
    await moveWorkspaceResourceToGroup(workspaceId, pdf.id, child.id);
    await moveWorkspaceResourceToGroup(workspaceId, deck.id, leaf.id);

    const unchanged = currentConfig();
    await moveWorkspaceGroupToParent(workspaceId, parent.id, nested.id);
    await moveWorkspaceGroupToParent(workspaceId, child.id, child.id);
    await moveWorkspaceGroupToParent(workspaceId, leaf.id, 'missing');
    await expect(createWorkspaceGroup(workspaceId, 'Invalid', 'missing')).resolves.toBeUndefined();
    expect(currentConfig()).toBe(unchanged);

    await moveWorkspaceGroupToParent(workspaceId, child.id, null);
    expect(currentConfig().groups?.find(({ id }) => id === child.id)?.parentId).toBeNull();
    await moveWorkspaceGroupToParent(workspaceId, child.id, parent.id);
    await deleteWorkspaceGroup(workspaceId, child.id);
    expect(currentConfig().groups?.find(({ id }) => id === leaf.id)?.parentId).toBe(parent.id);
    expect(currentConfig().groups?.find(({ id }) => id === nested.id)?.parentId).toBe(leaf.id);
    expect(getWorkspaceGroupResources(currentConfig(), parent.id).map(({ id }) => id)).toEqual([pdf.id]);
    expect(getWorkspaceGroupResources(currentConfig(), leaf.id).map(({ id }) => id)).toEqual([deck.id]);

    await deleteWorkspaceGroup(workspaceId, parent.id);
    expect(currentConfig().groups?.find(({ id }) => id === leaf.id)?.parentId).toBeNull();
    expect(currentConfig().resources.find(({ id }) => id === pdf.id)?.groupId).toBeNull();
    expect(currentConfig().resources.find(({ id }) => id === deck.id)?.groupId).toBe(leaf.id);
    const saved = (await inkDb.documents.get(workspaceId))!;
    const queued = (await inkDb.syncOps.where('documentId').equals(workspaceId).toArray()).find(({ collection }) => collection === 'documents');
    const reopened = resolveStudyWorkspace(JSON.parse(JSON.stringify(queued?.value)) as InkDocument, [saved, pdf, deck]);
    expect(saved.workspace?.groups).toEqual(currentConfig().groups);
    expect(reopened.groups).toEqual(currentConfig().groups);
  });

  it('renders nested folders and recursive counts, creates child folders and supports nesting and root drops', async () => {
    const parent = (await createWorkspaceGroup(workspaceId, 'Sources'))!;
    const existingChild = (await createWorkspaceGroup(workspaceId, 'Reading', parent.id))!;
    const other = (await createWorkspaceGroup(workspaceId, 'Reference'))!;
    await moveWorkspaceResourceToGroup(workspaceId, pdf.id, existingChild.id);
    const render = () => act(() => root.render(<WorkspaceExplorer workspaceId={workspaceId}
      config={currentConfig()} documents={useInkStore.getState().documents} />));
    const groupRow = (id: string) => container.querySelector<HTMLElement>(`[data-workspace-group="${id}"]`)!;
    const section = (id: string) => groupRow(id).parentElement!;
    const rootDrop = () => container.querySelector('.workspace-explorer-ungrouped')!;
    await render();
    expect(section(parent.id).contains(groupRow(existingChild.id))).toBe(true);
    expect(groupRow(parent.id).querySelector('.workspace-explorer-count')?.textContent).toBe('1');
    expect(groupRow(existingChild.id).querySelector('.workspace-explorer-count')?.textContent).toBe('1');
    expect(groupRow(parent.id).querySelector('[aria-label="重命名文件夹"]')).not.toBeNull();
    expect(groupRow(parent.id).querySelector('[aria-label="删除文件夹"]')).not.toBeNull();

    await act(() => groupRow(parent.id).querySelector<HTMLButtonElement>('[aria-label="新建子文件夹"]')!.click());
    const input = section(parent.id).querySelector<HTMLInputElement>('input[aria-label="子文件夹名称"]')!;
    expect(document.activeElement).toBe(input);
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Reviews');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    const created = currentConfig().groups?.find(({ name }) => name === 'Reviews');
    expect(created?.parentId).toBe(parent.id);

    const drag = async (from: Element, to: Element, mime: string) => {
      const payload = new Map<string, string>();
      const transfer = {
        types: [mime], files: [] as unknown as FileList,
        setData: (type: string, value: string) => payload.set(type, value), getData: (type: string) => payload.get(type) ?? '',
      };
      await act(async () => {
        from.dispatchEvent(dragEvent('dragstart', transfer));
        to.dispatchEvent(dragEvent('dragover', transfer));
        to.dispatchEvent(dragEvent('drop', transfer));
      });
      await render();
    };
    await render();
    await drag(groupRow(other.id), groupRow(existingChild.id), WORKSPACE_FOLDER_MIME);
    expect(section(existingChild.id).contains(groupRow(other.id))).toBe(true);
    await drag(groupRow(parent.id), groupRow(other.id), WORKSPACE_FOLDER_MIME);
    expect(section(parent.id).contains(groupRow(other.id))).toBe(true);
    await drag(groupRow(other.id), rootDrop(), WORKSPACE_FOLDER_MIME);
    expect(section(parent.id).contains(groupRow(other.id))).toBe(false);

    const row = () => container.querySelector(`[data-workspace-resource="${pdf.id}"]`)!;
    await drag(row(), rootDrop(), WORKSPACE_RESOURCE_MIME);
    expect(rootDrop().contains(row())).toBe(true);
    await drag(row(), groupRow(existingChild.id), WORKSPACE_RESOURCE_MIME);
    expect(section(existingChild.id).contains(row())).toBe(true);
    await act(async () => groupRow(parent.id).querySelector<HTMLButtonElement>('button[title="Sources"]')!.click());
    await render();
    expect(groupRow(existingChild.id)).toBeNull();
    expect(groupRow(parent.id).querySelector('.workspace-explorer-count')?.textContent).toBe('1');
  });

  it('toggles a read-only group locally and scopes its choice to the workspace', async () => {
    const group = (await createWorkspaceGroup(workspaceId, 'Sources'))!;
    await moveWorkspaceResourceToGroup(workspaceId, pdf.id, group.id);
    await toggleWorkspaceGroupCollapsed(workspaceId, group.id);
    const grouped = currentConfig();
    const toggle = vi.spyOn(library, 'toggleWorkspaceGroupCollapsed');
    const render = (id: string) => act(async () => root.render(<WorkspaceExplorer workspaceId={id}
      config={grouped} documents={[workspace, pdf, deck]} readOnly />));
    const folder = () => container.querySelector<HTMLButtonElement>('[data-workspace-group] button')!;
    const item = () => container.querySelector('[data-workspace-resource="guide"]');

    await render(workspaceId);
    expect(folder().getAttribute('aria-expanded')).toBe('false');
    expect(item()).toBeNull();

    await act(async () => folder().click());
    expect(folder().getAttribute('aria-expanded')).toBe('true');
    expect(item()).not.toBeNull();

    await render('other-workspace');
    expect(folder().getAttribute('aria-expanded')).toBe('false');
    expect(item()).toBeNull();
    await render(workspaceId);
    expect(folder().getAttribute('aria-expanded')).toBe('true');

    await act(async () => folder().click());
    expect(folder().getAttribute('aria-expanded')).toBe('false');
    expect(item()).toBeNull();
    expect(toggle).not.toHaveBeenCalled();
    expect((await inkDb.documents.get(workspaceId))?.workspace?.groups).toEqual(grouped.groups);
  });

  it('retains the ancestor path for shared resources without revealing other folders', async () => {
    const parent = (await createWorkspaceGroup(workspaceId, 'Parent'))!;
    const visible = (await createWorkspaceGroup(workspaceId, 'Shared', parent.id))!;
    const hidden = (await createWorkspaceGroup(workspaceId, 'Private', parent.id))!;
    await moveWorkspaceResourceToGroup(workspaceId, pdf.id, visible.id);
    await moveWorkspaceResourceToGroup(workspaceId, deck.id, hidden.id);
    await act(() => root.render(<WorkspaceExplorer workspaceId={workspaceId} config={currentConfig()}
      documents={useInkStore.getState().documents} allowedResourceIds={new Set([pdf.id])} readOnly />));
    const section = container.querySelector('[aria-label="Parent"]')!;
    expect(section.querySelector(`[aria-label="Shared"] [data-workspace-resource="${pdf.id}"]`)).not.toBeNull();
    expect(section.querySelector('.workspace-explorer-count')?.textContent).toBe('1');
    expect(section.querySelector('[aria-label="Private"]')).toBeNull();
    expect(section.querySelector(`[data-workspace-resource="${deck.id}"]`)).toBeNull();
  });

  it.each<[WorkspaceDropZone, string, string[]]>([
    ['center', 'single', [pdf.id]],
    ['left', 'split-2', [pdf.id, workspaceId]],
    ['right', 'split-2', [workspaceId, pdf.id]],
    ['top', 'split-2', [pdf.id, workspaceId]],
    ['bottom', 'split-2', [workspaceId, pdf.id]],
  ])('opens a resource in the %s zone', async (zone, layout, expected) => {
    await openResourceInDropZone(workspaceId, pdf.id, 'p0', zone);
    expect(currentConfig().layout).toBe(layout);
    expect(paneResources()).toEqual(expected);
    expect(listAllTabs(currentConfig().dockRoot!).map(({ id }) => id).sort()).toEqual([pdf.id, workspaceId].sort());
    expect(getVisiblePanes(currentConfig()).find(({ paneId }) => paneId === currentConfig().focusedPaneId)?.resourceId).toBe(pdf.id);
    expect(currentConfig().resources.map(({ id }) => id)).toEqual(config.resources.map(({ id }) => id));
  });

  it('keeps the drop target and preserves sibling pane state across layout transitions', async () => {
    await openResourceInDropZone(workspaceId, pdf.id, 'p0', 'right');
    const sibling = getVisiblePanes(currentConfig())[1];
    const siblingGroup = findGroup(currentConfig().dockRoot!, sibling.paneId);
    await openResourceInDropZone(workspaceId, deck.id, 'p0', 'right');
    expect(paneResources()).toEqual([workspaceId, deck.id, pdf.id]);
    expect(findGroup(currentConfig().dockRoot!, sibling.paneId)).toBe(siblingGroup);
    await openResourceInDropZone(workspaceId, resource.id, 'p0', 'bottom');
    expect(paneResources()).toEqual([workspaceId, resource.id, deck.id, pdf.id]);
    expect(new Set(getVisiblePanes(currentConfig()).map(({ paneId }) => paneId)).size).toBe(4);
    expect(findGroup(currentConfig().dockRoot!, sibling.paneId)).toBe(siblingGroup);
  });

  it('renders pane and page badges and accepts Explorer resource and OS file drops', async () => {
    const parent = (await createWorkspaceGroup(workspaceId, 'Sources'))!;
    const group = (await createWorkspaceGroup(workspaceId, 'Lectures', parent.id))!;
    const onAttach = vi.fn();
    const onAttachFiles = vi.fn();
    const onImportFolders = vi.fn<ImportFolders>(async () => {});
    await act(async () => root.render(<WorkspaceExplorer workspaceId={workspaceId} config={currentConfig()}
      documents={[workspace, pdf, deck]} onAttach={onAttach} onAttachFiles={onAttachFiles} onImportFolders={onImportFolders} />));
    expect(container.querySelector('.workspace-explorer-pane-badge')?.textContent).toBe('全');
    expect(container.querySelector('[data-workspace-resource="guide"]')?.textContent).toContain('24p');
    expect(container.querySelectorAll('[data-dock-resource-kind="companion-notes"]')).toHaveLength(1);
    const row = container.querySelector('[data-workspace-resource="guide"]')!;
    const groupRow = container.querySelector(`[data-workspace-group="${group.id}"]`)!;
    const payload = new Map<string, string>();
    const internalTransfer = {
      files: [] as unknown as FileList, types: [WORKSPACE_RESOURCE_MIME],
      setData: (type: string, value: string) => payload.set(type, value), getData: (type: string) => payload.get(type) ?? '',
    };
    await act(async () => {
      row.dispatchEvent(dragEvent('dragstart', internalTransfer));
      expect(readWorkspaceResourceDrag(internalTransfer as unknown as DataTransfer, workspaceId)).toBe(pdf.id);
      groupRow.dispatchEvent(dragEvent('dragover', internalTransfer));
    });
    expect(groupRow.parentElement?.hasAttribute('data-group-drop')).toBe(true);
    await act(async () => { groupRow.dispatchEvent(dragEvent('drop', internalTransfer)); });
    expect(getWorkspaceGroupResources(currentConfig(), group.id).map(({ id }) => id)).toEqual([pdf.id]);
    const file = new File(['video'], 'Lesson.mp4');
    await act(async () => {
      groupRow.dispatchEvent(dragEvent('drop', { files: [file] as unknown as FileList, types: ['Files'] }));
    });
    expect(onAttachFiles).toHaveBeenCalledWith([file], group.id);

    const fromFolder = new File(['examples'], 'Examples.webm');
    Object.defineProperty(fromFolder, 'webkitRelativePath', { value: 'Supplement/Videos/Examples.webm' });
    await act(async () => {
      groupRow.dispatchEvent(dragEvent('drop', { files: [fromFolder] as unknown as FileList, types: ['Files'] }));
    });
    expect(onImportFolders).toHaveBeenCalledWith(expect.any(Promise), group.id);
    await expect(onImportFolders.mock.calls[0][0]).resolves.toMatchObject({
      items: [{ file: fromFolder, groupPath: ['Supplement', 'Videos'] }],
    });
  });
});
