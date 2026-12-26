import { BookOpen, LoaderCircle } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { InkCanvas } from '../canvas/InkCanvas';
import { useCanvasInteraction } from '../canvas/canvasInteraction';
import { documentViewport, pauseFollowingViewport, publishRoomViewport, useDocumentFollow } from '../canvas/collabViewport';
import { useScrollPan } from '../canvas/useScrollPan';
import { computeWheelZoomScale, normalizeWheelDelta } from '../canvas/wheelRouter';
import { CompanionScratchpad, ScratchpadExpandTab } from '../components/CompanionScratchpad';
import { createScratchpadCameraMemory } from '../components/scratchpadCamera';
import { useSpatialLinkContext } from '../components/spatialLinkContext';
import { convertDocx, DOCX_PAGE_HEIGHT, DOCX_PAGE_WIDTH, type ConvertedDocx } from '../engine/docxConverter';
import type { PdfSource } from '../pdf/PdfWorkspace';
import { effectiveMarginPx } from '../pdf/margin';
import { createReadingPositionWriter, readingFocusPosition, readingOffsetRatio, restoreReadingScrollTop } from '../pdf/readingPosition';
import { pageRenderWindow } from '../pdf/pageRenderWindow';
import { registerLiveViewportCapturer, useCollabStore } from '../store/collabStore';
import { selectDocumentLayers, useInkStore } from '../store/useInkStore';
import type { CanvasTargetId, ReadingState } from '../types/ink';
import { ClipModeBanner } from '../components/DocumentClip';
import { DocxClipOverlay } from './DocxClipOverlay';
import { LiquidSurface } from '../ui/glass';
import '../pdf/pdfWorkspace.css';
import './docxWorkspace.css';

type DocxSource = PdfSource & { bytes: Uint8Array };

interface DocxWorkspaceProps {
  source: DocxSource | null;
  readOnly?: boolean;
  paneId?: string;
  embeddedInMultiPane?: boolean;
  isFocusedPane?: boolean;
  zoom: number;
  setZoom: (zoom: number) => void;
  registerFit: (fit: (() => void) | null) => void;
  readingState?: ReadingState;
  onReadingStateChange?: (patch: Partial<ReadingState>) => void;
  onPageCount?: (count: number) => void;
  onPageChange?: (page: number) => void;
  onClipSource?: (docId: string, page: number) => void;
  resolveClipTarget?: (docId: string, page: number) => CanvasTargetId;
}

const pageGap = 42;
const sideInset = 20;
const clampZoom = (value: number) => Math.min(5, Math.max(0.1, value));
const cache = new Map<string, Promise<ConvertedDocx>>();

function readDocument(source: DocxSource): Promise<ConvertedDocx> {
  const key = source.sha256;
  if (!key) return convertDocx(source.bytes);
  const existing = cache.get(key);
  if (existing) {
    cache.delete(key);
    cache.set(key, existing);
    return existing;
  }
  const converted = convertDocx(source.bytes).catch((error: unknown) => {
    if (cache.get(key) === converted) cache.delete(key);
    throw error;
  });
  cache.set(key, converted);
  if (cache.size > 4) cache.delete(cache.keys().next().value!);
  return converted;
}

export function DocxWorkspace({ source, isFocusedPane = true, ...props }: DocxWorkspaceProps) {
  const [load, setLoad] = useState<{ source: DocxSource; document?: ConvertedDocx; error?: boolean } | null>(null);
  useEffect(() => {
    if (!source) return;
    let active = true;
    void readDocument(source).then((document) => {
      if (active) setLoad({ source, document });
    }).catch(() => {
      if (active) setLoad({ source, error: true });
    });
    return () => { active = false; };
  }, [source]);

  useEffect(() => {
    if (!source || !isFocusedPane) return;
    const state = useInkStore.getState();
    if (state.activePdfDocId !== source.id) state.setActivePdf(source.name, source.id);
  }, [source, isFocusedPane]);

  const current = load?.source === source ? load : null;
  if (source && current?.document) {
    return <DocxDocumentViewport key={source.id} source={source} document={current.document} isFocusedPane={isFocusedPane} {...props} />;
  }
  return <div className="pdf-empty">
    {source && !current?.error
      ? <div className="pdf-empty-mark" role="status" aria-label="正在打开 DOCX"><LoaderCircle className="pdf-spinner" size={23} strokeWidth={1.5} /></div>
      : <div className="pdf-empty-body">
        <div className="pdf-empty-mark"><BookOpen size={23} strokeWidth={1.5} aria-hidden="true" /></div>
        <h1>DOCX 精读</h1>
        <p role={current?.error ? 'alert' : undefined}>
          {current?.error ? '无法打开 DOCX，请重新选择文件。' : '打开 DOCX 以开始阅读。'}
        </p>
      </div>}
  </div>;
}

function DocxDocumentViewport({ source, document, zoom, setZoom, registerFit, readingState, onReadingStateChange,
  onPageCount, onPageChange, onClipSource, resolveClipTarget, readOnly = false, paneId, embeddedInMultiPane = false, isFocusedPane = true }:
  Omit<DocxWorkspaceProps, 'source'> & { source: DocxSource; document: ConvertedDocx }) {
  const marginPx = useInkStore((state) => effectiveMarginPx(readingState, state.pdfMarginPx));
  const wheelZoomSensitivity = useInkStore((state) => state.workspaceSettings.wheelZoomSensitivity);
  const scratchpadOpen = useInkStore((state) => !embeddedInMultiPane && state.scratchpadOpen);
  const jump = useInkStore(({ pdfJumpRequest: request }) => {
    if (!request || (request.paneId && request.paneId !== paneId)) return null;
    return (request.docId ? request.docId === source.id : isFocusedPane) ? request : null;
  });
  const base = useInkStore((state) => selectDocumentLayers(state, source.id).find((layer) => layer.id === 'base'));
  const baseVisible = base?.visible ?? true;
  const baseOpacity = base?.opacity ?? 1;
  const { activeTarget, setActiveTarget, isWriting } = useCanvasInteraction();
  const active = useRef(activeTarget);
  active.current = activeTarget;
  const callbacks = useRef({ onPageCount, onReadingStateChange, onPageChange });
  callbacks.current = { onPageCount, onReadingStateChange, onPageChange };
  const readingWriter = useRef<ReturnType<typeof createReadingPositionWriter> | null>(null);
  if (!readingWriter.current) readingWriter.current = createReadingPositionWriter((patch) => callbacks.current.onReadingStateChange?.(patch));
  const workspaceId = useSpatialLinkContext()?.workspaceId;
  const clipMode = useInkStore((state) => !readOnly && state.clipMode);
  const linking = useInkStore((state) => !readOnly && Boolean(workspaceId && state.linkingDraft?.workspaceId === workspaceId));
  const reboxing = useInkStore((state) => !readOnly && state.reboxingLink?.targetId);
  const targetPrefix = `docx-page:${source.id}:`;
  const roomConnected = useCollabStore((state) => state.workspaceId === workspaceId && state.connectionStatus === 'connected');
  const follow = useCollabStore((state) => state.workspaceId === workspaceId &&
    state.followedViewport?.activeTargetId.startsWith(targetPrefix) ? state.followedViewport : null);
  const workspace = useRef<HTMLDivElement>(null);
  const pane = useRef<HTMLDivElement>(null);
  const isPanning = useRef(false);
  const [cameraMemory] = useState(createScratchpadCameraMemory);
  const publishedScroll = useRef<Pick<ReadingState, 'page' | 'scrollY' | 'cameraX' | 'offsetRatio'> | undefined>(undefined);
  const [visible, setVisible] = useState({ top: 0, left: 0, height: 0, page: readingState?.page ?? 1 });
  const initialJump = useRef(jump?.nonce);
  const initialPosition = useRef(readingState);
  const restored = useRef(false);
  const anchor = useRef<{ x: number; y: number } | null>(null);
  const pendingFrame = useRef(0);
  const count = document.pages.length;
  const view = useMemo(() => {
    const width = (DOCX_PAGE_WIDTH + marginPx * 2) * zoom;
    const height = (DOCX_PAGE_HEIGHT + marginPx) * zoom;
    const step = height + pageGap;
    return { width, height, step, zoom, margin: marginPx * zoom };
  }, [marginPx, zoom]);
  const rendered = useRef(view);

  const updateScroll = useCallback((forcePage?: number) => {
    const element = pane.current;
    if (!element) return;
    const top = element.scrollTop;
    const height = element.clientHeight;
    const detected = Math.floor((top + Math.min(height / 3, 180) - pageGap / 2) / rendered.current.step) + 1;
    const page = forcePage ?? Math.max(1, Math.min(count, detected));
    const left = element.scrollLeft;
    setVisible((previous) => previous.top === top && previous.left === left && previous.height === height && previous.page === page
      ? previous : { top, left, height, page });
    if (isPanning.current) return;
    const state = useInkStore.getState();
    if (isFocusedPane) {
      if (state.pdfCurrentPage !== page) state.setPdfCurrentPage(page);
      if (embeddedInMultiPane || !state.scratchpadOpen || !active.current.startsWith('pdf-scratch')) setActiveTarget(`docx-page:${source.id}:${page}`);
    }
    const frameTop = pageGap + (page - 1) * rendered.current.step;
    const position = { page, offsetRatio: readingOffsetRatio(top, { top: frameTop, height: rendered.current.height }),
      scrollY: top, cameraX: left, cameraY: top - frameTop };
    const previous = publishedScroll.current;
    if (previous?.page !== page) callbacks.current.onPageChange?.(page);
    if (previous?.page === position.page && previous.scrollY === position.scrollY && previous.cameraX === position.cameraX &&
      previous.offsetRatio === position.offsetRatio) return;
    publishedScroll.current = position;
    if (!useCollabStore.getState().followingClientId) {
      readingWriter.current?.schedule(position);
    }
  }, [count, embeddedInMultiPane, isFocusedPane, setActiveTarget, source.id]);

  const scheduleUpdate = useCallback(() => {
    if (pendingFrame.current) return;
    pendingFrame.current = requestAnimationFrame(() => {
      pendingFrame.current = 0;
      updateScroll();
    });
  }, [updateScroll]);

  const scrollPan = useScrollPan(pane, isPanning, {
    documentId: source.id,
    onStart: () => {
      pauseFollowingViewport();
      anchor.current = null;
      publishedScroll.current = undefined;
    },
    onMove: scheduleUpdate,
    onEnd: () => {
      cancelAnimationFrame(pendingFrame.current);
      pendingFrame.current = 0;
      updateScroll();
    },
  });

  useLayoutEffect(() => {
    const state = useInkStore.getState();
    if (isFocusedPane) state.setPdfPageCount(count);
    callbacks.current.onPageCount?.(count);
  }, [count, isFocusedPane]);

  useLayoutEffect(() => {
    const element = pane.current;
    if (!element) return;
    const old = rendered.current;
    rendered.current = view;
    if (isPanning.current) { updateScroll(); return; }
    if (!restored.current) {
      restored.current = true;
      if (initialJump.current !== undefined) return;
      const saved = initialPosition.current;
      if (saved) {
        const page = Math.max(1, Math.min(count, saved.page));
        const frameTop = pageGap + (page - 1) * view.step;
        element.scrollTop = saved.offsetRatio === undefined || (saved.offsetRatio === 0 && saved.cameraY === 0) ? saved.scrollY : restoreReadingScrollTop(saved,
          { top: frameTop, height: view.height });
        element.scrollLeft = saved.cameraX;
        updateScroll(page);
        return;
      }
    } else if (old !== view && !follow) {
      const mouseX = anchor.current?.x ?? element.clientWidth / 2;
      const mouseY = anchor.current?.y ?? Math.min(140, element.clientHeight / 2);
      anchor.current = null;
      const oldY = element.scrollTop + mouseY;
      const index = Math.max(0, Math.min(count - 1, Math.floor((oldY - pageGap / 2) / old.step)));
      const oldContentWidth = Math.max(element.clientWidth, old.width + sideInset * 2);
      const x = (element.scrollLeft + mouseX - (oldContentWidth - old.width) / 2 - old.margin) / old.zoom;
      const y = (oldY - pageGap - index * old.step) / old.zoom;
      const contentWidth = Math.max(element.clientWidth, view.width + sideInset * 2);
      element.scrollTop = Math.max(0, pageGap + index * view.step + y * zoom - mouseY);
      element.scrollLeft = Math.max(0, (contentWidth - view.width) / 2 + view.margin + x * zoom - mouseX);
    }
    updateScroll();
  }, [count, updateScroll, view, zoom]);

  const followedPage = follow && Math.max(1, Math.min(count, follow.page ?? Number(follow.activeTargetId.slice(targetPrefix.length))));
  const followedFrame = followedPage ? { top: pageGap + (followedPage - 1) * view.step, height: view.height, width: view.width } : undefined;
  const docxContentWidth = Math.max(pane.current?.clientWidth ?? 0, view.width + sideInset * 2);
  const checkManualScroll = useDocumentFollow(follow, pane, followedFrame, visible.height, zoom, setZoom, isWriting,
    pane.current?.clientWidth ?? 0, docxContentWidth);

  useEffect(() => {
    const element = pane.current;
    if (!element || !isFocusedPane || !roomConnected || follow || element.clientWidth <= 0 || visible.height <= 0) return;
    const { top, left, height } = visible;
    const page = Math.max(1, Math.min(count, Math.floor((top + height / 2 - pageGap / 2) / view.step) + 1));
    const frame = { top: pageGap + (page - 1) * view.step, height: view.height, width: view.width };
    publishRoomViewport(workspaceId, `docx-page:${source.id}:${page}`, {
      paneId,
      ...documentViewport(left, top, element.clientWidth, height, zoom,
        frame, Math.max(element.clientWidth, view.width + sideInset * 2)),
    }, page);
  }, [count, follow, isFocusedPane, paneId, roomConnected, source.id, view.height, view.step, view.width, visible, workspaceId, zoom]);

  useEffect(() => {
    if (!workspaceId) return;
    return registerLiveViewportCapturer(() => {
      const element = pane.current;
      const room = useCollabStore.getState();
      if (!element || !isFocusedPane || room.workspaceId !== workspaceId || element.clientWidth <= 0 || element.clientHeight <= 0) return null;
      const top = element.scrollTop;
      const left = element.scrollLeft;
      const height = element.clientHeight;
      const page = Math.max(1, Math.min(count, Math.floor((top + height / 2 - pageGap / 2) / view.step) + 1));
      const frame = { top: pageGap + (page - 1) * view.step, height: view.height, width: view.width };
      return {
        activeTargetId: `docx-page:${source.id}:${page}`,
        page,
        viewport: {
          paneId,
          ...documentViewport(left, top, element.clientWidth, height, zoom,
            frame, Math.max(element.clientWidth, view.width + sideInset * 2)),
        },
      };
    });
  }, [count, isFocusedPane, paneId, source.id, view.height, view.step, view.width, workspaceId, zoom]);

  useLayoutEffect(() => {
    const element = pane.current;
    if (!element || !jump) return;
    pauseFollowingViewport();
    if (isPanning.current) {
      useInkStore.getState().clearPdfJumpRequest(jump.nonce);
      return;
    }
    const page = Math.max(1, Math.min(count, jump.page));
    const current = rendered.current;
    const top = pageGap + current.step * (page - 1);
    const position = jump.bbox ? readingFocusPosition(jump.bbox, { top, width: current.width }, element,
      current.width + sideInset * 2, current.margin, current.zoom) : { top: top - pageGap / 2, left: element.scrollLeft };
    if (initialJump.current !== jump.nonce && jump.bbox && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      element.scrollTo({ ...position, behavior: 'smooth' });
    } else {
      element.scrollLeft = position.left;
      element.scrollTop = position.top;
    }
    useInkStore.getState().clearPdfJumpRequest(jump.nonce);
    updateScroll(page);
  }, [count, jump, updateScroll]);

  useLayoutEffect(() => {
    const element = pane.current;
    if (!element) return;
    const flushReading = () => {
      if (pendingFrame.current) {
        cancelAnimationFrame(pendingFrame.current);
        pendingFrame.current = 0;
        updateScroll();
      }
      readingWriter.current?.flush();
    };
    window.addEventListener('blur', flushReading);
    window.addEventListener('pagehide', flushReading);
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleUpdate) : null;
    observer?.observe(element);
    function wheel(event: WheelEvent) {
      if (event.defaultPrevented) return;
      pauseFollowingViewport();
      if (!(event.ctrlKey || event.metaKey) || !element) return;
      event.preventDefault();
      if (isPanning.current) return;
      const bounds = element.getBoundingClientRect();
      anchor.current = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
      const delta = normalizeWheelDelta(event.deltaY, event.deltaMode, element.clientHeight || undefined);
      setZoom(clampZoom(rendered.current.zoom * computeWheelZoomScale(delta, wheelZoomSensitivity)));
    }
    element.addEventListener('wheel', wheel, { passive: false });
    return () => {
      window.removeEventListener('blur', flushReading);
      window.removeEventListener('pagehide', flushReading);
      flushReading();
      element.removeEventListener('wheel', wheel);
      observer?.disconnect();
      cancelAnimationFrame(pendingFrame.current);
      pendingFrame.current = 0;
    };
  }, [scheduleUpdate, setZoom, updateScroll, wheelZoomSensitivity]);

  useEffect(() => {
    registerFit(() => {
      pauseFollowingViewport();
      const element = pane.current;
      if (element) setZoom(clampZoom((element.clientWidth - sideInset * 2) / (DOCX_PAGE_WIDTH + 2 * marginPx)));
    });
    return () => registerFit(null);
  }, [marginPx, registerFit, setZoom]);

  const pan = useCallback((dx: number, dy: number) => {
    if (!pane.current) return;
    pauseFollowingViewport();
    pane.current.scrollLeft -= dx;
    pane.current.scrollTop -= dy;
  }, []);

  function followClip(docId: string, page: number) {
    if (docId === source.id) useInkStore.getState().requestPdfJump(page, undefined, source.id);
    else onClipSource?.(docId, page);
  }

  const renderWindow = pageRenderWindow(Math.floor(visible.top / view.step),
    Math.floor((visible.top + visible.height) / view.step), count);
  const { first, last } = renderWindow;
  return <div className="pdf-workspace docx-workspace" ref={workspace} data-embedded={embeddedInMultiPane || undefined}>
    {clipMode && <ClipModeBanner />}
    <div className="pdf-scroll-stage">
      <div className="pdf-scroll docx-viewport" ref={pane} onScroll={() => { checkManualScroll(); scheduleUpdate(); }} {...scrollPan} aria-label="DOCX 阅读区" tabIndex={0}
        onKeyDown={(event) => {
          if (event.target === event.currentTarget && ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'PageDown', 'PageUp', 'Home', 'End', ' '].includes(event.key)) pauseFollowingViewport();
        }}>
        <div className="pdf-pages" style={{ width: view.width + 2 * sideInset, height: count * view.step + pageGap / 2 }}>
          {document.pages.slice(first, last + 1).map((html, offset) => {
            const index = first + offset;
            const page = index + 1;
            return <section key={page} className="pdf-page-frame" id={`page-${page}`} aria-label={`第 ${page} 页`} data-page={page}
              style={{ top: pageGap + index * view.step, width: view.width, height: view.height }}
              onPointerDownCapture={() => updateScroll(page)}>
              <div className="pdf-page-label" aria-hidden="true">P.{page}</div>
              {baseVisible && <div className="docx-page-content docx-page-layout"
                style={{ left: view.margin, height: DOCX_PAGE_HEIGHT, opacity: baseOpacity, transform: `scale(${zoom})` }} dangerouslySetInnerHTML={{ __html: html }} />}
              <InkCanvas targetId={`docx-page:${source.id}:${page}`} finite finiteOrigin={{ x: view.margin, y: 0 }}
                zoom={zoom} onZoomChange={setZoom} onPan={pan} onClipSource={followClip} readOnly={readOnly} collabPage={page} />
              {baseVisible && (clipMode || linking || reboxing === `docx-page:${source.id}:${page}`) &&
                <DocxClipOverlay docId={source.id} title={source.name} page={page} html={html} margin={view.margin} zoom={zoom}
                  resolveClipTarget={resolveClipTarget} onOpenNotes={embeddedInMultiPane ? undefined : () => {
                    useInkStore.getState().setScratchpadOpen(true);
                    onReadingStateChange?.({ scratchpadOpen: true });
                  }} />}
            </section>;
          })}
        </div>
      </div>
      {count > 0 && <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="docx-reading-status">
        <span>第 {visible.page} / {count} 页</span>
        <span className="docx-reading-zoom">{Math.round(zoom * 100)}%</span>
      </LiquidSurface>}
    </div>
    {!embeddedInMultiPane && !scratchpadOpen && count > 0 && <ScratchpadExpandTab onOpen={() => {
      useInkStore.getState().setScratchpadOpen(true);
      onReadingStateChange?.({ scratchpadOpen: true });
    }} />}
    {scratchpadOpen && <CompanionScratchpad docId={source.id} documentTitle={source.name} documentKind="docx" workspaceRef={workspace} onClipSource={followClip} readOnly={readOnly}
      cameraMemory={cameraMemory} pageId={visible.page} readingPageNumber={visible.page}
      splitRatio={readingState?.scratchpadSplitRatio} onSplitRatioChange={(scratchpadSplitRatio) => onReadingStateChange?.({ scratchpadSplitRatio })}
      pageScratchpadCameras={readingState?.pageScratchpadCameras}
      onCameraChange={onReadingStateChange}
      onClose={() => onReadingStateChange?.({ scratchpadOpen: false })} />}
  </div>;
}
