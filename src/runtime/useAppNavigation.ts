import { useCallback, useEffect, useRef, useState } from 'react';
import type { LibraryFilter } from '../components/LibraryView';
import { flushLibrary, focusOrOpenDockResource, openTab, refreshLibrary, showLibrary } from '../store/library';
import { useInkStore } from '../store/useInkStore';
import { useCollabStore } from '../store/collabStore';
import { createSyncClient, isSameTrustedOrigin, normalizeSyncUrl } from '../sync/syncClient';
import { runtimeAdapter } from './adapter';
import { parseInkOsLink } from './deepLink';
import { isExplicitDeepRoute, parsePathname, resolveInitialStartupRoute, writeRouteHistory, type AppRoute } from './urlRouter';

export interface CollaborationTab { id: string; token: string; serverUrl: string }

function shelfRoute(filter: LibraryFilter): AppRoute {
  if (filter.kind === 'folder') return { kind: 'library', filter: { kind: 'folder', folderId: filter.value } };
  return { kind: 'library', filter: { kind: filter.kind === 'tag' ? 'all' : filter.kind } };
}

export function useAppNavigation(initialPathname: string) {
  const ready = useInkStore((state) => state.libraryReady);
  const [filter, setFilter] = useState<LibraryFilter>({ kind: 'all' });
  const [tabs, setTabs] = useState<CollaborationTab[]>([]);
  const [activeShare, setActiveShare] = useState<CollaborationTab | null>(null);
  const [switching, setSwitching] = useState(false);
  const [issue, setIssue] = useState('');
  const [localTabs, setLocalTabs] = useState<{ id: string; title: string }[]>([]);
  const initialized = useRef(false);
  const startupStarted = useRef(false);
  const explicitNavigation = useRef(false);
  const navigating = useRef(false);
  const activeShareRef = useRef<CollaborationTab | null>(null);
  const filterRef = useRef(filter);
  const initialPath = useRef(initialPathname);
  const queue = useRef(Promise.resolve());

  const navigate = useCallback((route: AppRoute, options: { history?: boolean; replace?: boolean; serverUrl?: string; resourceId?: string; libraryFilter?: LibraryFilter } = {}) => {
    explicitNavigation.current = true;
    const perform = async () => {
      navigating.current = true;
      try {
        const suppliedServerUrl = options.serverUrl ? normalizeSyncUrl(options.serverUrl) : undefined;
        if (route.kind === 'share' && activeShareRef.current?.token === route.token &&
          (!suppliedServerUrl || activeShareRef.current.serverUrl === suppliedServerUrl)) return;
        if (activeShareRef.current) {
          setSwitching(true);
          setActiveShare(null);
          activeShareRef.current = null;
          const { leaveActiveGuestRoom } = await import('../sync/collabBridge');
          await leaveActiveGuestRoom();
        }
        if (route.kind === 'share') {
          const state = useInkStore.getState();
          const trustedServerUrl = state.workspaceSettings.serverUrl.trim() || globalThis.location?.origin;
          const targetServerUrl = suppliedServerUrl ?? normalizeSyncUrl(trustedServerUrl || '/');
          const serverUrl = isSameTrustedOrigin(targetServerUrl, trustedServerUrl) ? targetServerUrl : new URL(targetServerUrl).origin;
          if (state.hydrated) await Promise.all([state.flushPersistence(), flushLibrary()]);
          const tab = { id: `${serverUrl}/s/${encodeURIComponent(route.token)}`, token: route.token, serverUrl };
          setTabs((current) => current.some(({ id }) => id === tab.id) ? current : [...current, tab]);
          activeShareRef.current = tab;
          setActiveShare(tab);
        } else if (route.kind === 'workspace') {
          let state = useInkStore.getState();
          const config = state.workspaceSettings;
          if (suppliedServerUrl && !isSameTrustedOrigin(suppliedServerUrl, config.serverUrl.trim() || globalThis.location?.origin)) {
            throw new Error('请先在云同步设置中连接此链接所在的服务器。');
          }
          if (!state.documents.some(({ id, trashedAt }) => id === route.workspaceId && trashedAt === null)) {
            if (!config.syncEnabled || !config.serverUrl) throw new Error('工作区尚未下载，请连接云同步后重试此链接。');
            const { syncWorkspace } = await import('../sync/workspaceSync');
            await syncWorkspace(config, refreshLibrary);
            await refreshLibrary();
            state = useInkStore.getState();
          }
          const document = state.documents.find(({ id, trashedAt }) => id === route.workspaceId && trashedAt === null);
          if (!document) throw new Error('工作区不存在或当前账号无权访问。');
          const workspaceId = document.parentWorkspaceId ?? document.id;
          if (state.activeTabId !== workspaceId) openTab(workspaceId);
          if (options.resourceId) {
            await useInkStore.getState().hydrateWorkspace(workspaceId);
            await focusOrOpenDockResource(workspaceId, options.resourceId);
          }
        } else {
          const next: LibraryFilter = options.libraryFilter ?? (route.filter.kind === 'folder'
            ? { kind: 'folder', value: route.filter.folderId } : { kind: route.filter.kind });
          filterRef.current = next;
          setFilter(next);
          if (useInkStore.getState().activeTabId !== null) showLibrary();
        }
        if (options.history !== false) writeRouteHistory(route, options.replace);
        setIssue('');
      } catch (error) {
        setIssue(error instanceof Error ? error.message : String(error));
      } finally {
        navigating.current = false;
        setSwitching(false);
      }
    };
    const pending = queue.current.then(perform);
    queue.current = pending.catch(() => undefined);
    return pending;
  }, []);

  useEffect(() => {
    if (!ready || startupStarted.current) return;
    startupStarted.current = true;
    let cancelled = false;
    const pathAtStart = initialPath.current;
    void (async () => {
      const initial = useInkStore.getState();
      const lastWorkspaceId = initial.activeTabId;
      const config = initial.workspaceSettings;
      const explicit = parsePathname(pathAtStart);
      if (isExplicitDeepRoute(pathAtStart)) {
        initialized.current = true;
        await navigate(explicit, { history: false });
        return;
      }
      if (config.syncEnabled && config.serverUrl) {
        try {
          const preferences = await createSyncClient(config).getPreferences();
          if (cancelled) return;
          const current = useInkStore.getState();
          if (current.workspaceSettings.serverUrl === config.serverUrl && current.workspaceSettings.authToken === config.authToken) {
            current.setWorkspaceSettings({
              ...(preferences.inkos_startup_behavior && { startupBehavior: preferences.inkos_startup_behavior }),
              ...(preferences.inkos_default_sync_mode && { defaultSyncMode: preferences.inkos_default_sync_mode }),
            });
          }
        } catch { /* Local preferences remain available offline. */ }
      }
      if (cancelled || explicitNavigation.current || window.location.pathname !== pathAtStart) return;
      const state = useInkStore.getState();
      const route = resolveInitialStartupRoute({ pathname: pathAtStart,
        startupBehavior: state.workspaceSettings.startupBehavior, lastWorkspaceId,
        validWorkspaceIds: state.documents.filter(({ trashedAt, parentWorkspaceId }) => trashedAt === null && !parentWorkspaceId).map(({ id }) => id) });
      await navigate(route, { history: route.shouldReplaceUrl, replace: route.shouldReplaceUrl });
      initialized.current = true;
    })();
    return () => { cancelled = true; };
  }, [ready, navigate]);

  const serverUrl = useInkStore((state) => state.workspaceSettings.serverUrl);
  const authToken = useInkStore((state) => state.workspaceSettings.authToken);
  const syncEnabled = useInkStore((state) => state.workspaceSettings.syncEnabled);
  useEffect(() => {
    if (!ready || !syncEnabled || !serverUrl || !authToken || activeShare || parsePathname(window.location.pathname).kind === 'share') return;
    let cancelled = false;
    void createSyncClient({ serverUrl, authToken }).getPreferences().then((preferences) => {
      const current = useInkStore.getState();
      if (cancelled || current.workspaceSettings.serverUrl !== serverUrl || current.workspaceSettings.authToken !== authToken) return;
      current.setWorkspaceSettings({
        ...(preferences.inkos_startup_behavior && { startupBehavior: preferences.inkos_startup_behavior }),
        ...(preferences.inkos_default_sync_mode && { defaultSyncMode: preferences.inkos_default_sync_mode }),
      });
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [ready, serverUrl, authToken, syncEnabled, activeShare]);

  useEffect(() => {
    const update = (state: ReturnType<typeof useInkStore.getState>, previous: ReturnType<typeof useInkStore.getState>) => {
      if (useCollabStore.getState().mode === 'guest' || activeShareRef.current) return;
      setLocalTabs(state.openTabIds.flatMap((id) => {
        const doc = state.documents.find((item) => item.id === id);
        return doc ? [{ id, title: doc.title }] : [];
      }));
      if (!initialized.current || navigating.current || state.activeTabId === previous.activeTabId) return;
      writeRouteHistory(state.activeTabId ? { kind: 'workspace', workspaceId: state.activeTabId } : shelfRoute(filterRef.current));
    };
    update(useInkStore.getState(), useInkStore.getState());
    return useInkStore.subscribe(update);
  }, []);

  useEffect(() => {
    const pop = () => { void navigate(parsePathname(location.pathname), { history: false }); };
    window.addEventListener('popstate', pop);
    return () => window.removeEventListener('popstate', pop);
  }, [navigate]);

  const join = useCallback(async (target: NonNullable<ReturnType<typeof parseInkOsLink>>) => {
    await navigate(target.kind === 'share' ? { kind: 'share', token: target.token } : { kind: 'workspace', workspaceId: target.workspaceId },
      { serverUrl: target.serverUrl, resourceId: target.kind === 'workspace' ? target.resourceId : undefined });
  }, [navigate]);

  useEffect(() => {
    if (runtimeAdapter.platform !== 'tauri' || !ready) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void (async () => {
      const { listen } = await import('@tauri-apps/api/event');
      const { invoke } = await import('@tauri-apps/api/core');
      const receive = (raw: string) => { const target = parseInkOsLink(raw); if (target && !cancelled) void join(target); };
      const detach = await listen<string>('folven-canvas://deep-link', ({ payload }) => receive(payload));
      if (cancelled) { detach(); return; }
      unlisten = detach;
      const pending = await invoke<string | null>('take_pending_deep_link');
      if (pending) receive(pending);
    })().catch((error: unknown) => { if (!cancelled) setIssue(String(error)); });
    return () => { cancelled = true; unlisten?.(); };
  }, [ready, join]);

  return { filter, tabs, activeShare, localTabs, switching, issue, dismissIssue: () => setIssue(''), join, navigate,
    navigateLibrary: (next: LibraryFilter) => { void navigate(shelfRoute(next), { libraryFilter: next }); },
    closeShare: async (id: string) => {
      if (activeShareRef.current?.id === id) await navigate({ kind: 'library', filter: { kind: 'all' } });
      setTabs((current) => current.filter((tab) => tab.id !== id));
    } };
}
