import {
  ChevronLeft, ChevronRight, CircleHelp, Columns2, Download, Expand,
  FilePlus2, History, Layers, Maximize2, Minimize2, Minus, MoreHorizontal,
  PanelLeftClose, PanelLeftOpen, PanelsTopLeft, Plus, Redo2, ScanSearch, ScanLine, Search, Settings, Share2, SlidersHorizontal, Trash2, Undo2,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { useI18n, type MessageKey } from '../i18n';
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
import { buildDesktopDeepLinkUrl } from '../runtime/deepLink';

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
}

const layoutPresets: { id: DockLayoutPreset; labelKey: MessageKey }[] = [
  { id: 'single', labelKey: 'topbar.layout.single' },
  { id: 'split-2', labelKey: 'topbar.layout.split-2' },
  { id: 't-3', labelKey: 'topbar.layout.t-3' },
  { id: 'cols-3', labelKey: 'topbar.layout.cols-3' },
  { id: 'grid-2x2', labelKey: 'topbar.layout.grid-2x2' },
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
  const { t } = useI18n();
  const workspace = doc.workspace;
  const layout = workspace?.dockRoot
    ? getDockLayoutPreset(workspace.dockRoot)
    : legacyLayoutPresets[workspace?.layout ?? 'single'] ?? 'single';
  return <Popover label={t('topbar.layout')} align="end" trigger={<>
    <Columns2 className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />
    <span>{t('topbar.layout')}</span>
  </>} triggerClassName={documentPillClass(false)}>
    <div className="grid w-[180px] gap-1 p-1">
      {layoutPresets.map(({ id, labelKey }) => <button key={id} type="button" data-menu-item
        onClick={() => { void setWorkspaceDockPreset(doc.id, id); }}
        aria-pressed={layout === id}
        className={`flex w-full items-center gap-2.5 rounded-[7px] px-2 py-1.5 text-left text-[12px] transition-colors ${layout === id
          ? 'bg-[var(--accent-soft)] font-medium text-[var(--accent)]' : 'text-[var(--ink-text-primary)] hover:bg-[var(--ink-subtle)]'}`}>
        <span className="shrink-0 text-[var(--ink-text-secondary)]"><LayoutGlyph preset={id} active={layout === id} /></span>
        <span>{t(labelKey)}</span>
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
  onSync, onCancelSync, onSyncForShare, onAttachResource, onConvertQuickPdf, onCreateCanvas, onCreateBlockDoc, onDeleteQuickPdf, collaborationTabs }: TopBarProps) {
  const { t } = useI18n();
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

  if (!doc) return null;
  const store = useInkStore.getState();
  const onlineCount = share?.activeCount ?? 0;
  const shareLabel = onlineCount ? t('topbar.shareOnline', { count: onlineCount }) : t('topbar.share');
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
            <Minimize2 className="h-3.5 w-3.5" strokeWidth={1.5} /><span>{t('topbar.exitZen')}</span>
            <kbd className="font-mono-tabular text-[10px] text-[var(--ink-text-muted)]">Tab</kbd>
          </button>
        </LiquidSurface>
        <WindowControls className="zen-window-controls workspace-glass" />
      </div>
    </>;
  }

  const zoomPill = <div className="ws-view-well flex shrink-0 items-center gap-0.5 rounded-full px-0.5 py-0.5" role="group" aria-label={t('topbar.zoomAria')}>
    <button type="button" aria-label={t('topbar.zoomOut')} title={t('topbar.zoomOut')} onClick={() => changeZoom(zoom / 1.2)}
      className="flex h-5 w-5 items-center justify-center rounded-[5px] text-[var(--ink-text-secondary)] hover:bg-[var(--ink-subtle)]"><Minus className="h-3 w-3" strokeWidth={1.5} /></button>
    <button type="button" title={t('topbar.zoomReset')} aria-label={t('topbar.zoomResetAria', { percent: Math.round(zoom * 100) })} onClick={() => changeZoom(1)}
      className="font-mono-tabular min-w-[46px] rounded-[5px] px-1 text-center text-[11.5px] font-medium text-[var(--ink-text-primary)] hover:bg-[var(--ink-subtle)]">
      {Math.round(zoom * 100)}%</button>
    <button type="button" aria-label={t('topbar.zoomIn')} title={t('topbar.zoomIn')} onClick={() => changeZoom(zoom * 1.2)}
      className="flex h-5 w-5 items-center justify-center rounded-[5px] text-[var(--ink-text-secondary)] hover:bg-[var(--ink-subtle)]"><Plus className="h-3 w-3" strokeWidth={1.5} /></button>
    {divider}
    <button type="button" aria-label={paginated ? t('topbar.fitWidth') : t('topbar.fitContent')} title={paginated ? t('topbar.fitWidth') : t('topbar.fitContent')} onClick={() => { pauseFollow(); onFit(); }}
      className="flex h-5 w-5 items-center justify-center rounded-[5px] text-[var(--ink-text-secondary)] hover:bg-[var(--ink-subtle)]"><Expand className="h-3 w-3" strokeWidth={1.5} /></button>
  </div>;

  const pager = paginated && <div className="ws-view-well ws-ctx-delta flex shrink-0 items-center gap-0.5 rounded-full px-1 py-0.5">
    <button type="button" onClick={() => goToPage(page - 1)} disabled={page <= 1} aria-label={t('topbar.prevPage')}
      className="flex h-5 w-5 items-center justify-center rounded-[5px] text-[var(--ink-text-secondary)] hover:bg-[var(--ink-subtle)] disabled:opacity-35"><ChevronLeft className="h-3 w-3" strokeWidth={1.5} /></button>
    <span className="font-mono-tabular px-2 text-[11.5px] font-medium whitespace-nowrap text-[var(--ink-text-primary)]"
      aria-label={t('topbar.pageAria', { page: pageCount ? page : 0, count: pageCount })}>{pageCount ? page : 0} / {pageCount}</span>
    <button type="button" onClick={() => goToPage(page + 1)} disabled={page >= pageCount} aria-label={t('topbar.nextPage')}
      className="flex h-5 w-5 items-center justify-center rounded-[5px] text-[var(--ink-text-secondary)] hover:bg-[var(--ink-subtle)] disabled:opacity-35"><ChevronRight className="h-3 w-3" strokeWidth={1.5} /></button>
  </div>;

  const documentTools = <>
    {canvasPaper && <PaperSettingsPopover document={doc} resourceId={focusedContext?.resource?.id} showLabel={false} />}
    {focusedContext?.kind === 'companion' && focusedContext.ownerDoc &&
      <PaperSettingsPopover document={focusedContext.ownerDoc} target="scratchpad" showLabel={false} />}
    {marginDocument && <MarginControl document={marginDocument} />}
    {paginated && <IconButton label={t('topbar.clip')} active={clipMode} className="ws-ctx-delta" onClick={() => store.setClipMode(!clipMode)}>
      <ScanLine className={icon} strokeWidth={1.5} />
    </IconButton>}
    {!onConvertQuickPdf && (paginated || scratchpad) && <button type="button" aria-label={t('topbar.scratchpad')} title={t('topbar.scratchpadTitle')} aria-pressed={scratchpad} disabled={!pageCount && !scratchpad}
      onClick={() => onScratchpad(!scratchpad)}
      className={`${documentPillClass(scratchpad)} ws-ctx-delta`}>
      <Columns2 className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />
      <span>{t('topbar.scratchpad')}</span>
    </button>}
  </>;

  const contextActions = <>
    <LayoutPresetPopover doc={doc} />
    <Popover label={t('topbar.layers')} disabled={!layerOwner} trigger={<Layers className={icon} strokeWidth={1.5} />} align="end">
      {layerOwner && <LayerPanel key={`${layerOwner.id}:${layerKind}`}
        ownerDocId={layerOwner.id} resourceKind={layerKind} targetId={historyTarget} />}
    </Popover>
    {documentTools}
  </>;

  const workspaceTabs = <>
    <WorkspaceTabs />
    {collaborationTabs}
    <IconButton label={t('topbar.newWorkspace')} title={t('topbar.newWorkspace')} className="ws-new-workspace" onClick={() => void addBoard()}>
      <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
    </IconButton>
  </>;

  const account = <AccountBadge onCloudAuth={onCloudAuth} onSettings={onSettings} onSync={onSync} syncStatus={pdfOpenError?.message ?? syncStatus} />;

  return <header className="ink-top-bar ink-material-l1 relative z-30 flex shrink-0 items-center border-b border-[var(--ink-border)] px-2.5 select-none"
    aria-label={t('topbar.aria')} data-collab-following={following || undefined}
    data-workspace-stage={workspaceStage ? 'true' : undefined} data-context-paper={canvasPaper || undefined}>
    <WindowDragRegion />
    <div className="ws-capsule ws-capsule-left ink-topbar-navigation workspace-glass"
      data-lg-proximity-target="true">
      <div className="ws-primary-app-switcher"><AppSwitcher onSettings={onSettings} /></div>
      {divider}
      <button type="button" onClick={showLibrary} aria-label={t('topbar.backToLibrary')} title={t('topbar.backToLibrary')}
        className="ws-icon-button ws-library-button flex h-7 shrink-0 items-center gap-1 px-1.5 text-[12px] font-medium whitespace-nowrap">
        <ChevronLeft className="h-3.5 w-3.5" strokeWidth={1.5} />
        <span className="ws-library-label">{t('topbar.library')}</span>
      </button>
      {onConvertQuickPdf ? <LiquidPillButton variant="prominent" size="sm" className="ws-convert-quick" onClick={onConvertQuickPdf}>
        <PanelsTopLeft size={14} strokeWidth={1.5} />{t('topbar.convertToWorkspace')}
      </LiquidPillButton> : <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="ws-explorer-toggle">
        <IconButton label={t('topbar.toggleExplorer')} active={sidebarOpen} aria-controls="workspace-explorer"
          aria-expanded={sidebarOpen} onClick={toggleSidebar}>
          {sidebarOpen ? <PanelLeftClose className={icon} strokeWidth={1.5} /> : <PanelLeftOpen className={icon} strokeWidth={1.5} />}
        </IconButton>
      </LiquidSurface>}
      {workspaceTabs}
      <Popover label={t('topbar.switchWorkspace')} className="ws-compact-tabs"
        trigger={<PanelsTopLeft className={icon} strokeWidth={1.5} />}>
        <div className="ws-compact-tab-list">
          {workspaceTabs}
        </div>
      </Popover>
      {divider}
      <IconButton label={t('topbar.undo')} disabled={!canUndo} onClick={() => store.undo(historyTarget, doc.id)}><Undo2 className={icon} strokeWidth={1.5} /></IconButton>
      <IconButton label={t('topbar.redo')} disabled={!canRedo} onClick={() => store.redo(historyTarget, doc.id)}><Redo2 className={icon} strokeWidth={1.5} /></IconButton>
    </div>

    {focusedContext?.kind !== 'empty' && <div className="ws-capsule ws-capsule-center workspace-glass"
      data-lg-proximity-target="true">
      <div className="ink-topbar-view-controls">{zoomPill}</div>
      <div className="ink-topbar-document-tools">
        {pager}
        {contextActions}
      </div>
      <Popover label={t('topbar.viewTools')} className="ink-topbar-compact-document-tools"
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
      {runtimeAdapter.platform !== 'tauri' && window.location.pathname.startsWith('/w/') &&
        <LiquidPillButton size="sm" onClick={() => { window.location.href = buildDesktopDeepLinkUrl(window.location.href); }}>{t('topbar.openInDesktop')}</LiquidPillButton>}
      {onAttachResource && <IconButton label={t('topbar.addResource')} title={t('topbar.addResourceTitle')} className="ws-desktop-action" onClick={onAttachResource}>
        <Plus className={icon} strokeWidth={1.5} />
      </IconButton>}
      <IconButton label={t('topbar.timeMachine')} title={t('topbar.timeMachineTitle')} active={timeMachineOpen} className="ws-desktop-action"
        onClick={() => setTimeMachineOpen(!timeMachineOpen)}><History className={icon} strokeWidth={1.5} /></IconButton>
      <IconButton label={t('topbar.search')} onClick={onCommand}><Search className={icon} strokeWidth={1.5} /></IconButton>
      {!onConvertQuickPdf && <WorkspaceReferencesPopover key={doc.id} doc={doc} />}
      <button type="button" aria-label={shareLabel} title={t('topbar.shareTitle')} aria-haspopup="dialog" onClick={() => setShareOpen(true)}
        className={`${documentPillClass(Boolean(share))} ws-desktop-action ws-share-button`}>
        <Share2 className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />
        {onlineCount > 0 && <span className="collab-live-dot" aria-hidden="true" />}
      </button>
      <IconButton label={t('topbar.export')} className="ws-compact-action" onClick={onExport}><Download className={icon} strokeWidth={1.5} /></IconButton>
      <div className="ws-system-status"><CollabPresence workspaceId={doc.id} /></div>
      <TransferStatusPill pdfOpenError={pdfOpenError} syncStatus={syncStatus} syncDiagnostic={syncDiagnostic} syncProgress={syncProgress}
        onSync={onSync} onCancelSync={onCancelSync} />
      <div className="ws-system-status ink-topbar-account">{account}</div>
      <IconButton label={t('topbar.settings')} onClick={onSettings} className="ws-compact-action"><Settings className={icon} strokeWidth={1.5} /></IconButton>
      <Popover label={t('topbar.moreActions')} className="ws-more-actions" trigger={<MoreHorizontal className={icon} strokeWidth={1.5} />} align="end" closeOnSelect>
        <div className="grid w-56 max-w-full gap-0.5">
          <div className="ws-compact-system-status">
            <CollabPresence workspaceId={doc.id} />
            {account}
          </div>
          {onAttachResource && <MenuRow icon={FilePlus2} label={t('topbar.addResourceMenu')} onClick={onAttachResource} />}
          {onCreateBlockDoc && <MenuRow icon={FilePlus2} label={t('topbar.newBlockDoc')} onClick={onCreateBlockDoc} />}
          {onCreateCanvas && <MenuRow icon={Plus} label={t('topbar.newCanvas')} onClick={onCreateCanvas} />}
          {onDeleteQuickPdf && <MenuRow icon={Trash2} label={t('topbar.deletePdf')} onClick={onDeleteQuickPdf} />}
          <MenuRow icon={History} label={timeMachineOpen ? t('topbar.closeTimeMachine') : t('topbar.timeMachine')} onClick={() => setTimeMachineOpen(!timeMachineOpen)} />
          <MenuRow icon={Share2} label={shareLabel} onClick={() => setShareOpen(true)}
            indicator={onlineCount > 0 && <span className="collab-live-dot mr-1.5" aria-hidden="true" />} />
          {exportAllowed && <MenuRow icon={Download} label={t('topbar.export')} onClick={onExport} />}
          <MenuRow icon={FilePlus2} label={t('topbar.importMenu')} onClick={onOpen} />
          <MenuRow icon={ScanSearch} label={t('topbar.searchCommands')} hint="Ctrl K" onClick={onCommand} />
          <MenuRow icon={Settings} label={t('topbar.settings')} onClick={onSettings} />
          <RecentDropdown />
          <MenuRow icon={Maximize2} label={t('topbar.zenMode')} hint="Ctrl Shift \" onClick={() => setZen(true)} />
          <MenuRow icon={CircleHelp} label={t('topbar.about')} onClick={onAbout} />
        </div>
      </Popover>
      <button type="button" onClick={() => setZen(true)} title={t('topbar.zenModeTitle')} aria-label={t('topbar.zenMode')}
        className="ws-icon-button ws-compact-action grid h-7 w-7 shrink-0 place-items-center">
        <Maximize2 className={icon} strokeWidth={1.5} />
      </button>
    </div>
    <WindowControls className="ws-window-controls workspace-glass" />
    <CollabFollowStatus workspaceId={doc.id} />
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
