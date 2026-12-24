import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { recordInkDiagnosticFrame } from '../../runtime/desktopDiagnostics';
import { computePointsBBox } from '../../engine/spatialIndex';
import { getIncrementalStrokeChanges, useInkStore } from '../../store/useInkStore';
import { strokeFadeOpacity } from '../../sync/workspaceSyncUiState';
import { prepareStrokeGeometry } from '../../workers/inkGeometry';
import { PdfRasterPriority } from '../../pdf/pdfRasterPool';
import type {
  ArtboardConfig,
  CanvasPageFrame,
  CanvasTargetId,
  InkSelection,
  InkTool,
  LayerId,
  LayerMeta,
  PaperConfig,
  ShapeStrokeData,
  Stroke,
  StrokePoint,
} from '../../types/ink';
import type { CanvasStrokeIndex } from '../canvasStrokeIndex';
import { boxCorners, objectCorners, screen, strokeBounds } from '../geometry';
import type { Camera } from '../geometry';
import { paintLaserTrails, type LaserTrail } from '../laserTrail';
import { LiveInkLayer } from '../liveInk';
import type { MathAnswer } from '../mathAnswerBubble';
import { getArtboardBounds, renderArtboard, renderPaper } from '../paperRenderer';
import { clearMaskShapePeek, setMaskShapePeek } from '../shapePaint';
import { drawStroke } from '../strokeRenderer';
import { InkTileCache, registerTileCache, setTileCacheVisibility } from '../tileCache';
import {
  boxesIntersect,
  holdGuideFade,
  isObjectOnlyLayer,
  noHiddenStrokes,
  noStrokes,
  pageFrameOverscan,
  shapeNames,
  type CanvasObjects,
  type CanvasPointerState,
  type CanvasViewport,
  type Gesture,
  type MaskPeek,
  type SelectionTransform,
  type StackEntry,
  type WorkspaceSyncValue,
} from './types';

function zeroDomCanvas(canvas: HTMLCanvasElement | null | undefined): void {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

function useStableLayerSet(ids: ReadonlySet<LayerId>) {
  const stable = useShallow((next: ReadonlySet<LayerId>) => next);
  return stable(ids);
}

export interface UseCanvasRenderingParams {
  targetId: CanvasTargetId;
  root: MutableRefObject<HTMLDivElement | null>;
  rootRect: MutableRefObject<DOMRect | null>;
  snapPill: MutableRefObject<HTMLDivElement | null>;
  finite: boolean;
  offscreen: boolean;
  previewing: boolean;
  paper: PaperConfig | undefined;
  artboard: ArtboardConfig | undefined;
  darkPaper: boolean;
  tool: InkTool;
  magneticSnapEnabled: boolean;
  camera: Camera;
  zoom: number;
  committedCamera: MutableRefObject<Camera>;
  viewportRef: MutableRefObject<CanvasViewport>;
  sync: WorkspaceSyncValue;
  storedStrokes: Stroke[];
  strokes: Stroke[];
  hiddenAuthorIds: readonly string[];
  authorVisible: (stroke: Stroke) => boolean;
  authorOpacity: (stroke: Stroke) => number;
  layers: LayerMeta[];
  manualLayer: LayerId | undefined;
  visibleLayers: ReadonlySet<LayerId>;
  layerOrder: ReadonlyMap<LayerId, number>;
  layerOpacity: ReadonlyMap<LayerId, number>;
  resolveLayer: (stroke: Stroke) => LayerId;
  imageLayer: (image: { layerId?: LayerId }) => LayerId;
  noteLayer: (note: InkSelection['notes'][number]) => LayerId;
  canEdit: (id: LayerId) => boolean;
  canvasStrokes: CanvasStrokeIndex;
  objects: CanvasObjects;
  noteLayers?: ReadonlySet<LayerId>;
  cardLayers?: ReadonlySet<LayerId>;
  pdfLayers?: ReadonlySet<LayerId>;
  hasSelection: boolean;
  selectedIds: ReadonlySet<string>;
  selectedPreview: InkSelection;
  transform: SelectionTransform | null;
  refreshEraseSelection: Dispatch<SetStateAction<number>>;
  gesture: MutableRefObject<Gesture | null>;
  predicted: MutableRefObject<StrokePoint[]>;
  pendingStrokes: MutableRefObject<Stroke[]>;
  laserTrails: MutableRefObject<LaserTrail[]>;
  lastCanvasPointer: MutableRefObject<CanvasPointerState | null>;
  mathAnswerRef: MutableRefObject<MathAnswer | null>;
  mathAnswer: MathAnswer | null;
  editingMath: boolean;
}

export function useCanvasRendering({
  targetId,
  root,
  rootRect,
  snapPill,
  finite,
  offscreen,
  previewing,
  paper,
  artboard,
  darkPaper,
  tool,
  magneticSnapEnabled,
  camera,
  zoom,
  committedCamera,
  viewportRef,
  sync,
  storedStrokes,
  strokes,
  hiddenAuthorIds,
  authorVisible,
  authorOpacity,
  layers,
  manualLayer,
  visibleLayers,
  layerOrder,
  layerOpacity,
  resolveLayer,
  imageLayer,
  noteLayer,
  canEdit,
  canvasStrokes,
  objects,
  noteLayers,
  cardLayers,
  pdfLayers,
  hasSelection,
  selectedIds,
  selectedPreview,
  transform,
  refreshEraseSelection,
  gesture,
  predicted,
  pendingStrokes,
  laserTrails,
  lastCanvasPointer,
  mathAnswerRef,
  mathAnswer,
  editingMath,
}: UseCanvasRenderingParams) {
  const { index, order } = canvasStrokes;
  const paperCanvas = useRef<HTMLCanvasElement>(null);
  const staticCanvases = useRef(new Map<string, HTMLCanvasElement>());
  const tileCachePool = useRef(new Map<string, InkTileCache>());
  const tileCacheCleanups = useRef(new Map<string, () => void>());
  const liveCanvas = useRef<HTMLCanvasElement>(null);
  const [liveLayer] = useState(() => new LiveInkLayer());
  const overlayVisible = useRef(false);
  const activeCanvas = useRef<HTMLCanvasElement>(null);
  const selectionCanvas = useRef<HTMLCanvasElement>(null);
  const paintedLive = useRef(false);
  const paintedFeedback = useRef(false);
  const activeFrame = useRef(0);
  const staticFrame = useRef(0);
  const activeDirty = useRef(false);
  const repaintStatic = useRef<(() => void) | undefined>(undefined);
  const maskHover = useRef<{ stroke: Stroke; pointerId: number } | null>(null);
  const maskPeeks = useRef(new Map<string, MaskPeek>());
  const maskPeekFrame = useRef(0);
  const repaintMaskPeeks = useRef<(() => void) | undefined>(undefined);
  const [viewport, setViewport] = useState<CanvasViewport>({ width: 0, height: 0, dpr: 1 });
  viewportRef.current = viewport;
  const rasterZoom = useRef(zoom);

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
      for (const [id, peek] of maskPeeks.current) {
        if (peek.opacity === 1 && peek.target === 1) {
          maskPeeks.current.delete(id);
        }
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
  }, [animateMaskPeeks, root]);

  const offscreenRef = useRef(offscreen);
  useLayoutEffect(() => {
    offscreenRef.current = offscreen;
    if (!offscreen) return;
    cancelAnimationFrame(staticFrame.current);
    cancelAnimationFrame(activeFrame.current);
    staticFrame.current = 0;
    activeFrame.current = 0;
  }, [offscreen]);

  const computedNoteLayers = useMemo(
    () => noteLayers ?? new Set(objects.notes.map(noteLayer)),
    [noteLayers, objects.notes, noteLayer],
  );
  const computedCardLayers = useMemo(
    () =>
      cardLayers ??
      new Set([
        ...objects.images.map(imageLayer),
        ...objects.clips.map(imageLayer),
        ...objects.docRefs.map(imageLayer),
        ...objects.pageFrames.map(imageLayer),
      ]),
    [cardLayers, objects.images, objects.clips, objects.docRefs, objects.pageFrames, imageLayer],
  );
  const computedPdfLayers = useMemo(
    () => pdfLayers ?? new Set([...objects.clips.map(imageLayer), ...objects.pageFrames.map(imageLayer)]),
    [pdfLayers, objects.clips, objects.pageFrames, imageLayer],
  );
  const noteIds = useStableLayerSet(computedNoteLayers);
  const cardIds = useStableLayerSet(computedCardLayers);
  const pdfIds = useStableLayerSet(computedPdfLayers);
  const inkLayerCounts = useRef<{
    strokes: readonly Stroke[];
    resolveLayer: (stroke: Stroke) => LayerId;
    counts: Map<LayerId, number>;
  } | null>(null);
  const objectOnlyLayerKey = JSON.stringify(layers.filter(isObjectOnlyLayer).map((layer) => layer.id));
  const objectOnlyLayerIds = useMemo(() => new Set<LayerId>(JSON.parse(objectOnlyLayerKey)), [objectOnlyLayerKey]);
  const inkIds = useStableLayerSet(
    useMemo(() => {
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
    }, [strokes, resolveLayer, objectOnlyLayerIds]),
  );

  const stack = useMemo(() => {
    const getTileCache = (id: string) => {
      let cache = tileCachePool.current.get(id);
      if (!cache) {
        cache = new InkTileCache();
        tileCachePool.current.set(id, cache);
      }
      return cache;
    };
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
        raw.push({
          id: `ink:${id}`,
          kind: 'ink',
          ids: new Set([id]),
          cache: getTileCache(`ink:${id}`),
          highlighter: true,
        });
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
    const withoutForcedCards = result.filter(
      ({ id, kind }) => !(pdfIds.has(id) && (kind === 'pdf' || kind === 'cards')),
    );
    const firstInk = withoutForcedCards.findIndex(({ kind }) => kind === 'ink');
    withoutForcedCards.splice(firstInk < 0 ? 0 : firstInk, 0, ...forcedCards);
    return withoutForcedCards;
  }, [layerOrder, visibleLayers, cardIds, pdfIds, noteIds, inkIds, manualLayer, objectOnlyLayerIds]);

  const selectedGeometry = useMemo(() => {
    if (offscreen || !hasSelection) return [];
    const visible = {
      minX: -camera.x / zoom,
      minY: -camera.y / zoom,
      maxX: (viewport.width - camera.x) / zoom,
      maxY: (viewport.height - camera.y) / zoom,
    };
    return selectedPreview.strokes
      .filter((stroke) => boxesIntersect(strokeBounds(stroke), visible))
      .map((stroke) => ({
        stroke,
        geometry: prepareStrokeGeometry(stroke, zoom >= 0.75 ? 1 : zoom),
      }))
      .sort((a, b) => (layerOrder.get(resolveLayer(a.stroke)) ?? 0) - (layerOrder.get(resolveLayer(b.stroke)) ?? 0));
  }, [camera.x, camera.y, hasSelection, layerOrder, offscreen, resolveLayer, selectedPreview.strokes, viewport, zoom]);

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

  const fade = useMemo(() => {
    if (previewing || sync?.state.phase !== 'FADE_IN_NEW') return;
    const { newStrokeIds, startedAt } = sync.state;
    const bounds = strokes.filter(({ id }) => newStrokeIds.has(id)).map(({ bbox }) => bbox);
    if (bounds.length) return { ids: newStrokeIds, bounds, startedAt };
  }, [previewing, strokes, sync]);

  const tileContent = useMemo(
    () => ({
      strokes,
      index,
      order,
      hidden: noHiddenStrokes,
      darkPaper,
      layerOrder,
      layerOpacity,
      strokeOpacity: authorOpacity,
      resolveLayer,
      fade,
    }),
    [strokes, index, order, darkPaper, layerOrder, layerOpacity, authorOpacity, resolveLayer, fade],
  );
  const bandContent = useCallback(
    (entry: { ids: Set<LayerId>; singleLayerId?: LayerId }) => ({
      ...tileContent,
      layers: entry.ids,
      layerOpacity: entry.singleLayerId !== undefined ? undefined : tileContent.layerOpacity,
    }),
    [tileContent],
  );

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

  const paintForeground = useCallback(
    (live: readonly Stroke[]) => {
      const canvas = liveCanvas.current;
      const current = gesture.current;
      if (canvas && live.length === 1 && !live[0].shape) {
        const stroke = live[0];
        const layer = resolveLayer(stroke);
        const rank = layerOrder.get(layer) ?? -1;
        const isAbove = (id: LayerId) =>
          (layerOrder.get(id) ?? -1) > rank && visibleLayers.has(id) && (layerOpacity.get(id) ?? 1) > 0;
        const final = current?.kind !== 'draw' || current.stroke !== stroke;
        const tail = final || stroke.snappedShape ? [] : predicted.current;
        const higherInk = layers.some(({ id }) => isAbove(id) && (inkLayerCounts.current?.counts.get(id) ?? 0) > 0);
        const occluded =
          higherInk &&
          index
            .queryViewport(strokeBounds(tail.length ? { ...stroke, points: stroke.points.concat(tail) } : stroke))
            .some((other) => isAbove(resolveLayer(other)));
        if (
          !occluded &&
          liveLayer.paint(
            canvas,
            stroke,
            tail,
            committedCamera.current,
            viewport.dpr,
            darkPaper,
            (layerOpacity.get(layer) ?? 1) * authorOpacity(stroke),
            final,
          )
        ) {
          return noStrokes;
        }
      }
      liveLayer.clear(canvas);
      return live;
    },
    [
      authorOpacity,
      committedCamera,
      darkPaper,
      gesture,
      index,
      layerOpacity,
      layerOrder,
      layers,
      liveLayer,
      predicted,
      resolveLayer,
      viewport.dpr,
      visibleLayers,
    ],
  );

  const paintStatic = useCallback(
    (live: readonly Stroke[], maskOnly = false) => {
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
          entry.cache.setContent(
            bandContent(entry),
            { removed: [], inserted: invalidate.map(({ stroke }) => stroke) },
          );
          for (const peek of invalidate) peek.invalidateTiles = false;
        }
        paintWithMaskPeeks(entry.ids, (peeking) => {
          entry.cache.paint(
            ctx,
            committedCamera.current,
            viewport.dpr,
            peeking ? -1 : rasterZoom.current,
            tilesReady,
            overlay.filter((stroke) => entry.ids.has(resolveLayer(stroke))),
            hasSelection ? selectedIds : undefined,
            liveStroke,
            [...affected.map(({ stroke }) => stroke.bbox), ...(tileContent.fade?.bounds ?? [])],
          );
        });
      }
      if (!maskOnly) {
        paintedLive.current = live.length > 0;
        overlayVisible.current = overlay.length > 0;
      }
    },
    [
      bandContent,
      committedCamera,
      gesture,
      hasSelection,
      paintForeground,
      paintWithMaskPeeks,
      resolveLayer,
      selectedIds,
      stack,
      tileContent,
      tilesReady,
      viewport.dpr,
      visibleLayers,
    ],
  );

  const paintLive = useCallback(
    (live: readonly Stroke[]) => {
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
        if (maskPeeks.current.size) {
          paintWithMaskPeeks(entry.ids, () => entry.cache.paintOverlay(ctx, overlay, liveStroke));
        } else {
          entry.cache.paintOverlay(ctx, overlay, liveStroke);
        }
      }
    },
    [gesture, paintForeground, paintWithMaskPeeks, stack, visibleLayers],
  );

  const paintSelection = useCallback(() => {
    if (offscreen) return;
    const ctx = selectionCanvas.current?.getContext('2d');
    if (!ctx) return;
    const { x, y, zoom: z } = committedCamera.current;
    const { dpr } = viewport;
    ctx.resetTransform();
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    ctx.setTransform(dpr * z, 0, 0, dpr * z, dpr * x, dpr * y);
    for (const { stroke, geometry } of selectedGeometry) {
      const shape = stroke.shape;
      const peek = shape && maskPeeks.current.get(stroke.id);
      if (shape && peek) setMaskShapePeek(shape, peek.opacity);
      try {
        const alpha = fade?.ids.has(stroke.id) ? strokeFadeOpacity(fade.startedAt, performance.now()) : 1;
        drawStroke(
          ctx,
          stroke,
          darkPaper,
          true,
          geometry,
          alpha * (layerOpacity.get(resolveLayer(stroke)) ?? 1) * authorOpacity(stroke),
        );
      } finally {
        if (shape && peek) clearMaskShapePeek(shape);
      }
    }
  }, [
    camera.x,
    camera.y,
    zoom,
    committedCamera,
    viewport,
    selectedGeometry,
    darkPaper,
    layerOpacity,
    authorOpacity,
    offscreen,
    resolveLayer,
    fade,
  ]);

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

  const paintActive = useCallback(
    (now = performance.now()) => {
      if (offscreenRef.current) return;
      const canvas = activeCanvas.current;
      const current = gesture.current;
      const highlighting = current
        ? current.kind === 'draw' && current.stroke.brush.kind === 'highlighter'
        : tool === 'highlighter';
      if (canvas) {
        canvas.style.mixBlendMode =
          highlighting && !laserTrails.current.length ? (darkPaper ? 'screen' : 'multiply') : '';
      }
      const snapped = current?.kind === 'draw' ? current.snapped : undefined;
      const magnetic = current?.kind === 'draw' || current?.kind === 'shape' ? current.magnetic : undefined;
      const opacity =
        magnetic?.expiresAt === undefined ? 1 : Math.max(0, Math.min(1, (magnetic.expiresAt - now) / holdGuideFade));
      const feedback = magneticSnapEnabled && opacity > 0 ? magnetic : undefined;
      const cam = committedCamera.current;
      const pill = snapPill.current;
      if (pill) {
        const label = feedback?.guide.label;
        const message = label ?? (!magnetic && snapped ? `已规整 ${shapeNames[snapped.shape.kind]} · 拖动微调` : '');
        if (label) pill.dataset.snapGuideLabel = label;
        else delete pill.dataset.snapGuideLabel;
        pill.hidden = !message;
        if (message) {
          pill.textContent = message;
          const point = screen(feedback?.point ?? snapped!.label, cam);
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
      const foreground = Boolean(
        current?.kind === 'select' || feedback || answerPreview.length || laserTrails.current.length,
      );
      ctx.canvas.style.zIndex = foreground ? '1' : '';
      const showShape = current?.kind === 'shape' && current.distance > 0 && authorVisible(current.stroke);
      const hadFeedback = paintedFeedback.current;
      paintedFeedback.current = foreground || showShape;
      if (!hadFeedback && !paintedFeedback.current) return;
      ctx.resetTransform();
      ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
      if (!paintedFeedback.current) return;
      const { x, y, zoom: z } = cam;
      const dpr = viewport.dpr;
      ctx.setTransform(dpr * z, 0, 0, dpr * z, dpr * x, dpr * y);
      for (const stroke of answerPreview) {
        if (!authorVisible(stroke)) continue;
        drawStroke(
          ctx,
          stroke,
          darkPaper,
          true,
          undefined,
          0.45 * (layerOpacity.get(resolveLayer(stroke)) ?? 1) * authorOpacity(stroke),
        );
      }
      if (showShape) {
        drawStroke(
          ctx,
          current.stroke,
          darkPaper,
          false,
          undefined,
          (layerOpacity.get(resolveLayer(current.stroke)) ?? 1) * authorOpacity(current.stroke),
        );
      }
      if (feedback) {
        const { start, end, paperAligned } = feedback.guide;
        const length = Math.hypot(end.x - start.x, end.y - start.y);
        if (length > 0) {
          const extend = 14 / (length * z);
          const dx = (end.x - start.x) * extend;
          const dy = (end.y - start.y) * extend;
          const pixelNudge = (position: number, origin: number) => {
            const deviceEdge = (position * z + origin - 0.5) * dpr;
            return (Math.round(deviceEdge) - deviceEdge) / (dpr * z);
          };
          const nx = !paperAligned && start.x === end.x ? pixelNudge(start.x, x) : 0;
          const ny = !paperAligned && start.y === end.y ? pixelNudge(start.y, y) : 0;
          ctx.save();
          ctx.globalAlpha = 0.45 * opacity;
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
      if (current?.kind === 'select') {
        const points = current.rect
          ? boxCorners(computePointsBBox([current.points[0], current.points.at(-1)!]))
          : current.points;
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
    },
    [
      authorOpacity,
      authorVisible,
      committedCamera,
      darkPaper,
      editingMath,
      gesture,
      laserTrails,
      layerOpacity,
      magneticSnapEnabled,
      mathAnswerRef,
      resolveLayer,
      snapPill,
      tool,
      viewport.dpr,
      viewport.width,
    ],
  );

  const liveStrokes = useCallback((): Stroke[] => {
    const current = gesture.current;
    const pending = hiddenAuthorIds.length ? pendingStrokes.current.filter(authorVisible) : pendingStrokes.current;
    const pointer = lastCanvasPointer.current;
    const pendingMaskTap = pointer?.maskId && !pointer.moved;
    return current?.kind === 'draw' &&
      !pendingMaskTap &&
      authorVisible(current.stroke) &&
      canEdit(resolveLayer(current.stroke))
      ? [...pending, current.stroke]
      : pending;
  }, [authorVisible, canEdit, gesture, hiddenAuthorIds, lastCanvasPointer, pendingStrokes, resolveLayer]);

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
      if (
        activeDirty.current ||
        laserTrails.current.length ||
        (current?.kind === 'draw' && (current.magnetic?.expiresAt ?? 0) > now)
      ) {
        activeFrame.current = requestAnimationFrame(frame);
      }
    };
    activeFrame.current = requestAnimationFrame(frame);
  }, [gesture, laserTrails, liveStrokes, paintActive, paintLive, predicted, root]);

  useLayoutEffect(() => {
    const element = root.current!;
    const resize = () => {
      const { clientWidth: width, clientHeight: height } = element;
      const pixelBudget = finite ? 6_000_000 : 16_000_000;
      const canvasCount = stack.filter((entry) => entry.kind === 'ink').length + 2 + Number(!!paper) + Number(hasSelection);
      const aggregateBudget = finite ? 24_000_000 : 64_000_000;
      const dpr = Math.min(
        window.devicePixelRatio || 1,
        Math.sqrt(pixelBudget / Math.max(1, width * height)),
        Math.sqrt(aggregateBudget / Math.max(1, width * height * canvasCount)),
        8192 / Math.max(1, width, height),
      );
      setViewport((before) =>
        before.width === width && before.height === height && before.dpr === dpr ? before : { width, height, dpr },
      );
    };
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    window.addEventListener('resize', resize);
    resize();
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', resize);
    };
  }, [finite, stack, paper, hasSelection, root]);

  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    const updateRect = () => {
      rootRect.current = element.getBoundingClientRect();
    };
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
  }, [root, rootRect]);

  useLayoutEffect(() => {
    if (offscreen) return;
    const ctx = paperCanvas.current?.getContext('2d');
    if (!ctx) return;
    if (artboard && getArtboardBounds(artboard)) renderArtboard(ctx, artboard, camera, paper, viewport.dpr);
    else if (paper) renderPaper(ctx, paper, camera, viewport.dpr);
    else ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  }, [paper, artboard, camera.x, camera.y, zoom, viewport, offscreen]);

  useLayoutEffect(() => {
    for (const entry of stack) {
      if (entry.kind === 'ink') {
        entry.cache.setContent(bandContent(entry));
      }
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
    return () => {
      repaintMaskPeeks.current = undefined;
    };
  }, [hasSelection, liveStrokes, paintSelection, paintStatic, selectedIds]);

  useLayoutEffect(
    () => () => {
      cancelAnimationFrame(maskPeekFrame.current);
      maskPeekFrame.current = 0;
      maskPeeks.current.clear();
      maskHover.current = null;
      if (root.current) delete root.current.dataset.wheelZone;
    },
    [root, targetId],
  );

  useLayoutEffect(() => {
    // Both canvases update in this layout pass so a released stroke is painted once.
    if (
      pendingStrokes.current.length &&
      storedStrokes === (useInkStore.getState().strokesByTarget[targetId] ?? noStrokes)
    ) {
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
    if (
      laserTrails.current.length ||
      (current?.kind === 'draw' && (current.magnetic?.expiresAt ?? 0) > performance.now())
    ) {
      renderActive();
    }
  }, [
    camera.x,
    camera.y,
    zoom,
    viewport,
    storedStrokes,
    strokes,
    index,
    visibleLayers,
    offscreen,
    liveLayer,
    liveStrokes,
    paintStatic,
    paintActive,
    renderActive,
    stack,
    targetId,
    gesture,
    laserTrails,
    pendingStrokes,
  ]);

  useLayoutEffect(() => {
    if (previewing) return;
    const state = useInkStore.getState();
    return state.subscribeErasePreview(targetId, (changes) => {
      const sourceIsCurrent = (useInkStore.getState().strokesByTarget[targetId] ?? noStrokes) === storedStrokes;
      // During a concurrent commit, invalidate these tiles now and let layout install the new index.
      const delta = sourceIsCurrent
        ? canvasStrokes.applyErasePreview(changes)
        : {
            removed: changes.flatMap(({ removed }) => removed),
            inserted: changes.flatMap(({ inserted }) => inserted),
          };
      if (!delta.removed.length && !delta.inserted.length) return;
      const live = paintForeground(liveStrokes());
      const current = gesture.current;
      for (const entry of stack) {
        if (entry.kind !== 'ink') continue;
        const dirty = entry.cache.setContent(bandContent(entry), delta);
        const ctx =
          sourceIsCurrent &&
          dirty.length &&
          !offscreenRef.current &&
          (entry.singleLayerId === undefined || visibleLayers.has(entry.singleLayerId))
            ? staticCanvases.current.get(entry.id)?.getContext('2d')
            : null;
        if (!ctx) continue;
        paintWithMaskPeeks(entry.ids, (peeking) => {
          entry.cache.paint(
            ctx,
            committedCamera.current,
            viewport.dpr,
            peeking ? -1 : rasterZoom.current,
            tilesReady,
            live.filter((stroke) => entry.ids.has(resolveLayer(stroke))),
            hasSelection ? selectedIds : undefined,
            current?.kind === 'draw' ? current.stroke : undefined,
            dirty,
          );
        });
      }
      if (
        sourceIsCurrent &&
        (delta.removed.some(({ id }) => selectedIds.has(id)) || delta.inserted.some(({ id }) => selectedIds.has(id)))
      ) {
        refreshEraseSelection((revision) => revision + 1);
      }
    });
  }, [
    bandContent,
    canvasStrokes,
    committedCamera,
    gesture,
    hasSelection,
    liveStrokes,
    paintForeground,
    paintWithMaskPeeks,
    previewing,
    refreshEraseSelection,
    resolveLayer,
    selectedIds,
    stack,
    storedStrokes,
    targetId,
    tilesReady,
    viewport.dpr,
    visibleLayers,
  ]);

  useLayoutEffect(() => {
    paintActive();
  }, [paintActive, mathAnswer]);

  const canvasProps = {
    width: offscreen ? 0 : Math.round(viewport.width * viewport.dpr),
    height: offscreen ? 0 : Math.round(viewport.height * viewport.dpr),
    'aria-hidden': true as const,
  };
  const firstInk = stack.findIndex(({ kind }) => kind === 'ink');
  const lastInk = stack.reduce((last, entry, idx) => (entry.kind === 'ink' ? idx : last), firstInk);
  const shownPageFrames = useMemo(() => {
    const transformed =
      hasSelection && transform ? new Map(selectedPreview.pageFrames.map((frame) => [frame.id, frame])) : null;
    return objects.pageFrames.map((original) => {
      const frame = transformed?.get(original.id) ?? original;
      return { frame, bounds: computePointsBBox(objectCorners(frame)), layer: imageLayer(frame) };
    });
  }, [hasSelection, transform, selectedPreview.pageFrames, objects.pageFrames, imageLayer]);
  const pageFramesByLayer = new Map<LayerId, { frame: CanvasPageFrame; priority: PdfRasterPriority }[]>();
  if (shownPageFrames.length && viewport.width > 0 && viewport.height > 0) {
    const view = {
      minX: -camera.x / zoom,
      minY: -camera.y / zoom,
      maxX: (viewport.width - camera.x) / zoom,
      maxY: (viewport.height - camera.y) / zoom,
    };
    const padding = pageFrameOverscan / zoom;
    const overscan = {
      minX: view.minX - padding,
      minY: view.minY - padding,
      maxX: view.maxX + padding,
      maxY: view.maxY + padding,
    };
    for (const { frame, bounds, layer } of shownPageFrames) {
      if (!boxesIntersect(bounds, overscan)) continue;
      const priority = boxesIntersect(bounds, view) ? PdfRasterPriority.Visible : PdfRasterPriority.Overscan;
      const group = pageFramesByLayer.get(layer);
      if (group) group.push({ frame, priority });
      else pageFramesByLayer.set(layer, [{ frame, priority }]);
    }
  }
  const shown =
    hasSelection && transform
      ? {
          strokes: noStrokes,
          notes: objects.notes.map((item) => selectedPreview.notes.find((e) => e.id === item.id) ?? item),
          clips: objects.clips.map((item) => selectedPreview.clips.find((e) => e.id === item.id) ?? item),
          docRefs: objects.docRefs.map((item) => selectedPreview.docRefs?.find((card) => card.id === item.id) ?? item),
          images: objects.images.map((item) => selectedPreview.images.find((e) => e.id === item.id) ?? item),
        }
      : objects;

  return {
    paperCanvas,
    staticCanvases,
    liveCanvas,
    activeCanvas,
    selectionCanvas,
    activeFrame,
    offscreenRef,
    maskHover,
    maskPeeks,
    animateMaskPeeks,
    resetMaskHover,
    viewport,
    stack,
    canvasProps,
    firstInk,
    lastInk,
    pageFramesByLayer,
    shown,
    renderActive,
    paintActive,
  };
}
