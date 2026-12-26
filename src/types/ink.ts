import type { MathResultFormat } from '../engine/mathNotes';
import type { DockLayoutPreset, DockNode } from '../store/dockLayout';

/** Persisted target keys. PDF page numbers are one-based. */
export type CanvasTargetId =
  | `board:${string}`
  | `doc:${string}`
  | `workspace-canvas:${string}:${string}`
  | `pdf-page:${string}:${number}`
  | `docx-page:${string}:${number}`
  | `pdf-scratch-page:${string}:${number}`
  | `pdf-scratch-doc:${string}`;

export type LayerId = string;
export type LayerMode = 'auto' | 'manual';
export type AutoLayerKey = 'base' | 'images' | 'highlighter' | 'pencil' | 'gel' | 'fountain' | 'engineering' | 'neon' | 'shape' | 'text' | 'ai-notes';
export interface InkAuthorship {
  authorUserId?: string;
  authorName?: string;
}

export interface LayerMeta {
  id: LayerId;
  name: string;
  visible: boolean;
  locked: boolean;
  opacity: number;
  isAiLayer?: boolean;
  isPdfImportLayer?: boolean;
  autoKey?: AutoLayerKey;
  system?: boolean;
  /** Shared layers are visible to workspace collaborators. Private drafts remain author-only. */
  visibility?: 'shared' | 'private';
  ownerUserId?: string;
}

/** A pen sample in target coordinates, with pressure in [0, 1] and tilt in degrees. */
export interface StrokePoint {
  x: number;
  y: number;
  pressure: number;
  tiltX: number;
  tiltY: number;
  timestamp: number;
}

export const solidPenKinds = ['gel', 'fountain', 'ballpoint'] as const;
export type BrushKind = typeof solidPenKinds[number] | 'pencil' | 'highlighter' | 'engineering' | 'neon' | 'eraser';
export type InkEngineVersion = 1 | 2;
export function isSolidPen(kind: BrushKind): kind is typeof solidPenKinds[number] {
  return solidPenKinds.some((pen) => pen === kind);
}
export type EngineeringSubMode = 'dashed' | 'dotted' | 'arrow';
export type EraserMode = 'stroke' | 'partial';
export type InkTool = BrushKind | 'pan' | 'lasso' | 'select-lasso' | 'select-rect' | 'note' | 'clip' | 'laser' | 'shape';

/** Tool types that can appear in a universal wheel slot (excluding brush kinds). */
export type WheelToolKind = 'eraser' | 'select-lasso' | 'select-rect' | 'clip' | 'pan' | 'note' | 'laser';

export type ShapeToolKind = 'rect' | 'rounded-rect' | 'ellipse' | 'line' | 'arrow' | 'triangle';
export type ShapeFillMode = 'stroke' | 'fill' | 'both';

export interface ShapeToolConfig {
  shapeKind: ShapeToolKind;
  fillMode: ShapeFillMode;
  color: string;
  fillColor?: string;
  strokeWidth: number;
  opacity: number;
  maskReveal?: boolean;
}

export interface LaserToolConfig {
  color: string;
  size: number;
}

export type WheelSlotConfig =
  | { slotId: string; kind: 'brush'; brushId: string; preset?: BrushPreset }
  | { slotId: string; kind: 'shape'; shapeConfig: ShapeToolConfig }
  | { slotId: string; kind: 'tool'; tool: WheelToolKind; laserConfig?: LaserToolConfig; eraserMode?: EraserMode; eraserSize?: number };

/** Size is in target units. Opacity and smoothing range from 0 to 1. */
export interface BrushPreset {
  id: string;
  name: string;
  kind: BrushKind;
  color: string;
  size: number;
  opacity: number;
  smoothing: number;
  pressureGamma?: number;
  engineVersion?: InkEngineVersion;
  engineeringSubMode?: EngineeringSubMode;
  eraserMode?: EraserMode;
}

export type SnappedShapeKind = 'line' | 'arrow' | 'circle' | 'ellipse' | 'rectangle' | 'square' | 'triangle';

/** Geometry in target coordinates, with ellipse radii and rotation in radians when applicable. */
export interface SnappedShape {
  kind: SnappedShapeKind;
  points: Array<{ x: number; y: number }>;
  center?: { x: number; y: number };
  rx?: number;
  ry?: number;
  angle?: number;
}

export interface ShapeStrokeData {
  kind: ShapeToolKind;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  fillMode: ShapeFillMode;
  strokeColor: string;
  fillColor: string;
  strokeWidth: number;
  opacity: number;
  maskReveal?: boolean;
  revealed?: boolean;
  cornerRadius?: number;
  rotation?: number;
}

/** An axis-aligned bounding box in target coordinates. */
export interface BBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface InkTranscription {
  clusterId: string;
  text: string;
  latex?: string | null;
  source: 'local-ocr' | 'cloud-vlm';
  bbox: BBox;
  updatedAt: number;
  strokeCount?: number;
  strokeHash?: string;
  /** @deprecated Legacy payloads are stripped on read and write. */
  strokeIds?: string[];
}

export interface Stroke extends InkAuthorship {
  id: string;
  targetId: CanvasTargetId;
  layerId: LayerId;
  via?: 'gui' | 'mcp' | 'api';
  batchId?: string;
  /** The preset at draw time, so later preset edits preserve existing ink. */
  brush: BrushPreset;
  engineVersion?: InkEngineVersion;
  pointerType?: 'pen' | 'mouse' | 'touch';
  pressureGamma?: number;
  points: StrokePoint[];
  snappedShape?: SnappedShape;
  /** Endpoint override for ruler smoothing, with the original samples kept in points. */
  rulerSnap?: { start: { x: number; y: number }; end: { x: number; y: number } };
  shape?: ShapeStrokeData;
  bbox: BBox;
  /** Target-local grouping for a later recognition pass. */
  cluster_id: string | null;
  /** Marks ink pending recognition. */
  dirty: boolean;
  transcription?: InkTranscription;
  transcriptionFingerprint?: string;
  createdAt: number;
  updatedAt: number;
}

export type PaperPattern = 'blank' | 'ruled' | 'dot-ruled' | 'dot' | 'grid' | 'engineering' | 'isometric' | 'cornell';
export type PaperTone =
  | 'auto'
  | 'kokuyo'
  | 'cream'
  | 'white'
  | 'mist'
  | 'sage'
  | 'ice'
  | 'blush'
  | 'kraft'
  | 'dark'
  | 'chalkboard'
  | 'blueprint'
  | 'sepia'      // legacy alias -> cream-compatible warm paper
  | 'soft-gray'; // legacy alias -> mist-compatible cool gray

export interface PaperConfig {
  pattern: PaperPattern;
  tone: PaperTone;
  spacing: number;
  opacity: number;
  customBgColor?: string;
  customLineColor?: string;
}

export type StylusButtonAction = 'eraser' | 'pan' | 'lasso' | 'highlighter' | 'undo' | 'none';

export interface StylusSettings {
  pressureGamma: number;
  smoothing: number;
  palmRejection: boolean;
  allowMouseAndTouchDraw: boolean;
  sideButton1: StylusButtonAction;
  sideButton2: StylusButtonAction;
  tailEraser: StylusButtonAction;
  holdToSnapEnabled: boolean;
  holdToSnapDelayMs: number;
  previewLegacyWithV2?: boolean;
}

/** A positioned Markdown note attached to a board, PDF page, or scratchpad. */
export interface MarkdownNote extends InkAuthorship {
  id: string;
  targetId: CanvasTargetId;
  layerId?: LayerId;
  x: number;
  y: number;
  width: number;
  height: number;
  content: string;
  collapsed: boolean;
  fontSize?: number;
  lineHeight?: number | 'paper';
  color?: string;
  rotation?: number;
  skew?: number;
  createdAt: number;
  updatedAt: number;
}

/** An image placed on a target, linked to the source PDF rectangle and one-based page. */
export interface PdfClipCard extends InkAuthorship {
  id: string;
  targetId: CanvasTargetId;
  layerId?: LayerId;
  sourceDocId: string;
  sourcePage: number;
  sourceLabel?: string;
  sourceRect: BBox;
  imageDataUrl: string;
  imageSha256?: string;
  imageMime?: string;
  imageBytes?: number;
  imageBlobHash?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation?: number;
  skew?: number;
  createdAt: number;
}

export type DocRefSizePreset = 'S' | 'M' | 'L';
export type DocRefPreviewMode = 'crop' | 'fit';

export interface DocRefCard extends InkAuthorship {
  id: string;
  targetId: CanvasTargetId;
  layerId?: LayerId;
  docId: string;
  titleSnapshot: string;
  x: number;
  y: number;
  width: number;
  height: number;
  previewMode?: DocRefPreviewMode;
  previewHeight?: number;
  preset?: DocRefSizePreset;
  rotation?: number;
  createdAt: number;
  updatedAt: number;
}

export interface CanvasImage extends InkAuthorship {
  id: string;
  targetId: CanvasTargetId;
  layerId?: LayerId;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation?: number;
  skew?: number;
  crop?: { x: number; y: number; width: number; height: number };
  imageDataUrl: string;
  imageSha256?: string;
  imageMime?: string;
  imageBytes?: number;
  imageBlobHash?: string;
  createdAt: number;
}

export interface CanvasPageFrame extends InkAuthorship {
  id: string;
  targetId: CanvasTargetId;
  layerId?: LayerId;
  /** Source PDF document ID. The frame stores a reference to the source. */
  docId: string;
  /** One-based source page number. */
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Radians, using the same convention as other canvas cards. */
  rotation?: number;
  z: number;
  createdAt: number;
}

export interface InkSelection {
  strokes: Stroke[];
  images: CanvasImage[];
  notes: MarkdownNote[];
  clips: PdfClipCard[];
  docRefs?: DocRefCard[];
  pageFrames: CanvasPageFrame[];
}

export type WorkspaceMode = 'board' | 'pdf' | 'docx';
export type PenBoxDock = 'bottom' | 'left' | 'right';
export type PenBoxStyle = 'wheel' | 'capsule';

/** Top-left of the floating pen wheel in `.ink-workspace` coordinates (CSS px). */
export interface WheelPosition {
  x: number;
  y: number;
}
export type ScratchpadScope = 'page' | 'document';

export type UiScalePercent = 100 | 110 | 120;

export interface ThemeSettings {
  mode: 'light' | 'dark';
  accentColor: string;
  /** UI scale percentage: 100% (standard), 110% (comfortable, recommended), or 120% (large). */
  uiScale: UiScalePercent;
}

export type ArtboardPreset = 'infinite' | 'a4-portrait' | 'a4-landscape' | 'a3-portrait' | '16:9' | '4:3' | 'custom';

export interface ArtboardConfig {
  preset: ArtboardPreset;
  width: number;
  height: number;
  x?: number;
  y?: number;
}

export interface Folder {
  id: string;
  name: string;
  parentId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ScratchpadCamera {
  x: number;
  y: number;
  zoom: number;
}

export interface ReadingState {
  page: number;
  /** Normalized vertical scroll position within the active page frame. */
  offsetRatio?: number;
  scrollY: number;
  zoom: number;
  cameraX: number;
  cameraY: number;
  /** PDF/DOCX margin in page pixels. An absent value inherits the global preference. */
  marginPx?: number;
  scratchpadOpen: boolean;
  scratchpadSplitRatio: number;
  pageScratchpadCameras?: Record<number, ScratchpadCamera>;
  docScratchpadCamera?: ScratchpadCamera;
}

export interface VirtualPdfPage {
  id: number;
  afterPage: number;
  paper: PaperPattern;
  paperConfig?: PaperConfig;
}

export interface InkDocument {
  id: string;
  externalOrigin?: ExternalFileOrigin;
  parentWorkspaceId?: string | null;
  workspace?: StudyWorkspaceConfig;
  toolWheel?: WorkspaceToolWheel;
  title: string;
  description?: string;
  kind: WorkspaceMode;
  folderId: string | null;
  tags: string[];
  starred: boolean;
  pinned: boolean;
  trashedAt: number | null;
  coverDataUrl: string | null;
  coverBlobSha256?: string | null;
  sourceSha256: string | null;
  sourceLocalOnly?: boolean;
  thumbnailPacks?: { pdfSha256: string; batches: string[] };
  pageCount: number;
  syncState: 'local-only' | 'synced' | 'cloud-only' | 'pinned-offline' | 'syncing' | 'unsynced' | 'error';
  pinnedOffline?: boolean;
  onDemandCachedAt?: number | null;
  syncError?: string;
  readingState: ReadingState;
  lastOpenedAt: number;
  createdAt: number;
  updatedAt: number;
  paper?: PaperConfig;
  paperOverride?: PaperConfig;
  scratchpadPaperOverride?: PaperConfig;
  layers?: LayerMeta[];
  layerMode?: LayerMode;
  activeLayerId?: LayerId;
  artboard?: ArtboardConfig;
  virtualPages?: VirtualPdfPage[];
  /** Sorted, unique 1-based IDs of original PDF pages hidden from the visible order. */
  hiddenPages?: number[];
  frames?: unknown[];
  clusters?: unknown[];
}

export type AttachmentKind = 'video' | 'image' | 'web';
export type WorkspaceResourceKind = 'pdf' | 'docx' | 'canvas' | 'companion' | 'blockdoc' | AttachmentKind;

/** Coordinates are fractions of the original image, independent of zoom and pane size. */
export interface ImageAnnotation {
  id: string;
  kind: 'ink' | 'highlight' | 'pin';
  points: { x: number; y: number }[];
}

export interface WorkspaceResourceGroup {
  id: string;
  name: string;
  parentId?: string | null;
  collapsed?: boolean;
  order: number;
  externalMount?: ExternalFolderMount;
}

export interface ExternalFolderMount {
  provider: 'baidu' | 'webdav';
  connectionId?: string;
  remotePath: string;
  label?: string;
  mountedAt?: number;
}

export interface ExternalFileOrigin {
  provider: 'baidu' | 'webdav';
  connectionId?: string;
  remotePath: string;
  fsId?: string | number;
  fileName?: string;
  size?: number;
}

export interface ExternalDriveSource {
  provider: 'baidu' | 'webdav';
  connectionId?: string;
  fsId?: string;
  path: string;
  size?: number;
  label?: string;
}

export interface WorkspaceResource {
  id: string;
  kind: WorkspaceResourceKind;
  externalSource?: ExternalDriveSource;
  externalOrigin?: ExternalFileOrigin;
  sourceLocalOnly?: boolean;
  sourceBytes?: number;
  blockDoc?: import('../blocknote/blockModel').BlockDocData;
  /** SHA-256 key in the existing source blob store. */
  blobId?: string;
  mimeType?: string;
  url?: string;
  annotations?: ImageAnnotation[];
  docId?: string;
  targetId?: CanvasTargetId;
  /** Existing storage target used by this workspace canvas without copying its content. */
  legacyTargetId?: CanvasTargetId;
  label: string;
  groupId?: string | null;
  order?: number;
  paperOverride?: PaperConfig;
  artboard?: ArtboardConfig;
  sourceType?: 'pdf' | 'pptx' | 'docx' | 'canvas' | 'companion';
  /** Content digest before conversion when the stored source uses a different format. */
  originalSourceSha256?: string;
  createdAt: number;
}

export type MultiPaneLayoutPreset = 'single' | 'split-2' | 'split-3-t' | 'split-3-col';

export interface WorkspacePaneSlot {
  paneId: string;
  resourceId: string;
  companionMode?: 'page' | 'canvas';
  activeCanvasResourceId?: string;
  companionDocId?: string;
  companionScope?: 'page' | 'doc';
  pinnedPage?: { docId: string; pageId: number; pageNumber: number } | null;
}

export interface MultiPaneRatios {
  'split-2': [number, number];
  'split-3-t': { leftWidth: number; leftTopHeight: number };
  'split-3-col': [number, number, number];
}

export interface StudyWorkspaceConfig {
  version: 1;
  mode?: 'quick-pdf' | 'workspace';
  isStudyWorkspace: true;
  legacyRootSourceDetached?: boolean;
  detachedSourceSha256?: string;
  removedLegacyTargets?: CanvasTargetId[];
  layout: MultiPaneLayoutPreset;
  ratios: MultiPaneRatios;
  panes: WorkspacePaneSlot[];
  focusedPaneId: string;
  focusedDocId: string | null;
  resources: WorkspaceResource[];
  groups?: WorkspaceResourceGroup[];
  dockRoot?: DockNode;
  activeGroupId?: string;
  dockPreset?: DockLayoutPreset;
}

export type SpatialAnchorKind = 'pdf-region' | 'canvas-selection' | 'clip' | 'note' | 'document'
  | 'video-timestamp' | 'image-region' | 'web-anchor';

export interface SpatialAnchor {
  docId: string;
  targetId: CanvasTargetId;
  bbox: BBox;
  elementIds?: string[];
  kind: SpatialAnchorKind;
  resourceId?: string;
  timestampSec?: number;
  url?: string;
  scrollY?: number;
  pageNumber?: number;
  badgeOffset?: { dx: number; dy: number };
}

export interface SpatialLink {
  id: string;
  workspaceId: string;
  from: SpatialAnchor;
  to: SpatialAnchor;
  kind: 'clip' | 'link';
  label?: string;
  createdAt: number;
}

export interface LinkingDraft {
  workspaceId: string;
  source: SpatialAnchor;
  suggestedLabel: string;
}

export interface NavHistoryEntry {
  workspaceId: string;
  destinationWorkspaceId?: string;
  paneId?: string;
  docId?: string;
  resourceId?: string;
  targetId?: CanvasTargetId;
  pageNumber?: number;
  camera?: ScratchpadCamera;
  scrollTop?: number;
  label: string;
  timestamp: number;
}

export type SnapshotKind = 'auto' | 'manual' | 'safety';

export interface SnapshotSummary {
  strokesDelta: number;
  notesDelta: number;
  clipsDelta: number;
  docRefsDelta?: number;
  pageFramesDelta?: number;
  linksDelta: number;
  totalStrokes: number;
  totalNotes: number;
  totalClips: number;
  totalDocRefs?: number;
  totalPageFrames?: number;
  totalLinks: number;
}

export interface WorkspaceSnapshotPayload {
  rootDoc: Partial<InkDocument>;
  childDocs: InkDocument[];
  strokesByTarget: Record<string, Stroke[]>;
  notesByTarget: Record<string, MarkdownNote[]>;
  clipsByTarget: Record<string, PdfClipCard[]>;
  docRefsByTarget?: Record<string, DocRefCard[]>;
  pageFramesByTarget?: Record<string, CanvasPageFrame[]>;
  imagesByTarget: Record<string, CanvasImage[]>;
  spatialLinks: SpatialLink[];
}

export interface WorkspaceSnapshotMetadata {
  id: string;
  workspaceId: string;
  kind: SnapshotKind;
  label: string;
  createdAt: number;
  summary?: SnapshotSummary;
  storageSource?: 'local' | 'cloud';
  byteSize?: number;
  storageBacked?: boolean;
}

export interface WorkspaceSnapshot extends WorkspaceSnapshotMetadata {
  summary: SnapshotSummary;
  payload: WorkspaceSnapshotPayload;
  cloudOnly?: false;
}

export type CompressedWorkspaceSnapshotEntry = Omit<WorkspaceSnapshot, 'payload'> & {
  payloadGzip: Uint8Array<ArrayBuffer>;
};

export type WorkspaceSnapshotEntry = WorkspaceSnapshot | CompressedWorkspaceSnapshotEntry | (WorkspaceSnapshotMetadata & {
  storageSource: 'cloud';
  cloudOnly: true;
});

export type StoredWorkspaceSnapshotEntry = WorkspaceSnapshotEntry;

export interface TimeMachinePreviewState {
  workspaceId: string;
  snapshot: WorkspaceSnapshot;
  showDiff: boolean;
}

export interface WorkspaceToolWheel {
  wheelSlots: WheelSlotConfig[];
  brushSlots: BrushPreset[];
  activeTool: InkTool;
  activeBrushId: string;
  activeWheelSlotIndex?: number;
  activeToolSetId?: string;
}

export interface ToolSet {
  id: string;
  name: string;
  icon: 'math' | 'paper' | 'chalkboard' | 'custom';
  description?: string;
  builtIn?: boolean;
  wheelSlots: WheelSlotConfig[];
  brushSlots: BrushPreset[];
  suggestedPaper?: Partial<PaperConfig>;
  createdAt: number;
  updatedAt: number;
}

export interface WorkspaceDockSession {
  dockRoot: DockNode;
  activeGroupId: string;
  dockPreset?: DockLayoutPreset;
}

export interface RemoteSessionState {
  id: '__session_state__';
  kind: 'session-state';
  view: 'library' | 'workspace';
  activeWorkspaceId: string | null;
  openWorkspaceIds: string[];
  activeDocId?: string | null;
  activePage?: number | null;
  dockLayouts?: Record<string, WorkspaceDockSession>;
  updatedAt: number;
  deviceId: string;
}

export type MathAutoMode = 'silent-suggest' | 'off' | 'always';
export type WheelZoomSensitivity = 'fine' | 'normal' | 'fast';

export interface WorkspaceSettings {
  syncMode?: 'local' | 'cloud' | 'self-hosted';
  defaultSyncMode?: 'cloud' | 'local';
  startupBehavior?: 'restore_last' | 'always_bookshelf';
  onDemandCacheMaxBytes?: number;
  onDemandCacheTtlDays?: number;
  handedness: 'left' | 'right';
  wheelZoomSensitivity?: WheelZoomSensitivity;
  copyWithPaperBackground?: boolean;
  singleKeyShortcutsEnabled?: boolean;
  thumbnailConcurrency: number;
  syncEnabled: boolean;
  minimizeToTray?: boolean;
  serverUrl: string;
  authToken: string;
  refreshToken?: string;
  accountId?: string;
  accountProfile?: { name?: string; username?: string; avatarUrl?: string };
  snapshotInterval: number;
  ocrProvider: 'disabled' | 'rapidocr' | 'pix2text';
  mathAutoEval: boolean;
  mathAutoMode?: MathAutoMode;
  autoLearnHandwriting?: boolean;
  mathResultFormat: MathResultFormat;
  /** Optional self-hosted OCR endpoint for the web build; falls back to `VITE_INKOS_OCR_URL`. */
  ocrBackendUrl?: string;
}

export interface InkPreferences {
  settingsVersion?: number;
  workspaceMode: WorkspaceMode;
  workspaceSidebarOpen: boolean;
  workspaceSidebarWidth: number;
  zenMode: boolean;
  activeTool: InkTool;
  activeBrushPreset: BrushPreset;
  brushSlots: BrushPreset[];
  wheelSlots?: WheelSlotConfig[];
  activeWheelSlotIndex?: number;
  boardPaper: PaperConfig;
  scratchpadPaper: PaperConfig;
  syncScratchpadPaper: boolean;
  pdfMarginPx: number;
  scratchpadOpen: boolean;
  scratchpadScope: ScratchpadScope;
  selectionLockStrokeWidth: boolean;
  selectionColors: string[];
  magneticSnapEnabled: boolean;
  layers: LayerMeta[];
  layerMode: LayerMode;
  activeLayerId?: LayerId;
  stylusSettings: StylusSettings;
  themeSettings: ThemeSettings;
  penBoxDock: PenBoxDock;
  penBoxStyle: PenBoxStyle;
  wheelPosition: WheelPosition | null;
  /** Most recent colors first, normalized `#RRGGBB`, at most six. */
  recentColors: string[];
  workspaceSettings: WorkspaceSettings;
}
