import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent, type MouseEvent, type ReactNode } from 'react';
import { liveQuery } from 'dexie';
import { Files, X } from 'lucide-react';
import { AboutModal } from './components/AboutModal';
import { createAndOpenBlockDocument } from './store/blockDocuments';
import { CommandPalette } from './components/CommandPalette';
import { Dialog } from './components/Dialog';
import { ErrorRecoveryCard, formatErrorDetails, ModalErrorBoundary, SharedViewErrorBoundary } from './components/ErrorBoundary';
import { JoinCollabModal } from './components/JoinCollabModal';
import { LogoutConfirmModals, SessionRevokedGate } from './components/LogoutConfirmModals';
import { OfflineDetachWizardHost, requestOfflineDetachWizard } from './components/OfflineDetachWizardModal';
import { ExitSyncGuardModal } from './components/ExitSyncGuardModal';
import { CloudAccessNoticeBanner } from './components/CloudAccessNoticeBanner';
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
import { WindowControls, WindowDragRegion } from './components/WindowControls';
import { WorkspaceExpandOverlay } from './components/WorkspaceExpandOverlay';
import { bindWorkspaceSidebarShortcut, hasWorkspaceFileDrag } from './components/WorkspaceExplorer';
import { suiteConfig, useAppTheme } from './config/suiteConfig';
import { t as translate, useI18n, useI18nStore } from './i18n';
import { startLanguageSync } from './i18n/languageSync';
import { allowsSingleKeyShortcuts, boardTarget, CanvasInteractionProvider, isEditing, isShortcutBlocked, useCanvasInteraction } from './canvas/canvasInteraction';
import { installGlobalWheelRouter } from './canvas/wheelRouter';
import { inkDb, personalInkDb } from './db/inkDb';
import { accountSessionGeneration, accountSessionGuardNeedsRestore, authenticatedAccountId, finishAccountLogin, getAccountGuardState, hasForeignAccountCache,
  installAccountSessionGuard, prepareAccountCache, registerAccountDisconnector, restoreAccountSessionGuard, revokeAccountSession,
  exitRevokedGateToLocal, signOutAccount, subscribeAccountGuard } from './db/accountSessionGuard';
import { useIdbQuotaNotice } from './db/idbQuotaGuard';
import type { FtsEntry } from './db/ftsIndex';
import { useWorkspaceIndex } from './db/workspaceIndex';
import { generateSamplePdfBytes } from './engine/samplePdf';
import { WorkspaceOcrSubscription } from './engine/workspaceOcr';
import { listPdfPages } from './pdf/pdfPageOrder';
import { runtimeAdapter } from './runtime/adapter';
import { useAppNavigation } from './runtime/useAppNavigation';
import { parsePathname, routeToPathname } from './runtime/urlRouter';
import type { parseInkOsLink } from './runtime/deepLink';
import { restoreHandwritingFont } from './runtime/handwritingFont';
import { deferDuringWritingFreeze, isWritingFrozen } from './runtime/writingFreeze';
import { subscribeMainPopoutLifecycle } from './runtime/popoutTabs';
import { useDesktopUpdater } from './runtime/useDesktopUpdater';
import { parsePopoutParams } from './runtime/windowManager';
import { useCollabStore } from './store/collabStore';
import { findGroup, listAllGroups } from './store/dockLayout';
import { addBoard, addSource, addResourceToWorkspace, closeDockTab, restoreWorkspacePackage, createStudyWorkspace, flushLibrary, focusOrOpenDockResource, initializeLibrary, openDockTarget, openTab,
  addNamedCanvasToWorkspace, convertQuickPdf, openWorkspaceResourceInNextPane, refreshLibrary, removeWorkspaceResource, showLibrary,
  updateDocument, updateReadingState, type BackupSyncIntent } from './store/library';
import { hasActiveUploads, useTransferStore } from './store/transferStore';
import { resolveBoardPaper, resolveScratchpadPaper, selectActiveLayers, subscribeMultiWindowPersistence, useInkStore } from './store/useInkStore';
import { collectWorkspaceDocIds, dockTabForResource, getDockResources, isTopLevelWorkspace, resolveBoardCanvasTarget, resolveDockTabTargetId,
  isDocumentResource, mediaFileKind, resolveStudyWorkspace, targetBelongsToWorkspace } from './store/workspaceModel';
import { resolveFocusedContext, useFocusedPages } from './store/focusedContext';
import { resolvePenWheelTarget } from './components/orbitalOrientation';
import { multiWindowSync } from './sync/multiWindowSync';
import { oidcCallbackPath } from './auth/oidcClient';
import { applyVerifiedAccount, useSuiteProfile } from './sync/ssoClient';
import { getWorkspaceShare } from './sync/collabClient';
import { createSyncClient, documentIdForTarget, subscribeAuthenticatedSyncError, SyncHttpError, type SyncConfig, type SyncProgress } from './sync/syncClient';
import { formatSyncStage, syncStageLabels } from './sync/syncProgress';
import { installAutoSync } from './sync/autoSync';
import { createSyncDisplay, SyncDisplayContext } from './sync/syncDisplay';
import { compactPendingSyncOps } from './sync/pendingSyncOps';
import { useCloudQuotaNotice } from './sync/cloudQuotaNotice';
import { setWorkspaceLocalOnly } from './sync/workspaceCloudState';
import { useCloudAccessNotice, clearCloudAccessNotice, emitCloudAccessNotice } from './sync/cloudAccessNotice';
import { validateExternalActionUrl } from './sync/safeExternalActionUrl';
import { applyCanonicalOriginMigration, isHostedCloudMode, probeCanonicalOrigin } from './sync/canonicalOrigin';
import { openExternalUrl } from './runtime/externalUrl';
import { classifyAuthRevocation } from './db/accountSessionGuard';
import { evictOnDemandCacheLru, touchWorkspaceOnDemandCache } from './sync/onDemandCache';
import { purgeExpiredTrash } from './store/trashRetention';
import { waitForShareSync } from './sync/syncForShare';
import { emitWorkspaceDiagnostic } from './sync/workspaceDiagnostic';
import { desktopExit, installWebExitGuard, pendingExitKey } from './sync/appExit';
import type { CanvasTargetId, ExternalFileOrigin, InkDocument, InkSelection, SpatialAnchor, WorkspaceResource, WorkspaceSettings } from './types/ink';
import type { FocusedExportContext, WorkspaceExportContext } from './export/exportEngine';
import { LiquidPillButton, LiquidSurface } from './ui/glass';
import { captureFolderDrop, extractFolderDrop, hashImportContent, type FolderDropExtraction } from './utils/folderDropImport';
import { importWorkspaceFolders, type WorkspaceFolderImportProgress, type WorkspaceFolderImportSummary } from './utils/workspaceFolderImport';
import './workspace.css';
import './styles/mobileTablet.css';
import './components/collaborationTabs.css';

const ExportModal = lazy(() => import('./components/ExportModal').then(({ ExportModal }) => ({ default: ExportModal })));
const SettingsModal = lazy(() => import('./components/SettingsModal').then(({ SettingsModal }) => ({ default: SettingsModal })));
const CloudAuthModal = lazy(() => import('./components/CloudAuthModal').then(({ CloudAuthModal }) => ({ default: CloudAuthModal })));
const SharedWorkspaceView = lazy(() => import('./components/SharedWorkspaceView').then(({ SharedWorkspaceView }) => ({ default: SharedWorkspaceView })));
const cloud = suiteConfig.cloud?.enabled ? suiteConfig.cloud : undefined;
const syncUnavailableMessage = '请先连接云同步';

type SyncConnection = Pick<SyncConfig, 'serverUrl' | 'authToken'>;

export function resolveZoomShortcutAction(
  event: KeyboardEvent,
  settings?: Pick<WorkspaceSettings, 'singleKeyShortcutsEnabled'>,
): 'fit' | 'in' | 'out' | null {
  if (event.altKey || isShortcutBlocked(event)) return null;
  const key = event.key.toLowerCase();
  const modified = event.ctrlKey || event.metaKey;
  if (!['+', '-', '0'].includes(key) && !(modified && key === '=')) return null;
  if (!modified && !allowsSingleKeyShortcuts(settings)) return null;
  if (key === '0') return 'fit';
  return key === '-' ? 'out' : 'in';
}

function matchesSyncConnection(previous: SyncConnection | undefined, current: SyncConnection): boolean {
  return previous?.serverUrl === current.serverUrl && previous.authToken === current.authToken;
}

interface ExportRequest {
  documents: InkDocument[];
  allWorkspaces?: boolean;
  selectedPages?: number[];
  selection?: InkSelection;
  forceZip?: boolean;
  folderName?: string;
  focused?: FocusedExportContext;
  workspace?: WorkspaceExportContext;
}

/** Keeps the shelf cover of a board workspace fresh while it is being edited. */
function BoardCoverSubscription({ board }: { board: InkDocument }) {
  const targetId = resolveBoardCanvasTarget(board);
  const paper = useInkStore((state) => {
    const owner = state.documents.find(({ id }) => id === documentIdForTarget(targetId)) ?? board;
    return targetId.startsWith('pdf-scratch-doc:') ? resolveScratchpadPaper(state, owner) : resolveBoardPaper(state, owner);
  });
  const layers = useInkStore(selectActiveLayers);
  const strokes = useInkStore((state) => state.strokesByTarget[targetId]);
  const notes = useInkStore((state) => state.notesByTarget[targetId]);
  const images = useInkStore((state) => state.imagesByTarget[targetId]);
  const clips = useInkStore((state) => state.clipsByTarget[targetId]);
  const docRefs = useInkStore((state) => state.docRefsByTarget[targetId]);
  const pageFrames = useInkStore((state) => state.pageFramesByTarget[targetId]);
  const current = useRef(board);
  current.current = board;
  const captureRevision = useRef(0);
  const dirty = useRef(false);
  const captureBusy = useRef(false);
  const capture = useCallback(() => {
    const active = current.current;
    if (captureBusy.current) return;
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
    dirty.current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let idle: number | undefined;
    let cancelCapture: (() => void) | undefined;
    const schedule = () => {
      timer = setTimeout(() => {
        dirty.current = false;
        cancelCapture = deferDuringWritingFreeze(`board-cover:${board.id}`, capture);
      }, 5000);
    };
    if ('requestIdleCallback' in window) idle = window.requestIdleCallback(schedule);
    else schedule();
    return () => {
      clearTimeout(timer);
      cancelCapture?.();
      if (idle !== undefined && 'cancelIdleCallback' in window) window.cancelIdleCallback(idle);
    };
  }, [targetId, strokes, notes, images, clips, docRefs, pageFrames, board.id, board.artboard, paper, layers, capture]);
  useEffect(() => () => {
    if (dirty.current && !isWritingFrozen()) capture();
  }, [capture]);
  return null;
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
  const skipped = [skippedNonDocuments ? `${skippedNonDocuments} 个不支持的文件` : '', skippedDuplicates ? `${skippedDuplicates} 份重复资料` : '']
    .filter(Boolean).join('、');
  const notes = [skipped ? `跳过 ${skipped}` : '', failures.length ? `${failures.length} 份导入失败` : ''].filter(Boolean).join('；');
  const result = imported ? `已导入 ${imported} 份资料${groupCount ? `至 ${groupCount} 个文件夹` : ''}`
    : skipped || failures.length ? '未导入新资料' : '文件夹中没有可导入的资料';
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
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) revokeAccountSession(error, { authToken, accountId });
    }).finally(() => {
      if (!controller.signal.aborted) setLookup({ workspaceId, serverUrl, authToken });
    });
    return () => controller.abort();
  }, [workspaceId, ready, serverUrl, authToken, accountId]);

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

function AppWorkspace({ onImport, prepareSource, pptxToast, onDismissPptxToast, filter, navigateLibrary, onJoinCollab, onJoinLink,
  collaborationTabs, switchLoginServer, setSwitchLoginServer, startupError, onRetryStartup }: {
  onImport(file: File, options?: { mode?: PdfImportMode; folderId?: string }): void;
  prepareSource(file: File, quiet?: boolean): Promise<SourceImport | undefined>;
  pptxToast: { kind: 'converting'; name: string; percent: number } | { kind: 'error'; message: string } | null;
  onDismissPptxToast(): void;
  filter: LibraryFilter;
  navigateLibrary(next: LibraryFilter): void;
  onJoinCollab(): void;
  onJoinLink(target: NonNullable<ReturnType<typeof parseInkOsLink>>): void | Promise<void>;
  collaborationTabs: ReactNode;
  switchLoginServer?: string;
  setSwitchLoginServer(serverUrl?: string): void;
  startupError: { message: string; details: string } | null;
  onRetryStartup(): void;
}) {
  const doc = useInkStore((state) => state.documents.find(({ id }) => id === state.activeTabId) ?? null);
  const libraryReady = useInkStore((state) => state.libraryReady);
  const [mobileReader, showDesktop] = useMobileReader();
  const [databaseUpgradeBlocked, setDatabaseUpgradeBlocked] = useState(false);
  const documents = useInkStore((state) => state.documents);
  const settings = useInkStore((state) => state.workspaceSettings);
  const canonicalOriginProbes = useRef(new Set<string>());
  const quotaNotice = useCloudQuotaNotice((state) => state.notice);
  const accessNotice = useCloudAccessNotice((state) => state.notice);
  const [convertingLocal, setConvertingLocal] = useState(false);
  const page = useInkStore((state) => state.pdfCurrentPage);
  const activePdfDocId = useInkStore((state) => state.activePdfDocId);
  const error = useInkStore((state) => state.persistenceError);
  const { setActiveTarget, status, fitCanvas, getActiveTarget, getCanvasCamera, getCanvasCenter, zoomCanvas, getSelection,
    notify, revealSearchResult } = useCanvasInteraction();
  const [modal, setModal] = useState<'settings' | 'about' | 'command' | null>(null);
  const [settingsTab, setSettingsTab] = useState<'sync' | undefined>();
  useEffect(() => {
    const openSyncSettings = () => { setSettingsTab('sync'); setModal('settings'); };
    window.addEventListener('folven-open-sync-settings', openSyncSettings);
    return () => window.removeEventListener('folven-open-sync-settings', openSyncSettings);
  }, []);
  const [docRefSource, setDocRefSource] = useState<InkDocument | null>(null);
  const updater = useDesktopUpdater({ startup: settings.syncEnabled, syncMode: settings.syncMode ?? 'local', serverUrl: settings.serverUrl });
  useEffect(() => {
    const serverUrl = settings.serverUrl.trim();
    if (!libraryReady || !settings.syncEnabled || !serverUrl || !isHostedCloudMode(settings, suiteConfig.cloud?.defaultServerUrl) || canonicalOriginProbes.current.has(serverUrl)) return;
    canonicalOriginProbes.current.add(serverUrl);
    const controller = new AbortController();
    void probeCanonicalOrigin(serverUrl, controller.signal).then((canonicalOrigin) => {
      if (canonicalOrigin) applyCanonicalOriginMigration(canonicalOrigin, {
        syncMode: settings.syncMode,
        currentServerUrl: serverUrl,
        officialServerUrl: suiteConfig.cloud?.defaultServerUrl,
      });
    }).catch(() => undefined);
    return () => controller.abort();
  }, [libraryReady, settings.syncEnabled, settings.serverUrl, settings.syncMode]);
  const [stylusHudOpen, setStylusHudOpen] = useState(false);
  const [pdfFiles, setPdfFiles] = useState<File[]>([]);
  const [pdfMode, setPdfMode] = useState(rememberedPdfMode);
  const [deleteQuickPdf, setDeleteQuickPdf] = useState(false);
  const [folderImportStatus, setFolderImportStatus] = useState<FolderImportStatus | null>(null);
  const folderImportQueue = useRef<Promise<void>>(Promise.resolve());
  const [exportRequest, setExportRequest] = useState<ExportRequest | null>(null);
  const [cloudAuthOpen, setCloudAuthOpen] = useState(() => globalThis.location?.pathname === oidcCallbackPath);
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
  const syncHalted = useRef(false);
  const autoScheduler = useRef<ReturnType<typeof installAutoSync> | null>(null);
  const syncChanged = useRef(false);
  const [syncDisplay] = useState(createSyncDisplay);
  const [initialSyncAttempt, setInitialSyncAttempt] = useState<SyncConnection>();
  const [online, setOnline] = useState(() => navigator.onLine !== false);
  const isInitialCloudHydrating = online && settings.syncEnabled && Boolean(settings.serverUrl.trim())
    && (!cloud || Boolean(settings.authToken)) && !matchesSyncConnection(initialSyncAttempt, settings);
  useEffect(() => {
    const updateOnline = () => setOnline(navigator.onLine !== false);
    window.addEventListener('online', updateOnline);
    window.addEventListener('offline', updateOnline);
    return () => {
      window.removeEventListener('online', updateOnline);
      window.removeEventListener('offline', updateOnline);
    };
  }, []);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      syncRequest.current?.controller.abort();
    };
  }, []);
  const checkedSession = useRef<{ serverUrl: string; authToken: string; accountId?: string } | null>(null);
  const fitDocument = useRef<(() => void) | null>(null);
  const registerFit = useCallback((fit: (() => void) | null) => { fitDocument.current = fit; }, []);
  const docId = doc?.id;
  const downloadState = docId === download?.id ? download?.state : undefined;
  const waitingForContent = Boolean(docId && libraryReady && (downloadState === 'loading' || downloadState === 'failed'));
  useOwnerRoom(docId, libraryReady && doc?.syncState !== 'local-only' && !waitingForContent && settings.syncEnabled && !!settings.serverUrl.trim() && (!cloud || !!settings.authToken),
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
  const visibleWritableTargets = useMemo(() => {
    if (!workspace) return [] as CanvasTargetId[];
    const targets: CanvasTargetId[] = [];
    for (const group of listAllGroups(workspace.dockRoot)) {
      const tab = group.tabs.find(({ id }) => id === group.activeTabId);
      if (!tab || !['canvas', 'pdf', 'docx', 'companion-notes'].includes(tab.kind)) continue;
      const target = resolveDockTabTargetId(tab, workspace, documents, focusedPages);
      if (target) targets.push(target);
    }
    return targets;
  }, [workspace, documents, focusedPages]);
  const lastWritableTarget = useRef<{ docId: string | undefined; targetId?: CanvasTargetId }>({ docId });
  if (lastWritableTarget.current.docId !== docId) lastWritableTarget.current = { docId };
  const writableFocused = Boolean(focusedContext?.targetId && ['canvas', 'pdf', 'docx', 'companion'].includes(focusedContext.kind));
  if (writableFocused && focusedContext?.targetId) lastWritableTarget.current.targetId = focusedContext.targetId;
  const wheelTarget = resolvePenWheelTarget(focusedContext?.kind, focusedContext?.targetId,
    lastWritableTarget.current.targetId, visibleWritableTargets);
  const workspaceHydrated = useInkStore((state) => Boolean(docId && state.hydratedWorkspaceIds.includes(docId)));
  useWorkspaceIndex(libraryReady);

  useEffect(() => {
    if (!libraryReady) return;
    const state = useInkStore.getState();
    void (async () => {
      if (docId) await touchWorkspaceOnDemandCache(docId);
      await evictOnDemandCacheLru({ maxBytes: state.workspaceSettings.onDemandCacheMaxBytes,
        ttlDays: state.workspaceSettings.onDemandCacheTtlDays, activeWorkspaceId: docId });
    })().catch((error: unknown) => notify(`无法维护按需缓存 · ${String(error)}`));
    void purgeExpiredTrash().catch((error: unknown) => notify(`回收站清理待重试 · ${String(error)}`));
  }, [libraryReady, docId, notify]);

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

  const pullOpenWorkspace = useCallback(async (config: SyncConfig, workspaceId: string | null, signal?: AbortSignal) => {
    if (!workspaceId) return;
    if (useInkStore.getState().documents.find(({ id }) => id === workspaceId)?.syncState === 'local-only') return;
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
      if (!required) {
        notify('无法同步当前工作区，仍可使用本地内容');
      }
    }
  }, [notify]);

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
    if (!mounted.current) return Promise.resolve(syncUnavailableMessage);
    if (!manual && syncAttempts.current >= 8) return Promise.resolve(undefined);
    const config = useInkStore.getState().workspaceSettings;
    if (!config.syncEnabled || !config.serverUrl.trim() || (cloud && !config.authToken)) {
      if (config.syncEnabled && !config.serverUrl.trim()) {
        syncDisplay.setSyncStatus('请输入同步服务器地址');
        syncDisplay.setSyncProgress(undefined);
      }
      return Promise.resolve(syncUnavailableMessage);
    }
    const isCurrent = () => {
      const active = useInkStore.getState().workspaceSettings;
      return mounted.current && active.syncEnabled && active.serverUrl === config.serverUrl && active.authToken === config.authToken;
    };
    const inFlight = syncRequest.current;
    if (inFlight) {
      if (inFlight.serverUrl === config.serverUrl && inFlight.authToken === config.authToken) {
        syncDisplay.setSyncStatus(`正在同步 · 复用中 · 已耗时 ${Math.floor((Date.now() - inFlight.startedAt) / 1000)} 秒`);
        return inFlight.promise;
      }
      return inFlight.promise.then(() => isCurrent() ? runSync(manual) : syncUnavailableMessage);
    }
    if (manual) { syncAttempts.current = 0; syncHalted.current = false; autoScheduler.current?.resetHalt(); }
    syncChanged.current = false;
    const controller = new AbortController();
    const startedAt = Date.now();
    const elapsedSeconds = () => Math.floor((Date.now() - startedAt) / 1000);
    const syncTimer = window.setInterval(() => {
      const current = syncRequest.current;
      if (current?.controller === controller && isCurrent()) syncDisplay.tick(elapsedSeconds());
    }, 1000);
    const work = (async () => {
      const state = useInkStore.getState();
      const syncing = new Set<string>();
      let remaining = 0;
      syncDisplay.setSyncStatus('正在同步 · 刷新本地数据');
      let reason: string | undefined;
      let currentStage = 'flush';
      let progress: SyncProgress = { stage: 'flush' };
      let conflictBlocked = false;
      const reportProgress = (event: SyncProgress, failure?: string) => {
        progress = { ...progress, ...event };
        syncDisplay.setSyncProgress({
          ...progress, stageLabel: syncStageLabels[event.stage], reason: failure,
          retries: syncAttempts.current, conflictBlocked, aborted: event.stage === 'aborted', elapsedSeconds: elapsedSeconds(),
        });
      };
      reportProgress(progress);
      const readQueue = async () => {
        const { readAccountSyncOperations } = await import('./sync/workspaceSync');
        return readAccountSyncOperations(useInkStore.getState().workspaceSettings);
      };
      try {
        const queued = await inkDb.syncOps.count();
        if (!isCurrent()) return syncUnavailableMessage;
        if (queued > 20_000 && !hasForeignAccountCache()) {
          await compactPendingSyncOps();
          if (!isCurrent()) return syncUnavailableMessage;
        }
        await Promise.all([state.flushPersistence(), flushLibrary()]);
        if (!isCurrent()) return syncUnavailableMessage;
        if (controller.signal.aborted) throw controller.signal.reason;
        const conflictOps = hasForeignAccountCache() ? (await readQueue()).filter(({ lastConflict }) => lastConflict)
          : await inkDb.syncOps.filter((operation) => Boolean(operation.lastConflict)).toArray();
        if (!isCurrent()) return syncUnavailableMessage;
        conflictBlocked = conflictOps.length > 0;
        if (!manual && conflictBlocked) throw new Error(`有 ${conflictOps.length} 条操作存在 409 冲突，已阻断推送`);
        // 手动重试沿用 v0.2.3 语义：用户主动触发时清除冲突标记后重推；自动退避路径保持阻断。
        if (manual && conflictBlocked) {
          await inkDb.transaction('rw', inkDb.syncOps, async () => {
            for (const operation of conflictOps) {
              if (!isCurrent()) return;
              delete operation.lastConflict;
              await inkDb.syncOps.put(operation);
            }
          });
          if (!isCurrent()) return syncUnavailableMessage;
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
              if (!isCurrent()) return syncUnavailableMessage;
              accountId = typeof account.accountId === 'string' ? account.accountId.trim() : undefined;
              if (!accountId) throw new Error('服务器未返回有效账号');
              if (!isCurrent()) return syncUnavailableMessage;
              if (accountId !== config.accountId) state.setWorkspaceSettings({ accountId });
              applyVerifiedAccount({ ...account, accountId }, config.authToken);
            } catch (problem) {
              if (!(problem instanceof SyncHttpError) || ![404, 405].includes(problem.status)) throw problem;
              accountId = config.accountId;
            }
            if (!isCurrent()) return syncUnavailableMessage;
            checkedSession.current = { serverUrl: config.serverUrl, authToken: config.authToken, accountId };
          }
        }
        const documentIds = hasForeignAccountCache() ? new Set((await readQueue()).map(({ documentId }) => documentId))
          : await inkDb.syncOps.orderBy('documentId').uniqueKeys();
        if (!isCurrent()) return syncUnavailableMessage;
        for (const documentId of documentIds) {
          if (typeof documentId !== 'string') continue;
          const document = useInkStore.getState().documents.find(({ id }) => id === documentId);
          const parent = document?.parentWorkspaceId && useInkStore.getState().documents.find(({ id }) => id === document.parentWorkspaceId);
          if (document?.syncState === 'local-only' || (parent && parent.syncState === 'local-only')) continue;
          if (document && ['cloud-only', 'pinned-offline'].includes(document.syncState)) continue;
          syncing.add(documentId);
        }
        const { syncWorkspace } = await import('./sync/workspaceSync');
        if (!isCurrent()) return syncUnavailableMessage;
        if (syncing.size) useInkStore.setState(({ documents }) => ({ documents: documents.map((item) => syncing.has(item.id)
          ? { ...item, syncState: 'syncing', syncError: undefined } : item) }));
        const syncConfig = { serverUrl: config.serverUrl, authToken: config.authToken, accountId,
          snapshotIntervalMinutes: config.snapshotInterval };
        emitWorkspaceDiagnostic(useInkStore.getState().activeTabId, 'flush');
        const result = await syncWorkspace(syncConfig, async () => {
          if (!isCurrent()) return;
          await refreshLibrary();
          if (!isCurrent()) return;
          await state.refreshContent();
        }, { signal: controller.signal, finishOpenWorkspace: async () => {
          while (isCurrent()) {
            const activeId = useInkStore.getState().activeTabId;
            const generation = openGeneration.current;
            if (!activeId) return;
            controller.signal.throwIfAborted();
            currentStage = 'workspace';
            reportProgress({ stage: 'workspace' });
            syncDisplay.setSyncStatus('正在同步 · 正在下载工作区内容');
            await pullOpenWorkspace(syncConfig, activeId, controller.signal);
            if (!isCurrent()) return;
            if (generation === openGeneration.current && useInkStore.getState().activeTabId === activeId) return;
          }
        }, onProgress: (event) => {
          if (!isCurrent() || event.stage === 'done' || event.stage === 'pending') return;
          if (event.stage === 'push' && event.opsTotal) syncChanged.current = true;
          currentStage = event.stage;
          reportProgress(event);
          syncDisplay.setSyncStatus(`正在同步 · ${formatSyncStage(event)} · 已耗时 ${elapsedSeconds()} 秒`);
        } });
        if (!isCurrent()) return syncUnavailableMessage;
        syncChanged.current ||= result.changed || syncing.size > 0;
      } catch (problem) {
        if (!isCurrent()) return syncUnavailableMessage;
        emitWorkspaceDiagnostic(useInkStore.getState().activeTabId, 'failed', 0, problem);
        currentStage = controller.signal.aborted ? 'aborted' : currentStage;
        if (!controller.signal.aborted && problem instanceof Error && 'stage' in problem) currentStage = String(problem.stage);
        if (problem instanceof Error && (problem.name === 'SyncAbortError' || controller.signal.aborted)) {
          reason = '同步已取消';
        } else {
          reason = problem instanceof Error ? problem.message : String(problem);
        }
        if (reason) {
          const conflictOps = hasForeignAccountCache() ? (await readQueue()).filter(({ lastConflict }) => lastConflict)
            : await inkDb.syncOps.filter((operation) => Boolean(operation.lastConflict)).toArray();
          if (!isCurrent()) return reason;
          const wrappedHttp = problem && typeof problem === 'object' && 'httpError' in problem
            ? (problem as { httpError?: unknown }).httpError : undefined;
          const http = problem instanceof SyncHttpError ? problem : wrappedHttp instanceof SyncHttpError ? wrappedHttp : undefined;
          const nonRetryableBlob = Boolean(problem && typeof problem === 'object' && 'retryable' in problem &&
            (problem as { retryable?: unknown }).retryable === false);
          const retryable = http ? ![402, 403, 409, 426].includes(http.status)
            : !nonRetryableBlob;
          const shouldHalt = [402, 403, 426].includes(http?.status ?? 0) || nonRetryableBlob;
          syncHalted.current = shouldHalt;
          if (shouldHalt) syncAttempts.current = 0;
          else syncAttempts.current++;
          if (http && [402, 403, 426].includes(http.status) && !(http.status === 403 && classifyAuthRevocation(http))) {
            emitCloudAccessNotice({ status: http.status as 402 | 403 | 426, detail: http.detail, actionUrl: http.actionUrl,
              actionLabel: http.actionLabel, workspaceId: useInkStore.getState().activeTabId ?? undefined });
          }
          conflictBlocked = conflictOps.length > 0;
          reportProgress({ stage: reason === '同步已取消' ? 'aborted' : 'failed' }, reason);
          syncDisplay.setSyncDiagnostic([
            `stage: ${currentStage}`,
            `code: ${http ? `http_${http.status}` : problem instanceof Error && 'code' in problem ? String(problem.code) : 'sync_error'}`,
            `elapsedMs: ${problem instanceof Error && 'elapsedMs' in problem ? String((problem as Error & { elapsedMs?: unknown }).elapsedMs) : '未知'}`,
            `requestId: ${http?.clientRequestId ?? (problem instanceof Error && 'requestId' in problem ? String((problem as Error & { requestId?: unknown }).requestId ?? '未知') : '未知')}`,
            `opId 摘要: ${conflictOps.map(({ opId }) => `${opId.slice(0, 8)}…`).slice(0, 10).join(', ') || '无'}`,
            `批次大小: ${conflictOps.length}`,
            `retryable: ${retryable ? 'true' : 'false'}`,
            `次数: ${syncAttempts.current}`,
          ]);
        }
      }
      try {
        if (!reason) {
          await Promise.all([state.flushPersistence(), flushLibrary()]);
          if (!isCurrent()) return syncUnavailableMessage;
          if (syncChanged.current) await refreshLibrary();
        }
        if (!isCurrent()) return reason ?? syncUnavailableMessage;
        const pendingIds = hasForeignAccountCache() ? (await readQueue()).map(({ documentId }) => documentId)
          : await inkDb.syncOps.orderBy('documentId').uniqueKeys();
        const pending = new Set(pendingIds
          .filter((documentId): documentId is string => typeof documentId === 'string'));
        if (!isCurrent()) return reason ?? syncUnavailableMessage;
        await Promise.all([...syncing].filter((id) => {
          const current = useInkStore.getState().documents.find((document) => document.id === id);
          return !current || !['local-only', 'cloud-only', 'pinned-offline'].includes(current.syncState);
        }).map((id) => updateDocument(id, {
          syncState: reason ? 'error' : pending.has(id) ? 'unsynced' : 'synced',
          syncError: reason,
        }, false)));
        if (!isCurrent()) return reason ?? syncUnavailableMessage;
        if (!reason && conflictBlocked) {
          const remainingConflicts = hasForeignAccountCache() ? (await readQueue()).filter(({ lastConflict }) => lastConflict).length
            : await inkDb.syncOps.filter((operation) => Boolean(operation.lastConflict)).count().catch(() => undefined);
          if (!isCurrent()) return syncUnavailableMessage;
          if (remainingConflicts !== undefined) conflictBlocked = remainingConflicts > 0;
        }
        remaining = hasForeignAccountCache() ? (await readQueue()).length : await inkDb.syncOps.count();
        if (!isCurrent()) return reason ?? syncUnavailableMessage;
        syncChanged.current ||= remaining > 0;
      } catch (problem) {
        if (!isCurrent()) return reason ?? syncUnavailableMessage;
        if (reason === undefined) {
          reason = problem instanceof Error ? problem.message : String(problem);
          reportProgress({ stage: 'failed' }, reason);
        }
      }
      if (isCurrent()) {
        if (reason) {
          const error = reason === '同步已取消' ? '同步已取消' : `同步失败 · ${reason}`;
          syncDisplay.setSyncStatus(syncHalted.current ? error : `${error} · 重试次数 ${syncAttempts.current}`);
        } else if (remaining) {
          syncAttempts.current = 0;
          syncDisplay.setSyncStatus(`${remaining} 条更改待上传`);
          reportProgress({ stage: 'pending' });
          emitWorkspaceDiagnostic(useInkStore.getState().activeTabId, 'pending');
        } else {
          syncHalted.current = false;
          clearCloudAccessNotice();
          syncAttempts.current = 0;
          reportProgress({ stage: 'done' });
          emitWorkspaceDiagnostic(useInkStore.getState().activeTabId, 'done');
          const lastSyncedAt = Date.now();
          syncDisplay.setSyncStatus(`上次同步 ${new Date(lastSyncedAt).toLocaleString()}`);
          useTransferStore.getState().markSynced(lastSyncedAt);
          void inkDb.kv.put({ key: 'lastSyncStatus', value: lastSyncedAt }).catch(() => undefined);
          void inkDb.kv.delete(pendingExitKey).catch(() => undefined);
        }
      }
      return reason ?? (isCurrent() ? undefined : syncUnavailableMessage);
    })().finally(() => {
      window.clearInterval(syncTimer);
      syncRequest.current = null;
      if (isCurrent()) setInitialSyncAttempt((previous) => matchesSyncConnection(previous, config)
        ? previous : { serverUrl: config.serverUrl, authToken: config.authToken });
      const current = syncDisplay.store.getState().progress;
      if (!isCurrent() && current?.stage !== 'failed' && current?.stage !== 'aborted') syncDisplay.setSyncProgress();
    });
    syncRequest.current = { serverUrl: config.serverUrl, authToken: config.authToken, promise: work, controller, startedAt };
    return work;
  }, [pullOpenWorkspace]);

  const cancelSync = useCallback(() => syncRequest.current?.controller.abort(), []);
  useEffect(() => {
    syncAttempts.current = 0;
    syncHalted.current = false;
    autoScheduler.current?.resetHalt();
    clearCloudAccessNotice();
  }, [settings.serverUrl, settings.syncEnabled, settings.syncMode]);
  useEffect(() => {
    if (!settings.syncEnabled) {
      setInitialSyncAttempt(undefined);
      cancelSync();
      syncDisplay.setSyncProgress();
      syncDisplay.setSyncStatus('仅本机离线');
    }
  }, [settings.syncEnabled, cancelSync, syncDisplay]);
  const countPendingLogout = useCallback(async () => {
    const { countPendingAccountSyncOps } = await import('./sync/workspaceSync');
    const state = useInkStore.getState();
    const uploads = Object.values(useTransferStore.getState().items)
      .filter(({ direction, status }) => direction === 'upload' && (status === 'active' || status === 'queued')).length;
    return (await countPendingAccountSyncOps(state.workspaceSettings)) + state.pendingAccountEditCount() + uploads;
  }, []);
  const flushPendingLogout = useCallback(async (onProgress: (remaining: number) => void, signal: AbortSignal) => {
    const queue = liveQuery(countPendingLogout).subscribe({ next: onProgress, error: () => undefined });
    const stop = useTransferStore.subscribe(() => { void countPendingLogout().then(onProgress).catch(() => undefined); });
    signal.addEventListener('abort', cancelSync, { once: true });
    try {
      await useInkStore.getState().flushPersistence();
      signal.throwIfAborted();
      const reason = await runSync();
      signal.throwIfAborted();
      if (reason) throw new Error(reason);
      if (hasActiveUploads(useTransferStore.getState().items)) await new Promise<void>((resolve, reject) => {
        const cancel = () => { unsubscribe(); reject(signal.reason); };
        const unsubscribe = useTransferStore.subscribe(({ items }) => {
          if (hasActiveUploads(items)) return;
          signal.removeEventListener('abort', cancel);
          unsubscribe();
          resolve();
        });
        signal.addEventListener('abort', cancel, { once: true });
      });
      const remaining = await countPendingLogout();
      onProgress(remaining);
      if (remaining) throw new Error('仍有未上传的更改，请重试或继续退出。');
    } finally {
      signal.removeEventListener('abort', cancelSync);
      queue.unsubscribe();
      stop();
    }
  }, [cancelSync, countPendingLogout, runSync]);
  const pushOnExit = useCallback(async () => {
    const reason = await runSync();
    if (reason) throw new Error(reason);
  }, [runSync]);

  useEffect(() => {
    if (runtimeAdapter.platform === 'tauri') return;
    return installWebExitGuard(() => {
      if (hasForeignAccountCache()) return;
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
      const current = useInkStore.getState().workspaceSettings;
      if (!current.syncEnabled || !current.serverUrl.trim() || (cloud && !current.authToken)
        || initial.serverUrl !== current.serverUrl || initial.authToken !== current.authToken) throw new Error(syncUnavailableMessage);
    };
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
  }, []);

  useEffect(() => {
    let active = true;
    void inkDb.kv.get('lastSyncStatus').then((row) => {
      const lastSyncedAt = row?.value;
      if (!active || typeof lastSyncedAt !== 'number' || useTransferStore.getState().lastSyncedAt !== null) return;
      useTransferStore.setState({ lastSyncedAt });
      if (syncDisplay.store.getState().status === '尚未同步') syncDisplay.setSyncStatus(`上次同步 ${new Date(lastSyncedAt).toLocaleString()}`);
    }).catch(() => undefined);
    return () => { active = false; };
  }, []);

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
    if (!libraryReady || !settings.syncEnabled || !settings.serverUrl.trim() || (cloud && !settings.authToken)) return;
    const readAccountQueue = async () => {
      const { readAccountSyncOperations } = await import('./sync/workspaceSync');
      return readAccountSyncOperations(settings);
    };
    const scheduler = installAutoSync({
      run: () => runSync(false),
      attempts: () => syncAttempts.current,
      changed: () => syncChanged.current,
      inFlight: () => syncRequest.current !== null,
      shouldRetry: () => !syncHalted.current,
      hasConflicts: async () => hasForeignAccountCache() ? (await readAccountQueue()).some(({ lastConflict }) => lastConflict)
        : (await inkDb.syncOps.filter((operation) => Boolean(operation.lastConflict)).count()) > 0,
    });
    autoScheduler.current = scheduler;
    void inkDb.kv.get(pendingExitKey).then((marker) => {
      if (marker) void scheduler.sync();
    }).catch(() => undefined);
    let previous: Set<string> | undefined;
    const queue = liveQuery(async () => hasForeignAccountCache() ? (await readAccountQueue()).map(({ opId }) => opId)
      : inkDb.syncOps.toCollection().primaryKeys()).subscribe({
      next(keys) {
        syncDisplay.setPendingCount(keys.length);
        const before = previous;
        scheduler.queueChanged(Boolean(before && keys.some((key) => !before.has(key))), keys.length);
        previous = new Set(keys);
      },
      error: () => undefined,
    });
    return () => {
      scheduler.close();
      if (autoScheduler.current === scheduler) autoScheduler.current = null;
      queue.unsubscribe();
      syncDisplay.setPendingCount(0);
    };
  }, [libraryReady, settings.syncEnabled, settings.serverUrl, settings.authToken, settings.accountId, runSync]);

  const showCloudAuth = useCallback(() => { setModal(null); setCloudAuthOpen(true); }, []);
  const shouldShowCloudAuth = libraryReady && (cloudAuthOpen || Boolean(switchLoginServer));
  const closeCloudAuth = () => { setCloudAuthOpen(false); setSwitchLoginServer(undefined); };

  function openBackupExport() {
    navigateLibrary({ kind: 'all' });
    setExportRequest({ allWorkspaces: true, forceZip: true, documents: [] });
  }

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
  const attachFiles = useCallback(async (workspaceId: string, files: File[], groupId: string | null = null,
    origins?: ExternalFileOrigin[]) => {
    const added: WorkspaceResource[] = [];
    const failures: string[] = [];
    for (const [index, file] of files.entries()) {
      try {
        const kind = mediaFileKind(file);
        const source = kind ? { kind, title: file.name, blob: file } as const : await prepareSource(file);
        if (!source) throw new Error('仅支持 PDF、PPTX、PPT、DOCX、视频或图片');
        added.push(await addResourceToWorkspace(workspaceId, { ...source, groupId: groupId ?? undefined,
          ...(origins?.[index] && { externalOrigin: origins[index] }) }));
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
  const attachInitialFiles = useCallback(async (workspaceId: string, files: File[]) => {
    const [first, ...rest] = await attachFiles(workspaceId, files);
    if (!first) return;
    try {
      await openWorkspaceResourceInNextPane(workspaceId, first.id);
      for (const resource of rest) await focusOrOpenDockResource(workspaceId, resource.id);
    } catch {
      notify('无法打开已添加的资料');
    }
  }, [attachFiles, notify]);
  const importWorkspaceResource = useCallback(() => docId ? attachToWorkspace(docId) : undefined, [attachToWorkspace, docId]);
  const attachToActiveWorkspace = useCallback((files: File[], groupId?: string | null, origins?: ExternalFileOrigin[]) =>
    docId ? attachFiles(docId, files, groupId, origins) : Promise.resolve([]), [attachFiles, docId]);
  const importFolders = useCallback((workspaceId: string | undefined, extraction: Promise<FolderDropExtraction>,
    targetGroupId?: string | null, shelfFolderId?: string) => {
    const scanned = extraction.then((value) => ({ value }), (error: unknown) => ({ error }));
    const pending = folderImportQueue.current.then(async () => {
      setFolderImportStatus({ kind: 'scanning' });
      try {
        const result = await scanned;
        if ('error' in result) throw result.error;
        const collab = useCollabStore.getState();
        if (collab.mode === 'guest' && collab.workspaceId === workspaceId) throw new Error('访客无法导入本地资料');
        const batch = result.value;
        if (!batch.items.some(({ file }) => !/\.inkos$/i.test(file.name))) {
          const skipped = batch.skippedNonDocuments + batch.items.length;
          setFolderImportStatus({ kind: 'done', message: skipped
            ? `没有可导入的资料（跳过 ${skipped} 个不支持的文件）` : '文件夹中没有可导入的资料' });
          return;
        }
        const targetId = workspaceId ?? (await createStudyWorkspace(batch.folderNames.length === 1
          ? batch.folderNames[0] : '导入文献', shelfFolderId)).id;
        const summary = await importWorkspaceFolders(targetId, batch, {
          prepareSource: (file) => prepareSource(file, true), targetGroupId,
          onProgress: (progress) => setFolderImportStatus({ kind: 'importing', progress }),
        });
        if (!workspaceId && summary.firstResource) {
          const state = useInkStore.getState();
          const current = state.documents.find(({ id }) => id === targetId);
          if (state.activeTabId === targetId && current && !listAllGroups(resolveStudyWorkspace(current, state.documents).dockRoot)
            .some(({ tabs }) => tabs.some(({ kind }) => kind === 'pdf' || kind === 'docx'))) {
            await focusOrOpenDockResource(targetId, summary.firstResource.id).catch(() => notify('无法打开已导入的资料'));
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
  const importFoldersInActiveWorkspace = useCallback((extraction: Promise<FolderDropExtraction>, targetGroupId?: string | null) =>
    importFolders(docId, extraction, targetGroupId), [docId, importFolders]);
  const importFoldersOnShelf = useCallback((extraction: Promise<FolderDropExtraction>) =>
    importFolders(undefined, extraction, undefined, filter.kind === 'folder' ? filter.value : undefined), [filter, importFolders]);
  const exportPages = useCallback((target: InkDocument, selectedPages: number[]) => setExportRequest({ documents: [target], selectedPages }), []);
  const clipSource = useCallback((id: string, sourcePage: number) => {
    void (async () => {
      let target = useInkStore.getState().documents.find((item) => item.id === id && item.trashedAt === null);
      if (!target && id === 'inkos-sample-v1') {
        target = await addSource('pdf', '素幅示例 PDF', new Blob([Uint8Array.from(generateSamplePdfBytes(12))]), id);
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
    const collaborationPolicy = useInkStore.getState();
    if (collaborationPolicy.isSharedWorkspace && !collaborationPolicy.allowForkExport) {
      notify('房主已关闭另存与导出');
      return;
    }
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
      if (!doc || waitingForContent || modal || exportRequest || event.altKey || isShortcutBlocked(event)) return;
      const key = event.key.toLowerCase();
      const modified = event.ctrlKey || event.metaKey;
      if (modified && key === 'e') {
        event.preventDefault();
        if (!event.repeat) exportActive();
        return;
      }
      const zoomAction = resolveZoomShortcutAction(event, useInkStore.getState().workspaceSettings);
      if (!zoomAction) return;
      event.preventDefault();
      if (zoomAction === 'fit') fitActive();
      else {
        const zoom = activeReader?.readingState.zoom ?? getCanvasCamera(historyTarget)?.zoom ?? canvasZoom;
        setZoom(zoom * (zoomAction === 'out' ? 1 / 1.2 : 1.2));
      }
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  });
  const clipAvailable = workspace?.resources.some(isDocumentResource) ?? false;
  const exitGuard = runtimeAdapter.platform === 'tauri' && <ExitSyncGuardModal {...desktopExit} push={pushOnExit} />;

  const loginDialog = shouldShowCloudAuth && <ModalErrorBoundary label="云端登录" onClose={closeCloudAuth}>
    <Suspense fallback={null}>
      <CloudAuthModal serverUrl={switchLoginServer} onClose={closeCloudAuth} onSuccess={() => {
        const { serverUrl, authToken, accountId } = useInkStore.getState().workspaceSettings;
        checkedSession.current = { serverUrl, authToken, accountId };
        setInitialSyncAttempt(undefined);
        closeCloudAuth();
        const settings = useInkStore.getState().workspaceSettings;
        void prepareAccountCache(settings).then(async () => {
          await initializeLibrary();
          await refreshLibrary();
          await runSync();
        }).catch(() => {
          if (mounted.current && matchesSyncConnection({ serverUrl, authToken }, useInkStore.getState().workspaceSettings)) {
            setInitialSyncAttempt({ serverUrl, authToken });
            notify('无法载入本机账号缓存');
          }
        });
      }} />
    </Suspense>
  </ModalErrorBoundary>;
  const logoutDialog = <><OfflineDetachWizardHost onComplete={() => { setModal(null); showLibrary(); }} /><LogoutConfirmModals onRequestOfflineDetach={requestOfflineDetachWizard} countPending={async () => {
    await flushLibrary();
    return countPendingLogout();
  }} flushPending={flushPendingLogout} onLogout={async (disposition) => {
    const current = useInkStore.getState().workspaceSettings;
    const clearing = signOutAccount(disposition);
    if (current.authToken && current.serverUrl.trim() && navigator.onLine !== false) {
      void createSyncClient(current).logout().catch(() => undefined);
    }
    await clearing;
  }} /></>;
  if (waitingForContent) {
    const failed = downloadState === 'failed';
    return <div className="ink-app" onDragOver={(event) => event.preventDefault()} onDrop={(event) => event.preventDefault()}>
      {exitGuard}
      <main className="ink-launch-overlay folven-window-drag-host">
        <WindowDragRegion />
        <WindowControls className="ink-launch-window-controls" />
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
      <IdbQuotaToast />
    </div>;
  }
  if (libraryReady && mobileReader && doc) return <div className="ink-app">
    {exitGuard}
    {logoutDialog}
    <IdbQuotaToast />
    <MobileReaderCapture key={docId} onDesktop={showDesktop} onAuthExpired={showCloudAuth} />
    {loginDialog}
  </div>;
  return <SyncDisplayContext value={syncDisplay.store}><div className="ink-app" data-handedness={settings.handedness}
    onDragOver={(event) => { if (hasWorkspaceFileDrag(event.dataTransfer)) event.preventDefault(); }} onDrop={drop}>
    {exitGuard}
    {logoutDialog}
    <IdbQuotaToast />
    {quotaNotice && <LiquidSurface tier="control" className="ink-workspace-status" role="alert">
      <span>{quotaNotice.error.code === 'FILE_TOO_LARGE' ? '文件超过云端单文件 500 MB 上限，已保留本地文件。' : '云存储空间已满，已保留本地文件。'}</span>
      {(() => {
        const safeUrl = validateExternalActionUrl(quotaNotice.error.actionUrl, settings.serverUrl);
        return safeUrl && <LiquidPillButton size="sm" variant="prominent" onClick={() => void openExternalUrl(safeUrl)
          .catch(() => notify('无法打开服务端提供的链接'))}>{quotaNotice.error.actionLabel?.trim() || '查看详情'}</LiquidPillButton>;
      })()}
      {quotaNotice.workspaceId && <LiquidPillButton size="sm" disabled={convertingLocal} onClick={() => {
        setConvertingLocal(true);
        void setWorkspaceLocalOnly(quotaNotice.workspaceId!).then(() => {
          useCloudQuotaNotice.getState().dismiss();
          syncDisplay.setSyncProgress(undefined);
          syncDisplay.setSyncStatus('已改存仅本地');
        }).catch((error: unknown) => notify(`无法改存仅本地 · ${String(error)}`)).finally(() => setConvertingLocal(false));
      }}>改存仅本地</LiquidPillButton>}
      <LiquidPillButton size="sm" onClick={() => useCloudQuotaNotice.getState().dismiss()}>关闭</LiquidPillButton>
    </LiquidSurface>}
    {accessNotice && <CloudAccessNoticeBanner notice={accessNotice} serverUrl={settings.serverUrl} busy={convertingLocal}
      onError={notify} onDismiss={() => useCloudAccessNotice.getState().dismiss()} onLocalOnly={() => {
        setConvertingLocal(true);
        const workspaceId = accessNotice.workspaceId ?? (doc && doc.syncState !== 'local-only' ? doc.id : undefined);
        const localize = workspaceId ? setWorkspaceLocalOnly(workspaceId)
          : Promise.resolve(useInkStore.getState().setWorkspaceSettings({ syncEnabled: false, syncMode: 'local' }));
        void localize.then(() => {
          syncHalted.current = true;
          autoScheduler.current?.halt();
          useCloudAccessNotice.getState().dismiss();
          syncDisplay.setSyncProgress(undefined);
          syncDisplay.setSyncStatus('已改存仅本地');
        }).catch((error: unknown) => notify(`无法改存仅本地 · ${String(error)}`)).finally(() => setConvertingLocal(false));
      }} />}    {workspaceHydrated && !waitingForContent && doc?.kind === 'board' && !doc.workspace?.dockRoot && !doc.workspace?.layout &&
      <BoardCoverSubscription key={doc.id} board={doc} />}
    <WorkspaceOcrSubscription targetId={historyTarget} ready={libraryReady && workspaceHydrated} />
    <TopBar document={doc} focusedContext={focusedContext} activeReader={activeReader ?? null}
      collaborationTabs={collaborationTabs}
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
      onSync={() => void runSync()} onCancelSync={cancelSync}
      onSyncForShare={syncForShare}
      onSettings={() => setModal('settings')} onAbout={() => setModal('about')} onExport={exportActive} onCommand={() => setModal('command')}
      onCloudAuth={showCloudAuth} onAttachResource={doc ? () => void attachToWorkspace(doc.id) : undefined} />
    <main className="ink-workspace" onContextMenuCapture={(event) => {
      if (event.target instanceof Element && event.target.closest('[data-spatial-link-badge], [data-dock-tab-id], [data-wheel-slot], [data-folder-context-trigger]')) return;
      suppressBrowserClick(event);
    }} onAuxClickCapture={suppressBrowserClick}>
      {!libraryReady && <div className="ink-launch-overlay folven-window-drag-host">
        <WindowDragRegion />
        <WindowControls className="ink-launch-window-controls" />
        <LiquidSurface tier="lens" bucket="lg-refract-orb" className="ink-launch-crest">
          <InkMark size={38} />
        </LiquidSurface>
        <h1 className="ink-launch-title">素幅 · Folven Canvas</h1>
        {startupError ? (
          <ErrorRecoveryCard
            variant="startup"
            title="本地工作区加载失败"
            description="无法读取本地书架与文档数据，您的本地文件不会被清除。请检查浏览器存储权限或磁盘空间后重试。"
            details={startupError.details}
            primaryAction={{ label: '重试加载', onClick: onRetryStartup }}
            showCopyButton
          />
        ) : (
          <>
            <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="ink-launch-stage" role="status">
              <span className={`ink-loading-dot${databaseUpgradeBlocked ? ' is-amber' : ' is-pulsing'}`} aria-hidden="true" />
              <div>
                {databaseUpgradeBlocked ? '正在等待其他素幅标签页关闭以完成本地库升级…' : '正在载入书架与本地工作区…'}
                {databaseUpgradeBlocked && <p>关闭其他已打开的素幅标签页后，这里会自动继续。</p>}
              </div>
            </LiquidSurface>
            <span className="ink-launch-progress-track" aria-hidden="true"><span className="ink-launch-progress-fill" /></span>
          </>
        )}
      </div>}
      {libraryReady && !doc && <LibraryView filter={filter} onFilter={navigateLibrary} onOpen={open}
        isInitialCloudHydrating={isInitialCloudHydrating}
        onJoinCollab={onJoinCollab} onOpenSharedWorkspace={(workspaceId, serverUrl, token) => { void onJoinLink(token ? { kind: 'share', token, serverUrl } : { kind: 'workspace', workspaceId, serverUrl }); }}
        onResetPdfMode={pdfMode ? () => rememberPdfMode() : undefined}
        onExport={(documents, folderName) => setExportRequest({ documents, forceZip: Boolean(folderName), folderName })} onSync={() => void runSync()}
        onExportAll={openBackupExport}
        onSettings={() => setModal('settings')} onAbout={() => setModal('about')} onCommand={() => setModal('command')}
        onCloudAuth={showCloudAuth} onCancelSync={cancelSync}
        onAttach={(id) => void attachToWorkspace(id)} onAttachFiles={attachFromShelf} onAttachInitialFiles={attachInitialFiles}
        onAttachFolders={importFolders} onImportFolders={importFoldersOnShelf} />}
      {doc && <StudyWorkspaceView key={doc.id} doc={doc} documents={documents} onImport={importWorkspaceResource} onAttachFiles={attachToActiveWorkspace}
        onImportFolders={importFoldersInActiveWorkspace} enablePopout incomingNavigation={incomingNavigation}
        onClipSource={clipSource} registerFit={registerFit} onAuthExpired={showCloudAuth}
        onExportPages={exportPages} onCanvasZoom={setCanvasZoom}
        pptxToast={pptxToast} onDismissPptxToast={onDismissPptxToast} />}
      {doc && wheelTarget && <FloatingPenBox historyTarget={wheelTarget} clipAvailable={clipAvailable} />}
      {stylusHudOpen && <StylusHud />}
      {(status || (error && (libraryReady || !startupError))) && <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="ink-workspace-status" role="status">
        {status || `无法保存工作区 · ${error}`}
      </LiquidSurface>}
    </main>
    {updater.available && updater.showBanner && !modal && !shouldShowCloudAuth && !exportRequest &&
      <VersionUpdateBanner updater={updater} onDismiss={updater.dismissBanner} />}
    {(folderImportStatus || (!doc && pptxToast)) && <div className="ink-workspace-activity">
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
    {!shouldShowCloudAuth && modal === 'settings' && <ModalErrorBoundary label="设置窗口" onClose={() => { setModal(null); setSettingsTab(undefined); }}>
      <Suspense fallback={
        <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="ink-workspace-status" role="status">正在加载设置…</LiquidSurface>
      }>
        <SettingsModal initialTab={settingsTab} onClose={() => { setModal(null); setSettingsTab(undefined); }} onSync={() => void runSync()} onAbout={() => setModal('about')}
          onBackupExport={openBackupExport}
          externalDriveWorkspace={docId ? { workspaceId: docId, onAttachFiles: attachToActiveWorkspace, onMounted: (resource) => {
            void focusOrOpenDockResource(docId, resource.id).catch(() => notify('无法打开已添加的云盘资料'));
          } } : undefined}
          stylusHudOpen={stylusHudOpen} onToggleStylusHud={() => setStylusHudOpen((open) => !open)} onCloudAuth={(serverUrl) => {
            if (serverUrl) setSwitchLoginServer(serverUrl);
            else showCloudAuth();
          }} updater={updater} />
      </Suspense>
    </ModalErrorBoundary>}
    {modal === 'about' && <AboutModal onClose={() => setModal(null)} updater={updater} />}
    {modal === 'command' && <CommandPalette activePdf={activeReader?.kind === 'pdf' ? activeReader : undefined} onClose={() => setModal(null)}
      onFilter={navigateLibrary} onJump={jumpToSearchResult} onInsertDocRef={insertDocRef} actions={[
      { label: '新建工作区', keywords: 'new board 白板 canvas', run: () => void addBoard().catch(() => notify('无法新建工作区')) },
      { label: '打开 PDF / DOCX / .inkos', keywords: 'open import', run: open },
      { label: '书架', keywords: 'library home', run: showLibrary },
      { label: '加入协作 / 打开链接', keywords: 'join collab link share 协作 房间 打开链接 inkos', run: onJoinCollab },
      ...(doc ? [{ label: '新建块文档', keywords: 'new blockdoc notion', run: newBlockDocument }] : []),
      ...(doc ? [{ label: '导出', keywords: 'export', run: exportActive }] : []),
      { label: '设置', keywords: 'settings', run: () => setModal('settings') },
      { label: '切换禅模式', keywords: 'zen', run: () => useInkStore.getState().toggleZenMode() },
    ]} />}
    {docRefSource && <DocRefDestinationDialog source={docRefSource} onClose={() => setDocRefSource(null)} />}
    {exportRequest && <ModalErrorBoundary label="导出工具" onClose={() => setExportRequest(null)}>
      <Suspense fallback={
        <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="ink-workspace-status" role="status">正在加载导出工具…</LiquidSurface>
      }>
        <ExportModal {...exportRequest} documents={exportRequest.allWorkspaces
          ? documents.filter((document) => isTopLevelWorkspace(document) && document.trashedAt === null)
          : exportRequest.documents} onClose={() => setExportRequest(null)} />
      </Suspense>
    </ModalErrorBoundary>}
  </div></SyncDisplayContext>;
}

export function App({ pathname = typeof window === 'undefined' ? '' : window.location.pathname }: { pathname?: string } = {}) {
  // Keep the destination across the account guard's sign-out screen.
  const [switchLoginServer, setSwitchLoginServer] = useState<string>();
  const route = parsePathname(pathname);
  if (route.kind === 'share') return <><PublicShare token={route.token} /><WorkspaceExpandOverlay /></>;
  const popout = typeof window !== 'undefined' ? parsePopoutParams(window.location.search) : null;
  return <>
    <AccountSessionBoundary>{popout ? <PopoutWindowView params={popout} /> : <PersonalApp initialPathname={pathname}
      switchLoginServer={switchLoginServer} setSwitchLoginServer={setSwitchLoginServer} />}</AccountSessionBoundary>
    <WorkspaceExpandOverlay />
  </>;
}

function PublicShare({ token }: { token: string }) {
  const { t } = useI18n();
  useAppTheme();
  return <SharedViewErrorBoundary resetKey={token}>
    <Suspense fallback={<p role="status">{t('app.loadingCollab')}</p>}>
      <SharedWorkspaceView token={token}
        onOpenWorkspace={(workspaceId) => window.location.assign(routeToPathname({ kind: 'workspace', workspaceId }))} />
      <IdbQuotaToast />
    </Suspense>
  </SharedViewErrorBoundary>;
}

function IdbQuotaToast() {
  const { t } = useI18n();
  const message = useIdbQuotaNotice((state) => state.message);
  return message ? <LiquidSurface tier="control" className="ink-workspace-status" role="status">
    <span>{message}</span><LiquidPillButton size="sm" onClick={useIdbQuotaNotice.getState().dismiss}>{t('app.close')}</LiquidPillButton>
  </LiquidSurface> : null;
}

function AccountSessionBoundary({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  useAppTheme();
  const guard = useSyncExternalStore(subscribeAccountGuard, getAccountGuardState, getAccountGuardState);
  const [started, setStarted] = useState(() => !accountSessionGuardNeedsRestore());
  const [login, setLogin] = useState(() => globalThis.location?.pathname === oidcCallbackPath);
  const [problem, setProblem] = useState('');
  useLayoutEffect(() => {
    let active = true;
    const unsubscribe = installAccountSessionGuard();
    const stopErrors = subscribeAuthenticatedSyncError((error, config) => { revokeAccountSession(error, config); });
    const unregisterSync = registerAccountDisconnector(async () => {
      const { abortAccountWorkspaceSync } = await import('./sync/workspaceSync');
      await abortAccountWorkspaceSync();
    });
    void restoreAccountSessionGuard().catch(() => {
      if (active) setProblem(translate('app.clearCacheError'));
    }).finally(() => { if (active) setStarted(true); });
    return () => { active = false; unsubscribe(); stopErrors(); unregisterSync(); };
  }, []);

  const gateActive = guard === 'revoked' || Boolean(problem) || !started || guard === 'signing-out';
  useEffect(() => {
    if (!gateActive || runtimeAdapter.platform !== 'tauri') return;
    let active = true;
    let cleanup: (() => void) | undefined;
    void desktopExit.listen(() => {
      void desktopExit.exit().catch(() => undefined);
    }).then((unlisten) => {
      if (active) cleanup = unlisten;
      else unlisten();
    }).catch(() => undefined);
    return () => {
      active = false;
      cleanup?.();
    };
  }, [gateActive]);

  const showLogin = () => {
    void restoreAccountSessionGuard().then(() => { setProblem(''); setLogin(true); })
      .catch(() => setProblem(translate('app.clearCacheError')));
  };
  const [revokedServerUrl, setRevokedServerUrl] = useState<string>('');
  useEffect(() => {
    if (guard !== 'revoked') return;
    let active = true;
    const fromStore = useInkStore.getState().workspaceSettings.serverUrl?.trim();
    if (fromStore) { setRevokedServerUrl(fromStore); return; }
    void personalInkDb.kv.get('settings').then((row) => {
      if (!active) return;
      const saved = (row?.value as { workspaceSettings?: { serverUrl?: string } } | undefined)?.workspaceSettings?.serverUrl?.trim();
      const cached = (() => { try { return window.localStorage.getItem('inkos-last-server-url')?.trim(); } catch { return undefined; } })();
      setRevokedServerUrl(saved || cached || '');
    }).catch(() => undefined);
    return () => { active = false; };
  }, [guard]);
  const useLocalMode = () => {
    setLogin(false);
    setProblem('');
    void exitRevokedGateToLocal().catch(() => setProblem('无法切换回本机模式，请重试。'));
  };
  const quitApp = runtimeAdapter.platform === 'tauri'
    ? () => { void desktopExit.exit().catch(() => undefined); }
    : undefined;
  if (guard === 'revoked' || problem) return <>
    <SessionRevokedGate onLogin={showLogin} onUseLocal={useLocalMode} onQuit={quitApp} />
    {problem && <p className="ink-workspace-status" role="alert">{problem}</p>}
    {started && login && !problem && <ModalErrorBoundary label="云端登录" onClose={() => setLogin(false)}>
      <Suspense fallback={null}>
        <CloudAuthModal serverUrl={revokedServerUrl || undefined} onClose={() => setLogin(false)} onSuccess={() => { setLogin(false); finishAccountLogin(); }} />
      </Suspense>
    </ModalErrorBoundary>}
  </>;
  if (!started || guard === 'signing-out') return <main className="ink-launch-overlay folven-window-drag-host" role="status">
    <WindowDragRegion />
    <WindowControls className="ink-launch-window-controls" />
    {guard === 'signing-out' ? t('app.signingOut') : t('app.loadingWorkspace')}
  </main>;
  return children;
}

type BackupImportRequest = { files: File[]; db: typeof inkDb; generation: number; account?: string };

function isCurrentBackupImport(request: BackupImportRequest): boolean {
  return request.db === inkDb && request.generation === accountSessionGeneration() &&
    request.account === (inkDb === personalInkDb ? authenticatedAccountId(useInkStore.getState().workspaceSettings) : undefined);
}

function PersonalApp({ initialPathname, switchLoginServer, setSwitchLoginServer }: {
  initialPathname: string;
  switchLoginServer?: string;
  setSwitchLoginServer(serverUrl?: string): void;
}) {
  const { t } = useI18n();
  const navigation = useAppNavigation(initialPathname);
  const [joinOpen, setJoinOpen] = useState(false);
  const serverUrl = useInkStore((state) => state.workspaceSettings.serverUrl);
  const authToken = useInkStore((state) => state.workspaceSettings.authToken);
  const account = useInkStore((state) => authenticatedAccountId(state.workspaceSettings));
  const syncEnabled = useInkStore((state) => state.workspaceSettings.syncEnabled);
  useSuiteProfile(suiteConfig, syncEnabled ? authToken || undefined : undefined);
  useEffect(() => {
    const trimmedServer = serverUrl.trim();
    const trimmedToken = authToken.trim();
    if (!syncEnabled || !trimmedServer || !trimmedToken) {
      useI18nStore.getState().selectScope(null);
      return;
    }
    const client = createSyncClient({ serverUrl: trimmedServer, authToken: trimmedToken }, { notifyQuota: false, reportAuthErrors: false });
    const scope = account?.trim() || trimmedServer;
    return startLanguageSync(client, scope);
  }, [syncEnabled, serverUrl, authToken, account]);
  useEffect(installGlobalWheelRouter, []);
  useEffect(subscribeMainPopoutLifecycle, []);
  useEffect(subscribeMultiWindowPersistence, []);
  const [startupError, setStartupError] = useState<{ message: string; details: string } | null>(null);
  const [startupAttempt, setStartupAttempt] = useState(0);
  const retryStartup = useCallback(() => {
    setStartupError(null);
    useInkStore.setState({ persistenceError: null });
    setStartupAttempt((attempt) => attempt + 1);
  }, []);
  useEffect(() => {
    let cancelled = false;
    setStartupError(null);
    void initializeLibrary().catch((error: unknown) => {
      if (cancelled) return;
      const message = error instanceof Error ? error.message : String(error);
      useInkStore.setState({ persistenceError: message });
      setStartupError({ message, details: formatErrorDetails(error) });
    });
    return () => { cancelled = true; };
  }, [authToken, account, startupAttempt]);
  useEffect(() => {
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
  const [backupImport, setBackupImport] = useState<BackupImportRequest | null>(null);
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
  const importBackups = useCallback(async (request: BackupImportRequest, syncIntent?: BackupSyncIntent) => {
    for (const file of request.files) {
      if (!isCurrentBackupImport(request)) return;
      try {
        const { readInkOSPackage } = await import('./export/backupFormat');
        const backup = await readInkOSPackage(file);
        if (!isCurrentBackupImport(request)) return;
        const imported = await restoreWorkspacePackage(backup, { syncIntent });
        if (isCurrentBackupImport(request)) openTab(imported.id);
      } catch (error) {
        if (isCurrentBackupImport(request)) setImportError(translate('app.importFailed', { name: file.name, reason: error instanceof Error ? error.message : String(error) }));
      }
    }
  }, []);
  const importFile = useCallback((file: File, options?: { mode?: PdfImportMode; folderId?: string }) => {
    setImportError('');
    setPptxToast((toast) => toast?.kind === 'error' ? null : toast);
    const generation = accountSessionGeneration();
    if (/\.inkos$/i.test(file.name)) {
      const request: BackupImportRequest = { files: [file], db: inkDb, generation,
        account: inkDb === personalInkDb ? authenticatedAccountId(useInkStore.getState().workspaceSettings) : undefined };
      if (request.account) {
        setBackupImport((previous) => previous && isCurrentBackupImport(previous)
          ? { ...request, files: [...previous.files, file] } : request);
      } else void importBackups(request);
      return;
    }
    void (async () => {
      const state = useInkStore.getState();
      const activeDoc = state.documents.find(({ id }) => id === state.activeTabId);
      const source = await prepareSource(file);
      if (!source || generation !== accountSessionGeneration()) return;
      if (!options && source.sourceType === 'pptx' && activeDoc && isTopLevelWorkspace(activeDoc)) await addResourceToWorkspace(activeDoc.id, source);
      else await addSource(source.kind, source.title, source.blob, undefined, source.sourceType, source.originalSourceSha256, options);
    })().catch((error: unknown) => {
      const message = translate('app.importFailed', { name: file.name, reason: error instanceof Error ? error.message : String(error) });
      if (/\.pptx?$/i.test(file.name) && !useInkStore.getState().activeTabId) setPptxToast({ kind: 'error', message });
      else setImportError(message);
    });
  }, [importBackups, prepareSource]);
  const activeBackupImport = backupImport && isCurrentBackupImport(backupImport) ? backupImport : null;
  const chooseBackupSync = (syncIntent: BackupSyncIntent) => {
    setBackupImport(null);
    if (activeBackupImport) void importBackups(activeBackupImport, syncIntent);
  };
  const collaborationTabs = <div className="ink-collab-tabs" role="tablist" aria-label={t('app.collabTabsAria')}>
    {navigation.tabs.map((tab) => <div key={tab.id} className={`ink-collab-tab${navigation.activeShare?.id === tab.id ? ' is-active' : ''}`}>
      <button type="button" role="tab" aria-selected={navigation.activeShare?.id === tab.id}
        onClick={() => { void navigation.navigate({ kind: 'share', token: tab.token }, { serverUrl: tab.serverUrl }); }}>{t('app.collabTab', { token: tab.token })}</button>
      <button type="button" aria-label={t('app.closeCollab', { token: tab.token })} onClick={() => { void navigation.closeShare(tab.id); }}><X size={13} /></button>
    </div>)}
  </div>;
  return <CanvasInteractionProvider onOpenPdf={importFile}>
    {navigation.activeShare || navigation.switching ? <div className="ink-collab-shell">
      <LiquidSurface tier="control" className="ink-collab-shell-bar folven-window-drag-host">
        <WindowDragRegion />
        <WindowControls className="ink-collab-window-controls" />
        <LiquidPillButton size="sm" onClick={() => navigation.navigateLibrary({ kind: 'all' })}>{t('app.library')}</LiquidPillButton>
        {navigation.localTabs.map((tab) => <LiquidPillButton size="sm" key={tab.id}
          onClick={() => { void navigation.navigate({ kind: 'workspace', workspaceId: tab.id }); }}>{tab.title}</LiquidPillButton>)}
        {collaborationTabs}
        <LiquidPillButton size="sm" onClick={() => setJoinOpen(true)}>{t('app.joinCollab')}</LiquidPillButton>
      </LiquidSurface>
      <div className="ink-collab-shell-content">
        {navigation.activeShare && <SharedViewErrorBoundary resetKey={navigation.activeShare.id}
          onClose={() => { void navigation.closeShare(navigation.activeShare!.id); }}>
          <Suspense fallback={<p role="status">{t('app.loadingCollab')}</p>}>
            <SharedWorkspaceView key={navigation.activeShare.id} token={navigation.activeShare.token} serverUrl={navigation.activeShare.serverUrl} embedded
              onOpenWorkspace={(workspaceId) => { void navigation.navigate({ kind: 'workspace', workspaceId }); }} />
          </Suspense>
        </SharedViewErrorBoundary>}
      </div>
    </div> : <AppWorkspace onImport={importFile} prepareSource={prepareSource} pptxToast={pptxToast} onDismissPptxToast={dismissPptxToast}
      filter={navigation.filter} navigateLibrary={navigation.navigateLibrary} onJoinCollab={() => setJoinOpen(true)}
      onJoinLink={navigation.join} collaborationTabs={collaborationTabs}
      switchLoginServer={switchLoginServer} setSwitchLoginServer={setSwitchLoginServer}
      startupError={startupError} onRetryStartup={retryStartup} />}
    {joinOpen && <JoinCollabModal onClose={() => setJoinOpen(false)} onJoin={navigation.join} />}
    {activeBackupImport && <Dialog title={t('app.backupImport.title')} className="ink-compact-dialog" onClose={() => setBackupImport(null)}
      subtitle={<div className="truncate">{activeBackupImport.files.length === 1 ? activeBackupImport.files[0].name : t('app.backupImport.count', { count: activeBackupImport.files.length })}</div>}>
      <div className="flex flex-wrap justify-end gap-2 p-5">
        <LiquidPillButton variant="ghost" onClick={() => setBackupImport(null)}>{t('app.cancel')}</LiquidPillButton>
        <LiquidPillButton onClick={() => chooseBackupSync('local')}>{t('app.backupImport.localOnly')}</LiquidPillButton>
        <LiquidPillButton variant="prominent" autoFocus onClick={() => chooseBackupSync('cloud')}>{t('app.backupImport.syncToAccount')}</LiquidPillButton>
      </div>
    </Dialog>}
    {navigation.issue && <LiquidSurface tier="control" className="ink-workspace-status" role="alert">
      <span>{navigation.issue}</span><LiquidPillButton size="sm" onClick={navigation.dismissIssue}>{t('app.close')}</LiquidPillButton>
    </LiquidSurface>}
    {importError && <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="ink-workspace-status" role="alert">
      <button type="button" onClick={() => setImportError('')}>
        {importError}<X size={14} strokeWidth={1.5} aria-hidden="true" />
      </button>
    </LiquidSurface>}
  </CanvasInteractionProvider>;
}
