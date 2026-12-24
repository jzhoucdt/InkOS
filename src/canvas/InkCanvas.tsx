import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { computePointsBBox } from '../engine/spatialIndex';
import { AI_AUTHOR_KEY, authorFilterHelper, selectDocumentLayers, strokesWithErasePreview, useInkStore } from '../store/useInkStore';
import { getCollabRoomClient, useCollabStore } from '../store/collabStore';
import { autoLayerIdForStroke, isWritableLayer, resolveManualLayer } from '../store/layers';
import { documentIdForTarget } from '../sync/syncClient';
import { WorkspaceSyncContext } from '../sync/workspaceSyncUiState';
import { MarkdownNoteLayer } from '../components/MarkdownNoteLayer';
import { SpatialLinkLayer } from '../components/SpatialLinkLayer';
import { regionAroundPoint, useSpatialLinkContext } from '../components/spatialLinkContext';
import { PageFrameCard } from '../pdf/PageFrameCard';
import { formatSpatialAnchorLabel, getSpatialLinksForTarget, isDocRefSpatialLink, linksForTarget } from '../store/spatialLinks';
import { computeTargetStrokeDiff } from '../store/timeMachine';
import { collectWorkspaceDocIds, targetBelongsToWorkspace } from '../store/workspaceModel';
import type { BBox, BrushPreset, CanvasImage, InkSelection, LayerId, Stroke, StrokePoint } from '../types/ink';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { CanvasStrokeIndex } from './canvasStrokeIndex';
import { useCanvasTargetInteraction } from './canvasInteraction';
import { CollabOverlay } from './CollabOverlay';
import { canvasViewport, fitCanvasViewport, pauseFollowingViewport, publishRoomViewport, useFollowCamera } from './collabViewport';
import { applyStrokeBrushPatch, center, emptySelection, objectCorners, screen, transformSelection, world } from './geometry';
import type { Camera, Point } from './geometry';
import type { LaserTrail } from './laserTrail';
import { computeMathBubblePosition, DismissMathAnswerButton, MathAnswerConfirmation } from './mathAnswerBubble';
import { MathAnswerEditor } from './MathAnswerEditor';
import { isDarkPaper, resolvePaperForTheme } from './paperRenderer';
import { foregroundSelectionIds, getSpatialSelectionBounds, selectedElementIds, spatialAnchorSelectionId, transformSpatialSelection } from './selection';
import { BlockQuoteLayer, embedCanvasSelection } from '../blocknote/blockWorkspace';
import { SelectionBox } from './SelectionBox';
import { CanvasPaneOffscreenContext } from './canvasPaneVisibility';
import {
  brushKinds, clampCameraCoordinate, clampFiniteStrokeBBox, clampZoom, cropPoint, DIFF_ADDED_COLOR,
  DIFF_REMOVED_COLOR, fullCrop, identity, inlineMathEnabled, isSelect, LINK_CLICK_SIZE, noDocRefs,
  noPageFrames, noSelectionIds, noStrokes, sanitizeCamera,
  type CanvasPointerState, type CanvasViewport, type Crop, type Gesture, type InkCanvasProps,
  type SelectionOptions, type SelectionTransform,
} from './hooks/types';
import { useCanvasMathAndSnap } from './hooks/useCanvasMathAndSnap';
import { useCanvasRendering } from './hooks/useCanvasRendering';
import { useCanvasClipboardAndImport } from './hooks/useCanvasClipboardAndImport';
import { useCanvasPointerGestures } from './hooks/useCanvasPointerGestures';
import './inkCanvas.css';

export { DIFF_REMOVED_COLOR, DIFF_ADDED_COLOR, sanitizeCamera, clampFiniteStrokeBBox };
export { getLowLatency2DContext } from './liveInk';

export const InkCanvas = memo(function InkCanvas(props: InkCanvasProps) {
  return <InkCanvasTarget key={props.targetId} {...props} />;
});

function InkCanvasTarget({
  targetId, paper: configuredPaper, artboard, initialOrigin, onOriginChange, onCameraChange, onUserInteract,
  zoom: zoomProp, onZoomChange, finite = false, finiteOrigin, onPan, disabled = false,
  offscreen: offscreenProp = false, readOnly: readOnlyProp = false, paneId, collabFocused, collabPage,
  darkPaper: darkPaperOverride, onClipSource, onSpatialAnchorPreview,
}: InkCanvasProps) {
  const paneOffscreen = useContext(CanvasPaneOffscreenContext);
  const sync = useContext(WorkspaceSyncContext);
  const releasePen = useRef<(() => void) | undefined>(undefined);
  const offscreen = offscreenProp || paneOffscreen;
  const {
    active, register, setActiveTarget, setWriting, spaceHeld, onOpenPdf, notify,
    searchFocus, clearSearchFocus, reportSelection, selectionBrushDraft, palm,
  } = useCanvasTargetInteraction(targetId);

  const timeMachinePreview = useInkStore((s) => {
    const preview = s.timeMachinePreview;
    return preview && targetBelongsToWorkspace(targetId, preview.workspaceId, collectWorkspaceDocIds(preview.workspaceId, s.documents)) ? preview : null;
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
    return resolveManualLayer(selectDocumentLayers(state, docId), doc ? doc.activeLayerId : state.activeLayerId)?.id;
  });
  const layerNotice = useInkStore((state) => (state.layerNotice?.targetId === targetId ? state.layerNotice : null));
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

  const snapshotErasePreview = useInkStore((state) => (timeMachinePreview?.showDiff ? state.erasePreviewByTarget[targetId] : undefined));
  const sourceStrokes = useMemo(() => {
    if (!timeMachinePreview && sync?.state.phase === 'CATCHING_UP') {
      const { previousIds } = sync.state;
      return storedStrokes.filter(({ id }) => previousIds.has(id));
    }
    if (!timeMachinePreview) return storedStrokes;
    const saved = timeMachinePreview.snapshot.payload.strokesByTarget[targetId] ?? noStrokes;
    if (!timeMachinePreview.showDiff) return saved;
    const live = strokesWithErasePreview(storedStrokes, snapshotErasePreview);
    const { addedIds, removedStrokes } = computeTargetStrokeDiff(live, saved);
    const tint = (stroke: Stroke, color: string, opacity: number): Stroke => ({ ...stroke, brush: { ...stroke.brush, color, opacity } });
    return [
      ...removedStrokes.map((stroke) => tint(stroke, DIFF_REMOVED_COLOR, 0.72)),
      ...live.map((stroke) => (addedIds.has(stroke.id) ? tint(stroke, DIFF_ADDED_COLOR, 0.45) : stroke)),
    ];
  }, [snapshotErasePreview, storedStrokes, targetId, timeMachinePreview, sync]);

  const hiddenAuthorIds = useInkStore((state) => state.hiddenAuthorIds);
  const highlightedAuthorId = useInkStore((state) => state.highlightedAuthorId);
  const authorVisible = useMemo(() => authorFilterHelper(hiddenAuthorIds, layers), [hiddenAuthorIds, layers]);
  const strokes = useMemo(() => (hiddenAuthorIds.length ? sourceStrokes.filter(authorVisible) : sourceStrokes), [sourceStrokes, hiddenAuthorIds, authorVisible]);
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
  const sendLiveInk = useCallback(
    (stroke: Stroke, phase: 'start' | 'move' | 'end' | 'cancel', points: readonly StrokePoint[] = []) => {
      const { kind, color, size, opacity } = stroke.brush;
      liveRoom()?.sendStrokeLive({
        strokeId: stroke.id, targetId, phase, tool: stroke.shape ? 'shape' : kind, strokeColor: color, size, opacity,
        points: points.map(({ x, y, pressure, timestamp }) => ({ x, y, p: pressure, t: timestamp })),
      });
    },
    [liveRoom, targetId],
  );

  const linkingDraft = useInkStore((s) => (!finite && s.linkingDraft?.workspaceId === workspaceId ? s.linkingDraft : null));
  const reboxMode = useInkStore((s) => !finite && s.reboxingLink?.targetId === targetId);
  const pickingLinkTarget = !editsBlocked && Boolean(linkingDraft || reboxMode);
  const targetLinks = useInkStore(useShallow((s) => linksForTarget(s.spatialLinks, targetId)));
  const targetAnchors = useMemo(() => getSpatialLinksForTarget(targetLinks, targetId).filter(({ link }) => !isDocRefSpatialLink(link)), [targetLinks, targetId]);
  const [linkPick, setLinkPick] = useState<{ start: Point; end: Point; pointerId: number } | null>(null);
  useEffect(() => { if (!pickingLinkTarget) setLinkPick(null); }, [pickingLinkTarget]);
  useEffect(() => {
    if (!reboxMode) return;
    const cancel = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      useInkStore.getState().cancelSpatialLinkRebox();
    };
    window.addEventListener('keydown', cancel, true);
    return () => window.removeEventListener('keydown', cancel, true);
  }, [reboxMode]);

  const root = useRef<HTMLDivElement>(null);
  const rootRect = useRef<DOMRect | null>(null);
  const nib = useRef<HTMLDivElement>(null);
  const sidePill = useRef<HTMLDivElement>(null);
  const snapPill = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const predicted = useRef<StrokePoint[]>([]);
  const pendingStrokes = useRef<Stroke[]>([]);
  const laserTrails = useRef<LaserTrail[]>([]);
  const lastPointer = useRef<Point | null>(null);
  const lastCanvasPointer = useRef<CanvasPointerState | null>(null);
  const viewportRef = useRef<CanvasViewport>({ width: 0, height: 0, dpr: 1 });
  const renderActiveRef = useRef<() => void>(() => {});
  const flushWheelTransformRef = useRef<() => void>(() => {});

  const [origin, setOrigin] = useState<Point>(() => ({ x: clampCameraCoordinate(initialOrigin?.x ?? 0), y: clampCameraCoordinate(initialOrigin?.y ?? 0) }));
  const [localZoom, setLocalZoom] = useState(() => clampZoom(zoomProp));
  const zoom = finite ? clampZoom(zoomProp) : localZoom;
  useLayoutEffect(() => { setLocalZoom(clampZoom(zoomProp)); }, [zoomProp]);
  const camera = finite ? sanitizeCamera({ ...(finiteOrigin ?? { x: 0, y: 0 }), zoom }) : { ...origin, zoom };
  const liveCamera = useRef<Camera>(camera);
  const committedCamera = useRef<Camera>(camera);
  useLayoutEffect(() => {
    const previous = committedCamera.current, live = liveCamera.current;
    liveCamera.current = { x: camera.x === previous.x ? live.x : camera.x, y: camera.y === previous.y ? live.y : camera.y, zoom: zoom === previous.zoom ? live.zoom : zoom };
    committedCamera.current = { x: camera.x, y: camera.y, zoom };
  }, [camera.x, camera.y, zoom]);

  const selectionIds = useInkStore((s) => s.selectionByTarget[targetId] ?? noSelectionIds);
  const setSelectionIds = useCallback((next: string[] | ((previous: string[]) => string[]), options?: SelectionOptions) => {
    const state = useInkStore.getState();
    state.setTargetSelection(targetId, typeof next === 'function' ? next(state.selectionByTarget[targetId] ?? noSelectionIds) : next, options);
  }, [targetId]);
  const [brushDraft, setBrushDraft] = useState<Partial<BrushPreset> | null>(null);
  const [transform, setTransform] = useState<SelectionTransform | null>(null);
  const [crop, setCrop] = useState<{ image: CanvasImage; region: Crop } | null>(null);
  const cropStart = useRef<Point | null>(null);
  const [noteId, setNoteId] = useState<string | null>(null);

  const layerById = useMemo(() => new Map(layers.map((layer) => [layer.id, layer])), [layers]);
  const layerOrderKey = JSON.stringify(layers.map((layer) => layer.id));
  const layerOrder = useMemo(() => new Map((JSON.parse(layerOrderKey) as LayerId[]).map((id, index) => [id, index])), [layerOrderKey]);
  const layerOpacityKey = JSON.stringify(layers.map((layer) => [layer.id, layer.opacity]));
  const layerOpacity = useMemo(() => new Map<LayerId, number>(JSON.parse(layerOpacityKey)), [layerOpacityKey]);
  const authorOpacity = useCallback((stroke: Stroke) => {
    if (!highlightedAuthorId) return 1;
    const authorId = stroke.authorUserId ?? (stroke.via === 'mcp' || stroke.layerId.startsWith('ai-') ? AI_AUTHOR_KEY : null);
    return authorId === highlightedAuthorId ? 1 : 0.14;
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
  const visibleLayersKey = JSON.stringify(layers.filter((l) => l.visible).map((l) => l.id));
  const visibleLayers = useMemo(() => new Set<LayerId>(JSON.parse(visibleLayersKey)), [visibleLayersKey]);

  const [canvasStrokes] = useState(() => new CanvasStrokeIndex());
  const { index, order } = canvasStrokes;
  useMemo(() => canvasStrokes.setSource(strokes, previewing ? undefined : useInkStore.getState().getPublishedErasePreview(targetId)), [canvasStrokes, previewing, strokes, targetId]);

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
    const objects = {
      strokes: noStrokes,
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

  const [eraseSelectionRevision, refreshEraseSelection] = useState(0);
  const selectedIds = useMemo(() => new Set(selectionIds), [selectionIds]);
  const selectedStrokes = useMemo(() => selectedIds.size ? [...selectedIds].flatMap((id) => {
    const stroke = index.get(id);
    return stroke && canEdit(resolveLayer(stroke)) ? [stroke] : [];
  }).sort((a, b) => order.get(a.id)! - order.get(b.id)!) : noStrokes, [strokes, index, order, canEdit, resolveLayer, selectedIds, eraseSelectionRevision]);
  const selection = useMemo(() => {
    if (!selectionIds.length) return emptySelection;
    const selectedDocRefs = editableObjects.docRefs.filter((card) => selectedIds.has(card.id));
    return {
      strokes: selectedStrokes,
      notes: editableObjects.notes.filter((e) => selectedIds.has(e.id)),
      clips: editableObjects.clips.filter((e) => selectedIds.has(e.id)),
      images: editableObjects.images.filter((e) => selectedIds.has(e.id)),
      pageFrames: editableObjects.pageFrames.filter((frame) => selectedIds.has(frame.id)),
      ...(selectedDocRefs.length ? { docRefs: selectedDocRefs } : {}),
    };
  }, [selectedStrokes, editableObjects, selectedIds, selectionIds.length]);

  const movingFrameBounds = useMemo(() => selection.pageFrames.map((frame) => computePointsBBox(objectCorners(frame))), [selection.pageFrames]);
  const snapTargetBounds = useMemo(() => movingFrameBounds.length && magneticSnapEnabled
    ? [...objects.notes, ...objects.images, ...objects.clips, ...objects.docRefs, ...objects.pageFrames]
      .filter((item) => !selectedIds.has(item.id)).map((item) => computePointsBBox(objectCorners(item))) : [],
  [magneticSnapEnabled, movingFrameBounds.length, objects, selectedIds]);
  const selectedAnchors = useMemo(() => { const ids = new Set(selectionIds); return targetAnchors.filter((anchor) => ids.has(spatialAnchorSelectionId(anchor))); }, [selectionIds, targetAnchors]);
  const box = useMemo(() => getSpatialSelectionBounds(selection, selectedAnchors), [selection, selectedAnchors]);
  const anchorPreview = useMemo(() => (transform && selectedAnchors.length ? transformSpatialSelection(selectedAnchors, transform.matrix) : undefined), [selectedAnchors, transform]);
  useLayoutEffect(() => { onSpatialAnchorPreview?.(anchorPreview); }, [onSpatialAnchorPreview, anchorPreview]);
  const hasSelection = active && Boolean(box) && !editsBlocked && !crop;
  const externalBrushDraft = selectionBrushDraft?.patch ?? null;
  const effectiveBrushDraft = useMemo(() => (externalBrushDraft || brushDraft ? { ...externalBrushDraft, ...brushDraft } : null), [externalBrushDraft, brushDraft]);
  const selectedPreview = useMemo(() => {
    const draft = effectiveBrushDraft ? { ...selection, strokes: selection.strokes.map((stroke) => applyStrokeBrushPatch(stroke, effectiveBrushDraft, magneticSnapEnabled)) } : selection;
    return transform ? transformSelection(draft, transform.matrix, { scaleStrokeWidth: !selectionLockStrokeWidth && transform.scale !== null && transform.scale !== 1 }) : draft;
  }, [effectiveBrushDraft, magneticSnapEnabled, selection, selectionLockStrokeWidth, transform]);

  const local = useCallback((e: { clientX: number; clientY: number }): Point => {
    const rect = rootRect.current ?? root.current!.getBoundingClientRect();
    rootRect.current = rect;
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }, []);
  const getCenter = useCallback((): Point => {
    const rect = rootRect.current ?? root.current!.getBoundingClientRect();
    rootRect.current = rect;
    const left = Math.max(rect.left, 0), top = Math.max(rect.top, 0);
    const right = Math.min(rect.right, window.innerWidth), bottom = Math.min(rect.bottom, window.innerHeight);
    return world({ x: right > left ? (left + right) / 2 - rect.left : rect.width / 2, y: bottom > top ? (top + bottom) / 2 - rect.top : rect.height / 2 }, liveCamera.current);
  }, []);
  const updateCamera = useCallback((next: Camera, userInitiated: boolean, minimumZoom = 0.1): void => {
    if (userInitiated) pauseFollowingViewport();
    next = sanitizeCamera(next, minimumZoom);
    const previous = liveCamera.current;
    const originChanged = previous.x !== next.x || previous.y !== next.y, zoomChanged = previous.zoom !== next.zoom;
    if (!originChanged && !zoomChanged) return;
    liveCamera.current = next;
    if (!finite) {
      if (originChanged) { const nextOrigin = { x: next.x, y: next.y }; setOrigin(nextOrigin); onOriginChange?.(nextOrigin); }
      if (zoomChanged) setLocalZoom(next.zoom);
      if (userInitiated) onCameraChange?.(next);
    }
    if (zoomChanged) onZoomChange?.(next.zoom);
  }, [finite, onCameraChange, onOriginChange, onZoomChange]);
  const zoomAt = useCallback((p: Point, value: number, dx = 0, dy = 0): void => {
    const old = liveCamera.current, next = clampZoom(value), anchor = world(p, old);
    updateCamera({ zoom: next, x: p.x + dx - anchor.x * next, y: p.y + dy - anchor.y * next }, true);
  }, [updateCamera]);
  const pan = useCallback((dx: number, dy: number): void => {
    pauseFollowingViewport();
    if (finite) onPan?.(dx, dy);
    else { const old = liveCamera.current; updateCamera({ ...old, x: old.x + dx, y: old.y + dy }, true); }
  }, [finite, onPan, updateCamera]);

  const mathAndSnap = useCanvasMathAndSnap({
    targetId, docId, active, disabled, mathEnabled, editsBlockedRef, strokes, layers, authorVisible, resolveLayer,
    paper, artboard, committedCamera, liveCamera, viewportRef, gesture, predicted, onUserInteract, renderActiveRef,
  });
  const rendering = useCanvasRendering({
    targetId, root, rootRect, snapPill, finite, offscreen, previewing, paper, artboard, darkPaper, tool,
    magneticSnapEnabled, camera, zoom, committedCamera, viewportRef, sync, storedStrokes, strokes, hiddenAuthorIds,
    authorVisible, authorOpacity, layers, manualLayer, visibleLayers, layerOrder, layerOpacity, resolveLayer,
    imageLayer, noteLayer, canEdit, canvasStrokes, objects, noteLayers, cardLayers, pdfLayers, hasSelection, selectedIds, selectedPreview, transform,
    refreshEraseSelection, gesture, predicted, pendingStrokes, laserTrails, lastCanvasPointer,
    mathAnswerRef: mathAndSnap.mathAnswerRef, mathAnswer: mathAndSnap.mathAnswer, editingMath: mathAndSnap.editingMath,
  });
  renderActiveRef.current = rendering.renderActive;
  const { viewport, stack, canvasProps, firstInk, lastInk, pageFramesByLayer, shown } = rendering;

  const clipboardAndImport = useCanvasClipboardAndImport({
    targetId, root, finite, disabled, editsBlocked, editsBlockedRef, roomMathEnabled, workspaceId, paneId,
    linkContext, paper, artboard, darkPaper, includePaperBackground, layers, visibleLayers, resolveLayer,
    canvasStrokes, objects, zoom, viewport, liveCamera, lastPointer, local, getCenter, updateCamera, zoomAt,
    hasSelection, box, selection, selectionIds, setSelectionIds, selectedAnchors, crop, setCrop, setNoteId,
    mathAnswerRef: mathAndSnap.mathAnswerRef, mathRequest: mathAndSnap.mathRequest,
    dismissMathAnswer: mathAndSnap.dismissMathAnswer, flushWheelTransformRef, register, setActiveTarget,
    onOpenPdf, notify, onUserInteract, onClipSource,
  });
  const { startTransform, flipSelection, rootHandlers } = useCanvasPointerGestures({
    targetId, root, nib, sidePill, snapPill, finite, disabled, readOnly, offscreen, offscreenRef: rendering.offscreenRef,
    editsBlocked, editsBlockedRef, pickingLinkTarget, collabPage, tool, brush, wheelZoomSensitivity, camera, zoom,
    liveCamera, viewport, spaceHeld, palm, sync, liveRoom, sendLiveInk, setActiveTarget, setWriting, onPan,
    onUserInteract, local, updateCamera, zoomAt, pan, strokes, layers, layerOrder, layerOpacity, resolveLayer,
    imageLayer, noteLayer, canEdit, canvasStrokes, objects, editableObjects, targetAnchors, movingFrameBounds,
    snapTargetBounds, hasSelection, box, selectionIds, setSelectionIds, setTransform, crop, setCrop, setNoteId,
    gesture, predicted, pendingStrokes, laserTrails, lastPointer, lastCanvasPointer, releasePen,
    activeFrame: rendering.activeFrame, maskHover: rendering.maskHover, maskPeeks: rendering.maskPeeks,
    animateMaskPeeks: rendering.animateMaskPeeks, resetMaskHover: rendering.resetMaskHover,
    renderActive: rendering.renderActive, holdTimer: mathAndSnap.holdTimer,
    magneticOptions: mathAndSnap.magneticOptions, updateRuler: mathAndSnap.updateRuler,
    startHold: mathAndSnap.startHold, updateRecognizedShape: mathAndSnap.updateRecognizedShape,
    mathRequest: mathAndSnap.mathRequest, mathAnswerRef: mathAndSnap.mathAnswerRef,
    editingMath: mathAndSnap.editingMath, setEditingMath: mathAndSnap.setEditingMath,
    dismissMathAnswer: mathAndSnap.dismissMathAnswer, queueMathAnswer: mathAndSnap.queueMathAnswer,
    acceptMathAnswer: mathAndSnap.acceptMathAnswer, makeNote: clipboardAndImport.makeNote,
    openPageFrame: clipboardAndImport.openPageFrame, flushWheelTransformRef,
  });

  const roomConnected = useCollabStore((state) => state.workspaceId === workspaceId && state.connectionStatus === 'connected');
  const followCamera = useCollabStore((state) =>
    !finite && collabFocused && state.workspaceId === workspaceId && state.followedViewport?.activeTargetId === targetId ? state.followedViewport : null,
  );
  const followTarget = followCamera && !offscreen ? fitCanvasViewport(followCamera.viewport, viewport) : null;
  useFollowCamera(followTarget ? followCamera?.clientId : undefined, followTarget, () => liveCamera.current,
    (next) => updateCamera(next, false, Math.min(0.1, followTarget?.zoom ?? 0.1)), () => Boolean(gesture.current));
  useEffect(() => {
    if (!finite && collabFocused && roomConnected) {
      publishRoomViewport(workspaceId, targetId, { ...canvasViewport(liveCamera.current, viewport), paneId });
    }
  }, [camera.x, camera.y, zoom, viewport.width, viewport.height, finite, collabFocused, roomConnected, workspaceId, targetId, paneId]);

  const focus = searchFocus?.bbox ? searchFocus : undefined;
  const appliedFocus = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    const bbox = focus?.bbox;
    if (!bbox || !viewport.width || !viewport.height || appliedFocus.current === focus.nonce) return;
    appliedFocus.current = focus.nonce;
    if (!finite) {
      const { x, y } = center(bbox);
      const z = Math.min(liveCamera.current.zoom, clampZoom(Math.min((viewport.width - 28) / Math.max(1, bbox.maxX - bbox.minX), (viewport.height - 28) / Math.max(1, bbox.maxY - bbox.minY))));
      updateCamera({ x: viewport.width / 2 - x * z, y: viewport.height / 2 - y * z, zoom: z }, false);
    }
  }, [finite, focus, updateCamera, viewport.height, viewport.width]);

  useEffect(() => { setBrushDraft(null); }, [targetId, active, selectionIds, disabled]);
  const reportedStrokes = useMemo(() => (hasSelection ? selection.strokes : noStrokes), [hasSelection, selection.strokes]);
  useEffect(() => { reportSelection(targetId, reportedStrokes); }, [reportSelection, targetId, reportedStrokes]);
  useEffect(() => () => reportSelection(targetId, []), [reportSelection, targetId]);
  useEffect(() => {
    if (crop && !canEdit(imageLayer(crop.image))) setCrop(null);
    if (noteId && !editableObjects.notes.some((note) => note.id === noteId)) setNoteId(null);
  }, [crop, noteId, canEdit, imageLayer, editableObjects]);

  const cropCorners = crop && objectCorners(crop.image).map((p) => screen(p, camera));
  const cropPolygon = crop && objectCorners(crop.image).map((_, i, all) => {
    const a = all[0], b = all[1], d = all[3];
    const x = crop.region.x + (i === 1 || i === 2 ? crop.region.width : 0), y = crop.region.y + (i >= 2 ? crop.region.height : 0);
    return screen({ x: a.x + (b.x - a.x) * x + (d.x - a.x) * y, y: a.y + (b.y - a.y) * x + (d.y - a.y) * y }, camera);
  });
  const mathBubbleWidth = Math.min(560, Math.max(0, viewport.width - 16));
  const { mathAnswer, pendingEquals, editingMath, setEditingMath } = mathAndSnap;
  const mathPosition = mathAnswer && computeMathBubblePosition({
    kind: mathAnswer.kind, expressionBounds: mathAnswer.expressionBounds, equalsBounds: mathAnswer.equalsBounds,
    answerBounds: mathAnswer.kind === 'resolved' ? mathAnswer.bounds : undefined, camera, viewport, bubbleWidth: mathBubbleWidth,
  });
  const mathWavePosition = pendingEquals && !mathAnswer && !offscreen ? screen({ x: (pendingEquals.minX + pendingEquals.maxX) / 2, y: pendingEquals.maxY }, camera) : null;
  const projectLinkBBox = useCallback((bbox: BBox) => ({
    minX: camera.x + bbox.minX * zoom, minY: camera.y + bbox.minY * zoom, maxX: camera.x + bbox.maxX * zoom, maxY: camera.y + bbox.maxY * zoom,
  }), [camera.x, camera.y, zoom]);
  const jumpToLink = useCallback<NonNullable<React.ComponentProps<typeof SpatialLinkLayer>['onBadgeClick']>>(
    (link, remoteAnchor) => linkContext?.jumpToLink(link, remoteAnchor, targetId), [linkContext, targetId]);
  const linkableSelection = selection.pageFrames.length ? { ...selection, pageFrames: noPageFrames } : selection;
  const linkableBounds = selection.pageFrames.length ? getSpatialSelectionBounds(linkableSelection, selectedAnchors) : box;

  return <div ref={root} className={`ink-canvas${tool === 'pan' ? ' ink-pan' : ''}${isSelect(tool) ? ' ink-select-tool' : ''}${disabled ? ' ink-canvas-disabled' : ''}${hasSelection ? ' ink-selection-focus' : ''}${pickingLinkTarget ? ' ink-link-picking' : ''}`}
    data-target-id={targetId} data-time-machine-preview={timeMachinePreview ? (timeMachinePreview.showDiff ? 'diff' : 'snapshot') : undefined}
    tabIndex={disabled ? -1 : 0} aria-label="墨迹画布" {...rootHandlers}
    onDragOver={clipboardAndImport.handleDragOver} onDrop={clipboardAndImport.handleDrop}>
    {paper && <canvas ref={rendering.paperCanvas} className="ink-paper-canvas" {...canvasProps} />}
    {stack.flatMap((entry, idx) => {
      if (entry.kind === 'ink') {
        const singleLayerId = entry.singleLayerId;
        const singleStyle = singleLayerId !== undefined ? {
          opacity: layerOpacity.get(singleLayerId) ?? 1,
          ...(visibleLayers.has(singleLayerId) ? {} : { visibility: 'hidden' as const }),
        } : undefined;
        const blendStyle = entry.highlighter ? { mixBlendMode: (darkPaper ? 'screen' : 'multiply') as 'screen' | 'multiply' } : undefined;
        const canvasStyle = blendStyle || singleStyle ? { ...blendStyle, ...singleStyle } : undefined;
        return [<canvas key={entry.id} ref={(element) => {
          if (element) rendering.staticCanvases.current.set(entry.id, element);
          else rendering.staticCanvases.current.delete(entry.id);
        }} className="ink-static-canvas" data-layer-id={entry.highlighter ? 'tool:highlighter' : undefined}
        style={canvasStyle} {...canvasProps} />,
        ...(idx === lastInk ? [<canvas key="live" ref={rendering.liveCanvas} className="ink-live-canvas" {...canvasProps} />,
          <canvas key="active" ref={rendering.activeCanvas} className="ink-active-canvas" {...canvasProps} />] : [])];
      }
      const position = idx < firstInk ? 'under' : idx > lastInk ? 'over' : 'between';
      const writable = canEdit(entry.id), pdf = entry.kind === 'pdf', cards = entry.kind === 'cards';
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
          onDocRefOpen={clipboardAndImport.openDocRef}
          onImageUpdate={(id, patch) => useInkStore.getState().updateImage(targetId, id, patch)}
          onClipSource={onClipSource} />
      </div>];
    })}
    {!finite && linkContext?.resources.some((item) => item.blockDoc?.quoteCards.length) &&
      <div className="ink-object-world" style={{ transform: `translate(${camera.x}px, ${camera.y}px) scale(${zoom})` }}>
        <BlockQuoteLayer targetId={targetId} paneId={paneId} zoom={zoom} readOnly={editsBlocked || guest} />
      </div>}
    {roomConnected && <CollabOverlay targetId={targetId} camera={camera} />}
    {hasSelection && <canvas ref={rendering.selectionCanvas} className="ink-static-canvas ink-selected-strokes" {...canvasProps} />}
    {focus?.bbox && <div key={focus.nonce} className="ink-search-focus" aria-hidden="true" style={{
      left: camera.x + focus.bbox.minX * zoom - 3, top: camera.y + focus.bbox.minY * zoom - 3,
      width: (focus.bbox.maxX - focus.bbox.minX) * zoom + 6, height: (focus.bbox.maxY - focus.bbox.minY) * zoom + 6,
    }} onAnimationEnd={() => clearSearchFocus(focus.nonce)} />}
    {linkContext && !finite && viewport.width > 0 && <SpatialLinkLayer targetId={targetId} workspaceId={linkContext.workspaceId}
      resources={linkContext.resources} allDocs={linkContext.allDocs} frameWidth={viewport.width} frameHeight={viewport.height}
      zoom={zoom} project={projectLinkBBox} viewportCull hideClipLinks onBadgeClick={jumpToLink} previewTransforms={anchorPreview} editable={!editsBlocked} />}
    {pickingLinkTarget && <div className="ink-link-pick-overlay" data-link-pick-target={targetId} aria-label={reboxMode ? '重框选关联范围' : '选择关联目标区域'}
      onPointerDown={(e) => { if (e.button !== 0 || linkPick) return; e.preventDefault(); e.stopPropagation(); e.currentTarget.setPointerCapture(e.pointerId); const p = local(e); setLinkPick({ start: p, end: p, pointerId: e.pointerId }); }}
      onPointerMove={(e) => { if (linkPick?.pointerId === e.pointerId) setLinkPick({ ...linkPick, end: local(e) }); }}
      onPointerUp={(e) => {
        if (!linkPick || linkPick.pointerId !== e.pointerId) return;
        e.stopPropagation(); setLinkPick(null);
        const end = local(e), a = world(linkPick.start, liveCamera.current), b = world(end, liveCamera.current);
        const dragged = Math.hypot(end.x - linkPick.start.x, end.y - linkPick.start.y) >= 6;
        if (reboxMode) { if (dragged && Math.abs(a.x - b.x) > 0 && Math.abs(a.y - b.y) > 0 && useInkStore.getState().commitSpatialLinkRebox(targetId, computePointsBBox([a, b]))) notify('已更新关联范围'); return; }
        if (!linkContext) return;
        const bbox = dragged ? computePointsBBox([a, b]) : regionAroundPoint(a.x, a.y, LINK_CLICK_SIZE.width, LINK_CLICK_SIZE.height);
        const anchor = { docId: documentIdForTarget(targetId), targetId, bbox, kind: 'canvas-selection' as const };
        linkContext.linkRegion(anchor, formatSpatialAnchorLabel(anchor, linkContext.resources, linkContext.allDocs));
      }}
      onPointerCancel={() => setLinkPick(null)} onLostPointerCapture={() => setLinkPick(null)}>
      {linkPick && <div className="ink-link-pick-rect" style={{ left: Math.min(linkPick.start.x, linkPick.end.x), top: Math.min(linkPick.start.y, linkPick.end.y), width: Math.abs(linkPick.end.x - linkPick.start.x), height: Math.abs(linkPick.end.y - linkPick.start.y) }} />}
    </div>}
    <div className="ink-nib" ref={nib} />
    <div className="lg-control ink-canvas-pill ink-side-pill" ref={sidePill} aria-hidden="true" hidden />
    <div className="lg-control ink-canvas-pill ink-snap-pill" ref={snapPill} aria-hidden="true" hidden />
    {mathWavePosition && <div className="ink-math-wave-bar" role="status" aria-label="正在识别算式" style={{ left: mathWavePosition.x, top: mathWavePosition.y + 5 }} />}
    {mathAnswer && mathPosition && <LiquidSurface tier="control" bucket="lg-refract-pill-sm"
      className="ink-canvas-pill ink-math-answer ink-math-bubble" role="group" aria-label="手写算式答案"
      data-kind={mathAnswer.kind} data-placement={mathPosition.placement} data-editing={editingMath || undefined}
      style={{ maxWidth: mathPosition.placement === 'right' ? Math.min(mathBubbleWidth, viewport.width - mathPosition.left) : mathBubbleWidth, left: mathPosition.left, top: mathPosition.top }}
      onPointerDown={(e) => e.stopPropagation()}>
      {editingMath ? <>
        <MathAnswerEditor expression={mathAnswer.kind === 'resolved' ? mathAnswer.expression : (mathAnswer.recognizedExpression ?? '')}
          onResolve={(evaluation) => { if (mathAndSnap.mathAnswerRef.current === mathAnswer && mathAndSnap.mathInputIsCurrent(mathAnswer.input, mathAnswer.layerId)) mathAndSnap.resolveMathAnswer(mathAnswer, evaluation); }} />
        <DismissMathAnswerButton onDismiss={mathAndSnap.dismissMathAnswer} />
      </> : <MathAnswerConfirmation answer={mathAnswer} onToggle={mathAndSnap.toggleMathAnswerFormat}
        onAccept={mathAndSnap.acceptMathAnswer} onEdit={() => setEditingMath(true)} onDismiss={mathAndSnap.dismissMathAnswer} />}
    </LiquidSurface>}
    {hasSelection && box && <SelectionBox box={box} targetId={targetId} camera={camera} preview={transform?.matrix ?? identity}
      toolbarTop={!finite && workspaceId ? 146 : undefined} anchors={selectedAnchors} selection={selection}
      rotationDegrees={transform?.angle ?? null} isTransforming={Boolean(transform)}
      scalePercent={transform?.scale == null ? null : Math.round(transform.scale * 100)} onStart={startTransform} viewport={viewport}
      lockStrokeWidth={selectionLockStrokeWidth}
      onToggleLockStrokeWidth={() => useInkStore.getState().setSelectionLockStrokeWidth(!selectionLockStrokeWidth)}
      onFlipHorizontal={() => flipSelection('horizontal')} onFlipVertical={() => flipSelection('vertical')}
      brushDraft={brushDraft} onBrushPreview={setBrushDraft} onBrushChange={(patch) => {
        setBrushDraft(null);
        useInkStore.getState().updateSelectedStrokesBrush(targetId, reportedStrokes.map((stroke) => stroke.id), patch);
      }}
      onCrop={() => setCrop({ image: selection.images[0], region: fullCrop })} onDuplicate={clipboardAndImport.duplicate}
      onCopy={clipboardAndImport.copy} onCut={selectedAnchors.length ? undefined : clipboardAndImport.cut} onDelete={clipboardAndImport.remove}
      onEditNote={(id) => { setSelectionIds([], { recordHistory: false }); setNoteId(id); }}
      onDocRefUpdate={(id, patch) => useInkStore.getState().updateDocRefCard(targetId, id, patch)}
      onKeepForeground={() => { setSelectionIds(foregroundSelectionIds(selection)); root.current?.focus({ preventScroll: true }); }}
      onEmbedBlock={!finite && workspaceId && !guest ? () => { void embedCanvasSelection(workspaceId, targetId, box).then(() => setSelectionIds([], { recordHistory: false }), () => notify('无法嵌入块文档')); } : undefined}
      onTransfer={clipboardAndImport.transfer} onLink={linkContext && linkableBounds ? () => {
        const elementIds = selectedElementIds(linkableSelection);
        const source = { docId: documentIdForTarget(targetId), targetId, bbox: linkableBounds, kind: 'canvas-selection' as const, elementIds };
        useInkStore.getState().startLinkingDraft({ workspaceId: linkContext.workspaceId, source, suggestedLabel: formatSpatialAnchorLabel(source, linkContext.resources, linkContext.allDocs) });
        setSelectionIds([], { recordHistory: false });
      } : undefined} />}
    {crop && cropCorners && cropPolygon && <div className="ink-crop">
      <svg aria-label="裁剪区域" onPointerDown={(e) => { e.stopPropagation(); cropStart.current = cropPoint(crop.image, world(local(e), liveCamera.current)); e.currentTarget.setPointerCapture(e.pointerId); }}
        onPointerMove={(e) => {
          if (!cropStart.current) return;
          const bounds = computePointsBBox([cropStart.current, cropPoint(crop.image, world(local(e), liveCamera.current))]);
          if (bounds.maxX - bounds.minX > 0.01 && bounds.maxY - bounds.minY > 0.01) {
            setCrop({ ...crop, region: { x: bounds.minX, y: bounds.minY, width: bounds.maxX - bounds.minX, height: bounds.maxY - bounds.minY } });
          }
        }} onPointerUp={() => { cropStart.current = null; }} onLostPointerCapture={() => { cropStart.current = null; }}>
        <polygon points={cropCorners.map((p) => `${p.x},${p.y}`).join(' ')} className="ink-crop-source" />
        <polygon points={cropPolygon.map((p) => `${p.x},${p.y}`).join(' ')} className="ink-crop-region" />
      </svg>
      <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="ink-selection-actions"
        style={{ left: viewport.width / 2, top: Math.max(48, Math.min(...cropCorners.map((p) => p.y)) - 10) }}>
        <button type="button" onClick={clipboardAndImport.applyCrop}>应用裁剪</button>
        <button type="button" onClick={() => setCrop(null)}>取消</button>
      </LiquidSurface>
    </div>}
  </div>;
}
