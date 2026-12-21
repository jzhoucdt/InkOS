import { emptyPendingEntities, type InkStoreRuntime } from '../types';

export function createTestRuntime(): InkStoreRuntime {
  return {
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
      updateCanvasSettings: async () => undefined,
      updateDocumentPaper: async () => undefined,
      flushLibrary: async () => undefined,
      updateDocument: async () => undefined,
      applyWorkspaceStructureSnapshot: async () => undefined,
    },
    schedulePersistence: () => {},
    markTargetChanged: () => {},
    persistEntity: () => {},
    saveDocumentPatch: () => {},
    enqueueSync: () => {},
    bumpContentRevision: () => {},
    invalidateWorkspaceSnapshots: () => {},
    refreshWorkspaceSnapshots: async () => {},
    clearTargetUndo: () => {},
    recordTargetEdit: () => {},
    applyTargetEdit: () => {},
    beginEraseSession: () => {},
    discardEraseSession: () => {},
    resetPublishedErasePreview: () => {},
    savePreferences: () => {},
    persistToolWheel: () => {},
    activeToolPatch: () => undefined,
    restoreTool: () => {},
    resetToolWheelState: () => ({}),
    wheelStateForPatch: () => ({}),
    mergePersistedSettings: (_stored: unknown, prefs: unknown) => prefs,
    buildHydratedPreferences: () => ({}),
    workspaceCache: () => ({ activeId: null, entries: new Map(), order: [] }),
    workspaceEntry: (cache: { entries: Map<string, unknown> }, id: string) => {
      let entry = cache.entries.get(id);
      if (!entry) {
        entry = { id };
        cache.entries.set(id, entry);
      }
      return entry;
    },
    ensureWorkspaceHydrated: async () => {},
    invalidateWorkspaceCache: () => {},
    markWorkspaceDeleted: () => {},
  } as unknown as InkStoreRuntime;
}
