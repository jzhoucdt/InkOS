import { create } from 'zustand';
import { inkDb, personalInkDb } from '../db/inkDb';
import { accountCacheBlocked, filterAccountDocuments, filterAccountFolders } from '../db/accountSessionGuard';
import { multiWindowSync } from '../sync/multiWindowSync';
import { setActiveSyncAccountResolver } from '../sync/syncClient';
import {
  applyWorkspaceStructureSnapshot,
  flushLibrary,
  refreshLibraryFromMultiWindow,
  updateCanvasSettings,
  updateDocument,
  updateDocumentPaper,
} from './library';
import { initialLibrary } from './libraryState';
import { readPopoutInkCheckpoint } from './popoutInkCheckpoint';
import type { CanvasTargetId } from '../types/ink';
import {
  applyChanges,
  emptyPendingEntities,
  errorMessage,
  getIncrementalStrokeChanges,
  strokesWithErasePreview,
  type ErasePreviewChange,
  type InkStore,
  type InkStoreRuntime,
  type InkTargetChanges,
} from './slices/types';
import { createEntitiesSlice } from './slices/entitiesSlice';
import { createEraseSessionSlice } from './slices/eraseSessionSlice';
import { createHistorySlice, MAX_HISTORY_BATCHES, selectCanRedo, selectCanUndo } from './slices/historySlice';
import { createHydrationSlice, MAX_HYDRATED_WORKSPACES } from './slices/hydrationSlice';
import { AI_AUTHOR_KEY, authorFilterHelper, createLayersSlice, selectActiveLayers, selectDocumentLayers } from './slices/layersSlice';
import { createPdfSlice } from './slices/pdfSlice';
import {
  clampWorkspaceSidebarWidth,
  createPreferencesSlice,
  CURRENT_SETTINGS_VERSION,
  DEFAULT_WORKSPACE_SIDEBAR_WIDTH,
  hasBoardPaperOverride,
  hasScratchpadPaperOverride,
  MAX_RECENT_COLORS,
  MAX_WORKSPACE_SIDEBAR_WIDTH,
  migrateStoredPreferences,
  MIN_WORKSPACE_SIDEBAR_WIDTH,
  normalizeUiScale,
  parseSelectionColors,
  pushRecentColor,
  resolveBoardPaper,
  resolveScratchpadPaper,
  selectScratchpadPaper,
} from './slices/preferencesSlice';
import { createRemoteSyncSlice } from './slices/remoteSyncSlice';
import { createSpatialLinksSlice } from './slices/spatialLinksSlice';
import { createTimeMachineSlice } from './slices/timeMachineSlice';

export { DEFAULT_WHEEL_SLOTS } from './toolSets';
export { MAX_PDF_MARGIN_PX } from '../pdf/margin';
export {
  AI_AUTHOR_KEY,
  applyChanges,
  authorFilterHelper,
  clampWorkspaceSidebarWidth,
  CURRENT_SETTINGS_VERSION,
  DEFAULT_WORKSPACE_SIDEBAR_WIDTH,
  getIncrementalStrokeChanges,
  hasBoardPaperOverride,
  hasScratchpadPaperOverride,
  MAX_HISTORY_BATCHES,
  MAX_HYDRATED_WORKSPACES,
  MAX_RECENT_COLORS,
  MAX_WORKSPACE_SIDEBAR_WIDTH,
  migrateStoredPreferences,
  MIN_WORKSPACE_SIDEBAR_WIDTH,
  normalizeUiScale,
  parseSelectionColors,
  pushRecentColor,
  resolveBoardPaper,
  resolveScratchpadPaper,
  selectActiveLayers,
  selectCanRedo,
  selectCanUndo,
  selectDocumentLayers,
  selectScratchpadPaper,
  strokesWithErasePreview,
};
export type { ErasePreviewChange, InkStore, InkTargetChanges };

let enqueueRecoveredInk: ((targets: Iterable<CanvasTargetId>, workspaces: Iterable<string>) => void) | undefined;

export const useInkStore = create<InkStore>()((set, get, api) => {
  const runtime = {
    previewRequest: 0,
    pendingEntities: emptyPendingEntities(),
    streamLocalEdits: new Map(),
    pendingTargets: new Set(),
    pendingClipCreations: new Map(),
    pendingLinkWorkspaces: new Set(),
    pendingOps: new Map(),
    pendingPreferences: {},
    pendingSettingsMigration: false,
    workspaceCaches: new WeakMap(),
    contentRevision: 0,
    pdfJumpNonce: 0,
    eraseSessions: new Map(),
    targetStrokeIndexes: new Map(),
    erasePreviewListeners: new Map(),
    library: {
      updateCanvasSettings: (...args) => updateCanvasSettings(...args),
      updateDocumentPaper: (...args) => updateDocumentPaper(...args),
      flushLibrary: (...args) => flushLibrary(...args),
      updateDocument: (...args) => updateDocument(...args),
      applyWorkspaceStructureSnapshot: (...args) => applyWorkspaceStructureSnapshot(...args),
    },
  } as InkStoreRuntime;

  const setStoreState = api.setState;
  api.setState = ((state: Parameters<typeof setStoreState>[0], replace?: boolean) => {
    if (replace && state === api.getInitialState()) {
      runtime.workspaceCaches = new WeakMap();
      const sessions = [...runtime.eraseSessions];
      for (const [targetId] of sessions) runtime.discardEraseSession(targetId);
      runtime.targetStrokeIndexes.clear();
      setStoreState(state, true);
      for (const [targetId, session] of sessions) runtime.resetPublishedErasePreview(targetId, session);
    } else if (replace) {
      setStoreState(state, true);
    } else {
      setStoreState((previous) => {
        const patch = typeof state === 'function' ? state(previous) : state;
        if (patch === previous || inkDb !== personalInkDb || (!patch.documents && !patch.folders)) return patch;
        const session = patch.workspaceSettings ?? previous.workspaceSettings;
        return {
          ...patch,
          ...(patch.documents && { documents: accountCacheBlocked() ? [] : filterAccountDocuments(patch.documents, session) }),
          ...(patch.folders && { folders: accountCacheBlocked() ? [] : filterAccountFolders(patch.folders, session) }),
        };
      });
    }
  }) as typeof setStoreState;

  return {
    ...initialLibrary,
    ...createPreferencesSlice(set, get, runtime),
    ...createPdfSlice(set, get, runtime),
    ...createLayersSlice(set, get, runtime),
    ...createSpatialLinksSlice(set, get, runtime),
    ...createTimeMachineSlice(set, get, runtime),
    ...createHistorySlice(set, get, runtime),
    ...createEntitiesSlice(set, get, runtime),
    ...createEraseSessionSlice(set, get, runtime),
    ...createHydrationSlice(set, get, runtime),
    ...createRemoteSyncSlice(set, get, runtime),
  };
});

setActiveSyncAccountResolver(() => useInkStore.getState().workspaceSettings);

export function configurePopoutInkCheckpoint(winId: string): void {
  useInkStore.getState().configurePopoutInkCheckpoint(winId);
}

export function checkpointPopoutInk(): void {
  useInkStore.getState().checkpointPopoutInk();
}

export async function recoverPopoutInk(winId: string): Promise<void> {
  const { targets, workspaceIds } = await readPopoutInkCheckpoint(winId);
  if (!targets.size && !workspaceIds.size) return;
  const state = useInkStore.getState();
  if (enqueueRecoveredInk) enqueueRecoveredInk(targets.keys(), workspaceIds);
  else await state.refreshWindowContent([...targets.keys()], [...workspaceIds], () => true);
  for (const [targetId, docId] of targets) {
    const workspaceId = state.documents.find(({ id }) => id === docId)?.parentWorkspaceId ?? docId;
    multiWindowSync.publish({ type: 'ink-target-updated', workspaceId, targetId, docId, updatedAt: Date.now() });
  }
  for (const workspaceId of workspaceIds) multiWindowSync.publish({ type: 'spatial-links-updated', workspaceId });
}

export function subscribeMultiWindowPersistence(): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const pointers = new Set<number>();
  const targets = new Set<CanvasTargetId>();
  const linkWorkspaces = new Set<string>();
  let refreshWorkspace = false;
  let stopped = false;
  let running = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const canApply = () => !stopped && pointers.size === 0;

  async function refresh() {
    if (running || !canApply() || (!refreshWorkspace && !targets.size && !linkWorkspaces.size)) return;
    running = true;
    const currentTargets = [...targets];
    const currentWorkspaces = [...linkWorkspaces];
    const reloadLibrary = refreshWorkspace;
    targets.clear();
    linkWorkspaces.clear();
    refreshWorkspace = false;
    try {
      if (reloadLibrary && !await refreshLibraryFromMultiWindow(canApply)) refreshWorkspace = true;
      if ((currentTargets.length || currentWorkspaces.length) &&
        !await useInkStore.getState().refreshWindowContent(currentTargets, currentWorkspaces, canApply)) {
        currentTargets.forEach((id) => targets.add(id));
        currentWorkspaces.forEach((id) => linkWorkspaces.add(id));
      }
    } catch (error) {
      useInkStore.setState({ persistenceError: errorMessage(error) });
    } finally {
      running = false;
      if (canApply() && (refreshWorkspace || targets.size || linkWorkspaces.size)) schedule();
    }
  }

  function schedule() {
    if (retry !== undefined || running || !canApply()) return;
    retry = setTimeout(() => {
      retry = undefined;
      void refresh();
    }, 16);
  }

  const enqueueLocal = (requestedTargets: Iterable<CanvasTargetId>, requestedWorkspaces: Iterable<string>) => {
    for (const target of requestedTargets) targets.add(target);
    for (const id of requestedWorkspaces) linkWorkspaces.add(id);
    schedule();
  };
  enqueueRecoveredInk = enqueueLocal;
  const unsubscribe = multiWindowSync.subscribe((message) => {
    switch (message.type) {
      case 'ink-target-updated':
      case 'pdf-clip-created':
        targets.add(message.targetId);
        break;
      case 'spatial-links-updated':
        linkWorkspaces.add(message.workspaceId);
        break;
      case 'workspace-state-updated':
        refreshWorkspace = true;
        break;
      default:
        return;
    }
    schedule();
  });
  const press = (event: PointerEvent) => { pointers.add(event.pointerId); };
  const release = (event: PointerEvent) => { pointers.delete(event.pointerId); schedule(); };
  const blur = () => { pointers.clear(); schedule(); };
  window.addEventListener('pointerdown', press, true);
  window.addEventListener('pointerup', release, true);
  window.addEventListener('pointercancel', release, true);
  window.addEventListener('blur', blur);
  return () => {
    stopped = true;
    if (enqueueRecoveredInk === enqueueLocal) enqueueRecoveredInk = undefined;
    unsubscribe();
    clearTimeout(retry);
    window.removeEventListener('pointerdown', press, true);
    window.removeEventListener('pointerup', release, true);
    window.removeEventListener('pointercancel', release, true);
    window.removeEventListener('blur', blur);
  };
}
