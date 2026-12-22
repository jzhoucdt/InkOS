import type { StoreApi } from 'zustand';
import { type StrokeSpatialIndex } from '../../engine/spatialIndex';
import type { inkDb } from '../../db/inkDb';
import type { WorkspaceContentScope, readWorkspaceContent } from '../../db/workspaceContent';
import type { SyncOperation } from '../../sync/syncClient';
import { documentIdForTarget } from '../../sync/syncClient';
import type { LibraryState } from '../libraryState';
import type {
  applyWorkspaceStructureSnapshot,
  flushLibrary,
  updateCanvasSettings,
  updateDocument,
  updateDocumentPaper,
  WorkspaceChildTrashEdit,
  WorkspaceStructureSnapshot,
} from '../library';
import type { PopoutInkCheckpoint, CheckpointBatch } from '../popoutInkCheckpoint';
import type { SpatialAnchorTransform } from '../spatialLinks';
import type { WheelSlotInput } from '../toolSets';
import type {
  BBox,
  BrushPreset,
  CanvasImage,
  CanvasPageFrame,
  CanvasTargetId,
  DocRefCard,
  EngineeringSubMode,
  EraserMode,
  InkDocument,
  InkPreferences,
  InkSelection,
  InkTool,
  InkTranscription,
  LaserToolConfig,
  LayerId,
  LayerMeta,
  LayerMode,
  LinkingDraft,
  MarkdownNote,
  NavHistoryEntry,
  PaperConfig,
  PdfClipCard,
  PenBoxDock,
  PenBoxStyle,
  RemoteSessionState,
  ScratchpadScope,
  ShapeToolConfig,
  SpatialAnchor,
  SpatialLink,
  Stroke,
  StylusSettings,
  ThemeSettings,
  TimeMachinePreviewState,
  ToolSet,
  VirtualPdfPage,
  WheelPosition,
  WheelSlotConfig,
  WorkspaceMode,
  WorkspaceSettings,
  WorkspaceSnapshotEntry,
  WorkspaceToolWheel,
} from '../../types/ink';
import type { Point } from '../../canvas/geometry';

export type ByTarget<T> = Record<CanvasTargetId, T[]>;
export type EraseReplacements = ReadonlyMap<Stroke, readonly Stroke[]>;
export type TargetRows = { id: string; targetId: CanvasTargetId; createdAt: number };

export interface ErasePreviewChange {
  original: Stroke;
  previous: readonly Stroke[];
  current: readonly Stroke[];
  removed: readonly Stroke[];
  inserted: readonly Stroke[];
}

export type ErasePreviewListener = (changes: readonly ErasePreviewChange[]) => void;

export interface PendingEraseChange {
  previous: Stroke[] | undefined;
  removed: Set<Stroke>;
  inserted: Set<Stroke>;
}

export interface CachedStrokeIndex {
  source: Stroke[] | undefined;
  index: StrokeSpatialIndex;
}

export interface EraseSession {
  source: Stroke[] | undefined;
  index: StrokeSpatialIndex;
  owners: WeakMap<Stroke, Stroke>;
  replacements: Map<Stroke, Stroke[]>;
  removedOriginals?: Set<Stroke>;
  pending: Map<Stroke, PendingEraseChange>;
  frame?: number;
}

export function strokesWithErasePreview(strokes: Stroke[], replacements?: EraseReplacements): Stroke[] {
  return replacements?.size ? strokes.flatMap((stroke) => replacements.get(stroke) ?? [stroke]) : strokes;
}

export interface InkCollections {
  strokesByTarget: ByTarget<Stroke>;
  notesByTarget: ByTarget<MarkdownNote>;
  clipsByTarget: ByTarget<PdfClipCard>;
  docRefsByTarget: ByTarget<DocRefCard>;
  pageFramesByTarget: ByTarget<CanvasPageFrame>;
  imagesByTarget: ByTarget<CanvasImage>;
}

export type InkCollection = keyof InkCollections;
export type InkTargetChanges = Partial<Record<InkCollection, ReadonlySet<CanvasTargetId>>>;
export type InkEntity<K extends InkCollection> = InkCollections[K][CanvasTargetId][number];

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

export interface Positioned<T> {
  entity: T;
  index: number;
}

export type TargetEdit<K extends InkCollection = InkCollection> = {
  [Name in K]: {
    collection: Name;
    targetId?: CanvasTargetId;
    removed: Positioned<InkEntity<Name>>[];
    inserted: Positioned<InkEntity<Name>>[];
  };
}[K];

export type SpatialLinkEdit = {
  collection: 'spatialLinks';
  targetId?: CanvasTargetId;
  removed: Positioned<SpatialLink>[];
  inserted: Positioned<SpatialLink>[];
};

export type LayerSnapshot = Pick<InkDocument, 'layers' | 'layerMode' | 'activeLayerId'>;

export type LayerStateEdit = {
  collection: 'layers';
  docId: string | null;
  before: LayerSnapshot;
  after: LayerSnapshot;
  coalesceKey?: string;
  timestamp?: number;
};

export type ToolSnapshot = Pick<InkStore, 'activeTool' | 'activeBrushPreset' | 'activeWheelSlotIndex'>;

export type SelectionStateEdit = {
  collection: 'selection';
  targetId: CanvasTargetId;
  beforeIds: string[];
  afterIds: string[];
  beforeTool?: ToolSnapshot;
  afterTool?: ToolSnapshot;
};

export type WorkspaceStructureEdit = {
  collection: 'workspace';
  workspaceId: string;
  before: WorkspaceStructureSnapshot;
  after: WorkspaceStructureSnapshot;
  childTrash?: WorkspaceChildTrashEdit;
};

export type PdfPagesSnapshot = {
  virtualPages: VirtualPdfPage[];
  hiddenPages: number[];
};

export type PdfPagesStateEdit = {
  collection: 'pdfPages';
  docId: string;
  before: PdfPagesSnapshot;
  after: PdfPagesSnapshot;
};

export type TargetBatchEdit =
  | TargetEdit
  | SpatialLinkEdit
  | LayerStateEdit
  | SelectionStateEdit
  | WorkspaceStructureEdit
  | PdfPagesStateEdit;

export type PendingEntities = {
  [K in InkCollection]: Map<string, InkEntity<K> | null>;
} & {
  spatialLinks: Map<string, SpatialLink | null>;
  toolSets: Map<string, ToolSet | null>;
};

export type NotePatch = Partial<Omit<MarkdownNote, 'id' | 'targetId' | 'createdAt' | 'updatedAt'>>;
export type ClipPatch = Partial<Omit<PdfClipCard, 'id' | 'targetId' | 'createdAt'>>;
export type DocRefPatch = Partial<Omit<DocRefCard, 'id' | 'targetId' | 'docId' | 'createdAt' | 'updatedAt'>>;
export type PageFramePatch = Partial<Omit<CanvasPageFrame, 'id' | 'targetId' | 'createdAt'>>;

export interface AiBatch {
  batchId: string;
  documentId: string;
  count: number;
  timestamp: number;
}

export type AiBatchUndo = { status: 'pending' } | { status: 'success' | 'error'; message: string };

export interface WorkspaceCacheEntry {
  request: number;
  pins: number;
  scope?: WorkspaceContentScope;
  targets?: Set<CanvasTargetId>;
  inFlight?: Promise<void>;
  deleted?: boolean;
  remoteRows?: PendingEntities;
  remoteDocumentIds?: Set<string>;
}

export interface WorkspaceCache {
  entries: Map<string, WorkspaceCacheEntry>;
  activeId: string | null;
  metadataInFlight?: Promise<void>;
}

export interface InkStore extends InkPreferences, InkCollections, LibraryState {
  wheelSlots: WheelSlotConfig[];
  activeWheelSlotIndex: number;
  shapeConfig: ShapeToolConfig;
  laserConfig: LaserToolConfig;
  activeColor: string;
  activeSize: number;
  activeOpacity: number;
  engineeringSubMode: EngineeringSubMode;
  eraserMode: EraserMode;
  activePdfName: string | null;
  activePdfDocId: string | null;
  scratchpadPinnedPageId: number | null;
  pdfPageCount: number;
  pdfCurrentPage: number;
  /** `docId` scopes the jump to one PDF pane when several are visible in a study workspace. */
  pdfJumpRequest: { page: number; nonce: number; bbox?: BBox; docId?: string; paneId?: string } | null;
  clipMode: boolean;
  /** Current gesture replacements for direct reads. Renderers use the frame subscription. */
  erasePreviewByTarget: Partial<Record<CanvasTargetId, EraseReplacements>>;
  undoByTarget: ByTarget<TargetBatchEdit[]>;
  redoByTarget: ByTarget<TargetBatchEdit[]>;
  workspaceUndoById: Record<string, TargetBatchEdit[][]>;
  workspaceRedoById: Record<string, TargetBatchEdit[][]>;
  selectionByTarget: Partial<Record<CanvasTargetId, string[]>>;
  hiddenAuthorIds: string[];
  highlightedAuthorId: string | null;
  protectOwnerLayer: boolean;
  allowForkExport: boolean;
  isSharedWorkspace: boolean;
  workspaceOwnerUserId: string | null;
  hydrated: boolean;
  /** Oldest first. The most recently opened workspace is at the end. */
  hydratedWorkspaceIds: string[];
  hydratingWorkspaceIds: string[];
  persistenceError: string | null;
  layerNotice: { targetId: CanvasTargetId; text: string } | null;
  spatialLinks: SpatialLink[];
  linkingDraft: LinkingDraft | null;
  reboxingLink: { linkId: string; side: 'from' | 'to'; targetId: CanvasTargetId } | null;
  pdfLinkMode: 'clip' | 'link';
  navHistory: NavHistoryEntry[];
  toolSets: ToolSet[];
  activeToolSetId?: string;
  lastActiveToolWheel: WorkspaceToolWheel | null;
  lastToolWheelBeforePreset: WorkspaceToolWheel | null;
  timeMachineOpen: boolean;
  timeMachinePreview: TimeMachinePreviewState | null;
  workspaceSnapshots: WorkspaceSnapshotEntry[];
  userHasNavigatedLocally: boolean;
  localLastInteractionAt: number;
  pendingRemoteHandoff: RemoteSessionState | null;
  recentAiBatch: (AiBatch & { undo?: AiBatchUndo }) | null;

  addSpatialLink(link: SpatialLink, options?: { recordHistory?: boolean }): void;
  addResourceCard(card: CanvasImage | MarkdownNote, link: SpatialLink): boolean;
  updateSpatialLink(id: string, patch: Partial<Omit<SpatialLink, 'id' | 'workspaceId'>>): void;
  deleteSpatialLink(id: string): void;
  updateSpatialAnchorOffset(linkId: string, side: 'from' | 'to', offset?: SpatialAnchor['badgeOffset']): void;
  renameSpatialLink(linkId: string, label: string): void;
  updateSpatialAnchorRegion(linkId: string, side: 'from' | 'to', bbox: BBox, elementIds?: string[]): void;
  transformSpatialAnchorsForTarget(targetId: CanvasTargetId, linkTransforms: SpatialAnchorTransform[]): void;
  startSpatialLinkRebox(reboxingLink: NonNullable<InkStore['reboxingLink']>): void;
  cancelSpatialLinkRebox(): void;
  commitSpatialLinkRebox(targetId: CanvasTargetId, bbox: BBox): boolean;
  setPdfLinkMode(mode: 'clip' | 'link'): void;
  startLinkingDraft(draft: LinkingDraft): void;
  cancelLinkingDraft(): void;
  completeLinkingDraft(target: SpatialAnchor, label?: string): SpatialLink | null;
  pushNavHistory(entry: NavHistoryEntry): void;
  popNavHistory(): NavHistoryEntry | undefined;
  clearNavHistory(): void;
  loadWorkspaceToolWheel(wheel: WorkspaceToolWheel): void;
  applyToolSet(id: string, options?: { applySuggestedPaper?: boolean }): void;
  undoLastToolSet(): void;
  saveCurrentAsToolSet(name: string): ToolSet | undefined;
  renameToolSet(id: string, name: string): void;
  deleteToolSet(id: string): void;
  setTimeMachineOpen(open: boolean): void;
  enterTimeMachinePreview(snapshot: WorkspaceSnapshotEntry): Promise<void>;
  toggleTimeMachineDiff(): void;
  exitTimeMachinePreview(): void;
  refreshWorkspaceSnapshots(workspaceId: string): Promise<WorkspaceSnapshotEntry[]>;
  markLocalNavigation(): void;
  setPendingRemoteHandoff(remote: RemoteSessionState | null): void;
  dismissPendingRemoteHandoff(): void;
  recordAiBatch(batch: AiBatch): void;
  dismissAiBatch(): void;
  undoAiBatch(): Promise<void>;

  setWorkspaceMode(mode: WorkspaceMode): void;
  toggleWorkspaceSidebar(): void;
  setWorkspaceSidebarWidth(width: number): void;
  setZenMode(enabled: boolean): void;
  toggleZenMode(): void;
  setActiveTool(tool: InkTool): void;
  setActiveBrushPreset(preset: BrushPreset | string): void;
  setBrushSlots(slots: BrushPreset[]): void;
  updateBrushSlot(id: string, patch: Partial<Omit<BrushPreset, 'id'>>): void;
  setActiveColor(color: string): void;
  setActiveSize(size: number): void;
  setActiveOpacity(opacity: number): void;
  setEngineeringSubMode(mode: EngineeringSubMode): void;
  setEraserMode(mode: EraserMode): void;
  setBoardPaper(patch: Partial<PaperConfig>): void;
  setScratchpadPaper(patch: Partial<PaperConfig>): void;
  setSyncScratchpadPaper(sync: boolean): void;
  setActivePdf(name: string | null, docId: string | null, pageCount?: number): void;
  updatePdfPages(docId: string, next: Partial<PdfPagesSnapshot>): boolean;
  setPdfPageCount(pageCount: number): void;
  setPdfCurrentPage(page: number): void;
  setPdfMarginPx(margin: number): void;
  requestPdfJump(page: number, bbox?: BBox, docId?: string, paneId?: string): void;
  clearPdfJumpRequest(nonce?: number): void;
  setClipMode(enabled: boolean): void;
  setScratchpadOpen(open: boolean): void;
  setScratchpadScope(scope: ScratchpadScope): void;
  setScratchpadPinnedPageId(pageId: number | null): void;
  setSelectionLockStrokeWidth(locked: boolean): void;
  setSelectionColors(colors: string[]): void;
  toggleLayerVisibility(id: LayerId, docId?: string): void;
  toggleAuthorVisibility(authorKey: string): void;
  resetAuthorFilter(): void;
  setHighlightedAuthorId(id: string | null): void;
  setCollaborationPolicy(policy: Partial<Pick<InkStore, 'protectOwnerLayer' | 'allowForkExport' | 'isSharedWorkspace' | 'workspaceOwnerUserId'>>): void;
  setLayerVisibility(id: LayerId, visible: boolean, docId?: string): void;
  setLayerLocked(id: LayerId, locked: boolean, docId?: string): void;
  setLayerOpacity(id: LayerId, opacity: number, docId?: string): void;
  setLayerMode(mode: LayerMode, docId?: string): void;
  selectLayer(id: LayerId, docId?: string): void;
  createLayer(docId?: string): LayerId;
  createPrivateDraftLayer(docId?: string): LayerId;
  renameLayer(id: LayerId, name: string, docId?: string): void;
  reorderLayer(id: LayerId, destination: LayerId, docId?: string): void;
  deleteLayer(id: LayerId, docId?: string): void;
  getCreationLayer(targetId: CanvasTargetId, autoId: LayerId, explicitId?: LayerId): LayerId | null;
  setStylusSettings(patch: Partial<StylusSettings>): void;
  setMagneticSnapEnabled(enabled: boolean): void;
  setThemeSettings(patch: Partial<ThemeSettings>): void;
  setPenBoxDock(dock: PenBoxDock): void;
  setPenBoxStyle(style: PenBoxStyle): void;
  setWheelPosition(position: WheelPosition | null): void;
  activateWheelSlot(index: number): void;
  setWheelSlot(index: number, slot: WheelSlotInput): void;
  moveWheelSlot(fromIndex: number, toIndex: number): void;
  resetWheelSlots(): void;
  addRecentColor(color: string): void;
  setActiveSmoothing(smoothing: number): void;
  setActivePressureGamma(pressureGamma: number): void;
  setShapeConfig(patch: Partial<ShapeToolConfig>): void;
  setLaserConfig(patch: Partial<LaserToolConfig>): void;
  setWorkspaceSettings(patch: Partial<WorkspaceSettings>): void;
  replaceRefreshedTokens(tokens: {
    authToken: string;
    refreshToken?: string;
    expectedAuthToken?: string;
    expectedAccountId?: string;
    expectedServerUrl?: string;
  }): boolean;

  addStroke(stroke: Stroke, explicitLayerId?: LayerId): boolean;
  toggleShapeMaskReveal(targetId: CanvasTargetId, strokeId: string): void;
  saveLocalTranscription(strokes: readonly Stroke[], transcription: InkTranscription): boolean;
  eraseStrokeIds(targetId: CanvasTargetId, ids: Iterable<string>): void;
  replaceStrokeWithSlices(targetId: CanvasTargetId, strokeId: string, slices: Stroke[]): void;
  addNote(note: MarkdownNote, explicitLayerId?: LayerId): boolean;
  updateNote(targetId: CanvasTargetId, noteId: string, patch: NotePatch): void;
  deleteNote(targetId: CanvasTargetId, noteId: string): void;
  addClipCard(clip: PdfClipCard): boolean;
  addDocRefCard(card: DocRefCard): boolean;
  createDocRefCard(targetId: CanvasTargetId, docId: string, position?: Point): boolean;
  updateDocRefCard(targetId: CanvasTargetId, id: string, patch: DocRefPatch): boolean;
  deleteDocRefCard(targetId: CanvasTargetId, id: string): void;
  addPageFrame(frame: CanvasPageFrame): boolean;
  addPageFramesBatch(targetId: CanvasTargetId, frames: readonly CanvasPageFrame[]): boolean;
  importPageFramesToCanvas(targetId: CanvasTargetId, docId: string, frames: readonly CanvasPageFrame[]): boolean;
  updatePageFrame(targetId: CanvasTargetId, id: string, patch: PageFramePatch): boolean;
  deletePageFrame(targetId: CanvasTargetId, id: string): boolean;
  updateClipCard(targetId: CanvasTargetId, clipId: string, patch: ClipPatch, options?: { silentImageUpgrade: true }): void;
  deleteClipCard(targetId: CanvasTargetId, clipId: string): void;
  addImage(image: CanvasImage): boolean;
  addImagesBatch(targetId: CanvasTargetId, images: readonly CanvasImage[]): boolean;
  updateImage(targetId: CanvasTargetId, id: string, patch: Partial<Omit<CanvasImage, 'id' | 'targetId' | 'createdAt'>>): void;
  transformSelection(targetId: CanvasTargetId, selection: InkSelection, linkTransforms?: SpatialAnchorTransform[]): void;
  updateSelectedStrokesBrush(targetId: CanvasTargetId, strokeIds: Iterable<string>, patch: Partial<BrushPreset>): void;
  recolorStrokes(targetId: CanvasTargetId, ids: Iterable<string>, color: string): void;
  duplicateSelection(targetId: CanvasTargetId, selection: InkSelection, routeToActiveLayer?: boolean): string[];
  transferSelectionToDocument(
    sourceTargetId: CanvasTargetId, ids: Iterable<string>, destinationDocId: string, mode: 'move' | 'copy',
  ): number;
  deleteSelection(targetId: CanvasTargetId, ids: Iterable<string>, linkIds?: Iterable<string>): void;
  eraseStrokes(targetId: CanvasTargetId, replacements: Map<string, Stroke[]>): void;
  beginEraseSession(targetId: CanvasTargetId): void;
  applyLiveErase(targetId: CanvasTargetId, points: readonly Point[], radius: number, mode: EraserMode): void;
  /** Read the latest published replacements when attaching to a target or changing its stroke source. */
  getPublishedErasePreview(targetId: CanvasTargetId): EraseReplacements | undefined;
  subscribeErasePreview(targetId: CanvasTargetId, listener: ErasePreviewListener): () => void;
  commitEraseSession(targetId: CanvasTargetId): void;
  cancelEraseSession(targetId: CanvasTargetId): void;
  setTargetSelection(targetId: CanvasTargetId, ids: readonly string[], options?: { recordHistory?: boolean; previousIds?: readonly string[] }): void;
  recordWorkspaceStructureEdit(workspaceId: string, before: WorkspaceStructureSnapshot, after: WorkspaceStructureSnapshot, childTrash?: WorkspaceChildTrashEdit): void;
  undo(targetId?: CanvasTargetId, workspaceIdOverride?: string | null): void;
  redo(targetId?: CanvasTargetId, workspaceIdOverride?: string | null): void;

  /** Loads persisted preferences and tool presets from IndexedDB. */
  hydrateFromDb(): Promise<void>;
  hydrateWorkspace(workspaceId: string, options?: { force?: boolean; protectWorkspaceIds?: readonly string[] }): Promise<void>;
  applyRemoteWorkspaceBatch(workspaceId: string, batch: RemoteWorkspaceBatch): void;
  applyRoomStrokes(workspaceId: string, targetId: CanvasTargetId, changes: ReadonlyMap<string, Stroke | null>): boolean;
  finishRemoteWorkspaceBatches(workspaceId: string): void;
  beginRemoteWorkspaceBatches(workspaceId: string): void;
  hasUnflushedWorkspaceEdit(workspaceId: string, collection: RemoteWorkspaceBatch['collection'], id: string): boolean;
  evictWorkspaceFromMemory(workspaceId: string, options?: { deleted?: boolean; documents?: readonly InkDocument[] }): Promise<void>;
  setActiveWorkspaceId(workspaceId: string | null): void;
  pinWorkspace(workspaceId: string): () => void;
  /** Waits for queued writes, for example before closing a workspace. */
  flushPersistence(): Promise<void>;
  clearAccountWorkspaceMemory(): void;
  discardPrivatePendingEdits(localIds: ReadonlySet<string>): void;
  pendingAccountEditCount(): number;
  hasPendingPersistence(): boolean;
  configurePopoutInkCheckpoint(winId: string): void;
  checkpointPopoutInk(): void;
  refreshWindowContent(targetIds: readonly CanvasTargetId[], workspaceIds: readonly string[], canApply: () => boolean,
    targetsByCollection?: InkTargetChanges): Promise<boolean>;
  refreshContent(): Promise<void>;
}

export type InkSetState = StoreApi<InkStore>['setState'];
export type InkGetState = StoreApi<InkStore>['getState'];

export interface InkStoreRuntime {
  previewRequest: number;
  toolBeforeClip?: Pick<InkStore, 'activeTool' | 'activeBrushPreset'> & { slotId?: string };
  pendingEntities: PendingEntities;
  writingEntities?: PendingEntities;
  streamLocalEdits: Map<string, Set<string>>;
  pendingTargets: Set<CanvasTargetId>;
  pendingClipCreations: Map<string, PdfClipCard>;
  pendingLinkWorkspaces: Set<string>;
  pendingOps: Map<string, SyncOperation>;
  pendingPreferences: Partial<InkPreferences>;
  pendingSettingsMigration: boolean;
  pendingToolWheel?: WorkspaceToolWheel;
  timer?: ReturnType<typeof setTimeout>;
  workspaceCaches: WeakMap<typeof inkDb, WorkspaceCache>;
  flushInFlight?: Promise<void>;
  contentRevision: number;
  popoutCheckpoint?: PopoutInkCheckpoint;
  checkpointInFlight?: CheckpointBatch;
  pdfJumpNonce: number;
  eraseSessions: Map<CanvasTargetId, EraseSession>;
  targetStrokeIndexes: Map<CanvasTargetId, CachedStrokeIndex>;
  erasePreviewListeners: Map<CanvasTargetId, Set<ErasePreviewListener>>;
  library: {
    updateCanvasSettings: typeof updateCanvasSettings;
    updateDocumentPaper: typeof updateDocumentPaper;
    flushLibrary: typeof flushLibrary;
    updateDocument: typeof updateDocument;
    applyWorkspaceStructureSnapshot: typeof applyWorkspaceStructureSnapshot;
  };

  // Cross-slice helpers registered by owning slices during store composition:
  schedulePersistence: () => void;
  saveDocumentPatch: (docId: string, patch: Parameters<typeof updateDocument>[1], staged?: Partial<InkStore>) => void;
  savePreferences: (patch: Partial<InkPreferences>, staged?: Partial<InkStore>) => void;
  persistToolWheel: (wheel?: WorkspaceToolWheel, staged?: Partial<InkStore>) => void;
  activeToolPatch: (state: InkStore, activeTool: InkTool) => Partial<InkPreferences> | undefined;
  restoreTool: (state: InkStore, tool: ToolSnapshot, staged: Partial<InkStore>) => void;
  buildHydratedPreferences: (
    persisted: Partial<InkPreferences> | undefined,
    persistedWheel: WorkspaceToolWheel | undefined,
    toolSets: ToolSet[],
  ) => Partial<InkStore>;
  mergePersistedSettings: (
    stored: Partial<InkPreferences> | undefined,
    preferences: Partial<InkPreferences>,
  ) => Record<string, unknown>;
  resetToolWheelState: () => Partial<InkStore>;
  wheelStateForPatch: (state: InkStore, patch: Partial<InkPreferences>) => ToolSnapshot;
  queueSpatialLink: (link: SpatialLink, remove?: boolean) => void;
  saveSpatialLink: (link: SpatialLink, remove?: boolean, recordHistory?: boolean) => void;
  anchorEdits: (targetId: CanvasTargetId, transforms: SpatialAnchorTransform[]) => SpatialLinkEdit;
  saveLayers: (docId: string | null, patch: LayerSnapshot, staged?: Partial<InkStore>) => void;
  layerEdit: (docId: string | null, patch: LayerSnapshot, coalesceKey?: string) => LayerStateEdit;
  commitLayers: (docId: string | null, patch: LayerSnapshot, coalesceKey?: string) => void;
  creationLayer: (targetId: CanvasTargetId, autoId: LayerId, explicitId?: LayerId) => LayerId | null;
  layerWritable: (targetId: CanvasTargetId, entity: InkEntity<InkCollection>) => boolean;
  editableStrokeLayers: (state: InkStore, targetId: CanvasTargetId) => (stroke: Stroke) => boolean;
  editableSelectionIds: (state: InkStore, targetId: CanvasTargetId, ids: readonly string[]) => string[];
  selectionByTargetWith: (state: InkStore, targetId: CanvasTargetId, ids: string[]) => InkStore['selectionByTarget'];
  applyEdit: (state: InkCollections, targetId: CanvasTargetId, edit: TargetEdit, reverse: boolean) => Partial<InkCollections>;
  applyBatch: (targetId: CanvasTargetId | undefined, batch: TargetBatchEdit[], reverse?: boolean) => Partial<InkStore>;
  recordEdits: (targetId: CanvasTargetId | undefined, batch: TargetBatchEdit[]) => void;
  targetHistoryPatch: (targetId: CanvasTargetId, batch: TargetBatchEdit[]) => Partial<InkStore>;
  workspaceHistoryPatch: (workspaceId: string, batch: TargetBatchEdit[]) => Partial<InkStore>;
  commit: (targetId: CanvasTargetId, ...edits: TargetBatchEdit[]) => void;
  commitWorkspace: (workspaceId: string, batch: TargetBatchEdit[]) => void;
  routeEntityInsertion: <T extends { targetId: CanvasTargetId; layerId?: LayerId }>(entity: T, autoId: LayerId, explicitId?: LayerId) => T | null;
  discardEraseSession: (targetId: CanvasTargetId) => EraseSession | undefined;
  resetPublishedErasePreview: (targetId: CanvasTargetId, session: EraseSession) => void;
  clearErasePreview: (targetId: CanvasTargetId, revertIndex?: boolean) => void;
  workspaceCache: (db?: typeof inkDb) => WorkspaceCache;
  workspaceEntry: (cache: WorkspaceCache, workspaceId: string) => WorkspaceCacheEntry;
  scheduleWorkspaceLimit: (cache: WorkspaceCache) => void;
  clearAccountWorkspaceMemory: () => void;
  loadWorkspace: (workspaceId: string, cache: WorkspaceCache, entry: WorkspaceCacheEntry, makeRecent: boolean) => Promise<void>;
  readAfterConcurrentWrites: <T>(read: () => Promise<T>, isCurrent: () => boolean, apply: (rows: T) => void) => Promise<void>;
  applyWorkspaceContent: (
    workspaceId: string,
    cache: WorkspaceCache,
    entry: WorkspaceCacheEntry,
    data: Awaited<ReturnType<typeof readWorkspaceContent>>,
    makeRecent: boolean,
  ) => void;
  unaffectedHistory: (state: InkStore, changedEntityIds: Set<string>) => Pick<InkStore, 'undoByTarget' | 'redoByTarget' | 'workspaceUndoById' | 'workspaceRedoById'>;
  rebaseHistory: (
    history: Record<string, TargetBatchEdit[][]>,
    prefixLengths: Record<InkCollection, Record<CanvasTargetId, number>>,
    targetScoped: boolean,
  ) => Record<string, TargetBatchEdit[][]>;
  mapHistoryBatches: (
    history: Record<string, TargetBatchEdit[][]>,
    map: (edit: TargetBatchEdit, key: string) => TargetBatchEdit,
  ) => Record<string, TargetBatchEdit[][]>;
}

export const inkCollections = [
  'strokesByTarget',
  'notesByTarget',
  'clipsByTarget',
  'docRefsByTarget',
  'pageFramesByTarget',
  'imagesByTarget',
] as const;

export function editTarget(edit: TargetBatchEdit): CanvasTargetId | undefined {
  return 'targetId' in edit ? edit.targetId : undefined;
}

export function pdfPagesSnapshot(originalCount: number, pages: Partial<PdfPagesSnapshot>): PdfPagesSnapshot {
  const virtualPages = (pages.virtualPages ?? []).map((page) => page.paperConfig
    ? { ...page, paperConfig: { ...page.paperConfig } } : { ...page });
  const hiddenPages = [...new Set((pages.hiddenPages ?? []).filter((id) => Number.isSafeInteger(id) && id >= 1 && id <= originalCount))];
  hiddenPages.sort((a, b) => a - b);
  return { virtualPages, hiddenPages };
}

export function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((value, index) => sameValue(value, b[index]));
  }
  const aProto = Object.getPrototypeOf(a);
  const bProto = Object.getPrototypeOf(b);
  if (aProto !== Object.prototype && aProto !== null || bProto !== Object.prototype && bProto !== null) return false;
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord);
  if (aKeys.length !== Object.keys(bRecord).length) return false;
  return aKeys.every((key) => Object.hasOwn(bRecord, key) && sameValue(aRecord[key], bRecord[key]));
}

export function sameEntity<T extends { id: string }>(a: T | undefined, b: T | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if ('points' in a || 'points' in b) {
    if (!('points' in a) || !('points' in b)) return false;
    const left = a as T & Stroke;
    const right = b as T & Stroke;
    if (left.id !== right.id || left.targetId !== right.targetId || left.layerId !== right.layerId
      || left.authorUserId !== right.authorUserId || left.authorName !== right.authorName || left.via !== right.via || left.batchId !== right.batchId
      || left.updatedAt !== right.updatedAt || left.createdAt !== right.createdAt || left.dirty !== right.dirty
      || left.cluster_id !== right.cluster_id || left.pointerType !== right.pointerType
      || left.pressureGamma !== right.pressureGamma || !sameValue(left.bbox, right.bbox)
      || !sameValue(left.brush, right.brush) || left.points.length !== right.points.length) return false;
    for (let index = 0; index < left.points.length; index += 1) {
      const x = left.points[index];
      const y = right.points[index];
      if (x.x !== y.x || x.y !== y.y || x.pressure !== y.pressure || x.tiltX !== y.tiltX
        || x.tiltY !== y.tiltY || ('twist' in x ? x.twist : undefined) !== ('twist' in y ? y.twist : undefined)
        || x.timestamp !== y.timestamp) return false;
    }
    const x = left.transcription;
    const y = right.transcription;
    if (x !== y && (!x || !y || x.clusterId !== y.clusterId || x.text !== y.text || x.latex !== y.latex
      || x.source !== y.source || x.updatedAt !== y.updatedAt || x.strokeCount !== y.strokeCount
      || x.strokeHash !== y.strokeHash || !sameValue(x.bbox, y.bbox))) return false;
    return sameValue(left.snappedShape, right.snappedShape) && sameValue(left.rulerSnap, right.rulerSnap)
      && sameValue(left.shape, right.shape);
  }
  return sameValue(a, b);
}

export function workspaceIdForDocument(documents: readonly InkDocument[], docId: string): string {
  return documents.find(({ id }) => id === docId)?.parentWorkspaceId ?? docId;
}

export function workspaceIdForTarget(documents: readonly InkDocument[], targetId: CanvasTargetId): string {
  return workspaceIdForDocument(documents, documentIdForTarget(targetId));
}

export function historyWorkspaceId(state: InkStore, targetId?: CanvasTargetId, workspaceIdOverride?: string | null): string {
  return workspaceIdOverride ?? (targetId ? workspaceIdForTarget(state.documents, targetId) : state.activeTabId) ?? 'default';
}

type IncrementalStrokeChange = {
  previous: WeakRef<readonly Stroke[]>;
  removed: Stroke[];
  inserted: Stroke[];
};

const incrementalStrokeChanges = new WeakMap<object, IncrementalStrokeChange>();

/** Returns the store-recorded entity delta for an immutable stroke-array update. */
export function getIncrementalStrokeChanges(
  previous: readonly Stroke[] | undefined,
  current: readonly Stroke[],
): { removed: Stroke[]; inserted: Stroke[]; changed: boolean; recorded: boolean } {
  if (!previous) return { removed: [], inserted: [...current], changed: true, recorded: false };
  if (previous === current) return { removed: [], inserted: [], changed: false, recorded: false };
  const recorded = incrementalStrokeChanges.get(current as object);
  if (recorded?.previous.deref() === previous) return { ...recorded, changed: true, recorded: true };
  const currentById = new Map(current.map((stroke) => [stroke.id, stroke]));
  const previousById = new Map(previous.map((stroke) => [stroke.id, stroke]));
  const removed = previous.filter((stroke) => !currentById.has(stroke.id) || currentById.get(stroke.id) !== stroke);
  const inserted = current.filter((stroke) => !previousById.has(stroke.id) || previousById.get(stroke.id) !== stroke);
  return { removed, inserted, changed: removed.length > 0 || inserted.length > 0, recorded: false };
}

export function recordIncrementalStrokeChange(
  previous: readonly Stroke[] | undefined,
  current: readonly Stroke[],
  removed: readonly Stroke[],
  inserted: readonly Stroke[],
): void {
  if (!previous || previous === current) return;
  incrementalStrokeChanges.set(current as object, {
    previous: new WeakRef(previous),
    removed: [...removed],
    inserted: [...inserted],
  });
}

export function toolSnapshot({ activeTool, activeBrushPreset, activeWheelSlotIndex }: InkStore): ToolSnapshot {
  return { activeTool, activeBrushPreset, activeWheelSlotIndex };
}

export function isSelectionTool(tool: InkTool): boolean {
  return tool === 'select-lasso' || tool === 'select-rect';
}

export function sameSelection(before: readonly string[], after: readonly string[]): boolean {
  if (before.length !== after.length) return false;
  const ids = new Set(before);
  return after.every((id) => ids.has(id));
}

export function emptyPendingEntities(): PendingEntities {
  return {
    strokesByTarget: new Map(),
    notesByTarget: new Map(),
    clipsByTarget: new Map(),
    docRefsByTarget: new Map(),
    imagesByTarget: new Map(),
    pageFramesByTarget: new Map(),
    spatialLinks: new Map(),
    toolSets: new Map(),
  };
}

export function mergePendingRows<T extends { id: string }>(rows: T[], pending: Map<string, T | null>): T[] {
  return [...rows.filter(({ id }) => !pending.has(id)), ...[...pending.values()].filter((row): row is T => row !== null)];
}

export function queueChanges<T extends { id: string }>(
  queue: Map<string, T | null>,
  removed: Positioned<T>[],
  inserted: Positioned<T>[],
): void {
  for (const { entity } of removed) queue.set(entity.id, null);
  for (const { entity } of inserted) queue.set(entity.id, entity);
}

export function strokeEraseEdit(
  strokes: readonly Stroke[],
  replacementFor: (stroke: Stroke) => Stroke[] | undefined,
): TargetEdit<'strokesByTarget'> {
  const removed: Positioned<Stroke>[] = [];
  const inserted: Positioned<Stroke>[] = [];
  let next = 0;
  strokes.forEach((entity, index) => {
    const slices = replacementFor(entity);
    if (!slices) {
      next++;
      return;
    }
    removed.push({ entity, index });
    for (const slice of slices) inserted.push({ entity: slice, index: next++ });
  });
  return { collection: 'strokesByTarget', removed, inserted };
}

export function applyChanges<T extends { id: string }>(
  items: T[] | undefined,
  removed: Positioned<T>[],
  inserted: Positioned<T>[],
): T[] {
  const replacedIds = new Set<string>();
  for (let position = 0; position < removed.length; position += 1) replacedIds.add(removed[position].entity.id);
  for (let position = 0; position < inserted.length; position += 1) replacedIds.add(inserted[position].entity.id);

  const source = items ?? [];
  const survivors: T[] = [];
  for (let position = 0; position < source.length; position += 1) {
    const item = source[position];
    if (!replacedIds.has(item.id)) survivors.push(item);
  }
  if (inserted.length === 0) return survivors;

  const result: T[] = [];
  let survivorIndex = 0;
  for (let position = 0; position < inserted.length; position += 1) {
    const { entity, index } = inserted[position];
    if (index < result.length || index < 0 || !Number.isInteger(index)) {
      while (survivorIndex < survivors.length) result.push(survivors[survivorIndex++]);
      for (let remaining = position; remaining < inserted.length; remaining += 1) {
        result.splice(inserted[remaining].index, 0, inserted[remaining].entity);
      }
      return result;
    }
    const targetSurvivors = Math.min(index - result.length, survivors.length - survivorIndex);
    for (let count = 0; count < targetSurvivors; count += 1) result.push(survivors[survivorIndex++]);
    result.push(entity);
  }
  while (survivorIndex < survivors.length) result.push(survivors[survivorIndex++]);
  return result;
}

export function compareTargetRows(left: TargetRows, right: TargetRows): number {
  return left.createdAt - right.createdAt || left.id.localeCompare(right.id);
}

export function groupTargetRows<T extends TargetRows>(rows: T[]): ByTarget<T> {
  const items: ByTarget<T> = {};
  rows.sort(compareTargetRows);
  for (const row of rows) (items[row.targetId] ??= []).push(row);
  return items;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
