import type { ContextType } from 'react';
import type { MagneticSnapGuide } from '../../engine/magneticSnap';
import { useInkStore } from '../../store/useInkStore';
import type { getCollabRoomClient } from '../../store/collabStore';
import { getSpatialLinksForTarget, isDocRefSpatialLink, type SpatialAnchorTransform } from '../../store/spatialLinks';
import type { WorkspaceSyncContext } from '../../sync/workspaceSyncUiState';

export type WorkspaceSyncValue = ContextType<typeof WorkspaceSyncContext>;
export type ResolvedSpatialAnchor = ReturnType<typeof getSpatialLinksForTarget>[number];
export type CollabRoomHandle = ReturnType<typeof getCollabRoomClient>;
import type {
  ArtboardConfig,
  BBox,
  BrushPreset,
  CanvasImage,
  CanvasPageFrame,
  CanvasTargetId,
  DocRefCard,
  InkSelection,
  InkTool,
  LayerId,
  LayerMeta,
  MarkdownNote,
  PaperConfig,
  PdfClipCard,
  ShapeToolConfig,
  SnappedShape,
  Stroke,
  StrokePoint,
  WorkspaceSettings,
} from '../../types/ink';
import { center, rotateAround, scaleAround, snapRotationRadians, translate } from '../geometry';
import type { Camera, Matrix, Point } from '../geometry';
import type { LaserTrail } from '../laserTrail';
import { spatialAnchorSelectionId } from '../selection';
import { handlePoint } from '../SelectionBox';
import type { Handle } from '../SelectionBox';
import type { resolveStylusButtonAction } from '../stylusButtons';
import type { InkTileCache } from '../tileCache';

export interface InkCanvasProps {
  targetId: CanvasTargetId;
  paper?: PaperConfig;
  artboard?: ArtboardConfig;
  initialOrigin?: Point;
  onOriginChange?: (origin: Point) => void;
  onCameraChange?: (camera: Camera) => void;
  onUserInteract?: (camera: Camera) => void;
  zoom: number;
  onZoomChange?: (zoom: number) => void;
  finite?: boolean;
  finiteOrigin?: Point;
  onPan?: (dx: number, dy: number) => void;
  disabled?: boolean;
  offscreen?: boolean;
  readOnly?: boolean;
  paneId?: string;
  collabFocused?: boolean;
  collabPage?: number;
  darkPaper?: boolean;
  onClipSource?: (docId: string, page: number) => void;
  onPaperSettings?: () => void;
  onSpatialAnchorPreview?: (transforms?: readonly SpatialAnchorTransform[]) => void;
}

export type Gesture =
  | {
      kind: 'draw';
      stroke: Stroke;
      hold: StrokePoint;
      shift: boolean;
      magnetic?: SnapFeedback;
      snapped?: { shape: SnappedShape; anchor: Point; handle: Point; start: Point; label: Point };
    }
  | {
      kind: 'shape';
      stroke: Stroke;
      config: ShapeToolConfig;
      start: Point;
      distance: number;
      lastPublishedAt: number;
      magnetic?: SnapFeedback;
    }
  | { kind: 'laser'; trail: LaserTrail; lastPublishedAt: number }
  | { kind: 'erase'; last: Point; brush: BrushPreset }
  | { kind: 'pan'; startClient: Point; lastClient: Point; startOrigin: Point }
  | { kind: 'select'; points: Point[]; zoom: number; rect: boolean; buttonLasso: boolean }
  | { kind: 'transform'; handle: Handle; start: Point; box: BBox; moved: boolean; preview: SelectionTransform }
  | { kind: 'selection-outside'; startClient: Point; startWorld: Point; moved: boolean; preview: SelectionTransform };

export interface SelectionTransform {
  matrix: Matrix;
  angle: number | null;
  scale: number | null;
}

export interface SnapFeedback {
  guide: MagneticSnapGuide;
  point: Point;
  expiresAt?: number;
}

export interface WheelTransform {
  selectionIds: string[];
  pivot: Point;
  scale: number;
  radians: number;
  preview: SelectionTransform;
  timer?: ReturnType<typeof setTimeout>;
}

export type Crop = NonNullable<CanvasImage['crop']>;
export type StylusOverride = ReturnType<typeof resolveStylusButtonAction>;
export type SelectionOptions = NonNullable<
  Parameters<ReturnType<typeof useInkStore.getState>['setTargetSelection']>[2]
> & { additive?: boolean };

export interface MaskPeek {
  stroke: Stroke;
  layer: LayerId;
  opacity: number;
  target: number;
  from: number;
  startedAt: number;
  invalidateTiles: boolean;
}

export interface CanvasViewport {
  width: number;
  height: number;
  dpr: number;
}

export interface CanvasPointerState {
  id: number;
  type: string;
  x: number;
  y: number;
  time: number;
  moved: boolean;
  maskId?: string;
}

export type StackEntry =
  | { id: LayerId; kind: 'pdf' | 'cards' | 'notes' }
  | { id: string; kind: 'ink'; ids: Set<LayerId>; cache: InkTileCache; highlighter?: boolean; singleLayerId?: LayerId };

export interface CanvasObjects {
  strokes: Stroke[];
  notes: MarkdownNote[];
  clips: PdfClipCard[];
  docRefs: DocRefCard[];
  images: CanvasImage[];
  pageFrames: CanvasPageFrame[];
}

export interface EditableCanvasObjects {
  notes: MarkdownNote[];
  clips: PdfClipCard[];
  docRefs: DocRefCard[];
  images: CanvasImage[];
  pageFrames: CanvasPageFrame[];
}

export const identity = translate(0, 0);
export const initialTransform: SelectionTransform = { matrix: identity, angle: null, scale: null };
export const selectionWheelExclusions =
  'textarea, [contenteditable], .ink-note-content, .ink-selection-actions, .ink-math-answer, [data-wheel-zone]';
export const fullCrop: Crop = { x: 0, y: 0, width: 1, height: 1 };
export const shapeNames = {
  line: '直线',
  arrow: '箭头',
  circle: '圆',
  ellipse: '椭圆',
  rectangle: '矩形',
  square: '正方形',
  triangle: '三角形',
};
export const holdGuideDuration = 450;
export const holdGuideFade = 150;
export const noStrokes: Stroke[] = [];
export const noSelectionIds: string[] = [];
export const noDocRefs: DocRefCard[] = [];
export const noPageFrames: CanvasPageFrame[] = [];
export const pageFrameOverscan = 160;
/** Time-machine diff tints: strokes only in the snapshot (removed since) vs. strokes added since. */
export const DIFF_REMOVED_COLOR = '#DC2626';
export const DIFF_ADDED_COLOR = '#059669';
/** Default region (target units) when a link target is picked with a single click on a canvas. */
export const LINK_CLICK_SIZE = { width: 160, height: 80 };
export const noHiddenStrokes: ReadonlySet<string> = new Set();
export const brushKinds = new Set<InkTool>([
  'gel',
  'fountain',
  'ballpoint',
  'pencil',
  'highlighter',
  'engineering',
  'neon',
  'eraser',
]);
export const maskTapDistance = 5;
export const maskTapDuration = 350;
export const maskPeekMinOpacity = 0.14;
export const buttonLabels = { eraser: '橡皮', lasso: '套索', pan: '平移', highlighter: '荧光笔', undo: '撤销' };

export const isObjectOnlyLayer = (layer: LayerMeta): boolean =>
  layer.autoKey === 'base' ||
  layer.autoKey === 'images' ||
  layer.autoKey === 'text' ||
  layer.autoKey === 'ai-notes' ||
  Boolean(layer.isPdfImportLayer);

export const isSelect = (tool: InkTool): boolean =>
  tool === 'select-lasso' || tool === 'lasso' || tool === 'select-rect';

export const clampZoom = (zoom: number, minimum = 0.1): number =>
  Number.isFinite(zoom) ? Math.min(5, Math.max(minimum, zoom)) : 1;

export const clampCameraCoordinate = (value: number): number =>
  Number.isFinite(value) ? Math.max(-1e7, Math.min(1e7, value)) : 0;

export const sanitizeCamera = (camera: Camera, minimumZoom = 0.1): Camera => ({
  x: clampCameraCoordinate(camera.x),
  y: clampCameraCoordinate(camera.y),
  zoom: clampZoom(camera.zoom, minimumZoom),
});

export const boxesIntersect = (a: BBox, b: BBox): boolean =>
  a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;

export function inlineMathEnabled(settings: WorkspaceSettings & { mathNotesEnabled?: boolean }): boolean {
  return settings.mathNotesEnabled ?? settings.mathAutoEval ?? true;
}

export function getTransform(
  g: Extract<Gesture, { kind: 'transform' }>,
  p: Point,
  shift: boolean,
): SelectionTransform {
  const dx = p.x - g.start.x;
  const dy = p.y - g.start.y;
  if (g.handle === 'move') return { matrix: translate(dx, dy), angle: null, scale: null };
  if (g.handle === 'rotate') {
    const c = center(g.box);
    const rotation = Math.atan2(p.y - c.y, p.x - c.x) - Math.atan2(g.start.y - c.y, g.start.x - c.x);
    const normalized = Math.atan2(Math.sin(rotation), Math.cos(rotation));
    const snapped = snapRotationRadians(normalized, shift);
    return { matrix: rotateAround(c, snapped.radians), angle: Math.round(snapped.degrees), scale: null };
  }
  const edge = handlePoint(g.box, g.handle);
  const anchor = { x: g.box.minX + g.box.maxX - edge.x, y: g.box.minY + g.box.maxY - edge.y };
  const vx = edge.x - anchor.x;
  const vy = edge.y - anchor.y;
  let a = vx ? Math.max(0.05, 1 + dx / vx) : 1;
  let d = vy ? Math.max(0.05, 1 + dy / vy) : 1;
  if (vx && vy && !shift) a = d = Math.max(0.05, 1 + (dx * vx + dy * vy) / (vx * vx + vy * vy));
  return { matrix: scaleAround(anchor, a, d), angle: null, scale: Math.sqrt(a * d) };
}

export function readSelection(targetId: CanvasTargetId, ids: readonly string[]): InkSelection {
  const state = useInkStore.getState();
  const selected = new Set(ids);
  const filter = <T extends { id: string }>(items: T[] | undefined) =>
    items?.filter(({ id }) => selected.has(id)) ?? [];
  const docRefs = filter(state.docRefsByTarget[targetId]);
  return {
    strokes: filter(state.strokesByTarget[targetId]),
    notes: filter(state.notesByTarget[targetId]),
    images: filter(state.imagesByTarget[targetId]),
    clips: filter(state.clipsByTarget[targetId]),
    pageFrames: filter(state.pageFramesByTarget[targetId]),
    ...(docRefs.length ? { docRefs } : {}),
  };
}

export function readSelectedAnchors(targetId: CanvasTargetId, ids: readonly string[]) {
  const selected = new Set(ids);
  return getSpatialLinksForTarget(useInkStore.getState().spatialLinks, targetId).filter(
    (anchor) => !isDocRefSpatialLink(anchor.link) && selected.has(spatialAnchorSelectionId(anchor)),
  );
}

export function cropPoint(image: CanvasImage, p: Point): Point {
  const rotation = image.rotation ?? 0;
  const x = p.x - image.x;
  const y = p.y - image.y;
  const v = -x * Math.sin(rotation) + y * Math.cos(rotation);
  const u = x * Math.cos(rotation) + y * Math.sin(rotation) - v * Math.tan(image.skew ?? 0);
  const unit = (n: number) => Math.max(0, Math.min(1, n));
  return { x: unit(u / image.width), y: unit(v / image.height) };
}

export function clampFiniteStrokeBBox(bbox: BBox, pageBounds: BBox, pad: number): BBox {
  const clamp = (value: number, min: number, max: number) => Math.max(min - pad, Math.min(max + pad, value));
  return {
    minX: clamp(bbox.minX, pageBounds.minX, pageBounds.maxX),
    minY: clamp(bbox.minY, pageBounds.minY, pageBounds.maxY),
    maxX: clamp(bbox.maxX, pageBounds.minX, pageBounds.maxX),
    maxY: clamp(bbox.maxY, pageBounds.minY, pageBounds.maxY),
  };
}
