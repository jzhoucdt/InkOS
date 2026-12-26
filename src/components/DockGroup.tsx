import { ArrowUpRight, Columns2, Ellipsis, File, FilePlus2, FileText, Film, Globe, Image, NotebookPen, PenLine, Plus, Presentation, Rows2, X } from 'lucide-react';
import {
  memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState,
  type CSSProperties, type DragEvent, type KeyboardEvent, type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { addBlockDocument } from '../store/blockDocuments';
import type { DockTab, DockTabGroupNode } from '../store/dockLayout';
import {
  activateDockTab, addNamedCanvasToWorkspace, closeDockTab, dropDockResource, dropDockTab,
  openDockResource, splitDockGroup,
} from '../store/library';
import { DEFAULT_GLOBAL_CANVAS_TITLE, type WorkspaceDropZone } from '../store/workspaceModel';
import { isNativeSelectionDragActive, subscribeNativeSelectionDrag } from '../canvas/selectionNativeDrag';
import type { WorkspaceResource } from '../types/ink';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { captureFolderDrop, extractFolderDrop } from '../utils/folderDropImport';
import type { ImportFolders } from './FolderImportPicker';
import { getWorkspaceDropFiles, hasWorkspaceFileDrag, readWorkspaceResourceDrag } from './WorkspaceExplorer';

export const DOCK_TAB_MIME = 'application/x-inkos-dock-tab';

interface TabDrag {
  workspaceId: string;
  groupId: string;
  tabId: string;
  title?: string;
}

let activeTabDrag: TabDrag | null = null;

function readTabDrag(transfer: DataTransfer | null, workspaceId: string): TabDrag | null {
  const raw = transfer?.getData?.(DOCK_TAB_MIME);
  if (!raw) return activeTabDrag?.workspaceId === workspaceId && Array.from(transfer?.types ?? []).includes(DOCK_TAB_MIME)
    ? activeTabDrag : null;
  try {
    const tab = JSON.parse(raw) as Partial<TabDrag> | null;
    return tab?.workspaceId === workspaceId && typeof tab.groupId === 'string' && typeof tab.tabId === 'string'
      ? { workspaceId, groupId: tab.groupId, tabId: tab.tabId, title: typeof tab.title === 'string' ? tab.title : undefined } : null;
  } catch {
    return null;
  }
}

function resourceIcon(kind: DockTab['kind'] | WorkspaceResource['kind'], sourceType?: WorkspaceResource['sourceType']) {
  const Icon = kind === 'pdf' ? (sourceType === 'pptx' ? Presentation : File)
    : kind === 'video' ? Film : kind === 'image' ? Image : kind === 'web' ? Globe : kind === 'docx' || kind === 'blockdoc' ? FileText
      : kind === 'companion' || kind === 'companion-notes' ? NotebookPen : PenLine;
  return <Icon size={14} strokeWidth={1.5} aria-hidden="true" />;
}

const dropLabels: Record<WorkspaceDropZone, string> = {
  center: '合并到标签组', left: '向左拆分', right: '向右拆分', top: '向上拆分', bottom: '向下拆分',
};

function paneDropZone(event: DragEvent<HTMLElement>): WorkspaceDropZone {
  const { left, top, width, height } = event.currentTarget.getBoundingClientRect();
  if (width <= 0 || height <= 0) return 'center';
  const x = (event.clientX - left) / width;
  const y = (event.clientY - top) / height;
  const edge = Math.min(x, 1 - x, y, 1 - y);
  if (edge >= 0.25) return 'center';
  if (edge === x) return 'left';
  if (edge === 1 - x) return 'right';
  return edge === y ? 'top' : 'bottom';
}

function tabDropIndex(event: DragEvent<HTMLElement>) {
  const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-dock-tab-id]'));
  const index = tabs.findIndex((tab) => {
    const { left, width } = tab.getBoundingClientRect();
    return event.clientX < left + width / 2;
  });
  return index === -1 ? tabs.length : index;
}

interface MenuProps {
  resources: readonly WorkspaceResource[];
  anchor: HTMLButtonElement;
  editable: boolean;
  onOpen(resourceId: string): void;
  onCreate(title: string): void;
  onCreateBlockDoc(): void;
  onAttach?: () => void;
  onClose(): void;
}

function DockResourceMenu({ resources, anchor, editable, onOpen, onCreate, onCreateBlockDoc, onAttach, onClose }: MenuProps) {
  const menu = useRef<HTMLDivElement>(null);
  const [newTitle, setNewTitle] = useState<string | null>(null);
  const [position, setPosition] = useState<CSSProperties>({});
  useLayoutEffect(() => {
    function place() {
      const { bottom, right, top } = anchor.getBoundingClientRect();
      const width = Math.min(270, window.innerWidth - 16);
      const below = window.innerHeight - bottom - 10;
      const above = top - 10;
      setPosition({ width, left: Math.max(8, Math.min(right - width, window.innerWidth - width - 8)),
        ...(below >= 180 || below >= above ? { top: bottom + 4, maxHeight: below } :
          { bottom: window.innerHeight - top + 4, maxHeight: above }) });
    }
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [anchor]);

  useLayoutEffect(() => { menu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus(); }, []);

  useEffect(() => {
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !anchor.contains(event.target) && !menu.current?.contains(event.target)) onClose();
    }
    function escape(event: globalThis.KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      onClose();
      anchor.focus();
    }
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', escape);
    };
  }, [anchor, onClose]);

  function navigateMenu(event: KeyboardEvent<HTMLDivElement>) {
    if (event.target instanceof HTMLInputElement) return;
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    if (!items.length) return;
    const focused = items.indexOf(document.activeElement as HTMLElement);
    let index: number;
    if (event.key === 'ArrowDown') index = (focused + 1) % items.length;
    else if (event.key === 'ArrowUp') index = (focused < 0 ? items.length - 1 : focused + items.length - 1) % items.length;
    else if (event.key === 'Home') index = 0;
    else if (event.key === 'End') index = items.length - 1;
    else return;
    event.preventDefault();
    items[index].focus();
  }

  return createPortal(<div ref={menu} className="study-resource-popover" role="menu" aria-label="打开标签" style={position} onKeyDown={navigateMenu}>
    {resources.map((resource) => <button key={resource.id} type="button" className="study-resource-item" role="menuitem"
      data-dock-resource-id={resource.id} title={resource.label} onClick={() => onOpen(resource.id)}>
      {resourceIcon(resource.kind, resource.sourceType)}
      <span className="study-resource-item-label">{resource.label}</span>
    </button>)}
    {editable && <div className="study-resource-popover-footer">
      {newTitle !== null ? <form className="study-new-canvas-row" onSubmit={(event) => {
        event.preventDefault();
        onCreate(newTitle.trim() || DEFAULT_GLOBAL_CANVAS_TITLE);
      }}>
        <input autoFocus className="study-new-canvas-input" aria-label="画布名称" placeholder={DEFAULT_GLOBAL_CANVAS_TITLE} value={newTitle}
          onChange={(event) => setNewTitle(event.currentTarget.value)} />
        <button className="study-pane-icon-btn" type="submit" title="确认新建" aria-label="确认新建"><Plus size={14} strokeWidth={1.5} /></button>
      </form> : <button type="button" className="study-resource-footer-btn" role="menuitem" onClick={() => setNewTitle('')}>
        <Plus size={13} strokeWidth={1.5} aria-hidden="true" /> 新建画布
      </button>}
      <button type="button" className="study-resource-footer-btn" role="menuitem" onClick={onCreateBlockDoc}>
        <FileText size={13} strokeWidth={1.5} aria-hidden="true" /> 新建块文档
      </button>
      {onAttach && <button type="button" className="study-resource-footer-btn" role="menuitem" data-attach-resource="true" onClick={onAttach}>
        <FilePlus2 size={13} strokeWidth={1.5} aria-hidden="true" /> 添加资料
      </button>}
    </div>}
  </div>, document.body);
}

interface DockGroupProps {
  onPopout?(tab: DockTab): void;
  renderWindowActions?(): ReactNode;
  group: DockTabGroupNode;
  workspaceId: string;
  resources: WorkspaceResource[];
  tabDetails: { title: string; sourceType?: WorkspaceResource['sourceType'] }[];
  focused: boolean;
  isLowerPane?: boolean;
  browseOnly: boolean;
  children: ReactNode;
  toolbar?: ReactNode;
  status?: ReactNode;
  renderTabActions?: (groupId: string, tab: DockTab) => ReactNode;
  onAttach?(): Promise<WorkspaceResource | undefined> | void;
  onAttachFiles?(files: File[]): Promise<WorkspaceResource[]>;
  onImportFolders?: ImportFolders;
  onError(message: string): void;
}

export const DockGroup = memo(function DockGroup({
  group, workspaceId, resources, tabDetails, focused, isLowerPane, browseOnly, children, toolbar, status, renderTabActions,
  onAttach, onAttachFiles, onImportFolders, onError, onPopout, renderWindowActions,
}: DockGroupProps) {
  const tabList = useRef<HTMLDivElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const [menu, setMenu] = useState(false);
  const [tabMenu, setTabMenu] = useState<{ tab: DockTab; x: number; y: number } | null>(null);
  const tabMenuRef = useRef<HTMLDivElement>(null);
  const [preview, setPreview] = useState<{ zone: WorkspaceDropZone; title?: string } | null>(null);
  const [insertion, setInsertion] = useState<number | null>(null);
  const activeIndex = group.tabs.findIndex(({ id }) => id === group.activeTabId);
  const singleTabClass = group.tabs.length === 1 ? ' is-single' : '';

  useEffect(() => {
    if (!tabMenu) return;
    tabMenuRef.current?.querySelector('button')?.focus();
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !tabMenuRef.current?.contains(event.target)) setTabMenu(null);
    };
    const keydown = (event: globalThis.KeyboardEvent) => { if (event.key === 'Escape') setTabMenu(null); };
    window.addEventListener('pointerdown', dismiss);
    window.addEventListener('keydown', keydown);
    return () => {
      window.removeEventListener('pointerdown', dismiss);
      window.removeEventListener('keydown', keydown);
    };
  }, [tabMenu]);

  const clearPreview = useCallback(() => {
    setPreview(null);
    setInsertion(null);
  }, []);

  useEffect(() => {
    if (preview === null && insertion === null) return;
    function onEscape(event: globalThis.KeyboardEvent) {
      if (event.key === 'Escape') clearPreview();
    }
    function onDocDragLeave(event: globalThis.DragEvent) {
      if (event.relatedTarget === null) clearPreview();
    }
    window.addEventListener('drop', clearPreview, true);
    window.addEventListener('dragend', clearPreview, true);
    window.addEventListener('pointerup', clearPreview, true);
    window.addEventListener('pointerdown', clearPreview, true);
    window.addEventListener('blur', clearPreview);
    window.addEventListener('keydown', onEscape, true);
    document.addEventListener('dragleave', onDocDragLeave);
    return () => {
      window.removeEventListener('drop', clearPreview, true);
      window.removeEventListener('dragend', clearPreview, true);
      window.removeEventListener('pointerup', clearPreview, true);
      window.removeEventListener('pointerdown', clearPreview, true);
      window.removeEventListener('blur', clearPreview);
      window.removeEventListener('keydown', onEscape, true);
      document.removeEventListener('dragleave', onDocDragLeave);
    };
  }, [clearPreview, insertion, preview]);

  useEffect(() => subscribeNativeSelectionDrag(() => clearPreview()), [clearPreview]);

  useLayoutEffect(() => {
    const active = tabList.current?.querySelector('[aria-selected="true"]');
    active?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [activeIndex]);

  function run(operation: () => Promise<unknown>) {
    void operation().catch(() => onError('无法更新标签组'));
  }

  function activate(index: number, focusTab = false) {
    const tab = group.tabs[index];
    if (!tab) return;
    if (focusTab) tabList.current?.querySelectorAll<HTMLElement>('[role="tab"]')[index]?.focus();
    run(() => activateDockTab(workspaceId, group.id, tab.id));
  }

  function navigateTabs(event: KeyboardEvent<HTMLElement>) {
    const count = group.tabs.length;
    if (!count || !(event.target instanceof HTMLElement) || event.target.getAttribute('role') !== 'tab') return;
    if (event.key === 'ArrowLeft') activate((activeIndex + count - 1) % count, true);
    else if (event.key === 'ArrowRight') activate((activeIndex + 1) % count, true);
    else if (event.key === 'Home') activate(0, true);
    else if (event.key === 'End') activate(count - 1, true);
    else return;
    event.preventDefault();
  }

  function readDrag(event: DragEvent<HTMLElement>) {
    if (isNativeSelectionDragActive()) return null;
    const transfer = event.dataTransfer;
    const tab = readTabDrag(transfer, workspaceId);
    const resourceId = readWorkspaceResourceDrag(transfer, workspaceId);
    const files = !browseOnly && Boolean((onAttachFiles || onImportFolders) && hasWorkspaceFileDrag(transfer));
    return tab || resourceId || files ? { tab, resourceId, files } : null;
  }

  function dragOver(event: DragEvent<HTMLElement>, overTabs: boolean) {
    if (isNativeSelectionDragActive()) return;
    const drag = readDrag(event);
    if (!drag) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = drag.files ? 'copy' : 'move';
    if (overTabs) setPreview(null);
    else {
      const zone = paneDropZone(event);
      const title = drag.tab?.title ?? resources.find(({ id }) => id === drag.resourceId)?.label
        ?? getWorkspaceDropFiles(event.dataTransfer)[0]?.name;
      setPreview((current) => current?.zone === zone && current.title === title ? current : { zone, title });
    }
    setInsertion(overTabs ? tabDropIndex(event) : null);
  }

  function dragLeave(event: DragEvent<HTMLElement>) {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
    clearPreview();
  }

  function dropFolder(event: DragEvent<HTMLElement>) {
    if (isNativeSelectionDragActive()) return;
    if (browseOnly || !onImportFolders || !hasWorkspaceFileDrag(event.dataTransfer)) return;
    const captured = captureFolderDrop(event.dataTransfer);
    if (!captured.hasFolders) return;
    event.preventDefault();
    event.stopPropagation();
    clearPreview();
    run(() => onImportFolders(extractFolderDrop(captured)));
  }

  function drop(event: DragEvent<HTMLElement>, overTabs: boolean) {
    if (isNativeSelectionDragActive()) return;
    clearPreview();
    const drag = readDrag(event);
    if (!drag) return;
    const files = !drag.tab && !drag.resourceId ? getWorkspaceDropFiles(event.dataTransfer) : [];
    if (!drag.tab && !drag.resourceId && !files.length) return;
    event.preventDefault();
    event.stopPropagation();
    activeTabDrag = null;
    const dropZone = overTabs ? 'center' : paneDropZone(event);
    const insertIndex = overTabs ? tabDropIndex(event) : undefined;
    if (drag.tab) {
      const { tabId, groupId } = drag.tab;
      run(() => dropDockTab(workspaceId, group.id, dropZone, tabId, groupId, insertIndex));
    } else if (drag.resourceId) {
      const resourceId = drag.resourceId;
      run(() => dropDockResource(workspaceId, group.id, dropZone, resourceId, insertIndex));
    } else {
      run(async () => {
        const imported = files.length ? await onAttachFiles?.(files) : undefined;
        if (imported?.[0]) await dropDockResource(workspaceId, group.id, dropZone, imported[0].id, insertIndex);
      });
    }
  }

  async function openImported(choose: () => Promise<WorkspaceResource | undefined> | void) {
    const resource = await choose();
    if (resource) await openDockResource(workspaceId, group.id, resource.id);
  }

  return <section className={`study-pane ink-material-l1${isLowerPane ? ' is-lower-pane' : ''}`} data-pane-id={group.id} data-dock-group-id={group.id}
    data-focused={String(focused)} aria-label="标签组" onDropCapture={dropFolder}>
    <div className="study-pane-header" role="toolbar" aria-label="窗格工具栏">
      <div className={`workspace-glass pane-tab-capsule${singleTabClass}`}
        onDragOver={(event) => dragOver(event, true)} onDragLeave={dragLeave} onDrop={(event) => drop(event, true)}>
        <div ref={tabList} className={`study-dock-tab-list pane-tab-strip${singleTabClass}`} role="tablist" aria-label="标签"
          data-dock-insertion-index={insertion ?? undefined} onKeyDown={navigateTabs}
          onWheel={(event) => {
            const strip = event.currentTarget;
            if (!event.deltaX && strip.scrollWidth > strip.clientWidth) strip.scrollLeft += event.deltaY;
          }}>
          {group.tabs.map((tab, index) => {
            const { title, sourceType } = tabDetails[index];
            const selected = index === activeIndex;
            return <div key={tab.id} className="study-dock-tab" data-active={selected || undefined} data-dock-tab-id={tab.id}
              data-dock-tab-kind={tab.kind} data-insert-before={insertion === index || undefined}
              onContextMenu={onPopout && !browseOnly ? (event) => {
                event.preventDefault();
                setTabMenu({ tab, x: event.clientX, y: event.clientY });
              } : undefined}
              draggable onDragStart={(event) => {
                activeTabDrag = { workspaceId, groupId: group.id, tabId: tab.id, title };
                event.dataTransfer.setData(DOCK_TAB_MIME, JSON.stringify(activeTabDrag));
                event.dataTransfer.effectAllowed = 'move';
              }} onDragEnd={(event) => {
                const fromTab = activeTabDrag?.tabId === tab.id && activeTabDrag.groupId === group.id;
                activeTabDrag = null;
                clearPreview();
                const { clientX: x, clientY: y } = event;
                if (fromTab && event.dataTransfer.dropEffect === 'none'
                  && (x < -16 || x > window.innerWidth + 16 || y < -16 || y > window.innerHeight + 16)) onPopout?.(tab);
              }}>
              <button type="button" className="study-dock-tab-label" role="tab" id={`${panelId}-${index}`} aria-selected={selected}
                aria-controls={panelId} tabIndex={selected ? 0 : -1} title={title} onClick={() => activate(index)}>
                {resourceIcon(tab.kind, sourceType)}
                <span className="study-dock-tab-title">{title}</span>
              </button>
              {renderTabActions?.(group.id, tab)}
              <button type="button" className="study-dock-tab-close" title={`关闭 ${title}`} aria-label={`关闭 ${title}`}
                onClick={() => run(() => closeDockTab(workspaceId, group.id, tab.id))}><X size={13} strokeWidth={1.5} aria-hidden="true" /></button>
            </div>;
          })}
          {insertion === group.tabs.length && <span className="study-dock-tab-insert-tail" aria-hidden="true" />}
        </div>
      </div>
      <div className="workspace-glass study-dock-actions">
        {onPopout && !browseOnly && activeIndex >= 0 && <button type="button" className="study-pane-icon-btn"
          title="标签操作" aria-label="标签操作" aria-haspopup="menu" aria-expanded={tabMenu !== null}
          onClick={(event) => {
            const { left, bottom } = event.currentTarget.getBoundingClientRect();
            setTabMenu(tabMenu ? null : { tab: group.tabs[activeIndex], x: left, y: bottom });
          }}><Ellipsis size={16} strokeWidth={1.5} /></button>}
        <button ref={addButton} type="button" className="study-pane-icon-btn" title="打开标签" aria-label="打开标签"
          aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu(!menu)}><Plus size={16} strokeWidth={1.5} /></button>
        <button type="button" className="study-pane-icon-btn" title="向右拆分" aria-label="向右拆分"
          onClick={() => run(() => splitDockGroup(workspaceId, group.id, 'horizontal'))}><Columns2 size={15} strokeWidth={1.5} /></button>
        <button type="button" className="study-pane-icon-btn" title="向下拆分" aria-label="向下拆分"
          onClick={() => run(() => splitDockGroup(workspaceId, group.id, 'vertical'))}><Rows2 size={15} strokeWidth={1.5} /></button>
        {toolbar}
      </div>
    </div>
    {tabMenu && createPortal(<div ref={tabMenuRef} className="ink-glass ink-material-l2 study-dock-tab-menu" role="menu"
      style={{ left: Math.max(8, Math.min(tabMenu.x, window.innerWidth - 216)), top: Math.max(8, Math.min(tabMenu.y, window.innerHeight - 100)) }}
      onClick={() => setTabMenu(null)}>
      <button type="button" role="menuitem" onClick={() => {
        onPopout?.(tabMenu.tab);
      }}><ArrowUpRight size={14} strokeWidth={1.5} aria-hidden="true" /> 弹出独立窗口</button>
      {renderWindowActions?.()}
    </div>, document.body)}
    {menu && addButton.current && <DockResourceMenu resources={resources} anchor={addButton.current} editable={!browseOnly}
      onOpen={(resourceId) => { setMenu(false); run(() => openDockResource(workspaceId, group.id, resourceId)); }}
      onCreateBlockDoc={() => { setMenu(false); run(() => openImported(() => addBlockDocument(workspaceId))); }}
      onCreate={(title) => { setMenu(false); run(() => openImported(() => addNamedCanvasToWorkspace(workspaceId, title))); }}
      onAttach={onAttach ? () => { setMenu(false); run(() => openImported(onAttach)); } : undefined}
      onClose={() => setMenu(false)} />}
    {status}
    <div id={panelId} className="study-dock-body" role="tabpanel"
      aria-labelledby={activeIndex < 0 ? undefined : `${panelId}-${activeIndex}`}
      onDragOver={(event) => dragOver(event, false)} onDragLeave={dragLeave} onDrop={(event) => drop(event, false)}>
      {children}
      {preview && <LiquidSurface tier="control" bucket="lg-refract-card" className="study-pane-drop-preview"
        data-dock-zone={preview.zone} data-drop-zone={preview.zone}>
        <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="study-pane-drop-label" role="status" title={preview.title}>
          {dropLabels[preview.zone]}{preview.title ? ` · ${preview.title}` : ''}
        </LiquidSurface>
      </LiquidSurface>}
    </div>
  </section>;
});
