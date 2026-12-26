import { ArrowDownLeft, ArrowLeft, ArrowUpRight, Expand, LayoutGrid, Link2, Minus, Plus, X } from 'lucide-react';
import { lazy, memo, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEventHandler, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { isEditing, useCanvasSurfaceCommands, useWritingState } from '../canvas/canvasInteraction';
import { CanvasPaneOffscreenContext } from '../canvas/canvasPaneVisibility';
import { collabStyle } from './CollabPresence';
import { InkCanvas } from '../canvas/InkCanvas';
import { suiteConfig } from '../config/suiteConfig';
import { inkDb } from '../db/inkDb';
import { insertImportedPageFrames } from '../pdf/canvasPageFrameImport';
import type { ImportPageSize } from '../pdf/pageFrameImport';
import type { PdfSource } from '../pdf/PdfWorkspace';
import { listPdfPages } from '../pdf/pdfPageOrder';
import { popOutDockTab, poppedOutTabOwnsAnchor, recallPoppedOutTab, routeAnchorToPopout, usePoppedOutTabs } from '../runtime/popoutTabs';
import { focusMainWindow, focusPopoutWindow } from '../runtime/windowManager';
import { getGuestShareAuthHeaders, useCollabStore } from '../store/collabStore';
import {
  addNamedCanvasToWorkspace, closeDockTab, dropDockResource, focusDockGroup, focusOrOpenDockResource, openDockTarget, openTab, resizeDockSplit, setDockCompanionPin,
  showLibrary, convertQuickPdf, openWorkspaceResourceInNextPane, sameValue, switchWorkspaceVideo, updateDocument, updateReadingState,
} from '../store/library';
import { guestDockLayoutDiffers, guestDockStorageKey, getGuestDockOverride, initializeGuestDockOverride,
  resetGuestDockOverride, subscribeGuestDockOverride } from '../store/guestDockLayout';
import { documentReferenceWorkspace, openDocumentReference, openResourceAnchor } from '../store/spatialLinkNavigation';
import { BlockDocumentPane } from '../blocknote/blockWorkspace';
import { ImageWorkspace } from '../image/ImageWorkspace';
import { VideoWorkspace, type VideoNavigation } from '../video/VideoWorkspace';
import { buildWorkspaceVideoPlaylist, resolveAdjacentVideo, type WorkspaceVideoEntry } from '../video/workspaceVideoPlaylist';
import { WebPaneWorkspace } from '../web/WebPaneWorkspace';
import { formatSpatialAnchorLabel, resolveSpatialLinkJump } from '../store/spatialLinks';
import { restoreWorkspaceSnapshot, SnapshotRestoreError, SnapshotRestoreRefreshError } from '../store/timeMachine';
import { resolveBoardPaper, resolveScratchpadPaper, selectDocumentLayers, useInkStore } from '../store/useInkStore';
import { setCurrentReaderPage } from '../store/focusedContext';
import { readCanvasCamera, saveCanvasCamera } from '../store/canvasCameraStore';
import { applyRemoteSessionState } from '../sync/sessionHandoff';
import { multiWindowSync } from '../sync/multiWindowSync';
import { registerWorkspacePreview, WorkspaceSyncContext, WorkspaceSyncStateMachine } from '../sync/workspaceSyncUiState';
import { createSyncClient, documentIdForTarget, SyncHttpError, type BlobDownloadProgress } from '../sync/syncClient';
import { loadVirtualDriveDirectory, readVirtualDriveDirectory, subscribeVirtualDriveDirectories, virtualDriveDirectoryVersion } from '../sync/virtualDriveDirectoryCache';
import type {
  CanvasTargetId, InkDocument, ReadingState,
  SpatialAnchor, SpatialLink, WorkspacePaneSlot, WorkspaceResource,
} from '../types/ink';
import { LiquidPillButton, LiquidSurface } from '../ui/glass';
import {
  authorizedWorkspaceView, collectWorkspaceDocIds, DEFAULT_GLOBAL_CANVAS_TITLE, extractShortLabel, getDockResources, getVisiblePanes,
  resolveCanvasTargetId, resolveDefaultWorkspaceCanvas, resolveDockTabTargetId, resolvePaneTargetId, resolveStudyWorkspace,
  resolveClipDestination, resourceForDockTab, targetBelongsToWorkspace, withDockLayout, type ResolvedStudyWorkspaceConfig,
} from '../store/workspaceModel';
import { createDockGroup, findGroup, listAllGroups, listAllTabs, type DockTab, type DockTabGroupNode } from '../store/dockLayout';
import { AiBatchUndoBanner } from './AiBatchUndoBanner';
import { CompanionNotesHeader } from './CompanionScratchpad';
import { DockGroup } from './DockGroup';
import { DockViewport } from './DockViewport';
import { PaneErrorBoundary } from './ErrorBoundary';
import { PaperSettingsPopover } from './PaperSettingsPopover';
import { SpatialLinkContext, type SpatialLinkContextValue } from './spatialLinkContext';
import { TimeMachineDrawer, TimeMachineRestoreFeedback, type TimeMachineRestoreStatus } from './TimeMachineDrawer';
import { captureFolderDrop, extractFolderDrop, sha256Bytes } from '../utils/folderDropImport';
import { composeWorkspaceCover, createWorkspaceCoverTriggers } from '../export/workspaceCover';
import type { ImportFolders } from './FolderImportPicker';
import { hasWorkspaceFileDrag, WorkspaceExplorer } from './WorkspaceExplorer';
import { ExternalDriveModal } from './ExternalDriveModal';
import './spatialLink.css';
import './timeMachine.css';
import './studyWorkspace.css';

const PdfWorkspace = lazy(() => import('../pdf/PdfWorkspace').then(({ PdfWorkspace }) => ({ default: PdfWorkspace })));
const DocxWorkspace = lazy(() => import('../docx/DocxWorkspace').then(({ DocxWorkspace }) => ({ default: DocxWorkspace })));
const noop = () => undefined;

const workspaceDocumentFields = [
  'id', 'parentWorkspaceId', 'title', 'kind', 'pageCount', 'sourceSha256', 'readingState', 'virtualPages', 'hiddenPages',
  'paper', 'paperOverride', 'scratchpadPaperOverride', 'artboard', 'workspace', 'layers', 'layerMode',
  'activeLayerId', 'trashedAt', 'createdAt',
] as const satisfies readonly (keyof InkDocument)[];

function sameWorkspaceDocument(before: InkDocument, after: InkDocument): boolean {
  return before === after || workspaceDocumentFields.every((field) => sameValue(before[field], after[field]));
}

function workspaceDocuments(doc: InkDocument, documents: InkDocument[]) {
  const referenced = new Set(doc.workspace?.resources.map(({ docId }) => docId));
  return documents.filter(({ id, parentWorkspaceId }) => id !== doc.id && (parentWorkspaceId === doc.id || referenced.has(id)));
}

function useWorkspaceDocuments(doc: InkDocument, documents: InkDocument[]) {
  const stable = useRef<InkDocument[]>([]);
  return useMemo(() => {
    const relevant = [doc, ...workspaceDocuments(doc, documents)];
    const before = stable.current;
    const byId = new Map(before.map((entry) => [entry.id, entry]));
    const next = relevant.map((entry) => {
      const previous = byId.get(entry.id);
      return previous && sameWorkspaceDocument(previous, entry) ? previous : entry;
    });
    if (before.length !== next.length || next.some((entry, index) => entry !== before[index])) stable.current = next;
    return stable.current;
  }, [doc, documents]);
}

const linkDocumentFields = [
  'id', 'parentWorkspaceId', 'title', 'kind', 'pageCount', 'sourceSha256', 'virtualPages', 'hiddenPages', 'paper',
  'paperOverride', 'scratchpadPaperOverride',
] as const satisfies readonly (keyof InkDocument)[];

function useLinkDocuments(documents: InkDocument[]) {
  const previous = useRef(documents);
  return useMemo(() => {
    const unchanged = documents.length === previous.current.length && documents.every((doc, index) => {
      const before = previous.current[index];
      if (doc === before) return true;
      const resources = doc.workspace?.resources;
      const previousResources = before.workspace?.resources;
      return linkDocumentFields.every((key) => sameValue(doc[key], before[key])) && doc.readingState.zoom === before.readingState.zoom
        && sameValue(resources, previousResources);
    });
    if (!unchanged) previous.current = documents;
    return previous.current;
  }, [documents]);
}

function sameWorkspaceViewProps(previous: StudyWorkspaceViewProps, next: StudyWorkspaceViewProps): boolean {
  const keys = Object.keys(next) as (keyof StudyWorkspaceViewProps)[];
  if (keys.length !== Object.keys(previous).length || keys.some((key) =>
    key !== 'doc' && key !== 'documents' && previous[key] !== next[key])) return false;
  if (!sameWorkspaceDocument(previous.doc, next.doc)) return false;
  if (previous.documents === next.documents) return true;
  const before = workspaceDocuments(previous.doc, previous.documents);
  const after = workspaceDocuments(next.doc, next.documents);
  return before.length === after.length && before.every((entry, index) => sameWorkspaceDocument(entry, after[index]));
}

export interface StudyWorkspaceCallbacks {
  onImport(): void;
  onZoomChange(zoom: number): void;
  onFit(): void;
  zoom: number;
  registerFit(fit: (() => void) | null): void;
}

type BytesSource = PdfSource & { bytes: Uint8Array };
type RangeSource = Omit<PdfSource, 'bytes'> & { rangeTransport: NonNullable<PdfSource['rangeTransport']> };

interface ResourceBlob {
  source: BytesSource | RangeSource | null;
  loading: boolean;
  downloading?: boolean;
  progress?: BlobDownloadProgress;
  error?: string;
}

type PptxToastState =
  | { kind: 'converting'; name: string; percent: number }
  | { kind: 'error'; message: string }
  | null;

const authExpiredMessage = '登录已过期，请重新登录';

function mb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** In-pane source loader status: cloud download progress, errors and retry. */
function PaneDocumentStatus({ kindLabel, blob, onRetry }: { kindLabel: string; blob?: ResourceBlob; onRetry(): void }) {
  const progress = blob?.progress;
  if (blob?.error) {
    return <div className="study-pane-status ink-document-download" role="alert">
      <span>{blob.error}</span>
      <button className="ink-control" type="button" onClick={onRetry}>{blob.error === authExpiredMessage ? '重新登录' : '重试'}</button>
    </div>;
  }
  if (blob?.downloading) {
    return <div className="study-pane-status ink-document-download" role="status">
      <span>正在从云端下载{kindLabel}…</span>
      <progress aria-label="文档下载进度" max={100} value={progress?.percent ?? undefined} />
      <small>{progress?.percent != null && `${Math.floor(progress.percent)}% · `}{mb(progress?.loaded ?? 0)}
        {progress?.total != null && ` / ${mb(progress.total)}`}</small>
    </div>;
  }
  return <div className="study-pane-status" role="status">正在加载 {kindLabel}…</div>;
}

function StudyPaneSurface({ isFocused, children, onPointerDown, onPointerDownCapture }: {
  isFocused: boolean;
  children: ReactNode;
  onPointerDown?: PointerEventHandler<HTMLDivElement>;
  onPointerDownCapture?: PointerEventHandler<HTMLDivElement>;
}) {
  const surface = useRef<HTMLDivElement>(null);
  const [outside, setOutside] = useState(false);
  useEffect(() => {
    const element = surface.current;
    if (!element || typeof IntersectionObserver !== 'function') return;
    let observing = true;
    // 浏览器视口会计入舞台和分屏容器的裁剪，也能覆盖独立窗口。
    const observer = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (observing && entry) setOutside(!entry.isIntersecting);
    });
    observer.observe(element);
    return () => {
      observing = false;
      observer.disconnect();
    };
  }, []);

  return <div ref={surface} className="study-pane-content" onPointerDown={onPointerDown} onPointerDownCapture={onPointerDownCapture}>
    <CanvasPaneOffscreenContext value={!isFocused && outside}>
      {children}
    </CanvasPaneOffscreenContext>
  </div>;
}

interface PaneContentProps {
  onOpenPageNotes?: () => void;
  workspaceId: string;
  paneId: string;
  tabId?: string;
  readOnly: boolean;
  previewing: boolean;
  restoring: boolean;
  resource?: WorkspaceResource;
  doc?: InkDocument;
  blob?: ResourceBlob;
  canvasTarget?: CanvasTargetId;
  videoNavigation?: VideoNavigation;
  onVideoAutoplayHandled?: () => void;
  onFocus(): void;
  isFocused: boolean;
  onPageChange(paneId: string, docId: string, page: number): void;
  onClipSource(docId: string, page: number): void;
  organizerOpen: boolean;
  onOrganizerToggle(): void;
  onRetryBlob(docId: string): void;
  onClosePane?(paneId: string, tabId?: string): void;
  registerFit?(fit: (() => void) | null): void;
  onExportPages?(docId: string, pages: number[]): void;
  onImportPageFrames?(docId: string, pages: readonly ImportPageSize[]): Promise<void>;
  onShowImportCanvas?(paneId: string): Promise<void>;
  onCanvasZoom?(zoom: number): void;
  resolveClipTarget(docId: string, pageId: number): CanvasTargetId;
  thumbnailConcurrency: number;
}

const CanvasPaneContent = memo(function CanvasPaneContent({ workspaceId, targetId, paneId, isFocused, readOnly, paperOverride, artboard, onFocus, onClipSource, onCanvasZoom }: {
  workspaceId: string; targetId: CanvasTargetId; paneId: string; isFocused: boolean; readOnly: boolean;
  paperOverride?: WorkspaceResource['paperOverride']; artboard?: WorkspaceResource['artboard']; onFocus(): void;
  onClipSource(docId: string, page: number): void; onCanvasZoom?(zoom: number): void;
}) {
  const ownerId = documentIdForTarget(targetId);
  const owner = useInkStore((state) => state.documents.find(({ id }) => id === ownerId)
    ?? state.documents.find(({ id }) => id === workspaceId));
  const scratch = targetId.startsWith('pdf-scratch-page:');
  const paper = useInkStore((state) => scratch ? resolveScratchpadPaper(state, owner)
    : resolveBoardPaper(state, targetId.startsWith('board:') ? owner : undefined));
  const baseVisible = useInkStore((state) => selectDocumentLayers(state, owner?.id ?? workspaceId)
    .some((layer) => layer.id === 'base' && layer.visible));
  const rootBoard = targetId === `board:${owner?.id}`;
  const [camera] = useState(() => readCanvasCamera(targetId, owner, paneId));
  const persistCamera = useCallback((next: typeof camera) => saveCanvasCamera(targetId, next, paneId), [paneId, targetId]);
  return <StudyPaneSurface isFocused={isFocused} onPointerDown={onFocus}>
    <InkCanvas targetId={targetId} paper={baseVisible ? paperOverride ?? paper : undefined}
      artboard={artboard ?? (rootBoard ? owner?.artboard : undefined)}
      readOnly={readOnly} paneId={paneId} collabFocused={isFocused}
      onClipSource={onClipSource} zoom={camera.zoom}
      initialOrigin={camera}
      onCameraChange={!readOnly ? persistCamera : undefined}
      onZoomChange={isFocused ? onCanvasZoom : undefined} />
  </StudyPaneSurface>;
});

const PaneContent = memo(function PaneContent({ workspaceId, paneId, tabId, readOnly, previewing, restoring, resource, doc, blob, canvasTarget, videoNavigation, onVideoAutoplayHandled, onFocus, isFocused, onPageChange, onClipSource,
  organizerOpen, onOrganizerToggle, onRetryBlob, onClosePane, registerFit, onExportPages, onImportPageFrames, onShowImportCanvas, onCanvasZoom,
  resolveClipTarget, thumbnailConcurrency, onOpenPageNotes }: PaneContentProps) {
  const { getCanvasCenter } = useCanvasSurfaceCommands();
  const docId = doc?.id ?? resource?.docId ?? resource?.id ?? '';
  const pageCount = doc?.pageCount;
  const setZoom = useCallback((scale: number) => {
    if (restoring) return;
    const zoom = Math.min(5, Math.max(0.1, scale));
    if (useCollabStore.getState().followingClientId) {
      useInkStore.setState(({ documents }) => ({ documents: documents.map((entry) => entry.id === docId && entry.readingState.zoom !== zoom
        ? { ...entry, readingState: { ...entry.readingState, zoom } } : entry) }));
    } else updateReadingState(docId, { zoom });
  }, [docId, restoring]);
  const reading = useCallback((patch: Partial<ReadingState>) => {
    if (!restoring) updateReadingState(docId, patch);
  }, [docId, restoring]);
  const changePage = useCallback((page: number) => onPageChange(paneId, docId, page), [paneId, docId, onPageChange]);
  const changePageCount = useCallback((count: number) => { if (count !== pageCount) void updateDocument(docId, { pageCount: count }); }, [docId, pageCount]);
  const saveCover = useCallback((coverDataUrl: string) => void updateDocument(docId, { coverDataUrl }, false), [docId]);
  const changeVirtualPages = useCallback((virtualPages: NonNullable<InkDocument['virtualPages']>) => void updateDocument(docId, { virtualPages }), [docId]);
  const retry = useCallback(() => onRetryBlob(docId), [docId, onRetryBlob]);
  const closePane = useMemo(() => onClosePane ? () => onClosePane(paneId, tabId) : undefined, [onClosePane, paneId, tabId]);
  const exportPages = useCallback((pages: number[]) => onExportPages?.(docId, pages), [docId, onExportPages]);
  const showImportCanvas = useCallback(async () => { await onShowImportCanvas?.(paneId); }, [onShowImportCanvas, paneId]);
  const fit = isFocused && registerFit ? registerFit : noop;
  if (!resource) {
    return <div className="study-pane-content study-pane-status">打开标签以使用此窗格</div>;
  }

  if (resource.kind === 'blockdoc') {
    return <div className="study-pane-content" onPointerDownCapture={onFocus} onFocusCapture={onFocus}>
      <BlockDocumentPane workspaceId={workspaceId} paneId={paneId} resource={resource} readOnly={readOnly || previewing} />
    </div>;
  }
  if (resource.kind === 'video' || resource.kind === 'image' || resource.kind === 'web') {
    const paneProps = { workspaceId, paneId, resource, readOnly: readOnly || previewing, getCanvasCenter };
    const Workspace = resource.kind === 'image' ? ImageWorkspace : WebPaneWorkspace;
    return <div className="study-pane-content" onPointerDownCapture={onFocus} onFocusCapture={onFocus}>
      {resource.kind === 'video' ? <VideoWorkspace {...paneProps} navigation={videoNavigation} onAutoplayHandled={onVideoAutoplayHandled} />
        : <Workspace {...paneProps} />}
    </div>;
  }
  if (resource.kind === 'pdf' || resource.kind === 'docx') {
    const kindLabel = resource.kind === 'pdf' ? 'PDF' : 'DOCX';
    if (!doc?.sourceSha256) {
      return <div className="study-pane-content study-pane-status" role="alert">找不到文档源文件</div>;
    }
    if (!blob?.source) {
      return <div className="study-pane-content">
        <PaneDocumentStatus kindLabel={kindLabel} blob={blob} onRetry={retry} />
      </div>;
    }
    return <StudyPaneSurface isFocused={isFocused} onPointerDownCapture={previewing && !isFocused ? onFocus : undefined}
      onPointerDown={!previewing && resource.kind === 'docx' ? onFocus : undefined}>
      <PaneErrorBoundary resetKey={docId} kindLabel={kindLabel} onClosePane={closePane}>
        <Suspense fallback={<div className="study-pane-status">正在加载…</div>}>
          {resource.kind === 'pdf' ? <PdfWorkspace key={docId} source={blob.source}
            readOnly={readOnly || previewing} paneId={paneId}
            zoom={doc.readingState?.zoom ?? 1} setZoom={setZoom}
            registerFit={fit} onOpen={noop}
            embeddedInMultiPane isFocusedPane={isFocused} organizerOpen={organizerOpen}
            onOrganizerChange={onOrganizerToggle} docLabel={resource.label}
            onFocusPane={onFocus} onPageChange={changePage} onOpenPageNotes={onOpenPageNotes}
            readingState={doc.readingState} onReadingStateChange={reading}
            onPageCount={changePageCount} onCover={doc.workspace?.dockRoot || doc.workspace?.layout ? undefined : saveCover}
            onExportPages={onExportPages ? exportPages : undefined}
            onImportPageFrames={onImportPageFrames} onShowImportCanvas={onShowImportCanvas ? showImportCanvas : undefined}
            onClipSource={onClipSource} virtualPages={doc.virtualPages} hiddenPages={doc.hiddenPages}
            onVirtualPagesChange={readOnly ? undefined : changeVirtualPages} resolveClipTarget={resolveClipTarget}
            thumbnailConcurrency={thumbnailConcurrency} />
            : <DocxWorkspace key={docId} source={'bytes' in blob.source ? blob.source : null} zoom={doc.readingState?.zoom ?? 1} setZoom={setZoom}
               readOnly={readOnly || previewing} paneId={paneId} embeddedInMultiPane isFocusedPane={isFocused} onPageChange={changePage}
              registerFit={fit} readingState={doc.readingState} onReadingStateChange={reading}
               onPageCount={readOnly ? undefined : changePageCount}
              resolveClipTarget={resolveClipTarget} onClipSource={onClipSource} />}
        </Suspense>
      </PaneErrorBoundary>
    </StudyPaneSurface>;
  }

  const targetId = canvasTarget ?? resolveCanvasTargetId(resource);
  if (!targetId || (resource.kind === 'companion' && !targetId.startsWith('pdf-scratch-page:'))) return null;
  return <CanvasPaneContent key={targetId} workspaceId={workspaceId} targetId={targetId} paneId={paneId} isFocused={isFocused}
    readOnly={readOnly} paperOverride={resource.paperOverride} artboard={resource.artboard}
    onFocus={onFocus} onClipSource={onClipSource} onCanvasZoom={onCanvasZoom} />;
}, (previous, next) => {
  const { doc: before, ...previousView } = previous;
  const { doc: after, ...nextView } = next;
  if (before !== after && (!before || !after || before.id !== after.id || before.pageCount !== after.pageCount
    || before.sourceSha256 !== after.sourceSha256 || before.readingState !== after.readingState
    || before.virtualPages !== after.virtualPages || before.hiddenPages !== after.hiddenPages)) return false;
  return (Object.keys(nextView) as (keyof typeof nextView)[]).every((key) => previousView[key] === nextView[key]);
});

const DockCompanionStatus = memo(function DockCompanionStatus({ workspaceId, groupId, tab, readOnly, document, page, onError }: {
  workspaceId: string; groupId: string; tab: DockTab; readOnly: boolean; document?: InkDocument; page?: number; onError(message: string): void;
}) {
  const readingPage = page ?? document?.readingState?.page ?? 1;
  const ordered = document?.kind === 'pdf' ? listPdfPages(document.pageCount, document.virtualPages, document.hiddenPages) : [];
  const pinnedIndex = tab.followMode === 'pinned' ? ordered.findIndex(({ id }) => id === tab.pinnedPage) : -1;
  const pageNumber = pinnedIndex >= 0 ? pinnedIndex + 1 :
    tab.followMode === 'pinned' ? tab.pinnedPageNumber ?? tab.pinnedPage ?? readingPage : readingPage;
  return <CompanionNotesHeader documentTitle={document?.title} pageNumber={pageNumber} followMode={tab.followMode ?? 'follow'}
    onTogglePin={!readOnly && document ? () => {
      const pin = tab.followMode === 'pinned' ? null : ordered[readingPage - 1]?.id ?? readingPage;
      void setDockCompanionPin(workspaceId, groupId, tab.id, pin).catch(() => onError('无法更新笔记的固定页'));
    } : undefined} />;
});

/* ──────────────────────────────── StudyWorkspaceView ────────────────── */

interface StudyWorkspaceViewProps {
  doc: InkDocument;
  documents: InkDocument[];
  allowedResourceIds?: ReadonlySet<string> | null;
  readOnly?: boolean;
  onCanvasZoom?(zoom: number): void;
  pptxToast?: PptxToastState;
  onDismissPptxToast?(): void;
  callbacks?: StudyWorkspaceCallbacks;
  /** Preloaded document source (from a loader outside the workspace) for a resource doc. */
  preloadedSource?: { id: string; name: string; bytes: Uint8Array; sha256?: string } | null;
  /** Picks a file and attaches it to this workspace (`+ 添加资料`). Resolves with the new resource, if any. */
  onImport?(): Promise<WorkspaceResource | undefined> | void;
  onAttachFiles?(files: File[], groupId?: string | null, origins?: import('../types/ink').ExternalFileOrigin[]): Promise<WorkspaceResource[]>;
  onImportFolders?: ImportFolders;
  /** Fallback when a clip's source document is not part of this workspace. */
  onClipSource?(docId: string, page: number): void;
  /** Registers the focused pane's fit-to-view action for the top bar. */
  registerFit?(fit: (() => void) | null): void;
  /** Called when a cloud download is rejected with 401. */
  onAuthExpired?(): void;
  onExportPages?(doc: InkDocument, pages: number[]): void;
  /** Supplies a tab-level action such as opening the same tab in a standalone window. */
  renderDockTabActions?(groupId: string, tab: DockTab): ReactNode;
  popout?: { winId: string; tab: DockTab; renderHeader(page: number, toolbar: ReactNode): ReactNode };
  incomingNavigation?: { workspaceId: string; target: SpatialAnchor } | null;
  enablePopout?: boolean;
  shareScopeKey?: string;
}

interface LinkToast { linkId: string; text: string }

function FollowDockTarget({ workspaceId, peerId, workspaceDocIds, focusedTarget, readerId }: {
  workspaceId: string; peerId: string; workspaceDocIds: ReadonlySet<string>;
  focusedTarget?: CanvasTargetId | null; readerId?: string;
}) {
  const { isWriting, setActiveTarget } = useCanvasSurfaceCommands();
  const writing = useWritingState();
  const targetId = useCollabStore((state) => state.followedViewport?.activeTargetId);
  const paneId = useCollabStore((state) => state.followedViewport?.viewport.paneId);
  const requestSeq = useRef(0);
  useLayoutEffect(() => {
    const seq = ++requestSeq.current;
    if (writing || !targetId || !targetBelongsToWorkspace(targetId, workspaceId, workspaceDocIds)) return;
    const isCurrent = () => {
      const room = useCollabStore.getState();
      return seq === requestSeq.current && !isWriting() && room.workspaceId === workspaceId && room.followingClientId === peerId
        && !room.followPaused && room.followedViewport?.activeTargetId === targetId && room.followedViewport.viewport.paneId === paneId;
    };
    if (focusedTarget === targetId || (readerId && (targetId.startsWith('pdf-page:' + readerId + ':')
      || targetId.startsWith('docx-page:' + readerId + ':')))) {
      setActiveTarget(targetId);
      return;
    }
    void openDockTarget(workspaceId, targetId, paneId, { transient: true, isCurrent }).then((groupId) => {
      if (groupId && isCurrent()) setActiveTarget(targetId);
    }).catch(noop);
    return () => { requestSeq.current++; };
  }, [focusedTarget, isWriting, paneId, peerId, readerId, setActiveTarget, targetId, workspaceDocIds, workspaceId, writing]);
  return null;
}

function WorkspaceSyncProvider({ machine, children }: { machine: WorkspaceSyncStateMachine; children: ReactNode }) {
  const state = useSyncExternalStore(machine.subscribe, machine.getState);
  const value = useMemo(() => ({ machine, state }), [machine, state]);
  return <WorkspaceSyncContext value={value}>{children}</WorkspaceSyncContext>;
}

function WorkspaceSyncStatus() {
  const sync = useContext(WorkspaceSyncContext);
  if (!sync || sync.state.phase === 'EDITING') return null;
  return <LiquidSurface tier="control" bucket="lg-refract-pill-sm"
    className="study-stage-pill study-sync-pill" role="status" data-phase={sync.state.phase}>
    <span className="study-sync-spinner" aria-hidden="true" />正在同步云端更新…
  </LiquidSurface>;
}

const WorkspaceCoverSync = memo(function WorkspaceCoverSync({ config, documents, currentPageByDoc }: {
  config: ResolvedStudyWorkspaceConfig; documents: InkDocument[]; currentPageByDoc: Record<string, number>;
}) {
  const doc = documents[0];
  const latestDoc = useRef(doc);
  latestDoc.current = doc;
  const coverTargetIds = useMemo(() => [...new Set(listAllGroups(config.dockRoot).flatMap((group) => group.activeTabId
    ? [group.tabs.find(({ id }) => id === group.activeTabId)] : [])
    .filter((tab): tab is DockTab => Boolean(tab))
    .map((tab) => resolveDockTabTargetId(tab, config, documents, currentPageByDoc))
    .filter((targetId): targetId is CanvasTargetId => Boolean(targetId)))], [config, documents, currentPageByDoc]);
  const coverLayoutKey = useMemo(() => JSON.stringify({
    activeGroupId: config.activeGroupId,
    dockRoot: config.dockRoot,
    resources: config.resources,
  }), [config.activeGroupId, config.dockRoot, config.resources]);
  const coverContentSources = useInkStore(useShallow((state) => coverTargetIds.flatMap((targetId) => [
    state.strokesByTarget[targetId], state.notesByTarget[targetId], state.clipsByTarget[targetId],
    state.imagesByTarget[targetId], state.pageFramesByTarget[targetId],
  ])));
  const coverSourceTokens = useRef(new WeakMap<object, number>());
  const nextCoverSourceToken = useRef(0);
  const coverContentKey = useMemo(() => coverContentSources.map((source) => {
    if (!source || typeof source !== 'object') return '0';
    let token = coverSourceTokens.current.get(source);
    if (!token) {
      token = ++nextCoverSourceToken.current;
      coverSourceTokens.current.set(source, token);
    }
    return String(token);
  }).join(','), [coverContentSources]);
  const coverVisualKey = `${coverLayoutKey}|${coverTargetIds.join(',')}|${coverContentKey}`;
  const previousCoverVisualKey = useRef(coverVisualKey);
  const savedCoverVisualKey = useRef(doc.coverDataUrl ? coverVisualKey : null);
  const immediateCoverVisualKey = useRef<string | null>(null);
  const coverDirty = useRef(!Boolean(doc.coverDataUrl));
  const coverComposition = useRef<Promise<void> | null>(null);

  const saveWorkspaceCover = useCallback(async () => {
    if (!coverDirty.current || coverComposition.current) return;
    const target = latestDoc.current;
    const visualKey = previousCoverVisualKey.current;
    const composition = composeWorkspaceCover(target).then((cover) => {
      if (!cover || visualKey !== previousCoverVisualKey.current) return;
      coverDirty.current = false;
      savedCoverVisualKey.current = visualKey;
      return updateDocument(target.id, { coverDataUrl: cover }, false);
    }).catch(noop).then(() => undefined);
    coverComposition.current = composition;
    await composition;
    if (coverComposition.current === composition) coverComposition.current = null;
  }, []);
  const coverTriggers = useMemo(() => createWorkspaceCoverTriggers(saveWorkspaceCover), [saveWorkspaceCover]);

  useEffect(() => {
    if (!doc.coverDataUrl) {
      coverDirty.current = true;
      coverTriggers.idle();
    }
  }, [doc.coverDataUrl, coverTriggers]);

  const activeCoverKey = `${doc.id}:${findGroup(config.dockRoot, config.activeGroupId)?.activeTabId ?? ''}`;
  const previousActiveCoverKey = useRef(activeCoverKey);
  useEffect(() => {
    if (previousActiveCoverKey.current === activeCoverKey) return;
    previousActiveCoverKey.current = activeCoverKey;
    immediateCoverVisualKey.current = coverVisualKey;
    coverDirty.current = true;
    coverTriggers.immediate();
  }, [activeCoverKey, coverTriggers, coverVisualKey]);

  useEffect(() => {
    if (previousCoverVisualKey.current === coverVisualKey) return;
    previousCoverVisualKey.current = coverVisualKey;
    if (immediateCoverVisualKey.current === coverVisualKey) {
      immediateCoverVisualKey.current = null;
      return;
    }
    if (savedCoverVisualKey.current === coverVisualKey) {
      coverDirty.current = false;
      coverTriggers.dispose();
      return;
    }
    coverDirty.current = true;
    coverTriggers.idle();
  }, [coverTriggers, coverVisualKey]);

  useEffect(() => {
    const pagehide = () => {
      if (coverDirty.current) coverTriggers.immediate();
    };
    window.addEventListener('pagehide', pagehide);
    return () => window.removeEventListener('pagehide', pagehide);
  }, [coverTriggers]);

  useEffect(() => () => {
    if (coverDirty.current) coverTriggers.immediate();
    coverTriggers.dispose();
  }, [coverTriggers]);

  return null;
});

export const StudyWorkspaceView = memo(function StudyWorkspaceView({ doc: rootDoc, documents: allDocuments,
  pptxToast, onDismissPptxToast, preloadedSource, onImport, onAttachFiles, onImportFolders, onClipSource,
  registerFit, onAuthExpired, onExportPages, readOnly: readOnlyProp = false, onCanvasZoom, renderDockTabActions, popout,
  incomingNavigation, enablePopout = false, allowedResourceIds, shareScopeKey }: StudyWorkspaceViewProps) {
  const workspaceDocs = useWorkspaceDocuments(rootDoc, allDocuments);
  const guest = useCollabStore((state) => state.mode === 'guest' && state.workspaceId === rootDoc.id);
  const activeShareToken = useCollabStore((state) => state.mode === 'guest' && state.workspaceId === rootDoc.id ? state.shareToken : null);
  const guestLayoutKey = guestDockStorageKey(rootDoc.id, shareScopeKey ?? activeShareToken);
  const { winId, tab: popoutTab } = popout ?? {};
  const ownerConfig = useMemo(() => {
    const resolved = resolveStudyWorkspace(workspaceDocs[0], workspaceDocs);
    const layout = popoutTab && winId ? withDockLayout(resolved, createDockGroup(winId, [popoutTab]), winId) : resolved;
    return authorizedWorkspaceView(layout, allowedResourceIds);
  }, [workspaceDocs, popoutTab, winId, allowedResourceIds]);
  const subscribeGuestLayout = useCallback((listener: () => void) => guest
    ? subscribeGuestDockOverride(guestLayoutKey, listener) : () => undefined, [guest, guestLayoutKey]);
  const readGuestLayout = useCallback(() => guest ? getGuestDockOverride(guestLayoutKey) ?? null : null, [guest, guestLayoutKey]);
  const guestLayout = useSyncExternalStore(subscribeGuestLayout, readGuestLayout, () => null);
  useLayoutEffect(() => {
    if (!guest) return;
    const knownDocumentIds = new Set(workspaceDocs.map(({ id }) => id));
    const knownResourceIds = new Set(ownerConfig.resources.flatMap(({ id, docId }) => [id, ...(docId ? [docId] : [])]));
    initializeGuestDockOverride(guestLayoutKey, {
      dockRoot: ownerConfig.dockRoot,
      dockPreset: ownerConfig.dockPreset,
      activeGroupId: ownerConfig.activeGroupId,
    }, (tab) => Boolean(resourceForDockTab(tab, ownerConfig))
      && (!tab.docId || knownDocumentIds.has(tab.docId) || knownResourceIds.has(tab.docId)));
  }, [guest, guestLayoutKey, ownerConfig, workspaceDocs]);
  const config = useMemo(() => {
    const local = guest && guestLayout ? { ...ownerConfig, ...guestLayout } : ownerConfig;
    return authorizedWorkspaceView(local, allowedResourceIds);
  }, [allowedResourceIds, guest, guestLayout, ownerConfig]);
  const ownerDockLayout = useMemo(() => ({
    dockRoot: ownerConfig.dockRoot,
    dockPreset: ownerConfig.dockPreset,
    activeGroupId: ownerConfig.activeGroupId,
  }), [ownerConfig]);
  const guestLayoutDiverged = guest && guestDockLayoutDiffers(guestLayout ?? undefined, ownerDockLayout);
  const restoreOwnerLayout = useCallback(() => resetGuestDockOverride(guestLayoutKey, ownerDockLayout), [guestLayoutKey, ownerDockLayout]);
  const documents = useMemo(() => {
    if (allowedResourceIds == null) return workspaceDocs;
    const ids = new Set(config.resources.map((resource) => resource.docId ?? resource.id));
    return [{ ...workspaceDocs[0], workspace: config }, ...workspaceDocs.slice(1).filter(({ id }) => ids.has(id))];
  }, [workspaceDocs, config, allowedResourceIds]);
  const linkDocuments = useLinkDocuments(documents);
  const doc = documents[0];
  const workspaceDocIds = useMemo(() => new Set(documents.map(({ id }) => id)), [documents]);
  const previewDocIds = useRef(workspaceDocIds);
  const machine = useMemo(() => new WorkspaceSyncStateMachine(() => {
    const ids = new Set<string>();
    const state = useInkStore.getState();
    const owners = new Set([...previewDocIds.current, ...collectWorkspaceDocIds(doc.id, state.documents)]);
    for (const [target, strokes] of Object.entries(state.strokesByTarget)) {
      if (targetBelongsToWorkspace(target as CanvasTargetId, doc.id, owners)) {
        for (const stroke of strokes) ids.add(stroke.id);
      }
    }
    return ids;
  }), [doc.id]);
  useLayoutEffect(() => {
    previewDocIds.current = workspaceDocIds;
    return registerWorkspacePreview(machine, workspaceDocIds);
  }, [machine, workspaceDocIds]);
  const readOnly = readOnlyProp;
  const browseOnly = readOnly || guest;
  const following = useCollabStore((state) => state.workspaceId === doc.id ? state.followingClientId : null);
  const followColor = useCollabStore((state) => state.participants.find((peer) => peer.clientId === following)?.color);
  const pauseFollow = useCollabStore((state) => state.pauseFollow);
  const pendingHandoff = useInkStore((state) => guest ? null : state.pendingRemoteHandoff);
  const dismissHandoff = useInkStore((state) => state.dismissPendingRemoteHandoff);
  const linkingDraft = useInkStore((state) => !readOnly && state.linkingDraft?.workspaceId === doc.id ? state.linkingDraft : null);
  const reboxing = useInkStore((state) => !readOnly && state.reboxingLink && targetBelongsToWorkspace(state.reboxingLink.targetId, doc.id, workspaceDocIds));
  const navHistory = useInkStore((state) => state.navHistory);
  const canViewHistory = !guest && allowedResourceIds == null;
  const timeMachineOpen = useInkStore((state) => canViewHistory && state.timeMachineOpen);
  const timeMachinePreview = useInkStore((state) => canViewHistory && state.timeMachinePreview?.workspaceId === doc.id ? state.timeMachinePreview : null);
  const thumbnailConcurrency = useInkStore((state) => state.workspaceSettings.thumbnailConcurrency);
  const { getActiveTarget, setActiveTarget, notify, revealSearchResult, getCanvasCenter, getCanvasCamera, fitCanvas, zoomCanvas } = useCanvasSurfaceCommands();
  const externalTabs = usePoppedOutTabs(doc.id);
  const poppedOutTabs = allowedResourceIds == null ? externalTabs : externalTabs.filter(({ tab }) => resourceForDockTab(tab, config));
  const visiblePanes = useMemo(() => getVisiblePanes(config), [config]);

  const [organizerPanes, setOrganizerPanes] = useState<Set<string>>(() => new Set());
  const [externalDriveOpen, setExternalDriveOpen] = useState(false);
  const [pendingPageImport, setPendingPageImport] = useState<{ targetId: CanvasTargetId; docId: string; pages: readonly ImportPageSize[] } | null>(null);
  const [currentPageByDoc, setCurrentPageByDoc] = useState<Record<string, number>>({});
  const [panePages, setPanePages] = useState<Record<string, { docId: string; page: number }>>({});
  const [blobs, setBlobs] = useState<Map<string, ResourceBlob>>(new Map());
  const [blobNonce, setBlobNonce] = useState(0);
  const [linkToast, setLinkToast] = useState<LinkToast | null>(null);
  const [linkName, setLinkName] = useState('');
  const [restoreStatus, setRestoreStatus] = useState<TimeMachineRestoreStatus | null>(null);
  const restoring = restoreStatus?.kind === 'running';
  const restoreRequest = useRef<AbortController | null>(null);
  const [previewCanvasZoom, setPreviewCanvasZoom] = useState(1);
  const fitReader = useRef<(() => void) | null>(null);
  const registerReaderFit = useCallback((fit: (() => void) | null) => {
    fitReader.current = fit;
    registerFit?.(fit);
  }, [registerFit]);
  const reportPreviewCanvasZoom = useCallback((zoom: number) => {
    setPreviewCanvasZoom(zoom);
    onCanvasZoom?.(zoom);
  }, [onCanvasZoom]);
  useEffect(() => () => restoreRequest.current?.abort(), [doc.id]);
  const blobRequests = useRef(new Map<string, AbortController>());
  const blobsRef = useRef(blobs);
  blobsRef.current = blobs;
  const latest = useRef({ config, documents, currentPageByDoc });
  latest.current = { config, documents, currentPageByDoc };

  const updateBlob = useCallback((docId: string, entry: ResourceBlob) => {
    setBlobs((prev) => { const next = new Map(prev); next.set(docId, entry); return next; });
  }, []);

  const preloadedBlob = useMemo(() => preloadedSource ? { source: preloadedSource, loading: false } : undefined, [preloadedSource]);
  useEffect(() => {
    const requests = blobRequests.current;
    return () => {
      for (const request of requests.values()) request.abort(new Error('已关闭文档'));
      requests.clear();
    };
  }, []);

  // Lazily load sources for visible PDF/DOCX panes.
  const visibleResourceKey = visiblePanes.map((p) => p.resourceId).join(',');
  useEffect(() => {
    const visibleDocuments = new Map(visiblePanes.flatMap((pane) => {
      const resource = config.resources.find(({ id }) => id === pane.resourceId);
      if (!resource || (resource.kind !== 'pdf' && resource.kind !== 'docx')) return [];
      const docId = resource.docId ?? resource.id;
      return docId === preloadedSource?.id ? [] : [[docId, resource] as const];
    }));
    const requests = blobRequests.current;
    for (const [docId, request] of requests) {
      if (visibleDocuments.has(docId)) continue;
      request.abort(new Error('已关闭文档'));
      requests.delete(docId);
    }
    setBlobs((prev) => {
      if ([...prev.keys()].every((docId) => visibleDocuments.has(docId))) return prev;
      return new Map([...prev].filter(([docId]) => visibleDocuments.has(docId)));
    });
    for (const [docId, resource] of visibleDocuments) {
      const known = blobsRef.current.get(docId);
      if (known?.source || known?.error || requests.has(docId)) continue;
      const sourceDoc = documents.find((d) => d.id === docId);
      if (!sourceDoc?.sourceSha256) continue;
      const hash = sourceDoc.sourceSha256;
      const source = { id: docId, name: sourceDoc.title, sha256: hash };
      const request = new AbortController();
      const { signal } = request;
      requests.set(docId, request);
      updateBlob(docId, { source: null, loading: true });
      void (async () => {
        const shareHeaders = getGuestShareAuthHeaders();
        const roomServer = useCollabStore.getState().serverUrl;
        const blob = (await inkDb.blobs.get(hash))?.blob;
        signal.throwIfAborted();
        if (blob) {
          const bytes = new Uint8Array(await blob.arrayBuffer());
          signal.throwIfAborted();
          const room = useCollabStore.getState();
          if (room.workspaceId === doc.id) room.setLastBlobSource({ channel: 'local', sha256: hash, name: source.name });
          updateBlob(docId, { source: { ...source, bytes }, loading: false });
          return;
        }
        const settings = useInkStore.getState().workspaceSettings;
        if (!shareHeaders && (!settings.syncEnabled || !settings.serverUrl.trim() || (suiteConfig.cloud?.enabled && !settings.authToken))) {
          throw new Error('找不到文档源文件');
        }
        updateBlob(docId, { source: null, loading: true, downloading: true });
        const sync = shareHeaders ? { serverUrl: roomServer, shareHeaders }
          : { serverUrl: settings.serverUrl, authToken: settings.authToken, accountId: settings.accountId };
        let foreground = true;
        const onProgress = (progress: BlobDownloadProgress) => {
          if (foreground && !signal.aborted) updateBlob(docId, { source: null, loading: true, downloading: true, progress });
        };
        if (resource.kind === 'pdf') {
          const { openPdfSourceWithWaterfall } = await import('../sync/pdfBlobSource');
          const pdf = await openPdfSourceWithWaterfall(sync, { docId, workspaceId: doc.id, name: source.name, sha256: hash,
            onProgress, signal });
          signal.throwIfAborted();
          foreground = false;
          if (pdf.mode === 'range') {
            updateBlob(docId, { source: { ...source, rangeTransport: pdf.rangeTransport, fallbackDownload: pdf.fallbackDownload }, loading: false });
          } else {
            updateBlob(docId, { source: { ...source, bytes: pdf.bytes }, loading: false });
          }
          return;
        }
        if (shareHeaders) {
          const { getRoomBlobCache } = await import('../sync/roomBlobCache');
          const cache = await getRoomBlobCache(hash, docId, doc.id);
          const downloadSignal = cache ? AbortSignal.any([cache.signal, signal]) : signal;
          downloadSignal.throwIfAborted();
          const remote = await createSyncClient(sync).downloadBlob(hash, onProgress, { signal: downloadSignal });
          const bytes = new Uint8Array(await remote.arrayBuffer());
          downloadSignal.throwIfAborted();
          if (cache) {
            if (await sha256Bytes(bytes.buffer) !== hash) throw new Error('文件校验失败，请重新下载');
            downloadSignal.throwIfAborted();
            await cache.write(remote).catch(() => undefined);
            cache.markSource('direct', source.name);
          }
          signal.throwIfAborted();
          foreground = false;
          updateBlob(docId, { source: { ...source, bytes }, loading: false });
          return;
        }
        const { downloadDocumentBlob } = await import('../sync/workspaceSync');
        signal.throwIfAborted();
        const bytes = new Uint8Array(await (await downloadDocumentBlob(sync, hash, onProgress, {
          documentId: docId, name: source.name, signal,
        })).arrayBuffer());
        signal.throwIfAborted();
        foreground = false;
        updateBlob(docId, { source: { ...source, bytes }, loading: false });
      })().catch((err: unknown) => {
        if (signal.aborted) return;
        const expired = err instanceof SyncHttpError && err.status === 401;
        updateBlob(docId, { source: null, loading: false,
          error: expired ? authExpiredMessage : err instanceof Error ? err.message : String(err) });
      }).finally(() => {
        if (requests.get(docId) === request) requests.delete(docId);
      });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleResourceKey, documents, blobNonce, preloadedSource?.id, updateBlob]);

  const retryBlob = useCallback((docId: string) => {
    if (blobsRef.current.get(docId)?.error === authExpiredMessage) onAuthExpired?.();
    setBlobs((prev) => { const next = new Map(prev); next.delete(docId); return next; });
    setBlobNonce((nonce) => nonce + 1);
  }, [onAuthExpired]);

  const updatePage = useCallback((docId: string, page: number) => {
    setCurrentPageByDoc((prev) => prev[docId] === page ? prev : { ...prev, [docId]: page });
    setCurrentReaderPage(docId, page);
  }, []);
  const handlePageChange = useCallback((paneId: string, docId: string, page: number) => {
    setPanePages((previous) => previous[paneId]?.docId === docId && previous[paneId].page === page
      ? previous : { ...previous, [paneId]: { docId, page } });
    const { config: current, currentPageByDoc: pages } = latest.current;
    if (pages[docId] === page) return;
    const focused = findGroup(current.dockRoot, current.activeGroupId);
    const reader = focused?.tabs.find(({ id }) => id === focused.activeTabId);
    if (focused?.id !== paneId && reader?.docId === docId && reader.kind !== 'companion-notes') return;
    updatePage(docId, page);
    if (browseOnly || !(enablePopout || winId)) return;
    const shown = listAllTabs(latest.current.config.dockRoot).find((tab) => tab.kind === 'pdf' && tab.docId === docId);
    if (shown) multiWindowSync.publish({ type: 'pdf-page-sync', workspaceId: doc.id, docId, pageNumber: page, sourceTabId: shown.id });
  }, [browseOnly, doc.id, enablePopout, updatePage, winId]);
  useEffect(() => {
    if (!(enablePopout || winId) || browseOnly) return;
    return multiWindowSync.subscribe((message) => {
      if (message.workspaceId === doc.id && message.type === 'pdf-page-sync') updatePage(message.docId, message.pageNumber);
    });
  }, [browseOnly, doc.id, enablePopout, updatePage, winId]);

  const handleFocusPane = useCallback((paneId: string) => {
    const { config: current, documents: docs, currentPageByDoc: pages } = latest.current;
    const pane = findGroup(current.dockRoot, paneId);
    const tab = pane?.tabs.find(({ id }) => id === pane.activeTabId);
    const target = tab && resolveDockTabTargetId(tab, current, docs, pages);
    if (target) setActiveTarget(target);
    if (current.activeGroupId !== paneId) void focusDockGroup(doc.id, paneId);
  }, [doc.id, setActiveTarget]);

  const focusedGroup = findGroup(config.dockRoot, config.activeGroupId);
  const focusedTab = focusedGroup?.tabs.find(({ id }) => id === focusedGroup.activeTabId);
  const focusedReader = (focusedTab?.kind === 'pdf' || focusedTab?.kind === 'docx')
    ? documents.find(({ id }) => id === focusedTab.docId) : undefined;
  const panePage = panePages[config.activeGroupId];
  const readerPage = focusedReader && panePage?.docId === focusedReader.id ? panePage.page : undefined;
  const focusedTarget = focusedTab && resolveDockTabTargetId(focusedTab, config, documents,
    focusedReader && readerPage ? { [focusedReader.id]: readerPage } : currentPageByDoc);
  useLayoutEffect(() => {
    if (!focusedReader || !readerPage) return;
    updatePage(focusedReader.id, readerPage);
    const state = useInkStore.getState();
    if (state.activePdfDocId === focusedReader.id && state.pdfCurrentPage !== readerPage) state.setPdfCurrentPage(readerPage);
  }, [focusedReader?.id, readerPage, updatePage]);
  const previewing = Boolean(timeMachinePreview);
  useEffect(() => {
    if (!focusedTarget) return;
    const id = documentIdForTarget(focusedTarget);
    const { documents: docs, currentPageByDoc: pages } = latest.current;
    const source = docs.find((entry) => entry.id === id);
    const state = useInkStore.getState();
    if (source && (focusedTab?.kind === 'pdf' || focusedTab?.kind === 'docx') && state.activePdfDocId !== id) {
      state.setActivePdf(source.title, id, listPdfPages(source.pageCount, source.virtualPages, source.hiddenPages).length || source.pageCount);
      state.setPdfCurrentPage(pages[id] ?? source.readingState?.page ?? 1);
    }
    setActiveTarget(focusedTarget);
    const camera = getCanvasCamera(focusedTarget);
    if (camera && focusedTab?.kind !== 'pdf' && focusedTab?.kind !== 'docx') {
      if (previewing) reportPreviewCanvasZoom(camera.zoom);
      else onCanvasZoom?.(camera.zoom);
    }
  }, [focusedTab?.kind, focusedTarget, getCanvasCamera, onCanvasZoom, previewing, reportPreviewCanvasZoom, setActiveTarget]);

  const paneActions = useMemo(() => new Map<string, { focus(): void; toggleOrganizer(): void }>(), [handleFocusPane]);

  const resolveClipTarget = useCallback((docId: string, pageId: number) => {
    const { config: current, documents: docs } = latest.current;
    return resolveClipDestination(current, docId, pageId, docs).targetId;
  }, []);

  const dropCanvasBySource = useRef(new Map<string, string>());
  const defaultImportCanvas = resolveDefaultWorkspaceCanvas(config.resources, doc.id)
    ?? config.resources.find(({ kind }) => kind === 'canvas');
  const importCanvasFor = useCallback((sourceId: string) => {
    const canvasId = dropCanvasBySource.current.get(sourceId);
    return config.resources.find(({ id, kind }) => id === canvasId && kind === 'canvas');
  }, [config.resources]);
  const visibleImportTargets = useMemo(() => listAllGroups(config.dockRoot).flatMap((group) => {
    const tab = group.tabs.find(({ id }) => id === group.activeTabId);
    const targetId = tab?.kind === 'canvas' && resolveCanvasTargetId(resourceForDockTab(tab, config));
    return targetId ? [targetId] : [];
  }), [config]);
  const canImportPages = !readOnly && !previewing && !restoring && !popout;
  const commitPageImport = useCallback((targetId: CanvasTargetId, docId: string, pages: readonly ImportPageSize[]) => {
    const center = getCanvasCenter(targetId);
    if (!canImportPages || !center) throw new Error('目标画布已不可用');
    if (!insertImportedPageFrames(targetId, docId, pages, { center })) throw new Error('无法插入 PDF 页框，请检查目标图层');
    setActiveTarget(targetId);
  }, [canImportPages, getCanvasCenter, setActiveTarget]);

  const importPageFrames = useCallback(async (sourceId: string, pages: readonly ImportPageSize[]) => {
    let destination = resolveCanvasTargetId(importCanvasFor(sourceId));
    if (config.mode === 'quick-pdf') {
      await convertQuickPdf(doc.id);
      const root = useInkStore.getState().documents.find(({ id }) => id === doc.id);
      destination = resolveCanvasTargetId(root?.workspace?.resources.find(({ kind }) => kind === 'canvas'));
    }
    const activeTarget = getActiveTarget();
    const visible = visibleImportTargets.includes(activeTarget) ? activeTarget : visibleImportTargets[0];
    const targetId = destination ?? visible ?? resolveCanvasTargetId(defaultImportCanvas);
    if (!targetId) throw new Error('请先新建画布');
    if (visibleImportTargets.includes(targetId)) {
      commitPageImport(targetId, sourceId, pages);
      return;
    }
    if (!await openDockTarget(doc.id, targetId)) throw new Error('目标画布已不可用');
    setPendingPageImport({ targetId, docId: sourceId, pages });
  }, [commitPageImport, config.mode, defaultImportCanvas, doc.id, getActiveTarget, importCanvasFor, visibleImportTargets]);

  // Opening a dock tab can unmount the reader. Wait for the canvas to register its live viewport.
  useLayoutEffect(() => {
    if (!pendingPageImport) return;
    setPendingPageImport(null);
    const { targetId, docId, pages } = pendingPageImport;
    try {
      commitPageImport(targetId, docId, pages);
    } catch (error) {
      notify(error instanceof Error ? error.message : '无法导入 PDF 页');
    }
  }, [commitPageImport, notify, pendingPageImport]);

  const showImportCanvas = useCallback(async (paneId: string) => {
    const group = findGroup(config.dockRoot, paneId);
    const source = group?.tabs.find(({ id }) => id === group.activeTabId);
    const canvas = (source?.docId && importCanvasFor(source.docId)) || defaultImportCanvas;
    if (canvas) await dropDockResource(doc.id, paneId, 'right', canvas.id);
  }, [config.dockRoot, defaultImportCanvas, doc.id, importCanvasFor]);

  const exportPanePages = useCallback((docId: string, pages: number[]) => {
    const target = latest.current.documents.find(({ id }) => id === docId);
    if (target) onExportPages?.(target, pages);
  }, [onExportPages]);

  const paneForTarget = useCallback((targetId: CanvasTargetId): WorkspacePaneSlot | undefined => {
    const { config: current, documents: docs, currentPageByDoc: pages } = latest.current;
    const visible = getVisiblePanes(current);
    const exact = visible.find((pane) => resolvePaneTargetId(pane, current, docs, pages) === targetId);
    if (exact) return exact;
    const owner = documentIdForTarget(targetId);
    return visible.find((pane) => {
      const resource = current.resources.find(({ id }) => id === pane.resourceId);
      return (resource?.kind === 'pdf' || resource?.kind === 'docx') && (resource.docId ?? resource.id) === owner;
    });
  }, []);

  const jumpToAnchor = useCallback(async (remoteAnchor: SpatialAnchor, sourcePaneId?: string, receivedInPopout = false) => {
    pauseFollow();
    const { config: current, documents: docs } = latest.current;
    if (remoteAnchor.targetId.startsWith('pdf-page:')) {
      const sourceDoc = docs.find(({ id }) => id === remoteAnchor.docId);
      const pageId = Number(remoteAnchor.targetId.slice(remoteAnchor.targetId.lastIndexOf(':') + 1));
      if (sourceDoc?.hiddenPages?.includes(pageId)) { notify('关联页已删除'); return; }
    }
    const documentAnchor = remoteAnchor.kind === 'document';
    const workspaceId = documentAnchor ? documentReferenceWorkspace(remoteAnchor.docId, doc.id) : doc.id;
    if (!workspaceId) { notify('关联文档不可用'); return; }
    if (winId && popoutTab && (workspaceId !== doc.id
      || !poppedOutTabOwnsAnchor(popoutTab, remoteAnchor, current, docs, latest.current.currentPageByDoc))) {
      if (receivedInPopout) return;
      multiWindowSync.publish({ type: 'spatial-link-navigate', workspaceId, target: remoteAnchor, targetWinId: 'main' });
      void focusMainWindow().catch(noop);
      return;
    }
    if (enablePopout && workspaceId === doc.id && routeAnchorToPopout(doc.id, remoteAnchor, current, docs, latest.current.currentPageByDoc)) return;
    if (remoteAnchor.resourceId) {
      if (!await openResourceAnchor(doc.id, remoteAnchor, sourcePaneId, winId)) notify('关联资料不可用');
      return;
    }
    if (documentAnchor) {
      if (!winId && !(await openDocumentReference(remoteAnchor.docId, doc.id, sourcePaneId))) notify('关联文档不可用');
      return;
    }
    const { pageNumber } = resolveSpatialLinkJump(current, remoteAnchor, sourcePaneId, docs);
    const groupId = winId ?? await openDockTarget(doc.id, remoteAnchor.targetId, sourcePaneId);
    if (!groupId) return;
    if ((remoteAnchor.targetId.startsWith('pdf-page:') || remoteAnchor.targetId.startsWith('docx-page:')) && pageNumber !== undefined) {
      useInkStore.getState().requestPdfJump(pageNumber, remoteAnchor.bbox, remoteAnchor.docId);
    } else {
      revealSearchResult(remoteAnchor.targetId, remoteAnchor.bbox);
    }
  }, [doc.id, enablePopout, notify, pauseFollow, popoutTab, revealSearchResult, winId]);

  const handledNavigation = useRef<StudyWorkspaceViewProps['incomingNavigation']>(null);
  useEffect(() => {
    if (!incomingNavigation || incomingNavigation.workspaceId !== doc.id || handledNavigation.current === incomingNavigation) return;
    handledNavigation.current = incomingNavigation;
    void jumpToAnchor(incomingNavigation.target).catch(() => notify('无法跳转到关联位置'));
  }, [doc.id, incomingNavigation, jumpToAnchor, notify]);
  useEffect(() => {
    if (!winId) return;
    return multiWindowSync.subscribe((message) => {
      if (message.type === 'spatial-link-navigate' && message.workspaceId === doc.id && message.targetWinId === winId) {
        void jumpToAnchor(message.target, undefined, true).catch(() => notify('无法跳转到关联位置'));
      }
    });
  }, [doc.id, jumpToAnchor, notify, winId]);

  const jumpToLink = useCallback((_link: SpatialLink, remoteAnchor: SpatialAnchor, fromTargetId: CanvasTargetId) => {
    const { config: current, documents: docs, currentPageByDoc: pages } = latest.current;
    const destinationWorkspaceId = remoteAnchor.kind === 'document' ? documentReferenceWorkspace(remoteAnchor.docId, doc.id) : doc.id;
    if (!destinationWorkspaceId) { notify('关联文档不可用'); return; }
    const sourcePane = paneForTarget(fromTargetId);
    const owner = documentIdForTarget(fromTargetId);
    const page = fromTargetId.startsWith('pdf-page:') || fromTargetId.startsWith('docx-page:') ? pages[owner] : undefined;
    const camera = getCanvasCamera(fromTargetId);
    const here: SpatialAnchor = { docId: owner, targetId: fromTargetId, bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 }, kind: 'canvas-selection',
      ...(page !== undefined && { pageNumber: page }) };
    useInkStore.getState().pushNavHistory({
      workspaceId: doc.id, paneId: sourcePane?.paneId, resourceId: sourcePane?.resourceId, docId: owner, targetId: fromTargetId,
      ...(destinationWorkspaceId !== doc.id && { destinationWorkspaceId }),
      ...(page !== undefined && { pageNumber: page }), ...(camera && !page && { camera: { x: camera.x, y: camera.y, zoom: camera.zoom } }),
      label: formatSpatialAnchorLabel(here, current.resources, docs), timestamp: Date.now(),
    });
    void jumpToAnchor(remoteAnchor, sourcePane?.paneId).catch(() => notify('无法跳转到关联位置'));
  }, [doc.id, getCanvasCamera, jumpToAnchor, notify, paneForTarget]);

  const goBack = useCallback(() => {
    const state = useInkStore.getState();
    const latestEntry = state.navHistory.at(-1);
    if ((latestEntry?.destinationWorkspaceId ?? latestEntry?.workspaceId) !== doc.id) return;
    const entry = state.popNavHistory();
    if (!entry) return;
    void (async () => {
      let pageNumber = entry.pageNumber;
      if (entry.targetId?.startsWith('pdf-page:')) {
        const reader = state.documents.find(({ id, kind }) => id === entry.docId && kind === 'pdf');
        const pageId = Number(entry.targetId.slice(entry.targetId.lastIndexOf(':') + 1));
        if (reader?.hiddenPages?.includes(pageId)) { notify('返回位置所在页已删除'); return; }
        if (reader) {
          const index = listPdfPages(reader.pageCount, reader.virtualPages, reader.hiddenPages).findIndex(({ id }) => id === pageId);
          if (index >= 0) pageNumber = index + 1;
        }
      }
      if (entry.targetId) await openDockTarget(entry.workspaceId, entry.targetId, entry.paneId);
      else if (entry.paneId) handleFocusPane(entry.paneId);
      if (entry.workspaceId !== doc.id) openTab(entry.workspaceId);
      if (pageNumber !== undefined && entry.docId && (entry.targetId?.startsWith('pdf-page:') || entry.targetId?.startsWith('docx-page:'))) {
        useInkStore.getState().requestPdfJump(pageNumber, undefined, entry.docId);
      } else if (entry.camera && entry.targetId) {
        const element = document.querySelector<HTMLElement>(`.ink-canvas[data-target-id="${CSS.escape(entry.targetId)}"]`);
        const { x, y, zoom } = entry.camera;
        if (element && zoom > 0) {
          revealSearchResult(entry.targetId, { minX: -x / zoom, minY: -y / zoom,
            maxX: (element.clientWidth - x) / zoom, maxY: (element.clientHeight - y) / zoom });
        }
      }
    })().catch(() => notify('无法返回上一个位置'));
  }, [doc.id, handleFocusPane, notify, revealSearchResult]);

  const linkRegion = useCallback((anchor: SpatialAnchor, suggestedLabel: string) => {
    if (readOnly) return;
    const state = useInkStore.getState();
    const draft = state.linkingDraft;
    if (draft && draft.workspaceId === doc.id) {
      const link = state.completeLinkingDraft(anchor, '');
      if (!link) return;
      setLinkName('');
      setLinkToast({ linkId: link.id, text: `${draft.suggestedLabel} ↔ ${suggestedLabel}` });
      return;
    }
    state.startLinkingDraft({ workspaceId: doc.id, source: anchor, suggestedLabel });
  }, [doc.id, readOnly]);

  const linkContext = useMemo<SpatialLinkContextValue>(() => ({
    workspaceId: doc.id, resources: config.resources, allDocs: linkDocuments, jumpToLink, jumpToAnchor, linkRegion,
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [doc.id, JSON.stringify(config.resources), linkDocuments, jumpToLink, jumpToAnchor, linkRegion]);

  // Esc cancels a pending link; Alt+← walks back through link jumps.
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && useInkStore.getState().linkingDraft?.workspaceId === doc.id) {
        event.preventDefault();
        useInkStore.getState().cancelLinkingDraft();
      } else if (event.altKey && event.key === 'ArrowLeft' && !isEditing(event.target)) {
        const entry = useInkStore.getState().navHistory.at(-1);
        if ((entry?.destinationWorkspaceId ?? entry?.workspaceId) !== doc.id) return;
        event.preventDefault();
        goBack();
      }
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, [doc.id, goBack]);

  // Leaving the workspace abandons any half-made link.
  useEffect(() => () => {
    const state = useInkStore.getState();
    if (state.linkingDraft?.workspaceId === doc.id) state.cancelLinkingDraft();
    const docIds = collectWorkspaceDocIds(doc.id, latest.current.documents);
    if (state.reboxingLink && targetBelongsToWorkspace(state.reboxingLink.targetId, doc.id, docIds)) state.cancelSpatialLinkRebox();
  }, [doc.id]);

  useEffect(() => {
    if (!linkToast) return;
    const timer = setTimeout(() => setLinkToast((current) => current === linkToast ? null : current), 7000);
    return () => clearTimeout(timer);
  }, [linkToast]);

  const commitLinkName = () => {
    if (linkToast && linkName.trim()) useInkStore.getState().updateSpatialLink(linkToast.linkId, { label: linkName.trim() });
    setLinkToast(null);
  };

  /* ── Clip source jump: stay inside the workspace when the source PDF is a resource ── */

  const handleClipSource = useCallback((sourceDocId: string, sourcePage: number) => {
    const { config: current, documents: docs } = latest.current;
    const resource = current.resources.find((entry) => (entry.kind === 'pdf' || entry.kind === 'docx')
      && (entry.docId ?? entry.id) === sourceDocId);
    const sourceDoc = docs.find(({ id }) => id === sourceDocId);
    if (!resource || !sourceDoc) { onClipSource?.(sourceDocId, sourcePage); return; }
    const pages = listPdfPages(sourceDoc.pageCount, sourceDoc.virtualPages, sourceDoc.hiddenPages);
    const index = pages.findIndex(({ id }) => id === sourcePage);
    void jumpToAnchor({ docId: sourceDocId, targetId: `${sourceDoc.kind === 'docx' ? 'docx' : 'pdf'}-page:${sourceDocId}:${sourcePage}`, kind: 'pdf-region',
      bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 }, pageNumber: index >= 0 ? index + 1 : sourcePage }).catch(() => notify('无法打开摘录来源'));
  }, [jumpToAnchor, notify, onClipSource]);

  /* ── Time machine ─────────────────────────────────────────────────── */

  async function restoreSnapshot(scope: 'workspace' | 'page', snapshotId = timeMachinePreview?.snapshot.id) {
    if (!snapshotId || restoreRequest.current) return;
    const activeTarget = getActiveTarget();
    const docIds = collectWorkspaceDocIds(doc.id, documents);
    if (scope === 'page' && !targetBelongsToWorkspace(activeTarget, doc.id, docIds)) {
      notify('请先点选要恢复的页面或画布');
      return;
    }
    const request = new AbortController();
    restoreRequest.current = request;
    setRestoreStatus({ kind: 'running', cancelling: false });
    const successMessage = scope === 'workspace' ? '已恢复整个工作区 · 恢复前已自动保底' : '已恢复当前页 · 恢复前已自动保底';
    try {
      await restoreWorkspaceSnapshot(doc.id, snapshotId, scope, scope === 'page' ? activeTarget : undefined, {
        signal: request.signal,
        onProgress: (progress) => setRestoreStatus({ kind: 'running', progress, cancelling: request.signal.aborted }),
      });
      const state = useInkStore.getState();
      if (state.timeMachinePreview?.workspaceId === doc.id) state.exitTimeMachinePreview();
      setRestoreStatus({ kind: 'success', message: successMessage });
      notify(successMessage);
    } catch (problem) {
      const detail = problem instanceof Error ? problem.message : String(problem);
      const cancelled = problem instanceof Error && problem.name === 'AbortError';
      const rollback = problem instanceof SnapshotRestoreError ? problem.rollback : undefined;
      let message = cancelled ? '已取消恢复' : `恢复失败 · ${detail}`;
      if (rollback === 'restored') message += ' · 已回滚到恢复前状态';
      if (rollback === 'failed') message += ' · 回滚失败，可使用恢复前自动备份';
      if (problem instanceof SnapshotRestoreRefreshError) {
        const state = useInkStore.getState();
        if (state.timeMachinePreview?.workspaceId === doc.id) state.exitTimeMachinePreview();
        message = `${successMessage} · 刷新失败 · ${detail}`;
      }
      setRestoreStatus({ kind: cancelled && rollback !== 'failed' ? 'cancelled' : 'failed', message });
      notify(message);
    } finally {
      restoreRequest.current = null;
    }
  }

  function cancelRestore() {
    restoreRequest.current?.abort();
    setRestoreStatus((status) => status?.kind === 'running' ? { ...status, cancelling: true } : status);
  }

  function zoomPreview(factor: number) {
    pauseFollow();
    if (focusedReader) updateReadingState(focusedReader.id, { zoom: Math.min(5, Math.max(.1, focusedReader.readingState.zoom * factor)) });
    else if (focusedTarget) zoomCanvas(focusedTarget, factor);
  }

  function fitPreview() {
    pauseFollow();
    if (focusedReader) fitReader.current?.();
    else if (focusedTarget) fitCanvas(focusedTarget);
  }

  const lastNav = allowedResourceIds == null ? navHistory.at(-1) : undefined;
  const returnEntry = (lastNav?.destinationWorkspaceId ?? lastNav?.workspaceId) === doc.id ? lastNav : undefined;
  const dockResources = useMemo(() => getDockResources(config).map((resource) => resource.kind === 'companion'
    ? { ...resource, label: '随页笔记' } : resource), [config]);
  const companionId = dockResources.find(({ kind }) => kind === 'companion')?.id;
  const openPageNotes = useCallback(() => {
    if (!companionId) return;
    const alreadyOpen = listAllTabs(latest.current.config.dockRoot).some((tab) => tab.kind === 'companion-notes');
    const open = alreadyOpen ? focusOrOpenDockResource : openWorkspaceResourceInNextPane;
    void open(doc.id, companionId).catch(() => notify('无法打开随页笔记'));
  }, [companionId, doc.id, notify]);
  const resize = useCallback((splitId: string, dividerIndex: number, sizes: number[]) => {
    void resizeDockSplit(doc.id, splitId, dividerIndex, sizes).catch(() => notify('无法调整窗格大小'));
  }, [doc.id, notify]);
  const handleClosePane = useCallback((groupId: string, tabId?: string) => {
    if (popout) {
      window.close();
      return;
    }
    if (latest.current.config.mode === 'quick-pdf') {
      showLibrary();
      return;
    }
    if (!tabId) return;
    void closeDockTab(doc.id, groupId, tabId).catch(() => notify('无法关闭面板'));
  }, [doc.id, notify, popout]);
  const onPopout = (groupId: string, tab: DockTab) => {
    const title = tab.title ?? resourceForDockTab(tab, config)?.label;
    void popOutDockTab(doc.id, doc.title, groupId, { ...tab, title }).then((opened) => {
      if (!opened) notify('未能弹出独立窗口，请检查浏览器的弹窗设置');
    }).catch(() => notify('无法弹出独立窗口'));
  };
  const directoryVersion = useSyncExternalStore(subscribeVirtualDriveDirectories, virtualDriveDirectoryVersion, () => 0);
  const [videoDirectoryFailures, setVideoDirectoryFailures] = useState<{ workspaceId: string; keys: ReadonlySet<string> }>();
  const allowVirtualVideos = !browseOnly && allowedResourceIds == null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: Cache updates do not change the workspace config.
  const videoPlaylist = useMemo(() => buildWorkspaceVideoPlaylist(guest
    ? { ...config, resources: config.resources.filter(({ externalSource }) => !externalSource) } : config,
  allowVirtualVideos ? readVirtualDriveDirectory : undefined), [allowVirtualVideos, config, directoryVersion, guest]);
  const videoNeighbors = useMemo(() => {
    if (popout || previewing || restoring) return [];
    const unavailable = videoDirectoryFailures?.workspaceId === doc.id ? videoDirectoryFailures.keys : undefined;
    return listAllGroups(config.dockRoot).flatMap((group) => {
      const tab = group.tabs.find(({ id }) => id === group.activeTabId);
      if (tab?.kind !== 'video' || !tab.resourceId) return [];
      return [{ groupId: group.id,
        previous: resolveAdjacentVideo(videoPlaylist, tab.resourceId, 'previous', unavailable),
        next: resolveAdjacentVideo(videoPlaylist, tab.resourceId, 'next', unavailable) }];
    });
  }, [config.dockRoot, doc.id, popout, previewing, restoring, videoDirectoryFailures, videoPlaylist]);
  useEffect(() => {
    let current = true;
    const directories = new Map(videoNeighbors.flatMap(({ previous, next }) =>
      [previous.pending, next.pending].flatMap((entry) => entry ? [[entry.key, entry] as const] : [])));
    for (const [key, { mount, path }] of directories) {
      void loadVirtualDriveDirectory(mount, path).catch(() => {
        if (current) setVideoDirectoryFailures((previous) => ({ workspaceId: doc.id,
          keys: new Set(previous?.workspaceId === doc.id ? previous.keys : undefined).add(key) }));
      });
    }
    return () => { current = false; };
  }, [doc.id, videoNeighbors]);

  const [videoAutoplay, setVideoAutoplay] = useState<Record<string, DockTab>>({});
  const selectVideo = (groupId: string, tab: DockTab, entry: WorkspaceVideoEntry) => {
    void switchWorkspaceVideo(doc.id, groupId, tab, entry, (destination) => {
      setVideoAutoplay((previous) => ({ ...previous, [groupId]: destination }));
    }).catch(() => notify('无法切换视频，请重试'));
  };

  const renderGroup = (group: DockTabGroupNode, isLowerPane = false) => {
    const active = group.tabs.find(({ id }) => id === group.activeTabId);
    const focused = config.activeGroupId === group.id;
    const resource = active && resourceForDockTab(active, config);
    const paneDoc = active?.kind === 'pdf' || active?.kind === 'docx' ? documents.find(({ id }) => id === active.docId) : undefined;
    const canvasTarget = active && !paneDoc ? resolveDockTabTargetId(active, config, documents, currentPageByDoc) ?? undefined : undefined;
    const neighbors = videoNeighbors.find(({ groupId }) => groupId === group.id);
    const autoplay = videoAutoplay[group.id];
    const clearAutoplay = autoplay && active?.id === autoplay.id && active.resourceId === autoplay.resourceId ? () => {
      setVideoAutoplay((previous) => {
        if (previous[group.id] !== autoplay) return previous;
        const remaining = { ...previous };
        delete remaining[group.id];
        return remaining;
      });
    } : undefined;
    let actions = paneActions.get(group.id);
    if (!actions) {
      actions = {
        focus: () => handleFocusPane(group.id),
        toggleOrganizer: () => setOrganizerPanes((open) => {
          const next = new Set(open);
          if (!next.delete(group.id)) next.add(group.id);
          return next;
        }),
      };
      paneActions.set(group.id, actions);
    }
    const organizerOpen = organizerPanes.has(group.id);
    const toolbar = active?.kind === 'pdf' ? <>
      <button type="button" className="study-pane-icon-btn" aria-pressed={organizerOpen} title="页面管理" aria-label="页面管理"
        onClick={actions.toggleOrganizer}><LayoutGrid size={14} strokeWidth={1.5} /></button>
      {paneDoc && panePages[group.id]?.docId === paneDoc.id && <span className="study-pane-compact-pill">
        P.{panePages[group.id].page}
      </span>}
    </> : active?.kind === 'canvas' && !readOnly ? <div className="study-pane-paper-tools">
      <PaperSettingsPopover target="board" document={doc} resourceId={resource?.id} align="end" showLabel={false} />
    </div> : undefined;
    const content = <PaneContent key={active?.id} workspaceId={doc.id} resource={resource} doc={paneDoc}
      blob={paneDoc && (paneDoc.id === preloadedSource?.id ? preloadedBlob : blobs.get(paneDoc.id))} canvasTarget={canvasTarget}
      videoNavigation={active && neighbors ? { previous: neighbors.previous.video, next: neighbors.next.video,
        nextPending: Boolean(neighbors.next.pending),
        select: (entry) => selectVideo(group.id, active, entry) } : undefined}
      onVideoAutoplayHandled={clearAutoplay}
      isFocused={focused} paneId={group.id} tabId={active?.id} readOnly={readOnly || restoring || Boolean(guest && active?.resourceId)}
      previewing={previewing} restoring={restoring}
      onCanvasZoom={previewing ? reportPreviewCanvasZoom : onCanvasZoom}
      onPageChange={handlePageChange} onClipSource={handleClipSource}
      onOpenPageNotes={!browseOnly && !previewing && companionId ? openPageNotes : undefined}
      onFocus={actions.focus} resolveClipTarget={resolveClipTarget}
      onRetryBlob={retryBlob} onClosePane={handleClosePane} registerFit={registerReaderFit} thumbnailConcurrency={thumbnailConcurrency}
      onExportPages={onExportPages ? exportPanePages : undefined}
      onImportPageFrames={canImportPages ? importPageFrames : undefined}
      onShowImportCanvas={canImportPages && !browseOnly && defaultImportCanvas && !visibleImportTargets.length ? showImportCanvas : undefined}
      organizerOpen={organizerOpen} onOrganizerToggle={actions.toggleOrganizer} />;
    if (config.mode === 'quick-pdf' && !popout) return <div className="study-quick-pdf">
      {content}
      {!organizerOpen && <div className="study-quick-pdf-tools"><LiquidSurface tier="control" bucket="lg-refract-pill-sm"
        className="study-quick-pdf-organizer">{toolbar}</LiquidSurface></div>}
    </div>;
    if (popout) {
      const reader = documents.find(({ id }) => id === active?.docId);
      const page = reader ? currentPageByDoc[reader.id] ?? reader.readingState.page ?? 1 : 1;
      return <>{popout.renderHeader(page, toolbar)}<div className="ink-popout-pane">{content}</div></>;
    }
    return <DockGroup group={group} workspaceId={doc.id} resources={dockResources} focused={focused} browseOnly={browseOnly} isLowerPane={isLowerPane}
      tabDetails={group.tabs.map((tab) => {
        const entry = resourceForDockTab(tab, config);
        const liveDoc = tab.kind === 'pdf' || tab.kind === 'docx' ? documents.find(({ id }) => id === tab.docId) : undefined;
        const liveTitle = liveDoc && (extractShortLabel(liveDoc.title) || liveDoc.title);
        const title = entry?.label !== tab.title ? entry?.label ?? liveTitle : liveTitle ?? entry?.label;
        return { title: tab.kind === 'companion-notes' ? '随页笔记' : title ?? tab.title ?? DEFAULT_GLOBAL_CANVAS_TITLE, sourceType: entry?.sourceType };
      })}
      toolbar={toolbar} status={active?.kind === 'companion-notes' && <DockCompanionStatus
        workspaceId={doc.id} groupId={group.id} tab={active} readOnly={readOnly}
        document={documents.find(({ id }) => id === active.docId)} page={active.docId ? currentPageByDoc[active.docId] : undefined}
        onError={notify} />}
      onPopout={enablePopout && !browseOnly ? (tab) => onPopout(group.id, tab) : undefined}
      renderWindowActions={enablePopout && !browseOnly ? () => poppedOutTabs.map((entry) =>
        <button type="button" role="menuitem" key={entry.winId} onClick={() => recallPoppedOutTab(entry, group.id)}>
          <ArrowDownLeft size={14} aria-hidden="true" /> 收回 {entry.tab.title ?? entry.tab.id}
        </button>) : undefined}
      renderTabActions={renderDockTabActions ?? (enablePopout && !browseOnly ? (groupId, tab) =>
        <button type="button" className="study-dock-tab-close study-dock-tab-popout" title="弹出独立窗口" aria-label="弹出独立窗口"
          data-testid="dock-tab-popout" onClick={() => onPopout(groupId, tab)}><ArrowUpRight size={14} strokeWidth={1.5} aria-hidden="true" /></button> : undefined)}
      onAttach={onImport} onAttachFiles={onAttachFiles && (async (files) => {
        const added = await onAttachFiles(files);
        if (resource?.kind === 'canvas') {
          for (const source of added) dropCanvasBySource.current.set(source.docId ?? source.id, resource.id);
        }
        return added;
      })} onImportFolders={onImportFolders} onError={notify}>
      {!active && poppedOutTabs.length > 0 && listAllTabs(config.dockRoot).length === 0
        ? <div className="study-pane-status study-popout-placeholder" role="status">
          {poppedOutTabs.map((entry) => <div className="study-popout-entry" key={entry.winId}>
            <span className="study-pane-compact-pill">{entry.tab.title ?? entry.tab.id}</span>
            <button className="ink-control" type="button" onClick={() => {
              void focusPopoutWindow(entry.winId).then((focused) => {
                if (!focused) notify('无法聚焦独立窗口');
              }).catch(() => notify('无法聚焦独立窗口'));
            }}>聚焦独立窗口</button>
            <button className="ink-control" type="button" onClick={() => recallPoppedOutTab(entry)}><ArrowDownLeft size={14} aria-hidden="true" /> 收回主窗口</button>
          </div>)}
        </div> : content}
    </DockGroup>;
  };

  return <WorkspaceSyncProvider machine={machine}><SpatialLinkContext value={linkContext}>
    {allowedResourceIds == null && <WorkspaceCoverSync key={doc.id} config={config} documents={documents} currentPageByDoc={currentPageByDoc} />}
    <div className={popout ? 'study-workspace ink-popout-workspace' : 'study-workspace'} data-linking={linkingDraft ? 'true' : undefined} data-following={following ? 'true' : undefined}
      data-time-machine-open={timeMachineOpen ? 'true' : undefined}
      onDragOver={(event) => {
        if (!restoring && !browseOnly && onImportFolders && hasWorkspaceFileDrag(event.dataTransfer)) event.preventDefault();
      }} onDrop={(event) => {
        if (browseOnly || !onImportFolders || !hasWorkspaceFileDrag(event.dataTransfer)) return;
        if (restoring) { event.preventDefault(); event.stopPropagation(); return; }
        const captured = captureFolderDrop(event.dataTransfer);
        if (!captured.hasFolders) return;
        event.preventDefault();
        event.stopPropagation();
        void onImportFolders(extractFolderDrop(captured));
      }}>
      {!guest && <h1 className="sr-only">{doc.title.trim() || '未命名工作区'}</h1>}
      {following && <>
        <div data-testid="follow-border" className="collab-follow-border" aria-hidden="true" style={collabStyle(followColor)} />
        <FollowDockTarget workspaceId={doc.id} peerId={following} workspaceDocIds={workspaceDocIds}
          focusedTarget={focusedTarget} readerId={focusedReader?.id} />
      </>}
      {popout && focusedGroup ? renderGroup(focusedGroup) : <div className="study-workspace-stage">
        <div className="study-workspace-panes" inert={restoring}>
          {config.mode !== 'quick-pdf' && <WorkspaceExplorer workspaceId={doc.id} config={config} documents={documents} onAttach={onImport} readOnly={readOnly}
            allowExternalFolderManagement={!guest && !readOnly}
            allowedResourceIds={allowedResourceIds} onAttachFiles={onAttachFiles} onImportFolders={onImportFolders}
            onOpenExternalDrive={!guest && !readOnly ? () => setExternalDriveOpen(true) : undefined} onError={notify} />}
          {config.mode === 'quick-pdf' && !guest && focusedGroup ? renderGroup(focusedGroup)
            : config.resources.length === 0 ? <div className="study-pane-status study-empty-workspace">
            <h2>当前工作区暂无资料或画布</h2>
            {!browseOnly && <div className="flex flex-wrap justify-center gap-2">
              {onImport && <LiquidPillButton variant="prominent" onClick={() => {
                void Promise.resolve(onImport()).then((resource) => resource && focusOrOpenDockResource(doc.id, resource.id))
                  .catch(() => notify('无法添加资料'));
              }}><Plus size={15} />添加 PDF / DOCX</LiquidPillButton>}
              <LiquidPillButton variant="subtle" onClick={() => {
                void addNamedCanvasToWorkspace(doc.id, DEFAULT_GLOBAL_CANVAS_TITLE)
                  .then((resource) => focusOrOpenDockResource(doc.id, resource.id)).catch(() => notify('无法新建画布'));
              }}><Plus size={15} />新建画布</LiquidPillButton>
            </div>}
            </div> : <DockViewport root={config.dockRoot} preset={config.dockPreset} renderGroup={renderGroup} onResize={resize} layoutReadOnly={false} />}
        </div>
        {timeMachineOpen && <TimeMachineDrawer key={doc.id} doc={doc} restoring={restoring}
          restoreStatus={restoreStatus} onCancelRestore={cancelRestore}
          onRestore={(snapshotId) => void restoreSnapshot('workspace', snapshotId)}
          onClose={() => useInkStore.getState().setTimeMachineOpen(false)} />}
      </div>}
      {externalDriveOpen && !guest && !readOnly && !restoring && <ExternalDriveModal workspaceId={doc.id} onAttachFiles={onAttachFiles}
        onToast={notify} onFolderMounted={(groupId) => {
          if (!useInkStore.getState().workspaceSidebarOpen) useInkStore.getState().toggleWorkspaceSidebar();
          requestAnimationFrame(() => {
            const row = Array.from(document.querySelectorAll<HTMLElement>('[data-workspace-group]'))
              .find((element) => element.dataset.workspaceGroup === groupId);
            row?.scrollIntoView({ block: 'nearest' });
            row?.querySelector<HTMLButtonElement>('.workspace-explorer-row-main')?.focus();
          });
        }}
        onClose={() => setExternalDriveOpen(false)} onMounted={(resource) => {
          void focusOrOpenDockResource(doc.id, resource.id).catch(() => notify('无法打开已添加的云盘资料'));
        }} />}
      <div className="study-stage-overlays">
        {guestLayoutDiverged && <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="study-stage-pill guest-layout-reset">
          <button type="button" className="tm-preview-btn" onClick={restoreOwnerLayout}>恢复房主排版</button>
        </LiquidSurface>}
        {!browseOnly && !timeMachinePreview && !restoring && <AiBatchUndoBanner workspaceDocIds={workspaceDocIds} />}
        <WorkspaceSyncStatus />
        {timeMachinePreview && <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="study-stage-pill tm-preview-banner" role="region" aria-label="时光机预览">
          <span className="tm-preview-badge" title={timeMachinePreview.snapshot.label}>时光机预览 · {timeMachinePreview.snapshot.label}</span>
          {timeMachinePreview.showDiff && <span className="tm-diff-legend">
            <i className="tm-diff-dot" data-tone="added" />绿：当前新增 · <i className="tm-diff-dot" data-tone="removed" />红：此版原有</span>}
          {restoreStatus && <TimeMachineRestoreFeedback status={restoreStatus} onCancel={cancelRestore} />}
          <div className="tm-preview-actions">
            {focusedTarget && <div className="tm-preview-zoom" role="group" aria-label="预览缩放">
              <button type="button" className="tm-preview-btn" aria-label="缩小" title="缩小" disabled={restoring}
                onClick={() => zoomPreview(1 / 1.2)}><Minus size={13} /></button>
              <span className="tm-preview-scale" aria-label="当前缩放">{Math.round((focusedReader?.readingState.zoom ?? previewCanvasZoom) * 100)}%</span>
              <button type="button" className="tm-preview-btn" aria-label="放大" title="放大" disabled={restoring}
                onClick={() => zoomPreview(1.2)}><Plus size={13} /></button>
              <button type="button" className="tm-preview-btn" aria-label="适合窗口" title="适合窗口" disabled={restoring}
                onClick={fitPreview}><Expand size={13} /></button>
            </div>}
            <button type="button" className="tm-preview-btn" aria-pressed={timeMachinePreview.showDiff}
              onClick={() => useInkStore.getState().toggleTimeMachineDiff()}>对比差异</button>
            <button type="button" className="tm-preview-btn" disabled={restoring} onClick={() => void restoreSnapshot('workspace')}>
              恢复整个工作区到此版本</button>
            <button type="button" className="tm-preview-btn" disabled={restoring} onClick={() => void restoreSnapshot('page')}>
              仅恢复当前这一页</button>
            <button type="button" className="tm-preview-btn tm-preview-btn-exit" disabled={restoring}
              onClick={() => useInkStore.getState().exitTimeMachinePreview()}>退出预览</button>
          </div>
        </LiquidSurface>}
        {!timeMachinePreview && !timeMachineOpen && restoring && <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="study-stage-pill tm-preview-banner">
          <TimeMachineRestoreFeedback status={restoreStatus} onCancel={cancelRestore} />
        </LiquidSurface>}
        {reboxing && <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="study-stage-pill spatial-link-guidance-bar" role="status">
          <Link2 size={13} strokeWidth={1.5} aria-hidden="true" />
          <span>拖动框选新的关联范围（按 Esc 取消）</span>
          <button type="button" className="spatial-guidance-cancel" onClick={() => useInkStore.getState().cancelSpatialLinkRebox()}>取消</button>
        </LiquidSurface>}
        {linkingDraft && !reboxing && <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="study-stage-pill spatial-link-guidance-bar" role="status">
          <Link2 size={13} strokeWidth={1.5} aria-hidden="true" />
          <span>请选择关联目标（在任意 PDF 页或画布点击/框选，按 Esc 取消）</span>
          {linkingDraft.suggestedLabel && <span className="spatial-guidance-source">起点 · {linkingDraft.suggestedLabel}</span>}
          <button type="button" className="spatial-guidance-cancel" onClick={() => useInkStore.getState().cancelLinkingDraft()}>取消</button>
        </LiquidSurface>}
        {!readOnly && linkToast && <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="study-stage-pill spatial-link-toast" role="status">
          <span className="spatial-link-toast-title"><Link2 size={13} strokeWidth={1.5} aria-hidden="true" /> 已建立关联</span>
          <span className="spatial-link-toast-detail" title={linkToast.text}>{linkToast.text}</span>
          <input className="spatial-link-toast-input" placeholder="命名（可选）" value={linkName} aria-label="关联名称"
            onChange={(event) => setLinkName(event.currentTarget.value)}
            onFocus={() => setLinkToast((current) => current && { ...current })}
            onKeyDown={(event) => { if (event.key === 'Enter') commitLinkName(); if (event.key === 'Escape') setLinkToast(null); }} />
          <button type="button" className="spatial-guidance-cancel" onClick={commitLinkName}>{linkName.trim() ? '保存' : '完成'}</button>
        </LiquidSurface>}
        {returnEntry && <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="study-stage-pill spatial-nav-return-pill">
          <button type="button" onClick={goBack} title="返回上一个位置 (Alt+←)" aria-label={`返回 ${returnEntry.label}`}>
            <ArrowLeft size={13} strokeWidth={1.5} aria-hidden="true" /><span className="sr-only" aria-hidden="true">← </span><span>返回 · {returnEntry.label}</span>
          </button>
        </LiquidSurface>}
        {pptxToast && <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="study-stage-pill study-pptx-toast">
          {pptxToast.kind === 'converting' && <>
            <span>正在转换「{pptxToast.name}」…</span>
            <progress value={pptxToast.percent} max={100} aria-label="转换进度" />
          </>}
          {pptxToast.kind === 'error' && <span role="alert" style={{ color: 'var(--ink-text-secondary)' }}>{pptxToast.message}</span>}
          {onDismissPptxToast && <button type="button" className="study-pptx-toast-dismiss" title="关闭" aria-label="关闭"
            onClick={onDismissPptxToast}><X size={12} strokeWidth={1.5} /></button>}
        </LiquidSurface>}
      </div>
      {pendingHandoff && <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="study-handoff-pill" role="status">
        <span>其他设备正在阅读</span>
        <button type="button" className="study-handoff-accept" onClick={() => {
          void applyRemoteSessionState(pendingHandoff); dismissHandoff();
        }}>点击接力</button>
        <button type="button" className="study-handoff-dismiss" onClick={dismissHandoff}>忽略</button>
      </LiquidSurface>}
    </div>
  </SpatialLinkContext></WorkspaceSyncProvider>;
}, sameWorkspaceViewProps);
