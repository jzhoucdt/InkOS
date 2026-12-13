// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { findGroup, listAllTabs } from '../../store/dockLayout';
import * as library from '../../store/library';
import {
  createWorkspaceGroup, deleteWorkspaceGroup, flushLibrary, moveWorkspaceResourceToGroup, newDocument, openResourceInDropZone,
  renameWorkspaceGroup, toggleWorkspaceGroupCollapsed,
} from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import {
  createNamedCanvasResource, getVisiblePanes, getWorkspaceGroupResources, resolveStudyWorkspace,
  type WorkspaceDropZone,
} from '../../store/workspaceModel';
import { bindWorkspaceSidebarShortcut, readWorkspaceResourceDrag, WORKSPACE_RESOURCE_MIME, WorkspaceExplorer } from '../WorkspaceExplorer';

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

  it('keeps the closed sidebar inert and synchronizes the workspace through resize and unmount', async () => {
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
    const group = (await createWorkspaceGroup(workspaceId, 'Sources'))!;
    const onAttach = vi.fn();
    const onAttachFiles = vi.fn();
    await act(async () => root.render(<WorkspaceExplorer workspaceId={workspaceId} config={currentConfig()}
      documents={[workspace, pdf, deck]} onAttach={onAttach} onAttachFiles={onAttachFiles} />));
    expect(container.querySelector('.workspace-explorer-pane-badge')?.textContent).toBe('全');
    expect(container.querySelector('[data-workspace-resource="guide"]')?.textContent).toContain('24p');
    expect(container.querySelectorAll('[data-dock-resource-kind="companion-notes"]')).toHaveLength(1);
    const row = container.querySelector('[data-workspace-resource="guide"]')!;
    const groupRow = container.querySelector('[data-workspace-group]')!;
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
    const file = new File(['notes'], 'Appendix.docx');
    await act(async () => {
      groupRow.dispatchEvent(dragEvent('drop', { files: [file] as unknown as FileList, types: ['Files'] }));
    });
    expect(onAttachFiles).toHaveBeenCalledWith([file], group.id);
  });
});
