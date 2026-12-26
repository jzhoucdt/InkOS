import { memo, useCallback, useContext, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { DragEvent, PointerEvent as ReactPointerEvent } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { recordInkDiagnosticFrame, recordInkDiagnosticInput } from '../runtime/desktopDiagnostics';
import { useShallow } from 'zustand/react/shallow';
import { collectLeftExpressionStrokes, detectTrailingEquals, resolveHandwrittenMathPipeline } from '../engine/handwrittenMath';
import { appendStrokeContactPoint, filterCoalescedMicroNoise, isValidCoalescedPoint } from '../engine/inkFilter';
import { buildPredictedStrokePoints } from '../engine/inkPrediction';
import { getWorkspaceOcrBackend } from '../engine/localOcr';
import type { MathNoteResult } from '../engine/mathNotes';
import { learnHandwritingFromAcceptedMath } from '../engine/personalGlyphBank';
import { snapBoundsTranslation, snapLine, type MagneticSnapGuide, type MagneticSnapOptions } from '../engine/magneticSnap';
import { maximumStrokeRadius, rulerSmoothingThreshold } from '../engine/pressure';
import { pointInShapeFill, rotateShapePoint, shapeDragPreview, shapeMaskBadge, shapeStrokePoints } from '../engine/shapeStroke';
import { computePointsBBox } from '../engine/spatialIndex';
import { shouldUseInkEngineV2 } from '../engine/v2';
import { canonicalizeStrokePoint } from '../engine/v2/profiles';
import { adjustSnappedShape, recognizeShapeWithGuide, snapRecognizedShape } from '../engine/shapeSnap';
import { AI_AUTHOR_KEY, authorFilterHelper, getIncrementalStrokeChanges, selectDocumentLayers, strokesWithErasePreview, useInkStore } from '../store/useInkStore';
import { getCollabRoomClient, registerLiveViewportCapturer, useCollabStore } from '../store/collabStore';
import { resolveMathAutoMode } from '../store/libraryState';
import { autoLayerIdForBrush, autoLayerIdForStroke, isWritableLayer, resolveManualLayer } from '../store/layers';
import { documentIdForTarget } from '../sync/syncClient';
import { strokeFadeOpacity, WorkspaceSyncContext } from '../sync/workspaceSyncUiState';
import { MarkdownNoteLayer } from '../components/MarkdownNoteLayer';
import { SpatialLinkLayer } from '../components/SpatialLinkLayer';
import { regionAroundPoint, useSpatialLinkContext } from '../components/spatialLinkContext';
import { PageFrameCard } from '../pdf/PageFrameCard';
import { insertImportedPageFrames, PDF_PAGE_FRAME_MIME, takePageFrameDrag } from '../pdf/canvasPageFrameImport';
import { listPdfPages } from '../pdf/pdfPageOrder';
import { PdfRasterPriority } from '../pdf/pdfRasterPool';
import { createDocRefSpatialLink, formatSpatialAnchorLabel, getSpatialLinksForTarget, isDocRefSpatialLink, linksForTarget,
  type SpatialAnchorTransform } from '../store/spatialLinks';
import { openDocumentReference } from '../store/spatialLinkNavigation';
import { DOC_REF_MIME } from '../store/docRefCards';
import { computeTargetStrokeDiff } from '../store/timeMachine';
import { collectWorkspaceDocIds, targetBelongsToWorkspace } from '../store/workspaceModel';
import { prepareStrokeGeometry } from '../workers/inkGeometry';
import type { ArtboardConfig, BBox, BrushPreset, CanvasImage, CanvasPageFrame, CanvasTargetId, DocRefCard, InkDocument, InkSelection, InkTool, LayerId, LayerMeta,
  PaperConfig, ShapeStrokeData, ShapeToolConfig, SnappedShape, Stroke, StrokePoint, WorkspaceSettings } from '../types/ink';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { pulseGlassMotion } from '../ui/glass/glassEngine';
import { useInkWritingLock } from '../ui/glass/useInkWritingLock';
import { acquireActiveLasso, getActiveLassoOwner, isOtherLassoActive, releaseActiveLasso } from './activeLassoLock';
import { CanvasStrokeIndex } from './canvasStrokeIndex';
import { createNibLocateState, resetNibLocate, shouldLocateNib } from './nibLocate';
import { createCanvasImage, copySelection, readClipboard, renderRegionCopyPng, renderSelectionCopyPng } from './clipboard';
import { isNativeSelectionDragActive, stageSelectionNativeDrag, startSelectionNativeDrag, type StagedSelectionDrag } from './selectionNativeDrag';
import { isWithinStationarySlop, selectionLiftTiming } from './selectionLift';
import { isEditing, useCanvasTargetInteraction, type CanvasCommands } from './canvasInteraction';
import { CollabOverlay } from './CollabOverlay';
import { canvasViewport, fitCanvasViewport, isPresentationLocked, pauseFollowingViewport, publishRoomViewport, useFollowCamera } from './collabViewport';
import { applyMatrix, applyStrokeBrushPatch, boxCorners, center, emptySelection, flipMatrix, getSelectionBounds, invertMatrix, multiplyMatrix, objectCorners,
  pointInPolygon, rotateAround, scaleAround, screen, snapRotationRadians, strokeBounds, transformSelection, translate, world } from './geometry';
import type { Camera, Matrix, Point } from './geometry';
import { hitInkStrokeColor, inkHitRadius, registerInkColorSampler } from './inkEyedropper';
import { appendLaserPoint, paintLaserTrails, type LaserTrail } from './laserTrail';
import { LiveInkLayer } from './liveInk';
import { computeMathBubblePosition, createComplexMathFallback, createMathAnswer, DismissMathAnswerButton,
  MathAnswerConfirmation, toggleMathAnswerPreview } from './mathAnswerBubble';
import type { MathAnswer, MathAnswerContext } from './mathAnswerBubble';
import { handwrittenMathOptions, MathAnswerEditor } from './MathAnswerEditor';
import { notePlacementOnPaper } from './notePaper';
import { TouchNavigation } from './palmRejection';
import { createPaperSnapResolver, getArtboardBounds, isDarkPaper, renderArtboard, renderPaper, resolvePaperForTheme } from './paperRenderer';
import { applyModifierSelection, areaSelectionIds, areaSpatialAnchorIds, backgroundCardsInPaintOrder, foregroundSelectionIds, getSpatialSelectionBounds, selectedElementIds,
  spatialAnchorSelectionId, transformSpatialSelection } from './selection';
import { BlockQuoteLayer, embedCanvasSelection } from '../blocknote/blockWorkspace';
import { handlePoint, SelectionBox } from './SelectionBox';
import type { Handle } from './SelectionBox';
import { clearMaskShapePeek, setMaskShapePeek } from './shapePaint';
import { drawStroke } from './strokeRenderer';
import { detectStylusButton, isPenContact, resolveStylusButtonAction, shouldFinishButtonLasso, shouldStartButtonLasso,
  updateHeldStylusButton } from './stylusButtons';
import type { HeldStylusButton } from './stylusButtons';
import { InkTileCache, registerTileCache, setTileCacheVisibility } from './tileCache';
import { CanvasPaneOffscreenContext } from './canvasPaneVisibility';
import { beginSelectionWheelEdit, computeWheelZoomScale, endSelectionWheelEdit, normalizeWheelDelta,
  ROUTED_WHEEL_EVENT, type WheelInput } from './wheelRouter';
import './inkCanvas.css';

function zeroDomCanvas(canvas: HTMLCanvasElement | null | undefined): void {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

interface Props {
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
  onCaptureSubstrateRegion?: (region: BBox, signal: AbortSignal) => Promise<{ imageDataUrl: string; bounds: BBox; opacity?: number } | null>;
}

type Gesture =
  | { kind: 'draw'; stroke: Stroke; hold: StrokePoint; shift: boolean; magnetic?: SnapFeedback;
      snapped?: { shape: SnappedShape; anchor: Point; handle: Point; start: Point; label: Point } }
  | { kind: 'shape'; stroke: Stroke; config: ShapeToolConfig; start: Point; distance: number; lastPublishedAt: number; magnetic?: SnapFeedback }
  | { kind: 'laser'; trail: LaserTrail; lastPublishedAt: number }
  | { kind: 'erase'; last: Point; brush: BrushPreset }
  | { kind: 'pan'; startClient: Point; lastClient: Point; startOrigin: Point }
  | { kind: 'select'; points: Point[]; zoom: number; rect: boolean; buttonLasso: boolean; startClient?: Point; holdAnchorClient?: Point; holdAnchorWorld?: Point; lifted?: boolean }
  | { kind: 'transform'; handle: Handle; start: Point; box: BBox; moved: boolean; preview: SelectionTransform;
      startClient?: Point; lifted?: boolean; dragRequested?: boolean; nativeStarted?: boolean }
  | { kind: 'selection-outside'; startClient: Point; startWorld: Point; moved: boolean; preview: SelectionTransform };

interface SelectionTransform { matrix: Matrix; angle: number | null; scale: number | null }
interface SnapFeedback { guide: MagneticSnapGuide; point: Point; expiresAt?: number }
interface WheelTransform {
  selectionIds: string[];
  pivot: Point;
  scale: number;
  radians: number;
  preview: SelectionTransform;
  timer?: ReturnType<typeof setTimeout>;
}
type Crop = NonNullable<CanvasImage['crop']>;
type StylusOverride = ReturnType<typeof resolveStylusButtonAction>;
type SelectionOptions = NonNullable<Parameters<ReturnType<typeof useInkStore.getState>['setTargetSelection']>[2]> & { additive?: boolean };
const identity = translate(0, 0);
const initialTransform: SelectionTransform = { matrix: identity, angle: null, scale: null };
const selectionWheelExclusions = 'textarea, [contenteditable], .ink-note-content, .ink-selection-actions, .ink-math-answer, [data-wheel-zone]';
const fullCrop: Crop = { x: 0, y: 0, width: 1, height: 1 };
const shapeNames = { line: '直线', arrow: '箭头', circle: '圆', ellipse: '椭圆', rectangle: '矩形', square: '正方形', triangle: '三角形' };
const holdGuideDuration = 450;
const holdGuideFade = 150;
const noStrokes: Stroke[] = [];
const noSelectionIds: string[] = [];
const noDocRefs: DocRefCard[] = [];
const noPageFrames: CanvasPageFrame[] = [];
const pageFrameOverscan = 160;
const isObjectOnlyLayer = (layer: LayerMeta) => layer.autoKey === 'base' || layer.autoKey === 'images' || layer.autoKey === 'text'
  || layer.autoKey === 'ai-notes' || Boolean(layer.isPdfImportLayer);

function useStableLayerSet(ids: ReadonlySet<LayerId>) {
  const stable = useShallow((next: ReadonlySet<LayerId>) => next);
  return stable(ids);
}

/** Time-machine diff tints: strokes only in the snapshot (removed since) vs. strokes added since. */
export const DIFF_REMOVED_COLOR = '#DC2626';
export const DIFF_ADDED_COLOR = '#059669';
/** Default region (target units) when a link target is picked with a single click on a canvas. */
const LINK_CLICK_SIZE = { width: 160, height: 80 };
const noHiddenStrokes: ReadonlySet<string> = new Set();
const isSelect = (tool: InkTool) => tool === 'select-lasso' || tool === 'lasso' || tool === 'select-rect';
const clampZoom = (zoom: number, minimum = .1) => Number.isFinite(zoom) ? Math.min(5, Math.max(minimum, zoom)) : 1;
const clampCameraCoordinate = (value: number) => Number.isFinite(value) ? Math.max(-1e7, Math.min(1e7, value)) : 0;
const sanitizeCamera = (camera: Camera, minimumZoom = .1): Camera => ({
  x: clampCameraCoordinate(camera.x), y: clampCameraCoordinate(camera.y), zoom: clampZoom(camera.zoom, minimumZoom),
});
export { sanitizeCamera };
const brushKinds = new Set<InkTool>(['gel', 'fountain', 'ballpoint', 'pencil', 'highlighter', 'engineering', 'neon', 'eraser']);
const maskTapDistance = 5;
const maskTapDuration = 350;
const maskPeekMinOpacity = 0.14;
type MaskPeek = {
  stroke: Stroke;
  layer: LayerId;
  opacity: number;
  target: number;
  from: number;
  startedAt: number;
  invalidateTiles: boolean;
};
const buttonLabels = { eraser: '橡皮', lasso: '套索', pan: '平移', highlighter: '荧光笔', undo: '撤销' };
const boxesIntersect = (a: BBox, b: BBox) => a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;

function inlineMathEnabled(settings: WorkspaceSettings & { mathNotesEnabled?: boolean }): boolean {
  return settings.mathNotesEnabled ?? settings.mathAutoEval ?? true;
}

function getTransform(g: Extract<Gesture, {kind: 'transform'}>, p: Point, shift: boolean): SelectionTransform {
  const dx = p.x - g.start.x, dy = p.y - g.start.y;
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
  const vx = edge.x - anchor.x, vy = edge.y - anchor.y;
  let a = vx ? Math.max(.05, 1 + dx / vx) : 1;
  let d = vy ? Math.max(.05, 1 + dy / vy) : 1;
  if (vx && vy && !shift) a = d = Math.max(.05, 1 + (dx * vx + dy * vy) / (vx * vx + vy * vy));
  return { matrix: scaleAround(anchor, a, d), angle: null, scale: Math.sqrt(a * d) };
}

function readSelection(targetId: CanvasTargetId, ids: readonly string[]): InkSelection {
  const state = useInkStore.getState();
  const selected = new Set(ids);
  const filter = <T extends { id: string }>(items: T[] | undefined) => items?.filter(({ id }) => selected.has(id)) ?? [];
  const docRefs = filter(state.docRefsByTarget[targetId]);
  return { strokes: filter(state.strokesByTarget[targetId]), notes: filter(state.notesByTarget[targetId]),
    images: filter(state.imagesByTarget[targetId]), clips: filter(state.clipsByTarget[targetId]),
    pageFrames: filter(state.pageFramesByTarget[targetId]),
    ...(docRefs.length ? { docRefs } : {}) };
}

function readSelectedAnchors(targetId: CanvasTargetId, ids: readonly string[]) {
  const selected = new Set(ids);
  return getSpatialLinksForTarget(useInkStore.getState().spatialLinks, targetId)
    .filter((anchor) => !isDocRefSpatialLink(anchor.link) && selected.has(spatialAnchorSelectionId(anchor)));
}

function cropPoint(image: CanvasImage, p: Point): Point {
  const rotation = image.rotation ?? 0;
  const x = p.x - image.x, y = p.y - image.y;
  const v = -x * Math.sin(rotation) + y * Math.cos(rotation);
  const u = x * Math.cos(rotation) + y * Math.sin(rotation) - v * Math.tan(image.skew ?? 0);
  const unit = (n: number) => Math.max(0, Math.min(1, n));
  return { x: unit(u / image.width), y: unit(v / image.height) };
}

export { getLowLatency2DContext } from './liveInk';

export const InkCanvas = memo(function InkCanvas(props: Props) {
  return <InkCanvasTarget key={props.targetId} {...props} />;
});

export function clampFiniteStrokeBBox(bbox: BBox, pageBounds: BBox, pad: number): BBox {
  const clamp = (value: number, min: number, max: number) => Math.max(min - pad, Math.min(max + pad, value));
  return {
    minX: clamp(bbox.minX, pageBounds.minX, pageBounds.maxX),
    minY: clamp(bbox.minY, pageBounds.minY, pageBounds.maxY),
    maxX: clamp(bbox.maxX, pageBounds.minX, pageBounds.maxX),
    maxY: clamp(bbox.maxY, pageBounds.minY, pageBounds.maxY),
  };
}

function InkCanvasTarget({ targetId, paper: configuredPaper, artboard, initialOrigin, onOriginChange, onCameraChange, onUserInteract, zoom: zoomProp, onZoomChange, finite = false, finiteOrigin, onPan,
  disabled = false, offscreen: offscreenProp = false, readOnly: readOnlyProp = false, paneId, collabFocused, collabPage, darkPaper: darkPaperOverride, onClipSource, onSpatialAnchorPreview, onCaptureSubstrateRegion }: Props) {
  const paneOffscreen = useContext(CanvasPaneOffscreenContext);
  const sync = useContext(WorkspaceSyncContext);
  const releasePen = useRef<(() => void) | undefined>(undefined);
  const offscreen = offscreenProp || paneOffscreen;
  const { active, register, setActiveTarget, setWriting, spaceHeld, onOpenPdf, notify, searchFocus, clearSearchFocus,
    reportSelection, selectionBrushDraft, palm } = useCanvasTargetInteraction(targetId);
  const timeMachinePreview = useInkStore((s) => {
    const preview = s.timeMachinePreview;
    return preview && targetBelongsToWorkspace(targetId, preview.workspaceId, collectWorkspaceDocIds(preview.workspaceId, s.documents))
      ? preview : null;
  });
  const previewing = Boolean(timeMachinePreview);
  const readOnly = readOnlyProp || previewing;
  const selectedTool = useInkStore((s) => s.activeTool);
  const tool = readOnly ? 'pan' : selectedTool;
  const darkTheme = useInkStore((s) => s.themeSettings.mode === 'dark');
  const paper = useMemo(() => configuredPaper && resolvePaperForTheme(configuredPaper, darkTheme), [configuredPaper, darkTheme]);
  const darkPaper = darkPaperOverride ?? (paper ? isDarkPaper(paper) : !finite && darkTheme);
  const wheelZoomSensitivity = useInkStore((s) => s.workspaceSettings.wheelZoomSensitivity);
  const includePaperBackground = useInkStore((s) => s.workspaceSettings.copyWithPaperBackground !== false);
  const selectionLockStrokeWidth = useInkStore((s) => s.selectionLockStrokeWidth);
  const brush = useInkStore((s) => s.activeBrushPreset);
  const previewLegacyWithV2 = useInkStore((s) => s.stylusSettings.previewLegacyWithV2 ?? false);
  const magneticSnapEnabled = useInkStore((s) => s.magneticSnapEnabled);
  const personalMathEnabled = useInkStore((s) => inlineMathEnabled(s.workspaceSettings));
  const guest = useCollabStore((state) => state.mode === 'guest');
  const roomMathEnabled = useCollabStore((state) => state.mode !== 'guest' || state.allowMathOcr);
  const mathEnabled = personalMathEnabled && roomMathEnabled && !readOnly;
  const docId = documentIdForTarget(targetId);
  const layers = useInkStore((state) => selectDocumentLayers(state, docId));
  const manualLayer = useInkStore((state) => {
    const doc = state.documents.find(({ id }) => id === docId);
    if ((doc ? doc.layerMode : state.layerMode) !== 'manual') return undefined;
    const activeId = doc ? doc.activeLayerId : state.activeLayerId;
    const layers = selectDocumentLayers(state, docId);
    return resolveManualLayer(layers, activeId)?.id;
  });
  const layerNotice = useInkStore((state) => state.layerNotice?.targetId === targetId ? state.layerNotice : null);
  useEffect(() => {
    if (!layerNotice || useInkStore.getState().layerNotice !== layerNotice) return;
    notify(layerNotice.text);
    useInkStore.setState({ layerNotice: null });
  }, [layerNotice, notify]);
  const storedStrokes = useInkStore((s) => s.strokesByTarget[targetId]) ?? noStrokes;
  const liveNotes = useInkStore((s) => s.notesByTarget[targetId]) ?? emptySelection.notes;
  const liveClips = useInkStore((s) => s.clipsByTarget[targetId]) ?? emptySelection.clips;
  const liveDocRefs = useInkStore((s) => s.docRefsByTarget[targetId]) ?? noDocRefs;
  const livePageFrames = useInkStore((s) => s.pageFramesByTarget[targetId]) ?? noPageFrames;
  const liveImages = useInkStore((s) => s.imagesByTarget[targetId]) ?? emptySelection.images;
  const editsBlocked = disabled || readOnly;
  const editsBlockedRef = useRef(editsBlocked);
  editsBlockedRef.current = editsBlocked;
  const snapshotErasePreview = useInkStore((state) => timeMachinePreview?.showDiff ? state.erasePreviewByTarget[targetId] : undefined);
  const sourceStrokes = useMemo(() => {
    if (!timeMachinePreview && sync?.state.phase === 'CATCHING_UP') {
      const { previousIds } = sync.state;
      return storedStrokes.filter(({ id }) => previousIds.has(id));
    }
    if (!timeMachinePreview) return storedStrokes;
    const saved = timeMachinePreview.snapshot.payload.strokesByTarget[targetId] ?? noStrokes;
    if (!timeMachinePreview.showDiff) return saved;
    // A read-only snapshot can open while an eraser gesture is still ending.
    const live = strokesWithErasePreview(storedStrokes, snapshotErasePreview);
    const { addedIds, removedStrokes } = computeTargetStrokeDiff(live, saved);
    const tint = (stroke: Stroke, color: string, opacity: number): Stroke => ({ ...stroke, brush: { ...stroke.brush, color, opacity } });
    return [
      ...removedStrokes.map((stroke) => tint(stroke, DIFF_REMOVED_COLOR, 0.72)),
      ...live.map((stroke) => addedIds.has(stroke.id) ? tint(stroke, DIFF_ADDED_COLOR, 0.45) : stroke),
    ];
  }, [snapshotErasePreview, storedStrokes, targetId, timeMachinePreview, sync]);
  const hiddenAuthorIds = useInkStore((state) => state.hiddenAuthorIds);
  const highlightedAuthorId = useInkStore((state) => state.highlightedAuthorId);
  const authorVisible = useMemo(() => authorFilterHelper(hiddenAuthorIds, layers), [hiddenAuthorIds, layers]);
  // Feed the same source to the tile renderer and the spatial hit-test index.
  const strokes = useMemo(() => hiddenAuthorIds.length ? sourceStrokes.filter(authorVisible) : sourceStrokes,
    [sourceStrokes, hiddenAuthorIds, authorVisible]);
  const previewPayload = timeMachinePreview && !timeMachinePreview.showDiff ? timeMachinePreview.snapshot.payload : null;
  const snapshotSources = useMemo(() => new Map(previewPayload?.childDocs.map((doc) => [doc.id, doc])), [previewPayload]);
  const notes = previewPayload ? previewPayload.notesByTarget[targetId] ?? emptySelection.notes : liveNotes;
  const clips = previewPayload ? previewPayload.clipsByTarget[targetId] ?? emptySelection.clips : liveClips;
  const docRefs = previewPayload ? previewPayload.docRefsByTarget?.[targetId] ?? noDocRefs : liveDocRefs;
  const pageFrames = previewPayload ? previewPayload.pageFramesByTarget?.[targetId] ?? noPageFrames : livePageFrames;
  const images = previewPayload ? previewPayload.imagesByTarget[targetId] ?? emptySelection.images : liveImages;
  const linkContext = useSpatialLinkContext();
  const workspaceId = linkContext?.workspaceId;
  const liveRoom = useCallback(() => {
    const room = useCollabStore.getState();
    return workspaceId && room.workspaceId === workspaceId && room.connectionStatus === 'connected' ? getCollabRoomClient() : null;
  }, [workspaceId]);
  const sendLiveInk = useCallback((stroke: Stroke, phase: 'start' | 'move' | 'end' | 'cancel', points: readonly StrokePoint[] = []) => {
    const { kind, color, size, opacity } = stroke.brush;
    liveRoom()?.sendStrokeLive({ strokeId: stroke.id, targetId, phase, tool: stroke.shape ? 'shape' : kind, strokeColor: color, size, opacity,
      points: points.map(({ x, y, pressure, timestamp }) => ({ x, y, p: pressure, t: timestamp })) });
  }, [liveRoom, targetId]);
  const linkingDraft = useInkStore((s) => !finite && s.linkingDraft?.workspaceId === workspaceId ? s.linkingDraft : null);
  const reboxMode = useInkStore((s) => !finite && s.reboxingLink?.targetId === targetId);
  const pickingLinkTarget = !editsBlocked && Boolean(linkingDraft || reboxMode);
  const targetLinks = useInkStore(useShallow((s) => linksForTarget(s.spatialLinks, targetId)));
  const targetAnchors = useMemo(() => getSpatialLinksForTarget(targetLinks, targetId)
    .filter(({ link }) => !isDocRefSpatialLink(link)), [targetLinks, targetId]);
  const [linkPick, setLinkPick] = useState<{ start: Point; end: Point; pointerId: number } | null>(null);
  useEffect(() => { if (!pickingLinkTarget) setLinkPick(null); }, [pickingLinkTarget]);
  useEffect(() => {
    if (!reboxMode) return;
    function cancel(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      useInkStore.getState().cancelSpatialLinkRebox();
    }
    window.addEventListener('keydown', cancel, true);
    return () => window.removeEventListener('keydown', cancel, true);
  }, [reboxMode]);
  const root = useRef<HTMLDivElement>(null);
  const rootRect = useRef<DOMRect | null>(null);
  const paperCanvas = useRef<HTMLCanvasElement>(null);
  const staticCanvases = useRef(new Map<string, HTMLCanvasElement>());
  const tileCachePool = useRef(new Map<string, InkTileCache>());
  const tileCacheCleanups = useRef(new Map<string, () => void>());
  const liveCanvas = useRef<HTMLCanvasElement>(null);
  const [liveLayer] = useState(() => new LiveInkLayer());
  const predicted = useRef<StrokePoint[]>([]);
  const overlayVisible = useRef(false);
  const activeCanvas = useRef<HTMLCanvasElement>(null);
  const selectionCanvas = useRef<HTMLCanvasElement>(null);
  const nib = useRef<HTMLDivElement>(null);
  const nibLocate = useRef(createNibLocateState());
  const lastNibRippleAt = useRef(Number.NEGATIVE_INFINITY);
  const lastNibSize = useRef(-1);
  const sidePill = useRef<HTMLDivElement>(null);
  const snapPill = useRef<HTMLDivElement>(null);
  const writingLock = useInkWritingLock();
  const writingStroke = useRef(false);
  const exitWritingLock = useCallback(() => {
    if (!writingStroke.current) return;
    writingStroke.current = false;
    writingLock.exitWritingLock();
  }, [writingLock]);
  const gesture = useRef<Gesture | null>(null);
  const liftTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const liftStageTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const liftAbort = useRef<AbortController | null>(null);
  const liftOrigin = useRef<{ clientX: number; clientY: number; pointerType: string } | null>(null);
  const liftSequence = useRef(0);
  const liftCapture = useRef<Element | null>(null);
  const liftPng = useRef<Promise<Blob> | null>(null);
  const liftStaged = useRef<Promise<StagedSelectionDrag | null> | null>(null);
  const liftGhost = useRef<HTMLDivElement>(null);
  const [liftGhostUrl, setLiftGhostUrl] = useState<string | null>(null);
  const [hideLiftGhost, setHideLiftGhost] = useState(false);
  const suppressLostCaptureRef = useRef(false);
  const selectionHoldSequence = useRef(0);
  const selectionHoldStageTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectionHoldTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectionHoldAbort = useRef<AbortController | null>(null);
  const selectionHoldPng = useRef<Promise<Blob> | null>(null);
  const selectionHoldStaged = useRef<Promise<StagedSelectionDrag | null> | null>(null);
  const [selectionLifted, setSelectionLifted] = useState(false);
  useEffect(() => () => {
    if (liftTimer.current) clearTimeout(liftTimer.current);
    if (liftStageTimer.current) clearTimeout(liftStageTimer.current);
    if (selectionHoldStageTimer.current) clearTimeout(selectionHoldStageTimer.current);
    if (selectionHoldTimer.current) clearTimeout(selectionHoldTimer.current);
    selectionHoldAbort.current?.abort();
    liftAbort.current?.abort();
    liftSequence.current += 1;
  }, []);
  useEffect(() => () => { if (liftGhostUrl) URL.revokeObjectURL(liftGhostUrl); }, [liftGhostUrl]);
  useLayoutEffect(() => {
    if (liftGhostUrl && liftOrigin.current) positionLiftGhost(liftOrigin.current.clientX, liftOrigin.current.clientY);
  }, [liftGhostUrl]);
  const pointerId = useRef<number | null>(null);
  const lassoOwner = useRef(Symbol(targetId)).current;
  const selectionTracking = useRef<AbortController | null>(null);
  const buttonLassoPreviousIds = useRef<readonly string[] | undefined>(undefined);
  const selectionEvent = useRef<(event: Event) => void>(() => {});
  const stopSelectionTracking = useCallback(() => {
    selectionTracking.current?.abort();
    selectionTracking.current = null;
    buttonLassoPreviousIds.current = undefined;
    releaseActiveLasso(lassoOwner);
  }, [lassoOwner]);
  const lastPointer = useRef<Point | null>(null);
  const lastCanvasPointer = useRef<{ id: number; type: string; x: number; y: number; time: number; moved: boolean; maskId?: string } | null>(null);
  const motion = useRef<PointerEvent | null>(null);
  const pendingStrokes = useRef<Stroke[]>([]);
  const laserTrails = useRef<LaserTrail[]>([]);
  const paintedLive = useRef(false);
  const paintedFeedback = useRef(false);
  const [touches] = useState(() => new TouchNavigation());
  const activeSideButtonRef = useRef<{ pointerId: number; held: HeldStylusButton } | null>(null);
  const holdTimer = useRef(0);
  const activeFrame = useRef(0);
  const staticFrame = useRef(0);
  const repaintStatic = useRef<(() => void) | undefined>(undefined);
  const maskHover = useRef<{ stroke: Stroke; pointerId: number } | null>(null);
  const maskPeeks = useRef(new Map<string, MaskPeek>());
  const maskPeekFrame = useRef(0);
  const repaintMaskPeeks = useRef<(() => void) | undefined>(undefined);
  const animateMaskPeeks = useCallback(() => {
    if (maskPeekFrame.current) return;
    const frame = (now: number) => {
      maskPeekFrame.current = 0;
      let moving = false;
      for (const peek of maskPeeks.current.values()) {
        const progress = Math.min(1, Math.max(0, (now - peek.startedAt) / 150));
        peek.opacity = progress === 1 ? peek.target : peek.target + (peek.from - peek.target) * (1 - progress) ** 3;
        moving ||= progress < 1;
      }
      repaintMaskPeeks.current?.();
      for (const [id, peek] of maskPeeks.current) if (peek.opacity === 1 && peek.target === 1) {
        maskPeeks.current.delete(id);
      }
      if (moving) maskPeekFrame.current = requestAnimationFrame(frame);
    };
    maskPeekFrame.current = requestAnimationFrame(frame);
  }, []);
  const resetMaskHover = useCallback(() => {
    const id = maskHover.current?.stroke.id;
    maskHover.current = null;
    if (root.current) delete root.current.dataset.wheelZone;
    const peek = id && maskPeeks.current.get(id);
    if (!peek || peek.target === 1) return;
    peek.from = peek.opacity;
    peek.startedAt = performance.now();
    peek.target = 1;
    animateMaskPeeks();
  }, [animateMaskPeeks]);
  const cameraFrame = useRef(0);
  const pendingCamera = useRef<{ camera: Camera; originChanged: boolean; zoomChanged: boolean; userInitiated: boolean } | null>(null);
  const transformFrame = useRef(0);
  const pendingTransform = useRef<SelectionTransform | null>(null);
  const offscreenRef = useRef(offscreen);
  const [origin, setOrigin] = useState<Point>(() => ({ x: clampCameraCoordinate(initialOrigin?.x ?? 0), y: clampCameraCoordinate(initialOrigin?.y ?? 0) }));
  const [localZoom, setLocalZoom] = useState(() => clampZoom(zoomProp));
  const zoom = finite ? clampZoom(zoomProp) : localZoom;
  useLayoutEffect(() => { setLocalZoom(clampZoom(zoomProp)); }, [zoomProp]);
  const camera = finite ? sanitizeCamera({ ...(finiteOrigin ?? { x: 0, y: 0 }), zoom }) : { ...origin, zoom };
  const liveCamera = useRef<Camera>(camera);
  const committedCamera = useRef<Camera>(camera);
  const cancelCameraFrame = useCallback((resetLive = false) => {
    if (cameraFrame.current) {
      cancelAnimationFrame(cameraFrame.current);
      cameraFrame.current = 0;
    }
    if (pendingCamera.current) {
      pendingCamera.current = null;
      if (resetLive) liveCamera.current = committedCamera.current;
    }
  }, []);
  const cancelTransformFrame = useCallback(() => {
    if (transformFrame.current) {
      cancelAnimationFrame(transformFrame.current);
      transformFrame.current = 0;
    }
    pendingTransform.current = null;
  }, []);
  useLayoutEffect(() => {
    offscreenRef.current = offscreen;
    if (!offscreen) return;
    cancelAnimationFrame(staticFrame.current);
    cancelAnimationFrame(activeFrame.current);
    staticFrame.current = 0;
    activeFrame.current = 0;
    cancelCameraFrame(true);
    cancelTransformFrame();
  }, [cancelCameraFrame, cancelTransformFrame, offscreen]);
  const activeDirty = useRef(false);
  const mathRequest = useRef<{ timer: number; controller: AbortController; context: MathAnswerContext } | null>(null);
  const [pendingEquals, setPendingEquals] = useState<BBox | null>(null);
  const mathAnswerRef = useRef<MathAnswer | null>(null);
  const [mathAnswer, setMathAnswer] = useState<MathAnswer | null>(null);
  const [editingMath, setEditingMath] = useState(false);
  useLayoutEffect(() => {
    const previous = committedCamera.current;
    const live = liveCamera.current;
    const pending = pendingCamera.current;
    // Controlled zoom and local origin can commit separately from one gesture.
    liveCamera.current = {
      x: (pending?.originChanged || camera.x === previous.x) ? live.x : camera.x,
      y: (pending?.originChanged || camera.y === previous.y) ? live.y : camera.y,
      zoom: (pending?.zoomChanged || zoom === previous.zoom) ? live.zoom : zoom,
    };
    committedCamera.current = { x: camera.x, y: camera.y, zoom };
  }, [camera.x, camera.y, zoom]);
  const [viewport, setViewport] = useState({ width: 0, height: 0, dpr: 1 });
  const rasterZoom = useRef(zoom);
  const selectionIds = useInkStore((s) => s.selectionByTarget[targetId] ?? noSelectionIds);
  const setSelectionIds = useCallback((next: string[] | ((previous: string[]) => string[]), options?: SelectionOptions) => {
    const state = useInkStore.getState();
    const ids = typeof next === 'function' ? next(state.selectionByTarget[targetId] ?? noSelectionIds) : next;
    state.setTargetSelection(targetId, ids, options);
  }, [targetId]);
  const [brushDraft, setBrushDraft] = useState<Partial<BrushPreset> | null>(null);
  const [transform, setTransform] = useState<SelectionTransform | null>(null);
  const flushTransformFrame = useCallback(() => {
    if (transformFrame.current) {
      cancelAnimationFrame(transformFrame.current);
      transformFrame.current = 0;
    }
    const pending = pendingTransform.current;
    if (pending) {
      pendingTransform.current = null;
      setTransform(pending);
    }
  }, []);
  const scheduleTransform = useCallback((next: SelectionTransform) => {
    pendingTransform.current = next;
    if (offscreenRef.current || transformFrame.current) return;
    transformFrame.current = requestAnimationFrame(() => {
      transformFrame.current = 0;
      const pending = pendingTransform.current;
      pendingTransform.current = null;
      if (pending && !offscreenRef.current) setTransform(pending);
    });
  }, []);
  const wheelTransform = useRef<WheelTransform | null>(null);
  const [crop, setCrop] = useState<{ image: CanvasImage; region: Crop } | null>(null);
  const cropStart = useRef<Point | null>(null);
  const [noteId, setNoteId] = useState<string | null>(null);
  const layerById = useMemo(() => new Map(layers.map((layer) => [layer.id, layer])), [layers]);
  const layerOrderRef = useRef<Map<LayerId, number> | null>(null);
  const layerOrder = useMemo(() => {
    const current = layerOrderRef.current;
    if (current?.size === layers.length && layers.every((layer, index) => current.get(layer.id) === index)) return current;
    const next = new Map(layers.map((layer, index) => [layer.id, index]));
    layerOrderRef.current = next;
    return next;
  }, [layers]);
  const layerOpacityRef = useRef<Map<LayerId, number> | null>(null);
  const layerOpacity = useMemo(() => {
    const current = layerOpacityRef.current;
    if (current?.size === layers.length && layers.every((layer) => current.get(layer.id) === layer.opacity)) return current;
    const next = new Map(layers.map((layer) => [layer.id, layer.opacity]));
    layerOpacityRef.current = next;
    return next;
  }, [layers]);
  const authorOpacity = useCallback((stroke: Stroke) => {
    if (!highlightedAuthorId) return 1;
    const authorId = stroke.authorUserId ?? (stroke.via === 'mcp' || stroke.layerId.startsWith('ai-') ? AI_AUTHOR_KEY : null);
    return authorId === highlightedAuthorId ? 1 : .14;
  }, [highlightedAuthorId]);
  const fallbackStrokeLayerId = layerOrder.has('tool:gel') ? 'tool:gel' : resolveManualLayer(layers)?.id ?? 'tool:gel';
  const resolveLayer = useCallback((stroke: Stroke): LayerId => {
    if (layerOrder.has(stroke.layerId)) return stroke.layerId;
    if (stroke.layerId === 'main' || stroke.layerId === 'annotation') return autoLayerIdForStroke(stroke);
    return fallbackStrokeLayerId;
  }, [layerOrder, fallbackStrokeLayerId]);
  const imageLayer = useCallback((image: { layerId?: LayerId }): LayerId =>
    image.layerId && layerOrder.has(image.layerId) ? image.layerId : 'tool:images', [layerOrder]);
  const noteLayer = useCallback((note: InkSelection['notes'][number]): LayerId =>
    note.layerId && layerOrder.has(note.layerId) ? note.layerId : 'tool:text', [layerOrder]);
  const canEdit = useCallback((id: LayerId) => isWritableLayer(layerById.get(id)), [layerById]);
  const visibleLayersRef = useRef<Set<LayerId> | null>(null);
  const visibleLayers = useMemo(() => {
    const ids = layers.filter((layer) => layer.visible).map((layer) => layer.id);
    const current = visibleLayersRef.current;
    if (current?.size === ids.length && ids.every((id) => current.has(id))) return current;
    const next = new Set(ids);
    visibleLayersRef.current = next;
    return next;
  }, [layers]);
  const [canvasStrokes] = useState(() => new CanvasStrokeIndex());
  const { index, order } = canvasStrokes;
  useMemo(() => canvasStrokes.setSource(strokes, previewing
    ? undefined : useInkStore.getState().getPublishedErasePreview(targetId), previewLegacyWithV2),
  [canvasStrokes, previewing, previewLegacyWithV2, strokes, targetId]);
  const { objects, noteLayers, cardLayers, pdfLayers } = useMemo(() => {
    const noteLayers = new Set<LayerId>();
    const cardLayers = new Set<LayerId>();
    const pdfLayers = new Set<LayerId>();
    const include = (id: LayerId, ids: Set<LayerId>, pdf = false) => {
      if (!visibleLayers.has(id)) return false;
      ids.add(id);
      if (pdf) pdfLayers.add(id);
      return true;
    };
    const objects = { strokes: noStrokes,
      notes: notes.filter((note) => include(noteLayer(note), noteLayers)),
      clips: clips.filter((clip) => include(imageLayer(clip), cardLayers, true)),
      docRefs: docRefs.filter((card) => include(imageLayer(card), cardLayers)),
      images: images.filter((image) => include(imageLayer(image), cardLayers)),
      pageFrames: pageFrames.filter((frame) => {
        const id = imageLayer(frame);
        return (layerOpacity.get(id) ?? 1) > 0 && include(id, cardLayers, true);
      }).sort((a, b) => a.z - b.z),
    };
    return { objects, noteLayers, cardLayers, pdfLayers };
  }, [visibleLayers, imageLayer, noteLayer, notes, clips, docRefs, images, pageFrames, layerOpacity]);
  const editableObjects = useMemo(() => ({
    notes: objects.notes.filter((note) => canEdit(noteLayer(note))),
    clips: objects.clips.filter((clip) => canEdit(imageLayer(clip))),
    docRefs: objects.docRefs.filter((card) => canEdit(imageLayer(card))),
    images: objects.images.filter((image) => canEdit(imageLayer(image))),
    pageFrames: objects.pageFrames.filter((frame) => canEdit(imageLayer(frame))),
  }), [objects, canEdit, imageLayer, noteLayer]);
  const noteIds = useStableLayerSet(noteLayers);
  const cardIds = useStableLayerSet(cardLayers);
  const pdfIds = useStableLayerSet(pdfLayers);
  const inkLayerCounts = useRef<{
    strokes: readonly Stroke[]; resolveLayer: (stroke: Stroke) => LayerId; counts: Map<LayerId, number>;
  } | null>(null);
  const objectOnlyLayerIdsRef = useRef<Set<LayerId> | null>(null);
  const objectOnlyLayerIds = useMemo(() => {
    const ids = layers.filter(isObjectOnlyLayer).map((layer) => layer.id);
    const current = objectOnlyLayerIdsRef.current;
    if (current?.size === ids.length && ids.every((id) => current.has(id))) return current;
    const next = new Set(ids);
    objectOnlyLayerIdsRef.current = next;
    return next;
  }, [layers]);
  const inkIds = useStableLayerSet(useMemo(() => {
    const previous = inkLayerCounts.current;
    const counts = previous?.resolveLayer === resolveLayer ? previous.counts : new Map<LayerId, number>();
    const adjust = (stroke: Stroke, amount: number) => {
      const id = resolveLayer(stroke);
      counts.set(id, (counts.get(id) ?? 0) + amount);
    };
    if (previous?.resolveLayer === resolveLayer) {
      const { inserted, removed } = getIncrementalStrokeChanges(previous.strokes, strokes);
      for (const stroke of removed) adjust(stroke, -1);
      for (const stroke of inserted) adjust(stroke, 1);
    } else {
      for (const stroke of strokes) adjust(stroke, 1);
    }
    inkLayerCounts.current = { strokes, resolveLayer, counts };
    return new Set([...objectOnlyLayerIds].filter((id) => (counts.get(id) ?? 0) > 0));
  }, [strokes, resolveLayer, objectOnlyLayerIds]));
  const stack = useMemo(() => {
    const getTileCache = (id: string) => {
      let cache = tileCachePool.current.get(id);
      if (!cache) {
        cache = new InkTileCache();
        tileCachePool.current.set(id, cache);
      }
      return cache;
    };
    type StackEntry =
      | { id: LayerId; kind: 'pdf' | 'cards' | 'notes' }
      | { id: string; kind: 'ink'; ids: Set<LayerId>; cache: InkTileCache; highlighter?: boolean; singleLayerId?: LayerId };
    const raw: StackEntry[] = [];
    let current: Set<LayerId> | undefined;
    for (const id of layerOrder.keys()) {
      const visible = visibleLayers.has(id);
      if (visible && cardIds.has(id)) {
        current = undefined;
        if (pdfIds.has(id)) raw.push({ id, kind: 'pdf' });
        raw.push({ id, kind: 'cards' });
      }
      if (id === 'tool:highlighter') {
        current = undefined;
        raw.push({ id: `ink:${id}`, kind: 'ink', ids: new Set([id]), cache: getTileCache(`ink:${id}`), highlighter: true });
      } else if (!objectOnlyLayerIds.has(id) || inkIds.has(id) || id === manualLayer) {
        if (!current) {
          current = new Set();
          raw.push({ id: `ink:${id}`, kind: 'ink', ids: current, cache: getTileCache(`ink:${id}`) });
        }
        current.add(id);
      }
      if (visible && noteIds.has(id)) {
        current = undefined;
        raw.push({ id, kind: 'notes' });
      }
    }
    const result: StackEntry[] = [];
    for (const entry of raw) {
      if (entry.kind !== 'ink') {
        result.push(entry);
        continue;
      }
      if (entry.ids.size === 1) {
        const singleLayerId = entry.ids.values().next().value!;
        result.push({ ...entry, singleLayerId });
        continue;
      }
      const visibleIds = new Set<LayerId>();
      for (const id of entry.ids) if (visibleLayers.has(id)) visibleIds.add(id);
      if (!visibleIds.size) continue;
      result.push({
        ...entry,
        ids: visibleIds,
        singleLayerId: visibleIds.size === 1 ? visibleIds.values().next().value : undefined,
      });
    }
    if (!result.some(({ kind }) => kind === 'ink')) {
      result.unshift({ id: 'ink:empty', kind: 'ink', ids: new Set(), cache: getTileCache('ink:empty') });
    }
    const forcedCards = result.filter(({ id, kind }) => pdfIds.has(id) && (kind === 'pdf' || kind === 'cards'));
    const withoutForcedCards = result.filter(({ id, kind }) => !(pdfIds.has(id) && (kind === 'pdf' || kind === 'cards')));
    const firstInk = withoutForcedCards.findIndex(({ kind }) => kind === 'ink');
    withoutForcedCards.splice(firstInk < 0 ? 0 : firstInk, 0, ...forcedCards);
    return withoutForcedCards;
  }, [layerOrder, visibleLayers, cardIds, pdfIds, noteIds, inkIds, manualLayer, objectOnlyLayerIds]);
  const [eraseSelectionRevision, refreshEraseSelection] = useState(0);
  const selectedIds = useMemo(() => new Set(selectionIds), [selectionIds]);
  const selectedStrokes = useMemo(() => selectedIds.size ? [...selectedIds].flatMap((id) => {
    const stroke = index.get(id);
    return stroke && canEdit(resolveLayer(stroke)) ? [stroke] : [];
  }).sort((a, b) => order.get(a.id)! - order.get(b.id)!) : noStrokes,
  [strokes, index, order, canEdit, resolveLayer, selectedIds, eraseSelectionRevision]);
  const selection = useMemo(() => {
    if (!selectionIds.length) return emptySelection;
    const docRefs = editableObjects.docRefs.filter((card) => selectedIds.has(card.id));
    return {
      strokes: selectedStrokes,
      notes: editableObjects.notes.filter((e) => selectedIds.has(e.id)),
      clips: editableObjects.clips.filter((e) => selectedIds.has(e.id)), images: editableObjects.images.filter((e) => selectedIds.has(e.id)),
      pageFrames: editableObjects.pageFrames.filter((frame) => selectedIds.has(frame.id)),
      ...(docRefs.length ? { docRefs } : {}),
    };
  }, [selectedStrokes, editableObjects, selectedIds, selectionIds.length]);
  const movingFrameBounds = useMemo(() => selection.pageFrames.map((frame) => computePointsBBox(objectCorners(frame))), [selection.pageFrames]);
  const snapTargetBounds = useMemo(() => movingFrameBounds.length && magneticSnapEnabled
    ? [...objects.notes, ...objects.images, ...objects.clips, ...objects.docRefs, ...objects.pageFrames]
      .filter((item) => !selectedIds.has(item.id)).map((item) => computePointsBBox(objectCorners(item)))
    : [], [magneticSnapEnabled, movingFrameBounds.length, objects, selectedIds]);
  const selectedAnchors = useMemo(() => {
    const ids = new Set(selectionIds);
    return targetAnchors.filter((anchor) => ids.has(spatialAnchorSelectionId(anchor)));
  }, [selectionIds, targetAnchors]);
  const box = useMemo(() => getSpatialSelectionBounds(selection, selectedAnchors), [selection, selectedAnchors]);
  const anchorPreview = useMemo(() => transform && selectedAnchors.length ? transformSpatialSelection(selectedAnchors, transform.matrix) : undefined,
    [selectedAnchors, transform]);
  useLayoutEffect(() => { onSpatialAnchorPreview?.(anchorPreview); }, [onSpatialAnchorPreview, anchorPreview]);
  const hasSelection = active && Boolean(box) && !editsBlocked && !crop;
  const externalBrushDraft = selectionBrushDraft?.patch ?? null;
  const effectiveBrushDraft = useMemo(() => externalBrushDraft || brushDraft
    ? { ...externalBrushDraft, ...brushDraft } : null, [externalBrushDraft, brushDraft]);
  const draftedStrokes = useMemo(() => effectiveBrushDraft
    ? selection.strokes.map((stroke) => applyStrokeBrushPatch(stroke, effectiveBrushDraft, magneticSnapEnabled))
    : selection.strokes,
  [effectiveBrushDraft, magneticSnapEnabled, selection.strokes]);
  const rebuildLockedScaleStrokes = Boolean(
    selectionLockStrokeWidth && transform && transform.scale !== null && transform.scale !== 1 && draftedStrokes.length,
  );
  const selectedPreview = useMemo(() => {
    if (!transform) return selection;
    const hasDomObjects = Boolean(
      selection.notes.length || selection.clips.length || selection.docRefs?.length ||
      selection.images.length || selection.pageFrames.length,
    );
    if (!hasDomObjects) return emptySelection;
    return transformSelection({ ...selection, strokes: noStrokes }, transform.matrix);
  }, [selection, transform]);
  const geometryZoom = zoom >= .75 ? 1 : zoom;
  const baseSelectedGeometry = useMemo(() => {
    if (offscreen || !hasSelection || !draftedStrokes.length) return [];
    return draftedStrokes.map((stroke) => ({
      stroke,
      bounds: strokeBounds(stroke, previewLegacyWithV2),
      geometry: prepareStrokeGeometry(stroke, geometryZoom, { previewLegacyWithV2 }),
    })).sort((a, b) => (layerOrder.get(resolveLayer(a.stroke)) ?? 0) - (layerOrder.get(resolveLayer(b.stroke)) ?? 0));
  }, [draftedStrokes, geometryZoom, hasSelection, layerOrder, offscreen, previewLegacyWithV2, resolveLayer]);
  const selectedGeometry = useMemo(() => {
    if (offscreen || !hasSelection) return [];
    if (!rebuildLockedScaleStrokes || !transform) return baseSelectedGeometry;
    const rebuilt = transformSelection({ ...emptySelection, strokes: draftedStrokes }, transform.matrix, {
      scaleStrokeWidth: false,
    }).strokes;
    return rebuilt.map((stroke) => ({
      stroke,
      bounds: strokeBounds(stroke, previewLegacyWithV2),
      geometry: prepareStrokeGeometry(stroke, geometryZoom, { previewLegacyWithV2 }),
    })).sort((a, b) => (layerOrder.get(resolveLayer(a.stroke)) ?? 0) - (layerOrder.get(resolveLayer(b.stroke)) ?? 0));
  }, [baseSelectedGeometry, draftedStrokes, geometryZoom, hasSelection, layerOrder, offscreen, previewLegacyWithV2, rebuildLockedScaleStrokes, resolveLayer, transform]);
  useLayoutEffect(() => {
    const surface = root.current;
    if (offscreen || !surface) return;
    const selectionMatrix = hasSelection && transform && !rebuildLockedScaleStrokes ? transform.matrix : null;
    const inverse = selectionMatrix && invertMatrix(selectionMatrix);
    const pick = (stroke: Stroke, point: Point, zoom: number) => {
      const layer = resolveLayer(stroke);
      return visibleLayers.has(layer) && (layerOpacity.get(layer) ?? 1) > 0
        ? hitInkStrokeColor(stroke, point, zoom) : null;
    };
    return registerInkColorSampler(surface, (localPoint) => {
      const camera = committedCamera.current;
      const point = world(localPoint, camera);
      const selectedPoint = inverse ? applyMatrix(point, inverse) : point;
      for (let i = selectedGeometry.length - 1; i >= 0; i--) {
        const color = pick(selectedGeometry[i].stroke, selectedPoint, camera.zoom);
        if (color) return color;
      }

      // The render index already replaces or removes erased strokes, even during a gesture.
      const candidates = index.queryViewport(computePointsBBox([point], inkHitRadius(camera.zoom)));
      candidates.sort((a, b) => (layerOrder.get(resolveLayer(b)) ?? -1) - (layerOrder.get(resolveLayer(a)) ?? -1) ||
        (order.get(b.id) ?? 0) - (order.get(a.id) ?? 0));
      for (const stroke of candidates) {
        if (hasSelection && selectedIds.has(stroke.id)) continue;
        const color = pick(stroke, point, camera.zoom);
        if (color) return color;
      }
      return null;
    });
  }, [hasSelection, index, layerOpacity, layerOrder, offscreen, order, rebuildLockedScaleStrokes, resolveLayer,
    selectedGeometry, selectedIds, transform, visibleLayers]);
  const tilesReady = useCallback(() => {
    if (offscreenRef.current || staticFrame.current || !repaintStatic.current) return;
    // Worker 回填合并到一次命令式重绘，笔迹与帧通知都不触发 React reconciliation。
    staticFrame.current = requestAnimationFrame(() => {
      staticFrame.current = 0;
      if (!offscreenRef.current) repaintStatic.current?.();
    });
  }, []);
  useLayoutEffect(() => {
    const activeIds = new Set<string>();
    for (const entry of stack) {
      if (entry.kind !== 'ink') continue;
      activeIds.add(entry.id);
      if (!tileCachePool.current.has(entry.id)) tileCachePool.current.set(entry.id, entry.cache);
      if (!tileCacheCleanups.current.has(entry.id)) {
        tileCacheCleanups.current.set(entry.id, registerTileCache(entry.cache, tilesReady, offscreenRef.current));
      }
    }
    for (const [id, cleanup] of tileCacheCleanups.current) {
      if (activeIds.has(id)) continue;
      cleanup();
      tileCacheCleanups.current.delete(id);
      tileCachePool.current.delete(id);
    }
    for (const [id, cache] of tileCachePool.current) {
      if (activeIds.has(id)) continue;
      cache.clear();
      tileCachePool.current.delete(id);
    }
  }, [stack, tilesReady]);
  useLayoutEffect(() => {
    for (const entry of stack) if (entry.kind === 'ink') setTileCacheVisibility(entry.cache, offscreen);
  }, [stack, offscreen]);
  useLayoutEffect(() => () => {
    for (const [id, cleanup] of tileCacheCleanups.current) {
      cleanup();
      tileCachePool.current.delete(id);
    }
    tileCacheCleanups.current.clear();
    for (const cache of tileCachePool.current.values()) cache.clear();
    tileCachePool.current.clear();
    zeroDomCanvas(paperCanvas.current);
    for (const canvas of staticCanvases.current.values()) zeroDomCanvas(canvas);
    zeroDomCanvas(liveCanvas.current);
    zeroDomCanvas(activeCanvas.current);
    zeroDomCanvas(selectionCanvas.current);
  }, []);

  const local = useCallback((e: {clientX: number; clientY: number}): Point => {
    const rect = rootRect.current ?? root.current!.getBoundingClientRect();
    rootRect.current = rect;
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }, []);

  function getCenter(): Point {
    const rect = rootRect.current ?? root.current!.getBoundingClientRect();
    rootRect.current = rect;
    const left = Math.max(rect.left, 0), top = Math.max(rect.top, 0);
    const right = Math.min(rect.right, window.innerWidth), bottom = Math.min(rect.bottom, window.innerHeight);
    return world({ x: right > left ? (left + right) / 2 - rect.left : rect.width / 2,
      y: bottom > top ? (top + bottom) / 2 - rect.top : rect.height / 2 }, liveCamera.current);
  }

  const commitPendingCamera = useCallback((includeLocalState = true) => {
    const pending = pendingCamera.current;
    if (!pending) return;
    pendingCamera.current = null;
    const { camera: next, originChanged, zoomChanged, userInitiated } = pending;
    if (!finite) {
      if (originChanged) {
        const nextOrigin = { x: next.x, y: next.y };
        if (includeLocalState) setOrigin(nextOrigin);
        onOriginChange?.(nextOrigin);
      }
      if (zoomChanged && includeLocalState) setLocalZoom(next.zoom);
      if (userInitiated) onCameraChange?.(next);
    }
    if (zoomChanged) onZoomChange?.(next.zoom);
  }, [finite, onCameraChange, onOriginChange, onZoomChange]);
  const commitPendingCameraRef = useRef(commitPendingCamera);
  commitPendingCameraRef.current = commitPendingCamera;

  const flushCameraFrame = useCallback((includeLocalState = true) => {
    if (cameraFrame.current) {
      cancelAnimationFrame(cameraFrame.current);
      cameraFrame.current = 0;
    }
    commitPendingCameraRef.current(includeLocalState);
  }, []);

  const updateCamera = useCallback((next: Camera, userInitiated: boolean, minimumZoom = .1, immediate = false): void => {
    if (userInitiated) {
      if (isPresentationLocked()) return;
      pauseFollowingViewport();
    }
    next = sanitizeCamera(next, minimumZoom);
    const previous = liveCamera.current;
    const originChanged = previous.x !== next.x || previous.y !== next.y;
    const zoomChanged = previous.zoom !== next.zoom;
    if (!originChanged && !zoomChanged) return;
    liveCamera.current = next;
    const pending = pendingCamera.current;
    pendingCamera.current = {
      camera: next,
      originChanged: (pending?.originChanged ?? false) || originChanged,
      zoomChanged: (pending?.zoomChanged ?? false) || zoomChanged,
      userInitiated: (pending?.userInitiated ?? false) || userInitiated,
    };
    if (immediate) {
      flushCameraFrame();
      return;
    }
    if (offscreenRef.current || cameraFrame.current) return;
    cameraFrame.current = requestAnimationFrame(() => {
      cameraFrame.current = 0;
      if (!offscreenRef.current) commitPendingCameraRef.current();
    });
  }, [flushCameraFrame]);

  const roomConnected = useCollabStore((state) => state.workspaceId === workspaceId && state.connectionStatus === 'connected');
  const followCamera = useCollabStore((state) => !finite && state.workspaceId === workspaceId &&
    state.followedViewport?.activeTargetId === targetId ? state.followedViewport : null);
  const measuredViewport = viewport.width > 0 && viewport.height > 0;
  const needsMeasurement = Boolean(followCamera?.viewport.visibleWidth && followCamera?.viewport.visibleHeight && !measuredViewport);
  const followTarget = followCamera && !offscreen && !needsMeasurement ? fitCanvasViewport(followCamera.viewport, viewport) : null;
  useFollowCamera(followTarget ? followCamera?.clientId : undefined, followTarget, () => liveCamera.current,
    (next) => updateCamera(next, false, Math.min(.1, followTarget?.zoom ?? .1), true), () => Boolean(gesture.current), false, targetId);

  useEffect(() => {
    if (!finite && collabFocused && roomConnected && viewport.width > 0 && viewport.height > 0) {
      publishRoomViewport(workspaceId, targetId, { ...canvasViewport(liveCamera.current, viewport), paneId });
    }
  }, [camera.x, camera.y, zoom, viewport.width, viewport.height, finite, collabFocused, roomConnected, workspaceId, targetId, paneId]);

  useEffect(() => {
    if (finite || !workspaceId) return;
    return registerLiveViewportCapturer(() => {
      const room = useCollabStore.getState();
      if (room.workspaceId !== workspaceId || viewport.width <= 0 || viewport.height <= 0) return null;
      return { activeTargetId: targetId, viewport: { ...canvasViewport(liveCamera.current, viewport), paneId } };
    });
  }, [finite, paneId, targetId, viewport, workspaceId]);

  const focus = searchFocus?.bbox ? searchFocus : undefined;
  const appliedFocus = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    const bbox = focus?.bbox;
    if (!bbox || !viewport.width || !viewport.height || appliedFocus.current === focus.nonce) return;
    appliedFocus.current = focus.nonce;
    if (!finite) {
      const { x, y } = center(bbox);
      const z = Math.min(liveCamera.current.zoom, clampZoom(Math.min((viewport.width - 28) / Math.max(1, bbox.maxX - bbox.minX),
        (viewport.height - 28) / Math.max(1, bbox.maxY - bbox.minY))));
      updateCamera({ x: viewport.width / 2 - x * z, y: viewport.height / 2 - y * z, zoom: z }, false, .1, true);
    }
  }, [finite, focus, updateCamera, viewport.height, viewport.width]);

  const zoomAt = useCallback((p: Point, value: number, dx = 0, dy = 0, immediate = false): void => {
    const old = liveCamera.current;
    const next = clampZoom(value);
    const anchor = world(p, old);
    updateCamera({ zoom: next, x: p.x + dx - anchor.x * next, y: p.y + dy - anchor.y * next }, true, .1, immediate);
  }, [updateCamera]);

  function pan(dx: number, dy: number): void {
    if (isPresentationLocked()) return;
    pauseFollowingViewport();
    if (finite) onPan?.(dx, dy);
    else {
      const old = liveCamera.current;
      updateCamera({ ...old, x: old.x + dx, y: old.y + dy }, true);
    }
  }

  const fade = useMemo(() => {
    if (previewing || sync?.state.phase !== 'FADE_IN_NEW') return;
    const { newStrokeIds, startedAt } = sync.state;
    const bounds = strokes.filter(({ id }) => newStrokeIds.has(id)).map(({ bbox }) => bbox);
    if (bounds.length) return { ids: newStrokeIds, bounds, startedAt };
  }, [previewing, strokes, sync]);
  const tileContent = useMemo(() => ({ strokes, index, order, hidden: noHiddenStrokes, darkPaper, layerOrder,
    layerOpacity, strokeOpacity: authorOpacity, resolveLayer, fade, previewLegacyWithV2 }),
  [strokes, index, order, darkPaper, layerOrder, layerOpacity, authorOpacity, resolveLayer, fade, previewLegacyWithV2]);
  const bandContent = useCallback((entry: { ids: Set<LayerId>; singleLayerId?: LayerId }) => ({
    ...tileContent,
    layers: entry.ids,
    layerOpacity: entry.singleLayerId !== undefined ? undefined : tileContent.layerOpacity,
  }), [tileContent]);
  const paintWithMaskPeeks = useCallback((ids: ReadonlySet<LayerId>, paint: (peeking: boolean) => void) => {
    const active: ShapeStrokeData[] = [];
    // Scope transient opacity to this pane's main-thread paint, even when panes share stroke objects.
    for (const peek of maskPeeks.current.values()) {
      const shape = peek.stroke.shape;
      if (!shape || (peek.opacity === 1 && peek.target === 1) || !ids.has(peek.layer)) continue;
      setMaskShapePeek(shape, peek.opacity);
      active.push(shape);
    }
    try {
      paint(active.length > 0);
    } finally {
      for (const shape of active) clearMaskShapePeek(shape);
    }
  }, []);
  const paintForeground = useCallback((live: readonly Stroke[]) => {
    const canvas = liveCanvas.current;
    const current = gesture.current;
    if (canvas && live.length === 1 && !live[0].shape) {
      const stroke = live[0];
      const layer = resolveLayer(stroke);
      const rank = layerOrder.get(layer) ?? -1;
      const isAbove = (id: LayerId) => (layerOrder.get(id) ?? -1) > rank && visibleLayers.has(id) &&
        (layerOpacity.get(id) ?? 1) > 0;
      const final = current?.kind !== 'draw' || current.stroke !== stroke;
      const tail = final || stroke.snappedShape ? [] : predicted.current;
      const higherInk = layers.some(({ id }) => isAbove(id) && (inkLayerCounts.current?.counts.get(id) ?? 0) > 0);
      const occluded = higherInk && index.queryViewport(strokeBounds(tail.length ? { ...stroke, points: stroke.points.concat(tail) } : stroke))
        .some((other) => isAbove(resolveLayer(other)));
      if (!occluded && liveLayer.paint(canvas, stroke, tail, committedCamera.current, viewport.dpr, darkPaper,
        (layerOpacity.get(layer) ?? 1) * authorOpacity(stroke), final, previewLegacyWithV2)) return noStrokes;
    }
    liveLayer.clear(canvas);
    return live;
  }, [authorOpacity, darkPaper, index, layerOpacity, layerOrder, layers, liveLayer, previewLegacyWithV2, resolveLayer, viewport.dpr, visibleLayers]);

  const paintStatic = useCallback((live: readonly Stroke[], maskOnly = false) => {
    if (offscreenRef.current) return;
    const overlay = paintForeground(live);
    const current = gesture.current;
    const liveStroke = current?.kind === 'draw' ? current.stroke : undefined;
    for (const entry of stack) {
      if (entry.kind !== 'ink') continue;
      if (entry.singleLayerId !== undefined && !visibleLayers.has(entry.singleLayerId)) continue;
      const ctx = staticCanvases.current.get(entry.id)?.getContext('2d');
      if (!ctx) continue;
      const affected = [...maskPeeks.current.values()].filter(({ layer }) => entry.ids.has(layer));
      if (maskOnly && !affected.length) continue;
      const invalidate = affected.filter(({ invalidateTiles }) => invalidateTiles);
      if (invalidate.length) {
        // Worker bitmaps cannot represent ephemeral mask opacity. Evict just the affected tiles.
        entry.cache.setContent(bandContent(entry), { removed: [], inserted: invalidate.map(({ stroke }) => stroke) });
        for (const peek of invalidate) peek.invalidateTiles = false;
      }
      paintWithMaskPeeks(entry.ids, (peeking) => {
        entry.cache.paint(ctx, committedCamera.current, viewport.dpr, peeking ? -1 : rasterZoom.current, tilesReady,
          overlay.filter((stroke) => entry.ids.has(resolveLayer(stroke))), hasSelection ? selectedIds : undefined, liveStroke,
          [...affected.map(({ stroke }) => stroke.bbox), ...(tileContent.fade?.bounds ?? [])]);
      });
    }
    if (!maskOnly) {
      paintedLive.current = live.length > 0;
      overlayVisible.current = overlay.length > 0;
    }
  }, [viewport.dpr, stack, tilesReady, hasSelection, selectedIds, resolveLayer, tileContent, bandContent, visibleLayers, paintWithMaskPeeks, paintForeground]);

  const paintLive = useCallback((live: readonly Stroke[]) => {
    if (offscreenRef.current) return;
    const overlay = paintForeground(live);
    paintedLive.current = live.length > 0;
    if (!overlay.length && !overlayVisible.current) return;
    overlayVisible.current = overlay.length > 0;
    const current = gesture.current;
    const liveStroke = current?.kind === 'draw' ? current.stroke : undefined;
    for (const entry of stack) {
      if (entry.kind !== 'ink') continue;
      if (entry.singleLayerId !== undefined && !visibleLayers.has(entry.singleLayerId)) continue;
      const ctx = staticCanvases.current.get(entry.id)?.getContext('2d');
      if (!ctx) continue;
      if (maskPeeks.current.size) paintWithMaskPeeks(entry.ids, () => entry.cache.paintOverlay(ctx, overlay, liveStroke));
      else entry.cache.paintOverlay(ctx, overlay, liveStroke);
    }
  }, [stack, visibleLayers, paintWithMaskPeeks, paintForeground]);

  const paintSelection = useCallback(() => {
    if (offscreen) return;
    const ctx = selectionCanvas.current?.getContext('2d');
    if (!ctx) return;
    const { x, y, zoom: z } = committedCamera.current;
    const { width, height, dpr } = viewport;
    const worldVisible: BBox = {
      minX: -x / z, minY: -y / z,
      maxX: (width - x) / z, maxY: (height - y) / z,
    };
    ctx.resetTransform();
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    ctx.setTransform(dpr * z, 0, 0, dpr * z, dpr * x, dpr * y);
    let cullBounds: BBox | null = worldVisible;
    if (transform && !rebuildLockedScaleStrokes) {
      const m = transform.matrix;
      ctx.transform(m.a, m.b, m.c, m.d, m.e, m.f);
      const inv = invertMatrix(m);
      cullBounds = inv ? computePointsBBox(boxCorners(worldVisible).map((p) => applyMatrix(p, inv))) : null;
    }
    for (const { stroke, bounds, geometry } of selectedGeometry) {
      if (cullBounds && !boxesIntersect(bounds, cullBounds)) continue;
      const shape = stroke.shape;
      const peek = shape && maskPeeks.current.get(stroke.id);
      if (shape && peek) setMaskShapePeek(shape, peek.opacity);
      try {
        const alpha = fade?.ids.has(stroke.id) ? strokeFadeOpacity(fade.startedAt, performance.now()) : 1;
        drawStroke(ctx, stroke, darkPaper, true, geometry, alpha * (layerOpacity.get(resolveLayer(stroke)) ?? 1) * authorOpacity(stroke));
      } finally {
        if (shape && peek) clearMaskShapePeek(shape);
      }
    }
  }, [camera.x, camera.y, zoom, viewport, selectedGeometry, transform, rebuildLockedScaleStrokes, darkPaper, layerOpacity, authorOpacity, offscreen, resolveLayer, fade]);
  useLayoutEffect(paintSelection, [paintSelection]);
  useLayoutEffect(() => {
    if (!fade || offscreen) return;
    let frame = requestAnimationFrame(repaint);
    function repaint() {
      repaintStatic.current?.();
      if (hasSelection) paintSelection();
      if (fade && strokeFadeOpacity(fade.startedAt, performance.now()) < 1) frame = requestAnimationFrame(repaint);
    }
    return () => cancelAnimationFrame(frame);
  }, [fade, hasSelection, offscreen, paintSelection]);

  const paintActive = useCallback((now = performance.now()) => {
    if (offscreenRef.current) return;
    const canvas = activeCanvas.current;
    const current = gesture.current;
    const highlighting = current ? current.kind === 'draw' && current.stroke.brush.kind === 'highlighter' : tool === 'highlighter';
    if (canvas) canvas.style.mixBlendMode = highlighting && !laserTrails.current.length ? (darkPaper ? 'screen' : 'multiply') : '';
    const snapped = current?.kind === 'draw' ? current.snapped : undefined;
    const magnetic = current?.kind === 'draw' || current?.kind === 'shape' ? current.magnetic : undefined;
    const opacity = magnetic?.expiresAt === undefined ? 1 : Math.max(0, Math.min(1, (magnetic.expiresAt - now) / holdGuideFade));
    const feedback = magneticSnapEnabled && opacity > 0 ? magnetic : undefined;
    const camera = committedCamera.current;
    const pill = snapPill.current;
    if (pill) {
      const label = feedback?.guide.label;
      const message = label ?? (!magnetic && snapped ? `已规整 ${shapeNames[snapped.shape.kind]} · 拖动微调` : '');
      if (label) pill.dataset.snapGuideLabel = label;
      else delete pill.dataset.snapGuideLabel;
      pill.hidden = !message;
      if (message) {
        pill.textContent = message;
        const point = screen(feedback?.point ?? snapped!.label, camera);
        const width = canvas?.clientWidth || viewport.width;
        const right = point.x + 12;
        const left = right + pill.offsetWidth + 4 <= width ? right : point.x - pill.offsetWidth - 12;
        const above = point.y - 10;
        pill.style.left = `${Math.max(4, left)}px`;
        pill.style.top = `${above >= pill.offsetHeight + 4 ? above : point.y + pill.offsetHeight + 10}px`;
        pill.style.opacity = String(opacity);
      }
    }
    const ctx = canvas?.getContext('2d') ?? null;
    if (!canvas || !ctx) {
      paintLaserTrails(null, laserTrails.current, now, 1);
      return;
    }
    const answer = mathAnswerRef.current;
    const answerPreview = !editingMath && answer?.kind === 'resolved' ? answer.strokes : noStrokes;
    const foreground = Boolean(current?.kind === 'select' || feedback || answerPreview.length || laserTrails.current.length);
    ctx.canvas.style.zIndex = foreground ? '1' : '';
    const showShape = current?.kind === 'shape' && current.distance > 0 && authorVisible(current.stroke);
    const hadFeedback = paintedFeedback.current;
    paintedFeedback.current = foreground || showShape;
    if (!hadFeedback && !paintedFeedback.current) return;
    ctx.resetTransform();
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    if (!paintedFeedback.current) return;
    const { x, y, zoom: z } = camera;
    const dpr = viewport.dpr;
    ctx.setTransform(dpr * z, 0, 0, dpr * z, dpr * x, dpr * y);
    for (const stroke of answerPreview) {
      if (!authorVisible(stroke)) continue;
      drawStroke(ctx, stroke, darkPaper, true, undefined, .45 * (layerOpacity.get(resolveLayer(stroke)) ?? 1) * authorOpacity(stroke));
    }
    if (showShape) {
      drawStroke(ctx, current.stroke, darkPaper, false, undefined, (layerOpacity.get(resolveLayer(current.stroke)) ?? 1) * authorOpacity(current.stroke));
    }
    if (feedback) {
      const { start, end, paperAligned } = feedback.guide;
      const length = Math.hypot(end.x - start.x, end.y - start.y);
      if (length > 0) {
        const extend = 14 / (length * z);
        const dx = (end.x - start.x) * extend, dy = (end.y - start.y) * extend;
        const pixelNudge = (position: number, origin: number) => {
          const deviceEdge = (position * z + origin - .5) * dpr;
          return (Math.round(deviceEdge) - deviceEdge) / (dpr * z);
        };
        const nx = !paperAligned && start.x === end.x ? pixelNudge(start.x, x) : 0;
        const ny = !paperAligned && start.y === end.y ? pixelNudge(start.y, y) : 0;
        ctx.save();
        ctx.globalAlpha = .45 * opacity;
        ctx.lineWidth = 1 / z;
        ctx.strokeStyle = '#2563eb';
        ctx.setLineDash([4 / z, 4 / z]);
        ctx.beginPath();
        ctx.moveTo(start.x - dx + nx, start.y - dy + ny);
        ctx.lineTo(end.x + dx + nx, end.y + dy + ny);
        ctx.stroke();
        ctx.restore();
      }
    }
    paintLaserTrails(ctx, laserTrails.current, now, dpr * z);
    if (current?.kind === 'select' && !current.lifted) {
      const points = current.rect ? boxCorners(computePointsBBox([current.points[0], current.points.at(-1)!])) : current.points;
      if (!points.length) return;
      const style = getComputedStyle(document.documentElement);
      ctx.beginPath();
      ctx.moveTo(points[0].x, points[0].y);
      for (const p of points.slice(1)) ctx.lineTo(p.x, p.y);
      ctx.closePath();
      ctx.lineWidth = 1 / z;
      ctx.setLineDash([4 / z, 3 / z]);
      ctx.strokeStyle = style.getPropertyValue('--accent');
      ctx.fillStyle = style.getPropertyValue('--accent-soft');
      ctx.fill('evenodd');
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }, [authorVisible, authorOpacity, darkPaper, editingMath, layerOpacity, magneticSnapEnabled, resolveLayer, tool, viewport.dpr, viewport.width]);

  const liveStrokes = useCallback((): Stroke[] => {
    const current = gesture.current;
    const pending = hiddenAuthorIds.length ? pendingStrokes.current.filter(authorVisible) : pendingStrokes.current;
    const pointer = lastCanvasPointer.current;
    const pendingMaskTap = pointer?.maskId && !pointer.moved;
    return current?.kind === 'draw' && !pendingMaskTap && authorVisible(current.stroke) && canEdit(resolveLayer(current.stroke))
      ? [...pending, current.stroke] : pending;
  }, [authorVisible, canEdit, hiddenAuthorIds, resolveLayer]);

  const renderActive = useCallback(() => {
    if (offscreenRef.current) return;
    activeDirty.current = true;
    if (activeFrame.current) return;
    const frame = (now: number) => {
      activeFrame.current = 0;
      if (offscreenRef.current) return;
      const drawStartedAt = import.meta.env.VITE_INKOS_DIAGNOSTICS === '1' ? performance.now() : 0;
      if (activeDirty.current) {
        activeDirty.current = false;
        const live = liveStrokes();
        if (live.length || paintedLive.current) paintLive(live);
      }
      paintActive(now);
      const current = gesture.current;
      if (import.meta.env.VITE_INKOS_DIAGNOSTICS === '1') recordInkDiagnosticFrame(root.current, now, drawStartedAt);
      if (predicted.current.length) {
        predicted.current = [];
        activeDirty.current = true;
      }
      if (activeDirty.current || laserTrails.current.length || (current?.kind === 'draw' && (current.magnetic?.expiresAt ?? 0) > now)) {
        activeFrame.current = requestAnimationFrame(frame);
      }
    };
    activeFrame.current = requestAnimationFrame(frame);
  }, [liveStrokes, paintActive, paintLive]);

  const abortMathRequest = useCallback((clearIndicator = true) => {
    const request = mathRequest.current;
    if (!request) return;
    mathRequest.current = null;
    clearTimeout(request.timer);
    request.controller.abort();
    if (clearIndicator) setPendingEquals(null);
  }, []);

  const dismissMathAnswer = useCallback(() => {
    abortMathRequest();
    if (!mathAnswerRef.current) return;
    mathAnswerRef.current = null;
    setMathAnswer(null);
    setEditingMath(false);
  }, [abortMathRequest]);

  const mathInputIsCurrent = useCallback((input: readonly Stroke[], layerId: LayerId): boolean => {
    const state = useInkStore.getState();
    if (!inlineMathEnabled(state.workspaceSettings) || !isWritableLayer(selectDocumentLayers(state, docId)
      .find((layer) => layer.id === layerId))) return false;
    const latest = state.strokesByTarget[targetId] ?? noStrokes;
    // Saving a transcription replaces the stroke objects without changing the handwriting.
    return latest === input || (latest.length === input.length && latest.every((stroke, i) =>
      stroke.id === input[i].id && stroke.points === input[i].points && stroke.snappedShape === input[i].snappedShape));
  }, [docId, targetId]);

  useLayoutEffect(() => {
    const context = mathAnswer ?? mathRequest.current?.context;
    if (!active || disabled || !mathEnabled || (context &&
      !mathInputIsCurrent(context.input, context.layerId))) dismissMathAnswer();
  }, [active, disabled, mathEnabled, targetId, strokes, layers, mathAnswer, mathInputIsCurrent, dismissMathAnswer]);
  useLayoutEffect(() => () => abortMathRequest(false), [abortMathRequest]);

  useLayoutEffect(() => {
    const element = root.current!;
    const resize = () => {
      const { clientWidth: width, clientHeight: height } = element;
      const pixelBudget = finite ? 6_000_000 : 16_000_000;
      const canvasCount = stack.filter((entry) => entry.kind === 'ink').length + 2 + Number(!!paper) + Number(hasSelection);
      const aggregateBudget = finite ? 24_000_000 : 64_000_000;
      const dpr = Math.min(window.devicePixelRatio || 1, Math.sqrt(pixelBudget / Math.max(1, width * height)),
        Math.sqrt(aggregateBudget / Math.max(1, width * height * canvasCount)),
        8192 / Math.max(1, width, height));
      setViewport((before) => before.width === width && before.height === height && before.dpr === dpr ? before : { width, height, dpr });
    };
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    window.addEventListener('resize', resize);
    resize();
    return () => { observer.disconnect(); window.removeEventListener('resize', resize); };
  }, [finite, stack, paper, hasSelection]);

  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    const updateRect = () => { rootRect.current = element.getBoundingClientRect(); };
    const observer = new ResizeObserver(updateRect);
    observer.observe(element);
    window.addEventListener('resize', updateRect);
    window.addEventListener('scroll', updateRect, true);
    element.addEventListener('pointerenter', updateRect);
    updateRect();
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', updateRect);
      window.removeEventListener('scroll', updateRect, true);
      element.removeEventListener('pointerenter', updateRect);
    };
  }, []);

  useLayoutEffect(() => {
    if (offscreen) return;
    const ctx = paperCanvas.current?.getContext('2d');
    if (!ctx) return;
    if (artboard && getArtboardBounds(artboard)) renderArtboard(ctx, artboard, camera, paper, viewport.dpr);
    else if (paper) renderPaper(ctx, paper, camera, viewport.dpr);
    else ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  }, [paper, artboard, camera.x, camera.y, zoom, viewport, offscreen]);

  useLayoutEffect(() => {
    for (const entry of stack) if (entry.kind === 'ink') {
      entry.cache.setContent(bandContent(entry));
    }
  }, [stack, bandContent]);

  useLayoutEffect(() => {
    if (zoom / rasterZoom.current > 2 || rasterZoom.current / zoom > 4) rasterZoom.current = zoom;
    if (zoom === rasterZoom.current) return;
    const timer = window.setTimeout(() => {
      rasterZoom.current = zoom;
      tilesReady();
    }, 125);
    return () => clearTimeout(timer);
  }, [zoom, tilesReady]);

  useLayoutEffect(() => {
    repaintStatic.current = () => paintStatic(liveStrokes());
    return () => {
      repaintStatic.current = undefined;
      cancelAnimationFrame(staticFrame.current);
      staticFrame.current = 0;
    };
  }, [liveStrokes, paintStatic]);

  useLayoutEffect(() => {
    repaintMaskPeeks.current = () => {
      paintStatic(liveStrokes(), true);
      if (hasSelection && [...maskPeeks.current.keys()].some((id) => selectedIds.has(id))) paintSelection();
    };
    return () => { repaintMaskPeeks.current = undefined; };
  }, [hasSelection, liveStrokes, paintSelection, paintStatic, selectedIds]);

  useLayoutEffect(() => () => {
    cancelAnimationFrame(maskPeekFrame.current);
    maskPeekFrame.current = 0;
    maskPeeks.current.clear();
    maskHover.current = null;
    if (root.current) delete root.current.dataset.wheelZone;
  }, [targetId]);

  useLayoutEffect(() => {
    // Both canvases update in this layout pass so a released stroke is painted once.
    if (pendingStrokes.current.length && storedStrokes === (useInkStore.getState().strokesByTarget[targetId] ?? noStrokes)) {
      pendingStrokes.current = [];
    }
    if (offscreen) {
      liveLayer.clear(liveCanvas.current);
      for (const entry of stack) if (entry.kind === 'ink') entry.cache.clear();
      return;
    }
    paintStatic(liveStrokes());
    cancelAnimationFrame(activeFrame.current);
    activeFrame.current = 0;
    activeDirty.current = false;
    paintActive();
    const current = gesture.current;
    if (laserTrails.current.length || (current?.kind === 'draw' && (current.magnetic?.expiresAt ?? 0) > performance.now())) renderActive();
  }, [camera.x, camera.y, zoom, viewport, storedStrokes, strokes, index,
    visibleLayers, offscreen, liveLayer, liveStrokes, paintStatic, paintActive, renderActive, stack, targetId]);

  useLayoutEffect(() => {
    if (previewing) return;
    const state = useInkStore.getState();
    return state.subscribeErasePreview(targetId, (changes) => {
      const sourceIsCurrent = (useInkStore.getState().strokesByTarget[targetId] ?? noStrokes) === storedStrokes;
      // During a concurrent commit, invalidate these tiles now and let layout install the new index.
      const delta = sourceIsCurrent ? canvasStrokes.applyErasePreview(changes) : {
        removed: changes.flatMap(({ removed }) => removed), inserted: changes.flatMap(({ inserted }) => inserted),
      };
      if (!delta.removed.length && !delta.inserted.length) return;
      const live = paintForeground(liveStrokes());
      const current = gesture.current;
      for (const entry of stack) {
        if (entry.kind !== 'ink') continue;
        const dirty = entry.cache.setContent(bandContent(entry), delta);
        const ctx = sourceIsCurrent && dirty.length && !offscreenRef.current &&
          (entry.singleLayerId === undefined || visibleLayers.has(entry.singleLayerId))
          ? staticCanvases.current.get(entry.id)?.getContext('2d') : null;
        if (!ctx) continue;
        paintWithMaskPeeks(entry.ids, (peeking) => {
          entry.cache.paint(ctx, committedCamera.current, viewport.dpr, peeking ? -1 : rasterZoom.current, tilesReady,
            live.filter((stroke) => entry.ids.has(resolveLayer(stroke))), hasSelection ? selectedIds : undefined,
            current?.kind === 'draw' ? current.stroke : undefined, dirty);
        });
      }
      if (sourceIsCurrent && (delta.removed.some(({ id }) => selectedIds.has(id)) ||
        delta.inserted.some(({ id }) => selectedIds.has(id)))) {
        refreshEraseSelection((revision) => revision + 1);
      }
    });
  }, [bandContent, canvasStrokes, hasSelection, liveStrokes, paintForeground, paintWithMaskPeeks, previewing, resolveLayer, selectedIds, stack, storedStrokes,
    targetId, tilesReady, viewport.dpr, visibleLayers]);

  useEffect(() => { setBrushDraft(null); }, [targetId, active, selectionIds, disabled]);
  const reportedStrokes = useMemo(() => hasSelection ? selection.strokes : noStrokes, [hasSelection, selection.strokes]);
  useEffect(() => { reportSelection(targetId, reportedStrokes); }, [reportSelection, targetId, reportedStrokes]);
  useEffect(() => () => reportSelection(targetId, []), [reportSelection, targetId]);
  useEffect(() => {
    if (crop && !canEdit(imageLayer(crop.image))) setCrop(null);
    if (noteId && !editableObjects.notes.some((note) => note.id === noteId)) setNoteId(null);
  }, [crop, noteId, canEdit, imageLayer, editableObjects]);

  useLayoutEffect(() => { paintActive(); }, [paintActive, mathAnswer]);
  useLayoutEffect(() => () => {
    clearTimeout(holdTimer.current);
    releasePen.current?.();
    releasePen.current = undefined;
    cancelAnimationFrame(activeFrame.current);
    flushCameraFrame(false);
    cancelTransformFrame();
    exitWritingLock();
    if (gesture.current?.kind === 'draw' || gesture.current?.kind === 'shape') setWriting(false);
    if (gesture.current?.kind === 'draw' || gesture.current?.kind === 'shape') sendLiveInk(gesture.current.stroke, 'cancel');
    if (gesture.current?.kind === 'erase') useInkStore.getState().cancelEraseSession(targetId);
    stopSelectionTracking();
  }, [cancelTransformFrame, exitWritingLock, flushCameraFrame, sendLiveInk, setWriting, stopSelectionTracking, targetId]);
  useLayoutEffect(() => {
    if (editsBlocked || offscreen) exitWritingLock();
  }, [editsBlocked, exitWritingLock, offscreen]);
  useLayoutEffect(() => {
    if (!readOnly) return;
    const current = gesture.current;
    if (current?.kind === 'draw' || current?.kind === 'shape') sendLiveInk(current.stroke, 'cancel');
    if (current?.kind === 'erase') useInkStore.getState().cancelEraseSession(targetId);
    if (current && current.kind !== 'pan') {
      releasePen.current?.();
      releasePen.current = undefined;
      gesture.current = null;
      pointerId.current = null;
      clearTimeout(holdTimer.current);
      setWriting(false);
      stopSelectionTracking();
      renderActive();
    }
    if (selectionIds.length) setSelectionIds([], { recordHistory: false });
    cancelTransformFrame();
    setTransform(null);
    setCrop(null);
    setNoteId(null);
    dismissMathAnswer();
    activeSideButtonRef.current = null;
    if (nib.current) nib.current.style.visibility = 'hidden';
    if (sidePill.current) sidePill.current.hidden = true;
  }, [readOnly, cancelTransformFrame, dismissMathAnswer, renderActive, selectionIds.length, sendLiveInk, setSelectionIds, setWriting, stopSelectionTracking, targetId]);
  const commitTransform = useCallback((ids: readonly string[], next: SelectionTransform) => {
    if (editsBlockedRef.current) return;
    const matrix = next.matrix;
    if (matrix.a === 1 && matrix.b === 0 && matrix.c === 0 && matrix.d === 1 && matrix.e === 0 && matrix.f === 0) return;
    const state = useInkStore.getState();
    state.transformSelection(targetId, transformSelection(readSelection(targetId, ids), matrix, {
      scaleStrokeWidth: !state.selectionLockStrokeWidth && next.scale !== null && next.scale !== 1,
    }), transformSpatialSelection(readSelectedAnchors(targetId, ids), matrix));
  }, [targetId]);

  const flushWheelTransform = useCallback(function flush(resetPreview = true) {
    endSelectionWheelEdit(flush);
    if (resetPreview) flushTransformFrame();
    else cancelTransformFrame();
    const burst = wheelTransform.current;
    if (!burst) return;
    wheelTransform.current = null;
    clearTimeout(burst.timer);
    commitTransform(burst.selectionIds, burst.preview);
    if (resetPreview) setTransform(null);
  }, [cancelTransformFrame, commitTransform, flushTransformFrame]);

  useLayoutEffect(() => () => flushWheelTransform(false), [flushWheelTransform]);
  useLayoutEffect(() => { flushWheelTransform(); }, [flushWheelTransform, hasSelection, selectionIds, tool]);

  useEffect(() => {
    if (!hasSelection) return;
    const pointerDown = () => flushWheelTransform();
    const keyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) {
        if (event.target instanceof Element && event.target.closest('.lg-select-trigger[aria-expanded="true"], .lg-select-menu')) return;
        flushWheelTransform();
        const current = gesture.current;
        if (current?.kind === 'transform' || current?.kind === 'selection-outside') {
          gesture.current = null;
          pointerId.current = null;
          cancelTransformFrame();
          setTransform(null);
        }
        setSelectionIds([]);
      } else if ((event.ctrlKey || event.metaKey) && !isEditing(event.target) && ['z', 'y'].includes(event.key.toLowerCase())) {
        flushWheelTransform();
      }
    };
    window.addEventListener('pointerdown', pointerDown, true);
    window.addEventListener('keydown', keyDown, true);
    return () => {
      window.removeEventListener('pointerdown', pointerDown, true);
      window.removeEventListener('keydown', keyDown, true);
    };
  }, [hasSelection, cancelTransformFrame, flushWheelTransform, setSelectionIds]);

  useLayoutEffect(() => {
    resetMaskHover();
  }, [camera.x, camera.y, zoom, crop, editsBlocked, layers, offscreen, pickingLinkTarget, resetMaskHover, strokes, tool]);

  useLayoutEffect(() => {
    if (disabled) return;
    const element = root.current!;
    const handleWheel = (event: Event, input: WheelInput) => {
      if (!(event.target instanceof Element) || event.target.closest('.ink-canvas') !== element) return;
      const hover = maskHover.current;
      const shape = hover?.stroke.shape;
      if (hover && shape && !gesture.current && !offscreenRef.current && !editsBlockedRef.current &&
        (event.target === element || event.target.matches('.ink-selection-interior'))) {
        event.preventDefault();
        event.stopPropagation();
        const delta = normalizeWheelDelta(input.deltaY || input.deltaX, input.deltaMode);
        if (!Number.isFinite(delta) || !delta) return;
        const existing = maskPeeks.current.get(hover.stroke.id);
        const opacity = Math.max(maskPeekMinOpacity, Math.min(1, (existing?.target ?? 1) - delta / 300));
        if (opacity !== (existing?.target ?? 1)) {
          const from = existing?.opacity ?? 1;
          maskPeeks.current.set(hover.stroke.id, { stroke: hover.stroke, layer: resolveLayer(hover.stroke), opacity: from,
            from, target: opacity, startedAt: performance.now(),
            invalidateTiles: existing?.stroke.shape === shape ? existing.invalidateTiles : true });
          animateMaskPeeks();
        }
        return;
      }
      if (event.target.closest(selectionWheelExclusions)) return;
      const dy = normalizeWheelDelta(input.deltaY, input.deltaMode);
      if (hasSelection && box) {
        pulseGlassMotion();
        event.preventDefault();
        event.stopPropagation();
        if (!Number.isFinite(dy) || !dy || gesture.current || touches.size) return;
        let burst = wheelTransform.current;
        if (!burst) {
          beginSelectionWheelEdit(flushWheelTransform);
          const pivot = center(getSpatialSelectionBounds(readSelection(targetId, selectionIds), readSelectedAnchors(targetId, selectionIds)) ?? box);
          burst = { selectionIds, pivot, scale: 1, radians: 0, preview: initialTransform };
        }
        const rotation = input.shiftKey || input.altKey;
        if (rotation) {
          const next = burst.radians - dy * Math.PI / 3600;
          burst.radians = Math.atan2(Math.sin(next), Math.cos(next));
        } else {
          burst.scale = Math.min(10, Math.max(.1, burst.scale * computeWheelZoomScale(dy, wheelZoomSensitivity)));
        }
        const angle = snapRotationRadians(burst.radians, false);
        burst.preview = {
          matrix: multiplyMatrix(rotateAround(burst.pivot, angle.radians), scaleAround(burst.pivot, burst.scale)),
          angle: rotation ? Math.round(angle.degrees) : null,
          scale: !rotation || burst.scale !== 1 ? burst.scale : null,
        };
        clearTimeout(burst.timer);
        burst.timer = setTimeout(flushWheelTransform, 350);
        wheelTransform.current = burst;
        scheduleTransform(burst.preview);
      } else if (!finite) {
        pulseGlassMotion();
        event.preventDefault();
        zoomAt(local(input), liveCamera.current.zoom * computeWheelZoomScale(dy, wheelZoomSensitivity));
      }
    };
    const native = (event: WheelEvent) => handleWheel(event, event);
    const routed = (event: Event) => {
      const { detail } = event as CustomEvent<WheelInput>;
      if (detail) handleWheel(event, detail);
    };
    element.addEventListener('wheel', native, { passive: false });
    element.addEventListener(ROUTED_WHEEL_EVENT, routed);
    return () => {
      element.removeEventListener('wheel', native);
      element.removeEventListener(ROUTED_WHEEL_EVENT, routed);
    };
  }, [animateMaskPeeks, box, disabled, finite, flushWheelTransform, hasSelection, local, resolveLayer, scheduleTransform, selectionIds, targetId, touches, wheelZoomSensitivity, zoomAt]);

  function makeNote(at: Point, content = '', math = false): void {
    if (editsBlockedRef.current || (math && !roomMathEnabled)) return;
    const id = crypto.randomUUID(), now = Date.now();
    const added = useInkStore.getState().addNote({ id, targetId, x: at.x, ...notePlacementOnPaper(at.y, paper), width: 280, content, collapsed: false, createdAt: now, updatedAt: now,
      fontSize: targetId.startsWith('pdf-page:') ? 12 : 15, ...(math && { layerId: 'ai-notes' }) });
    if (added === false) return;
    onUserInteract?.(liveCamera.current);
    setNoteId(id);
    setSelectionIds([], { recordHistory: false });
  }

  const cutting = useRef(false);

  function selectionCopyOptions() {
    const { documents } = useInkStore.getState();
    return { layers, paper, darkPaper, includePaperBackground,
      docRefCover: (id: string) => documents.find((doc) => doc.id === id && doc.trashedAt === null)?.coverDataUrl };
  }

  function writeSelection(requireSystem: boolean) {
    return copySelection(selection, selectionCopyOptions(), requireSystem);
  }

  function copy(): boolean {
    if (!box) return false;
    void writeSelection(false).then((written) => notify(written ? '已拷贝选区' : '已保留应用内拷贝'), () => notify('无法拷贝选区'));
    return true;
  }

  function cut(): boolean {
    if (!hasSelection || editsBlockedRef.current || selectedAnchors.length || cutting.current) return false;
    const cutIds = [...selectionIds];
    const cutSnapshot = JSON.stringify(selection);
    cutting.current = true;
    void writeSelection(true).then((written) => {
      if (!written) { notify('无法剪切，已保留选区'); return; }
      const state = useInkStore.getState();
      if (editsBlockedRef.current || JSON.stringify(state.selectionByTarget[targetId] ?? []) !== JSON.stringify(cutIds) ||
        JSON.stringify(readSelection(targetId, cutIds)) !== cutSnapshot) return;
      state.deleteSelection(targetId, selectedElementIds(selection));
      setSelectionIds([], { recordHistory: false });
      notify('已剪切');
    }, () => notify('无法剪切，已保留选区')).finally(() => { cutting.current = false; });
    return true;
  }

  function insertNative(items: InkSelection, at: Point): void {
    const bounds = getSelectionBounds(items);
    if (!bounds) return;
    const original = center(bounds);
    const moved = transformSelection(items, translate(at.x - original.x + 12, at.y - original.y + 12));
    const ids = useInkStore.getState().duplicateSelection(targetId, moved, true);
    if (ids.length) onUserInteract?.(liveCamera.current);
    setSelectionIds(ids, { recordHistory: false });
  }

  async function paste(data: DataTransfer | null): Promise<void> {
    if (editsBlockedRef.current) return;
    const at = lastPointer.current ? world(lastPointer.current, liveCamera.current) : getCenter();
    try {
      const item = await readClipboard(data);
      if (editsBlockedRef.current) return;
      if (item?.kind === 'inkos') insertNative(item.selection, at);
      if (item?.kind === 'image') {
        const image = await createCanvasImage(item.file, targetId, at);
        if (editsBlockedRef.current) return;
        if (useInkStore.getState().addImage(image) === false) return;
        onUserInteract?.(liveCamera.current);
        setSelectionIds([image.id], { recordHistory: false });
      }
      if (item?.kind === 'text') makeNote(at, item.text);
    } catch { notify('无法粘贴此内容'); }
  }

  function duplicate(): void {
    if (!box || editsBlockedRef.current) return;
    const moved = transformSelection(selection, translate(18 / zoom, 18 / zoom));
    setSelectionIds(useInkStore.getState().duplicateSelection(targetId, moved), { recordHistory: false });
  }

  function remove(): void {
    if (!box || editsBlockedRef.current) return;
    useInkStore.getState().deleteSelection(targetId, selectedElementIds(selection),
      selectedAnchors.map(({ link }) => link.id));
    setSelectionIds([], { recordHistory: false });
  }

  function transfer(document: InkDocument, mode: 'move' | 'copy'): boolean {
    const ids = selectedElementIds(selection);
    const count = useInkStore.getState().transferSelectionToDocument(targetId, ids, document.id, mode);
    if (!count) {
      notify('无法将选区转移到此文档');
      return false;
    }
    if (mode === 'move') {
      setSelectionIds([], { recordHistory: false });
      root.current?.focus({ preventScroll: true });
    }
    notify(`${mode === 'move' ? '已移动' : '已复制'} ${count} 个对象到 ${document.title}`);
    return true;
  }

  const commandsRef = useRef<CanvasCommands>(null!);
  commandsRef.current = {
    center: getCenter,
    camera: () => liveCamera.current,
    readOnly: editsBlocked,
    zoomBy: finite ? undefined : (factor) => zoomAt({ x: viewport.width / 2, y: viewport.height / 2 }, liveCamera.current.zoom * factor, 0, 0, true),
    fit: () => {
      const bounds = getArtboardBounds(artboard) ?? getSelectionBounds({ ...objects,
        strokes: Array.from(canvasStrokes.visibleStrokes()).filter((stroke) => visibleLayers.has(resolveLayer(stroke))) });
      if (!bounds) { updateCamera({ x: 0, y: 0, zoom: 1 }, true, .1, true); return; }
      const z = clampZoom(Math.min(2, (viewport.width - 100) / Math.max(1, bounds.maxX - bounds.minX), (viewport.height - 150) / Math.max(1, bounds.maxY - bounds.minY)));
      const mid = center(bounds);
      updateCamera({ x: viewport.width / 2 - mid.x * z, y: viewport.height / 2 - mid.y * z, zoom: z }, true, .1, true);
    },
    copy, cut, paste: (data) => void paste(data), duplicate, remove,
    clear: () => {
      flushWheelTransform();
      if (mathAnswerRef.current || mathRequest.current) { dismissMathAnswer(); return true; }
      if (!selectionIds.length && !crop) return false;
      setCrop(null);
      setSelectionIds([]);
      return true;
    },
    note: () => makeNote(lastPointer.current ? world(lastPointer.current, liveCamera.current) : getCenter()),
    mathNote: () => makeNote(getCenter(), '=', true),
    selection: () => selection,
  };
  useLayoutEffect(() => register(targetId, {
    center: () => commandsRef.current.center(),
    camera: () => commandsRef.current.camera(),
    get readOnly() { return commandsRef.current.readOnly; },
    get zoomBy() { return commandsRef.current.zoomBy; },
    fit: () => commandsRef.current.fit(),
    copy: () => commandsRef.current.copy(),
    cut: () => commandsRef.current.cut?.() ?? false,
    paste: (data) => commandsRef.current.paste(data),
    duplicate: () => commandsRef.current.duplicate(),
    remove: () => commandsRef.current.remove(),
    clear: () => commandsRef.current.clear(),
    note: () => commandsRef.current.note(),
    mathNote: () => commandsRef.current.mathNote(),
    selection: () => commandsRef.current.selection(),
  }), [register, targetId]);

  function readMotion(event: PointerEvent, coalesced = false): PointerEvent[] {
    let latest = motion.current?.pointerId === event.pointerId ? motion.current : null;
    const main = isValidCoalescedPoint(event, latest) ? event : null;
    const batch = coalesced ? event.getCoalescedEvents?.() ?? [] : [];
    const accepted: PointerEvent[] = [];
    for (const item of [...batch, event]) {
      if (latest && (item.timeStamp < latest.timeStamp || (item.type === 'pointermove' && item.timeStamp === latest.timeStamp &&
        item.clientX === latest.clientX && item.clientY === latest.clientY && item.pressure === latest.pressure &&
        item.tiltX === latest.tiltX && item.tiltY === latest.tiltY))) continue;
      if (!isValidCoalescedPoint(item, latest, item === event ? null : main ?? latest)) continue;
      latest = item;
      accepted.push(item);
    }
    if (latest) motion.current = latest;
    return batch.length > 1 ? filterCoalescedMicroNoise(accepted) : accepted;
  }

  function sample(event: PointerEvent, offset: Point): StrokePoint {
    const point = { x: event.clientX - offset.x, y: event.clientY - offset.y };
    return { ...world(point, liveCamera.current), pressure: event.pointerType === 'pen' ? event.pressure : event.pressure || .5,
      tiltX: event.tiltX, tiltY: event.tiltY, timestamp: event.timeStamp };
  }

  function extendErase(current: Extract<Gesture, { kind: 'erase' }>, events: readonly PointerEvent[], offset: Point): void {
    if (!events.length) return;
    const points = [current.last, ...events.map((event) =>
      world({ x: event.clientX - offset.x, y: event.clientY - offset.y }, liveCamera.current))];
    current.last = points[points.length - 1];
    useInkStore.getState().applyLiveErase(targetId, points, current.brush.size / 2, current.brush.eraserMode ?? 'partial');
  }

  function magneticOptions(): MagneticSnapOptions {
    if (!useInkStore.getState().magneticSnapEnabled) return { enabled: false };
    return { paperLine: createPaperSnapResolver(paper, committedCamera.current, viewport.dpr, artboard) };
  }

  function updateRuler(g: Extract<Gesture, {kind: 'draw'}>, point: Point): void {
    if (g.stroke.brush.smoothing < rulerSmoothingThreshold) return;
    const [first] = g.stroke.points;
    const last = g.stroke.points.at(-1);
    if (!first || !last || first === last) return;
    const { start, end, guide } = snapLine(first, last, magneticOptions(), g.shift);
    g.stroke.rulerSnap = start !== first || end !== last ? { start: { x: start.x, y: start.y }, end: { x: end.x, y: end.y } } : undefined;
    g.magnetic = guide && { guide, point };
  }

  function startHold(g: Extract<Gesture, {kind: 'draw'}>, point: StrokePoint): void {
    clearTimeout(holdTimer.current);
    const stylus = useInkStore.getState().stylusSettings;
    if (!stylus.holdToSnapEnabled || g.stroke.brush.kind === 'highlighter' || g.stroke.brush.kind === 'neon') return;
    g.hold = point;
    holdTimer.current = window.setTimeout(() => {
      if (gesture.current !== g || g.stroke.points.length < 3 || g.snapped) return;
      const recognized = recognizeShapeWithGuide(g.stroke.points, magneticOptions(), g.shift);
      if (!recognized) return;
      const { fitted, shape, guide } = recognized;
      const anchor = fitted.center ?? fitted.points[0];
      const handle = fitted.center && fitted.rx !== undefined ?
        { x: anchor.x + fitted.rx * Math.cos(fitted.angle ?? 0), y: anchor.y + fitted.rx * Math.sin(fitted.angle ?? 0) } :
        (fitted.kind === 'line' || fitted.kind === 'arrow') ? fitted.points[1] :
          fitted.points.reduce((best, p) => Math.hypot(p.x - anchor.x, p.y - anchor.y) > Math.hypot(best.x - anchor.x, best.y - anchor.y) ? p : best);
      const start = g.stroke.points[g.stroke.points.length - 1];
      g.snapped = { shape: fitted, anchor, handle, start, label: start };
      g.stroke.rulerSnap = undefined;
      g.stroke.snappedShape = shape;
      predicted.current = [];
      g.magnetic = guide && { guide, point: start, expiresAt: performance.now() + holdGuideDuration };
      renderActive();
    }, stylus.holdToSnapDelayMs);
  }

  function updateRecognizedShape(g: Extract<Gesture, {kind: 'draw'}>, at: Point): void {
    if (!g.snapped) return;
    const { shape, anchor, handle, start } = g.snapped;
    const adjusted = adjustSnappedShape(shape, anchor, { x: handle.x + at.x - start.x, y: handle.y + at.y - start.y });
    const snapped = snapRecognizedShape(adjusted, magneticOptions(), g.shift);
    g.stroke.snappedShape = snapped.shape;
    g.snapped.label = at;
    g.magnetic = snapped.guide && { guide: snapped.guide, point: at, expiresAt: performance.now() + holdGuideDuration };
  }

  function maskAt(point: Point): Stroke | undefined {
    const padding = 4 / liveCamera.current.zoom;
    return index.queryViewport(computePointsBBox([point], padding)).filter((stroke) => {
      const shape = stroke.shape;
      const layer = resolveLayer(stroke);
      if (!shape?.maskReveal || !canEdit(layer) || layerOpacity.get(layer) === 0) return false;
      if (pointInShapeFill(shape, point)) return true;
      const badge = shapeMaskBadge(shape);
      if (!badge) return false;
      const center = rotateShapePoint(shape, badge);
      return Math.hypot(point.x - center.x, point.y - center.y) <= badge.radius + padding;
    }).sort((a, b) => (layerOrder.get(resolveLayer(b)) ?? -1) - (layerOrder.get(resolveLayer(a)) ?? -1) ||
      order.get(b.id)! - order.get(a.id)!)[0];
  }

  function tryToggleMask(end: Point, event: PointerEvent): boolean {
    if (editsBlocked) return false;
    const pointer = lastCanvasPointer.current;
    if (!pointer?.maskId || pointer.id !== event.pointerId || pointer.moved ||
      event.timeStamp - pointer.time > maskTapDuration || maskAt(end)?.id !== pointer.maskId) return false;
    resetMaskHover();
    useInkStore.getState().toggleShapeMaskReveal(targetId, pointer.maskId);
    pointer.maskId = undefined;
    pointer.moved = true;
    return true;
  }

  function updateMaskHover(e: ReactPointerEvent<HTMLDivElement>): void {
    const target = e.target instanceof Element && (e.target === root.current || e.target.matches('.ink-selection-interior'));
    const stroke = target && !editsBlocked && !offscreen && !gesture.current && !crop && !pickingLinkTarget &&
      !spaceHeld.current && !e.buttons && e.pointerType !== 'touch' && isValidCoalescedPoint(e.nativeEvent)
      ? maskAt(world(local(e), liveCamera.current)) : undefined;
    if (maskHover.current?.stroke !== stroke || stroke?.shape?.revealed) resetMaskHover();
    if (stroke?.shape && !stroke.shape.revealed) {
      maskHover.current = { stroke, pointerId: e.pointerId };
      e.currentTarget.dataset.wheelZone = 'mask-tape';
    }
  }

  function updateShape(current: Extract<Gesture, {kind: 'shape'}>, at: Point, shift: boolean): void {
    current.distance = Math.hypot(at.x - current.start.x, at.y - current.start.y) * liveCamera.current.zoom;
    const { shape, guide } = shapeDragPreview(current.config, current.start, at, shift, magneticOptions());
    current.magnetic = current.distance >= 3 && guide ? { guide, point: at } : undefined;
    current.stroke = { ...current.stroke, shape, points: shapeStrokePoints(shape, current.stroke.createdAt) };
    current.stroke.bbox = strokeBounds(current.stroke);
    const now = performance.now();
    if (now - current.lastPublishedAt >= 33) {
      current.lastPublishedAt = now;
      sendLiveInk(current.stroke, 'start', current.stroke.points);
    }
  }

  const layerRank = (id: LayerId) => layerOrder.get(id) ?? -1;

  function topObject<T extends Parameters<typeof objectCorners>[0]>(items: readonly T[], at: Point, getLayer: (item: T) => LayerId): T | undefined {
    let top: T | undefined;
    let topRank = -Infinity;
    for (const item of items) {
      const rank = layerRank(getLayer(item));
      if (rank >= topRank && pointInPolygon(at, objectCorners(item))) {
        top = item;
        topRank = rank;
      }
    }
    return top;
  }

  function selectAt(end: Point, options?: SelectionOptions): void {
    const note = topObject(editableObjects.notes, end, noteLayer);
    const stroke = index.hitTestPoint(end.x, end.y, 6 / liveCamera.current.zoom)
      .filter((item) => canEdit(resolveLayer(item)))
      .sort((a, b) => layerRank(resolveLayer(b)) - layerRank(resolveLayer(a)) || order.get(b.id)! - order.get(a.id)!)[0];
    const foreground = note && (!stroke || layerRank(noteLayer(note)) >= layerRank(resolveLayer(stroke))) ? note : stroke;
    const frame = topObject(editableObjects.pageFrames, end, imageLayer);
    const card = topObject(editableObjects.docRefs, end, imageLayer) ?? topObject(editableObjects.clips, end, imageLayer) ??
      topObject(editableObjects.images, end, imageLayer);
    const background = frame && (!card || layerRank(imageLayer(frame)) > layerRank(imageLayer(card))) ? frame : card;
    const id = foreground?.id ?? background?.id;
    const currentIds = options?.previousIds ?? useInkStore.getState().selectionByTarget[targetId] ?? noSelectionIds;
    setSelectionIds(applyModifierSelection(currentIds, id, options?.additive ?? false), options);
  }

  function selectWith(g: Extract<Gesture, {kind: 'select'}>, end: Point, options?: SelectionOptions): void {
    const points = [...g.points, end];
    const travelBounds = computePointsBBox(points);
    const start = g.points[0];
    if ((travelBounds.maxX - travelBounds.minX) * g.zoom < 6 && (travelBounds.maxY - travelBounds.minY) * g.zoom < 6 &&
      Math.hypot(end.x - start.x, end.y - start.y) * g.zoom < 6) {
      selectAt(end, options);
      return;
    }
    const region = g.rect ? computePointsBBox([start, end]) : travelBounds;
    const candidates = index.queryViewport(region).filter((stroke) => canEdit(resolveLayer(stroke)));
    const polygon = g.rect ? boxCorners(region) : points;
    const elementIds = areaSelectionIds(polygon, region, candidates, editableObjects, {
      getCardLayerRank: (card) => layerOrder.get(imageLayer(card)) ?? -1,
    });
    setSelectionIds([...elementIds, ...areaSpatialAnchorIds(polygon, elementIds, targetAnchors)], options);
  }

  function showMathAnswer(answer: MathAnswer): void {
    mathAnswerRef.current = answer;
    setMathAnswer(answer);
    setEditingMath(false);
  }

  function resolveMathAnswer(context: MathAnswerContext, evaluation: MathNoteResult): void {
    showMathAnswer(createMathAnswer(context, evaluation, targetId, useInkStore.getState().workspaceSettings.mathResultFormat));
  }

  function toggleMathAnswerFormat(): void {
    const answer = mathAnswerRef.current;
    if (answer?.kind === 'resolved' && answer.hasAlternateFormat) showMathAnswer(toggleMathAnswerPreview(answer, targetId));
  }

  function queueMathAnswer(stroke: Stroke): void {
    const state = useInkStore.getState();
    const mode = resolveMathAutoMode(state.workspaceSettings);
    if (mode === 'off') return;

    if (!inlineMathEnabled(state.workspaceSettings)) return;
    const input = state.strokesByTarget[targetId] ?? noStrokes;
    const layerStrokes = input.filter((item) => authorVisible(item) && resolveLayer(item) === stroke.layerId);
    const equalsBounds = detectTrailingEquals(layerStrokes, stroke.id);
    if (!equalsBounds) return;
    const expressionStrokes = collectLeftExpressionStrokes(layerStrokes, equalsBounds);
    if (!expressionStrokes.length) return;

    dismissMathAnswer();
    const expressionBounds = computePointsBBox([
      ...boxCorners(equalsBounds), ...expressionStrokes.flatMap(({ bbox }) => boxCorners(bbox)),
    ]);
    const context = { expressionBounds, equalsBounds, brush: stroke.brush, layerId: stroke.layerId, input, expressionStrokes };
    const controller = new AbortController();
    const run = async () => {
      const { signal } = controller;
      if (signal.aborted || !mathInputIsCurrent(input, stroke.layerId)) return;
      const { workspaceSettings } = useInkStore.getState();
      const backend = getWorkspaceOcrBackend(workspaceSettings);
      const { answer, complexFallback, ocrAvailable, recognizedExpression, evalStatus, evalError } = await resolveHandwrittenMathPipeline(
        { clusterId: `math:${stroke.id}`, strokes: expressionStrokes },
        isTauri() || Boolean(backend.backendUrl) ? backend : undefined,
        { ...handwrittenMathOptions(workspaceSettings), signal },
      );
      if (signal.aborted || !mathInputIsCurrent(input, stroke.layerId)) return;

      const autoMode = resolveMathAutoMode(workspaceSettings);
      if (answer) {
        resolveMathAnswer(context, answer);
      } else if (autoMode === 'always' && complexFallback) {
        showMathAnswer(createComplexMathFallback(context, ocrAvailable, recognizedExpression, evalStatus, evalError));
      }
      // Silent suggestions only show a bubble when an answer resolves.
    };
    const timer = window.setTimeout(() => {
      void run().catch((error: unknown) => {
        if (!controller.signal.aborted) console.error(error);
      }).finally(() => {
        if (mathRequest.current?.controller === controller) {
          mathRequest.current = null;
          setPendingEquals(null);
        }
      });
    }, 450);
    mathRequest.current = { timer, controller, context };
    setPendingEquals(equalsBounds);
  }

  function acceptMathAnswer(answer = mathAnswerRef.current, learn = true): void {
    if (editsBlockedRef.current) return;
    dismissMathAnswer();
    if (answer?.kind !== 'resolved' || !mathInputIsCurrent(answer.input, answer.layerId)) return;
    const { addStroke, addNote, workspaceSettings } = useInkStore.getState();
    if (answer.strokes.length) {
      const added = answer.strokes.map((stroke) => addStroke(stroke, answer.layerId));
      if (added.some((accepted) => accepted !== false)) onUserInteract?.(liveCamera.current);
    } else {
      const now = Date.now();
      const added = addNote({ id: crypto.randomUUID(), targetId, layerId: 'ai-notes', x: answer.equalsBounds.maxX + 8, y: answer.equalsBounds.minY,
        width: 160, height: 64, content: answer.result, collapsed: false, createdAt: now, updatedAt: now });
      if (added !== false) onUserInteract?.(liveCamera.current);
    }
    if (learn && workspaceSettings.autoLearnHandwriting !== false && answer.expressionStrokes?.length) {
      void learnHandwritingFromAcceptedMath(answer.expression, answer.expressionStrokes).catch(() => undefined);
    }
  }

  function finish(end?: Point, cancel = false, strokeComplete = false, event?: PointerEvent): void {
    flushCameraFrame();
    flushTransformFrame();
    const current = gesture.current;
    if (current?.kind === 'select') clearSelectionHoldAtB();
    if (liftTimer.current) clearTimeout(liftTimer.current);
    liftTimer.current = null;
    if (liftStageTimer.current) clearTimeout(liftStageTimer.current);
    liftStageTimer.current = null;
    if (current?.kind !== 'transform' || !current.dragRequested || !current.nativeStarted) {
      liftSequence.current += 1;
      liftAbort.current?.abort();
      liftAbort.current = null;
      liftPng.current = null;
      liftStaged.current = null;
      liftCapture.current = null;
      setSelectionLifted(false);
      setHideLiftGhost(false);
      setLiftGhostUrl(null);
    }
    predicted.current = [];
    const previousIds = current?.kind === 'select' && current.buttonLasso ? buttonLassoPreviousIds.current : undefined;
    gesture.current = null;
    // Awaiting pulls resume in a microtask after this event has committed addStroke.
    releasePen.current?.();
    releasePen.current = undefined;
    if (current?.kind === 'draw') exitWritingLock();
    clearTimeout(holdTimer.current);
    if (snapPill.current) {
      snapPill.current.hidden = true;
      delete snapPill.current.dataset.snapGuideLabel;
    }
    if (current?.kind === 'select') stopSelectionTracking();
    cancel ||= editsBlockedRef.current;
    const additive = Boolean(event && (event.shiftKey || event.ctrlKey || event.metaKey));
    const toggledMask = !cancel && !additive && end && event && tryToggleMask(end, event);
    if (current?.kind === 'draw' || current?.kind === 'shape') {
      const discard = cancel || toggledMask || (current.kind === 'shape' && (!strokeComplete || current.distance < 3));
      sendLiveInk(current.stroke, discard ? 'cancel' : 'end');
    }
    if (toggledMask) {
      if (current?.kind === 'draw' || current?.kind === 'shape') setWriting(false);
      if (current?.kind === 'transform' || current?.kind === 'selection-outside') {
        cancelTransformFrame();
        setTransform(null);
      }
      renderActive();
      return;
    }
    if (!current) return;
    const state = useInkStore.getState();
    if (current.kind === 'draw') {
      setWriting(false);
      if (!cancel) {
        let bbox = strokeBounds(current.stroke);
        if (finite && viewport.width > 0 && viewport.height > 0) {
          const camera = liveCamera.current;
          const pageBounds = computePointsBBox([world({ x: 0, y: 0 }, camera), world({ x: viewport.width, y: viewport.height }, camera)]);
          const brush = current.stroke.brush;
          const pad = brush.kind === 'engineering' ? brush.size * 4 : maximumStrokeRadius(brush);
          bbox = clampFiniteStrokeBBox(bbox, pageBounds, pad);
        }
        const stroke = { ...current.stroke, bbox };
        if (state.addStroke(stroke, stroke.layerId) !== false) {
          sync?.machine.recordLocalStroke(stroke.id);
          pendingStrokes.current.push(stroke);
          onUserInteract?.(liveCamera.current);
          if (strokeComplete) queueMathAnswer(stroke);
        }
      }
    } else if (current.kind === 'shape') {
      setWriting(false);
      if (strokeComplete && current.distance >= 3 && state.addStroke(current.stroke, current.stroke.layerId) !== false) {
        sync?.machine.recordLocalStroke(current.stroke.id);
        pendingStrokes.current.push(current.stroke);
        onUserInteract?.(liveCamera.current);
      }
    } else if (current.kind === 'erase') {
      if (cancel) state.cancelEraseSession(targetId);
      else state.commitEraseSession(targetId);
    } else if (current.kind === 'select' && end && !cancel) {
      selectWith(current, end, { previousIds, additive });
    } else if (current.kind === 'transform' || current.kind === 'selection-outside') {
      if (!cancel && end && additive && !lastCanvasPointer.current?.moved &&
        (current.kind === 'selection-outside' || current.handle === 'move')) {
        selectAt(end, { additive: true });
      } else if (current.moved && !cancel) commitTransform(selectionIds, current.preview);
      else if (!cancel && current.kind === 'selection-outside') setSelectionIds([]);
      cancelTransformFrame();
      setTransform(null);
    }
    renderActive();
  }

  function start(e: ReactPointerEvent, event: PointerEvent, p: Point, offset: Point, temporary: StylusOverride): void {
    const state = useInkStore.getState();
    const at = world(p, liveCamera.current);
    if (temporary === 'undo') return;
    const activeTool = readOnly ? 'pan' : temporary === 'lasso' ? 'select-lasso' : temporary ?? state.activeTool;
    const preset = state.brushSlots.find((slot) => slot.kind === activeTool);
    const selectedBrush = state.activeBrushPreset.kind === activeTool ? state.activeBrushPreset :
      preset ?? { ...state.activeBrushPreset, kind: activeTool as BrushPreset['kind'] };
    if ((e.pointerType === 'mouse' && e.button === 1) || spaceHeld.current || activeTool === 'pan') {
      pauseFollowingViewport();
      const client = { x: event.clientX, y: event.clientY };
      gesture.current = { kind: 'pan', startClient: client, lastClient: client, startOrigin: liveCamera.current };
    } else if (isSelect(activeTool)) {
      beginSelection(at, e.pointerId, activeTool === 'select-rect', false, { x: e.clientX, y: e.clientY });
    } else if (activeTool === 'note') {
      e.preventDefault();
      makeNote(at);
    } else if (activeTool === 'laser') {
      const trail = { config: { ...state.laserConfig }, points: [] };
      const laserGesture: Extract<Gesture, { kind: 'laser' }> = { kind: 'laser', trail, lastPublishedAt: -Infinity };
      gesture.current = laserGesture;
      appendLaserPoint(laserTrails.current, trail, at, performance.now());
      publishLaser(laserGesture);
    } else if (activeTool === 'shape') {
      const layerId = state.getCreationLayer(targetId, 'tool:shape');
      if (!layerId) return;
      const config = { ...state.shapeConfig };
      const now = Date.now();
      const authorUserId = state.workspaceSettings.accountId;
      const authorName = state.workspaceSettings.accountProfile?.name || state.workspaceSettings.accountProfile?.username;
      const stroke: Stroke = { id: crypto.randomUUID(), targetId, layerId, points: [],
        ...(authorUserId ? { authorUserId } : {}), ...(authorName ? { authorName } : {}),
        brush: { id: 'shape', name: 'Shape', kind: 'gel', color: config.color, size: config.strokeWidth, opacity: config.opacity, smoothing: 0 },
        bbox: computePointsBBox([at]), cluster_id: null, dirty: true, createdAt: now, updatedAt: now };
      gesture.current = { kind: 'shape', stroke, config, start: at, distance: 0, lastPublishedAt: -Infinity };
      setWriting(true);
    } else if (activeTool === 'eraser') {
      dismissMathAnswer();
      gesture.current = { kind: 'erase', last: at, brush: selectedBrush };
      state.beginEraseSession(targetId);
      state.applyLiveErase(targetId, [at], selectedBrush.size / 2, selectedBrush.eraserMode ?? 'partial');
    } else if (brushKinds.has(activeTool)) {
      const layerId = state.getCreationLayer(targetId, autoLayerIdForBrush(selectedBrush.kind));
      if (!layerId) return;

      // Auto-dismiss any unaccepted auto-suggested math bubble when starting a new stroke
      const answer = mathAnswerRef.current;
      if (answer && !editingMath && !lastCanvasPointer.current?.maskId) {
        const padding = 3 / zoom;
        // If starting to draw outside the resolved answer bounds, accept it; otherwise dismiss
        if (answer.kind === 'resolved' &&
          (at.x < answer.bounds.minX - padding || at.x > answer.bounds.maxX + padding ||
          at.y < answer.bounds.minY - padding || at.y > answer.bounds.maxY + padding)) {
          acceptMathAnswer(answer, false);
        } else {
          dismissMathAnswer();
        }
      }

      const now = Date.now();
      const engineVersion = selectedBrush.kind === 'fountain' || selectedBrush.kind === 'gel' ? selectedBrush.engineVersion ?? 2 : undefined;
      const rawPoint = sample(event, offset);
      const point = shouldUseInkEngineV2({ brush: selectedBrush, engineVersion }) ? canonicalizeStrokePoint(rawPoint) : rawPoint;
      const pointerType = e.pointerType === 'pen' || e.pointerType === 'touch' || e.pointerType === 'mouse' ? e.pointerType : undefined;
      const authorUserId = state.workspaceSettings.accountId;
      const authorName = state.workspaceSettings.accountProfile?.name || state.workspaceSettings.accountProfile?.username;
      const stroke: Stroke = { id: crypto.randomUUID(), targetId, layerId, points: [point],
        ...(authorUserId ? { authorUserId } : {}), ...(authorName ? { authorName } : {}),
        brush: { ...selectedBrush }, pointerType, ...(engineVersion === undefined ? {} : { engineVersion }),
        pressureGamma: selectedBrush.pressureGamma ?? state.stylusSettings.pressureGamma, bbox: computePointsBBox([at]), cluster_id: null,
        dirty: true, createdAt: now, updatedAt: now };
      const g = { kind: 'draw' as const, stroke, hold: point, shift: event.shiftKey };
      gesture.current = g;
      if (!lastCanvasPointer.current?.maskId || lastCanvasPointer.current.moved) {
        writingStroke.current = true;
        writingLock.enterWritingLock(e.clientX, e.clientY);
      }
      sendLiveInk(stroke, 'start', [point]);
      setWriting(true);
      startHold(g, point);
    }
    if (gesture.current?.kind === 'draw' || gesture.current?.kind === 'shape' || gesture.current?.kind === 'erase') {
      releasePen.current = sync?.machine.beginStroke();
    }
    renderActive();
  }

  function publishLaser(current: Extract<Gesture, { kind: 'laser' }>, force = false): void {
    const now = performance.now();
    if (!force && now - current.lastPublishedAt < 33) return;
    const { points, config } = current.trail;
    const first = points.findIndex(({ timestamp }) => timestamp > current.lastPublishedAt);
    if (first < 0) return;
    current.lastPublishedAt = now;
    liveRoom()?.sendLaser({ trailId: crypto.randomUUID(), targetId, strokeColor: config.color, size: config.size,
      points: points.slice(Math.max(0, first - 1)).map(({ x, y, timestamp }) => ({ x, y, t: timestamp })) });
  }

  function trackCanvasPointerMovement(e: Pick<PointerEvent, 'pointerId' | 'clientX' | 'clientY'>): void {
    const pointer = lastCanvasPointer.current;
    if (pointer?.id === e.pointerId && Math.hypot(e.clientX - pointer.x, e.clientY - pointer.y) >= maskTapDistance) {
      pointer.moved = true;
    }
  }

  const cancelTouch = useEffectEvent(() => {
    touches.clear();
    // A palm can land a frame before the nib, including on an adjacent page.
    if (pointerId.current !== null && lastCanvasPointer.current?.type === 'touch') {
      const id = pointerId.current;
      pointerId.current = null;
      finish(undefined, true);
      if (root.current?.hasPointerCapture?.(id)) root.current.releasePointerCapture(id);
    }
  });
  useLayoutEffect(() => palm.onPenContact(cancelTouch), [palm]);

  function penButton(e: PointerEvent, contact: boolean, p?: Point) {
    const previous = activeSideButtonRef.current?.pointerId === e.pointerId ? activeSideButtonRef.current.held : null;
    const settings = useInkStore.getState().stylusSettings;
    const held = updateHeldStylusButton(e, previous, contact, contact && pointerId.current === null, performance.now());
    activeSideButtonRef.current = held ? { pointerId: e.pointerId, held } : null;
    const action = resolveStylusButtonAction(held, settings);
    const pill = sidePill.current;
    if (pill) {
      pill.hidden = !action || !p;
      if (held && action && p) {
        const text = `侧键${held.button} · ${buttonLabels[action]}`;
        if (pill.textContent !== text) pill.textContent = text;
        pill.style.left = `${Math.max(58, Math.min(viewport.width - 58, p.x + 12))}px`;
        pill.style.top = `${Math.max(31, p.y - 14)}px`;
      }
    }
    return { action, changed: action !== resolveStylusButtonAction(previous, settings), wasHeld: !!previous };
  }

  function positionNib(e: ReactPointerEvent, p: Point, action: StylusOverride): void {
    if (!nib.current) return;
    const state = useInkStore.getState();
    const temporaryBrush = action === 'eraser' || action === 'highlighter' ? state.brushSlots.find((s) => s.kind === action) : null;
    const activeBrush = temporaryBrush ?? brush;
    const size = Math.max(4, activeBrush.size * zoom);
    const style = nib.current.style;
    if (lastNibSize.current !== size) {
      style.width = `${size}px`;
      style.height = `${size}px`;
      lastNibSize.current = size;
    }
    const erasing = activeBrush.kind === 'eraser';
    style.setProperty('--nib-ink', erasing ? 'rgba(248, 248, 246, 0.72)' : activeBrush.color);
    style.setProperty('--nib-fill-opacity', `${activeBrush.opacity * (erasing ? 1 : activeBrush.kind === 'highlighter' ? 0.28 : 0.16) * 100}%`);
    style.transform = `translate3d(${p.x - size / 2}px, ${p.y - size / 2}px, 0)`;
    const wasVisible = style.visibility === 'visible';
    const visible = e.pointerType !== 'touch' && !spaceHeld.current && e.target === root.current &&
      action !== 'pan' && action !== 'lasso' && action !== 'undo' &&
      (temporaryBrush || brushKinds.has(tool));
    style.visibility = visible ? 'visible' : 'hidden';
    if (visible && !wasVisible && e.buttons === 0) triggerNibRipple(e.timeStamp);
  }

  function triggerNibRipple(time: number): void {
    const element = nib.current;
    if (!element || time - lastNibRippleAt.current < 600) return;
    lastNibRippleAt.current = time;
    element.classList.remove('ink-nib-locate');
    void element.offsetWidth;
    element.classList.add('ink-nib-locate');
  }

  function capturePointer(id: number): void {
    try {
      root.current?.setPointerCapture(id);
    } catch {
      // Synthetic or already-ended pointers cannot be captured.
    }
  }

  function beginSelection(at: Point, id: number, rect: boolean, buttonLasso: boolean, startClient?: Point): boolean {
    if (!acquireActiveLasso(lassoOwner, id)) return false;
    gesture.current = { kind: 'select', points: [at], zoom: liveCamera.current.zoom, rect, buttonLasso, startClient };
    const controller = new AbortController();
    selectionTracking.current = controller;
    const dispatch = (event: Event) => selectionEvent.current(event);
    for (const type of ['pointermove', 'pointerup', 'pointercancel', 'blur']) {
      window.addEventListener(type, dispatch, { capture: true, signal: controller.signal });
    }
    return true;
  }

  useLayoutEffect(() => {
    selectionEvent.current = (event) => {
      if (event.type === 'blur' && event.target !== event.currentTarget) return;
      const current = gesture.current;
      const active = getActiveLassoOwner();
      if (current?.kind !== 'select' || active?.ownerId !== lassoOwner) return;
      const pointer = event.type === 'blur' ? null : event as PointerEvent;
      if (pointer && pointer.pointerId !== active.pointerId) return;
      // Handle the owning pointer once, including events delivered over a neighboring canvas.
      pointer?.stopPropagation();
      const move = pointer?.type === 'pointermove';
      const up = pointer?.type === 'pointerup';
      if (pointer && (move || up)) {
        trackCanvasPointerMovement(pointer);
        const samples = readMotion(pointer, move);
        for (const sample of samples) {
          trackCanvasPointerMovement(sample);
          current.points.push(world(local(sample), liveCamera.current));
        }
        const latest = samples.at(-1);
        if (latest) {
          lastPointer.current = local(latest);
          if (current.rect && !current.buttonLasso && move) updateSelectionHoldAtB(current, latest);
          if (current.rect && up) clearSelectionHoldAtB();
          if (current.buttonLasso && pointer.pointerType === 'pen') {
            penButton(pointer, isPenContact(pointer, false), lastPointer.current);
          }
          renderActive();
        }
      }
      const interrupted = !pointer || pointer.type === 'pointercancel';
      if (interrupted) clearSelectionHoldAtB();
      if (!interrupted && !(current.buttonLasso ? shouldFinishButtonLasso(pointer) : up)) return;
      pointerId.current = null;
      activeSideButtonRef.current = null;
      if (sidePill.current) sidePill.current.hidden = true;
      finish(current.points.at(-1), interrupted && !current.buttonLasso, false, up ? pointer : undefined);
      const element = root.current;
      if (element?.hasPointerCapture?.(active.pointerId)) element.releasePointerCapture(active.pointerId);
    };
  });

  function clearSelectionHoldAtB(): void {
    if (selectionHoldStageTimer.current) clearTimeout(selectionHoldStageTimer.current);
    if (selectionHoldTimer.current) clearTimeout(selectionHoldTimer.current);
    selectionHoldStageTimer.current = null;
    selectionHoldTimer.current = null;
    selectionHoldAbort.current?.abort();
    selectionHoldAbort.current = null;
    selectionHoldPng.current = null;
    selectionHoldStaged.current = null;
    selectionHoldSequence.current += 1;
  }

  function updateSelectionHoldAtB(current: Extract<Gesture, { kind: 'select' }>, event: PointerEvent): void {
    if (current.lifted) {
      liftOrigin.current = { clientX: event.clientX, clientY: event.clientY, pointerType: event.pointerType };
      positionLiftGhost(event.clientX, event.clientY);
      return;
    }
    if (!current.rect || current.buttonLasso || !current.startClient) return;
    const screenWidth = Math.abs(event.clientX - current.startClient.x);
    const screenHeight = Math.abs(event.clientY - current.startClient.y);
    if (screenWidth < 16 || screenHeight < 16) {
      if (current.holdAnchorClient) clearSelectionHoldAtB();
      current.holdAnchorClient = undefined;
      current.holdAnchorWorld = undefined;
      return;
    }
    const timing = selectionLiftTiming(event.pointerType);
    const clientPoint = { x: event.clientX, y: event.clientY };
    const worldPoint = world(local(event), liveCamera.current);
    if (current.holdAnchorClient && isWithinStationarySlop(current.holdAnchorClient, clientPoint, timing.stationarySlop)) return;
    clearSelectionHoldAtB();
    current.holdAnchorClient = clientPoint;
    current.holdAnchorWorld = worldPoint;
    const sequence = selectionHoldSequence.current;
    const controller = new AbortController();
    selectionHoldAbort.current = controller;
    const makeRegion = () => computePointsBBox([current.points[0], current.holdAnchorWorld ?? worldPoint]);
    const startPrepare = () => {
      if (selectionHoldPng.current) return selectionHoldPng.current;
      const pngPromise = (async () => {
        const region = makeRegion();
        const polygon = boxCorners(region);
        const candidates = index.queryViewport(region).filter((stroke) => canEdit(resolveLayer(stroke)));
        const ids = areaSelectionIds(polygon, region, candidates, editableObjects, {
          getCardLayerRank: (card) => layerOrder.get(imageLayer(card)) ?? -1,
        });
        const content = readSelection(targetId, ids);
        const substrate = await onCaptureSubstrateRegion?.(region, controller.signal);
        if (controller.signal.aborted || sequence !== selectionHoldSequence.current) throw new Error('aborted');
        return renderRegionCopyPng(region, content, { ...selectionCopyOptions(), ...(substrate ? { substrate } : {}) });
      })();
      void pngPromise.catch(() => undefined);
      selectionHoldPng.current = pngPromise;
      selectionHoldStaged.current = pngPromise.then(stageSelectionNativeDrag).catch(() => null);
      return pngPromise;
    };
    selectionHoldStageTimer.current = setTimeout(() => { void startPrepare(); }, timing.stageAfterMs);
    selectionHoldTimer.current = setTimeout(async () => {
      if (sequence !== selectionHoldSequence.current || gesture.current !== current || pointerId.current !== event.pointerId) return;
      current.lifted = true;
      setSelectionLifted(true);
      const origin = current.holdAnchorClient ?? clientPoint;
      positionLiftGhost(origin.x, origin.y);
      const region = makeRegion();
      try {
        const blob = await startPrepare();
        if (sequence !== selectionHoldSequence.current || gesture.current !== current || pointerId.current !== event.pointerId) return;
        liftOrigin.current = { clientX: origin.x, clientY: origin.y, pointerType: event.pointerType };
        setLiftGhostUrl(URL.createObjectURL(blob));
        const staged = await (selectionHoldStaged.current ?? stageSelectionNativeDrag(blob));
        if (sequence !== selectionHoldSequence.current || gesture.current !== current || pointerId.current !== event.pointerId) return;
        suppressLostCaptureRef.current = true;
        const canvas = root.current;
        if (canvas?.hasPointerCapture?.(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
        if (isTauri()) {
          if (liftGhost.current) { liftGhost.current.style.visibility = 'hidden'; liftGhost.current.style.display = 'none'; }
          setHideLiftGhost(true);
        }
        current.lifted = true;
        gesture.current = null;
        pointerId.current = null;
        stopSelectionTracking();
        const dpr = window.devicePixelRatio || 1;
        const rectCenterX = (current.startClient!.x + origin.x) / 2;
        const rectCenterY = (current.startClient!.y + origin.y) / 2;
        const result = await startSelectionNativeDrag({ blob, stagedId: staged?.stagedId, pointerType: event.pointerType as 'mouse' | 'pen' | 'touch',
          originClientX: rectCenterX, originClientY: rectCenterY,
          originScreenX: (window.screenX + rectCenterX) * dpr, originScreenY: (window.screenY + rectCenterY) * dpr,
          previewWidth: region.maxX - region.minX, previewHeight: region.maxY - region.minY, dpr });
        if (result === 'copied') notify('已复制选区图片，可直接粘贴');
      } catch {
        if (!controller.signal.aborted) notify('无法分享选区图片');
      } finally {
        suppressLostCaptureRef.current = false;
        if (liftGhost.current) liftGhost.current.style.display = '';
        setSelectionLifted(false);
        setHideLiftGhost(false);
        setLiftGhostUrl(null);
        clearSelectionHoldAtB();
      }
    }, timing.liftAfterMs);
  }

  function handleButtonLasso(e: ReactPointerEvent<HTMLDivElement>): boolean {
    const current = gesture.current;
    const event = e.nativeEvent;
    const ownsPointer = pointerId.current === e.pointerId;
    if (ownsPointer && current?.kind === 'select') return true;
    if (editsBlocked || crop || isOtherLassoActive(lassoOwner) || (pointerId.current !== null && !ownsPointer) || current?.kind === 'transform' ||
      !shouldStartButtonLasso(e, useInkStore.getState().stylusSettings.sideButton1) || !isValidCoalescedPoint(event)) return false;

    const p = local(event), at = world(p, liveCamera.current);
    flushWheelTransform();
    if (current) finish(at, current.kind === 'selection-outside');
    if (!beginSelection(at, e.pointerId, false, true)) return false;
    root.current!.focus({ preventScroll: true });
    setActiveTarget(targetId);
    buttonLassoPreviousIds.current = useInkStore.getState().selectionByTarget[targetId] ?? noSelectionIds;
    if (selectionIds.length) setSelectionIds([], { recordHistory: false });
    motion.current = null;
    readMotion(event);
    lastPointer.current = p;
    pointerId.current = e.pointerId;
    if (e.pointerType === 'pen') penButton(event, isPenContact(event, false), p);
    positionNib(e, p, 'lasso');
    renderActive();
    return true;
  }

  function begin(e: ReactPointerEvent, event: PointerEvent, p: Point, offset: Point, action: StylusOverride): void {
    root.current!.focus({ preventScroll: true });
    setActiveTarget(targetId);
    const modifierClick = e.shiftKey || e.ctrlKey || e.metaKey;
    if (hasSelection && !isSelect(tool) && e.button !== 1 && !spaceHeld.current && action === null) {
      const startWorld = world(p, liveCamera.current);
      const currentBox = getSpatialSelectionBounds(readSelection(targetId, selectionIds), readSelectedAnchors(targetId, selectionIds));
      if (currentBox && pointInPolygon(startWorld, boxCorners(currentBox))) {
        startTransform(e, 'move');
      } else {
        pointerId.current = e.pointerId;
        capturePointer(e.pointerId);
        gesture.current = { kind: 'selection-outside', startClient: { x: event.clientX, y: event.clientY },
          startWorld, moved: false, preview: initialTransform };
      }
      return;
    }
    if (selectionIds.length && tool !== 'note' && !isSelect(tool)) setSelectionIds([], { recordHistory: false });
    pointerId.current = e.pointerId;
    capturePointer(e.pointerId);
    start(e, event, p, offset, action);
  }

  function down(e: ReactPointerEvent<HTMLDivElement>): void {
    resetNibLocate(nibLocate.current);
    const selectionPan = hasSelection && (e.button === 1 || spaceHeld.current) && e.target instanceof Element &&
      e.target.matches('.ink-selection-interior, .ink-transform-handle');
    if (disabled || (e.target !== root.current && !selectionPan) || (e.pointerType !== 'pen' && e.button === 2)) return;
    if (e.pointerType === 'pen' && pointerId.current === e.pointerId) { move(e); return; }
    if (pointerId.current !== null) return;
    const state = useInkStore.getState();
    const settings = state.stylusSettings;
    const event = readMotion(e.nativeEvent).at(-1);
    if (!event) return;
    const p = local(event);
    const offset = { x: event.clientX - p.x, y: event.clientY - p.y };
    if (e.pointerType === 'touch' && (readOnly || touches.size || palm.route(e, settings) === 'navigate')) {
      if (!touches.start(event)) return;
      root.current!.focus({ preventScroll: true });
      setActiveTarget(targetId);
      if (touches.size > 1) lastCanvasPointer.current = null;
      capturePointer(e.pointerId);
      return;
    }
    if (!hasSelection && e.pointerType === 'mouse' && !settings.allowMouseAndTouchDraw && e.button !== 1 && !spaceHeld.current &&
      (brushKinds.has(tool) || tool === 'shape')) {
      if (lastCanvasPointer.current?.maskId) {
        root.current!.focus({ preventScroll: true });
        setActiveTarget(targetId);
        pointerId.current = e.pointerId;
        capturePointer(e.pointerId);
      }
      return;
    }
    lastPointer.current = p;
    const pen = e.pointerType === 'pen';
    const contact = !pen || isPenContact(e.nativeEvent, false);
    const { action, changed } = pen && !readOnly ? penButton(e.nativeEvent, contact, p) : { action: null, changed: false };
    if (action === 'undo' && changed) state.undo(targetId);
    positionNib(e, p, action);
    if (contact) begin(e, event, p, offset, action);
  }

  function move(e: ReactPointerEvent<HTMLDivElement>): void {
    const eventStartedAt = import.meta.env.VITE_INKOS_DIAGNOSTICS === '1' ? performance.now() : 0;
    if (disabled) return;
    if (pointerId.current !== null && pointerId.current !== e.pointerId) return;
    if (isValidCoalescedPoint(e.nativeEvent)) {
      const cursor = world(local(e), liveCamera.current);
      liveRoom()?.sendCursor({ targetId, ...cursor, tool, active: Boolean(gesture.current || touches.has(e.pointerId)), page: collabPage });
    }
    if (touches.has(e.pointerId)) {
      if (!isValidCoalescedPoint(e.nativeEvent)) return;
      lastPointer.current = local(e);
      const delta = touches.move(e);
      if (!delta) return;
      const pointer = lastCanvasPointer.current;
      if (delta.kind === 'pan') {
        pulseGlassMotion();
        if (!(pointer?.maskId && !pointer.moved)) pan(delta.dx, delta.dy);
      } else {
        pulseGlassMotion();
        zoomAt(local(delta.anchor), liveCamera.current.zoom * delta.scale, delta.dx, delta.dy);
        if (finite) onPan?.(delta.dx, delta.dy);
      }
      return;
    }
    if (e.pointerType === 'touch' && pointerId.current === null) return;
    const current = gesture.current;
    if (e.buttons !== 0) resetNibLocate(nibLocate.current);
    else if (pointerId.current === null && e.target === root.current && shouldLocateNib(nibLocate.current, e.clientX, e.timeStamp, e.buttons)) {
      triggerNibRipple(e.timeStamp);
    }
    const samples = readMotion(e.nativeEvent, current?.kind === 'draw' || current?.kind === 'erase' || current?.kind === 'laser');
    const event = samples.at(-1) ?? (motion.current?.pointerId === e.pointerId ? motion.current : null);
    const p = event ? local(event) : undefined;
    const pen = e.pointerType === 'pen';
    const locked = pointerId.current === e.pointerId;
    const contact = !pen || isPenContact(e.nativeEvent, locked);
    const { action, changed, wasHeld } = pen && !readOnly ? penButton(e.nativeEvent, contact, p) : { action: null, changed: false, wasHeld: false };
    if (!event || !p) return;
    const offset = { x: event.clientX - p.x, y: event.clientY - p.y };
    lastPointer.current = p;
    positionNib(e, p, action);
    const at = world(p, liveCamera.current);
    if (!locked) {
      if (action === 'undo' && changed) useInkStore.getState().undo(targetId);
      if (pen && wasHeld && contact && e.target === root.current && samples.length) begin(e, event, p, offset, action);
      return;
    }
    if (!contact) {
      endPointer(e, event);
      return;
    }
    if (changed && current?.kind !== 'transform' && current?.kind !== 'selection-outside') {
      if (current?.kind === 'erase' && e.type === 'pointermove') extendErase(current, samples, offset);
      finish(at);
      if (action === 'undo') useInkStore.getState().undo(targetId);
      start(e, event, p, offset, action);
      return;
    }
    if (!samples.length) return;
    for (const item of samples) trackCanvasPointerMovement(item);
    if (current?.kind === 'pan') {
      pulseGlassMotion();
      const pointer = lastCanvasPointer.current;
      if (pointer?.maskId && !pointer.moved) return;
      const client = { x: event.clientX, y: event.clientY };
      if (finite) onPan?.(client.x - current.lastClient.x, client.y - current.lastClient.y);
      else updateCamera({ ...liveCamera.current, x: current.startOrigin.x + client.x - current.startClient.x,
        y: current.startOrigin.y + client.y - current.startClient.y }, true);
      current.lastClient = client;
    } else if (current?.kind === 'draw') {
      if (!editsBlocked && (!lastCanvasPointer.current?.maskId || lastCanvasPointer.current.moved)) {
        if (!writingStroke.current) {
          writingStroke.current = true;
          writingLock.enterWritingLock(e.clientX, e.clientY);
        }
        writingLock.recordInkFrame(performance.now(), e.clientX, e.clientY);
      }
      current.shift = e.shiftKey;
      predicted.current = [];
      if (current.snapped) {
        updateRecognizedShape(current, at);
      } else {
        const published = current.stroke.points.length;
        const useV2 = shouldUseInkEngineV2(current.stroke);
        for (const item of samples) {
          appendStrokeContactPoint(current.stroke.points, item, () => {
            const point = sample(item, offset);
            return useV2 ? canonicalizeStrokePoint(point) : point;
          });
        }
        if (current.stroke.points.length > published) {
          sendLiveInk(current.stroke, 'move', current.stroke.points.slice(published));
          predicted.current = buildPredictedStrokePoints(current.stroke.points, {
            event: e.nativeEvent, zoom: liveCamera.current.zoom, project: (item) => sample(item, offset),
            gesture: current.kind, ruler: current.stroke.brush.smoothing >= rulerSmoothingThreshold,
          });
        }
        if (current.stroke.brush.smoothing >= rulerSmoothingThreshold) updateRuler(current, at);
        if (Math.hypot(at.x - current.hold.x, at.y - current.hold.y) * zoom > 8) startHold(current, sample(event, offset));
      }
      if (import.meta.env.VITE_INKOS_DIAGNOSTICS === '1' && e.nativeEvent.isTrusted) {
        recordInkDiagnosticInput(root.current, e.pointerType, useInkStore.getState().penBoxStyle,
          event.timeStamp, eventStartedAt, samples.length);
      }
    } else if (current?.kind === 'shape') {
      updateShape(current, at, e.shiftKey);
    } else if (current?.kind === 'laser') {
      const now = performance.now();
      for (const item of samples) {
        const point = { x: item.clientX - offset.x, y: item.clientY - offset.y };
        appendLaserPoint(laserTrails.current, current.trail, world(point, liveCamera.current),
          now - Math.max(0, event.timeStamp - item.timeStamp));
      }
      publishLaser(current);
    } else if (current?.kind === 'erase') {
      extendErase(current, samples, offset);
      return;
    } else if (current?.kind === 'transform') {
      if (current.handle === 'move' && current.startClient) {
        const clientDistance = Math.hypot(event.clientX - current.startClient.x, event.clientY - current.startClient.y);
        if (current.lifted) liftOrigin.current = { clientX: event.clientX, clientY: event.clientY, pointerType: e.pointerType };
        positionLiftGhost(event.clientX, event.clientY);
        if (current.lifted) return;
        const timing = selectionLiftTiming(e.pointerType);
        if (isWithinStationarySlop(current.startClient, { x: event.clientX, y: event.clientY }, timing.stationarySlop) &&
          clientDistance <= timing.moveThreshold) return;
        if (clientDistance <= timing.moveThreshold) return;
        if (liftTimer.current || liftStageTimer.current) {
          if (liftTimer.current) clearTimeout(liftTimer.current);
          if (liftStageTimer.current) clearTimeout(liftStageTimer.current);
          liftTimer.current = null;
          liftStageTimer.current = null;
          liftSequence.current += 1;
          liftAbort.current?.abort();
          liftAbort.current = null;
          liftPng.current = null;
          liftStaged.current = null;
        }
      }
      current.preview = current.handle === 'move' ? moveSelection(current.start, at) : getTransform(current, at, e.shiftKey);
      current.moved = true;
      scheduleTransform(current.preview);
    } else if (current?.kind === 'selection-outside') {
      updateOutsideTransform(current, event, at);
    }
    renderActive();
  }

  function moveSelection(start: Point, at: Point): SelectionTransform {
    const delta = { x: at.x - start.x, y: at.y - start.y };
    const { x, y } = snapTargetBounds.length ? snapBoundsTranslation(movingFrameBounds, snapTargetBounds, delta, liveCamera.current.zoom) : delta;
    return { matrix: translate(x, y), angle: null, scale: null };
  }

  function updateOutsideTransform(current: Extract<Gesture, { kind: 'selection-outside' }>, event: PointerEvent, at: Point): void {
    if (!current.moved && Math.hypot(event.clientX - current.startClient.x, event.clientY - current.startClient.y) < 6) return;
    current.moved = true;
    current.preview = moveSelection(current.startWorld, at);
    scheduleTransform(current.preview);
  }

  function endPointer(e: ReactPointerEvent, event: PointerEvent | null, cancel = false): void {
    pointerId.current = null;
    const p = event ? local(event) : null;
    const at = p ? world(p, liveCamera.current) : undefined;
    const current = gesture.current;
    if (!cancel && current?.kind === 'selection-outside' && event && at) updateOutsideTransform(current, event, at);
    if (!cancel && current?.kind === 'transform' && current.handle === 'move' && current.moved && at) {
      current.preview = moveSelection(current.start, at);
    }
    if (!cancel && current?.kind === 'shape' && event && at) updateShape(current, at, event.shiftKey);
    if (!cancel && current?.kind === 'draw' && event && at) {
      current.shift = event.shiftKey;
      if (current.snapped) updateRecognizedShape(current, current.snapped.label);
      else updateRuler(current, at);
    }
    if (!cancel && current?.kind === 'laser' && event?.type === 'pointerup' && at) {
      appendLaserPoint(laserTrails.current, current.trail, at, performance.now());
      publishLaser(current, true);
    }
    finish(at, cancel, !cancel, event ?? undefined);
    if (at) liveRoom()?.sendCursor({ targetId, ...at, tool, active: false, page: collabPage });
    if (root.current?.hasPointerCapture?.(e.pointerId)) root.current.releasePointerCapture(e.pointerId);
  }

  function up(e: ReactPointerEvent<HTMLDivElement>, cancel = false): void {
    if (e.type === 'lostpointercapture' && suppressLostCaptureRef.current) return;
    const wasPanningTouch = touches.end(e.pointerId);
    if (wasPanningTouch) flushCameraFrame();
    const pointer = lastCanvasPointer.current;
    if (wasPanningTouch && !editsBlocked && !cancel && !isOtherLassoActive(lassoOwner) && pointer?.id === e.pointerId && !pointer.moved &&
      isValidCoalescedPoint(e.nativeEvent)) {
      const at = world(local(e), liveCamera.current);
      const additive = e.shiftKey || e.ctrlKey || e.metaKey;
      if ((additive || !tryToggleMask(at, e.nativeEvent)) && isSelect(tool)) selectAt(at, { additive });
    }
    if (pointerId.current !== null && pointerId.current !== e.pointerId) return;
    if (e.type === 'lostpointercapture' && pointerId.current !== e.pointerId) return;
    if (gesture.current?.kind === 'select') return;
    const fresh = !cancel ? readMotion(e.nativeEvent).at(-1) : undefined;
    const event = fresh ?? (motion.current?.pointerId === e.pointerId ? motion.current : null);
    if (e.pointerType === 'pen' && !readOnly) {
      if (cancel) {
        activeSideButtonRef.current = null;
        if (sidePill.current) sidePill.current.hidden = true;
        if (nib.current) nib.current.style.visibility = 'hidden';
      } else {
        const p = event ? local(event) : undefined;
        const { action } = penButton(e.nativeEvent, false, p);
        if (p) positionNib(e, p, action);
      }
    }
    if (pointerId.current === e.pointerId) endPointer(e, event, cancel);
  }

  function startTransform(e: ReactPointerEvent, handle: Handle): void {
    if (!box || e.button !== 0 || pointerId.current !== null || spaceHeld.current) return;
    flushWheelTransform();
    const currentBox = getSpatialSelectionBounds(readSelection(targetId, selectionIds), readSelectedAnchors(targetId, selectionIds));
    if (!currentBox) return;
    e.stopPropagation();
    e.preventDefault();
    setActiveTarget(targetId);
    pointerId.current = e.pointerId;
    // Keep clicks on the selection interior so it can receive a double-click.
    e.currentTarget.setPointerCapture(e.pointerId);
    liftSequence.current += 1;
    if (liftTimer.current) clearTimeout(liftTimer.current);
    liftTimer.current = null;
    liftPng.current = null;
    liftCapture.current = null;
    setSelectionLifted(false);
    const current: Gesture = { kind: 'transform', handle, start: world(local(e), liveCamera.current), box: currentBox,
      preview: initialTransform, moved: false, ...(handle === 'move' && { startClient: { x: e.clientX, y: e.clientY } }) };
    gesture.current = current;
    cancelTransformFrame();
    if (handle !== 'move') setTransform(initialTransform);
    if (handle === 'move' && current.kind === 'transform') {
      const sequence = liftSequence.current;
      const captured = e.currentTarget;
      liftCapture.current = captured;
      const timing = selectionLiftTiming(e.pointerType);
      liftOrigin.current = { clientX: e.clientX, clientY: e.clientY, pointerType: e.pointerType };
      const controller = new AbortController();
      liftAbort.current = controller;
      const startPrepare = () => {
        if (liftPng.current) return liftPng.current;
        const pngPromise = (async () => {
          const substrate = await onCaptureSubstrateRegion?.(currentBox, controller.signal);
          if (controller.signal.aborted || sequence !== liftSequence.current) throw new Error('aborted');
          const options = { ...selectionCopyOptions(), ...(substrate ? { substrate } : {}) };
          return renderSelectionCopyPng(selection, options);
        })();
        void pngPromise.catch(() => undefined);
        liftPng.current = pngPromise;
        liftStaged.current = pngPromise.then(stageSelectionNativeDrag).catch(() => null);
        return pngPromise;
      };
      liftStageTimer.current = setTimeout(() => { void startPrepare(); }, timing.stageAfterMs);
      liftTimer.current = setTimeout(async () => {
        const active = gesture.current;
        if (sequence !== liftSequence.current || active !== current || active.kind !== 'transform' || active.moved || pointerId.current !== e.pointerId) return;
        active.lifted = true;
        setSelectionLifted(true);
        const origin = liftOrigin.current;
        if (origin) positionLiftGhost(origin.clientX, origin.clientY);
        try {
          const blob = await startPrepare();
          if (sequence !== liftSequence.current || gesture.current !== current || pointerId.current !== e.pointerId) return;
          setLiftGhostUrl(URL.createObjectURL(blob));
          const staged = await (liftStaged.current ?? stageSelectionNativeDrag(blob));
          if (sequence !== liftSequence.current || gesture.current !== current || pointerId.current !== e.pointerId) return;
          active.dragRequested = true;
          suppressLostCaptureRef.current = true;
          const captureTarget = liftCapture.current as (Element & { hasPointerCapture?: (id: number) => boolean; releasePointerCapture?: (id: number) => void }) | null;
          if (captureTarget?.hasPointerCapture?.(e.pointerId)) captureTarget.releasePointerCapture?.(e.pointerId);
          liftCapture.current = null;
          if (isTauri()) {
            if (liftGhost.current) { liftGhost.current.style.visibility = 'hidden'; liftGhost.current.style.display = 'none'; }
            setHideLiftGhost(true);
          }
          active.nativeStarted = true;
          const dpr = window.devicePixelRatio || 1;
          const rootRect = root.current?.getBoundingClientRect();
          const boxMid = screen(center(currentBox), liveCamera.current);
          const originClientX = rootRect ? rootRect.left + boxMid.x : origin?.clientX;
          const originClientY = rootRect ? rootRect.top + boxMid.y : origin?.clientY;
          const result = await startSelectionNativeDrag({ blob, stagedId: staged?.stagedId, pointerType: origin?.pointerType as 'mouse' | 'pen' | 'touch',
            originClientX, originClientY,
            originScreenX: originClientX !== undefined ? (window.screenX + originClientX) * dpr : undefined,
            originScreenY: originClientY !== undefined ? (window.screenY + originClientY) * dpr : undefined,
            previewWidth: currentBox.maxX - currentBox.minX, previewHeight: currentBox.maxY - currentBox.minY, dpr });
          if (result === 'copied') notify('已复制选区图片，可直接粘贴');
        } catch {
          if (!controller.signal.aborted) notify('无法分享选区图片');
        } finally {
          suppressLostCaptureRef.current = false;
          if (liftGhost.current) liftGhost.current.style.display = '';
          if (sequence === liftSequence.current) {
            if (gesture.current === current) {
              gesture.current = null;
              if (pointerId.current === e.pointerId) pointerId.current = null;
              setTransform(null);
            }
            setSelectionLifted(false);
            setHideLiftGhost(false);
            setLiftGhostUrl(null);
            liftPng.current = null;
            liftStaged.current = null;
          }
        }
      }, timing.liftAfterMs);
    }
  }

  function positionLiftGhost(clientX: number, clientY: number): void {
    if (!liftGhost.current) return;
    const rect = liftGhost.current.getBoundingClientRect();
    const clampCenter = (point: number, size: number, viewportSize: number) => size >= viewportSize
      ? viewportSize / 2 : Math.max(size / 2, Math.min(viewportSize - size / 2, point));
    const x = clampCenter(clientX, rect.width, window.innerWidth);
    const y = clampCenter(clientY, rect.height, window.innerHeight);
    liftGhost.current.style.transform = `translate3d(${x}px, ${y}px, 0) translate(-50%, -50%)`;
  }

  function flipSelection(axis: 'horizontal' | 'vertical'): void {
    flushWheelTransform();
    const selected = readSelection(targetId, selectionIds);
    const anchors = readSelectedAnchors(targetId, selectionIds);
    const bounds = getSpatialSelectionBounds(selected, anchors);
    if (bounds) {
      const matrix = flipMatrix(center(bounds), axis);
      useInkStore.getState().transformSelection(targetId, transformSelection(selected, matrix), transformSpatialSelection(anchors, matrix));
    }
  }

  function drop(e: DragEvent): void {
    if (isNativeSelectionDragActive()) { e.preventDefault(); e.stopPropagation(); return; }
    if (e.dataTransfer.types?.includes(PDF_PAGE_FRAME_MIME)) {
      e.preventDefault();
      e.stopPropagation();
      if (editsBlockedRef.current || finite) return;
      const source = takePageFrameDrag(e.dataTransfer, linkContext?.workspaceId);
      if (!source) return;
      const at = world(local(e), liveCamera.current);
      const canvas = root.current;
      void source.measure().then((size) => {
        if (!canvas || root.current !== canvas || editsBlockedRef.current) return;
        if (!insertImportedPageFrames(targetId, source.docId, [size], { drop: at })) return;
        setActiveTarget(targetId);
        onUserInteract?.(liveCamera.current);
      }).catch(() => notify('无法读取此 PDF 页'));
      return;
    }
    if (e.dataTransfer.types?.includes(DOC_REF_MIME)) {
      e.preventDefault();
      e.stopPropagation();
      if (editsBlockedRef.current) return;
      const store = useInkStore.getState();
      const docId = e.dataTransfer.getData(DOC_REF_MIME);
      if (store.createDocRefCard(targetId, docId, world(local(e), liveCamera.current))) {
        setActiveTarget(targetId);
        onUserInteract?.(liveCamera.current);
      }
      return;
    }
    const files = Array.from(e.dataTransfer.files);
    if (!files.length) return;
    e.preventDefault();
    const sources = files.filter((file) => file.type === 'application/pdf' || /\.(pdf|docx|inkos|pptx?)$/i.test(file.name));
    // Let the enclosing dock own document drops, including the target pane and edge split.
    if (workspaceId && sources.length && !editsBlockedRef.current && useCollabStore.getState().mode !== 'guest') return;
    e.stopPropagation();
    if (editsBlockedRef.current) return;
    if (sources.length) {
      if (useCollabStore.getState().mode !== 'guest') sources.forEach((file) => onOpenPdf(file));
      return;
    }
    const allowed = files.filter((file) => file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|svg)$/i.test(file.name));
    if (!allowed.length || disabled) return;
    const at = world(local(e), liveCamera.current);
    setActiveTarget(targetId);
    void Promise.allSettled(allowed.map((file, i) => createCanvasImage(file, targetId, { x: at.x + 20 * i, y: at.y + 20 * i })))
      .then((results) => {
        if (editsBlockedRef.current) return;
        const created = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
        if (created.length && useInkStore.getState().addImagesBatch(targetId, created)) {
          onUserInteract?.(liveCamera.current);
          setSelectionIds(created.map((image) => image.id), { recordHistory: false });
        }
        if (created.length !== allowed.length) notify('部分图片无法打开');
      });
  }

  function applyCrop(): void {
    if (!crop || editsBlockedRef.current) return;
    const previous = crop.image.crop ?? fullCrop;
    const { x, y, width, height } = crop.region;
    const [a, b, , d] = objectCorners(crop.image);
    useInkStore.getState().updateImage(targetId, crop.image.id, {
      x: a.x + (b.x - a.x) * x + (d.x - a.x) * y, y: a.y + (b.y - a.y) * x + (d.y - a.y) * y,
      width: crop.image.width * width, height: crop.image.height * height,
      crop: { x: previous.x + previous.width * x, y: previous.y + previous.height * y,
        width: previous.width * width, height: previous.height * height },
    });
    setCrop(null);
  }

  function openDocRef(card: DocRefCard): void {
    if (linkContext) {
      const link = createDocRefSpatialLink(linkContext.workspaceId, card);
      linkContext.jumpToLink(link, link.to, targetId);
    } else {
      void openDocumentReference(card.docId, documentIdForTarget(targetId), paneId).then((opened) => {
        if (!opened) notify('关联文档不可用');
      }, () => notify('无法打开关联文档'));
    }
  }

  function openPageFrame(frame: CanvasPageFrame): void {
    if (onClipSource) {
      onClipSource(frame.docId, frame.page);
      return;
    }
    const source = useInkStore.getState().documents.find((doc) => doc.id === frame.docId && doc.trashedAt === null);
    if (!source) { notify('来源 PDF 不可用'); return; }
    if (source.hiddenPages?.includes(frame.page)) { notify('来源 PDF 页已删除'); return; }
    const index = listPdfPages(source.pageCount, source.virtualPages, source.hiddenPages).findIndex(({ id }) => id === frame.page);
    void openDocumentReference(frame.docId, linkContext?.workspaceId ?? documentIdForTarget(targetId), paneId).then((opened) => {
      if (opened) useInkStore.getState().requestPdfJump(index >= 0 ? index + 1 : frame.page, undefined, frame.docId);
      else notify('来源 PDF 不可用');
    }, () => notify('无法打开来源 PDF'));
  }

  const canvasProps = {
    width: offscreen ? 0 : Math.round(viewport.width * viewport.dpr),
    height: offscreen ? 0 : Math.round(viewport.height * viewport.dpr),
    'aria-hidden': true as const,
  };
  const firstInk = stack.findIndex(({ kind }) => kind === 'ink');
  const lastInk = stack.reduce((last, entry, index) => entry.kind === 'ink' ? index : last, firstInk);
  const shownPageFrames = useMemo(() => {
    const transformed = hasSelection && transform ? new Map(selectedPreview.pageFrames.map((frame) => [frame.id, frame])) : null;
    return objects.pageFrames.map((original) => {
      const frame = transformed?.get(original.id) ?? original;
      return { frame, bounds: computePointsBBox(objectCorners(frame)), layer: imageLayer(frame) };
    });
  }, [hasSelection, transform, selectedPreview.pageFrames, objects.pageFrames, imageLayer]);
  const pageFramesByLayer = new Map<LayerId, { frame: CanvasPageFrame; priority: PdfRasterPriority }[]>();
  if (shownPageFrames.length && viewport.width > 0 && viewport.height > 0) {
    const view = { minX: -camera.x / zoom, minY: -camera.y / zoom,
      maxX: (viewport.width - camera.x) / zoom, maxY: (viewport.height - camera.y) / zoom };
    const padding = pageFrameOverscan / zoom;
    const overscan = { minX: view.minX - padding, minY: view.minY - padding, maxX: view.maxX + padding, maxY: view.maxY + padding };
    for (const { frame, bounds, layer } of shownPageFrames) {
      if (!boxesIntersect(bounds, overscan)) continue;
      const priority = boxesIntersect(bounds, view) ? PdfRasterPriority.Visible : PdfRasterPriority.Overscan;
      const group = pageFramesByLayer.get(layer);
      if (group) group.push({ frame, priority });
      else pageFramesByLayer.set(layer, [{ frame, priority }]);
    }
  }
  const shown = hasSelection && transform ? {
    strokes: noStrokes,
    notes: objects.notes.map((item) => selectedPreview.notes.find((e) => e.id === item.id) ?? item),
    clips: objects.clips.map((item) => selectedPreview.clips.find((e) => e.id === item.id) ?? item),
    docRefs: objects.docRefs.map((item) => selectedPreview.docRefs?.find((card) => card.id === item.id) ?? item),
    images: objects.images.map((item) => selectedPreview.images.find((e) => e.id === item.id) ?? item),
  } : objects;
  const cropCorners = crop && objectCorners(crop.image).map((p) => screen(p, camera));
  const cropPolygon = crop && objectCorners(crop.image).map((p, i, all) => {
    const a = all[0], b = all[1], d = all[3];
    const x = crop.region.x + (i === 1 || i === 2 ? crop.region.width : 0);
    const y = crop.region.y + (i >= 2 ? crop.region.height : 0);
    return screen({ x: a.x + (b.x - a.x) * x + (d.x - a.x) * y, y: a.y + (b.y - a.y) * x + (d.y - a.y) * y }, camera);
  });
  const mathBubbleWidth = Math.min(560, Math.max(0, viewport.width - 16));
  const mathPosition = mathAnswer && computeMathBubblePosition({
    kind: mathAnswer.kind, expressionBounds: mathAnswer.expressionBounds, equalsBounds: mathAnswer.equalsBounds,
    answerBounds: mathAnswer.kind === 'resolved' ? mathAnswer.bounds : undefined, camera, viewport,
    bubbleWidth: mathBubbleWidth,
  });
  const mathWavePosition = pendingEquals && !mathAnswer && !offscreen
    ? screen({ x: (pendingEquals.minX + pendingEquals.maxX) / 2, y: pendingEquals.maxY }, camera) : null;
  const projectLinkBBox = useCallback((bbox: BBox) => ({
    minX: camera.x + bbox.minX * zoom, minY: camera.y + bbox.minY * zoom,
    maxX: camera.x + bbox.maxX * zoom, maxY: camera.y + bbox.maxY * zoom,
  }), [camera.x, camera.y, zoom]);
  const jumpToLink = useCallback<NonNullable<React.ComponentProps<typeof SpatialLinkLayer>['onBadgeClick']>>(
    (link, remoteAnchor) => linkContext?.jumpToLink(link, remoteAnchor, targetId), [linkContext, targetId]);
  const linkableSelection = selection.pageFrames.length ? { ...selection, pageFrames: noPageFrames } : selection;
  const linkableBounds = selection.pageFrames.length ? getSpatialSelectionBounds(linkableSelection, selectedAnchors) : box;
  return <div ref={root} className={`ink-canvas${tool === 'pan' ? ' ink-pan' : ''}${isSelect(tool) ? ' ink-select-tool' : ''}${disabled ? ' ink-canvas-disabled' : ''}${hasSelection ? ' ink-selection-focus' : ''}${pickingLinkTarget ? ' ink-link-picking' : ''}`}
    data-target-id={targetId} data-time-machine-preview={timeMachinePreview ? (timeMachinePreview.showDiff ? 'diff' : 'snapshot') : undefined}
    tabIndex={disabled ? -1 : 0} aria-label="墨迹画布"
    onPointerEnter={updateMaskHover}
    onPointerDownCapture={(e) => {
      resetNibLocate(nibLocate.current);
      resetMaskHover();
      if (isOtherLassoActive(lassoOwner)) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      flushWheelTransform();
      if (e.target instanceof Element && e.target.closest('.ink-math-answer')) return;
      if ((e.pointerType === 'touch' && palm.penActive) || (pointerId.current !== null && pointerId.current !== e.pointerId)) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const maskTool = tool === 'shape' || tool === 'pan' || isSelect(tool) || (brushKinds.has(tool) && tool !== 'eraser');
      const maskTarget = e.target === root.current || (e.target instanceof Element && e.target.matches('.ink-selection-interior'));
      const maskId = !editsBlocked && maskTool && maskTarget && e.button === 0 && !spaceHeld.current && isValidCoalescedPoint(e.nativeEvent)
        ? maskAt(world(local(e), liveCamera.current))?.id : undefined;
      lastCanvasPointer.current = { id: e.pointerId, type: e.pointerType, x: e.clientX, y: e.clientY, time: e.timeStamp, moved: false, maskId };
      if (handleButtonLasso(e)) { e.preventDefault(); e.stopPropagation(); return; }
      if (detectStylusButton(e) || (e.pointerType === 'mouse' && e.button === 1 && e.target === root.current)) e.preventDefault();
      if (!disabled && e.target !== root.current) setActiveTarget(targetId);
    }}
    onPointerMoveCapture={(e) => {
      if (isOtherLassoActive(lassoOwner) && pointerId.current === null) {
        resetMaskHover();
        e.stopPropagation();
        return;
      }
      if (e.buttons) trackCanvasPointerMovement(e);
      if ((e.pointerType === 'touch' && palm.penActive) || handleButtonLasso(e)) {
        resetMaskHover();
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      updateMaskHover(e);
    }}
    onPointerUpCapture={trackCanvasPointerMovement}
    onPointerCancelCapture={(e) => {
      if (maskHover.current?.pointerId === e.pointerId) resetMaskHover();
      const pointer = lastCanvasPointer.current;
      if (pointer?.id === e.pointerId) pointer.moved = true;
    }}
    onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={(e) => up(e, true)}
    onLostPointerCapture={(e) => up(e, true)}
    onPointerLeave={(e) => {
      resetNibLocate(nibLocate.current);
      if (maskHover.current?.pointerId === e.pointerId) resetMaskHover();
      if (pointerId.current !== null) return;
      lastPointer.current = null;
      if (motion.current?.pointerId === e.pointerId) motion.current = null;
      if (nib.current) nib.current.style.visibility = 'hidden';
      if (activeSideButtonRef.current?.pointerId === e.pointerId) {
        activeSideButtonRef.current = null;
        if (sidePill.current) sidePill.current.hidden = true;
      }
    }}
    onContextMenuCapture={(e) => {
      if (e.target instanceof Element && e.target.closest('.spatial-badge')) return;
      if (!selectionLifted && !isNativeSelectionDragActive()) return;
      e.preventDefault();
      e.stopPropagation();
    }}
    onAuxClickCapture={(e) => { e.preventDefault(); e.stopPropagation(); }}
    onKeyDown={(e) => {
      if (e.key === 'Escape' && (mathAnswerRef.current || mathRequest.current)) {
        e.preventDefault();
        e.stopPropagation();
        if (editingMath) setEditingMath(false);
        else dismissMathAnswer();
      } else if (e.key === 'Tab' && mathAnswerRef.current) e.stopPropagation();
    }}
    onDoubleClickCapture={(e) => {
      const pointer = lastCanvasPointer.current;
      if (disabled || (pointer && (pointer.type !== 'mouse' || pointer.moved)) || gesture.current) {
        e.stopPropagation();
        return;
      }
      const fromRoot = e.target === root.current;
      const fromSelection = e.target instanceof Element && e.target.matches('.ink-selection-interior');
      if ((fromRoot || fromSelection) && !pickingLinkTarget) {
        const at = world(local(e), liveCamera.current);
        const hit = topObject(backgroundCardsInPaintOrder(objects), at, imageLayer);
        if (hit && 'w' in hit && !topObject(objects.notes, at, noteLayer)) {
          e.preventDefault();
          e.stopPropagation();
          openPageFrame(hit);
          return;
        }
      }
      if (editsBlocked) { e.stopPropagation(); return; }
      if (e.target !== root.current) return;
      const at = world(local(e), liveCamera.current);
      const hitNote = [...editableObjects.notes].reverse().find((note) => pointInPolygon(at, objectCorners(note)));
      if (hitNote) setNoteId(hitNote.id);
      else makeNote(at);
    }}
    onDragOver={(e) => {
      if (isNativeSelectionDragActive()) return;
      if (!editsBlocked && !finite && linkContext && e.dataTransfer.types.includes(PDF_PAGE_FRAME_MIME)) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }
      if (e.dataTransfer.types.includes('Files') || (!editsBlocked && e.dataTransfer.types.includes(DOC_REF_MIME))) e.preventDefault();
    }} onDrop={drop}>
    {paper && <canvas ref={paperCanvas} className="ink-paper-canvas" {...canvasProps} />}
    {stack.flatMap((entry, index) => {
      if (entry.kind === 'ink') {
        const singleLayerId = entry.singleLayerId;
        const singleStyle = singleLayerId !== undefined ? {
          opacity: layerOpacity.get(singleLayerId) ?? 1,
          ...(visibleLayers.has(singleLayerId) ? {} : { visibility: 'hidden' as const }),
        } : undefined;
        const blendStyle = entry.highlighter ? { mixBlendMode: (darkPaper ? 'screen' : 'multiply') as 'screen' | 'multiply' } : undefined;
        const canvasStyle = blendStyle || singleStyle ? { ...blendStyle, ...singleStyle } : undefined;
        return [<canvas key={entry.id} ref={(element) => {
          if (element) staticCanvases.current.set(entry.id, element);
          else staticCanvases.current.delete(entry.id);
        }} className="ink-static-canvas" data-layer-id={entry.highlighter ? 'tool:highlighter' : undefined}
        style={canvasStyle} {...canvasProps} />,
        ...(index === lastInk ? [<canvas key="live" ref={liveCanvas} className="ink-live-canvas" {...canvasProps} />,
          <canvas key="active" ref={activeCanvas} className="ink-active-canvas" {...canvasProps} />] : [])];
      }
      const position = index < firstInk ? 'under' : index > lastInk ? 'over' : 'between';
      const writable = canEdit(entry.id);
      const pdf = entry.kind === 'pdf';
      const cards = entry.kind === 'cards';
      return [<div key={`${entry.kind}:${entry.id}`} className={`ink-object-world ink-object-world-${position}`}
        data-layer-id={entry.id} style={{ transform: `translate(${camera.x}px, ${camera.y}px) scale(${zoom})` }}>
        {pdf && pageFramesByLayer.has(entry.id) && <div className="ink-object-layer" style={{ opacity: layerOpacity.get(entry.id) }}>
          {pageFramesByLayer.get(entry.id)!.map(({ frame, priority }) => <PageFrameCard key={frame.id} frame={frame} zoom={zoom}
            rasterPriority={priority} selected={hasSelection && selectedIds.has(frame.id)} snapshotSource={snapshotSources.get(frame.docId)} />)}
        </div>}
        <MarkdownNoteLayer objects={{ strokes: noStrokes,
          notes: entry.kind === 'notes' ? shown.notes.filter((note) => noteLayer(note) === entry.id) : [],
          images: cards ? shown.images.filter((image) => imageLayer(image) === entry.id) : [],
          clips: pdf ? shown.clips.filter((clip) => imageLayer(clip) === entry.id) : [],
          docRefs: cards ? shown.docRefs.filter((card) => imageLayer(card) === entry.id) : [],
          pageFrames: noPageFrames,
        }} opacity={layerOpacity.get(entry.id)} locked={!writable} readOnly={readOnly} zoom={zoom} paper={paper}
          selectedIds={hasSelection ? selectedIds : undefined}
          interactive={writable && !disabled && !brushKinds.has(tool) && !isSelect(tool) && tool !== 'pan' && !hasSelection && !crop}
          notesInteractive={writable && !disabled && tool === 'note' && !hasSelection && !crop}
          editNoteId={!disabled && writable ? noteId : null} onEditNote={setNoteId} onFinishNote={() => setNoteId(null)}
          onNoteUpdate={(id, patch) => useInkStore.getState().updateNote(targetId, id, patch)}
          onNoteDelete={(id) => useInkStore.getState().deleteNote(targetId, id)}
          onClipUpdate={(id, patch) => useInkStore.getState().updateClipCard(targetId, id, patch)}
          onDocRefUpdate={(id, patch) => useInkStore.getState().updateDocRefCard(targetId, id, patch)}
          onDocRefOpen={openDocRef}
          onImageUpdate={(id, patch) => useInkStore.getState().updateImage(targetId, id, patch)}
          onClipSource={onClipSource} />
      </div>];
    })}
    {!finite && linkContext?.resources.some((item) => item.blockDoc?.quoteCards.length) &&
      <div className="ink-object-world" style={{ transform: `translate(${camera.x}px, ${camera.y}px) scale(${zoom})` }}>
        <BlockQuoteLayer targetId={targetId} paneId={paneId} zoom={zoom} readOnly={editsBlocked || guest} />
      </div>}
    {roomConnected && <CollabOverlay targetId={targetId} camera={camera} />}
    {hasSelection && <canvas ref={selectionCanvas} className="ink-static-canvas ink-selected-strokes" {...canvasProps} />}
    {focus?.bbox && <div key={focus.nonce} className="ink-search-focus" aria-hidden="true" style={{
      left: camera.x + focus.bbox.minX * zoom - 3, top: camera.y + focus.bbox.minY * zoom - 3,
      width: (focus.bbox.maxX - focus.bbox.minX) * zoom + 6, height: (focus.bbox.maxY - focus.bbox.minY) * zoom + 6,
    }} onAnimationEnd={() => clearSearchFocus(focus.nonce)} />}
    {linkContext && !finite && viewport.width > 0 && <SpatialLinkLayer targetId={targetId} workspaceId={linkContext.workspaceId}
      resources={linkContext.resources} allDocs={linkContext.allDocs} frameWidth={viewport.width} frameHeight={viewport.height}
      zoom={zoom} project={projectLinkBBox} viewportCull hideClipLinks
      onBadgeClick={jumpToLink} previewTransforms={anchorPreview} editable={!editsBlocked} />}
    {pickingLinkTarget && <div className="ink-link-pick-overlay" data-link-pick-target={targetId}
      aria-label={reboxMode ? '重框选关联范围' : '选择关联目标区域'}
      onPointerDown={(e) => {
        if (e.button !== 0 || linkPick) return;
        e.preventDefault();
        e.stopPropagation();
        e.currentTarget.setPointerCapture(e.pointerId);
        const p = local(e);
        setLinkPick({ start: p, end: p, pointerId: e.pointerId });
      }}
      onPointerMove={(e) => { if (linkPick?.pointerId === e.pointerId) setLinkPick({ ...linkPick, end: local(e) }); }}
      onPointerUp={(e) => {
        if (!linkPick || linkPick.pointerId !== e.pointerId) return;
        e.stopPropagation();
        setLinkPick(null);
        const end = local(e);
        const a = world(linkPick.start, liveCamera.current);
        const b = world(end, liveCamera.current);
        const dragged = Math.hypot(end.x - linkPick.start.x, end.y - linkPick.start.y) >= 6;
        if (reboxMode) {
          if (dragged && Math.abs(a.x - b.x) > 0 && Math.abs(a.y - b.y) > 0 &&
            useInkStore.getState().commitSpatialLinkRebox(targetId, computePointsBBox([a, b]))) notify('已更新关联范围');
          return;
        }
        if (!linkContext) return;
        const bbox = dragged ? computePointsBBox([a, b]) : regionAroundPoint(a.x, a.y, LINK_CLICK_SIZE.width, LINK_CLICK_SIZE.height);
        const anchor = { docId: documentIdForTarget(targetId), targetId, bbox, kind: 'canvas-selection' as const };
        linkContext.linkRegion(anchor, formatSpatialAnchorLabel(anchor, linkContext.resources, linkContext.allDocs));
      }}
      onPointerCancel={() => setLinkPick(null)} onLostPointerCapture={() => setLinkPick(null)}>
      {linkPick && <div className="ink-link-pick-rect" style={{
        left: Math.min(linkPick.start.x, linkPick.end.x), top: Math.min(linkPick.start.y, linkPick.end.y),
        width: Math.abs(linkPick.end.x - linkPick.start.x), height: Math.abs(linkPick.end.y - linkPick.start.y),
      }} />}
    </div>}
    <div className="ink-nib" ref={nib} />
    <div className="lg-control ink-canvas-pill ink-side-pill" ref={sidePill} aria-hidden="true" hidden />
    <div className="lg-control ink-canvas-pill ink-snap-pill" ref={snapPill} aria-hidden="true" hidden />
    {mathWavePosition && <div className="ink-math-wave-bar" role="status" aria-label="正在识别算式"
      style={{ left: mathWavePosition.x, top: mathWavePosition.y + 5 }} />}
    {mathAnswer && mathPosition && <LiquidSurface tier="control" bucket="lg-refract-pill-sm"
      className="ink-canvas-pill ink-math-answer ink-math-bubble" role="group" aria-label="手写算式答案"
      data-kind={mathAnswer.kind} data-placement={mathPosition.placement} data-editing={editingMath || undefined}
      style={{ maxWidth: mathPosition.placement === 'right' ? Math.min(mathBubbleWidth, viewport.width - mathPosition.left) : mathBubbleWidth,
        left: mathPosition.left, top: mathPosition.top }}
      onPointerDown={(e) => e.stopPropagation()}>
      {editingMath ? <>
        <MathAnswerEditor expression={mathAnswer.kind === 'resolved' ? mathAnswer.expression : (mathAnswer.recognizedExpression ?? '')}
          onResolve={(evaluation) => {
            if (mathAnswerRef.current === mathAnswer && mathInputIsCurrent(mathAnswer.input, mathAnswer.layerId)) {
              resolveMathAnswer(mathAnswer, evaluation);
            }
          }} />
        <DismissMathAnswerButton onDismiss={dismissMathAnswer} />
      </> : <MathAnswerConfirmation answer={mathAnswer} onToggle={toggleMathAnswerFormat} onAccept={acceptMathAnswer}
        onEdit={() => setEditingMath(true)} onDismiss={dismissMathAnswer} />}
    </LiquidSurface>}
    {liftGhostUrl && <div ref={liftGhost} className="ink-lift-ghost" aria-hidden="true" style={{ visibility: hideLiftGhost ? 'hidden' : 'visible' }}>
      <img src={liftGhostUrl} alt="" draggable={false} onLoad={(event) => {
        const image = event.currentTarget;
        if (image.naturalWidth && image.naturalHeight) image.parentElement?.style.setProperty('aspect-ratio', `${image.naturalWidth} / ${image.naturalHeight}`);
        const origin = liftOrigin.current;
        if (origin) positionLiftGhost(origin.clientX, origin.clientY);
      }} />
    </div>}
    {hasSelection && box && <SelectionBox box={box} targetId={targetId} camera={camera} preview={transform?.matrix ?? identity}
      toolbarTop={!finite && workspaceId ? 146 : undefined}
      anchors={selectedAnchors}
      selection={selection} rotationDegrees={transform?.angle ?? null} isTransforming={Boolean(transform)}
      scalePercent={transform?.scale == null ? null : Math.round(transform.scale * 100)} onStart={startTransform} viewport={viewport}
      lockStrokeWidth={selectionLockStrokeWidth}
      onToggleLockStrokeWidth={() => useInkStore.getState().setSelectionLockStrokeWidth(!selectionLockStrokeWidth)}
      onFlipHorizontal={() => flipSelection('horizontal')} onFlipVertical={() => flipSelection('vertical')}
      brushDraft={brushDraft} onBrushPreview={setBrushDraft} onBrushChange={(patch) => {
        setBrushDraft(null);
        useInkStore.getState().updateSelectedStrokesBrush(targetId, reportedStrokes.map((stroke) => stroke.id), patch);
      }}
      onCrop={() => setCrop({ image: selection.images[0], region: fullCrop })} onDuplicate={duplicate} onCopy={copy}
      onCut={selectedAnchors.length ? undefined : cut} onDelete={remove}
      lifted={selectionLifted}
      onEditNote={(id) => { setSelectionIds([], { recordHistory: false }); setNoteId(id); }}
      onDocRefUpdate={(id, patch) => useInkStore.getState().updateDocRefCard(targetId, id, patch)}
      onKeepForeground={() => {
        setSelectionIds(foregroundSelectionIds(selection));
        root.current?.focus({ preventScroll: true });
      }}
      onEmbedBlock={!finite && workspaceId && !guest ? () => {
        void embedCanvasSelection(workspaceId, targetId, box)
          .then(() => setSelectionIds([], { recordHistory: false }), () => notify('无法嵌入块文档'));
      } : undefined}
      onTransfer={transfer} onLink={linkContext && linkableBounds ? () => {
        const elementIds = selectedElementIds(linkableSelection);
        const source = { docId: documentIdForTarget(targetId), targetId, bbox: linkableBounds, kind: 'canvas-selection' as const, elementIds };
        useInkStore.getState().startLinkingDraft({ workspaceId: linkContext.workspaceId, source,
          suggestedLabel: formatSpatialAnchorLabel(source, linkContext.resources, linkContext.allDocs) });
        setSelectionIds([], { recordHistory: false });
      } : undefined} />}
    {crop && cropCorners && cropPolygon && <div className="ink-crop">
      <svg aria-label="裁剪区域" onPointerDown={(e) => {
        e.stopPropagation();
        cropStart.current = cropPoint(crop.image, world(local(e), liveCamera.current));
        e.currentTarget.setPointerCapture(e.pointerId);
      }} onPointerMove={(e) => {
        if (!cropStart.current) return;
        const bounds = computePointsBBox([cropStart.current, cropPoint(crop.image, world(local(e), liveCamera.current))]);
        if (bounds.maxX - bounds.minX > .01 && bounds.maxY - bounds.minY > .01) {
          setCrop({ ...crop, region: { x: bounds.minX, y: bounds.minY, width: bounds.maxX - bounds.minX, height: bounds.maxY - bounds.minY } });
        }
      }} onPointerUp={() => { cropStart.current = null; }} onLostPointerCapture={() => { cropStart.current = null; }}>
        <polygon points={cropCorners.map((p) => `${p.x},${p.y}`).join(' ')} className="ink-crop-source" />
        <polygon points={cropPolygon.map((p) => `${p.x},${p.y}`).join(' ')} className="ink-crop-region" />
      </svg>
      <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="ink-selection-actions"
        style={{ left: viewport.width / 2, top: Math.max(48, Math.min(...cropCorners.map((p) => p.y)) - 10) }}>
        <button type="button" onClick={applyCrop}>应用裁剪</button>
        <button type="button" onClick={() => setCrop(null)}>取消</button>
      </LiquidSurface>
    </div>}
  </div>;
}
