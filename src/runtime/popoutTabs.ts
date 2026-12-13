import { useSyncExternalStore } from 'react';
import { findTabLocation, listAllGroups, sameDockTab, type DockTab } from '../store/dockLayout';
import { closeDockTab, restorePoppedOutTab, setDockPopoutFocus } from '../store/library';
import { recoverPopoutInk, useInkStore } from '../store/useInkStore';
import { resolveDockTabTargetId, resolveStudyWorkspace } from '../store/workspaceModel';
import { multiWindowSync } from '../sync/multiWindowSync';
import type { SpatialAnchor } from '../types/ink';
import { createPopoutWindowId, focusPopoutWindow, forgetPopoutWindow, openPopoutWindow } from './windowManager';

interface PoppedOutTab {
  workspaceId: string;
  tab: DockTab;
  sourceGroupId: string;
  winId: string;
}

const registryKey = 'inkos:popout-tabs';
let poppedOutTabs: readonly PoppedOutTab[] = readRegistry();
const listeners = new Set<() => void>();
const opening = new Map<string, Promise<boolean>>();
const returning = new Set<string>();

function readRegistry(): PoppedOutTab[] {
  try {
    const entries = JSON.parse(sessionStorage.getItem(registryKey) ?? '[]');
    return Array.isArray(entries) ? entries.filter((entry: PoppedOutTab) => entry?.winId && entry.tab?.id) : [];
  } catch {
    return [];
  }
}

function writeRegistry(next: readonly PoppedOutTab[]) {
  poppedOutTabs = next;
  try { sessionStorage.setItem(registryKey, JSON.stringify(next)); } catch { /* The in-memory registry still works. */ }
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function usePoppedOutTabs(workspaceId: string) {
  return useSyncExternalStore(subscribe, () => poppedOutTabs).filter((entry) => entry.workspaceId === workspaceId);
}

export function findPoppedOutTab(workspaceId: string, tab: DockTab) {
  return poppedOutTabs.find((entry) => entry.workspaceId === workspaceId
    && (entry.tab.id === tab.id || sameDockTab(entry.tab, tab)));
}

export function popOutDockTab(workspaceId: string, workspaceTitle: string, sourceGroupId: string, tab: DockTab) {
  const existing = findPoppedOutTab(workspaceId, tab);
  if (existing) return opening.get(existing.winId) ?? focusPopoutWindow(existing.winId);

  const winId = createPopoutWindowId(tab.id);
  const record = { workspaceId, tab, sourceGroupId, winId };
  writeRegistry([...poppedOutTabs, record]);
  const operation = openPopoutWindow({ ...record, workspaceTitle, tabId: tab.id }, tab.title ?? workspaceTitle)
    .then(async (opened) => {
      if (opened) {
        await closeDockTab(workspaceId, sourceGroupId, tab.id);
        multiWindowSync.publish({ type: 'tab-popped-out', ...record });
      }
      return opened;
    }).finally(() => { opening.delete(winId); });
  const tracked = operation.then((opened) => {
    if (!opened) writeRegistry(poppedOutTabs.filter((entry) => entry.winId !== winId));
    return opened;
  }, (error: unknown) => {
    writeRegistry(poppedOutTabs.filter((entry) => entry.winId !== winId));
    multiWindowSync.publish({ type: 'recall-popout', workspaceId, winId });
    throw error;
  });
  opening.set(winId, tracked);
  return tracked;
}

export function recallPoppedOutTab({ workspaceId, winId }: PoppedOutTab, targetGroupId?: string | null) {
  multiWindowSync.publish({ type: 'recall-popout', workspaceId, winId, targetGroupId });
}

export function poppedOutTabOwnsAnchor(tab: DockTab, target: SpatialAnchor, config: ReturnType<typeof resolveStudyWorkspace>,
  documents: ReturnType<typeof useInkStore.getState>['documents'], pages?: Record<string, number>) {
  if (target.resourceId) return tab.resourceId === target.resourceId;
  if (tab.kind === 'pdf' || tab.kind === 'docx') {
    return tab.docId === target.docId && (target.kind === 'document' || target.targetId.startsWith(`${tab.kind}-page:`));
  }
  const targetId = target.kind === 'document' ? `board:${target.docId}` : target.targetId;
  return resolveDockTabTargetId(tab, config, documents, pages) === targetId;
}

export function routeAnchorToPopout(workspaceId: string, target: SpatialAnchor, config: ReturnType<typeof resolveStudyWorkspace>,
  documents: ReturnType<typeof useInkStore.getState>['documents'], pages: Record<string, number>) {
  const entry = poppedOutTabs.find((candidate) => candidate.workspaceId === workspaceId
    && poppedOutTabOwnsAnchor(candidate.tab, target, config, documents, pages));
  if (!entry) return false;
  multiWindowSync.publish({ type: 'spatial-link-navigate', workspaceId, target, targetWinId: entry.winId });
  void focusPopoutWindow(entry.winId).catch(() => undefined);
  return true;
}

export function subscribeMainPopoutLifecycle() {
  const workspacePins = new Map<string, () => void>();
  const updatePins = () => {
    const workspaces = new Set(poppedOutTabs.map(({ workspaceId }) => workspaceId));
    for (const id of workspaces) {
      if (!workspacePins.has(id)) workspacePins.set(id, useInkStore.getState().pinWorkspace(id));
    }
    for (const [id, unpin] of workspacePins) {
      if (workspaces.has(id)) continue;
      workspacePins.delete(id);
      unpin();
    }
  };
  const unsubscribePins = subscribe(updatePins);
  updatePins();
  setDockPopoutFocus((workspaceId, tab) => {
    const entry = findPoppedOutTab(workspaceId, tab);
    if (!entry) return false;
    void (opening.get(entry.winId) ?? focusPopoutWindow(entry.winId)).catch(() => undefined);
    return true;
  });
  const unsubscribe = multiWindowSync.subscribe((message) => {
    if (message.type === 'request-main-groups') {
      const { documents } = useInkStore.getState();
      const doc = documents.find(({ id }) => id === message.workspaceId);
      if (!doc) return;
      const config = resolveStudyWorkspace(doc, documents);
      multiWindowSync.publish({ type: 'main-groups-snapshot', workspaceId: doc.id, targetWinId: message.winId,
        groups: listAllGroups(config.dockRoot).map(({ id }, index) => ({ id, label: `组 ${index + 1}` })),
        activeGroupId: config.activeGroupId });
    } else if (message.type === 'companion-pin-sync') {
      const entry = poppedOutTabs.find(({ workspaceId, tab }) => workspaceId === message.workspaceId
        && tab.id === message.tabId && tab.kind === 'companion-notes');
      if (entry) writeRegistry(poppedOutTabs.map((candidate) => candidate === entry ? { ...entry, tab: {
        ...entry.tab, scope: 'page', followMode: message.followMode, pinnedPage: message.pinnedPage ?? undefined,
      } } : candidate));
    } else if (message.type === 'tab-merge-back' || message.type === 'popout-closed') {
      const entry = poppedOutTabs.find(({ winId, workspaceId }) => winId === message.winId && workspaceId === message.workspaceId);
      if (!entry || returning.has(entry.winId)) return;
      returning.add(entry.winId);
      void (async () => {
        await opening.get(entry.winId)?.catch(() => undefined);
        await recoverPopoutInk(entry.winId);
        await restorePoppedOutTab(entry.workspaceId, message.tab,
          message.type === 'tab-merge-back' ? message.targetGroupId : undefined, message.sourceGroupId ?? entry.sourceGroupId);
        forgetPopoutWindow(entry.winId);
        writeRegistry(poppedOutTabs.filter(({ winId }) => winId !== entry.winId));
      })().catch((error: unknown) => useInkStore.setState({ persistenceError: String(error) }))
        .finally(() => { returning.delete(entry.winId); });
    } else if (message.type === 'tab-popped-out') {
      // A refreshed popout can reclaim its tab after its previous page sent a close event.
      const entry = poppedOutTabs.find(({ winId }) => winId === message.winId);
      if (entry && !returning.has(entry.winId)) return;
      const { workspaceId, tab, sourceGroupId, winId } = message;
      if (!sourceGroupId) return;
      const reclaim = () => {
        const { documents } = useInkStore.getState();
        const doc = documents.find(({ id }) => id === workspaceId);
        const location = doc && findTabLocation(resolveStudyWorkspace(doc, documents).dockRoot, tab.id);
        if (location) void closeDockTab(workspaceId, location.group.id, tab.id).catch(() => undefined);
        if (!poppedOutTabs.some((candidate) => candidate.winId === winId)) writeRegistry([...poppedOutTabs, { workspaceId, tab, sourceGroupId, winId }]);
      };
      if (returning.has(winId)) {
        const cleanup = subscribe(() => {
          if (poppedOutTabs.some((candidate) => candidate.winId === winId)) return;
          cleanup();
          reclaim();
        });
      } else reclaim();
    }
  });
  const updateGroups = useInkStore.subscribe((state, previous) => {
    if (state.documents === previous.documents) return;
    const workspaces = new Set(poppedOutTabs.map(({ workspaceId }) => workspaceId));
    for (const workspaceId of workspaces) {
      const doc = state.documents.find(({ id }) => id === workspaceId);
      const before = previous.documents.find(({ id }) => id === workspaceId);
      if (!doc || doc.workspace === before?.workspace) continue;
      const config = resolveStudyWorkspace(doc, state.documents);
      const groups = listAllGroups(config.dockRoot).map(({ id }, index) => ({ id, label: '组 ' + (index + 1) }));
      if (before) {
        const previousConfig = resolveStudyWorkspace(before, previous.documents);
        const previousGroups = listAllGroups(previousConfig.dockRoot);
        if (config.activeGroupId === previousConfig.activeGroupId && groups.length === previousGroups.length
          && groups.every(({ id }, index) => id === previousGroups[index].id)) continue;
      }
      multiWindowSync.publish({ type: 'main-groups-snapshot', workspaceId, groups, activeGroupId: config.activeGroupId });
    }
  });
  return () => {
    setDockPopoutFocus();
    unsubscribePins();
    for (const unpin of workspacePins.values()) unpin();
    unsubscribe();
    updateGroups();
  };
}
