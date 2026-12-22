import { registerAccountSessionGuardDeps } from '../db/accountSessionGuard';
import { registerIdbQuotaGuardDeps } from '../db/idbQuotaGuard';
import { registerCoverThumbnailSyncDeps } from '../services/coverThumbnailSync';
import {
  applyWorkspaceSession,
  applyWorkspaceStructureSnapshot,
  flushLibrary,
  hasPendingLibraryWrites,
  keepWorkspaceBlobLocal,
  loadWorkspaceDocuments,
  refreshLibrary,
  refreshLibraryFromMultiWindow,
  updateCanvasSettings,
  updateDocument,
  updateDocumentPaper,
} from '../store/library';
import {
  listWorkspaceSnapshots,
  previewWorkspaceSnapshot,
  pruneAllWorkspaceSnapshots,
  recordWorkspaceEditForAutoSnapshot,
  registerTimeMachineLibraryBridge,
  syncWorkspaceDiskSnapshots,
} from '../store/timeMachine';
import { useTransferStore } from '../store/transferStore';
import {
  registerInkStoreLibraryBridge,
  registerInkStoreTimeMachineBridge,
  useInkStore,
} from '../store/useInkStore';
import { clearActiveSuiteProfile } from '../sync/ssoClient';
import { abortAuthenticatedSyncRequests, isObservedSyncRequest, isSameTrustedOrigin, markTransientAuthResponse } from '../sync/syncClient';
import { registerSyncStoreAdapter } from '../sync/syncStoreAdapter';
import { allDocumentBlobHashes, documentBlobHashes, localDocumentBlobHashes } from '../sync/workspaceBlobReferences';
import type { InkDocument } from '../types/ink';

let initialized = false;

/**
 * Registers all cross-layer runtime callbacks during app bootstrap so lower layers
 * (`db`, `sync`, `services`) never statically or dynamically import upper layers (`store`).
 */
export function registerRuntimeAdapters(): void {
  if (initialized) return;
  initialized = true;

  registerAccountSessionGuardDeps({
    abortAuthenticatedSyncRequests,
    isObservedSyncRequest,
    isSameTrustedOrigin,
    markTransientAuthResponse,
    allDocumentBlobHashes,
    clearActiveSuiteProfile,
    getWorkspaceSettings: () => useInkStore.getState().workspaceSettings,
    getDocuments: () => useInkStore.getState().documents,
    setWorkspaceSettings: (patch) => useInkStore.getState().setWorkspaceSettings(patch),
    replaceRefreshedTokens: (tokens) => useInkStore.getState().replaceRefreshedTokens(tokens),
    clearAccountWorkspaceMemory: () => useInkStore.getState().clearAccountWorkspaceMemory(),
    discardPrivatePendingEdits: (localIds) => useInkStore.getState().discardPrivatePendingEdits(localIds),
    flushPersistence: () => useInkStore.getState().flushPersistence(),
    setLibraryReady: (libraryReady) => useInkStore.setState({ libraryReady }),
    setPersistenceError: (persistenceError) => useInkStore.setState({ persistenceError }),
    resetTransferStore: () => useTransferStore.getState().resetTransferStore(),
    refreshLibrary,
  });

  registerIdbQuotaGuardDeps({
    getActiveTabId: () => useInkStore.getState().activeTabId,
    documentBlobHashes,
    localDocumentBlobHashes,
  });

  registerCoverThumbnailSyncDeps({
    getWorkspaceSettings: () => useInkStore.getState().workspaceSettings,
    subscribeWorkspaceSettings: (listener) => useInkStore.subscribe(listener),
    updateDocumentCover: (id, hash, coverDataUrl) => {
      const matches = (doc: InkDocument) => doc.id === id && doc.coverBlobSha256 === hash && !doc.coverDataUrl;
      useInkStore.setState(({ documents }) => ({
        documents: documents.map((doc) => (matches(doc) ? { ...doc, coverDataUrl } : doc)),
      }));
    },
  });

  registerSyncStoreAdapter({
    getWorkspaceSettings: () => useInkStore.getState().workspaceSettings,
    setWorkspaceSettings: (patch) => useInkStore.getState().setWorkspaceSettings(patch),
    getThemeSettings: () => useInkStore.getState().themeSettings,
    setThemeSettings: (patch) => useInkStore.getState().setThemeSettings(patch),
    getDocuments: () => useInkStore.getState().documents,
    setDocuments: (documents) => useInkStore.setState({ documents }),
    updateDocuments: (updater) => useInkStore.setState((state) => ({ documents: updater(state.documents) })),
    getActiveTabId: () => useInkStore.getState().activeTabId,
    getHydrated: () => useInkStore.getState().hydrated,
    getLibraryReady: () => useInkStore.getState().libraryReady,
    setLibraryReady: (libraryReady) => useInkStore.setState({ libraryReady }),
    getLocalLastInteractionAt: () => useInkStore.getState().localLastInteractionAt,
    getUserHasNavigatedLocally: () => useInkStore.getState().userHasNavigatedLocally,
    getSelectionColors: () => useInkStore.getState().selectionColors,
    getInitialSelectionColors: () => useInkStore.getInitialState().selectionColors,
    setSelectionColors: (selectionColors) => useInkStore.setState({ selectionColors }),
    setPersistenceError: (persistenceError) => useInkStore.setState({ persistenceError }),
    setPendingRemoteHandoff: (remote) => useInkStore.getState().setPendingRemoteHandoff(remote),
    getHydratedWorkspaceIds: () => useInkStore.getState().hydratedWorkspaceIds,
    getHydratingWorkspaceIds: () => useInkStore.getState().hydratingWorkspaceIds,
    hydrateWorkspace: (workspaceId, options) => useInkStore.getState().hydrateWorkspace(workspaceId, options),
    beginRemoteWorkspaceBatches: (workspaceId) => useInkStore.getState().beginRemoteWorkspaceBatches(workspaceId),
    applyRemoteWorkspaceBatch: (workspaceId, batch) => useInkStore.getState().applyRemoteWorkspaceBatch(workspaceId, batch),
    finishRemoteWorkspaceBatches: (workspaceId) => useInkStore.getState().finishRemoteWorkspaceBatches(workspaceId),
    hasUnflushedWorkspaceEdit: (workspaceId, collection, id) => useInkStore.getState().hasUnflushedWorkspaceEdit(workspaceId, collection, id),
    hasPendingPersistence: () => useInkStore.getState().hasPendingPersistence(),
    flushPersistence: () => useInkStore.getState().flushPersistence(),
    subscribeStore: (listener) => useInkStore.subscribe(listener),
    discardPrivatePendingEdits: (localIds) => useInkStore.getState().discardPrivatePendingEdits(localIds),
    clearAccountWorkspaceMemory: () => useInkStore.getState().clearAccountWorkspaceMemory(),
    resetLibraryStateAfterWipe: () => useInkStore.setState({ documents: [], folders: [], openTabIds: [], activeTabId: null, recentIds: [], libraryReady: true }),
    refreshWindowContent: (targets, workspaceIds, shouldCommit, targetsByCollection) =>
      useInkStore.getState().refreshWindowContent(targets, workspaceIds, shouldCommit, targetsByCollection),
    setCollaborationPolicy: (policy) => useInkStore.getState().setCollaborationPolicy(policy),
    createLayer: (docId) => useInkStore.getState().createLayer(docId),
    getRecentAiBatch: () => useInkStore.getState().recentAiBatch,
    recordAiBatch: (batch) => useInkStore.getState().recordAiBatch(batch),
    applyRoomStrokes: (workspaceId, targetId, changes) => useInkStore.getState().applyRoomStrokes(workspaceId, targetId, changes),
    captureGuestRoomBaseline: () => {
      let baseline = useInkStore.getState();
      return {
        get hydrated() { return baseline.hydrated; },
        get workspaceSettings() { return baseline.workspaceSettings; },
        resetToCleanSignedOut: () => {
          const clean = useInkStore.getInitialState();
          baseline = {
            ...clean,
            hydrated: baseline.hydrated,
            workspaceSettings: {
              ...baseline.workspaceSettings,
              authToken: '',
              accountId: undefined,
              accountProfile: undefined,
              syncEnabled: false,
            },
          };
        },
        restore: () => {
          useInkStore.setState({ ...baseline, hydratingWorkspaceIds: [] });
        },
      };
    },
    enterGuestRoomState: (workspace, documents, serverUrl) => {
      useInkStore.setState({
        hydrated: true,
        hydratedWorkspaceIds: [],
        hydratingWorkspaceIds: [],
        libraryReady: true,
        activeTabId: workspace.id,
        openTabIds: [workspace.id],
        recentIds: [],
        folders: [],
        documents,
        strokesByTarget: {},
        notesByTarget: {},
        clipsByTarget: {},
        docRefsByTarget: {},
        pageFramesByTarget: {},
        imagesByTarget: {},
        spatialLinks: [],
        workspaceSnapshots: [],
        timeMachinePreview: null,
        linkingDraft: null,
        undoByTarget: {},
        redoByTarget: {},
        erasePreviewByTarget: {},
        recentAiBatch: null,
        toolSets: useInkStore.getInitialState().toolSets,
        workspaceSettings: { ...useInkStore.getInitialState().workspaceSettings, serverUrl, syncEnabled: false },
      });
      const unpin = useInkStore.getState().pinWorkspace(workspace.id);
      if (workspace.toolWheel) useInkStore.getState().loadWorkspaceToolWheel(workspace.toolWheel);
      return unpin;
    },
    flushLibrary: () => flushLibrary(),
    hasPendingLibraryWrites: () => hasPendingLibraryWrites(),
    refreshLibrary: () => refreshLibrary(),
    loadWorkspaceDocuments: () => loadWorkspaceDocuments(),
    applyWorkspaceSession: (remote) => applyWorkspaceSession(remote),
    keepWorkspaceBlobLocal: (owner) => keepWorkspaceBlobLocal(owner),
    pruneAllWorkspaceSnapshots: () => pruneAllWorkspaceSnapshots(),
    syncWorkspaceDiskSnapshots: (config, workspaceId) => syncWorkspaceDiskSnapshots(config, workspaceId),
  });

  registerInkStoreLibraryBridge({
    applyWorkspaceStructureSnapshot: (...args) => applyWorkspaceStructureSnapshot(...args),
    flushLibrary: () => flushLibrary(),
    refreshLibraryFromMultiWindow: (...args) => refreshLibraryFromMultiWindow(...args),
    updateCanvasSettings: (...args) => updateCanvasSettings(...args),
    updateDocument: (...args) => updateDocument(...args),
    updateDocumentPaper: (...args) => updateDocumentPaper(...args),
  });

  registerInkStoreTimeMachineBridge({
    listWorkspaceSnapshots: (...args) => listWorkspaceSnapshots(...args),
    previewWorkspaceSnapshot: (...args) => previewWorkspaceSnapshot(...args),
    recordWorkspaceEditForAutoSnapshot: (...args) => recordWorkspaceEditForAutoSnapshot(...args),
  });

  registerTimeMachineLibraryBridge({
    flushLibrary: () => flushLibrary(),
    refreshLibrary: () => refreshLibrary(),
  });
}
