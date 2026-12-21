import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import type { Dispatch, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, MutableRefObject, PointerEvent as ReactPointerEvent, SetStateAction } from 'react';
import { recordInkDiagnosticInput } from '../../runtime/desktopDiagnostics';
import { appendStrokeContactPoint, filterCoalescedMicroNoise, isValidCoalescedPoint } from '../../engine/inkFilter';
import { buildPredictedStrokePoints } from '../../engine/inkPrediction';
import { snapBoundsTranslation, type MagneticSnapOptions } from '../../engine/magneticSnap';
import { maximumStrokeRadius, rulerSmoothingThreshold } from '../../engine/pressure';
import { pointInShapeFill, rotateShapePoint, shapeDragPreview, shapeMaskBadge, shapeStrokePoints } from '../../engine/shapeStroke';
import { computePointsBBox } from '../../engine/spatialIndex';
import { useInkStore } from '../../store/useInkStore';
import { autoLayerIdForBrush } from '../../store/layers';
import type {
  BBox,
  BrushPreset,
  CanvasImage,
  CanvasPageFrame,
  CanvasTargetId,
  InkSelection,
  InkTool,
  LayerId,
  LayerMeta,
  Stroke,
  StrokePoint,
  WheelZoomSensitivity,
} from '../../types/ink';
import { pulseGlassMotion } from '../../ui/glass/glassEngine';
import { useInkWritingLock } from '../../ui/glass/useInkWritingLock';
import { acquireActiveLasso, getActiveLassoOwner, isOtherLassoActive, releaseActiveLasso } from '../activeLassoLock';
import { isEditing } from '../canvasInteraction';
import type { CanvasStrokeIndex } from '../canvasStrokeIndex';
import { pauseFollowingViewport } from '../collabViewport';
import {
  boxCorners,
  center,
  flipMatrix,
  multiplyMatrix,
  objectCorners,
  pointInPolygon,
  rotateAround,
  scaleAround,
  snapRotationRadians,
  strokeBounds,
  transformSelection,
  translate,
  world,
} from '../geometry';
import type { Camera, Point } from '../geometry';
import { appendLaserPoint, type LaserTrail } from '../laserTrail';
import type { MathAnswer, MathAnswerContext } from '../mathAnswerBubble';
import { TouchNavigation, type PalmRejectionController } from '../palmRejection';
import {
  applyModifierSelection,
  areaSelectionIds,
  areaSpatialAnchorIds,
  backgroundCardsInPaintOrder,
  getSpatialSelectionBounds,
  transformSpatialSelection,
} from '../selection';
import type { Handle } from '../SelectionBox';
import {
  detectStylusButton,
  isPenContact,
  resolveStylusButtonAction,
  shouldFinishButtonLasso,
  shouldStartButtonLasso,
  updateHeldStylusButton,
} from '../stylusButtons';
import type { HeldStylusButton } from '../stylusButtons';
import {
  beginSelectionWheelEdit,
  computeWheelZoomScale,
  endSelectionWheelEdit,
  normalizeWheelDelta,
  ROUTED_WHEEL_EVENT,
  type WheelInput,
} from '../wheelRouter';
import {
  brushKinds,
  buttonLabels,
  clampFiniteStrokeBBox,
  getTransform,
  initialTransform,
  isSelect,
  maskPeekMinOpacity,
  maskTapDistance,
  maskTapDuration,
  noSelectionIds,
  readSelectedAnchors,
  readSelection,
  selectionWheelExclusions,
  type CanvasObjects,
  type CanvasPointerState,
  type CanvasViewport,
  type CollabRoomHandle,
  type Crop,
  type EditableCanvasObjects,
  type Gesture,
  type MaskPeek,
  type ResolvedSpatialAnchor,
  type SelectionOptions,
  type SelectionTransform,
  type StylusOverride,
  type WheelTransform,
  type WorkspaceSyncValue,
} from './types';

export interface UseCanvasPointerGesturesParams {
  targetId: CanvasTargetId;
  root: MutableRefObject<HTMLDivElement | null>;
  nib: MutableRefObject<HTMLDivElement | null>;
  sidePill: MutableRefObject<HTMLDivElement | null>;
  snapPill: MutableRefObject<HTMLDivElement | null>;
  finite: boolean;
  disabled: boolean;
  readOnly: boolean;
  offscreen: boolean;
  offscreenRef: MutableRefObject<boolean>;
  editsBlocked: boolean;
  editsBlockedRef: MutableRefObject<boolean>;
  pickingLinkTarget: boolean;
  collabPage: number | undefined;
  tool: InkTool;
  brush: BrushPreset;
  wheelZoomSensitivity: WheelZoomSensitivity | undefined;
  camera: Camera;
  zoom: number;
  liveCamera: MutableRefObject<Camera>;
  viewport: CanvasViewport;
  spaceHeld: MutableRefObject<boolean>;
  palm: PalmRejectionController;
  sync: WorkspaceSyncValue;
  liveRoom: () => CollabRoomHandle | null;
  sendLiveInk: (stroke: Stroke, phase: 'start' | 'move' | 'end' | 'cancel', points?: readonly StrokePoint[]) => void;
  setActiveTarget: (targetId: CanvasTargetId) => void;
  setWriting: (writing: boolean) => void;
  onPan?: (dx: number, dy: number) => void;
  onUserInteract?: (camera: Camera) => void;
  local: (e: { clientX: number; clientY: number }) => Point;
  updateCamera: (next: Camera, userInitiated: boolean, minimumZoom?: number) => void;
  zoomAt: (p: Point, value: number, dx?: number, dy?: number) => void;
  pan: (dx: number, dy: number) => void;
  strokes: Stroke[];
  layers: LayerMeta[];
  layerOrder: ReadonlyMap<LayerId, number>;
  layerOpacity: ReadonlyMap<LayerId, number>;
  resolveLayer: (stroke: Stroke) => LayerId;
  imageLayer: (image: { layerId?: LayerId }) => LayerId;
  noteLayer: (note: InkSelection['notes'][number]) => LayerId;
  canEdit: (id: LayerId) => boolean;
  canvasStrokes: CanvasStrokeIndex;
  objects: CanvasObjects;
  editableObjects: EditableCanvasObjects;
  targetAnchors: ResolvedSpatialAnchor[];
  movingFrameBounds: BBox[];
  snapTargetBounds: BBox[];
  hasSelection: boolean;
  box: BBox | null;
  selectionIds: string[];
  setSelectionIds: (next: string[] | ((previous: string[]) => string[]), options?: SelectionOptions) => void;
  setTransform: Dispatch<SetStateAction<SelectionTransform | null>>;
  crop: { image: CanvasImage; region: Crop } | null;
  setCrop: Dispatch<SetStateAction<{ image: CanvasImage; region: Crop } | null>>;
  setNoteId: Dispatch<SetStateAction<string | null>>;
  gesture: MutableRefObject<Gesture | null>;
  predicted: MutableRefObject<StrokePoint[]>;
  pendingStrokes: MutableRefObject<Stroke[]>;
  laserTrails: MutableRefObject<LaserTrail[]>;
  lastPointer: MutableRefObject<Point | null>;
  lastCanvasPointer: MutableRefObject<CanvasPointerState | null>;
  releasePen: MutableRefObject<(() => void) | undefined>;
  activeFrame: MutableRefObject<number>;
  maskHover: MutableRefObject<{ stroke: Stroke; pointerId: number } | null>;
  maskPeeks: MutableRefObject<Map<string, MaskPeek>>;
  animateMaskPeeks: () => void;
  resetMaskHover: () => void;
  renderActive: () => void;
  holdTimer: MutableRefObject<number>;
  magneticOptions: () => MagneticSnapOptions;
  updateRuler: (g: Extract<Gesture, { kind: 'draw' }>, point: Point) => void;
  startHold: (g: Extract<Gesture, { kind: 'draw' }>, point: StrokePoint) => void;
  updateRecognizedShape: (g: Extract<Gesture, { kind: 'draw' }>, at: Point) => void;
  mathRequest: MutableRefObject<{ timer: number; controller: AbortController; context: MathAnswerContext } | null>;
  mathAnswerRef: MutableRefObject<MathAnswer | null>;
  editingMath: boolean;
  setEditingMath: Dispatch<SetStateAction<boolean>>;
  dismissMathAnswer: () => void;
  queueMathAnswer: (stroke: Stroke) => void;
  acceptMathAnswer: (answer?: MathAnswer | null, learn?: boolean) => void;
  makeNote: (at: Point, content?: string, math?: boolean) => void;
  openPageFrame: (frame: CanvasPageFrame) => void;
  flushWheelTransformRef: MutableRefObject<() => void>;
}

export function useCanvasPointerGestures({
  targetId,
  root,
  nib,
  sidePill,
  snapPill,
  finite,
  disabled,
  readOnly,
  offscreen,
  offscreenRef,
  editsBlocked,
  editsBlockedRef,
  pickingLinkTarget,
  collabPage,
  tool,
  brush,
  wheelZoomSensitivity,
  camera,
  zoom,
  liveCamera,
  viewport,
  spaceHeld,
  palm,
  sync,
  liveRoom,
  sendLiveInk,
  setActiveTarget,
  setWriting,
  onPan,
  onUserInteract,
  local,
  updateCamera,
  zoomAt,
  pan,
  strokes,
  layers,
  layerOrder,
  layerOpacity,
  resolveLayer,
  imageLayer,
  noteLayer,
  canEdit,
  canvasStrokes,
  objects,
  editableObjects,
  targetAnchors,
  movingFrameBounds,
  snapTargetBounds,
  hasSelection,
  box,
  selectionIds,
  setSelectionIds,
  setTransform,
  crop,
  setCrop,
  setNoteId,
  gesture,
  predicted,
  pendingStrokes,
  laserTrails,
  lastPointer,
  lastCanvasPointer,
  releasePen,
  activeFrame,
  maskHover,
  maskPeeks,
  animateMaskPeeks,
  resetMaskHover,
  renderActive,
  holdTimer,
  magneticOptions,
  updateRuler,
  startHold,
  updateRecognizedShape,
  mathRequest,
  mathAnswerRef,
  editingMath,
  setEditingMath,
  dismissMathAnswer,
  queueMathAnswer,
  acceptMathAnswer,
  makeNote,
  openPageFrame,
  flushWheelTransformRef,
}: UseCanvasPointerGesturesParams) {
  const { index, order } = canvasStrokes;
  const lastNibSize = useRef(-1);
  const writingLock = useInkWritingLock();
  const writingStroke = useRef(false);
  const exitWritingLock = useCallback(() => {
    if (!writingStroke.current) return;
    writingStroke.current = false;
    writingLock.exitWritingLock();
  }, [writingLock]);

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

  const motion = useRef<PointerEvent | null>(null);
  const [touches] = useState(() => new TouchNavigation());
  const activeSideButtonRef = useRef<{ pointerId: number; held: HeldStylusButton } | null>(null);
  const wheelTransform = useRef<WheelTransform | null>(null);

  useLayoutEffect(
    () => () => {
      clearTimeout(holdTimer.current);
      releasePen.current?.();
      releasePen.current = undefined;
      cancelAnimationFrame(activeFrame.current);
      exitWritingLock();
      if (gesture.current?.kind === 'draw' || gesture.current?.kind === 'shape') setWriting(false);
      if (gesture.current?.kind === 'draw' || gesture.current?.kind === 'shape') {
        sendLiveInk(gesture.current.stroke, 'cancel');
      }
      if (gesture.current?.kind === 'erase') useInkStore.getState().cancelEraseSession(targetId);
      stopSelectionTracking();
    },
    [activeFrame, exitWritingLock, gesture, holdTimer, releasePen, sendLiveInk, setWriting, stopSelectionTracking, targetId],
  );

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
    setTransform(null);
    setCrop(null);
    setNoteId(null);
    dismissMathAnswer();
    activeSideButtonRef.current = null;
    if (nib.current) nib.current.style.visibility = 'hidden';
    if (sidePill.current) sidePill.current.hidden = true;
  }, [
    readOnly,
    dismissMathAnswer,
    gesture,
    holdTimer,
    nib,
    releasePen,
    renderActive,
    selectionIds.length,
    sendLiveInk,
    setCrop,
    setNoteId,
    setSelectionIds,
    setTransform,
    setWriting,
    sidePill,
    stopSelectionTracking,
    targetId,
  ]);

  const commitTransform = useCallback(
    (ids: readonly string[], next: SelectionTransform) => {
      if (editsBlockedRef.current) return;
      const matrix = next.matrix;
      if (
        matrix.a === 1 &&
        matrix.b === 0 &&
        matrix.c === 0 &&
        matrix.d === 1 &&
        matrix.e === 0 &&
        matrix.f === 0
      ) {
        return;
      }
      const state = useInkStore.getState();
      state.transformSelection(
        targetId,
        transformSelection(readSelection(targetId, ids), matrix, {
          scaleStrokeWidth: !state.selectionLockStrokeWidth && next.scale !== null && next.scale !== 1,
        }),
        transformSpatialSelection(readSelectedAnchors(targetId, ids), matrix),
      );
    },
    [editsBlockedRef, targetId],
  );

  const flushWheelTransform = useCallback(
    function flush(resetPreview = true) {
      endSelectionWheelEdit(flush);
      const burst = wheelTransform.current;
      if (!burst) return;
      wheelTransform.current = null;
      clearTimeout(burst.timer);
      commitTransform(burst.selectionIds, burst.preview);
      if (resetPreview) setTransform(null);
    },
    [commitTransform, setTransform],
  );
  flushWheelTransformRef.current = flushWheelTransform;

  useLayoutEffect(() => () => flushWheelTransform(false), [flushWheelTransform]);
  useLayoutEffect(() => {
    flushWheelTransform();
  }, [flushWheelTransform, hasSelection, selectionIds, tool]);

  useEffect(() => {
    if (!hasSelection) return;
    const pointerDown = () => flushWheelTransform();
    const keyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) {
        if (event.target instanceof Element && event.target.closest('.lg-select-trigger[aria-expanded="true"], .lg-select-menu')) {
          return;
        }
        flushWheelTransform();
        const current = gesture.current;
        if (current?.kind === 'transform' || current?.kind === 'selection-outside') {
          gesture.current = null;
          pointerId.current = null;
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
  }, [flushWheelTransform, gesture, hasSelection, setSelectionIds, setTransform]);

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
      if (
        hover &&
        shape &&
        !gesture.current &&
        !offscreenRef.current &&
        !editsBlockedRef.current &&
        (event.target === element || event.target.matches('.ink-selection-interior'))
      ) {
        event.preventDefault();
        event.stopPropagation();
        const delta = normalizeWheelDelta(input.deltaY || input.deltaX, input.deltaMode);
        if (!Number.isFinite(delta) || !delta) return;
        const existing = maskPeeks.current.get(hover.stroke.id);
        const opacity = Math.max(maskPeekMinOpacity, Math.min(1, (existing?.target ?? 1) - delta / 300));
        if (opacity !== (existing?.target ?? 1)) {
          const from = existing?.opacity ?? 1;
          maskPeeks.current.set(hover.stroke.id, {
            stroke: hover.stroke,
            layer: resolveLayer(hover.stroke),
            opacity: from,
            from,
            target: opacity,
            startedAt: performance.now(),
            invalidateTiles: existing?.stroke.shape === shape ? existing.invalidateTiles : true,
          });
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
          const pivot = center(
            getSpatialSelectionBounds(readSelection(targetId, selectionIds), readSelectedAnchors(targetId, selectionIds)) ?? box,
          );
          burst = { selectionIds, pivot, scale: 1, radians: 0, preview: initialTransform };
        }
        const rotation = input.shiftKey || input.altKey;
        if (rotation) {
          const next = burst.radians - (dy * Math.PI) / 3600;
          burst.radians = Math.atan2(Math.sin(next), Math.cos(next));
        } else {
          burst.scale = Math.min(10, Math.max(0.1, burst.scale * computeWheelZoomScale(dy, wheelZoomSensitivity)));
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
        setTransform(burst.preview);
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
  }, [
    animateMaskPeeks,
    box,
    disabled,
    editsBlockedRef,
    finite,
    flushWheelTransform,
    gesture,
    hasSelection,
    liveCamera,
    local,
    maskHover,
    maskPeeks,
    offscreenRef,
    resolveLayer,
    root,
    selectionIds,
    setTransform,
    targetId,
    touches,
    wheelZoomSensitivity,
    zoomAt,
  ]);

  function readMotion(event: PointerEvent, coalesced = false): PointerEvent[] {
    let latest = motion.current?.pointerId === event.pointerId ? motion.current : null;
    const main = isValidCoalescedPoint(event, latest) ? event : null;
    const batch = coalesced ? event.getCoalescedEvents?.() ?? [] : [];
    const accepted: PointerEvent[] = [];
    for (const item of [...batch, event]) {
      if (
        latest &&
        (item.timeStamp < latest.timeStamp ||
          (item.type === 'pointermove' &&
            item.timeStamp === latest.timeStamp &&
            item.clientX === latest.clientX &&
            item.clientY === latest.clientY &&
            item.pressure === latest.pressure &&
            item.tiltX === latest.tiltX &&
            item.tiltY === latest.tiltY))
      ) {
        continue;
      }
      if (!isValidCoalescedPoint(item, latest, item === event ? null : main ?? latest)) continue;
      latest = item;
      accepted.push(item);
    }
    if (latest) motion.current = latest;
    return batch.length > 1 ? filterCoalescedMicroNoise(accepted) : accepted;
  }

  function sample(event: PointerEvent, offset: Point): StrokePoint {
    const point = { x: event.clientX - offset.x, y: event.clientY - offset.y };
    return {
      ...world(point, liveCamera.current),
      pressure: event.pointerType === 'pen' ? event.pressure : event.pressure || 0.5,
      tiltX: event.tiltX,
      tiltY: event.tiltY,
      timestamp: event.timeStamp,
    };
  }

  function extendErase(
    current: Extract<Gesture, { kind: 'erase' }>,
    events: readonly PointerEvent[],
    offset: Point,
  ): void {
    if (!events.length) return;
    const points = [
      current.last,
      ...events.map((event) => world({ x: event.clientX - offset.x, y: event.clientY - offset.y }, liveCamera.current)),
    ];
    current.last = points[points.length - 1];
    useInkStore.getState().applyLiveErase(targetId, points, current.brush.size / 2, current.brush.eraserMode ?? 'partial');
  }

  function maskAt(point: Point): Stroke | undefined {
    const padding = 4 / liveCamera.current.zoom;
    return index
      .queryViewport(computePointsBBox([point], padding))
      .filter((stroke) => {
        const shape = stroke.shape;
        const layer = resolveLayer(stroke);
        if (!shape?.maskReveal || !canEdit(layer) || layerOpacity.get(layer) === 0) return false;
        if (pointInShapeFill(shape, point)) return true;
        const badge = shapeMaskBadge(shape);
        if (!badge) return false;
        const c = rotateShapePoint(shape, badge);
        return Math.hypot(point.x - c.x, point.y - c.y) <= badge.radius + padding;
      })
      .sort(
        (a, b) =>
          (layerOrder.get(resolveLayer(b)) ?? -1) - (layerOrder.get(resolveLayer(a)) ?? -1) ||
          order.get(b.id)! - order.get(a.id)!,
      )[0];
  }

  function tryToggleMask(end: Point, event: PointerEvent): boolean {
    if (editsBlocked) return false;
    const pointer = lastCanvasPointer.current;
    if (
      !pointer?.maskId ||
      pointer.id !== event.pointerId ||
      pointer.moved ||
      event.timeStamp - pointer.time > maskTapDuration ||
      maskAt(end)?.id !== pointer.maskId
    ) {
      return false;
    }
    resetMaskHover();
    useInkStore.getState().toggleShapeMaskReveal(targetId, pointer.maskId);
    pointer.maskId = undefined;
    pointer.moved = true;
    return true;
  }

  function updateMaskHover(e: ReactPointerEvent<HTMLDivElement>): void {
    const target = e.target instanceof Element && (e.target === root.current || e.target.matches('.ink-selection-interior'));
    const stroke =
      target &&
      !editsBlocked &&
      !offscreen &&
      !gesture.current &&
      !crop &&
      !pickingLinkTarget &&
      !spaceHeld.current &&
      !e.buttons &&
      e.pointerType !== 'touch' &&
      isValidCoalescedPoint(e.nativeEvent)
        ? maskAt(world(local(e), liveCamera.current))
        : undefined;
    if (maskHover.current?.stroke !== stroke || stroke?.shape?.revealed) resetMaskHover();
    if (stroke?.shape && !stroke.shape.revealed) {
      maskHover.current = { stroke, pointerId: e.pointerId };
      e.currentTarget.dataset.wheelZone = 'mask-tape';
    }
  }

  function updateShape(current: Extract<Gesture, { kind: 'shape' }>, at: Point, shift: boolean): void {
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

  function topObject<T extends Parameters<typeof objectCorners>[0]>(
    items: readonly T[],
    at: Point,
    getLayer: (item: T) => LayerId,
  ): T | undefined {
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
    const stroke = index
      .hitTestPoint(end.x, end.y, 6 / liveCamera.current.zoom)
      .filter((item) => canEdit(resolveLayer(item)))
      .sort(
        (a, b) => layerRank(resolveLayer(b)) - layerRank(resolveLayer(a)) || order.get(b.id)! - order.get(a.id)!,
      )[0];
    const foreground = note && (!stroke || layerRank(noteLayer(note)) >= layerRank(resolveLayer(stroke))) ? note : stroke;
    const frame = topObject(editableObjects.pageFrames, end, imageLayer);
    const card =
      topObject(editableObjects.docRefs, end, imageLayer) ??
      topObject(editableObjects.clips, end, imageLayer) ??
      topObject(editableObjects.images, end, imageLayer);
    const background = frame && (!card || layerRank(imageLayer(frame)) > layerRank(imageLayer(card))) ? frame : card;
    const id = foreground?.id ?? background?.id;
    const currentIds = options?.previousIds ?? useInkStore.getState().selectionByTarget[targetId] ?? noSelectionIds;
    setSelectionIds(applyModifierSelection(currentIds, id, options?.additive ?? false), options);
  }

  function selectWith(g: Extract<Gesture, { kind: 'select' }>, end: Point, options?: SelectionOptions): void {
    const points = [...g.points, end];
    const travelBounds = computePointsBBox(points);
    const start = g.points[0];
    if (
      (travelBounds.maxX - travelBounds.minX) * g.zoom < 6 &&
      (travelBounds.maxY - travelBounds.minY) * g.zoom < 6 &&
      Math.hypot(end.x - start.x, end.y - start.y) * g.zoom < 6
    ) {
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

  function finish(end?: Point, cancel = false, strokeComplete = false, event?: PointerEvent): void {
    const current = gesture.current;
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
      if (current?.kind === 'transform' || current?.kind === 'selection-outside') setTransform(null);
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
          const cam = liveCamera.current;
          const pageBounds = computePointsBBox([
            world({ x: 0, y: 0 }, cam),
            world({ x: viewport.width, y: viewport.height }, cam),
          ]);
          const b = current.stroke.brush;
          const pad = b.kind === 'engineering' ? b.size * 4 : maximumStrokeRadius(b);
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
      if (
        !cancel &&
        end &&
        additive &&
        !lastCanvasPointer.current?.moved &&
        (current.kind === 'selection-outside' || current.handle === 'move')
      ) {
        selectAt(end, { additive: true });
      } else if (current.moved && !cancel) commitTransform(selectionIds, current.preview);
      else if (!cancel && current.kind === 'selection-outside') setSelectionIds([]);
      setTransform(null);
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
    liveRoom()?.sendLaser({
      trailId: crypto.randomUUID(),
      targetId,
      strokeColor: config.color,
      size: config.size,
      points: points.slice(Math.max(0, first - 1)).map(({ x, y, timestamp }) => ({ x, y, t: timestamp })),
    });
  }

  function start(e: ReactPointerEvent, event: PointerEvent, p: Point, offset: Point, temporary: StylusOverride): void {
    const state = useInkStore.getState();
    const at = world(p, liveCamera.current);
    if (temporary === 'undo') return;
    const activeTool = readOnly ? 'pan' : temporary === 'lasso' ? 'select-lasso' : temporary ?? state.activeTool;
    const preset = state.brushSlots.find((slot) => slot.kind === activeTool);
    const selectedBrush =
      state.activeBrushPreset.kind === activeTool
        ? state.activeBrushPreset
        : preset ?? { ...state.activeBrushPreset, kind: activeTool as BrushPreset['kind'] };
    if ((e.pointerType === 'mouse' && e.button === 1) || spaceHeld.current || activeTool === 'pan') {
      pauseFollowingViewport();
      const client = { x: event.clientX, y: event.clientY };
      gesture.current = { kind: 'pan', startClient: client, lastClient: client, startOrigin: liveCamera.current };
    } else if (isSelect(activeTool)) {
      beginSelection(at, e.pointerId, activeTool === 'select-rect', false);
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
      const stroke: Stroke = {
        id: crypto.randomUUID(),
        targetId,
        layerId,
        points: [],
        ...(authorUserId ? { authorUserId } : {}),
        ...(authorName ? { authorName } : {}),
        brush: {
          id: 'shape',
          name: 'Shape',
          kind: 'gel',
          color: config.color,
          size: config.strokeWidth,
          opacity: config.opacity,
          smoothing: 0,
        },
        bbox: computePointsBBox([at]),
        cluster_id: null,
        dirty: true,
        createdAt: now,
        updatedAt: now,
      };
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
        if (
          answer.kind === 'resolved' &&
          (at.x < answer.bounds.minX - padding ||
            at.x > answer.bounds.maxX + padding ||
            at.y < answer.bounds.minY - padding ||
            at.y > answer.bounds.maxY + padding)
        ) {
          acceptMathAnswer(answer, false);
        } else {
          dismissMathAnswer();
        }
      }

      const now = Date.now();
      const point = sample(event, offset);
      const pointerType =
        e.pointerType === 'pen' || e.pointerType === 'touch' || e.pointerType === 'mouse' ? e.pointerType : undefined;
      const authorUserId = state.workspaceSettings.accountId;
      const authorName = state.workspaceSettings.accountProfile?.name || state.workspaceSettings.accountProfile?.username;
      const stroke: Stroke = {
        id: crypto.randomUUID(),
        targetId,
        layerId,
        points: [point],
        ...(authorUserId ? { authorUserId } : {}),
        ...(authorName ? { authorName } : {}),
        brush: { ...selectedBrush },
        pointerType,
        pressureGamma: selectedBrush.pressureGamma ?? state.stylusSettings.pressureGamma,
        bbox: computePointsBBox([at]),
        cluster_id: null,
        dirty: true,
        createdAt: now,
        updatedAt: now,
      };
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
    const temporaryBrush =
      action === 'eraser' || action === 'highlighter' ? state.brushSlots.find((s) => s.kind === action) : null;
    const size = Math.max(2, (temporaryBrush ?? brush).size * zoom);
    const style = nib.current.style;
    if (lastNibSize.current !== size) {
      style.width = `${size}px`;
      style.height = `${size}px`;
      lastNibSize.current = size;
    }
    style.transform = `translate3d(${p.x - size / 2}px, ${p.y - size / 2}px, 0)`;
    style.visibility =
      e.pointerType !== 'touch' &&
      !spaceHeld.current &&
      e.target === root.current &&
      action !== 'pan' &&
      action !== 'lasso' &&
      action !== 'undo' &&
      (temporaryBrush || brushKinds.has(tool))
        ? 'visible'
        : 'hidden';
  }

  function capturePointer(id: number): void {
    try {
      root.current?.setPointerCapture(id);
    } catch {
      // Synthetic or already-ended pointers cannot be captured.
    }
  }

  function beginSelection(at: Point, id: number, rect: boolean, buttonLasso: boolean): boolean {
    if (!acquireActiveLasso(lassoOwner, id)) return false;
    gesture.current = { kind: 'select', points: [at], zoom: liveCamera.current.zoom, rect, buttonLasso };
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
      const pointer = event.type === 'blur' ? null : (event as PointerEvent);
      if (pointer && pointer.pointerId !== active.pointerId) return;
      // Handle the owning pointer once, including events delivered over a neighboring canvas.
      pointer?.stopPropagation();
      const move = pointer?.type === 'pointermove';
      const up = pointer?.type === 'pointerup';
      if (pointer && (move || up)) {
        trackCanvasPointerMovement(pointer);
        const samples = readMotion(pointer, move);
        for (const s of samples) {
          trackCanvasPointerMovement(s);
          current.points.push(world(local(s), liveCamera.current));
        }
        const latest = samples.at(-1);
        if (latest) {
          lastPointer.current = local(latest);
          if (current.buttonLasso && pointer.pointerType === 'pen') {
            penButton(pointer, isPenContact(pointer, false), lastPointer.current);
          }
          renderActive();
        }
      }
      const interrupted = !pointer || pointer.type === 'pointercancel';
      if (!interrupted && !(current.buttonLasso ? shouldFinishButtonLasso(pointer) : up)) return;
      pointerId.current = null;
      activeSideButtonRef.current = null;
      if (sidePill.current) sidePill.current.hidden = true;
      finish(current.points.at(-1), interrupted && !current.buttonLasso, false, up ? pointer : undefined);
      const element = root.current;
      if (element?.hasPointerCapture?.(active.pointerId)) element.releasePointerCapture(active.pointerId);
    };
  });

  function handleButtonLasso(e: ReactPointerEvent<HTMLDivElement>): boolean {
    const current = gesture.current;
    const event = e.nativeEvent;
    const ownsPointer = pointerId.current === e.pointerId;
    if (ownsPointer && current?.kind === 'select') return true;
    if (
      editsBlocked ||
      crop ||
      isOtherLassoActive(lassoOwner) ||
      (pointerId.current !== null && !ownsPointer) ||
      current?.kind === 'transform' ||
      !shouldStartButtonLasso(e, useInkStore.getState().stylusSettings.sideButton1) ||
      !isValidCoalescedPoint(event)
    ) {
      return false;
    }

    const p = local(event);
    const at = world(p, liveCamera.current);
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
    pointerId.current = e.pointerId;
    capturePointer(e.pointerId);
    const modifierClick = e.shiftKey || e.ctrlKey || e.metaKey;
    if (
      hasSelection &&
      !isSelect(tool) &&
      (modifierClick || (tool !== 'shape' && tool !== 'laser')) &&
      e.button !== 1 &&
      !spaceHeld.current &&
      action === null
    ) {
      const startWorld = world(p, liveCamera.current);
      const currentBox = getSpatialSelectionBounds(
        readSelection(targetId, selectionIds),
        readSelectedAnchors(targetId, selectionIds),
      );
      if (currentBox && pointInPolygon(startWorld, boxCorners(currentBox))) {
        gesture.current = {
          kind: 'transform',
          handle: 'move',
          start: startWorld,
          box: currentBox,
          moved: false,
          preview: initialTransform,
        };
      } else {
        gesture.current = {
          kind: 'selection-outside',
          startClient: { x: event.clientX, y: event.clientY },
          startWorld,
          moved: false,
          preview: initialTransform,
        };
      }
      return;
    }
    if (selectionIds.length && tool !== 'note' && !isSelect(tool)) setSelectionIds([], { recordHistory: false });
    start(e, event, p, offset, action);
  }

  function down(e: ReactPointerEvent<HTMLDivElement>): void {
    const selectionPan =
      hasSelection &&
      (e.button === 1 || spaceHeld.current) &&
      e.target instanceof Element &&
      e.target.matches('.ink-selection-interior, .ink-transform-handle');
    if (disabled || (e.target !== root.current && !selectionPan) || (e.pointerType !== 'pen' && e.button === 2)) return;
    if (e.pointerType === 'pen' && pointerId.current === e.pointerId) {
      move(e);
      return;
    }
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
    if (
      !hasSelection &&
      e.pointerType === 'mouse' &&
      !settings.allowMouseAndTouchDraw &&
      e.button !== 1 &&
      !spaceHeld.current &&
      (brushKinds.has(tool) || tool === 'shape')
    ) {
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

  function moveSelection(startPt: Point, at: Point): SelectionTransform {
    const delta = { x: at.x - startPt.x, y: at.y - startPt.y };
    const { x, y } = snapTargetBounds.length
      ? snapBoundsTranslation(movingFrameBounds, snapTargetBounds, delta, liveCamera.current.zoom)
      : delta;
    return { matrix: translate(x, y), angle: null, scale: null };
  }

  function updateOutsideTransform(
    current: Extract<Gesture, { kind: 'selection-outside' }>,
    event: PointerEvent,
    at: Point,
  ): void {
    if (!current.moved && Math.hypot(event.clientX - current.startClient.x, event.clientY - current.startClient.y) < 6) {
      return;
    }
    current.moved = true;
    current.preview = moveSelection(current.startWorld, at);
    setTransform(current.preview);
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

  function move(e: ReactPointerEvent<HTMLDivElement>): void {
    const eventStartedAt = import.meta.env.VITE_INKOS_DIAGNOSTICS === '1' ? performance.now() : 0;
    if (disabled) return;
    if (pointerId.current !== null && pointerId.current !== e.pointerId) return;
    if (isValidCoalescedPoint(e.nativeEvent)) {
      const cursor = world(local(e), liveCamera.current);
      liveRoom()?.sendCursor({
        targetId,
        ...cursor,
        tool,
        active: Boolean(gesture.current || touches.has(e.pointerId)),
        page: collabPage,
      });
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
    const samples = readMotion(
      e.nativeEvent,
      current?.kind === 'draw' || current?.kind === 'erase' || current?.kind === 'laser',
    );
    const event = samples.at(-1) ?? (motion.current?.pointerId === e.pointerId ? motion.current : null);
    const p = event ? local(event) : undefined;
    const pen = e.pointerType === 'pen';
    const locked = pointerId.current === e.pointerId;
    const contact = !pen || isPenContact(e.nativeEvent, locked);
    const { action, changed, wasHeld } =
      pen && !readOnly ? penButton(e.nativeEvent, contact, p) : { action: null, changed: false, wasHeld: false };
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
      else {
        updateCamera(
          {
            ...liveCamera.current,
            x: current.startOrigin.x + client.x - current.startClient.x,
            y: current.startOrigin.y + client.y - current.startClient.y,
          },
          true,
        );
      }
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
        for (const item of samples) {
          appendStrokeContactPoint(current.stroke.points, item, () => sample(item, offset));
        }
        if (current.stroke.points.length > published) {
          sendLiveInk(current.stroke, 'move', current.stroke.points.slice(published));
          predicted.current = buildPredictedStrokePoints(current.stroke.points, {
            event: e.nativeEvent,
            zoom: liveCamera.current.zoom,
            project: (item) => sample(item, offset),
            gesture: current.kind,
            ruler: current.stroke.brush.smoothing >= rulerSmoothingThreshold,
          });
        }
        if (current.stroke.brush.smoothing >= rulerSmoothingThreshold) updateRuler(current, at);
        if (Math.hypot(at.x - current.hold.x, at.y - current.hold.y) * zoom > 8) startHold(current, sample(event, offset));
      }
      if (import.meta.env.VITE_INKOS_DIAGNOSTICS === '1' && e.nativeEvent.isTrusted) {
        recordInkDiagnosticInput(
          root.current,
          e.pointerType,
          useInkStore.getState().penBoxStyle,
          event.timeStamp,
          eventStartedAt,
          samples.length,
        );
      }
    } else if (current?.kind === 'shape') {
      updateShape(current, at, e.shiftKey);
    } else if (current?.kind === 'laser') {
      const now = performance.now();
      for (const item of samples) {
        const point = { x: item.clientX - offset.x, y: item.clientY - offset.y };
        appendLaserPoint(
          laserTrails.current,
          current.trail,
          world(point, liveCamera.current),
          now - Math.max(0, event.timeStamp - item.timeStamp),
        );
      }
      publishLaser(current);
    } else if (current?.kind === 'erase') {
      extendErase(current, samples, offset);
      return;
    } else if (current?.kind === 'transform') {
      current.preview = current.handle === 'move' ? moveSelection(current.start, at) : getTransform(current, at, e.shiftKey);
      current.moved = true;
      setTransform(current.preview);
    } else if (current?.kind === 'selection-outside') {
      updateOutsideTransform(current, event, at);
    }
    renderActive();
  }

  function up(e: ReactPointerEvent<HTMLDivElement>, cancel = false): void {
    const wasPanningTouch = touches.end(e.pointerId);
    const pointer = lastCanvasPointer.current;
    if (
      wasPanningTouch &&
      !editsBlocked &&
      !cancel &&
      !isOtherLassoActive(lassoOwner) &&
      pointer?.id === e.pointerId &&
      !pointer.moved &&
      isValidCoalescedPoint(e.nativeEvent)
    ) {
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
    const currentBox = getSpatialSelectionBounds(
      readSelection(targetId, selectionIds),
      readSelectedAnchors(targetId, selectionIds),
    );
    if (!currentBox) return;
    e.stopPropagation();
    e.preventDefault();
    setActiveTarget(targetId);
    pointerId.current = e.pointerId;
    // Keep clicks on the selection interior so it can receive a double-click.
    e.currentTarget.setPointerCapture(e.pointerId);
    gesture.current = {
      kind: 'transform',
      handle,
      start: world(local(e), liveCamera.current),
      box: currentBox,
      preview: initialTransform,
      moved: false,
    };
    setTransform(initialTransform);
  }

  function flipSelection(axis: 'horizontal' | 'vertical'): void {
    flushWheelTransform();
    const selected = readSelection(targetId, selectionIds);
    const anchors = readSelectedAnchors(targetId, selectionIds);
    const bounds = getSpatialSelectionBounds(selected, anchors);
    if (bounds) {
      const matrix = flipMatrix(center(bounds), axis);
      useInkStore.getState().transformSelection(
        targetId,
        transformSelection(selected, matrix),
        transformSpatialSelection(anchors, matrix),
      );
    }
  }

  const rootHandlers = {
    onPointerEnter: updateMaskHover,
    onPointerDownCapture: (e: ReactPointerEvent<HTMLDivElement>) => {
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
      const maskId =
        !editsBlocked &&
        maskTool &&
        maskTarget &&
        e.button === 0 &&
        !spaceHeld.current &&
        isValidCoalescedPoint(e.nativeEvent)
          ? maskAt(world(local(e), liveCamera.current))?.id
          : undefined;
      lastCanvasPointer.current = {
        id: e.pointerId,
        type: e.pointerType,
        x: e.clientX,
        y: e.clientY,
        time: e.timeStamp,
        moved: false,
        maskId,
      };
      if (handleButtonLasso(e)) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (detectStylusButton(e) || (e.pointerType === 'mouse' && e.button === 1 && e.target === root.current)) {
        e.preventDefault();
      }
      if (!disabled && e.target !== root.current) setActiveTarget(targetId);
    },
    onPointerMoveCapture: (e: ReactPointerEvent<HTMLDivElement>) => {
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
    },
    onPointerUpCapture: trackCanvasPointerMovement,
    onPointerCancelCapture: (e: ReactPointerEvent<HTMLDivElement>) => {
      if (maskHover.current?.pointerId === e.pointerId) resetMaskHover();
      const pointer = lastCanvasPointer.current;
      if (pointer?.id === e.pointerId) pointer.moved = true;
    },
    onPointerDown: down,
    onPointerMove: move,
    onPointerUp: up,
    onPointerCancel: (e: ReactPointerEvent<HTMLDivElement>) => up(e, true),
    onLostPointerCapture: (e: ReactPointerEvent<HTMLDivElement>) => up(e, true),
    onPointerLeave: (e: ReactPointerEvent<HTMLDivElement>) => {
      if (maskHover.current?.pointerId === e.pointerId) resetMaskHover();
      if (pointerId.current !== null) return;
      lastPointer.current = null;
      if (motion.current?.pointerId === e.pointerId) motion.current = null;
      if (nib.current) nib.current.style.visibility = 'hidden';
      if (activeSideButtonRef.current?.pointerId === e.pointerId) {
        activeSideButtonRef.current = null;
        if (sidePill.current) sidePill.current.hidden = true;
      }
    },
    onContextMenuCapture: (e: ReactMouseEvent<HTMLDivElement>) => {
      if (e.target instanceof Element && e.target.closest('.spatial-badge')) return;
      e.preventDefault();
      e.stopPropagation();
    },
    onAuxClickCapture: (e: ReactMouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
    },
    onKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (e.key === 'Escape' && (mathAnswerRef.current || mathRequest.current)) {
        e.preventDefault();
        e.stopPropagation();
        if (editingMath) setEditingMath(false);
        else dismissMathAnswer();
      } else if (e.key === 'Tab' && mathAnswerRef.current) {
        e.stopPropagation();
      }
    },
    onDoubleClickCapture: (e: ReactMouseEvent<HTMLDivElement>) => {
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
      if (editsBlocked) {
        e.stopPropagation();
        return;
      }
      if (e.target !== root.current) return;
      const at = world(local(e), liveCamera.current);
      const hitNote = [...editableObjects.notes].reverse().find((note) => pointInPolygon(at, objectCorners(note)));
      if (hitNote) setNoteId(hitNote.id);
      else makeNote(at);
    },
  };

  return {
    startTransform,
    flipSelection,
    flushWheelTransform,
    rootHandlers,
  };
}
