import { ArrowDownLeft, ChevronDown, FileText, FileType2, Film, Globe, Image, NotebookPen, Pencil, type LucideIcon } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CanvasInteractionProvider, useCanvasInteraction } from '../canvas/canvasInteraction';
import { installGlobalWheelRouter } from '../canvas/wheelRouter';
import { useAppTheme } from '../config/suiteConfig';
import { listPdfPages } from '../pdf/pdfPageOrder';
import { restoreHandwritingFont } from '../runtime/handwritingFont';
import { buildPopoutUrl, closeCurrentPopoutWindow, focusMainWindow, onPopoutCloseRequested, type PopoutParams } from '../runtime/windowManager';
import { findTabLocation, type DockTab } from '../store/dockLayout';
import { initializeLibrary } from '../store/library';
import { checkpointPopoutInk, configurePopoutInkCheckpoint, subscribeMultiWindowPersistence, useInkStore } from '../store/useInkStore';
import {
  DEFAULT_GLOBAL_CANVAS_TITLE, dockTabForResource, resourceForDockTab, resolveCanvasTargetId, resolveDockTabTargetId,
  resolveStudyWorkspace, workspaceHasPdf,
} from '../store/workspaceModel';
import { multiWindowSync, type MainDockGroup } from '../sync/multiWindowSync';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { CompanionNotesHeader } from './CompanionScratchpad';
import { FloatingPenBox } from './FloatingPenBox';
import { WindowControls, WindowDragRegion } from './WindowControls';
import { StudyWorkspaceView } from './StudyWorkspaceView';
import './popoutWindow.css';

const tabIcons: Record<DockTab['kind'], LucideIcon> = {
  blockdoc: FileText, pdf: FileText, docx: FileType2, 'companion-notes': NotebookPen, canvas: Pencil, video: Film, image: Image, web: Globe,
};
const tabLabels: Record<DockTab['kind'], string> = {
  blockdoc: '???', pdf: 'PDF', docx: 'DOCX', 'companion-notes': '随页笔记', canvas: DEFAULT_GLOBAL_CANVAS_TITLE, video: '视频', image: '图片', web: '网页',
};
const ignore = () => undefined;

export function PopoutWindowView({ params }: { params: PopoutParams }) {
  useAppTheme();
  useEffect(installGlobalWheelRouter, []);
  useEffect(subscribeMultiWindowPersistence, []);
  useEffect(() => configurePopoutInkCheckpoint(params.winId), [params.winId]);
  useEffect(() => {
    void initializeLibrary().catch((error: unknown) => useInkStore.setState({ persistenceError: String(error) }));
    void restoreHandwritingFont().catch(ignore);
  }, []);
  return <CanvasInteractionProvider onOpenPdf={ignore}><PopoutContent params={params} /></CanvasInteractionProvider>;
}

function PopoutContent({ params }: { params: PopoutParams }) {
  const { workspaceId, tabId, winId } = params;
  const documents = useInkStore((state) => state.documents);
  const ready = useInkStore((state) => state.libraryReady);
  const error = useInkStore((state) => state.persistenceError);
  const { activeTarget, status, notify } = useCanvasInteraction();
  useEffect(() => {
    const state = useInkStore.getState();
    const unpin = state.pinWorkspace(workspaceId);
    let active = true;
    void state.hydrateWorkspace(workspaceId).catch((error: unknown) => {
      if (active) useInkStore.setState({ persistenceError: String(error) });
    });
    void (async () => {
      const { syncEnabled, serverUrl, authToken, accountId } = useInkStore.getState().workspaceSettings;
      if (!active || !syncEnabled || !serverUrl.trim()) return;
      try {
        const { ensureWorkspaceSynced } = await import('../sync/workspaceSync');
        if (active) {
          const current = useInkStore.getState();
          const root = current.documents.find(({ id }) => id === workspaceId);
          const workspace = root && resolveStudyWorkspace(root, current.documents);
          const location = workspace && findTabLocation(workspace.dockRoot, tabId);
          const tab = params.tab ?? location?.tab;
          const focusTargetId = (workspace && tab && resolveDockTabTargetId(tab, workspace, current.documents))
            || `board:${workspaceId}`;
          await ensureWorkspaceSynced({ serverUrl, authToken, accountId }, workspaceId, { focusTargetId });
        }
      } catch {
        if (active) notify('无法同步当前工作区，仍可使用本地内容');
      }
    })();
    return () => { active = false; unpin(); };
  }, [notify, params.tab, tabId, workspaceId]);
  const doc = documents.find(({ id }) => id === workspaceId);
  const config = useMemo(() => doc && resolveStudyWorkspace(doc, documents), [doc, documents]);
  const [editedTab, setEditedTab] = useState<DockTab>();
  const [groups, setGroups] = useState<MainDockGroup[]>([]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const returnedRef = useRef(false);
  const returningRef = useRef(false);
  const menuRef = useRef<HTMLDetailsElement>(null);
  const location = config && findTabLocation(config.dockRoot, tabId);
  let tab = editedTab ?? params.tab ?? location?.tab;
  if (config && tab?.kind === 'companion-notes' && tab.scope === 'doc') {
    const targetId = `pdf-scratch-doc:${tab.docId ?? workspaceId}`;
    const canvas = config.resources.find((resource) => resolveCanvasTargetId(resource) === targetId)
      ?? config.resources.find(({ kind, id }) => kind === 'canvas' && (id === `canvas:${workspaceId}` || id === workspaceId))
      ?? config.resources.find(({ kind }) => kind === 'canvas');
    if (canvas) tab = { ...dockTabForResource(canvas, config), id: tab.id };
  }
  const sourceGroupId = params.sourceGroupId ?? location?.group.id;
  const lifecycle = useRef({ tab, sourceGroupId });
  lifecycle.current = { tab, sourceGroupId };

  const completeReturn = useCallback(async (mode: 'merge' | 'close', targetGroupId?: string | null) => {
    if (returningRef.current) return;
    returningRef.current = true;
    setBusy(true);
    try {
      if (!returnedRef.current) {
        await useInkStore.getState().flushPersistence();
        const current = lifecycle.current;
        if (current.tab) {
          if (mode === 'merge') {
            multiWindowSync.publish({ type: 'tab-merge-back', workspaceId, winId, tab: current.tab,
              sourceGroupId: current.sourceGroupId, targetGroupId });
          } else {
            multiWindowSync.publish({ type: 'popout-closed', workspaceId, winId, tab: current.tab, sourceGroupId: current.sourceGroupId });
          }
          returnedRef.current = true;
        }
      }
      if (mode === 'merge') await focusMainWindow().catch(ignore);
      await closeCurrentPopoutWindow();
    } catch {
      notify('无法保存并关闭独立窗口，请重试');
    } finally {
      returningRef.current = false;
      setBusy(false);
    }
  }, [notify, winId, workspaceId]);

  useEffect(() => {
    const announceClose = () => {
      const current = lifecycle.current;
      if (returnedRef.current || !current.tab) return;
      returnedRef.current = true;
      checkpointPopoutInk();
      void useInkStore.getState().flushPersistence().catch(ignore);
      multiWindowSync.publish({ type: 'popout-closed', workspaceId, winId, tab: current.tab, sourceGroupId: current.sourceGroupId });
    };
    const persistHidden = () => {
      if (document.visibilityState === 'hidden') void useInkStore.getState().flushPersistence().catch(ignore);
    };
    window.addEventListener('beforeunload', announceClose);
    window.addEventListener('pagehide', announceClose);
    document.addEventListener('visibilitychange', persistHidden);
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    void onPopoutCloseRequested(() => completeReturn('close')).then((unlisten) => {
      if (disposed) unlisten();
      else unsubscribe = unlisten;
    }).catch(ignore);
    return () => {
      disposed = true;
      unsubscribe?.();
      window.removeEventListener('beforeunload', announceClose);
      window.removeEventListener('pagehide', announceClose);
      document.removeEventListener('visibilitychange', persistHidden);
    };
  }, [completeReturn, winId, workspaceId]);

  const requestGroups = useCallback(() => {
    multiWindowSync.publish({ type: 'request-main-groups', workspaceId, winId });
  }, [workspaceId, winId]);
  useEffect(() => {
    const unsubscribe = multiWindowSync.subscribe((message) => {
      if (message.workspaceId !== workspaceId) return;
      if (message.type === 'main-groups-snapshot' && (!message.targetWinId || message.targetWinId === winId)) setGroups(message.groups);
      if (message.type === 'recall-popout' && message.winId === winId) void completeReturn('merge', message.targetGroupId);
      if (message.type === 'companion-pin-sync' && message.tabId === tabId && lifecycle.current.tab?.kind === 'companion-notes') {
        setEditedTab({ ...lifecycle.current.tab, scope: 'page', followMode: message.followMode,
          pinnedPage: message.pinnedPage ?? undefined, pinnedPageNumber: undefined });
      }
    });
    requestGroups();
    return unsubscribe;
  }, [completeReturn, requestGroups, tabId, winId, workspaceId]);
  useEffect(() => {
    if (!ready) return;
    requestGroups();
    const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    const { tab: currentTab } = lifecycle.current;
    if (navigation?.type === 'reload' && currentTab && params.sourceGroupId) {
      multiWindowSync.publish({ type: 'tab-popped-out', workspaceId, winId, tab: currentTab, sourceGroupId: params.sourceGroupId });
    }
  }, [params.sourceGroupId, params.tab, ready, requestGroups, winId, workspaceId]);

  const title = tab && (tab.kind === 'companion-notes' ? tabLabels[tab.kind] :
    (config && resourceForDockTab(tab, config)?.label) ?? tab.title ?? tabLabels[tab.kind]);
  useEffect(() => {
    if (title) document.title = title + ' · 素幅';
  }, [title]);

  const editCompanion = (next: DockTab) => {
    lifecycle.current.tab = next;
    setEditedTab(next);
    window.history.replaceState(window.history.state, '', buildPopoutUrl({ ...params, tab: next, sourceGroupId }));
  };
  return <main className="ink-app ink-popout folven-window-drag-host">
    <WindowDragRegion />
    <WindowControls className="ink-popout-window-controls" />
    {doc && tab && config ? <>
      <StudyWorkspaceView doc={doc} documents={documents} popout={{ winId, tab, renderHeader: (page, toolbar) => {
        const reader = documents.find(({ id }) => id === tab.docId);
        const ordered = reader?.kind === 'pdf' ? listPdfPages(reader.pageCount, reader.virtualPages, reader.hiddenPages) : [];
        const index = tab.followMode === 'pinned' ? ordered.findIndex(({ id }) => id === tab.pinnedPage) : -1;
        const displayedPage = index >= 0 ? index + 1
          : tab.followMode === 'pinned' ? tab.pinnedPageNumber ?? tab.pinnedPage ?? page : page;
        const TabIcon = tabIcons[tab.kind];
        return <LiquidSurface as="header" tier="control" bucket="lg-refract-pill-lg" className="ink-popout-header">
          <div className="ink-popout-identity">
            <span className="ink-popout-brand">素幅</span>
            {(tab.kind !== 'canvas' || doc.kind === 'board') && <span className="ink-popout-workspace-title" title={doc.title}>{doc.title}</span>}
            <TabIcon className="ink-popout-tab-icon" size={15} strokeWidth={1.5} aria-hidden="true" />
            <span className="ink-popout-tab-title" title={title}>{title}</span>
            {tab.kind === 'companion-notes' && <CompanionNotesHeader documentTitle={reader?.title} pageNumber={displayedPage} followMode={tab.followMode ?? 'follow'}
              onTogglePin={() => {
                const pinnedPage = tab.followMode === 'pinned' ? undefined : ordered[page - 1]?.id ?? page;
                const followMode = pinnedPage === undefined ? 'follow' : 'pinned';
                editCompanion({ ...tab, scope: 'page', followMode, pinnedPage, pinnedPageNumber: pinnedPage === undefined ? undefined : page });
                multiWindowSync.publish({ type: 'companion-pin-sync', workspaceId, tabId, followMode, pinnedPage });
              }} />}
          </div>
          <div className="ink-popout-tools">
            {toolbar}
            <button type="button" className="ink-popout-button" disabled={busy} onClick={() => void completeReturn('merge')}
              title="合并回主窗口" aria-label="合并回主窗口">
              <ArrowDownLeft size={15} strokeWidth={1.5} aria-hidden="true" />
              <span className="ink-popout-merge-label">合并回主窗口</span>
            </button>
            {groups.length > 1 && <details ref={menuRef} className="ink-popout-merge-menu" onToggle={(event) => {
              setMenuOpen(event.currentTarget.open);
              if (event.currentTarget.open) requestGroups();
            }} onBlur={(event) => {
              if (menuOpen && !event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
            }} onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.currentTarget.open = false;
                event.currentTarget.querySelector('summary')?.focus();
              }
            }}>
              <summary className="ink-popout-button" title="选择合并位置" aria-label="选择合并位置">
                <ChevronDown size={15} strokeWidth={1.5} aria-hidden="true" />
              </summary>
              <LiquidSurface tier="modal" bucket="lg-refract-card" className="ink-popout-merge-options">
                {[...groups.map(({ id, label }) => ({ id, label: '合并到' + label })), { id: null, label: '归还原位置' }].map(({ id, label }) =>
                  <button key={id ?? 'original'} type="button" disabled={busy} onClick={() => {
                    if (menuRef.current) menuRef.current.open = false;
                    void completeReturn('merge', id);
                  }}>{label}</button>)}
              </LiquidSurface>
            </details>}
          </div>
        </LiquidSurface>;
      } }} />
      <FloatingPenBox historyTarget={activeTarget ?? resolveDockTabTargetId(tab, config, documents) ?? undefined}
        clipAvailable={workspaceHasPdf(config, documents)} />
    </> : <div className="ink-popout-loading" role="status">
      {ready ? '找不到此标签或工作区' : '正在加载独立窗口…'}
      {ready && <button type="button" className="ink-popout-button" onClick={() => void completeReturn('close')}>关闭独立窗口</button>}
    </div>}
    {(status || error) && <div className="ink-workspace-status ink-glass" role="status">{status || '无法保存工作区 · ' + error}</div>}
  </main>;
}
