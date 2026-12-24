import {
  ChevronLeft, ChevronRight, CircleHelp, Columns2, Copy, Download, Expand,
  FilePlus2, History, Layers, Maximize2, Minimize2, Minus, Monitor, MoreHorizontal,
  PanelLeftClose, PanelLeftOpen, PanelsTopLeft, Plus, Redo2, ScanLine, Search, Settings, Share2, SlidersHorizontal, Trash2, Undo2, X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { useCollabStore } from '../store/collabStore';
import { useTransferStore } from '../store/transferStore';
import { selectCanRedo, selectCanUndo, useInkStore } from '../store/useInkStore';
import { getDockLayoutPreset, listAllTabs, type DockLayoutPreset } from '../store/dockLayout';
import { addBoard, setWorkspaceDockPreset, showLibrary } from '../store/library';
import type { SyncProgressState } from '../sync/syncProgress';
import type { CanvasTargetId, InkDocument } from '../types/ink';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import { RecentDropdown, WorkspaceTabs } from './LibraryView';
import { LayerPanel } from './LayerPanel';
import { MarginControl } from './MarginControl';
import { PaperSettingsPopover } from './PaperSettingsPopover';
import { iconButtonClass, Popover } from './Popover';
import { AccountBadge, AppSwitcher } from './SuiteControls';
import { TransferStatusPill } from './TransferStatusPill';
import { CollabFollowStatus, CollabPresence } from './CollabPresence';
import { ShareWorkspaceModal, type SyncBeforeShare } from './ShareWorkspaceModal';
import { WorkspaceReferencesPopover } from './WorkspaceReferencesPopover';
import { WindowControls, WindowDragRegion } from './WindowControls';
import type { FocusedContext } from '../store/focusedContext';
import { runtimeAdapter } from '../runtime/adapter';
import { launchDesktopDeepLink, type DesktopDeepLinkFallbackInfo } from '../runtime/deepLink';
import { usePenBoxVisible } from './penBoxVisibility';

interface TopBarProps {
  zoom: number;
  onZoomChange(zoom: number): void;
  onFit(): void;
  onOpen(): void;
  onSettings(): void;
  onCloudAuth(): void;
  onAbout(): void;
  historyTarget: CanvasTargetId;
  document: InkDocument | null;
  focusedContext?: FocusedContext | null;
  workspaceStage?: boolean;
  activeReader?: InkDocument | null;
  onExport(): void;
  onCommand(): void;
  onScratchpad(open: boolean): void;
  /** Human-readable sync status, e.g. 「上次同步 …」 or 「同步失败 · …」. */
  syncStatus?: string;
  syncDiagnostic?: string[];
  syncProgress?: SyncProgressState;
  onSync?(): void;
  onCancelSync?(): void;
  onSyncForShare?: SyncBeforeShare;
  /** Attach a resource (PDF/PPTX/DOCX/Canvas) to the current workspace. Optional for backwards compatibility. */
  onAttachResource?(): void;
  onConvertQuickPdf?(): void;
  onCreateCanvas?(): void;
  onCreateBlockDoc?(): void;
  onDeleteQuickPdf?(): void;
  collaborationTabs?: ReactNode;
  /** Override whether RadialPenWheel or FloatingPenBox is visible (defaults to reactive mount state). */
  penBoxVisible?: boolean;
}

const layoutPresets: { id: DockLayoutPreset; label: string }[] = [
  { id: 'single', label: '单格' },
  { id: 'split-2', label: '双格' },
  { id: 't-3', label: 'T型三格' },
  { id: 'cols-3', label: '三栏' },
  { id: 'grid-2x2', label: '2×2 四格' },
];

function LayoutGlyph({ preset, active }: { preset: DockLayoutPreset; active: boolean }) {
  const stroke = active ? 'var(--accent)' : 'currentColor';
  const fill = active ? 'var(--accent-soft)' : 'none';
  const rect = (x: number, y: number, w: number, h: number) => <rect x={x} y={y} width={w} height={h} rx="1.2" fill={fill} stroke={stroke} strokeWidth="1.2" />;
  return <svg width="16" height="13" viewBox="0 0 16 13" aria-hidden="true">
    {preset === 'single' && rect(0.5, 0.5, 15, 12)}
    {preset === 'split-2' && <>{rect(0.5, 0.5, 7.2, 12)}{rect(8.3, 0.5, 7.2, 12)}</>}
    {preset === 't-3' && <>{rect(0.5, 0.5, 7.2, 5.6)}{rect(0.5, 6.9, 7.2, 5.6)}{rect(8.3, 0.5, 7.2, 12)}</>}
    {preset === 'cols-3' && <>{rect(0.5, 0.5, 4.6, 12)}{rect(5.7, 0.5, 4.6, 12)}{rect(10.9, 0.5, 4.6, 12)}</>}
    {preset === 'grid-2x2' && <>{rect(0.5, 0.5, 7.2, 5.6)}{rect(0.5, 6.9, 7.2, 5.6)}{rect(8.3, 0.5, 7.2, 5.6)}{rect(8.3, 6.9, 7.2, 5.6)}</>}
  </svg>;
}

const legacyLayoutPresets: Partial<Record<string, DockLayoutPreset>> = {
  'split-2': 'split-2', 'split-3-t': 't-3', 'split-3-col': 'cols-3',
};

function LayoutPresetPopover({ doc }: { doc: InkDocument }) {
  const workspace = doc.workspace;
  const layout = workspace?.dockRoot
    ? getDockLayoutPreset(workspace.dockRoot)
    : legacyLayoutPresets[workspace?.layout ?? 'single'] ?? 'single';
  return <Popover label="布局" align="end" trigger={<>
    <Columns2 className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />
    <span>布局</span>
  </>} triggerClassName={documentPillClass(false)}>
    <div className="grid w-[180px] gap-1 p-1">
      {layoutPresets.map(({ id, label }) => <button key={id} type="button" data-menu-item
        onClick={() => { void setWorkspaceDockPreset(doc.id, id); }}
        aria-pressed={layout === id}
        className={`flex w-full items-center gap-2.5 rounded-[7px] px-2 py-1.5 text-left text-[12px] transition-colors ${layout === id
          ? 'bg-[var(--accent-soft)] font-medium text-[var(--accent)]' : 'text-[var(--ink-text-primary)] hover:bg-[var(--ink-subtle)]'}`}>
        <span className="shrink-0 text-[var(--ink-text-secondary)]"><LayoutGlyph preset={id} active={layout === id} /></span>
        <span>{label}</span>
      </button>)}
    </div>
  </Popover>;
}

function IconButton({ label, active = false, children, className = '', ...rest }: ComponentProps<'button'> & {
  label: string; active?: boolean; children: ReactNode;
}) {
  return <button type="button" aria-label={label} title={label} aria-pressed={active}
    className={`ws-icon-button ${iconButtonClass(active)} ${className}`} {...rest}>{children}</button>;
}

const icon = 'h-[15px] w-[15px]';
const divider = <span className="ws-capsule-divider" aria-hidden="true" />;
const zenHoverGraceMs = 700;

export { LayerPanel as LayerControls } from './LayerPanel';

const documentPillClass = (active: boolean) => `ws-tool-pill flex h-7 shrink-0 items-center gap-1.5 rounded-[7px] border px-2.5 text-[12px] font-medium whitespace-nowrap transition-colors disabled:pointer-events-none disabled:opacity-35 ${active
  ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]'
  : 'border-[var(--ink-border)] bg-[var(--ink-surface)] text-[var(--ink-text-primary)] hover:border-[var(--accent)] hover:text-[var(--accent)]'}`;

export function TopBar({ zoom, onZoomChange, onFit, onOpen, onSettings, onCloudAuth, onAbout, historyTarget, document: doc,
  workspaceStage = Boolean(doc), activeReader, focusedContext, onExport, onCommand, onScratchpad, syncStatus, syncDiagnostic, syncProgress,
  onSync, onCancelSync, onSyncForShare, onAttachResource, onConvertQuickPdf, onCreateCanvas, onCreateBlockDoc, onDeleteQuickPdf,
  collaborationTabs, penBoxVisible }: TopBarProps) {
  const zen = useInkStore((state) => state.zenMode && Boolean(state.activeTabId));
  const setZen = useInkStore((state) => state.setZenMode);
  const zenHoverReadyAt = useRef(Infinity);
  const zenHoverNeedsLeave = useRef(false);
  const sidebarOpen = useInkStore((state) => state.workspaceSidebarOpen);
  const toggleSidebar = useInkStore((state) => state.toggleWorkspaceSidebar);
  const storedPage = useInkStore((state) => state.pdfCurrentPage);
  const storedPageCount = useInkStore((state) => state.pdfPageCount);
  const legacyScratchpadOpen = useInkStore((state) => state.scratchpadOpen);
  const timeMachineOpen = useInkStore((state) => state.timeMachineOpen);
  const setTimeMachineOpen = useInkStore((state) => state.setTimeMachineOpen);
  const clipMode = useInkStore((state) => state.clipMode);
  const canUndo = useInkStore((state) => selectCanUndo(state, historyTarget, doc?.id));
  const canRedo = useInkStore((state) => selectCanRedo(state, historyTarget, doc?.id));
  const syncEnabled = useInkStore((state) => state.workspaceSettings.syncEnabled);
  const serverUrl = useInkStore((state) => state.workspaceSettings.serverUrl);
  const authToken = useInkStore((state) => state.workspaceSettings.authToken);
  const isSharedWorkspace = useInkStore((state) => state.isSharedWorkspace);
  const allowForkExport = useInkStore((state) => state.allowForkExport);
  const exportAllowed = !isSharedWorkspace || allowForkExport;
  const share = useCollabStore((state) => doc && state.activeShareByWorkspace[doc.id]);
  const following = useCollabStore((state) => state.workspaceId === doc?.id && state.followingClientId !== null);
  const pauseFollow = useCollabStore((state) => state.pauseFollow);
  const [shareOpen, setShareOpen] = useState(false);
  const [desktopFallback, setDesktopFallback] = useState<DesktopDeepLinkFallbackInfo | null>(null);
  const [copiedFallbackUrl, setCopiedFallbackUrl] = useState(false);
  const cancelDeepLinkRef = useRef<(() => void) | null>(null);
  const mountedPenBoxVisible = usePenBoxVisible();
  const showUndoRedo = !(penBoxVisible ?? mountedPenBoxVisible);
  const focusedDocId = focusedContext?.readerDoc?.id ?? (focusedContext?.kind === 'companion'
    ? focusedContext.ownerDoc?.id : focusedContext?.kind === 'canvas' || focusedContext?.kind === 'empty'
      ? undefined : doc?.workspace?.focusedDocId ?? doc?.id);
  const storedFocusedDocKind = useInkStore((state) => state.documents.find(({ id }) => id === focusedDocId)?.kind ?? doc?.kind);
  const focusedDocKind = focusedContext?.kind === 'pdf' || focusedContext?.kind === 'docx'
    ? focusedContext.kind : storedFocusedDocKind;
  const storedReader = useInkStore((state) => activeReader === undefined
    ? state.documents.find(({ id }) => id === focusedDocId) ?? doc : activeReader);
  const reader = focusedContext ? focusedContext.readerDoc : storedReader;
  const pdfOpenError = useTransferStore((state) => reader?.kind === 'pdf' && state.pdfOpenError?.documentId === reader.id
    ? state.pdfOpenError : null);
  const marginDocument = reader?.kind === 'pdf' || reader?.kind === 'docx' ? reader : undefined;
  const dockRoot = doc?.workspace?.dockRoot;
  const scratchpad = useMemo(() => focusedContext
    ? focusedContext.kind === 'companion' || Boolean(focusedDocId && dockRoot
      && listAllTabs(dockRoot).some((tab) => tab.kind === 'companion-notes' && tab.docId === focusedDocId))
    : dockRoot
      ? listAllTabs(dockRoot).some((tab) => tab.kind === 'companion-notes' && tab.docId === focusedDocId)
    : legacyScratchpadOpen, [dockRoot, focusedContext, focusedDocId, legacyScratchpadOpen]);
  const page = focusedContext?.livePage ?? storedPage;
  const pageCount = focusedContext?.pageCount ?? storedPageCount;
  const paginated = focusedContext ? Boolean(focusedContext.readerDoc) : activeReader === undefined
    ? Boolean(focusedDocKind && focusedDocKind !== 'board') : Boolean(activeReader);
  const canvasPaper = workspaceStage && (focusedContext ? focusedContext.kind === 'canvas' : activeReader === null)
    && (historyTarget.startsWith('board:') || historyTarget.startsWith('workspace-canvas:') || historyTarget.startsWith('pdf-scratch-doc:'));
  const layerOwner = focusedContext?.kind === 'empty' ? null : focusedContext?.ownerDoc ?? doc;
  const layerKind: 'pdf' | 'docx' | 'canvas' | 'companion' = focusedContext?.kind === 'pdf' || focusedContext?.kind === 'docx'
    ? focusedContext.kind : focusedContext?.kind === 'companion' ? 'companion'
      : focusedContext?.kind === 'canvas' ? 'canvas'
        : activeReader?.kind === 'pdf' || activeReader?.kind === 'docx' ? activeReader.kind : 'canvas';

  useEffect(() => {
    if (!zen) return;
    zenHoverReadyAt.current = performance.now() + zenHoverGraceMs;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.closest('.ink-top-bar')) active.blur();
    return () => {
      zenHoverReadyAt.current = Infinity;
      zenHoverNeedsLeave.current = false;
    };
  }, [zen]);

  useEffect(() => { setShareOpen(false); }, [doc?.id]);
  useEffect(() => () => { cancelDeepLinkRef.current?.(); }, []);

  if (!doc) return null;
  const store = useInkStore.getState();
  const onlineCount = share?.activeCount ?? 0;
  const shareLabel = onlineCount ? `分享 · ${onlineCount}` : '分享';
  const showOpenInDesktop = runtimeAdapter.platform !== 'tauri' && window.location.pathname.startsWith('/w/');
  const openInDesktop = () => {
    cancelDeepLinkRef.current?.();
    setDesktopFallback(null);
    setCopiedFallbackUrl(false);
    cancelDeepLinkRef.current = launchDesktopDeepLink({
      targetUrl: window.location.href,
      onFallback: (info) => {
        cancelDeepLinkRef.current = null;
        setDesktopFallback(info);
      },
    });
  };
  const goToPage = (next: number) => {
    pauseFollow();
    if (marginDocument) store.requestPdfJump(Math.max(1, Math.min(pageCount, next)), undefined, marginDocument.id, focusedContext?.groupId ?? undefined);
  };
  const changeZoom = (next: number) => { pauseFollow(); onZoomChange(next); };

  if (zen) {
    return <>
      <CollabFollowStatus workspaceId={doc.id} />
      <div className="zen-window-shell folven-window-drag-host">
        <WindowDragRegion />
        <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="zen-exit-pill"
          onPointerEnter={(event) => {
            if (event.pointerType === 'touch') return;
            // If the pill appeared under the pointer, require it to leave first.
            if (performance.now() < zenHoverReadyAt.current) zenHoverNeedsLeave.current = true;
            else if (!zenHoverNeedsLeave.current) setZen(false);
          }}
          onPointerLeave={(event) => {
            if (event.pointerType !== 'touch') zenHoverNeedsLeave.current = false;
          }}>
          <button type="button" onClick={() => setZen(false)}
            className="flex h-8 items-center gap-1.5 rounded-full px-3 text-[12px] font-medium transition-colors">
            <Minimize2 className="h-3.5 w-3.5" strokeWidth={1.5} /><span>退出禅模式</span>
            <kbd className="font-mono-tabular text-[10px] text-[var(--ink-text-muted)]">Tab</kbd>
          </button>
        </LiquidSurface>
        <WindowControls className="zen-window-controls workspace-glass" />
      </div>
    </>;
  }

  const zoomPill = <div className="ws-view-well flex shrink-0 items-center gap-0.5 rounded-full px-0.5 py-0.5" role="group" aria-label="缩放">
    <button type="button" aria-label="缩小" title="缩小" onClick={() => changeZoom(zoom / 1.2)}
      className="flex h-5 w-5 items-center justify-center rounded-[5px] text-[var(--ink-text-secondary)] hover:bg-[var(--ink-subtle)]"><Minus className="h-3 w-3" strokeWidth={1.5} /></button>
    <button type="button" title="恢复 100%" aria-label={`缩放 ${Math.round(zoom * 100)}%，恢复原始大小`} onClick={() => changeZoom(1)}
      className="font-mono-tabular min-w-[46px] rounded-[5px] px-1 text-center text-[11.5px] font-medium text-[var(--ink-text-primary)] hover:bg-[var(--ink-subtle)]">
      {Math.round(zoom * 100)}%</button>
    <button type="button" aria-label="放大" title="放大" onClick={() => changeZoom(zoom * 1.2)}
      className="flex h-5 w-5 items-center justify-center rounded-[5px] text-[var(--ink-text-secondary)] hover:bg-[var(--ink-subtle)]"><Plus className="h-3 w-3" strokeWidth={1.5} /></button>
    {divider}
    <button type="button" aria-label={paginated ? '适应宽度' : '适应内容'} title={paginated ? '适应宽度' : '适应内容'} onClick={() => { pauseFollow(); onFit(); }}
      className="flex h-5 w-5 items-center justify-center rounded-[5px] text-[var(--ink-text-secondary)] hover:bg-[var(--ink-subtle)]"><Expand className="h-3 w-3" strokeWidth={1.5} /></button>
  </div>;

  const pager = paginated && <div className="ws-view-well ws-ctx-delta flex shrink-0 items-center gap-0.5 rounded-full px-1 py-0.5">
    <button type="button" onClick={() => goToPage(page - 1)} disabled={page <= 1} aria-label="上一页"
      className="flex h-5 w-5 items-center justify-center rounded-[5px] text-[var(--ink-text-secondary)] hover:bg-[var(--ink-subtle)] disabled:opacity-35"><ChevronLeft className="h-3 w-3" strokeWidth={1.5} /></button>
    <span className="font-mono-tabular px-2 text-[11.5px] font-medium whitespace-nowrap text-[var(--ink-text-primary)]"
      aria-label={`第 ${pageCount ? page : 0} 页，共 ${pageCount} 页`}>{pageCount ? page : 0} / {pageCount}</span>
    <button type="button" onClick={() => goToPage(page + 1)} disabled={page >= pageCount} aria-label="下一页"
      className="flex h-5 w-5 items-center justify-center rounded-[5px] text-[var(--ink-text-secondary)] hover:bg-[var(--ink-subtle)] disabled:opacity-35"><ChevronRight className="h-3 w-3" strokeWidth={1.5} /></button>
  </div>;

  const documentTools = <>
    {canvasPaper && <PaperSettingsPopover document={doc} resourceId={focusedContext?.resource?.id} showLabel={false} />}
    {focusedContext?.kind === 'companion' && focusedContext.ownerDoc &&
      <PaperSettingsPopover document={focusedContext.ownerDoc} target="scratchpad" showLabel={false} />}
    {marginDocument && <MarginControl document={marginDocument} />}
    {paginated && <IconButton label="区域摘录" active={clipMode} className="ws-ctx-delta" onClick={() => store.setClipMode(!clipMode)}>
      <ScanLine className={icon} strokeWidth={1.5} />
    </IconButton>}
    {!onConvertQuickPdf && (paginated || scratchpad) && <button type="button" aria-label="随页笔记" title="打开或关闭随页笔记" aria-pressed={scratchpad} disabled={!pageCount && !scratchpad}
      onClick={() => onScratchpad(!scratchpad)}
      className={`${documentPillClass(scratchpad)} ws-ctx-delta`}>
      <Columns2 className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />
      <span>随页笔记</span>
    </button>}
  </>;

  const contextActions = <>
    <LayoutPresetPopover doc={doc} />
    <Popover label="图层" disabled={!layerOwner} trigger={<Layers className={icon} strokeWidth={1.5} />} align="end">
      {layerOwner && <LayerPanel key={`${layerOwner.id}:${layerKind}`}
        ownerDocId={layerOwner.id} resourceKind={layerKind} targetId={historyTarget} />}
    </Popover>
    {documentTools}
  </>;

  const workspaceTabs = <>
    <WorkspaceTabs />
    {collaborationTabs}
    <IconButton label="新建工作区" title="新建工作区" className="ws-new-workspace" onClick={() => void addBoard()}>
      <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
    </IconButton>
  </>;

  const account = <AccountBadge onCloudAuth={onCloudAuth} onSettings={onSettings} onSync={onSync} syncStatus={pdfOpenError?.message ?? syncStatus} />;

  return <header className="ink-top-bar ink-material-l1 relative z-30 flex shrink-0 items-center border-b border-[var(--ink-border)] px-2.5 select-none"
    aria-label="工作区工具栏" data-collab-following={following || undefined}
    data-workspace-stage={workspaceStage ? 'true' : undefined} data-context-paper={canvasPaper || undefined}>
    <WindowDragRegion />
    <div className="ws-capsule ws-capsule-left ink-topbar-navigation workspace-glass"
      data-lg-proximity-target="true">
      <div className="ws-primary-app-switcher"><AppSwitcher onSettings={onSettings} /></div>
      {divider}
      <button type="button" onClick={showLibrary} aria-label="返回书架" title="返回书架"
        className="ws-icon-button ws-library-button flex h-7 shrink-0 items-center gap-1 px-1.5 text-[12px] font-medium whitespace-nowrap">
        <ChevronLeft className="h-3.5 w-3.5" strokeWidth={1.5} />
        <span className="ws-library-label">书架</span>
      </button>
      {onConvertQuickPdf ? <LiquidPillButton variant="prominent" size="sm" className="ws-convert-quick" onClick={onConvertQuickPdf}>
        <PanelsTopLeft size={14} strokeWidth={1.5} />转为工作区
      </LiquidPillButton> : <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="ws-explorer-toggle">
        <IconButton label={'展开/收起工作区资料栏 (Ctrl+\\)'} active={sidebarOpen} aria-controls="workspace-explorer"
          aria-expanded={sidebarOpen} onClick={toggleSidebar}>
          {sidebarOpen ? <PanelLeftClose className={icon} strokeWidth={1.5} /> : <PanelLeftOpen className={icon} strokeWidth={1.5} />}
        </IconButton>
      </LiquidSurface>}
      {workspaceTabs}
      <Popover label="切换工作区" className="ws-compact-tabs"
        trigger={<PanelsTopLeft className={icon} strokeWidth={1.5} />}>
        <div className="ws-compact-tab-list">
          {workspaceTabs}
        </div>
      </Popover>
      {showUndoRedo && <>
        {divider}
        <IconButton label="撤销 (Ctrl+Z)" disabled={!canUndo} onClick={() => store.undo(historyTarget, doc.id)}><Undo2 className={icon} strokeWidth={1.5} /></IconButton>
        <IconButton label="重做 (Ctrl+Y)" disabled={!canRedo} onClick={() => store.redo(historyTarget, doc.id)}><Redo2 className={icon} strokeWidth={1.5} /></IconButton>
      </>}
    </div>

    {focusedContext?.kind !== 'empty' && <div className="ws-capsule ws-capsule-center workspace-glass"
      data-lg-proximity-target="true">
      <div className="ink-topbar-view-controls">{zoomPill}</div>
      <div className="ink-topbar-document-tools">
        {pager}
        {contextActions}
      </div>
      <Popover label="视图工具" className="ink-topbar-compact-document-tools"
        trigger={<SlidersHorizontal className={icon} strokeWidth={1.5} />}>
        <div className="ws-compact-context">
          <div className="ws-compact-view-controls">{zoomPill}</div>
          {pager}
          {contextActions}
        </div>
      </Popover>
    </div>}

    <div className="ws-capsule ws-capsule-right ink-topbar-actions workspace-glass"
      data-lg-proximity-target="true">
      <IconButton label="搜索 (Ctrl+K / Ctrl+F)" onClick={onCommand}><Search className={icon} strokeWidth={1.5} /></IconButton>
      <button type="button" aria-label={shareLabel} title="分享工作区" aria-haspopup="dialog" onClick={() => setShareOpen(true)}
        className={`${documentPillClass(Boolean(share))} ws-share-button`}>
        <Share2 className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />
        {onlineCount > 0 && <span className="collab-live-dot" aria-hidden="true" />}
      </button>
      <div className="ws-system-status"><CollabPresence workspaceId={doc.id} /></div>
      <TransferStatusPill pdfOpenError={pdfOpenError} syncStatus={syncStatus} syncDiagnostic={syncDiagnostic} syncProgress={syncProgress}
        onSync={onSync} onCancelSync={onCancelSync} />
      <div className="ws-system-status ink-topbar-account">{account}</div>
      <IconButton label="设置" onClick={onSettings}><Settings className={icon} strokeWidth={1.5} /></IconButton>
      <Popover label="更多操作" className="ws-more-actions" trigger={<MoreHorizontal className={icon} strokeWidth={1.5} />} align="end" closeOnSelect>
        <div className="grid w-56 max-w-full gap-0.5">
          <div className="ws-compact-system-status">
            <CollabPresence workspaceId={doc.id} />
            {account}
          </div>
          {onAttachResource && <MenuRow icon={FilePlus2} label="添加资料到工作区" onClick={onAttachResource} />}
          {onCreateBlockDoc && <MenuRow icon={FilePlus2} label="新建块文档" onClick={onCreateBlockDoc} />}
          {onCreateCanvas && <MenuRow icon={Plus} label="新建画布" onClick={onCreateCanvas} />}
          {onDeleteQuickPdf && <MenuRow icon={Trash2} label="删除 PDF" onClick={onDeleteQuickPdf} />}
          <MenuRow icon={History} label={timeMachineOpen ? '关闭时光机' : '时光机'} onClick={() => setTimeMachineOpen(!timeMachineOpen)} />
          {!onConvertQuickPdf && <WorkspaceReferencesPopover key={doc.id} doc={doc} menuRow />}
          {exportAllowed && <MenuRow icon={Download} label="导出" onClick={onExport} />}
          <MenuRow icon={FilePlus2} label="导入 PDF / DOCX / .inkos" onClick={onOpen} />
          <div className="ws-more-actions-divider" role="separator" />
          {showOpenInDesktop && <MenuRow icon={Monitor} label="在桌面端打开" onClick={openInDesktop} />}
          <MenuRow icon={Maximize2} label="禅模式" hint="Ctrl Shift \" onClick={() => setZen(true)} />
          <RecentDropdown menuRow />
          <MenuRow icon={CircleHelp} label="关于与开源致谢" onClick={onAbout} />
        </div>
      </Popover>
    </div>
    <WindowControls className="ws-window-controls workspace-glass" />
    <CollabFollowStatus workspaceId={doc.id} />
    {desktopFallback && <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="ws-desktop-fallback-notice" role="status">
      <span>未检测到素幅桌面端，请确认已安装或复制链接后在桌面端打开。</span>
      <div className="ws-desktop-fallback-actions">
        <LiquidPillButton size="sm" onClick={() => {
          void navigator.clipboard?.writeText(desktopFallback.targetUrl).then(() => setCopiedFallbackUrl(true)).catch(() => undefined);
        }}>
          <Copy size={12} strokeWidth={1.6} aria-hidden="true" />
          {copiedFallbackUrl ? '已复制' : '复制链接'}
        </LiquidPillButton>
        <a href={desktopFallback.downloadUrl} target="_blank" rel="noopener noreferrer"
          className="inline-flex h-7 items-center rounded-full bg-[var(--accent)] px-2.5 text-[11.5px] font-medium text-white no-underline hover:opacity-90">
          下载桌面端
        </a>
        <button type="button" aria-label="关闭桌面端打开提示" onClick={() => setDesktopFallback(null)}
          className="flex h-6 w-6 items-center justify-center rounded-full text-[var(--ink-text-muted)] hover:bg-[var(--ink-subtle)] hover:text-[var(--ink-text-primary)]">
          <X size={13} strokeWidth={1.6} />
        </button>
      </div>
    </LiquidSurface>}
    {shareOpen && <ShareWorkspaceModal key={doc.id} workspaceId={doc.id} resourceKind="workspace" unified title={doc.title}
      config={syncEnabled && serverUrl.trim() ? { serverUrl, authToken } : null}
      onClose={() => setShareOpen(false)} onSync={onSyncForShare}
      onCloudAuth={() => { setShareOpen(false); onCloudAuth(); }} />}
  </header>;
}

function MenuRow({ icon: Icon, label, hint, indicator, onClick }: {
  icon: typeof Search; label: string; hint?: string; indicator?: ReactNode; onClick(): void;
}) {
  return <button type="button" onClick={onClick} data-menu-item
    className="flex w-full items-center justify-between gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12px] text-[var(--ink-text-primary)] hover:bg-[var(--ink-subtle)]">
    <span className="flex min-w-0 items-center gap-2"><Icon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-text-muted)]" strokeWidth={1.5} /><span className="truncate">{label}</span></span>
    {hint && <kbd className="font-mono-tabular text-[10px] text-[var(--ink-text-muted)]">{hint}</kbd>}
    {indicator}
  </button>;
}
