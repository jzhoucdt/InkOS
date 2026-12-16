import {
  Check, ChevronDown, ChevronRight, Columns2, FilePlus2, FileText, Film, FolderClosed, FolderOpen, Globe, Image,
  FolderInput, FolderPlus, Link2, NotebookPen, Pencil, Plus, Presentation, Share2, Square, Trash2, X,
} from 'lucide-react';
import { memo, useId, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type PointerEvent, type ReactNode } from 'react';
import { createAndOpenBlockDocument } from '../store/blockDocuments';
import { resolvePaperBackground } from '../canvas/paperRenderer';
import { getDockLayoutPreset, listAllGroups, type DockLayoutPreset } from '../store/dockLayout';
import {
  addNamedCanvasToWorkspace, addResourceToWorkspace, createWorkspaceGroup, deleteWorkspaceGroup, focusOrOpenDockResource, moveWorkspaceResourceToGroup,
  openWorkspaceResourceInNextPane, removeWorkspaceResource, renameWorkspaceGroup, renameWorkspaceResource,
  toggleWorkspaceGroupCollapsed,
} from '../store/library';
import {
  clampWorkspaceSidebarWidth, MAX_WORKSPACE_SIDEBAR_WIDTH, MIN_WORKSPACE_SIDEBAR_WIDTH, useInkStore,
} from '../store/useInkStore';
import {
  DEFAULT_GLOBAL_CANVAS_TITLE, filterAuthorizedResources, getDockResources, getVisiblePanes, getWorkspaceGroupResources,
  isDocumentResource, mediaFileKind, resolveCanvasTargetId, resourceForDockTab,
} from '../store/workspaceModel';
import type { InkDocument, StudyWorkspaceConfig, WorkspaceResource } from '../types/ink';
import { mountSpringLens } from '../ui/glass/glassEngine';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { captureFolderDrop, extractFolderDrop } from '../utils/folderDropImport';
import { randomUuid } from '../utils/randomUuid';
import { parseWebPaneUrl } from '../web/webPaneUrl';
import { DocumentBacklinksDialog } from './DocumentBacklinksDialog';
import { FolderImportInput, type ImportFolders } from './FolderImportPicker';
import { ShareWorkspaceModal } from './ShareWorkspaceModal';
import './workspaceExplorer.css';

export { filterAuthorizedResources };

export const WORKSPACE_RESOURCE_MIME = 'application/x-inkos-resource';
type ResourceDrag = { workspaceId: string; resourceId: string };
type Transfer = DataTransfer | null | undefined;
const resourceDragRef: { current: ResourceDrag | null } = { current: null };
const supportedFile = /\.(pdf|pptx?|docx)$/i;

export function getWorkspaceDropFiles(transfer: Transfer): File[] {
  return Array.from(transfer?.files ?? []).filter((file) => supportedFile.test(file.name) || file.type === 'application/pdf' || mediaFileKind(file));
}

export function hasWorkspaceFileDrag(transfer: Transfer): boolean {
  return Array.from(transfer?.types ?? []).includes('Files') || Boolean(transfer?.files?.length)
    || Array.from(transfer?.items ?? []).some(({ kind }) => kind === 'file');
}

export function readWorkspaceResourceDrag(transfer: Transfer, workspaceId: string): string | null {
  const raw = transfer?.getData?.(WORKSPACE_RESOURCE_MIME);
  if (raw) {
    try {
      const drag = JSON.parse(raw) as Partial<ResourceDrag> | null;
      return drag?.workspaceId === workspaceId && typeof drag.resourceId === 'string' ? drag.resourceId : null;
    } catch {
      return raw;
    }
  }
  return resourceDragRef.current?.workspaceId === workspaceId ? resourceDragRef.current.resourceId : null;
}

export function bindWorkspaceSidebarShortcut(): () => void {
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.repeat || event.isComposing || event.altKey || event.shiftKey
      || !(event.ctrlKey || event.metaKey) || event.key !== '\\') return;
    if (event.target instanceof Element
      && event.target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]')) return;
    event.preventDefault();
    useInkStore.getState().toggleWorkspaceSidebar();
  };
  window.addEventListener('keydown', onKeyDown);
  return () => window.removeEventListener('keydown', onKeyDown);
}

const paneLabels: Record<DockLayoutPreset, readonly string[]> = {
  single: ['全'],
  'split-2': ['左', '右'],
  't-3': ['左上', '左下', '右'],
  'cols-3': ['左', '中', '右'],
  'grid-2x2': ['左上', '左下', '右上', '右下'],
};
const legacyPaneLabels = { ...paneLabels, 'split-3-t': paneLabels['t-3'], 'split-3-col': paneLabels['cols-3'] };

type EditTarget = { kind: 'resource' | 'group' | 'new-canvas' | 'new-blockdoc' | 'new-group' | 'web'; id?: string; value: string };
type DropTarget = { groupId: string | null; rowId?: string; side?: 'before' | 'after' };

interface WorkspaceExplorerProps {
  workspaceId: string;
  config: StudyWorkspaceConfig;
  documents: readonly InkDocument[];
  allowedResourceIds?: ReadonlySet<string> | null;
  readOnly?: boolean;
  onAttach?(): unknown;
  onAttachFiles?(files: File[], groupId: string | null): unknown;
  onImportFolders?: ImportFolders;
  onError?(message: string): void;
}

const createButtonStyle = { padding: '0 clamp(4px, 8cqi - 10px, 9px)' };

function ExplorerCreateMenu({ onAttach, onImportFolders, onEdit }: Pick<WorkspaceExplorerProps, 'onAttach' | 'onImportFolders'> & {
  onEdit(target: EditTarget): void;
}) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const anchor = useRef<HTMLDivElement>(null);
  const focusTrigger = () => anchor.current?.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')?.focus();
  const folderInput = useRef<HTMLInputElement>(null);
  const actions = [
    { label: '浏览器', icon: Globe, select: () => onEdit({ kind: 'web', value: '' }) },
    { label: '分组', icon: FolderPlus, select: () => onEdit({ kind: 'new-group', value: '' }) },
    { label: '导入资料', icon: FilePlus2, select: onAttach },
    { label: '导入文件夹', icon: FolderInput, select: onImportFolders && (() => folderInput.current?.click()) },
  ];

  useLayoutEffect(() => {
    if (!open) return;
    anchor.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:enabled')?.focus();
    function dismiss(event: Event) {
      if (event.target instanceof Node && !anchor.current?.contains(event.target)) setOpen(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      setOpen(false);
      focusTrigger();
    }
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  return <div className="workspace-explorer-create" ref={anchor}>
    <LiquidPillButton size="sm" iconOnly style={{ padding: 0 }} bucket="lg-refract-pill-sm" aria-label="更多资料操作" title="更多资料操作"
      aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined}
      onClick={() => setOpen(!open)} onKeyDown={(event) => {
        if (event.key === 'ArrowDown') { event.preventDefault(); setOpen(true); }
      }}>
      <Plus aria-hidden="true" />
    </LiquidPillButton>
    {open && <LiquidSurface tier="modal" bucket="lg-refract-card" id={menuId} className="workspace-explorer-menu"
      role="menu" aria-label="更多资料操作" onKeyDown={(event) => {
        if (event.key === 'Tab') { setOpen(false); return; }
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:enabled'));
        const index = items.indexOf(document.activeElement as HTMLButtonElement);
        if (event.key === 'ArrowDown') items[(index + 1) % items.length].focus();
        else if (event.key === 'ArrowUp') items.at(index - 1)?.focus();
        else if (event.key === 'Home') items[0].focus();
        else if (event.key === 'End') items.at(-1)?.focus();
        else return;
        event.preventDefault();
      }}>
      {actions.map(({ label, icon: Icon, select }) => <button key={label} type="button" role="menuitem" tabIndex={-1}
        title={label} aria-label={label} disabled={!select} onClick={() => {
          setOpen(false);
          focusTrigger();
          select?.();
        }}><Icon aria-hidden="true" />{label}</button>)}
    </LiquidSurface>}
    {onImportFolders && <FolderImportInput input={folderInput} onImport={onImportFolders} />}
  </div>;
}

function ExplorerAction({ label, onClick, children, danger = false }: {
  label: string;
  onClick(): void;
  children: ReactNode;
  danger?: boolean;
}) {
  return <button type="button" className="workspace-explorer-icon" title={label} aria-label={label}
    data-danger={danger || undefined} onClick={onClick}>{children}</button>;
}

function InlineName({ label, initial, onSave, onCancel }: {
  label: string;
  initial: string;
  onSave(value: string): void;
  onCancel(): void;
}) {
  const [value, setValue] = useState(initial);
  const finished = useRef(false);
  const save = () => {
    if (finished.current) return;
    finished.current = true;
    const trimmed = value.trim();
    if (trimmed) onSave(trimmed);
    else onCancel();
  };
  return <input autoFocus className="workspace-explorer-input" aria-label={label} placeholder={label}
    value={value} onFocus={(event) => event.currentTarget.select()} onChange={(event) => setValue(event.currentTarget.value)}
    onBlur={save} onKeyDown={(event) => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        save();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        finished.current = true;
        onCancel();
      }
    }} />;
}

function explorerResourceIcon(resource: WorkspaceResource) {
  const kind = resource.sourceType ?? resource.kind;
  const Icon = { video: Film, image: Image, web: Globe, pptx: Presentation, companion: NotebookPen, canvas: Pencil,
    pdf: FileText, docx: FileText, blockdoc: FileText }[kind];
  const title = { pdf: 'PDF', pptx: 'PPTX', docx: 'DOCX', canvas: DEFAULT_GLOBAL_CANVAS_TITLE, companion: '随页笔记',
    blockdoc: '块文档', video: '视频', image: '图片', web: '网页' }[kind];
  return <span className="workspace-explorer-resource-type" data-type={kind} title={title}><Icon aria-hidden="true" /></span>;
}

export const WorkspaceExplorer = memo(function WorkspaceExplorer({
  workspaceId, config, documents, allowedResourceIds, onAttach, onAttachFiles, onImportFolders, onError, readOnly = false,
}: WorkspaceExplorerProps) {
  const open = useInkStore((state) => state.workspaceSidebarOpen && !state.zenMode);
  const width = useInkStore((state) => state.workspaceSidebarWidth);
  const setWidth = useInkStore((state) => state.setWorkspaceSidebarWidth);
  const boardPaper = useInkStore((state) => state.boardPaper);
  const { syncEnabled, serverUrl, authToken } = useInkStore((state) => state.workspaceSettings);
  const canShare = !readOnly && syncEnabled && Boolean(serverUrl.trim());
  const [shareId, setShareId] = useState<string>();
  const [edit, setEdit] = useState<EditTarget | null>(null);
  const [confirm, setConfirm] = useState<EditTarget | null>(null);
  const [backlinkDoc, setBacklinkDoc] = useState<InkDocument | null>(null);
  const [drop, setDrop] = useState<DropTarget | null>(null);
  const [previewWidth, setPreviewWidth] = useState<number | null>(null);
  const [localCollapsedGroups, setLocalCollapsedGroups] = useState<Record<string, boolean>>({});
  const resize = useRef<{ pointer: number; x: number; width: number } | null>(null);
  const explorerRef = useRef<HTMLElement>(null);
  const workspaceRef = useRef<HTMLElement | null>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const springLensRef = useRef<ReturnType<typeof mountSpringLens>>(null);
  const displayedWidth = previewWidth ?? width;
  const docById = useMemo(() => new Map(documents.map((doc) => [doc.id, doc])), [documents]);
  const { groups, groupedRows, visibleResources } = useMemo(() => {
    const authorized = allowedResourceIds == null ? config : { ...config, resources: filterAuthorizedResources(config.resources, allowedResourceIds) };
    const visibleConfig = { ...authorized, resources: getDockResources(authorized) };
    const visibleGroups = new Set(visibleConfig.resources.map(({ groupId }) => groupId));
    const groups = (config.groups ?? []).filter(({ id }) => allowedResourceIds == null || visibleGroups.has(id))
      .sort((a, b) => a.order - b.order);
    const groupedRows = new Map([null, ...groups.map(({ id }) => id)].map((id) => [id, getWorkspaceGroupResources(visibleConfig, id)]));
    return { groups, groupedRows, visibleResources: visibleConfig.resources };
  }, [config, allowedResourceIds]);
  const sharing = canShare && shareId ? visibleResources.find(({ id }) => id === shareId) : undefined;
  const { paneBadges, focusedResourceId } = useMemo(() => {
    const badges = new Map<string, string[]>();
    const addBadge = (id: string, label: string) => badges.set(id, [...(badges.get(id) ?? []), label]);
    if (config.dockRoot) {
      const dockGroups = listAllGroups(config.dockRoot);
      const preset = getDockLayoutPreset(config.dockRoot);
      const labels = preset ? paneLabels[preset] : undefined;
      let focusedResourceId: string | undefined;
      dockGroups.forEach((group, index) => {
        const tab = group.tabs.find(({ id }) => id === group.activeTabId);
        const resource = tab && resourceForDockTab(tab, config);
        if (!resource) return;
        addBadge(resource.id, labels?.[index] ?? String(index + 1));
        if (group.id === (config.activeGroupId ?? dockGroups[0]?.id)) focusedResourceId = resource.id;
      });
      return { paneBadges: badges, focusedResourceId };
    }
    getVisiblePanes(config).forEach((pane, index) => {
      addBadge(pane.resourceId, legacyPaneLabels[config.layout]?.[index] ?? String(index + 1));
    });
    return { paneBadges: badges, focusedResourceId: config.panes.find(({ paneId }) => paneId === config.focusedPaneId)?.resourceId };
  }, [config]);

  useLayoutEffect(() => {
    const workspace = explorerRef.current?.closest<HTMLElement>('.study-workspace');
    if (!workspace) return;
    workspaceRef.current = workspace;
    return () => {
      workspaceRef.current = null;
      delete workspace.dataset.sidebarOpen;
      delete workspace.dataset.sidebarResizing;
      workspace.style.removeProperty('--workspace-sidebar-width');
    };
  }, []);

  useLayoutEffect(() => {
    const workspace = workspaceRef.current;
    if (!workspace) return;
    workspace.dataset.sidebarOpen = open ? 'true' : 'false';
    workspace.style.setProperty('--workspace-sidebar-width', `${displayedWidth}px`);
    if (previewWidth !== null) workspace.dataset.sidebarResizing = 'true';
    else delete workspace.dataset.sidebarResizing;
  }, [open, displayedWidth, previewWidth]);

  useLayoutEffect(() => {
    const tree = treeRef.current;
    if (!open || !tree) return;
    const lens = mountSpringLens(tree, {
      lensSelector: ':scope > .workspace-explorer-sel-lens',
      activeSelector: '.workspace-explorer-row[data-focused]',
      trackPointer: false,
      axis: 'y',
    });
    springLensRef.current = lens;
    return () => {
      lens?.destroy();
      springLensRef.current = null;
    };
  }, [open]);

  useLayoutEffect(() => {
    springLensRef.current?.sync();
  }, [groupedRows, edit, localCollapsedGroups, workspaceId]);

  function run(work: () => unknown): void {
    void Promise.resolve().then(work).catch((error: unknown) => onError?.(error instanceof Error ? error.message : String(error)));
  }

  function saveEdit(value: string): void {
    const current = edit;
    setEdit(null);
    if (!current || readOnly) return;
    if (current.kind === 'web') run(async () => {
      const url = parseWebPaneUrl(value);
      if (!url) throw new Error('请输入有效的公开网页地址');
      const page = await addResourceToWorkspace(workspaceId, { id: randomUuid(), kind: 'web', url: url.href,
        label: url.hostname, createdAt: Date.now() });
      await focusOrOpenDockResource(workspaceId, page.id);
    });
    if (current.kind === 'new-blockdoc') run(() => createAndOpenBlockDocument(workspaceId, value));
    if (current.kind === 'new-canvas') run(() => addNamedCanvasToWorkspace(workspaceId, value));
    if (current.kind === 'new-group') run(() => createWorkspaceGroup(workspaceId, value));
    const id = current.id;
    if (current.kind === 'resource' && id) run(() => renameWorkspaceResource(workspaceId, id, value));
    if (current.kind === 'group' && id) run(() => renameWorkspaceGroup(workspaceId, id, value));
  }

  function editor(label: string) {
    return edit && <InlineName key={edit.id ?? edit.kind} label={label} initial={edit.value}
      onSave={saveEdit} onCancel={() => setEdit(null)} />;
  }

  function confirmRemoval(target: EditTarget) {
    return <div className="workspace-explorer-confirm">
      <span className="workspace-explorer-label" title={target.value}>{target.kind === 'group' ? '删除分组？' : '移除此资料？'}</span>
      <ExplorerAction label="确认删除" danger onClick={() => {
        setConfirm(null);
        const id = target.id;
        if (!id) return;
        run(() => target.kind === 'group' ? deleteWorkspaceGroup(workspaceId, id) : removeWorkspaceResource(workspaceId, id));
      }}><Check /></ExplorerAction>
      <ExplorerAction label="取消" onClick={() => setConfirm(null)}><X /></ExplorerAction>
    </div>;
  }

  function dropHandlers(groupId: string | null, row?: WorkspaceResource, nextId?: string) {
    if (readOnly) return {};
    const sideFor = (event: DragEvent<HTMLElement>) => {
      const rect = event.currentTarget.getBoundingClientRect();
      return event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
    };
    return {
      onDragOver(event: DragEvent<HTMLElement>) {
        const isFile = Boolean(onAttachFiles || onImportFolders) && hasWorkspaceFileDrag(event.dataTransfer);
        const dragged = readWorkspaceResourceDrag(event.dataTransfer, workspaceId);
        if (!isFile && !dragged) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.dataTransfer) event.dataTransfer.dropEffect = isFile ? 'copy' : 'move';
        if (!isFile && dragged === row?.id) {
          setDrop(null);
          return;
        }
        const rowId = isFile ? undefined : row?.id;
        const side = rowId ? sideFor(event) : undefined;
        setDrop((old) => old?.groupId === groupId && old.rowId === rowId && old.side === side ? old : { groupId, rowId, side });
      },
      onDrop(event: DragEvent<HTMLElement>) {
        const files = getWorkspaceDropFiles(event.dataTransfer);
        const dragged = readWorkspaceResourceDrag(event.dataTransfer, workspaceId);
        const captured = !dragged && onImportFolders && hasWorkspaceFileDrag(event.dataTransfer)
          ? captureFolderDrop(event.dataTransfer) : undefined;
        if (!captured?.hasFolders && (!files.length || !onAttachFiles) && !dragged) return;
        event.preventDefault();
        event.stopPropagation();
        setDrop(null);
        resourceDragRef.current = null;
        if (captured?.hasFolders && onImportFolders) run(() => onImportFolders(extractFolderDrop(captured), groupId));
        else if (files.length && onAttachFiles) run(() => onAttachFiles(files, groupId));
        else if (dragged && dragged !== row?.id) {
          const beforeId = row ? sideFor(event) === 'before' ? row.id : nextId : undefined;
          run(() => moveWorkspaceResourceToGroup(workspaceId, dragged, groupId, beforeId));
        }
      },
    };
  }

  function renderResource(resource: WorkspaceResource, groupId: string | null, nextId?: string) {
    const targetId = resolveCanvasTargetId(resource);
    const ownerId = resource.docId ?? (targetId?.startsWith('board:') ? targetId.slice(6) : workspaceId);
    const item = docById.get(ownerId);
    const activeBadges = paneBadges.get(resource.id);
    const focused = focusedResourceId === resource.id;
    const label = resource.kind === 'companion' ? '随页笔记' : resource.label;
    const editing = !readOnly && edit?.kind === 'resource' && edit.id === resource.id;
    const confirming = !readOnly && confirm?.kind === 'resource' && confirm.id === resource.id;
    const startRename = () => setEdit({ kind: 'resource', id: resource.id, value: resource.label });
    const canRename = resource.kind !== 'companion';
    const canShowBacklinks = allowedResourceIds == null && item?.trashedAt === null
      && (resource.kind === 'pdf' || resource.kind === 'docx' || targetId?.startsWith('board:'));
    return <div key={resource.id} className="workspace-explorer-row" data-workspace-resource={resource.id} data-dock-resource-id={resource.id}
      data-dock-resource-kind={resource.kind === 'companion' ? 'companion-notes' : resource.kind}
      data-focused={focused || undefined} data-insertion={drop?.rowId === resource.id ? drop.side : undefined}
      draggable={!editing && !confirming}
      onDragStart={(event) => {
        if (editing || confirming) { event.preventDefault(); return; }
        const drag = { workspaceId, resourceId: resource.id };
        resourceDragRef.current = drag;
        event.dataTransfer?.setData?.(WORKSPACE_RESOURCE_MIME, JSON.stringify(drag));
        if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
      }}
      onDragEnd={() => { resourceDragRef.current = null; setDrop(null); }}
      {...dropHandlers(groupId, resource, nextId)}>
      {editing ? <div className="workspace-explorer-edit">{explorerResourceIcon(resource)}{editor('重命名资料')}</div>
        : confirming && confirm ? confirmRemoval(confirm)
        : <>
          <button type="button" className="workspace-explorer-row-main" aria-current={focused ? 'true' : undefined}
            title={label} onClick={() => run(() => focusOrOpenDockResource(workspaceId, resource.id))}
            onDoubleClick={readOnly || !canRename ? undefined : startRename}>
            {explorerResourceIcon(resource)}
            <span className="workspace-explorer-label">{label}</span>
            <span className="workspace-explorer-metadata">
              {resource.kind === 'pdf' && typeof item?.pageCount === 'number' && item.pageCount > 0
                && <span className="workspace-explorer-pages font-mono-tabular">{item.pageCount}p</span>}
              {resource.kind === 'canvas' && <span className="workspace-explorer-paper" title="纸张底色"
                style={{ background: resolvePaperBackground(resource.paperOverride ?? item?.paperOverride ?? boardPaper) }} />}
              {item?.syncState === 'synced' && <span className="workspace-explorer-sync" title="已同步" />}
              {item?.syncState !== 'synced' && item?.sourceSha256 && item.syncState === 'unsynced'
                && <span className="workspace-explorer-sync" data-local="true" title="本地资料" />}
            </span>
            {activeBadges?.map((label) => <span key={label} className="lg-control workspace-explorer-pane-badge" title={label}>{label}</span>)}
          </button>
          <div className="workspace-explorer-actions">
            <ExplorerAction label="分屏打开" onClick={() => run(() => openWorkspaceResourceInNextPane(workspaceId, resource.id))}><Columns2 /></ExplorerAction>
            {canShare && (resource.kind === 'canvas' || isDocumentResource(resource)) &&
              <ExplorerAction label="分享资源" onClick={() => setShareId(resource.id)}><Share2 /></ExplorerAction>}
            {canShowBacklinks && <ExplorerAction label="查看引用" onClick={() => setBacklinkDoc(item)}><Link2 /></ExplorerAction>}
            {!readOnly && canRename && <ExplorerAction label="重命名" onClick={startRename}><Pencil /></ExplorerAction>}
            {!readOnly && canRename && <ExplorerAction label="移除资料" danger
              onClick={() => setConfirm({ kind: 'resource', id: resource.id, value: resource.label })}><Trash2 /></ExplorerAction>}
          </div>
        </>}
    </div>;
  }

  function renderResources(groupId: string | null) {
    const rows = groupedRows.get(groupId) ?? [];
    return rows.map((row, index) => renderResource(row, groupId, rows[index + 1]?.id));
  }

  function finishResize(event: PointerEvent<HTMLDivElement>, commit: boolean) {
    const start = resize.current;
    if (!start || start.pointer !== event.pointerId) return;
    resize.current = null;
    if (commit) setWidth(start.width + event.clientX - start.x);
    setPreviewWidth(null);
  }

  return <LiquidSurface as="aside" tier="surface" bucket="lg-refract-sidebar" ref={explorerRef}
    id="workspace-explorer" className="workspace-explorer" aria-label="工作区资料"
    data-open={open ? 'true' : 'false'} aria-hidden={!open || undefined} inert={!open}
    style={{ width: displayedWidth }} data-resizing={previewWidth !== null || undefined}
    onDragLeave={(event) => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDrop(null);
    }}
    {...dropHandlers(null)}>
    <header className="workspace-explorer-header">
      <h2>工作区资料</h2>
      {open && !readOnly && <>
        <LiquidPillButton size="sm" bucket="lg-refract-pill-sm" style={createButtonStyle} title="新建画布" aria-label="新建画布"
          onClick={() => setEdit({ kind: 'new-canvas', value: DEFAULT_GLOBAL_CANVAS_TITLE })}>画布</LiquidPillButton>
        <LiquidPillButton size="sm" bucket="lg-refract-pill-sm" style={createButtonStyle} title="新建块文档" aria-label="新建块文档"
          onClick={() => setEdit({ kind: 'new-blockdoc', value: '块文档' })}>块文档</LiquidPillButton>
        <ExplorerCreateMenu key={workspaceId} onEdit={setEdit}
          onAttach={onAttach && (() => run(onAttach))} onImportFolders={onImportFolders} />
      </>}
    </header>
    <div ref={treeRef} className="workspace-explorer-tree">
      <span className="lg-sel-lens lg-sel-lens-nav workspace-explorer-sel-lens" aria-hidden="true">
        <span className="lg-refract-backdrop" data-refract-bucket="lens" />
      </span>
      {!readOnly && edit?.kind === 'web' && <div className="workspace-explorer-edit"><Globe />{editor('网页地址')}</div>}
      {!readOnly && edit?.kind === 'new-blockdoc' && <div className="workspace-explorer-edit"><FileText />{editor('块文档名称')}</div>}
      {!readOnly && edit?.kind === 'new-canvas' && <div className="workspace-explorer-edit"><Square />{editor('画布名称')}</div>}
      {!readOnly && edit?.kind === 'new-group' && <div className="workspace-explorer-edit"><FolderPlus />{editor('分组名称')}</div>}
      <div className="workspace-explorer-ungrouped" data-group-drop={drop?.groupId === null && !drop.rowId || undefined}
        {...dropHandlers(null)}>
        {groups.length > 0 && (allowedResourceIds == null || Boolean(groupedRows.get(null)?.length)) &&
          <div className="workspace-explorer-section-label">未分组</div>}
        {renderResources(null)}
      </div>
      {groups.map((group) => {
        const groupKey = `${workspaceId}:${group.id}`;
        const collapsed = readOnly ? (localCollapsedGroups[groupKey] ?? Boolean(group.collapsed)) : Boolean(group.collapsed);
        const Folder = collapsed ? FolderClosed : FolderOpen;
        const Chevron = collapsed ? ChevronRight : ChevronDown;
        return <section key={group.id} className="workspace-explorer-group" aria-label={group.name}
          data-group-drop={drop?.groupId === group.id && !drop.rowId || undefined} {...dropHandlers(group.id)}>
          <div className="workspace-explorer-row workspace-explorer-group-row" data-workspace-group={group.id}>
            {!readOnly && edit?.kind === 'group' && edit.id === group.id ? <div className="workspace-explorer-edit"><Folder />{editor('重命名分组')}</div>
              : !readOnly && confirm?.kind === 'group' && confirm.id === group.id ? confirmRemoval(confirm)
              : <>
                <button type="button" className="workspace-explorer-row-main" aria-expanded={!collapsed} title={group.name}
                  onClick={() => {
                    if (readOnly) setLocalCollapsedGroups((previous) => ({
                      ...previous, [groupKey]: !(previous[groupKey] ?? Boolean(group.collapsed)),
                    }));
                    else run(() => toggleWorkspaceGroupCollapsed(workspaceId, group.id));
                  }}
                  onDoubleClick={readOnly ? undefined : () => setEdit({ kind: 'group', id: group.id, value: group.name })}>
                  <Chevron className="workspace-explorer-chevron" /><Folder className="workspace-explorer-folder" />
                  <span className="workspace-explorer-label">{group.name}</span>
                  <span className="workspace-explorer-count font-mono-tabular">{groupedRows.get(group.id)?.length ?? 0}</span>
                </button>
                {!readOnly && <div className="workspace-explorer-actions">
                  <ExplorerAction label="重命名分组" onClick={() => setEdit({ kind: 'group', id: group.id, value: group.name })}><Pencil /></ExplorerAction>
                  <ExplorerAction label="删除分组" danger
                    onClick={() => setConfirm({ kind: 'group', id: group.id, value: group.name })}><Trash2 /></ExplorerAction>
                </div>}
              </>}
          </div>
          {!collapsed && <div className="workspace-explorer-group-members">{renderResources(group.id)}</div>}
        </section>;
      })}
    </div>
    <div className="workspace-explorer-sash" role="separator" tabIndex={0} aria-label="调整资料栏宽度"
      aria-orientation="vertical" aria-valuemin={MIN_WORKSPACE_SIDEBAR_WIDTH} aria-valuemax={MAX_WORKSPACE_SIDEBAR_WIDTH}
      aria-valuenow={displayedWidth}
      onKeyDown={(event) => {
        const next = event.key === 'ArrowLeft' ? width - 8 : event.key === 'ArrowRight' ? width + 8
          : event.key === 'Home' ? MIN_WORKSPACE_SIDEBAR_WIDTH : event.key === 'End' ? MAX_WORKSPACE_SIDEBAR_WIDTH : null;
        if (next === null) return;
        event.preventDefault();
        setWidth(next);
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture?.(event.pointerId);
        resize.current = { pointer: event.pointerId, x: event.clientX, width };
        setPreviewWidth(width);
      }}
      onPointerMove={(event) => {
        const start = resize.current;
        if (start?.pointer === event.pointerId) setPreviewWidth(clampWorkspaceSidebarWidth(start.width + event.clientX - start.x));
      }}
      onPointerUp={(event) => finishResize(event, true)} onPointerCancel={(event) => finishResize(event, false)}
      onLostPointerCapture={(event) => finishResize(event, false)} />
    {open && allowedResourceIds == null && backlinkDoc && <DocumentBacklinksDialog document={backlinkDoc} onClose={() => setBacklinkDoc(null)} />}
    {open && sharing && <ShareWorkspaceModal workspaceId={workspaceId} title={sharing.label}
      resourceKind={sharing.kind === 'canvas' ? 'canvas' : 'document'}
      resourceId={sharing.kind === 'canvas' ? sharing.id : sharing.docId ?? sharing.id}
      config={{ serverUrl, authToken }} onClose={() => setShareId(undefined)} />}
  </LiquidSurface>;
});
