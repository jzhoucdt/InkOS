import { Link2, LoaderCircle, Palette, Trash2 } from 'lucide-react';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { isTauri } from '@tauri-apps/api/core';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { flushSync } from 'react-dom';
import { InkCanvas } from '../canvas/InkCanvas';
import { renderRegionCopyPng } from '../canvas/clipboard';
import { startSelectionNativeDrag, stageSelectionNativeDrag, type StagedSelectionDrag } from '../canvas/selectionNativeDrag';
import { isDarkPaper, renderPaper, resolveVirtualPagePaper } from '../canvas/paperRenderer';
import { useCanvasSurfaceCommands } from '../canvas/canvasInteraction';
import { stopFollowingViewport } from '../canvas/collabViewport';
import { ROUTED_WHEEL_EVENT, type WheelInput } from '../canvas/wheelRouter';
import { useCollabStore } from '../store/collabStore';
import { selectDocumentLayers, useInkStore } from '../store/useInkStore';
import { layoutAnchorBadges, type ScratchpadAnchor } from '../components/scratchpadAnchors';
import { Popover } from '../components/Popover';
import { PaperPickerBody } from '../components/PaperSettingsPopover';
import { useSpatialLinkContext } from '../components/spatialLinkContext';
import type { BBox, CanvasTargetId, PaperConfig, PdfClipCard, ReadingState } from '../types/ink';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { useEntityImageUrl } from '../sync/clipBlobStorage';
import { clampMarginPx, MAX_PDF_MARGIN_PX } from './margin';
import type { OrderedPdfPage } from './pdfPageOrder';
import { capturePdfRegionToDataUrl, releaseCanvas } from './pdfClipCapture';
import { retainPdfPage } from './pdfPageLifetime';
import { drawWithFallback, rasterBackend, type RasterBackend } from './pdfRasterBackend';
import { pdfRasterPool, PdfRasterPriority, pdfRasterSize, type PdfRasterSurface } from './pdfRasterPool';
import { previewBitmapCache, type PreviewBitmapMetadata } from './previewBitmapCache';

export interface PageSize {
  width: number;
  height: number;
}

function ClipAnchorPreview({ clip }: { clip: PdfClipCard }) {
  const imageUrl = useEntityImageUrl(clip);
  return <img src={imageUrl || undefined} alt="" className="h-9 max-w-[72px] rounded-[4px] border border-[var(--ink-border)] bg-white object-contain" />;
}

export interface PageFrame extends PageSize {
  top: number;
  contentWidth: number;
  contentHeight: number;
}

interface PdfPageFrameProps {
  readOnly?: boolean;
  pdf: PDFDocumentProxy;
  docId: string;
  sourceSha?: string;
  pageNumber: number;
  isActive: boolean;
  orderedPage: OrderedPdfPage;
  frame: PageFrame;
  zoom: number;
  marginPx: number;
  pulse: number | null;
  onPulseEnd: (nonce: number) => void;
  onMeasure: (page: number, size: PageSize) => void;
  onActivate: (page: number) => void;
  onPan: (dx: number, dy: number) => void;
  onZoomChange: (zoom: number) => void;
  onReadingStateChange: (patch: Partial<ReadingState>) => void;
  /** Update the transient symmetric margin preview while the resize handle is dragged. */
  onMarginPreview?: (marginPx: number | null) => void;
  onClip: (page: number, rect: BBox, imageDataUrl: string) => void;
  onClipSource: (docId: string, page: number) => void;
  anchors?: readonly ScratchpadAnchor[];
  /** Opens the companion scratchpad on the clip card behind a PDF anchor badge. */
  onAnchor?: (anchor: ScratchpadAnchor) => void;
  /** Rectangle (page units) to pulse with the current jump, e.g. the source of a scratchpad clip. */
  pulseRect?: BBox;
  /** Update virtual page paper configuration. */
  onUpdateVirtualPagePaper?: (pageId: number, config: PaperConfig) => void;
  /** Delete virtual page. */
  onDeleteVirtualPage?: (pageId: number) => void;
  /** Link mode: drag (or click) picks a region for a spatial link instead of clipping it. */
  linkMode?: boolean;
  /** Region in page units picked in link mode. */
  onLinkRegion?: (pageId: number, pageNumber: number, rect: BBox) => void;
  /** Pool priority hint for this page's raster job. */
  rasterPriority?: PdfRasterPriority;
}

/** Default region (page units) when a link endpoint is picked with a single click. */
const LINK_CLICK_SIZE = { width: 140, height: 60 };

type Point = { x: number; y: number };
type SubstrateRegion = { imageDataUrl: string; bounds: BBox; opacity?: number };
interface ClipDrag {
  start: Point;
  lastLocal: Point;
  overlay: HTMLDivElement;
  pointerId: number;
  pointerType: string;
  lastClient: Point;
  holdAnchorClient: Point;
  holdTimer?: ReturnType<typeof setTimeout>;
  stageTimer?: ReturnType<typeof setTimeout>;
  stageAbort?: AbortController;
  rendered?: Promise<Blob | null>;
  staged?: Promise<{ blob: Blob; staged: StagedSelectionDrag | null } | null>;
  lifted?: boolean;
}
interface MarginDrag {
  startX: number;
  startMarginPx: number;
  zoom: number;
  pointerId: number;
  handle: HTMLDivElement;
  side: 'left' | 'right';
}
const emptyAnchors: readonly ScratchpadAnchor[] = [];
const marginDetents = [0, 120, 220];
const clipBox = (start: Point, end: Point): BBox => ({
  minX: Math.min(start.x, end.x), minY: Math.min(start.y, end.y),
  maxX: Math.max(start.x, end.x), maxY: Math.max(start.y, end.y),
});

function marginAtPointer(resize: MarginDrag, clientX: number): number {
  const direction = resize.side === 'right' ? 1 : -1;
  const delta = Math.round(direction * (clientX - resize.startX) / resize.zoom);
  return clampMarginPx(resize.startMarginPx + delta);
}

export const PdfPageFrame = memo(function PdfPageFrame({ pdf, docId, sourceSha, pageNumber, isActive, orderedPage, frame, zoom, marginPx, pulse, onPulseEnd, onMeasure, onActivate, onPan, onZoomChange, onReadingStateChange, onMarginPreview, onClip, onClipSource, anchors = emptyAnchors, onAnchor, pulseRect, onUpdateVirtualPagePaper, onDeleteVirtualPage, linkMode = false, onLinkRegion, readOnly = false, rasterPriority = isActive ? PdfRasterPriority.FocusedPage : PdfRasterPriority.Visible }: PdfPageFrameProps) {
  const [marginPreview, setMarginPreview] = useState<number | null>(null);
  const displayedMarginPx = marginPreview ?? marginPx;
  const margin = displayedMarginPx * zoom;
  const displayedFrameWidth = frame.contentWidth + margin * 2;
  const frameWidth = onMarginPreview ? frame.width : displayedFrameWidth;
  const clipMode = useInkStore((state) => !readOnly && state.clipMode);
  const base = useInkStore((state) => selectDocumentLayers(state, docId).find((layer) => layer.id === 'base'));
  const baseVisible = base?.visible ?? true;
  const palmRejection = useInkStore((state) => state.stylusSettings.palmRejection);
  const allowTouch = useInkStore((state) => state.stylusSettings.allowMouseAndTouchDraw);
  const { setActiveTarget, registerLazyTarget, notify } = useCanvasSurfaceCommands();
  const { id: pageId, paper, paperConfig } = orderedPage;
  const targetId: CanvasTargetId = `pdf-page:${docId}:${pageId}`;
  const hasRemoteInk = useCollabStore((state) => Boolean(state.remoteCursorsByTarget[targetId] ||
    state.remoteLiveStrokesByTarget[targetId] || state.remoteLasersByTarget[targetId]));
  const hasContent = useInkStore((state) => {
    const hasItems = (content: Pick<typeof state, 'strokesByTarget' | 'notesByTarget' | 'clipsByTarget' | 'imagesByTarget'> &
      Partial<Pick<typeof state, 'docRefsByTarget' | 'pageFramesByTarget'>>) =>
      Boolean(content.strokesByTarget[targetId]?.length || content.notesByTarget[targetId]?.length ||
        content.clipsByTarget[targetId]?.length || content.imagesByTarget[targetId]?.length ||
        content.docRefsByTarget?.[targetId]?.length || content.pageFramesByTarget?.[targetId]?.length);
    const snapshot = state.timeMachinePreview?.snapshot.payload;
    return hasItems(state) || Boolean(snapshot && hasItems(snapshot));
  });
  const [inkMounted, setInkMounted] = useState(false);
  const showInk = hasContent || inkMounted || hasRemoteInk;
  const activateInk = useCallback(() => flushSync(() => setInkMounted(true)), []);
  useLayoutEffect(() => showInk ? undefined : registerLazyTarget(targetId, activateInk), [activateInk, registerLazyTarget, showInk, targetId]);
  const reboxing = useInkStore((state) => !readOnly && state.reboxingLink?.targetId === targetId);
  const [loadedPage, setLoadedPage] = useState<{ pdf: PDFDocumentProxy; id: number; page: PDFPageProxy }>();
  const page = loadedPage?.pdf === pdf && loadedPage.id === pageId ? loadedPage.page : null;
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [rasterEvicted, setRasterEvicted] = useState(false);
  const [clipError, setClipError] = useState(false);
  const [selection, setSelection] = useState<BBox | null>(null);
  const [clipGhost, setClipGhost] = useState<{ url: string; x: number; y: number } | null>(null);
  const clipGhostRef = useRef<HTMLImageElement>(null);
  const clipGhostUrl = useRef<string | null>(null);
  const resizingMargin = marginPreview !== null;
  const rightMarginHandle = useRef<HTMLDivElement>(null);
  const leftMarginHandle = useRef<HTMLDivElement>(null);
  const [marginHandleSide, setMarginHandleSide] = useState<'left' | 'right' | null>(null);
  const pendingMargin = useRef(marginPx);
  const [dialCoupled, setDialCoupled] = useState(false);
  const rasterHost = useRef<HTMLDivElement>(null);
  const surface = useRef({ priority: rasterPriority }).current;
  const renderedRaster = useRef<{ canvas: HTMLCanvasElement; page: PDFPageProxy; scale: number; backend: string } | null>(null);
  const activeRaster = useRef<{
    canvas: HTMLCanvasElement;
    docId: string;
    pageId: number;
    metadata: PreviewBitmapMetadata;
    releasePage?: () => void;
  } | null>(null);
  const [rasterRevision, retryRaster] = useState(0);
  const drag = useRef<ClipDrag | null>(null);
  const marginDrag = useRef<MarginDrag | null>(null);
  const clipTask = useRef<AbortController | undefined>(undefined);
  const resolvedPaper = useMemo(() => paper ? resolveVirtualPagePaper({ paper, paperConfig }) : null, [paper, paperConfig]);
  const finiteOrigin = useMemo(() => ({ x: margin, y: 0 }), [margin]);
  const badges = useMemo(() => layoutAnchorBadges(anchors.map(({ clip }) => clip.sourceRect),
    { zoom, margin, frameWidth }), [anchors, frameWidth, margin, zoom]);
  const [hoveredAnchor, setHoveredAnchor] = useState<string | null>(null);
  const linkContext = useSpatialLinkContext();
  const picking = !readOnly && (reboxing || (linkMode && Boolean(onLinkRegion)));

  const captureSubstrateRegion = useCallback(async (worldRect: BBox, signal: AbortSignal): Promise<SubstrateRegion | null> => {
    if (paper || !page || !baseVisible) return null;
    const viewport = page.getViewport({ scale: 1 });
    const clampedRect = {
      minX: Math.max(0, Math.min(viewport.width, worldRect.minX)),
      minY: Math.max(0, Math.min(viewport.height, worldRect.minY)),
      maxX: Math.max(0, Math.min(viewport.width, worldRect.maxX)),
      maxY: Math.max(0, Math.min(viewport.height, worldRect.maxY)),
    };
    if (clampedRect.maxX - clampedRect.minX < 1 || clampedRect.maxY - clampedRect.minY < 1) return null;
    const imageDataUrl = await capturePdfRegionToDataUrl(pdf, page, clampedRect, window.devicePixelRatio, signal,
      () => renderedRaster.current?.page === page && renderedRaster.current.backend === rasterBackend(pdf, pageId)
        ? renderedRaster.current : null);
    return signal.aborted ? null : { imageDataUrl, bounds: clampedRect, opacity: base?.opacity ?? 1 };
  }, [base?.opacity, baseVisible, page, pageId, paper, pdf]);

  useEffect(() => {
    if (paper) return;
    let active = true;
    void pdf.getPage(pageId).then((loaded) => {
      if (!active) {
        retainPdfPage(loaded)();
        return;
      }
      const viewport = loaded.getViewport({ scale: 1 });
      onMeasure(pageId, { width: viewport.width, height: viewport.height });
      setLoadedPage({ pdf, id: pageId, page: loaded });
    }).catch(() => { if (active) setError('无法打开此页'); });
    return () => { active = false; };
  }, [pdf, pageId, paper, onMeasure]);

  useLayoutEffect(() => {
    setReady(false);
    setError('');
    return () => {
      clipTask.current?.abort();
      const current = activeRaster.current;
      activeRaster.current = null;
      // An invalidated or superseded preview must not be put back by a later unmount.
      if (current && previewBitmapCache.get(current.docId, current.pageId)?.canvas === current.canvas) {
        const { canvas, docId: cachedDocId, pageId: cachedPageId, metadata, releasePage } = current;
        if (renderedRaster.current?.canvas === canvas) renderedRaster.current = null;
        canvas.remove();
        releasePage?.();
        const cacheSurface: PdfRasterSurface = { priority: PdfRasterPriority.CachedPreview };
        if (pdfRasterPool.transfer(surface, cacheSurface, () => {
          previewBitmapCache.delete(cachedDocId, cachedPageId, canvas);
          releaseCanvas(canvas);
        })) {
          previewBitmapCache.set(cachedDocId, {
            canvas,
            metadata,
            borrowed: true,
            surface: cacheSurface,
            releasePool: () => pdfRasterPool.release(cacheSurface),
          });
          return;
        }
        releaseCanvas(canvas);
      }
      pdfRasterPool.release(surface);
    };
  }, [pdf, docId, pageId, paper, surface]);

  useLayoutEffect(() => {
    pdfRasterPool.setPriority(surface, rasterPriority);
    if (rasterEvicted && rasterPriority > PdfRasterPriority.Overscan) {
      setRasterEvicted(false);
      retryRaster((revision) => revision + 1);
    }
  }, [rasterEvicted, rasterPriority, surface]);

  const showRaster = Boolean(resolvedPaper) || baseVisible;
  const paperWidth = resolvedPaper ? frame.contentWidth : 0;
  const paperHeight = resolvedPaper ? frame.contentHeight : 0;
  const paperMargin = resolvedPaper ? margin : 0;
  useLayoutEffect(() => {
    const host = rasterHost.current;
    if (!showRaster) {
      clipTask.current?.abort();
      activeRaster.current = null;
      pdfRasterPool.release(surface);
      setReady(false);
      return;
    }
    if (rasterEvicted) return;
    if (!host || (!page && !resolvedPaper)) return;
    const controller = new AbortController();
    const viewport = page?.getViewport({ scale: zoom });
    const { width, height, density } = pdfRasterSize(viewport?.width ?? paperWidth,
      viewport?.height ?? paperHeight, window.devicePixelRatio);
    const revision = `${width}x${height}:${paper ?? 'pdf'}:${JSON.stringify(paperConfig ?? null)}`;
    const backend: RasterBackend | undefined = resolvedPaper ? undefined : rasterBackend(pdf, pageId);
    const metadata: PreviewBitmapMetadata = { page: pageId, zoom, sourceSha, revision, backend };
    const cached = previewBitmapCache.get(docId, pageId, { zoom, sourceSha, revision, backend });
    const canTransfer = Boolean(
      cached?.surface &&
      cached.surface.priority === PdfRasterPriority.CachedPreview &&
      !cached.canvas.isConnected &&
      !cached.canvas.parentElement &&
      cached.canvas.width > 0 &&
      cached.canvas.height > 0,
    );
    if (cached?.surface && canTransfer) {
      const canvas = cached.canvas;
      const releasePage = page && !resolvedPaper ? retainPdfPage(page) : undefined;
      const transferred = pdfRasterPool.transfer(cached.surface, surface, (evicted) => {
        if (activeRaster.current?.canvas === canvas) activeRaster.current = null;
        if (renderedRaster.current?.canvas === canvas) renderedRaster.current = null;
        previewBitmapCache.delete(docId, pageId, canvas);
        canvas.remove();
        releaseCanvas(canvas);
        releasePage?.();
        if (evicted) {
          setReady(false);
          setRasterEvicted(true);
        }
      });
      if (transferred) {
        activeRaster.current = { canvas, docId, pageId, metadata, releasePage };
        previewBitmapCache.set(docId, { canvas, metadata, borrowed: true, surface });
        host.replaceChildren(canvas);
        renderedRaster.current = page && backend ? { canvas, page, scale: zoom * density, backend } : null;
        setReady(true);
        setError('');
        return;
      }
      releasePage?.();
    }
    const { promise } = pdfRasterPool.schedule({
      pixels: width * height,
      priority: surface.priority,
      surface,
      signal: controller.signal,
      run: async (signal, retain) => {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const releasePage = page && !resolvedPaper ? retainPdfPage(page) : undefined;
        let retained = false;
        let actualBackend: RasterBackend | undefined = backend;
        try {
          if (resolvedPaper) {
            const ctx = canvas.getContext('2d');
            if (ctx) renderPaper(ctx, resolvedPaper, { x: paperMargin * density, y: 0, zoom }, density);
          } else if (page && viewport) {
            actualBackend = await drawWithFallback(page, { canvas, viewport, transform: [density, 0, 0, density, 0, 0] }, signal, pdf);
            signal.throwIfAborted();
          }
          canvas.className = resolvedPaper ? 'pdf-virtual-paper' : 'pdf-page-raster';
          const actualMetadata: PreviewBitmapMetadata = { ...metadata, backend: actualBackend };
          retain((evicted) => {
            if (activeRaster.current?.canvas === canvas) activeRaster.current = null;
            if (renderedRaster.current?.canvas === canvas) renderedRaster.current = null;
            previewBitmapCache.delete(docId, pageId, canvas);
            canvas.remove();
            releaseCanvas(canvas);
            releasePage?.();
            if (evicted) {
              setReady(false);
              setRasterEvicted(true);
            }
          });
          retained = true;
          activeRaster.current = { canvas, docId, pageId, metadata: actualMetadata, releasePage };
          previewBitmapCache.set(docId, { canvas, metadata: actualMetadata, borrowed: true, surface });
          host.replaceChildren(canvas);
          renderedRaster.current = page && actualBackend ? { canvas, page, scale: zoom * density, backend: actualBackend } : null;
          setReady(true);
          setError('');
        } finally {
          if (!retained) {
            releaseCanvas(canvas);
            releasePage?.();
          }
        }
      },
    });
    void promise.catch((err) => {
      if (!controller.signal.aborted) {
        console.error('[PdfPageFrame] render failed', { docId, page: pageId, err });
        setError('无法渲染此页');
      }
    });
    return () => controller.abort();
  }, [pdf, docId, sourceSha, pageId, page, zoom, showRaster, rasterEvicted, resolvedPaper, paper, paperConfig, paperMargin, paperWidth, paperHeight, surface, rasterRevision]);

  useEffect(() => {
    drag.current = null;
    setSelection(null);
    if (readOnly) clipTask.current?.abort();
  }, [readOnly, clipMode, linkMode, reboxing, zoom, baseVisible]);

  useEffect(() => {
    if (!reboxing) return;
    const cancel = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      useInkStore.getState().cancelSpatialLinkRebox();
    };
    window.addEventListener('keydown', cancel, true);
    return () => window.removeEventListener('keydown', cancel, true);
  }, [reboxing]);

  const cancelMarginResize = useCallback(() => {
    const resize = marginDrag.current;
    if (!resize) return;
    marginDrag.current = null;
    setMarginHandleSide(null);
    setMarginPreview(null);
    onMarginPreview?.(null);
    if (resize.handle.hasPointerCapture(resize.pointerId)) resize.handle.releasePointerCapture(resize.pointerId);
  }, [onMarginPreview]);

  useEffect(() => {
    if (!resizingMargin) return;
    if (readOnly) {
      cancelMarginResize();
      return;
    }
    const cancel = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !marginDrag.current) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      cancelMarginResize();
    };
    window.addEventListener('keydown', cancel, true);
    return () => window.removeEventListener('keydown', cancel, true);
  }, [cancelMarginResize, readOnly, resizingMargin]);

  useLayoutEffect(() => {
    if (!marginDrag.current) pendingMargin.current = marginPx;
  }, [marginPx]);

  useEffect(() => {
    const handles = [leftMarginHandle.current, rightMarginHandle.current].filter((handle): handle is HTMLDivElement => Boolean(handle));
    if (!handles.length) return;
    let highlightTimer: ReturnType<typeof setTimeout> | undefined;
    const resizeWithDial = (event: Event, input: WheelInput) => {
      const direction = Math.sign(input.deltaY || input.deltaX);
      if (event.defaultPrevented || input.ctrlKey || input.metaKey || !direction || marginDrag.current) return;
      event.preventDefault();
      event.stopPropagation();
      stopFollowingViewport();

      const current = pendingMargin.current;
      const detent = direction > 0
        ? marginDetents.find((value) => value > current)
        : [...marginDetents].reverse().find((value) => value < current);
      const next = input.shiftKey ? clampMarginPx(current + direction * 12) : detent ?? current;
      if (next !== current) {
        pendingMargin.current = next;
        onReadingStateChange({ marginPx: next });
      }
      setDialCoupled(true);
      clearTimeout(highlightTimer);
      highlightTimer = setTimeout(() => setDialCoupled(false), 420);
    };
    const routedWheel = (event: Event) => {
      const { detail } = event as CustomEvent<WheelInput>;
      if (detail) resizeWithDial(event, detail);
    };
    handles.forEach((handle) => handle.addEventListener(ROUTED_WHEEL_EVENT, routedWheel));
    return () => {
      clearTimeout(highlightTimer);
      setDialCoupled(false);
      handles.forEach((handle) => handle.removeEventListener(ROUTED_WHEEL_EVENT, routedWheel));
    };
  }, [isActive, onReadingStateChange, readOnly, resizingMargin]);

  function point(event: PointerEvent<HTMLDivElement>): Point {
    const bounds = event.currentTarget.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(bounds.width, event.clientX - bounds.left)),
      y: Math.max(0, Math.min(bounds.height, event.clientY - bounds.top)),
    };
  }

  function startClip(event: PointerEvent<HTMLDivElement>) {
    if (readOnly || (!ready && !picking) || event.button !== 0 || drag.current || (event.pointerType === 'touch' && (palmRejection || !allowTouch))) return;
    event.preventDefault();
    setClipError(false);
    setActiveTarget(targetId);
    const start = point(event);
    drag.current = { start, lastLocal: start, overlay: event.currentTarget, pointerId: event.pointerId, pointerType: event.pointerType || 'mouse',
      lastClient: { x: event.clientX, y: event.clientY }, holdAnchorClient: { x: event.clientX, y: event.clientY } };
    setSelection(clipBox(start, start));
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function cancelClip(event: PointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (current?.pointerId !== event.pointerId || current.lifted) return;
    clearTimeout(current.holdTimer);
    clearTimeout(current.stageTimer);
    current.stageAbort?.abort();
    if (clipGhostUrl.current) URL.revokeObjectURL(clipGhostUrl.current);
    clipGhostUrl.current = null;
    setClipGhost(null);
    drag.current = null;
    setSelection(null);
  }

  function moveClip(event: PointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    const end = point(event);
    current.lastLocal = end;
    setSelection(clipBox(current.start, end));
    if (current.lifted) {
      current.lastClient = { x: event.clientX, y: event.clientY };
      positionClipGhost(event.clientX, event.clientY);
      return;
    }
    if (picking) return;
    const rect = clipBox(current.start, end);
    if (rect.maxX - rect.minX < 16 || rect.maxY - rect.minY < 16) return;
    const slop = current.pointerType === 'pen' ? 10 : 6;
    const moved = Math.hypot(event.clientX - current.holdAnchorClient.x, event.clientY - current.holdAnchorClient.y) > slop;
    if (moved) {
      current.holdAnchorClient = { x: event.clientX, y: event.clientY };
      clearTimeout(current.holdTimer);
      clearTimeout(current.stageTimer);
      current.holdTimer = undefined;
      current.stageTimer = undefined;
      current.stageAbort?.abort();
      current.staged = undefined;
    }
    current.lastClient = { x: event.clientX, y: event.clientY };
    if (current.holdTimer || current.stageTimer) return;
    const delay = current.pointerType === 'pen' ? 360 : 380;
    const stageDelay = current.pointerType === 'pen' ? 200 : 220;
    current.stageTimer = setTimeout(() => {
      current.stageTimer = undefined;
      const active = drag.current;
      if (active !== current || active.lifted) return;
      const bounds = current.overlay.getBoundingClientRect();
      const pageScaleX = page ? page.getViewport({ scale: 1 }).width / bounds.width : 1 / zoom;
      const pageScaleY = page ? page.getViewport({ scale: 1 }).height / bounds.height : 1 / zoom;
      const region = { minX: current.start.x * pageScaleX, minY: current.start.y * pageScaleY,
        maxX: end.x * pageScaleX, maxY: end.y * pageScaleY };
      const ordered = clipBox({ x: region.minX, y: region.minY }, { x: region.maxX, y: region.maxY });
      const content = useInkStore.getState();
      const pageContent = {
        strokes: content.strokesByTarget[targetId] ?? [], notes: content.notesByTarget[targetId] ?? [],
        images: content.imagesByTarget[targetId] ?? [], clips: content.clipsByTarget[targetId] ?? [],
        docRefs: content.docRefsByTarget?.[targetId] ?? [], pageFrames: content.pageFramesByTarget?.[targetId] ?? [],
      };
      const controller = new AbortController();
      current.stageAbort = controller;
      current.rendered = (async () => {
        const substrate = await captureSubstrateRegion(ordered, controller.signal);
        if (controller.signal.aborted) return null;
        return renderRegionCopyPng(ordered, pageContent, {
          substrate: substrate ?? undefined, includePaperBackground: true,
          layers: selectDocumentLayers(useInkStore.getState(), docId), padding: 0,
        });
      })().catch(() => null);
      current.staged = current.rendered.then(async (blob) => {
        if (!blob || controller.signal.aborted) return null;
        return { blob, staged: await stageSelectionNativeDrag(blob) };
      }).catch(() => null);
    }, stageDelay);
    current.holdTimer = setTimeout(async () => {
      current.holdTimer = undefined;
      const active = drag.current;
      if (active !== current || active.lifted) return;
      const rectNow = clipBox(current.start, current.lastLocal);
      if (rectNow.maxX - rectNow.minX < 16 || rectNow.maxY - rectNow.minY < 16) return;
      active.lifted = true;
      const blob = await active.rendered;
      if (drag.current !== active || !blob) return;
      const x = active.lastClient.x;
      const y = active.lastClient.y;
      const ghostUrl = URL.createObjectURL(blob);
      clipGhostUrl.current = ghostUrl;
      setClipGhost({ url: ghostUrl, x, y });
      requestAnimationFrame(() => {
        positionClipGhost(x, y);
      });
      try { current.overlay.releasePointerCapture(event.pointerId); } catch { /* capture may already be gone */ }
      const payload = await active.staged;
      if (drag.current !== active || !payload) return;
      if (isTauri()) setClipGhost(null);
      const dpr = window.devicePixelRatio || 1;
      const overlayRect = current.overlay.getBoundingClientRect();
      const centerX = overlayRect.left + (rectNow.minX + rectNow.maxX) / 2;
      const centerY = overlayRect.top + (rectNow.minY + rectNow.maxY) / 2;
      void startSelectionNativeDrag({ blob: payload.blob, stagedId: payload.staged?.stagedId,
        pointerType: active.pointerType === 'pen' ? 'pen' : 'mouse',
        originScreenX: (window.screenX + centerX) * dpr, originScreenY: (window.screenY + centerY) * dpr,
        previewWidth: rectNow.maxX - rectNow.minX, previewHeight: rectNow.maxY - rectNow.minY,
        dpr }).finally(() => {
          if (drag.current === active) {
            clearTimeout(active.holdTimer);
            clearTimeout(active.stageTimer);
            active.stageAbort?.abort();
            drag.current = null;
            setSelection(null);
          }
          setClipGhost((ghost) => {
            if (clipGhostUrl.current) URL.revokeObjectURL(clipGhostUrl.current);
            clipGhostUrl.current = null;
            return null;
          });
        });
    }, delay);
  }

  function positionClipGhost(clientX: number, clientY: number): void {
    const ghost = clipGhostRef.current;
    if (!ghost) return;
    const bounds = ghost.getBoundingClientRect();
    const x = Math.max(bounds.width / 2, Math.min(window.innerWidth - bounds.width / 2, clientX));
    const y = Math.max(bounds.height / 2, Math.min(window.innerHeight - bounds.height / 2, clientY));
    ghost.style.transform = `translate3d(${x}px, ${y}px, 0) translate(-50%, -50%)`;
  }

  function finishClip(event: PointerEvent<HTMLDivElement>) {
    if (readOnly || !drag.current || drag.current.pointerId !== event.pointerId) return;
    if (drag.current.lifted) {
      clearTimeout(drag.current.holdTimer);
      clearTimeout(drag.current.stageTimer);
      drag.current.stageAbort?.abort();
      if (clipGhostUrl.current) URL.revokeObjectURL(clipGhostUrl.current);
      clipGhostUrl.current = null;
      drag.current = null;
      setClipGhost(null);
      setSelection(null);
      return;
    }
    const rect = clipBox(drag.current.start, point(event));
    cancelClip(event);
    if (picking) {
      const dragged = rect.maxX - rect.minX >= 5 || rect.maxY - rect.minY >= 5;
      if (reboxing && (rect.maxX - rect.minX < 5 || rect.maxY - rect.minY < 5)) return;
      const pageWidth = frame.contentWidth / zoom;
      const pageHeight = frame.contentHeight / zoom;
      const cx = rect.minX / zoom;
      const cy = rect.minY / zoom;
      const region = dragged
        ? { minX: rect.minX / zoom, minY: rect.minY / zoom, maxX: rect.maxX / zoom, maxY: rect.maxY / zoom }
        : {
          minX: Math.max(0, Math.min(pageWidth - LINK_CLICK_SIZE.width, cx - LINK_CLICK_SIZE.width / 2)),
          minY: Math.max(0, Math.min(pageHeight - LINK_CLICK_SIZE.height, cy - LINK_CLICK_SIZE.height / 2)),
          maxX: 0, maxY: 0,
        };
      if (!dragged) {
        region.maxX = Math.min(pageWidth, region.minX + LINK_CLICK_SIZE.width);
        region.maxY = Math.min(pageHeight, region.minY + LINK_CLICK_SIZE.height);
      }
      if (reboxing && useInkStore.getState().commitSpatialLinkRebox(targetId, region)) notify('已更新关联范围');
      else if (!reboxing) onLinkRegion?.(pageId, pageNumber, region);
      return;
    }
    if (!page || !renderedRaster.current || rect.maxX - rect.minX < 5 || rect.maxY - rect.minY < 5) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const viewport = page.getViewport({ scale: 1 });
    const scaleX = viewport.width / bounds.width;
    const scaleY = viewport.height / bounds.height;
    const sourceRect = {
      minX: rect.minX * scaleX, minY: rect.minY * scaleY, maxX: rect.maxX * scaleX, maxY: rect.maxY * scaleY,
    };
    clipTask.current?.abort();
    const controller = new AbortController();
    clipTask.current = controller;
    void capturePdfRegionToDataUrl(pdf, page, sourceRect, window.devicePixelRatio, controller.signal,
      () => renderedRaster.current?.page === page && renderedRaster.current.backend === rasterBackend(pdf, pageId)
        ? renderedRaster.current : null)
      .then((image) => { if (!controller.signal.aborted) onClip(pageId, sourceRect, image); })
      .catch(() => { if (!controller.signal.aborted) setClipError(true); });
  }

  function startInk(event: PointerEvent<HTMLDivElement>) {
    const frameElement = event.currentTarget.parentElement;
    const { nativeEvent } = event;
    event.stopPropagation();
    activateInk();
    const surface = frameElement?.querySelector<HTMLElement>('.ink-canvas');
    const forwarded = new window.PointerEvent('pointerdown', {
      bubbles: true, cancelable: true, composed: true,
      pointerId: nativeEvent.pointerId, pointerType: nativeEvent.pointerType, isPrimary: nativeEvent.isPrimary,
      button: nativeEvent.button, buttons: nativeEvent.buttons, clientX: nativeEvent.clientX, clientY: nativeEvent.clientY,
      screenX: nativeEvent.screenX, screenY: nativeEvent.screenY, pressure: nativeEvent.pressure, width: nativeEvent.width,
      height: nativeEvent.height, tiltX: nativeEvent.tiltX, tiltY: nativeEvent.tiltY, twist: nativeEvent.twist,
      tangentialPressure: nativeEvent.tangentialPressure, altKey: nativeEvent.altKey, ctrlKey: nativeEvent.ctrlKey,
      metaKey: nativeEvent.metaKey, shiftKey: nativeEvent.shiftKey,
    });
    if (surface && !surface.dispatchEvent(forwarded)) event.preventDefault();
  }

  const updateMarginPreview = useCallback((next: number | null) => {
    setMarginPreview(next);
    onMarginPreview?.(next);
  }, [onMarginPreview]);

  function startMarginResize(event: PointerEvent<HTMLDivElement>, side: 'left' | 'right') {
    if (event.button !== 0 || marginDrag.current) return;
    event.stopPropagation();
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    marginDrag.current = {
      startX: event.clientX,
      startMarginPx: marginPx,
      zoom,
      pointerId: event.pointerId,
      handle: event.currentTarget,
      side,
    };
    setMarginHandleSide(side);
    updateMarginPreview(marginPx);
  }

  function moveMarginResize(event: PointerEvent<HTMLDivElement>) {
    const resize = marginDrag.current;
    if (!resize || resize.pointerId !== event.pointerId) return;
    updateMarginPreview(marginAtPointer(resize, event.clientX));
  }

  function finishMarginResize(event: PointerEvent<HTMLDivElement>) {
    const resize = marginDrag.current;
    if (!resize || resize.pointerId !== event.pointerId) return;
    const next = marginAtPointer(resize, event.clientX);
    cancelMarginResize();
    if (!readOnly && next !== resize.startMarginPx) onReadingStateChange({ marginPx: next });
  }

  function abortMarginResize(event: PointerEvent<HTMLDivElement>) {
    if (marginDrag.current?.pointerId === event.pointerId) cancelMarginResize();
  }

  const contentStyle = { left: margin, width: frame.contentWidth, height: frame.contentHeight };
  const substrateStyle = { ...contentStyle, opacity: base?.opacity ?? 1 };
  const selectionWidth = selection ? selection.maxX - selection.minX : 0;
  const selectionHeight = selection ? selection.maxY - selection.minY : 0;
  const previewOffset = marginPreview === null ? 0 : Math.min(marginPreview * zoom, Math.max(0, frameWidth - 2));
  return (
    <section className="pdf-page-frame" aria-label={`第 ${pageNumber} 页`} aria-current={isActive ? 'page' : undefined}
      data-page={pageNumber} data-active={isActive || undefined} data-pdf-doc-id={docId} data-pdf-page-id={pageId}
      data-zero-margin={margin === 0 || undefined}
      data-pdf-page-width={page ? frame.contentWidth / zoom : undefined} data-pdf-page-height={page ? frame.contentHeight / zoom : undefined}
      style={{ top: frame.top, width: frameWidth, height: frame.contentHeight }}
      onPointerDownCapture={(event) => {
        if (event.target instanceof HTMLElement && event.target.matches('[data-lazy-ink-placeholder], .pdf-margin-resize-handle')) return;
        onActivate(pageNumber);
      }}>
      <div className="pdf-page-label">
        <span aria-hidden="true" style={{ pointerEvents: 'none' }}>
          {isActive && '当前页 · '}P.<span className="pdf-page-label-number">{pageNumber}</span>{paper ? ' · 笔记页' : ''}
        </span>
        {!readOnly && paper && onUpdateVirtualPagePaper && onDeleteVirtualPage && <div className="pdf-page-actions" onPointerDown={(e) => e.stopPropagation()}>
          <Popover
            label="换纸"
            trigger={<><Palette className="h-3 w-3" strokeWidth={1.5} aria-hidden="true" />换纸</>}
            triggerClassName="pdf-page-change-paper"
            align="start">
            <PaperPickerBody paper={resolvedPaper ?? { pattern: paper, tone: 'kokuyo', spacing: 28, opacity: 0.85 }}
              onChange={(patch) => {
                const updated = { ...(resolvedPaper ?? { pattern: paper, tone: 'kokuyo', spacing: 28, opacity: 0.85 }), ...patch };
                onUpdateVirtualPagePaper(pageId, updated);
              }} />
          </Popover>
          <button type="button" aria-label="删除笔记页" title="删除此笔记页"
            onClick={() => onDeleteVirtualPage(pageId)}>
            <Trash2 className="h-3 w-3" strokeWidth={1.5} aria-hidden="true" />删除
          </button>
        </div>}
      </div>
      {(resolvedPaper || paper === undefined) && <div className="pdf-raster-host" ref={rasterHost} style={substrateStyle} hidden={!showRaster} aria-hidden="true" />}
      {margin > 0 && !paper && <>
        <div className="pdf-page-margin-rule" aria-hidden="true"
          style={{ left: margin, height: frame.contentHeight }} />
        <div className="pdf-page-margin-rule" aria-hidden="true"
          style={{ left: margin + frame.contentWidth, height: frame.contentHeight }} />
      </>}
      {!paper && baseVisible && !ready && error && <div role="status" className="pdf-page-status" style={contentStyle}>
        <LiquidSurface tier="control" className="pdf-page-status-pill">{error}</LiquidSurface>
      </div>}
      {!paper && baseVisible && !ready && !error && !rasterEvicted && rasterPriority > PdfRasterPriority.Overscan &&
        <div role="status" className="pdf-page-status" style={contentStyle}>
          <LiquidSurface tier="control" className="pdf-page-status-pill">
            <LoaderCircle className="pdf-spinner" size={15} strokeWidth={1.5} aria-hidden="true" />载入页面
          </LiquidSurface>
        </div>}
      {showInk ? <InkCanvas targetId={targetId} paper={resolvedPaper ?? undefined} darkPaper={resolvedPaper ? isDarkPaper(resolvedPaper) : false} zoom={zoom} finite finiteOrigin={finiteOrigin} onPan={onPan} onZoomChange={onZoomChange} onClipSource={onClipSource} onCaptureSubstrateRegion={captureSubstrateRegion} readOnly={readOnly} collabPage={pageNumber} />
        : <div className="pdf-ink-lazy-placeholder" data-lazy-ink-placeholder="true"
          onPointerEnter={() => setInkMounted(true)} onPointerDown={startInk} />}
      {!readOnly && (isActive || resizingMargin) && <>
        <div ref={rightMarginHandle}
        className={`pdf-margin-resize-handle pdf-margin-resize-handle-right pdf-margin-handle${dialCoupled ? ' is-dial-coupled' : ''}`}
        role="separator" aria-orientation="vertical" aria-label="拖拽调节 PDF 页边距" title="拖拽调节页边距"
        aria-valuemin={0} aria-valuemax={MAX_PDF_MARGIN_PX} aria-valuenow={displayedMarginPx}
        data-wheel-zone="pdf-margin"
        data-dragging={resizingMargin || undefined}
        onPointerDown={(event) => startMarginResize(event, 'right')} onPointerMove={moveMarginResize} onPointerUp={finishMarginResize}
        onPointerCancel={abortMarginResize} onLostPointerCapture={abortMarginResize} />
        <div ref={leftMarginHandle}
        className={`pdf-margin-resize-handle pdf-margin-resize-handle-left pdf-margin-handle${dialCoupled ? ' is-dial-coupled' : ''}`}
        role="separator" aria-orientation="vertical" aria-label="拖拽调节左侧 PDF 页边距" title="拖拽调节左侧页边距"
        aria-valuemin={0} aria-valuemax={MAX_PDF_MARGIN_PX} aria-valuenow={displayedMarginPx}
        data-wheel-zone="pdf-margin"
        data-dragging={resizingMargin || undefined}
        onPointerDown={(event) => startMarginResize(event, 'left')} onPointerMove={moveMarginResize} onPointerUp={finishMarginResize}
        onPointerCancel={abortMarginResize} onLostPointerCapture={abortMarginResize} />
      </>}
      {!readOnly && marginPreview !== null && <LiquidSurface tier="control" bucket="lg-refract-pill-sm"
        className={`pdf-margin-resize-preview pdf-margin-resize-preview-${marginHandleSide ?? 'right'}`} aria-hidden="true"
        style={{ transform: `translateX(${marginHandleSide === 'left' ? previewOffset : -previewOffset}px)` }}>
        {marginPreview}px
      </LiquidSurface>}
      {((!paper && clipMode && !linkMode) || picking) && baseVisible && <div
        className={`pdf-clip-overlay${picking ? ' pdf-link-overlay' : ''}`}
        data-link-pick={picking || undefined}
        style={{ ...contentStyle, touchAction: 'none' }}
        onPointerDown={startClip}
        onPointerMove={moveClip}
        onPointerUp={finishClip}
        onPointerCancel={cancelClip}
        onLostPointerCapture={cancelClip}
      >
        {clipGhost && <div ref={clipGhostRef} className="ink-lift-ghost" aria-hidden="true">
          <img src={clipGhost.url} alt="" draggable={false} onLoad={(event) => {
            const image = event.currentTarget;
            if (image.naturalWidth && image.naturalHeight) image.parentElement?.style.setProperty('aspect-ratio', `${image.naturalWidth} / ${image.naturalHeight}`);
            const current = drag.current;
            positionClipGhost(current?.lastClient.x ?? clipGhost.x, current?.lastClient.y ?? clipGhost.y);
          }} />
        </div>}
        {selection && <>
          <div className={`pdf-clip-selection${picking ? ' pdf-link-selection' : ''}${!picking ? ' lg-control' : ''}`}
            style={{ left: selection.minX, top: selection.minY, width: selectionWidth, height: selectionHeight }} />
          {!picking && (selectionWidth > 0 || selectionHeight > 0) && <LiquidSurface tier="control"
            bucket="lg-refract-pill-sm" className="pdf-clip-size" aria-hidden="true"
            style={{
              left: Math.max(4, Math.min(selection.maxX + 6, frame.contentWidth - 112)),
              top: Math.max(4, Math.min(selection.maxY + 6, frame.contentHeight - 24)),
            }}>
            {Math.round(selectionWidth)} × {Math.round(selectionHeight)} px
          </LiquidSurface>}
        </>}
      </div>}
      {!linkContext && anchors.length > 0 && baseVisible && <div className="pdf-anchor-layer" aria-label={`第 ${pageNumber} 页的摘录锚点`}>
        {anchors.map((anchor, index) => {
          const { clip } = anchor;
          const rect = clip.sourceRect;
          const badge = badges[index];
          const hovered = hoveredAnchor === clip.id;
          const destination = anchor.destination === 'page' ? '随页笔记' : '全局画布';
          const label = `跳到${destination}中的摘录`;
          return <div key={clip.id}>
            <div aria-hidden="true" className={`pdf-anchor-rect pointer-events-none absolute rounded-[3px] border transition-colors ${hovered
              ? 'border-[var(--accent)] bg-[var(--accent-soft)]' : 'border-[var(--accent-ring)] border-dashed'}`}
              style={{ left: margin + rect.minX * zoom, top: rect.minY * zoom, width: (rect.maxX - rect.minX) * zoom, height: (rect.maxY - rect.minY) * zoom }} />
            <button type="button" className="pdf-anchor-badge group/anchor ink-glass absolute flex h-5 items-center gap-0.5 rounded-full border border-[var(--accent-ring)] px-1.5 text-[var(--accent)] transition-all hover:border-[var(--accent)] hover:bg-[var(--accent-soft)]"
              style={{ left: badge.left, top: badge.top, boxShadow: 'var(--ink-shadow-sm)' }} aria-label={label} title={label}
              data-clip-id={clip.id}
              onPointerDown={(event) => event.stopPropagation()}
              onPointerEnter={() => setHoveredAnchor(clip.id)} onPointerLeave={() => setHoveredAnchor(null)}
              onFocus={() => setHoveredAnchor(clip.id)} onBlur={() => setHoveredAnchor(null)}
              onClick={(event) => { event.stopPropagation(); onAnchor?.(anchor); }}>
              <Link2 className="h-3 w-3 shrink-0" strokeWidth={1.5} aria-hidden="true" />
              <span role="tooltip" className={`pdf-anchor-tip ink-glass pointer-events-none absolute top-full mt-1.5 flex items-center gap-2 rounded-[8px] border border-[var(--ink-border)] p-1.5 text-[11px] whitespace-nowrap text-[var(--ink-text-primary)] opacity-0 transition-opacity group-hover/anchor:opacity-100 group-focus-visible/anchor:opacity-100 ${badge.side === 'right' ? 'left-0' : 'right-0'}`}
                style={{ boxShadow: 'var(--ink-shadow-md)' }}>
                <ClipAnchorPreview clip={clip} />
                <span className="grid gap-0.5 text-left">
                  <span className="font-medium">{destination}</span>
                </span>
              </span>
            </button>
          </div>;
        })}
      </div>}
      {pulse !== null && pulseRect && <div key={`rect-${pulse}`} aria-hidden="true"
        className="pdf-rect-pulse animate-jump-highlight pointer-events-none absolute rounded-[4px] border-2 border-[var(--accent)] bg-[var(--accent-soft)]"
        style={{ left: margin + pulseRect.minX * zoom - 3, top: pulseRect.minY * zoom - 3,
          width: (pulseRect.maxX - pulseRect.minX) * zoom + 6, height: (pulseRect.maxY - pulseRect.minY) * zoom + 6 }} />}
      {pulse !== null && <div className="pdf-page-pulse" key={pulse} aria-hidden="true" onAnimationEnd={() => onPulseEnd(pulse)} />}
      {clipError && <div className="pdf-clip-error" role="alert">摘录失败，请重试</div>}
    </section>
  );
});
