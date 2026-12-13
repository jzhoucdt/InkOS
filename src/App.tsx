import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent } from 'react';
import { liveQuery } from 'dexie';
import { Files, X } from 'lucide-react';
import { AboutModal } from './components/AboutModal';
import { createAndOpenBlockDocument } from './store/blockDocuments';
import { CommandPalette } from './components/CommandPalette';
import { Dialog } from './components/Dialog';
import { ExitSyncGuardModal } from './components/ExitSyncGuardModal';
import { PdfImportDialog, rememberedPdfMode, savePdfMode, type PdfImportMode } from './components/PdfImportDialog';
import { DocRefDestinationDialog } from './components/DocRefDestinationDialog';
import { FloatingPenBox } from './components/FloatingPenBox';
import { InkMark, LibraryView, type LibraryFilter } from './components/LibraryView';
import { MobileReaderCapture, useMobileReader } from './components/MobileReaderCapture';
import { PopoutWindowView } from './components/PopoutWindowView';
import { StudyWorkspaceView } from './components/StudyWorkspaceView';
import { StylusHud } from './components/StylusHud';
import { TopBar } from './components/TopBar';
import { VersionUpdateBanner } from './components/VersionUpdateBanner';
import { bindWorkspaceSidebarShortcut, hasWorkspaceFileDrag } from './components/WorkspaceExplorer';
import { suiteConfig, useAppTheme } from './config/suiteConfig';
import { boardTarget, CanvasInteractionProvider, isEditing, useCanvasInteraction } from './canvas/canvasInteraction';
import { installGlobalWheelRouter } from './canvas/wheelRouter';
import { inkDb } from './db/inkDb';
import type { FtsEntry } from './db/ftsIndex';
import { useWorkspaceIndex } from './db/workspaceIndex';
import { generateSamplePdfBytes } from './engine/samplePdf';
import { WorkspaceOcrSubscription } from './engine/workspaceOcr';
import { listPdfPages } from './pdf/pdfPageOrder';
import { runtimeAdapter } from './runtime/adapter';
import { restoreHandwritingFont } from './runtime/handwritingFont';
import { subscribeMainPopoutLifecycle } from './runtime/popoutTabs';
import { useDesktopUpdater } from './runtime/useDesktopUpdater';
import { parsePopoutParams } from './runtime/windowManager';
import { useCollabStore } from './store/collabStore';
import { findGroup, listAllGroups } from './store/dockLayout';
import { addBoard, addSource, addResourceToWorkspace, closeDockTab, restoreWorkspacePackage, createStudyWorkspace, flushLibrary, focusOrOpenDockResource, initializeLibrary, openDockTarget, openTab,
  addNamedCanvasToWorkspace, convertQuickPdf, openWorkspaceResourceInNextPane, refreshLibrary, removeWorkspaceResource, showLibrary,
  updateDocument, updateReadingState } from './store/library';
import { useTransferStore } from './store/transferStore';
import { resolveBoardPaper, resolveScratchpadPaper, selectActiveLayers, subscribeMultiWindowPersistence, useInkStore } from './store/useInkStore';
import { collectWorkspaceDocIds, dockTabForResource, getDockResources, isTopLevelWorkspace, resolveBoardCanvasTarget, resolveDockTabTargetId,
  isDocumentResource, mediaFileKind, resolveStudyWorkspace, targetBelongsToWorkspace } from './store/workspaceModel';
import { resolveFocusedContext, useFocusedPages } from './store/focusedContext';
import { p2pTransferManager } from './sync/p2pTransfer';
import { multiWindowSync } from './sync/multiWindowSync';
import { oidcCallbackPath } from './auth/oidcClient';
import { clearActiveSuiteProfile, setActiveSuiteProfile, useSuiteProfile } from './sync/ssoClient';
import { getWorkspaceShare } from './sync/collabClient';
import { createSyncClient, documentIdForTarget, SyncHttpError, type SyncConfig, type SyncProgress } from './sync/syncClient';
import { formatSyncStage, syncStageLabels, type SyncProgressState } from './sync/syncProgress';
import { compactPendingSyncOps } from './sync/pendingSyncOps';
import { waitForShareSync } from './sync/syncForShare';
import { emitWorkspaceDiagnostic } from './sync/workspaceDiagnostic';
import { desktopExit, installWebExitGuard, pendingExitKey } from './sync/appExit';
import type { CanvasTargetId, InkDocument, InkSelection, SpatialAnchor, WorkspaceResource } from './types/ink';
import type { FocusedExportContext, WorkspaceExportContext } from './export/exportEngine';
import { LiquidPillButton, LiquidSurface } from './ui/glass';
import { captureFolderDrop, extractFolderDrop, hashImportContent, type FolderDropExtraction } from './utils/folderDropImport';
import { importWorkspaceFolders, type WorkspaceFolderImportProgress, type WorkspaceFolderImportSummary } from './utils/workspaceFolderImport';
import './workspace.css';
import './styles/mobileTablet.css';

const ExportModal = lazy(() => import('./components/ExportModal').then(({ ExportModal }) => ({ default: ExportModal })));
const SettingsModal = lazy(() => import('./components/SettingsModal').then(({ SettingsModal }) => ({ default: SettingsModal })));
const CloudAuthModal = lazy(() => import('./components/CloudAuthModal').then(({ CloudAuthModal }) => ({ default: CloudAuthModal })));
const SharedWorkspaceView = lazy(() => import('./components/SharedWorkspaceView').then(({ SharedWorkspaceView }) => ({ default: SharedWorkspaceView })));
const cloud = suiteConfig.cloud?.enabled ? suiteConfig.cloud : undefined;
const authExpiredMessage = '登录已过期，请重新登录';
const syncUnavailableMessage = '请先连接云同步';

interface ExportRequest {
  documents: InkDocument[];
  selectedPages?: number[];
  selection?: InkSelection;
  forceZip?: boolean;
  folderName?: string;
  focused?: FocusedExportContext;
  workspace?: WorkspaceExportContext;
}

/** Keeps the shelf cover of a board workspace fresh while it is being edited. */
function useBoardCover(doc: InkDocument | null) {
  const board = doc?.kind === 'board' && !(doc.workspace?.dockRoot || doc.workspace?.layout) ? doc : null;
  const targetId = board ? resolveBoardCanvasTarget(board) : null;
  const paper = useInkStore((state) => {
    if (!targetId) return null;
    const owner = state.documents.find(({ id }) => id === documentIdForTarget(targetId)) ?? board ?? undefined;
    return targetId.startsWith('pdf-scratch-doc:') ? resolveScratchpadPaper(state, owner) : resolveBoardPaper(state, owner);
  });
  const layers = useInkStore(selectActiveLayers);
  const strokes = useInkStore((state) => targetId ? state.strokesByTarget[targetId] : undefined);
  const notes = useInkStore((state) => targetId ? state.notesByTarget[targetId] : undefined);
  const images = useInkStore((state) => targetId ? state.imagesByTarget[targetId] : undefined);
  const clips = useInkStore((state) => targetId ? state.clipsByTarget[targetId] : undefined);
  const docRefs = useInkStore((state) => targetId ? state.docRefsByTarget[targetId] : undefined);
  const pageFrames = useInkStore((state) => targetId ? state.pageFramesByTarget[targetId] : undefined);
  const current = useRef(board);
  current.current = board;
  const captureRevision = useRef(0);
  const dirty = useRef(false);
  const captureBusy = useRef(false);
  const capture = useCallback(() => {
    const active = current.current;
    if (!active || captureBusy.current) return;
    captureBusy.current = true;
    const revision = ++captureRevision.current;
    dirty.current = false;
    const { id } = active;
    void import('./export/exportEngine').then(({ captureBoardCover }) => captureBoardCover(active))
      .then((coverDataUrl) => {
        if (revision === captureRevision.current) return updateDocument(id, { coverDataUrl }, false);
      }).catch(() => undefined).finally(() => { captureBusy.current = false; });
  }, []);
  useEffect(() => {
    if (!current.current) return;
    dirty.current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let idle: number | undefined;
    const schedule = () => { timer = setTimeout(capture, 5000); };
    if ('requestIdleCallback' in window) idle = window.requestIdleCallback(schedule);
    else schedule();
    return () => {
      if (timer) clearTimeout(timer);
      if (idle !== undefined && 'cancelIdleCallback' in window) window.cancelIdleCallback(idle);
    };
  }, [targetId, strokes, notes, images, clips, docRefs, pageFrames, board?.artboard, paper, layers]);
  useEffect(() => () => {
    if (dirty.current) capture();
  }, [board?.id, capture]);
}

function suppressBrowserClick(event: MouseEvent) {
  event.preventDefault();
  event.stopPropagation();
}

interface SourceImport {
  kind: 'pdf' | 'docx';
  title: string;
  blob: Blob;
  sourceType?: 'pptx';
  originalSourceSha256?: string;
}

type FolderImportStatus = { kind: 'scanning' } | { kind: 'importing'; progress: WorkspaceFolderImportProgress }
  | { kind: 'done'; message: string; details?: string };

function folderImportMessage({ imported, groupCount, skippedDuplicates, skippedNonDocuments, failures }: WorkspaceFolderImportSummary): string {
  const skipped = [skippedNonDocuments ? `${skippedNonDocuments} 个非文档` : '', skippedDuplicates ? `${skippedDuplicates} 篇重复文献` : '']
    .filter(Boolean).join('、');
  const notes = [skipped ? `跳过 ${skipped}` : '', failures.length ? `${failures.length} 篇导入失败` : ''].filter(Boolean).join('；');
  const result = imported ? `已导入 ${imported} 篇文献${groupCount ? `至 ${groupCount} 个分组` : ''}`
    : skipped || failures.length ? '未导入新文献' : '文件夹中没有可导入的文献';
  return notes ? `${result}（${notes}）` : result;
}

function useOwnerRoom(workspaceId: string | undefined, ready: boolean, serverUrl: string, authToken: string, accountId?: string) {
  const [lookup, setLookup] = useState<{ workspaceId: string; serverUrl: string; authToken: string } | null>(null);
  const previousAuth = useRef<{ serverUrl: string; authToken: string } | null>(null);
  const share = useCollabStore((state) => workspaceId ? state.activeShareByWorkspace[workspaceId] : null);
  useEffect(() => {
    if (!workspaceId || !ready) return;
    const state = useCollabStore.getState();
    if (previousAuth.current?.serverUrl !== serverUrl || previousAuth.current.authToken !== authToken) {
      previousAuth.current = { serverUrl, authToken };
      if (Object.keys(state.activeShareByWorkspace).length) useCollabStore.setState({ activeShareByWorkspace: {} });
    }
    const before = useCollabStore.getState().activeShareByWorkspace[workspaceId];
    const controller = new AbortController();
    void getWorkspaceShare({ serverUrl, authToken }, workspaceId, controller.signal).then(({ share: current }) => {
      if (!controller.signal.aborted && useCollabStore.getState().activeShareByWorkspace[workspaceId] === before) {
        state.setActiveShare(workspaceId, current);
      }
    }).catch(() => undefined).finally(() => {
      if (!controller.signal.aborted) setLookup({ workspaceId, serverUrl, authToken });
    });
    return () => controller.abort();
  }, [workspaceId, ready, serverUrl, authToken]);

  const shareId = share?.id;
  useEffect(() => {
    if (!workspaceId || !ready || !shareId || lookup?.workspaceId !== workspaceId ||
      lookup.serverUrl !== serverUrl || lookup.authToken !== authToken) return;
    let active = true;
    let detach: (() => void) | undefined;
    void import('./sync/collabBridge').then(({ mountOwnerCollabRoom }) => {
      const current = useCollabStore.getState().activeShareByWorkspace[workspaceId];
      if (active && current?.id === shareId) detach = mountOwnerCollabRoom({ serverUrl, authToken, accountId }, current, '房主');
    }).catch(() => undefined);
    return () => { active = false; detach?.(); };
  }, [workspaceId, ready, serverUrl, authToken, accountId, lookup, shareId]);
}

function AppWorkspace({ onImport, prepareSource, pptxToast, onDismissPptxToast }: {
  onImport(file: File, options?: { mode?: PdfImportMode; folderId?: string }): void;
  prepareSource(file: File, quiet?: boolean): Promise<SourceImport | undefined>;
  pptxToast: { kind: 'converting'; name: string; percent: number } | { kind: 'error'; message: string } | null;
  onDismissPptxToast(): void;
}) {
  const doc = useInkStore((state) => state.documents.find(({ id }) => id === state.activeTabId) ?? null);
  const libraryReady = useInkStore((state) => state.libraryReady);
  const [mobileReader, showDesktop] = useMobileReader();
  const [databaseUpgradeBlocked, setDatabaseUpgradeBlocked] = useState(false);
  const documents = useInkStore((state) => state.documents);
  const settings = useInkStore((state) => state.workspaceSettings);
  const page = useInkStore((state) => state.pdfCurrentPage);
  const activePdfDocId = useInkStore((state) => state.activePdfDocId);
  const error = useInkStore((state) => state.persistenceError);
  const { setActiveTarget, status, fitCanvas, getActiveTarget, getCanvasCamera, getCanvasCenter, zoomCanvas, getSelection,
    notify, writing, revealSearchResult } = useCanvasInteraction();
  const [modal, setModal] = useState<'settings' | 'about' | 'command' | null>(null);
  const [docRefSource, setDocRefSource] = useState<InkDocument | null>(null);
  const updater = useDesktopUpdater({ startup: true });
  const [stylusHudOpen, setStylusHudOpen] = useState(false);
  const [filter, setFilter] = useState<LibraryFilter>({ kind: 'all' });
  const [pdfFiles, setPdfFiles] = useState<File[]>([]);
  const [pdfMode, setPdfMode] = useState(rememberedPdfMode);
  const [deleteQuickPdf, setDeleteQuickPdf] = useState(false);
  const [folderImportStatus, setFolderImportStatus] = useState<FolderImportStatus | null>(null);
  const folderImportQueue = useRef<Promise<void>>(Promise.resolve());
  const [exportRequest, setExportRequest] = useState<ExportRequest | null>(null);
  const [cloudAuthOpen, setCloudAuthOpen] = useState(() => globalThis.location?.pathname === oidcCallbackPath);
  const [cloudAuthDismissed, setCloudAuthDismissed] = useState(false);
  const [syncStatus, setSyncStatus] = useState('尚未同步');
  const [syncDiagnostic, setSyncDiagnostic] = useState<string[]>([]);
  const [syncProgress, setSyncProgress] = useState<SyncProgressState>();
  const [pendingCount, setPendingCount] = useState(0);
  const [download, setDownload] = useState<{ id: string; state: 'ready' | 'loading' | 'failed' }>();
  const openGeneration = useRef(0);
  const [canvasZoom, setCanvasZoom] = useState(1);
  const [incomingNavigation, setIncomingNavigation] = useState<{ workspaceId: string; target: SpatialAnchor } | null>(null);
  useEffect(() => multiWindowSync.subscribe((message) => {
    if (message.type !== 'spatial-link-navigate' || (message.targetWinId && message.targetWinId !== 'main')) return;
    if (!useInkStore.getState().documents.some(({ id, trashedAt }) => id === message.workspaceId && trashedAt === null)) return;
    if (useInkStore.getState().activeTabId !== message.workspaceId) openTab(message.workspaceId);
    setIncomingNavigation({ workspaceId: message.workspaceId, target: message.target });
  }), []);
  const syncRequest = useRef<{ serverUrl: string; authToken: string; promise: Promise<string | undefined>; controller: AbortController; startedAt: number } | null>(null);
  const syncAttempts = useRef(0);
  const checkedSession = useRef<{ serverUrl: string; authToken: string; accountId?: string } | null>(null);
  const expiredSession = useRef<{ serverUrl: string; authToken: string } | null>(null);
  const fitDocument = useRef<(() => void) | null>(null);
  const registerFit = useCallback((fit: (() => void) | null) => { fitDocument.current = fit; }, []);
  const docId = doc?.id;
  const downloadState = docId === download?.id ? download?.state : undefined;
  const waitingForContent = Boolean(docId && libraryReady && downloadState !== 'ready');
  useOwnerRoom(docId, libraryReady && !waitingForContent && settings.syncEnabled && !!settings.serverUrl.trim() && (!cloud || !!settings.authToken),
    settings.serverUrl, settings.authToken, settings.accountId);
  const workspace = useMemo(() => doc && resolveStudyWorkspace(doc, documents), [doc, documents]);
  const quick = workspace?.mode === 'quick-pdf';
  useEffect(() => mobileReader || quick || waitingForContent ? undefined : bindWorkspaceSidebarShortcut(), [mobileReader, quick, waitingForContent]);
  const previousMode = useRef({ docId, quick });
  const explicitConversion = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (previousMode.current.docId === docId && previousMode.current.quick && !quick
      && explicitConversion.current !== docId && workspace?.resources.length) notify('已自动转为工作区');
    previousMode.current = { docId, quick };
    explicitConversion.current = undefined;
    setDeleteQuickPdf(false);
  }, [docId, quick]);
  const reportedPages = useFocusedPages();
  const focusedPages = useMemo(() => activePdfDocId && reportedPages[activePdfDocId] === undefined
    ? { ...reportedPages, [activePdfDocId]: page } : reportedPages, [activePdfDocId, page, reportedPages]);
  const focusedContext = useMemo(() => resolveFocusedContext(doc, documents, focusedPages), [doc, documents, focusedPages]);
  const activeReader = focusedContext?.readerDoc ?? undefined;
  const historyTarget = focusedContext?.targetId ?? boardTarget;
  const workspaceHydrated = useInkStore((state) => Boolean(docId && state.hydratedWorkspaceIds.includes(docId)));
  const workspaceHydrating = useInkStore((state) => Boolean(docId && state.hydratingWorkspaceIds.includes(docId)));
  const previousHydration = useRef({ docId, hydrating: false });
  const [readyWorkspaceId, setReadyWorkspaceId] = useState<string>();
  const hydrationBadge = waitingForContent ? null : workspaceHydrating ? 'hydrating'
    : workspaceHydrated && docId === readyWorkspaceId ? 'ready' : null;
  useWorkspaceIndex(libraryReady);
  useBoardCover(workspaceHydrated && !waitingForContent ? doc : null);

  useEffect(() => {
    const previous = previousHydration.current;
    previousHydration.current = { docId, hydrating: workspaceHydrating };
    if (docId && docId === previous.docId && previous.hydrating && !workspaceHydrating) {
      setReadyWorkspaceId(docId);
      const timer = setTimeout(() => setReadyWorkspaceId(undefined), 1100);
      return () => clearTimeout(timer);
    }
    setReadyWorkspaceId(undefined);
  }, [docId, workspaceHydrating]);

  useLayoutEffect(() => {
    openGeneration.current++;
    setDownload(undefined);
    useInkStore.getState().setActiveWorkspaceId(docId ?? null);
    return () => useInkStore.getState().setActiveWorkspaceId(null);
  }, [docId]);

  useEffect(() => {
    if (!libraryReady || !docId) return;
    void useInkStore.getState().hydrateWorkspace(docId).catch((error: unknown) => {
      useInkStore.setState({ persistenceError: String(error) });
    });
  }, [docId, libraryReady]);

  useLayoutEffect(() => {
    if (libraryReady) {
      setDatabaseUpgradeBlocked(false);
      return;
    }
    const db = inkDb;
    const onBlocked = () => setDatabaseUpgradeBlocked(true);
    db.on('blocked', onBlocked);
    return () => db.on('blocked').unsubscribe(onBlocked);
  }, [libraryReady]);

  const expireSession = useCallback((serverUrl: string, authToken: string) => {
    const state = useInkStore.getState();
    if (state.workspaceSettings.serverUrl !== serverUrl || state.workspaceSettings.authToken !== authToken) return;
    checkedSession.current = null;
    expiredSession.current = { serverUrl, authToken };
    clearActiveSuiteProfile();
    if (authToken) state.setWorkspaceSettings({ authToken: '', accountId: undefined, syncEnabled: Boolean(cloud?.requireLogin) });
    setSyncStatus(authExpiredMessage);
    setSyncProgress(undefined);
    notify(authExpiredMessage);
    if (authToken) setCloudAuthOpen(true);
  }, [notify]);

  const pullOpenWorkspace = useCallback(async (config: SyncConfig, workspaceId: string | null, signal?: AbortSignal) => {
    if (!workspaceId) return;
    const generation = openGeneration.current;
    const isCurrent = () => {
      const { activeTabId, workspaceSettings: settings } = useInkStore.getState();
      return generation === openGeneration.current && activeTabId === workspaceId && settings.serverUrl === config.serverUrl
        && settings.authToken === config.authToken && settings.accountId === config.accountId;
    };
    let required = true;
    try {
      const { ensureWorkspaceSynced, workspaceDownloadState } = await import('./sync/workspaceSync');
      const state = await workspaceDownloadState(config, workspaceId);
      if (!isCurrent()) return;
      required = state === 'required';
      setDownload({ id: workspaceId, state: required ? 'loading' : 'ready' });
      if (state === 'ready') return;
      if (!useInkStore.getState().workspaceSettings.syncEnabled || !config.serverUrl.trim() || (cloud && !config.authToken)) {
        if (required) setDownload({ id: workspaceId, state: 'failed' });
        return;
      }
      emitWorkspaceDiagnostic(workspaceId, 'workspace');
      const current = useInkStore.getState();
      const root = current.documents.find(({ id }) => id === workspaceId);
      const pages = current.activePdfDocId ? { [current.activePdfDocId]: current.pdfCurrentPage } : {};
      const focusTargetId = (root && resolveFocusedContext(root, current.documents, pages)?.targetId)
        || `board:${workspaceId}`;
      await ensureWorkspaceSynced(config, workspaceId, { focusTargetId, signal });
      if (!isCurrent()) return;
      if (await workspaceDownloadState(config, workspaceId) !== 'ready') {
        throw new Error('工作区内容下载未完成，请重试');
      }
      if (isCurrent()) setDownload({ id: workspaceId, state: 'ready' });
      emitWorkspaceDiagnostic(workspaceId, 'ready');
    } catch (error) {
      if (!isCurrent()) return;
      if (!signal) emitWorkspaceDiagnostic(workspaceId, 'failed', 0, error);
      if (required) setDownload({ id: workspaceId, state: 'failed' });
      if (signal) throw error;
      if (error instanceof SyncHttpError && error.status === 401 && config.authToken) {
        expireSession(config.serverUrl, config.authToken);
      } else if (!required) {
        notify('无法同步当前工作区，仍可使用本地内容');
      }
    }
  }, [expireSession, notify]);

  useEffect(() => {
    const { serverUrl, authToken, accountId } = settings;
    if (!libraryReady || !docId) return;
    void pullOpenWorkspace({ serverUrl, authToken, accountId }, docId);
  }, [docId, libraryReady, pullOpenWorkspace, settings.syncEnabled, settings.serverUrl, settings.authToken, settings.accountId]);

  useEffect(() => {
    if (mobileReader) return;
    const keydown = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase();
      if (!waitingForContent && (event.ctrlKey || event.metaKey) && (key === 'k' || (key === 'f' && !isEditing(event.target))) &&
        !event.isComposing && !event.repeat) {
        event.preventDefault();
        if (!exportRequest) setModal((current) => current === 'command' ? null : current ?? 'command');
      }
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, [exportRequest, waitingForContent, mobileReader]);

  const runSync = useCallback((manual = true): Promise<string | undefined> => {
    if (!manual && syncAttempts.current >= 8) return Promise.resolve(undefined);
    const config = useInkStore.getState().workspaceSettings;
    const expired = expiredSession.current;
    if (expired?.serverUrl === config.serverUrl && expired.authToken === config.authToken) return Promise.resolve(authExpiredMessage);
    if (!config.syncEnabled || !config.serverUrl.trim() || (cloud && !config.authToken)) {
      if (config.syncEnabled && !config.serverUrl.trim()) {
        setSyncStatus('请输入同步服务器地址');
        setSyncProgress(undefined);
      }
      return Promise.resolve(syncUnavailableMessage);
    }
    const isCurrent = () => {
      const active = useInkStore.getState().workspaceSettings;
      return active.syncEnabled && active.serverUrl === config.serverUrl && active.authToken === config.authToken;
    };
    const inFlight = syncRequest.current;
    if (inFlight) {
      if (inFlight.serverUrl === config.serverUrl && inFlight.authToken === config.authToken) {
        setSyncStatus(`正在同步 · 复用中 · 已耗时 ${Math.floor((Date.now() - inFlight.startedAt) / 1000)} 秒`);
        return inFlight.promise;
      }
      return inFlight.promise.then(() => isCurrent() ? runSync() : syncUnavailableMessage);
    }
    if (manual) syncAttempts.current = 0;
    const controller = new AbortController();
    const startedAt = Date.now();
    const elapsedSeconds = () => Math.floor((Date.now() - startedAt) / 1000);
    const syncTimer = window.setInterval(() => {
      const current = syncRequest.current;
      if (current?.controller === controller) {
        setSyncStatus((status) => `${status.replace(/ · 已耗时 \d+ 秒$/, '')} · 已耗时 ${elapsedSeconds()} 秒`);
        setSyncProgress((progress) => progress && { ...progress, elapsedSeconds: elapsedSeconds() });
      }
    }, 1000);
    const work = (async () => {
      const state = useInkStore.getState();
      const syncing = new Set<string>();
      let remaining = 0;
      setSyncStatus('正在同步 · 刷新本地数据');
      let reason: string | undefined;
      let currentStage = 'flush';
      let progress: SyncProgress = { stage: 'flush' };
      let conflictBlocked = false;
      const reportProgress = (event: SyncProgress, failure?: string) => {
        progress = { ...progress, ...event };
        setSyncProgress({
          ...progress, stageLabel: syncStageLabels[event.stage], reason: failure,
          retries: syncAttempts.current, conflictBlocked, aborted: event.stage === 'aborted', elapsedSeconds: elapsedSeconds(),
        });
      };
      reportProgress(progress);
      try {
        if (await inkDb.syncOps.count() > 20_000) await compactPendingSyncOps();
        await Promise.all([state.flushPersistence(), flushLibrary()]);
        if (controller.signal.aborted) throw controller.signal.reason;
        const conflictOps = await inkDb.syncOps.filter((operation) => Boolean(operation.lastConflict)).toArray();
        conflictBlocked = conflictOps.length > 0;
        if (!manual && conflictBlocked) throw new Error(`有 ${conflictOps.length} 条操作存在 409 冲突，已阻断推送`);
        // 手动重试沿用 v0.2.3 语义：用户主动触发时清除冲突标记后重推；自动退避路径保持阻断。
        if (manual && conflictBlocked) {
          await inkDb.transaction('rw', inkDb.syncOps, async () => {
            for (const operation of conflictOps) { delete operation.lastConflict; await inkDb.syncOps.put(operation); }
          });
          conflictBlocked = false;
        }
        if (conflictBlocked) reportProgress(progress);
        if (!isCurrent()) return syncUnavailableMessage;
        let accountId: string | undefined;
        if (config.authToken) {
          const checked = checkedSession.current;
          if (checked?.serverUrl === config.serverUrl && checked.authToken === config.authToken) {
            accountId = checked.accountId;
          } else {
            try {
              const account = await createSyncClient(config).getMe();
              accountId = typeof account.accountId === 'string' ? account.accountId.trim() : undefined;
              if (!accountId) throw new Error('服务器未返回有效账号');
              if (!isCurrent()) return syncUnavailableMessage;
              if (accountId !== config.accountId) state.setWorkspaceSettings({ accountId });
              if (!suiteConfig.enabled || !suiteConfig.sso) {
                setActiveSuiteProfile({ accountId, name: account.username }, config.authToken);
              }
            } catch (problem) {
              if (!(problem instanceof SyncHttpError) || ![404, 405].includes(problem.status)) throw problem;
              if (isCurrent() && config.accountId) state.setWorkspaceSettings({ accountId: undefined });
            }
            if (!isCurrent()) return syncUnavailableMessage;
            checkedSession.current = { serverUrl: config.serverUrl, authToken: config.authToken, accountId };
          }
        }
        for (const documentId of await inkDb.syncOps.orderBy('documentId').uniqueKeys()) {
          if (typeof documentId === 'string') syncing.add(documentId);
        }
        const { syncWorkspace } = await import('./sync/workspaceSync');
        if (!isCurrent()) return syncUnavailableMessage;
        useInkStore.setState(({ documents }) => ({ documents: documents.map((item) => syncing.has(item.id)
          ? { ...item, syncState: 'syncing', syncError: undefined } : item) }));
        const syncConfig = { serverUrl: config.serverUrl, authToken: config.authToken, accountId,
          snapshotIntervalMinutes: config.snapshotInterval };
        emitWorkspaceDiagnostic(useInkStore.getState().activeTabId, 'flush');
        await syncWorkspace(syncConfig, async () => {
          if (!isCurrent()) return;
          await refreshLibrary();
          await state.refreshContent();
        }, { signal: controller.signal, finishOpenWorkspace: async () => {
          while (isCurrent()) {
            const activeId = useInkStore.getState().activeTabId;
            const generation = openGeneration.current;
            if (!activeId) return;
            controller.signal.throwIfAborted();
            currentStage = 'workspace';
            reportProgress({ stage: 'workspace' });
            setSyncStatus('正在同步 · 正在下载工作区内容');
            await pullOpenWorkspace(syncConfig, activeId, controller.signal);
            if (generation === openGeneration.current && useInkStore.getState().activeTabId === activeId) return;
          }
        }, onProgress: (event) => {
          if (event.stage === 'done' || event.stage === 'pending') return;
          currentStage = event.stage;
          reportProgress(event);
          setSyncStatus(`正在同步 · ${formatSyncStage(event)} · 已耗时 ${elapsedSeconds()} 秒`);
        } });
      } catch (problem) {
        emitWorkspaceDiagnostic(useInkStore.getState().activeTabId, 'failed', 0, problem);
        currentStage = controller.signal.aborted ? 'aborted' : currentStage;
        if (!controller.signal.aborted && problem instanceof Error && 'stage' in problem) currentStage = String(problem.stage);
        if (problem instanceof Error && (problem.name === 'SyncAbortError' || controller.signal.aborted)) {
          reason = '同步已取消';
        } else if (problem instanceof SyncHttpError && problem.status === 401) {
          if (isCurrent()) expireSession(config.serverUrl, config.authToken);
          reason = authExpiredMessage;
        } else {
          reason = problem instanceof Error ? problem.message : String(problem);
        }
        if (reason) {
          syncAttempts.current++;
          const conflictOps = await inkDb.syncOps.filter((operation) => Boolean(operation.lastConflict)).toArray();
          const http = problem instanceof SyncHttpError ? problem : undefined;
          conflictBlocked = conflictOps.length > 0;
          reportProgress({ stage: reason === '同步已取消' ? 'aborted' : 'failed' }, reason);
          setSyncDiagnostic([
            `stage: ${currentStage}`,
            `code: ${http ? `http_${http.status}` : problem instanceof Error && 'code' in problem ? String(problem.code) : 'sync_error'}`,
            `elapsedMs: ${problem instanceof Error && 'elapsedMs' in problem ? String((problem as Error & { elapsedMs?: unknown }).elapsedMs) : '未知'}`,
            `requestId: ${http?.clientRequestId ?? (problem instanceof Error && 'requestId' in problem ? String((problem as Error & { requestId?: unknown }).requestId ?? '未知') : '未知')}`,
            `opId 摘要: ${conflictOps.map(({ opId }) => `${opId.slice(0, 8)}…`).slice(0, 10).join(', ') || '无'}`,
            `批次大小: ${conflictOps.length}`,
            `retryable: ${http?.status === 409 ? 'false' : 'true'}`,
            `次数: ${syncAttempts.current}`,
          ]);
        }
      }
      try {
        if (reason) await state.refreshContent();
        else await Promise.all([state.flushPersistence(), flushLibrary()]);
        await refreshLibrary();
        if (!isCurrent()) return reason ?? syncUnavailableMessage;
        const pending = new Set((await inkDb.syncOps.orderBy('documentId').uniqueKeys())
          .filter((documentId): documentId is string => typeof documentId === 'string'));
        await Promise.all([...syncing].map((id) => updateDocument(id, {
          syncState: reason ? 'error' : pending.has(id) ? 'unsynced' : 'synced',
          syncError: reason,
        }, false)));
        if (!reason && conflictBlocked) {
          const remainingConflicts = await inkDb.syncOps.filter((operation) => Boolean(operation.lastConflict)).count()
            .catch(() => undefined);
          if (remainingConflicts !== undefined) conflictBlocked = remainingConflicts > 0;
        }
        remaining = await inkDb.syncOps.count();
      } catch (problem) {
        if (reason === undefined) {
          reason = problem instanceof Error ? problem.message : String(problem);
          reportProgress({ stage: 'failed' }, reason);
        }
      }
      if (isCurrent()) {
        if (reason) {
          const error = reason === '同步已取消' ? '同步已取消' : `同步失败 · ${reason}`;
          setSyncStatus(`${error} · 重试次数 ${syncAttempts.current}`);
        } else if (remaining) {
          syncAttempts.current = 0;
          setSyncStatus(`${remaining} 条更改待上传`);
          reportProgress({ stage: 'pending' });
          emitWorkspaceDiagnostic(useInkStore.getState().activeTabId, 'pending');
        } else {
          syncAttempts.current = 0;
          reportProgress({ stage: 'done' });
          emitWorkspaceDiagnostic(useInkStore.getState().activeTabId, 'done');
          const lastSyncedAt = Date.now();
          setSyncStatus(`上次同步 ${new Date(lastSyncedAt).toLocaleString()}`);
          useTransferStore.getState().markSynced(lastSyncedAt);
          p2pTransferManager.notifyLocalBlobsChanged();
          void inkDb.kv.put({ key: 'lastSyncStatus', value: lastSyncedAt }).catch(() => undefined);
          void inkDb.kv.delete(pendingExitKey).catch(() => undefined);
        }
      }
      return reason ?? (isCurrent() ? undefined : syncUnavailableMessage);
    })().finally(() => {
      window.clearInterval(syncTimer);
      syncRequest.current = null;
      if (!isCurrent()) setSyncProgress((current) =>
        current?.stage === 'failed' || current?.stage === 'aborted' ? current : undefined);
    });
    syncRequest.current = { serverUrl: config.serverUrl, authToken: config.authToken, promise: work, controller, startedAt };
    return work;
  }, [expireSession, pullOpenWorkspace]);

  const cancelSync = useCallback(() => syncRequest.current?.controller.abort(), []);
  const pushOnExit = useCallback(async () => {
    const reason = await runSync();
    if (reason) throw new Error(reason);
  }, [runSync]);

  useEffect(() => {
    if (runtimeAdapter.platform === 'tauri') return;
    return installWebExitGuard(() => {
      const current = useInkStore.getState().workspaceSettings;
      if (!current.syncEnabled || !current.serverUrl.trim() || (cloud && !current.authToken)) return;
      const checked = checkedSession.current;
      if (current.authToken && (checked?.serverUrl !== current.serverUrl || checked.authToken !== current.authToken ||
          checked.accountId !== current.accountId)) return;
      return current;
    }, () => runSync(false));
  }, [runSync, settings.serverUrl, settings.authToken, settings.accountId, settings.syncEnabled]);

  const syncForShare = useCallback(async (workspaceId: string) => {
    const initial = useInkStore.getState().workspaceSettings;
    const checkConfiguration = () => {
      const expired = expiredSession.current;
      if (expired?.serverUrl === initial.serverUrl && expired.authToken === initial.authToken) throw new Error(authExpiredMessage);
      const current = useInkStore.getState().workspaceSettings;
      if (!current.syncEnabled || !current.serverUrl.trim() || (cloud && !current.authToken)
        || initial.serverUrl !== current.serverUrl || initial.authToken !== current.authToken) throw new Error(syncUnavailableMessage);
    };
    try {
      const result = await waitForShareSync(async (deadline) => {
        checkConfiguration();
        const { pushPendingOpsForShare } = await import('./sync/workspaceSync');
        deadline.throwIfAborted();
        checkConfiguration();
        const { serverUrl, authToken, accountId } = useInkStore.getState().workspaceSettings;
        await pushPendingOpsForShare({ serverUrl, authToken, accountId }, workspaceId, deadline);
      });
      checkConfiguration();
      return result;
    } catch (problem) {
      if (problem instanceof SyncHttpError && (problem.status === 401 || problem.status === 403)) {
        expireSession(initial.serverUrl, initial.authToken);
      }
      throw problem;
    }
  }, [expireSession]);

  useEffect(() => {
    let active = true;
    void inkDb.kv.get('lastSyncStatus').then((row) => {
      const lastSyncedAt = row?.value;
      if (!active || typeof lastSyncedAt !== 'number' || useTransferStore.getState().lastSyncedAt !== null) return;
      useTransferStore.setState({ lastSyncedAt });
      setSyncStatus((current) => current === '尚未同步' ? `上次同步 ${new Date(lastSyncedAt).toLocaleString()}` : current);
    }).catch(() => undefined);
    return () => { active = false; };
  }, []);

  useEffect(() => {
    const { syncEnabled, serverUrl, authToken, accountId, p2pEnabled, iceServers } = settings;
    if (!libraryReady || !syncEnabled || !serverUrl.trim() || p2pEnabled === false || (cloud && !authToken)) {
      p2pTransferManager.stop();
      return;
    }
    const config = { serverUrl, authToken, accountId };
    let active = true;
    void import('./sync/workspaceSync').then(async ({ assertWorkspaceSyncAccount }) => {
      await assertWorkspaceSyncAccount(config);
      if (!active) return;
      await p2pTransferManager.start(config, {
        label: runtimeAdapter.platform === 'tauri' ? 'InkOS Desktop' : 'InkOS Web', iceServers,
      });
    }).catch(() => undefined);
    return () => { active = false; p2pTransferManager.stop(); };
  }, [libraryReady, settings.syncEnabled, settings.serverUrl, settings.authToken, settings.accountId, settings.p2pEnabled, settings.iceServers]);

  useEffect(() => {
    void runtimeAdapter.setMinimizeToTray(settings.minimizeToTray !== false).catch(() => undefined);
  }, [settings.minimizeToTray]);

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    void runtimeAdapter.onTraySync(() => { if (active) void runSync(); }).then((cleanup) => {
      if (active) unlisten = cleanup;
      else cleanup();
    }).catch(() => undefined);
    return () => { active = false; unlisten?.(); };
  }, [runSync]);

  useEffect(() => {
    if (!libraryReady || settings.serverUrl.trim() || !cloud?.defaultServerUrl.trim()) return;
    useInkStore.getState().setWorkspaceSettings({ serverUrl: cloud.defaultServerUrl.trim() });
  }, [libraryReady, settings.serverUrl]);

  useEffect(() => {
    if (!libraryReady || !settings.syncEnabled || !settings.serverUrl.trim() || (cloud && !settings.authToken)) return;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    const retryDelays = [20_000, 60_000, 180_000, 600_000];
    const sync = () => {
      void runSync(false).finally(async () => {
        if (closed || syncAttempts.current >= 8) return;
        const conflicts = await inkDb.syncOps.filter((operation) => Boolean(operation.lastConflict)).count();
        if (conflicts) return;
        retryTimer = setTimeout(sync, retryDelays[Math.min(Math.max(0, syncAttempts.current - 1), retryDelays.length - 1)]);
      });
    };
    const first = setTimeout(sync, 150);
    void inkDb.kv.get(pendingExitKey).then((marker) => {
      if (marker && !closed) {
        clearTimeout(first);
        sync();
      }
    }).catch(() => undefined);
    let debounce: ReturnType<typeof setTimeout> | undefined;
    let previous: Set<string> | undefined;
    const queue = liveQuery(() => inkDb.syncOps.toCollection().primaryKeys()).subscribe({
      next(keys) {
        setPendingCount(keys.length);
        const before = previous;
        if (before && keys.some((key) => !before.has(key))) {
          clearTimeout(debounce);
          debounce = setTimeout(() => {
            const active = syncRequest.current;
            if (active) void active.promise.then(() => {
              if (previous?.size && !closed) sync();
            });
            else sync();
          }, 2000);
        }
        previous = new Set(keys);
      },
      error: () => undefined,
    });
    const resume = () => { if (document.visibilityState === 'visible') sync(); };
    window.addEventListener('online', sync);
    document.addEventListener('visibilitychange', resume);
    return () => {
      closed = true;
      clearTimeout(first);
      clearTimeout(debounce);
      if (retryTimer) clearTimeout(retryTimer);
      queue.unsubscribe();
      window.removeEventListener('online', sync);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [libraryReady, settings.syncEnabled, settings.serverUrl, settings.authToken, runSync]);

  const showCloudAuth = useCallback(() => { setModal(null); setCloudAuthOpen(true); }, []);
  const shouldShowCloudAuth = libraryReady && (cloudAuthOpen || (cloud?.requireLogin && !settings.authToken && !cloudAuthDismissed));
  const closeCloudAuth = () => { setCloudAuthOpen(false); setCloudAuthDismissed(true); };

  const shelfFolderId = filter.kind === 'folder' ? filter.value : undefined;
  const isPdf = (file: File) => /\.pdf$/i.test(file.name) || file.type === 'application/pdf';
  function importShelfFiles(files: File[], prompt = false) {
    const pdfs = files.filter(isPdf);
    for (const file of files) if (!isPdf(file)) onImport(file, { folderId: shelfFolderId });
    if (!pdfs.length) return;
    const mode = rememberedPdfMode();
    if (prompt || !mode) setPdfFiles(pdfs);
    else pdfs.forEach((file) => onImport(file, { mode, folderId: shelfFolderId }));
  }
  function rememberPdfMode(mode?: PdfImportMode) {
    if (savePdfMode(mode)) setPdfMode(mode);
    else notify('无法保存 PDF 打开偏好');
  }
  const open = () => { void runtimeAdapter.pickPdfFile().then((file) => {
    if (file) {
      if (docId) onImport(file);
      else importShelfFiles([file], true);
    }
  })
    .catch(() => notify('无法打开文件选择器')); };
  const attachFiles = useCallback(async (workspaceId: string, files: File[], groupId: string | null = null) => {
    const added: WorkspaceResource[] = [];
    const failures: string[] = [];
    for (const file of files) {
      try {
        const kind = mediaFileKind(file);
        const source = kind ? { kind, title: file.name, blob: file } as const : await prepareSource(file);
        if (!source) throw new Error('仅支持 PDF、PPTX、PPT、DOCX、视频或图片');
        added.push(await addResourceToWorkspace(workspaceId, { ...source, groupId: groupId ?? undefined }));
      } catch (problem) {
        failures.push(`${file.name} · ${problem instanceof Error ? problem.message : String(problem)}`);
      }
    }
    if (failures.length) notify(`${added.length ? `已添加 ${added.length} 份资料 · ` : ''}无法添加 ${failures.join('；')}`);
    else if (added.length === 1) notify(`已添加资料 · ${added[0].label}`);
    else if (added.length) notify(`已添加 ${added.length} 份资料`);
    return added;
  }, [notify, prepareSource]);

  const attachToWorkspace = useCallback(async (workspaceId: string): Promise<WorkspaceResource | undefined> => {
    let file: File | null;
    try {
      file = await runtimeAdapter.pickPdfFile(true);
    } catch {
      notify('无法打开文件选择器');
      return undefined;
    }
    return file ? (await attachFiles(workspaceId, [file]))[0] : undefined;
  }, [attachFiles, notify]);
  const attachFromShelf = useCallback(async (workspaceId: string, files: File[]) => { await attachFiles(workspaceId, files); }, [attachFiles]);
  const importWorkspaceResource = useCallback(() => docId ? attachToWorkspace(docId) : undefined, [attachToWorkspace, docId]);
  const attachToActiveWorkspace = useCallback((files: File[], groupId?: string | null) =>
    docId ? attachFiles(docId, files, groupId) : Promise.resolve([]), [attachFiles, docId]);
  const importFolders = useCallback((workspaceId: string | undefined, extraction: Promise<FolderDropExtraction>,
    groupId?: string | null, shelfFolderId?: string) => {
    const scanned = extraction.then((value) => ({ value }), (error: unknown) => ({ error }));
    const pending = folderImportQueue.current.then(async () => {
      setFolderImportStatus({ kind: 'scanning' });
      try {
        const result = await scanned;
        if ('error' in result) throw result.error;
        const collab = useCollabStore.getState();
        if (collab.mode === 'guest' && collab.workspaceId === workspaceId) throw new Error('访客无法导入本地文献');
        const batch = result.value;
        if (!batch.items.some(({ file }) => !/\.inkos$/i.test(file.name))) {
          const skipped = batch.skippedNonDocuments + batch.items.length;
          setFolderImportStatus({ kind: 'done', message: skipped ? `没有可导入的文献（跳过 ${skipped} 个非文档）` : '文件夹中没有可导入的文献' });
          return;
        }
        const targetId = workspaceId ?? (await createStudyWorkspace(batch.folderNames.length === 1
          ? batch.folderNames[0] : '导入文献', shelfFolderId)).id;
        const summary = await importWorkspaceFolders(targetId, batch, {
          prepareSource: (file) => prepareSource(file, true), groupId,
          onProgress: (progress) => setFolderImportStatus({ kind: 'importing', progress }),
        });
        if (!workspaceId && summary.firstResource) {
          const state = useInkStore.getState();
          const current = state.documents.find(({ id }) => id === targetId);
          if (state.activeTabId === targetId && current && !listAllGroups(resolveStudyWorkspace(current, state.documents).dockRoot)
            .some(({ tabs }) => tabs.some(({ kind }) => kind === 'pdf' || kind === 'docx'))) {
            await focusOrOpenDockResource(targetId, summary.firstResource.id).catch(() => notify('无法打开已导入的文献'));
          }
        }
        setFolderImportStatus({ kind: 'done', message: folderImportMessage(summary),
          details: summary.failures.map(({ fileName, message }) => `${fileName} · ${message}`).join('\n') || undefined });
      } catch (problem) {
        setFolderImportStatus({ kind: 'done', message: `无法导入文件夹 · ${problem instanceof Error ? problem.message : String(problem)}` });
      }
    });
    folderImportQueue.current = pending;
    return pending;
  }, [notify, prepareSource]);
  const importFoldersInActiveWorkspace = useCallback((extraction: Promise<FolderDropExtraction>, groupId?: string | null) =>
    importFolders(docId, extraction, groupId), [docId, importFolders]);
  const importFoldersOnShelf = useCallback((extraction: Promise<FolderDropExtraction>) =>
    importFolders(undefined, extraction, undefined, filter.kind === 'folder' ? filter.value : undefined), [filter, importFolders]);
  const exportPages = useCallback((target: InkDocument, selectedPages: number[]) => setExportRequest({ documents: [target], selectedPages }), []);
  const clipSource = useCallback((id: string, sourcePage: number) => {
    void (async () => {
      let target = useInkStore.getState().documents.find((item) => item.id === id && item.trashedAt === null);
      if (!target && id === 'inkos-sample-v1') {
        target = await addSource('pdf', 'InkOS 示例 PDF', new Blob([Uint8Array.from(generateSamplePdfBytes(12))]), id);
      }
      if (!target) { notify('请先打开摘录的来源文档'); return; }
      if (target.hiddenPages?.includes(sourcePage)) { notify('摘录来源页已删除'); return; }
      const originalPage = listPdfPages(target.pageCount, target.virtualPages, target.hiddenPages).findIndex(({ id: pageId }) => pageId === sourcePage);
      const logicalPage = originalPage < 0 ? sourcePage : originalPage + 1;
      const workspaceId = target.parentWorkspaceId ?? id;
      if (docId !== workspaceId) openTab(workspaceId);
      const groupId = await openDockTarget(workspaceId, `${target.kind === 'docx' ? 'docx' : 'pdf'}-page:${id}:${sourcePage}`);
      if (groupId) useInkStore.getState().requestPdfJump(logicalPage, undefined, id);
    })().catch(() => notify('无法打开摘录来源'));
  }, [docId, notify]);
  function setZoom(zoom: number) {
    const next = Math.min(5, Math.max(.1, zoom));
    if (activeReader) updateReadingState(activeReader.id, { zoom: next });
    else {
      const current = getCanvasCamera(historyTarget)?.zoom;
      if (current) zoomCanvas(historyTarget, next / current);
    }
  }
  const onScratchpad = (scratchpadOpen: boolean) => {
    if (!doc || !workspace) return;
    const companion = getDockResources(workspace).find(({ kind }) => kind === 'companion');
    if (!companion) return;
    const boundDocId = dockTabForResource(companion, workspace).docId;
    if (scratchpadOpen) {
      void openWorkspaceResourceInNextPane(doc.id, companion.id).catch(() => notify('无法打开随页笔记'));
    } else {
      const tabs = listAllGroups(workspace.dockRoot).flatMap((group) => group.tabs.filter(({ kind, docId }) =>
        kind === 'companion-notes' && docId === boundDocId).map((tab) => ({ group, tab })));
      void Promise.all(tabs.map(({ group, tab }) => closeDockTab(doc.id, group.id, tab.id))).catch(() => notify('无法关闭随页笔记'));
    }
  };
  function jumpToSearchResult(entry: FtsEntry) {
    const state = useInkStore.getState();
    const target = state.documents.find(({ id, trashedAt }) => id === entry.docId && trashedAt === null);
    if (!target) return;
    const pageId = Number(entry.targetId.slice(entry.targetId.lastIndexOf(':') + 1));
    if (entry.targetId.startsWith('pdf-page:') && target.hiddenPages?.includes(pageId)) { notify('搜索结果所在页已删除'); return; }
    const workspaceId = target.parentWorkspaceId ?? target.id;
    if (workspaceId !== docId) openTab(workspaceId);
    void openDockTarget(workspaceId, entry.targetId).then((groupId) => {
      if (groupId && (entry.targetId.startsWith('pdf-page:') || entry.targetId.startsWith('docx-page:'))) {
        const pages = target.kind === 'pdf' ? listPdfPages(target.pageCount, target.virtualPages, target.hiddenPages) : [];
        const index = pages.findIndex(({ id }) => id === pageId);
        state.requestPdfJump(index >= 0 ? index + 1 : Math.max(1, pageId || 1), entry.bbox, target.id);
      }
      revealSearchResult(entry.targetId, entry.bbox);
    }).catch(() => notify('无法打开搜索结果'));
  }
  function navigateLibrary(next: LibraryFilter) { setFilter(next); showLibrary(); }
  function insertDocRef(sourceId: string) {
    const { createDocRefCard, documents, timeMachinePreview } = useInkStore.getState();
    const source = documents.find(({ id, trashedAt }) => id === sourceId && trashedAt === null);
    if (!source) return;
    if (doc && timeMachinePreview?.workspaceId === doc.id) {
      notify('退出历史预览后可插入文档引用卡');
      return;
    }
    if (doc) {
      const ids = collectWorkspaceDocIds(doc.id, documents);
      for (const targetId of [getActiveTarget(), historyTarget]) {
        if (!targetBelongsToWorkspace(targetId, doc.id, ids)) continue;
        const center = getCanvasCenter(targetId);
        if (!center) continue;
        if (!createDocRefCard(targetId, sourceId, center)) notify('无法插入文档引用卡');
        return;
      }
    }
    setDocRefSource(source);
  }
  function newBlockDocument() {
    if (doc) void createAndOpenBlockDocument(doc.id).catch((error) => notify(error.message));
  }
  function exportActive() {
    if (!doc || !workspace) return;
    if (!focusedContext?.ownerDoc || !focusedContext.targetId || focusedContext.kind === 'empty'
      || focusedContext.kind === 'blockdoc' || focusedContext.kind === 'video' || focusedContext.kind === 'image' || focusedContext.kind === 'web') {
      setExportRequest({ documents: [doc] });
      return;
    }
    const resourceDocuments = workspace.resources.flatMap((resource) => {
      if (resource.kind !== 'pdf' && resource.kind !== 'docx') return [];
      const document = documents.find(({ id, trashedAt }) => id === (resource.docId ?? resource.id) && trashedAt === null);
      if (!document) return [];
      const tab = dockTabForResource(resource, workspace);
      const livePage = activePdfDocId === document.id ? page : document.readingState.page;
      const targetId = resolveDockTabTargetId(tab, workspace, documents, { [document.id]: livePage });
      return targetId ? [{ document, targetId, resource }] : [];
    });
    const canvases = workspace.resources.flatMap((resource) => {
      if (resource.kind !== 'canvas') return [];
      const targetId = resource.legacyTargetId ?? resource.targetId;
      if (!targetId) return [];
      const ownerDoc = documents.find(({ id, trashedAt }) => id === documentIdForTarget(targetId) && trashedAt === null) ?? doc;
      return [{ targetId, ownerDoc, resource }];
    });
    const focused: FocusedExportContext = {
      kind: focusedContext.kind, targetId: focusedContext.targetId, livePage: focusedContext.livePage,
      ownerDoc: focusedContext.ownerDoc, rootDoc: doc, resource: focusedContext.resource,
    };
    const wholeWorkspace: WorkspaceExportContext = { title: doc.title, documents: resourceDocuments, canvases };
    setExportRequest({ documents: [focused.ownerDoc], selection: getSelection(focused.targetId), focused, workspace: wholeWorkspace });
  }
  function drop(event: DragEvent) {
    if (!hasWorkspaceFileDrag(event.dataTransfer)) return;
    const captured = captureFolderDrop(event.dataTransfer);
    event.preventDefault();
    if (captured.hasFolders) {
      const extraction = extractFolderDrop(captured);
      void (docId ? importFoldersInActiveWorkspace(extraction) : importFoldersOnShelf(extraction));
      return;
    }
    const files = Array.from(event.dataTransfer.files).filter((file) =>
      /\.(pdf|docx|inkos|pptx?)$/i.test(file.name) || isPdf(file) || (docId && mediaFileKind(file)));
    if (!docId) {
      importShelfFiles(files, event.shiftKey);
      return;
    }
    const sources = files.filter((file) => !/\.inkos$/i.test(file.name));
    if (sources.length) void attachToActiveWorkspace(sources).then(([first]) => {
      if (first) return focusOrOpenDockResource(docId, first.id);
    }).catch(() => notify('无法打开新资料'));
    for (const file of files) if (/\.inkos$/i.test(file.name)) onImport(file);
  }

  function fitActive() {
    if (activeReader) fitDocument.current?.();
    else fitCanvas(historyTarget);
  }
  useEffect(() => {
    if (mobileReader) return;
    function shortcut(event: KeyboardEvent) {
      if (!doc || waitingForContent || modal || exportRequest || event.defaultPrevented || event.altKey || event.isComposing
        || isEditing(event.target) || window.document.querySelector('dialog[open], [aria-modal="true"]')) return;
      const key = event.key.toLowerCase();
      const modified = event.ctrlKey || event.metaKey;
      if (modified && key === 'e') {
        event.preventDefault();
        if (!event.repeat) exportActive();
        return;
      }
      if (!['+', '-', '0'].includes(key) && !(modified && key === '=')) return;
      event.preventDefault();
      if (key === '0') fitActive();
      else {
        const zoom = activeReader?.readingState.zoom ?? getCanvasCamera(historyTarget)?.zoom ?? canvasZoom;
        setZoom(zoom * (key === '-' ? 1 / 1.2 : 1.2));
      }
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  });
  const clipAvailable = workspace?.resources.some(isDocumentResource) ?? false;
  const exitGuard = runtimeAdapter.platform === 'tauri' && <ExitSyncGuardModal {...desktopExit} push={pushOnExit} />;

  const loginDialog = shouldShowCloudAuth && <Suspense fallback={null}>
    <CloudAuthModal onClose={closeCloudAuth} onSuccess={() => {
      const { serverUrl, authToken, accountId } = useInkStore.getState().workspaceSettings;
      checkedSession.current = { serverUrl, authToken, accountId };
      expiredSession.current = null;
      closeCloudAuth();
      void runSync();
    }} />
  </Suspense>;
  if (waitingForContent) {
    const failed = downloadState === 'failed';
    return <div className="ink-app" onDragOver={(event) => event.preventDefault()} onDrop={(event) => event.preventDefault()}>
      {exitGuard}
      <main className="ink-launch-overlay">
        <LiquidSurface tier="lens" bucket="lg-refract-orb" className="ink-launch-crest"><InkMark size={38} /></LiquidSurface>
        <h1 className="ink-launch-title">{failed ? '工作区下载未完成' : '正在载入工作区'}</h1>
        <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="ink-launch-stage" role={failed ? 'alert' : 'status'}>
          <span className={`ink-loading-dot ${failed ? 'is-amber' : 'is-pulsing'}`} aria-hidden="true" />
          {failed ? '请检查网络和同步设置后重试' : '正在读取文档、页框和墨迹…'}
        </LiquidSurface>
        <div className="flex items-center gap-2">
          <LiquidPillButton variant="subtle" onClick={showLibrary}>返回书架</LiquidPillButton>
          {failed && <LiquidPillButton variant="prominent" onClick={() => {
            if (!settings.syncEnabled || !settings.serverUrl.trim() || (cloud && !settings.authToken)) showCloudAuth();
            else void pullOpenWorkspace(settings, docId ?? null);
          }}>重试</LiquidPillButton>}
        </div>
      </main>
      {loginDialog}
    </div>;
  }
  if (libraryReady && mobileReader) return <div className="ink-app">
    {exitGuard}
    <MobileReaderCapture key={docId} onDesktop={showDesktop} onAuthExpired={showCloudAuth} />
    {loginDialog}
  </div>;
  const waitingToUpload = settings.syncEnabled && pendingCount > 0 && (!syncProgress || ['done', 'pending', 'idle'].includes(syncProgress.stage));
  const shownStatus = waitingToUpload ? `${pendingCount} 条更改待上传` : syncStatus;
  const shownProgress = waitingToUpload ? undefined : syncProgress;

  return <div className="ink-app" data-handedness={settings.handedness}
    onDragOver={(event) => { if (hasWorkspaceFileDrag(event.dataTransfer)) event.preventDefault(); }} onDrop={drop}>
    {exitGuard}
    <WorkspaceOcrSubscription targetId={historyTarget} writing={writing} ready={libraryReady && workspaceHydrated} />
    <TopBar document={doc} focusedContext={focusedContext} activeReader={activeReader ?? null}
      onConvertQuickPdf={quick && doc ? () => {
        explicitConversion.current = doc.id;
        void convertQuickPdf(doc.id).catch(() => notify('无法转为工作区'));
      } : undefined}
      onCreateBlockDoc={doc ? newBlockDocument : undefined}
      onCreateCanvas={quick && doc ? () => {
        void addNamedCanvasToWorkspace(doc.id, '全局画布').then((canvas) => focusOrOpenDockResource(doc.id, canvas.id))
          .catch(() => notify('无法新建画布'));
      } : undefined}
      onDeleteQuickPdf={quick ? () => setDeleteQuickPdf(true) : undefined}
      zoom={activeReader?.readingState.zoom ?? canvasZoom} onZoomChange={setZoom}
      onFit={fitActive}
      onOpen={open} historyTarget={historyTarget} onScratchpad={onScratchpad}
      syncStatus={shownStatus} syncDiagnostic={syncDiagnostic} syncProgress={shownProgress}
      onSync={() => void runSync()} onCancelSync={cancelSync}
      onSyncForShare={syncForShare}
      onSettings={() => setModal('settings')} onAbout={() => setModal('about')} onExport={exportActive} onCommand={() => setModal('command')}
      onCloudAuth={showCloudAuth} onAttachResource={doc ? () => void attachToWorkspace(doc.id) : undefined} />
    <main className="ink-workspace" onContextMenuCapture={(event) => {
      if (event.target instanceof Element && event.target.closest('[data-spatial-link-badge], [data-dock-tab-id], [data-wheel-slot], [data-folder-context-trigger]')) return;
      suppressBrowserClick(event);
    }} onAuxClickCapture={suppressBrowserClick}>
      {!libraryReady && <div className="ink-launch-overlay">
        <LiquidSurface tier="lens" bucket="lg-refract-orb" className="ink-launch-crest">
          <InkMark size={38} />
        </LiquidSurface>
        <h1 className="ink-launch-title">InkOS</h1>
        <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="ink-launch-stage" role="status">
          <span className={`ink-loading-dot${databaseUpgradeBlocked ? ' is-amber' : ' is-pulsing'}`} aria-hidden="true" />
          <div>
            {databaseUpgradeBlocked ? '正在等待其他 InkOS 标签页关闭以完成本地库升级…' : '正在载入书架与本地工作区…'}
            {databaseUpgradeBlocked && <p>关闭其他已打开的 InkOS 标签页后，这里会自动继续。</p>}
          </div>
        </LiquidSurface>
        <span className="ink-launch-progress-track" aria-hidden="true"><span className="ink-launch-progress-fill" /></span>
      </div>}
      {libraryReady && !doc && <LibraryView filter={filter} onFilter={setFilter} onOpen={open}
        onResetPdfMode={pdfMode ? () => rememberPdfMode() : undefined}
        onExport={(documents, folderName) => setExportRequest({ documents, forceZip: Boolean(folderName), folderName })} onSync={() => void runSync()}
        onSettings={() => setModal('settings')} onAbout={() => setModal('about')} onCommand={() => setModal('command')}
        onCloudAuth={showCloudAuth} syncStatus={shownStatus} syncDiagnostic={syncDiagnostic} syncProgress={shownProgress} onCancelSync={cancelSync}
        onAttach={(id) => void attachToWorkspace(id)} onAttachFiles={attachFromShelf}
        onAttachFolders={importFolders} onImportFolders={importFoldersOnShelf} />}
      {doc && <StudyWorkspaceView key={doc.id} doc={doc} documents={documents} onImport={importWorkspaceResource} onAttachFiles={attachToActiveWorkspace}
        onImportFolders={importFoldersInActiveWorkspace} enablePopout incomingNavigation={incomingNavigation}
        onClipSource={clipSource} registerFit={registerFit} onAuthExpired={showCloudAuth}
        onExportPages={exportPages} onCanvasZoom={setCanvasZoom}
        pptxToast={pptxToast} onDismissPptxToast={onDismissPptxToast} />}
      {doc && focusedContext?.targetId && <FloatingPenBox historyTarget={historyTarget} clipAvailable={clipAvailable} />}
      {stylusHudOpen && <StylusHud />}
      {(status || error) && <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="ink-workspace-status" role="status">
        {status || `无法保存工作区 · ${error}`}
      </LiquidSurface>}
    </main>
    {updater.available && updater.showBanner && !modal && !shouldShowCloudAuth && !exportRequest &&
      <VersionUpdateBanner updater={updater} onDismiss={updater.dismissBanner} />}
    {(hydrationBadge || folderImportStatus || (!doc && pptxToast)) && <div className="ink-workspace-activity">
      {hydrationBadge && <LiquidSurface tier="control" bucket="lg-refract-pill-sm"
        className={`ink-hydration-pill is-${hydrationBadge}`} role="status" aria-live="polite">
        {hydrationBadge === 'hydrating' ? <>
          <span>流式载入墨迹 · 内存保护已开启</span>
          <span className="ink-activity-progress-track" aria-hidden="true"><span className="ink-launch-progress-fill" /></span>
        </> : <>
          <span className="ink-loading-dot is-emerald" aria-hidden="true" />
          <span>墨迹已就绪</span>
        </>}
      </LiquidSurface>}
      {folderImportStatus && <LiquidSurface tier="control" bucket="lg-refract-pill-lg" className="ink-folder-import-pill">
        {folderImportStatus.kind === 'scanning' && <span className="ink-loading-dot is-pulsing" aria-hidden="true" />}
        <span role="status" title={folderImportStatus.kind === 'done' ? folderImportStatus.details : undefined}>
          {folderImportStatus.kind === 'scanning' ? '正在读取文件夹…' : folderImportStatus.kind === 'importing'
            ? `正在导入文献 ${folderImportStatus.progress.completed} / ${folderImportStatus.progress.total}…` : folderImportStatus.message}
        </span>
        {folderImportStatus.kind === 'scanning' && <span className="ink-activity-progress-track" aria-hidden="true">
          <span className="ink-launch-progress-fill" />
        </span>}
        {folderImportStatus.kind === 'importing' && <>
          <progress aria-label="文献导入进度" value={folderImportStatus.progress.completed} max={folderImportStatus.progress.total} />
          <span className="ink-activity-percent" aria-hidden="true">
            {Math.round(100 * folderImportStatus.progress.completed / Math.max(1, folderImportStatus.progress.total))}%
          </span>
        </>}
        {folderImportStatus.kind === 'done' && <LiquidPillButton iconOnly variant="subtle" size="sm" aria-label="关闭导入结果"
          onClick={() => setFolderImportStatus(null)}>
          <X size={14} strokeWidth={1.5} aria-hidden="true" />
        </LiquidPillButton>}
      </LiquidSurface>}
      {!doc && pptxToast && <LiquidSurface tier="control" bucket="lg-refract-pill-lg" className="ink-folder-import-pill ink-pptx-shelf-pill">
        {pptxToast.kind === 'converting' ? <>
          <Files size={15} strokeWidth={1.5} aria-hidden="true" />
          <span role="status">正在转换「{pptxToast.name}」…</span>
          <progress value={pptxToast.percent} max={100} aria-label="转换进度" />
          <span className="ink-activity-percent" aria-hidden="true">{pptxToast.percent}%</span>
        </> : <span role="alert">{pptxToast.message}</span>}
        <LiquidPillButton iconOnly variant="subtle" size="sm" aria-label="关闭转换提示" onClick={onDismissPptxToast}>
          <X size={14} strokeWidth={1.5} aria-hidden="true" />
        </LiquidPillButton>
      </LiquidSurface>}
    </div>}
    {pdfFiles.length > 0 && <PdfImportDialog files={pdfFiles} onClose={() => setPdfFiles([])}
      onChoose={(mode, remember) => {
        if (remember) rememberPdfMode(mode);
        pdfFiles.forEach((file) => onImport(file, { mode, folderId: shelfFolderId }));
        setPdfFiles([]);
      }} />}
    {deleteQuickPdf && quick && doc && workspace && <Dialog title="删除该 PDF 文档？" className="ink-compact-dialog"
      subtitle={<div className="truncate">{doc.title}</div>} onClose={() => setDeleteQuickPdf(false)}>
      <div className="flex flex-wrap justify-end gap-2 p-5">
        <LiquidPillButton variant="subtle" onClick={() => {
          setDeleteQuickPdf(false);
          void removeWorkspaceResource(doc.id, workspace.resources[0].id).catch(() => notify('无法移除 PDF'));
        }}>清空并转为工作区</LiquidPillButton>
        <LiquidPillButton variant="danger" onClick={() => {
          setDeleteQuickPdf(false);
          void updateDocument(doc.id, { trashedAt: Date.now() }).catch(() => notify('无法移到回收站'));
        }}>移到回收站</LiquidPillButton>
      </div>
    </Dialog>}
    {loginDialog}
    {!shouldShowCloudAuth && modal === 'settings' && <Suspense fallback={
      <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="ink-workspace-status" role="status">正在加载设置…</LiquidSurface>
    }>
      <SettingsModal onClose={() => setModal(null)} onSync={() => void runSync()} syncStatus={shownStatus} onAbout={() => setModal('about')}
        stylusHudOpen={stylusHudOpen} onToggleStylusHud={() => setStylusHudOpen((open) => !open)} onCloudAuth={showCloudAuth} updater={updater} />
    </Suspense>}
    {modal === 'about' && <AboutModal onClose={() => setModal(null)} updater={updater} />}
    {modal === 'command' && <CommandPalette activePdf={activeReader?.kind === 'pdf' ? activeReader : undefined} onClose={() => setModal(null)}
      onFilter={navigateLibrary} onJump={jumpToSearchResult} onInsertDocRef={insertDocRef} actions={[
      { label: '新建工作区', keywords: 'new board 白板 canvas', run: () => void addBoard().catch(() => notify('无法新建工作区')) },
      { label: '打开 PDF / DOCX / InkOS', keywords: 'open import', run: open },
      { label: '书架', keywords: 'library home', run: showLibrary },
      ...(doc ? [{ label: '新建块文档', keywords: 'new blockdoc notion', run: newBlockDocument }] : []),
      ...(doc ? [{ label: '导出', keywords: 'export', run: exportActive }] : []),
      { label: '设置', keywords: 'settings', run: () => setModal('settings') },
      { label: '切换禅模式', keywords: 'zen', run: () => useInkStore.getState().toggleZenMode() },
    ]} />}
    {docRefSource && <DocRefDestinationDialog source={docRefSource} onClose={() => setDocRefSource(null)} />}
    {exportRequest && <Suspense fallback={
      <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="ink-workspace-status" role="status">正在加载导出工具…</LiquidSurface>
    }>
      <ExportModal {...exportRequest} onClose={() => setExportRequest(null)} />
    </Suspense>}
  </div>;
}

export function App({ pathname = typeof window === 'undefined' ? '' : window.location.pathname }: { pathname?: string } = {}) {
  const token = /^\/s\/([A-Za-z0-9_-]{16,128})\/?$/.exec(pathname)?.[1];
  const popout = !token && typeof window !== 'undefined' ? parsePopoutParams(window.location.search) : null;
  if (popout) return <PopoutWindowView params={popout} />;
  return token ? <PublicApp key={token} token={token} /> : <PersonalApp />;
}

function PublicApp({ token }: { token: string }) {
  useAppTheme(true);
  useEffect(installGlobalWheelRouter, []);
  return <Suspense fallback={
    <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="ink-workspace-status" role="status">正在载入协作房间…</LiquidSurface>
  }>
    <SharedWorkspaceView token={token} />
  </Suspense>;
}

function PersonalApp() {
  useAppTheme();
  const authToken = useInkStore((state) => state.workspaceSettings.authToken);
  useSuiteProfile(suiteConfig, authToken || undefined);
  useEffect(installGlobalWheelRouter, []);
  useEffect(subscribeMainPopoutLifecycle, []);
  useEffect(subscribeMultiWindowPersistence, []);
  useEffect(() => {
    void initializeLibrary().catch((error: unknown) => useInkStore.setState({ persistenceError: String(error) }));
    void restoreHandwritingFont().catch(() => undefined);
    if (runtimeAdapter.platform !== 'tauri') return;
    const flush = () => {
      void Promise.allSettled([useInkStore.getState().flushPersistence(), flushLibrary()]);
    };
    const persistHidden = () => { if (document.visibilityState === 'hidden') flush(); };
    document.addEventListener('visibilitychange', persistHidden);
    window.addEventListener('pagehide', flush);
    return () => {
      document.removeEventListener('visibilitychange', persistHidden);
      window.removeEventListener('pagehide', flush);
    };
  }, []);
  const [importError, setImportError] = useState('');
  const [pptxToast, setPptxToast] = useState<{ kind: 'converting'; name: string; percent: number } | { kind: 'error'; message: string } | null>(null);
  const dismissPptxToast = useCallback(() => setPptxToast(null), []);
  const prepareSource = useCallback(async (file: File, quiet = false): Promise<SourceImport | undefined> => {
    if (/\.pptx?$/i.test(file.name)) {
      const { convertPptxToPdf } = await import('./sync/pptxConverter');
      const { serverUrl, authToken } = useInkStore.getState().workspaceSettings;
      if (!quiet) setPptxToast({ kind: 'converting', name: file.name, percent: 0 });
      try {
        const converted = await convertPptxToPdf(file, {
          serverUrl: serverUrl.trim() || undefined,
          authToken,
          onProgress: quiet ? undefined : (percent) => setPptxToast({ kind: 'converting', name: file.name, percent }),
        });
        if (!converted.ok) throw new Error(converted.message);
        return { kind: 'pdf', title: file.name, blob: converted.blob, sourceType: 'pptx',
          originalSourceSha256: quiet ? undefined : await hashImportContent(file) };
      } finally {
        if (!quiet) setPptxToast(null);
      }
    }
    if (/\.docx$/i.test(file.name)) return { kind: 'docx', title: file.name, blob: file };
    if (/\.pdf$/i.test(file.name) || file.type === 'application/pdf') return { kind: 'pdf', title: file.name, blob: file };
  }, []);
  const importFile = useCallback((file: File, options?: { mode?: PdfImportMode; folderId?: string }) => {
    setImportError('');
    setPptxToast((toast) => toast?.kind === 'error' ? null : toast);
    void (async () => {
      if (/\.inkos$/i.test(file.name)) {
        const { readInkOSPackage } = await import('./export/backupFormat');
        const imported = await restoreWorkspacePackage(await readInkOSPackage(file));
        openTab(imported.id);
        return;
      }
      const state = useInkStore.getState();
      const activeDoc = state.documents.find(({ id }) => id === state.activeTabId);
      const source = await prepareSource(file);
      if (!source) return;
      if (!options && source.sourceType === 'pptx' && activeDoc && isTopLevelWorkspace(activeDoc)) await addResourceToWorkspace(activeDoc.id, source);
      else await addSource(source.kind, source.title, source.blob, undefined, source.sourceType, source.originalSourceSha256, options);
    })().catch((error: unknown) => {
      const message = `无法导入 ${file.name} · ${error instanceof Error ? error.message : String(error)}`;
      if (/\.pptx?$/i.test(file.name) && !useInkStore.getState().activeTabId) setPptxToast({ kind: 'error', message });
      else setImportError(message);
    });
  }, [prepareSource]);
  return <CanvasInteractionProvider onOpenPdf={importFile}>
    <AppWorkspace onImport={importFile} prepareSource={prepareSource} pptxToast={pptxToast} onDismissPptxToast={dismissPptxToast} />
    {importError && <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="ink-workspace-status" role="alert">
      <button type="button" onClick={() => setImportError('')}>
        {importError}<X size={14} strokeWidth={1.5} aria-hidden="true" />
      </button>
    </LiquidSurface>}
  </CanvasInteractionProvider>;
}
