import type {
  CanvasImage,
  CanvasPageFrame,
  CanvasTargetId,
  DocRefCard,
  InkDocument,
  LayerId,
  MarkdownNote,
  PdfClipCard,
  RemoteSessionState,
  SpatialLink,
  Stroke,
  ThemeSettings,
  WorkspaceSettings,
} from '../types/ink';
import type { SyncConfig } from './syncClient';

export type InkTargetCollectionKey =
  | 'strokesByTarget'
  | 'notesByTarget'
  | 'clipsByTarget'
  | 'docRefsByTarget'
  | 'pageFramesByTarget'
  | 'imagesByTarget';

export type InkTargetChanges = Partial<Record<InkTargetCollectionKey, ReadonlySet<CanvasTargetId>>>;

export interface CollaborationPolicyPatch {
  protectOwnerLayer?: boolean;
  allowForkExport?: boolean;
  isSharedWorkspace?: boolean;
  workspaceOwnerUserId?: string | null;
}

export interface AiBatchRecord {
  batchId: string;
  count: number;
  documentId: string;
  timestamp: number;
}

export interface GuestRoomBaseline {
  hydrated: boolean;
  workspaceSettings: WorkspaceSettings;
  resetToCleanSignedOut: () => void;
  restore: () => void;
}

export type RemoteWorkspaceRows = {
  strokes: Stroke;
  notes: MarkdownNote;
  clips: PdfClipCard;
  images: CanvasImage;
  docRefs: DocRefCard;
  pageFrames: CanvasPageFrame;
  spatialLinks: SpatialLink;
};

export type RemoteWorkspaceBatch = {
  [K in keyof RemoteWorkspaceRows]: {
    collection: K;
    puts?: RemoteWorkspaceRows[K][];
    deleteIds?: string[];
    documentIds?: ReadonlySet<string>;
  };
}[keyof RemoteWorkspaceRows];

export interface SyncBlobUploadOwner {
  workspaceId?: string;
  documentId?: string;
  resourceId?: string;
}

export function parseSelectionColors(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.every((color): color is string => typeof color === 'string') ? [...value] : undefined;
}

const DEFAULT_WORKSPACE_SETTINGS: WorkspaceSettings = {
  handedness: 'right',
  thumbnailConcurrency: 2,
  syncEnabled: false,
  serverUrl: '',
  authToken: '',
  snapshotInterval: 0,
  ocrProvider: 'disabled',
  mathAutoEval: false,
  mathResultFormat: 'exact',
};

const DEFAULT_THEME_SETTINGS: ThemeSettings = {
  mode: 'light',
  accentColor: '#0A0A0A',
  uiScale: 110,
};

const DEFAULT_SELECTION_COLORS = ['#202124', '#A34239', '#3758CA'];

export interface SyncStoreAdapter {
  getWorkspaceSettings: () => WorkspaceSettings;
  setWorkspaceSettings: (patch: Partial<WorkspaceSettings>) => void;
  getThemeSettings: () => ThemeSettings;
  setThemeSettings: (patch: Partial<ThemeSettings>) => void;
  getDocuments: () => InkDocument[];
  setDocuments: (documents: InkDocument[]) => void;
  updateDocuments: (updater: (documents: InkDocument[]) => InkDocument[]) => void;
  getActiveTabId: () => string | null;
  getHydrated: () => boolean;
  getLibraryReady: () => boolean;
  setLibraryReady: (libraryReady: boolean) => void;
  getLocalLastInteractionAt: () => number;
  getUserHasNavigatedLocally: () => boolean;
  getSelectionColors: () => string[];
  getInitialSelectionColors: () => string[];
  setSelectionColors: (selectionColors: string[]) => void;
  setPersistenceError: (message: string) => void;
  setPendingRemoteHandoff: (remote: RemoteSessionState | null) => void;
  getHydratedWorkspaceIds: () => string[];
  getHydratingWorkspaceIds: () => string[];
  hydrateWorkspace: (workspaceId: string, options?: { force?: boolean; protectWorkspaceIds?: readonly string[] }) => Promise<void>;
  beginRemoteWorkspaceBatches: (workspaceId: string) => void;
  applyRemoteWorkspaceBatch: (workspaceId: string, batch: RemoteWorkspaceBatch) => void;
  finishRemoteWorkspaceBatches: (workspaceId: string) => void;
  hasUnflushedWorkspaceEdit: (workspaceId: string, collection: RemoteWorkspaceBatch['collection'], id: string) => boolean;
  hasPendingPersistence: () => boolean;
  flushPersistence: () => Promise<void>;
  subscribeStore: (listener: () => void) => () => void;
  discardPrivatePendingEdits: (localIds: ReadonlySet<string>) => void;
  clearAccountWorkspaceMemory: () => void;
  resetLibraryStateAfterWipe: () => void;
  refreshWindowContent: (
    targets: CanvasTargetId[],
    workspaceIds: readonly string[],
    shouldCommit: () => boolean,
    targetsByCollection?: InkTargetChanges,
  ) => Promise<boolean>;
  setCollaborationPolicy: (policy: CollaborationPolicyPatch) => void;
  createLayer: (docId?: string) => LayerId | undefined;
  getRecentAiBatch: () => AiBatchRecord | null;
  recordAiBatch: (batch: AiBatchRecord) => void;
  applyRoomStrokes: (workspaceId: string, targetId: CanvasTargetId, changes: ReadonlyMap<string, Stroke | null>) => boolean;
  captureGuestRoomBaseline: () => GuestRoomBaseline;
  enterGuestRoomState: (workspace: InkDocument, documents: InkDocument[], serverUrl: string) => () => void;
  flushLibrary: () => Promise<void>;
  hasPendingLibraryWrites: () => boolean;
  refreshLibrary: () => Promise<void>;
  loadWorkspaceDocuments: () => Promise<InkDocument[]>;
  applyWorkspaceSession: (remote: RemoteSessionState) => Promise<void>;
  keepWorkspaceBlobLocal: (owner: SyncBlobUploadOwner & { sha256: string }) => Promise<void>;
  pruneAllWorkspaceSnapshots: () => Promise<void>;
  syncWorkspaceDiskSnapshots: (config: SyncConfig, workspaceId?: string) => Promise<void>;
}

const syncStoreAdapter: SyncStoreAdapter = {
  getWorkspaceSettings: () => DEFAULT_WORKSPACE_SETTINGS,
  setWorkspaceSettings: () => undefined,
  getThemeSettings: () => DEFAULT_THEME_SETTINGS,
  setThemeSettings: () => undefined,
  getDocuments: () => [],
  setDocuments: () => undefined,
  updateDocuments: () => undefined,
  getActiveTabId: () => null,
  getHydrated: () => false,
  getLibraryReady: () => false,
  setLibraryReady: () => undefined,
  getLocalLastInteractionAt: () => 0,
  getUserHasNavigatedLocally: () => false,
  getSelectionColors: () => DEFAULT_SELECTION_COLORS,
  getInitialSelectionColors: () => DEFAULT_SELECTION_COLORS,
  setSelectionColors: () => undefined,
  setPersistenceError: () => undefined,
  setPendingRemoteHandoff: () => undefined,
  getHydratedWorkspaceIds: () => [],
  getHydratingWorkspaceIds: () => [],
  hydrateWorkspace: async () => undefined,
  beginRemoteWorkspaceBatches: () => undefined,
  applyRemoteWorkspaceBatch: () => undefined,
  finishRemoteWorkspaceBatches: () => undefined,
  hasUnflushedWorkspaceEdit: () => false,
  hasPendingPersistence: () => false,
  flushPersistence: async () => undefined,
  subscribeStore: () => () => undefined,
  discardPrivatePendingEdits: () => undefined,
  clearAccountWorkspaceMemory: () => undefined,
  resetLibraryStateAfterWipe: () => undefined,
  refreshWindowContent: async () => false,
  setCollaborationPolicy: () => undefined,
  createLayer: () => undefined,
  getRecentAiBatch: () => null,
  recordAiBatch: () => undefined,
  applyRoomStrokes: () => false,
  captureGuestRoomBaseline: () => ({
    hydrated: false,
    workspaceSettings: DEFAULT_WORKSPACE_SETTINGS,
    resetToCleanSignedOut: () => undefined,
    restore: () => undefined,
  }),
  enterGuestRoomState: () => () => undefined,
  flushLibrary: async () => undefined,
  hasPendingLibraryWrites: () => false,
  refreshLibrary: async () => undefined,
  loadWorkspaceDocuments: async () => [],
  applyWorkspaceSession: async () => undefined,
  keepWorkspaceBlobLocal: async () => undefined,
  pruneAllWorkspaceSnapshots: async () => undefined,
  syncWorkspaceDiskSnapshots: async () => undefined,
};

export function registerSyncStoreAdapter(partial: Partial<SyncStoreAdapter>): void {
  Object.assign(syncStoreAdapter, partial);
}

export function getSyncStoreAdapter(): SyncStoreAdapter {
  return syncStoreAdapter;
}
