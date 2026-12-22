import { ArrowUpRight, LoaderCircle } from 'lucide-react';
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { objectCorners } from '../canvas/geometry';
import { useSpatialLinkContext } from '../components/spatialLinkContext';
import { computePointsBBox } from '../engine/spatialIndex';
import { openDocumentReference } from '../store/spatialLinkNavigation';
import { useInkStore } from '../store/useInkStore';
import { documentIdForTarget } from '../services/syncService';
import type { CanvasPageFrame, InkDocument, SpatialLink } from '../types/ink';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { releaseCanvas } from './pdfClipCapture';
import { listPdfPages } from './pdfPageOrder';
import { retainPdfPage } from './pdfPageLifetime';
import { drawWithFallback, rasterBackend, type RasterBackend } from './pdfRasterBackend';
import { MAX_PDF_RASTER_EDGE, pdfRasterPool, PdfRasterPriority, pdfRasterSize } from './pdfRasterPool';
import { subscribePageFrameSource, type FrameSourceState } from './pageFrameSource';
import { pageFrameBitmapKey, previewBitmapCache, type PreviewBitmapMetadata } from './previewBitmapCache';
import './pageFrameCard.css';

interface PageFrameCardProps {
  frame: CanvasPageFrame;
  zoom: number;
  rasterPriority: PdfRasterPriority;
  selected?: boolean;
  snapshotSource?: InkDocument;
}

interface PageFrameRasterProps extends Pick<PageFrameCardProps, 'frame' | 'zoom' | 'rasterPriority'> {
  sha256: string;
  workspaceId: string;
  name: string;
}

function PageFrameStatus({ error }: { error?: string }) {
  return <div className="page-frame-card-status" role="status">
    {error || <LoaderCircle className="animate-spin" size={19} strokeWidth={1.5} aria-label="载入页面" />}
  </div>;
}

function PageFrameRaster({ frame: { docId, page, w, h }, zoom, rasterPriority, sha256, workspaceId, name }: PageFrameRasterProps) {
  const [source, setSource] = useState<FrameSourceState>({});
  useEffect(() => subscribePageFrameSource({ docId, sha256, workspaceId, name }, setSource), [docId, sha256, workspaceId, name]);
  const { pdf, error: sourceError } = source;
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string>();
  const [evicted, setEvicted] = useState(false);
  const [revision, retry] = useState(0);
  const host = useRef<HTMLDivElement>(null);
  const surface = useRef({ priority: rasterPriority }).current;
  const dpr = window.devicePixelRatio;

  useLayoutEffect(() => {
    setReady(false);
    return () => pdfRasterPool.release(surface);
  }, [pdf, surface]);

  useLayoutEffect(() => {
    pdfRasterPool.setPriority(surface, rasterPriority);
    if (evicted && rasterPriority > PdfRasterPriority.Overscan) {
      setEvicted(false);
      retry((current) => current + 1);
    }
  }, [evicted, rasterPriority, surface]);

  useLayoutEffect(() => {
    const node = host.current;
    if (!pdf || !node) return;
    const controller = new AbortController();
    const { signal } = controller;
    const cacheId = pageFrameBitmapKey(docId);
    setError(undefined);
    let errorMessage = '无法打开此页';
    void (async () => {
      const pdfPage = await pdf.getPage(page);
      const releasePage = retainPdfPage(pdfPage);
      try {
        signal.throwIfAborted();
        errorMessage = '无法渲染此页';
        const base = pdfPage.getViewport({ scale: 1 });
        const edge = Math.max(base.width, base.height);
        const scale = Math.max(1 / edge, Math.min(w / base.width * zoom, h / base.height * zoom, MAX_PDF_RASTER_EDGE / edge));
        const viewport = pdfPage.getViewport({ scale });
        const { width, height, density } = pdfRasterSize(viewport.width, viewport.height, dpr);
        const metadata: PreviewBitmapMetadata = { page, zoom: scale * density, sourceSha: sha256, revision: `${width}x${height}`, backend: rasterBackend(pdf, page) as RasterBackend };
        await pdfRasterPool.schedule({ pixels: width * height, priority: surface.priority, surface, signal,
          run: async (renderSignal, retain) => {
            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            let retained = false;
            try {
              const cached = previewBitmapCache.get(cacheId, page, metadata);
              const context = cached && canvas.getContext('2d');
              if (cached && context) context.drawImage(cached.canvas, 0, 0);
              else metadata.backend = await drawWithFallback(pdfPage, { canvas, viewport, transform: [density, 0, 0, density, 0, 0] }, renderSignal, pdf);
              retain((wasEvicted) => {
                previewBitmapCache.delete(cacheId, page, canvas);
                canvas.remove();
                releaseCanvas(canvas);
                if (wasEvicted) {
                  setReady(false);
                  setEvicted(true);
                }
              });
              retained = true;
              previewBitmapCache.set(cacheId, { canvas, metadata, borrowed: true });
              node.replaceChildren(canvas);
              setReady(true);
              setEvicted(false);
            } finally {
              if (!retained) releaseCanvas(canvas);
            }
          },
        }).promise;
      } finally {
        releasePage();
      }
    })().catch((err) => {
      if (!signal.aborted) {
        console.error('[PageFrameCard] render failed', { docId, page, err });
        setError(errorMessage);
      }
    });
    return () => controller.abort();
  }, [docId, dpr, h, page, pdf, revision, sha256, surface, w, zoom]);

  return <>
    <div className="page-frame-card-raster" ref={host} aria-hidden="true" />
    {(sourceError || error) && !ready && <PageFrameStatus error={sourceError ?? error} />}
    {!ready && !sourceError && !error && !evicted && rasterPriority > PdfRasterPriority.Overscan && <PageFrameStatus />}
  </>;
}

/** Mounted by the canvas only while the page frame intersects its render window. */
export const PageFrameCard = memo(function PageFrameCard({ frame, zoom, rasterPriority, selected, snapshotSource }: PageFrameCardProps) {
  const liveSource = useInkStore((state) => state.documents.find((document) => document.id === frame.docId));
  const [jumpError, setJumpError] = useState(false);
  const source = snapshotSource ?? liveSource;
  const linkContext = useSpatialLinkContext();
  const workspaceId = linkContext?.workspaceId ?? source?.parentWorkspaceId ?? frame.docId;
  const sha256 = source?.kind === 'pdf' && source.trashedAt === null ? source.sourceSha256 : undefined;
  const title = source?.title ?? 'PDF';
  const canJump = liveSource?.kind === 'pdf' && liveSource.trashedAt === null;
  const jumpLabel = `打开 ${title} 第 ${frame.page} 页`;

  async function jumpToSource(button: HTMLButtonElement) {
    if (!canJump) return;
    setJumpError(false);
    const ownerDocId = documentIdForTarget(frame.targetId);
    if (linkContext?.resources.some(({ kind, docId, id }) => kind === 'pdf' && (docId ?? id) === frame.docId)) {
      const link: SpatialLink = {
        id: frame.id, workspaceId: linkContext.workspaceId, kind: 'link', createdAt: frame.createdAt,
        from: {
          docId: ownerDocId, targetId: frame.targetId, kind: 'canvas-selection',
          bbox: computePointsBBox(objectCorners(frame)), elementIds: [frame.id],
        },
        to: {
          docId: frame.docId, targetId: `pdf-page:${frame.docId}:${frame.page}`, kind: 'pdf-region',
          bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 }, pageNumber: frame.page,
        },
      };
      linkContext.jumpToLink(link, link.to, frame.targetId);
      return;
    }
    try {
      const paneId = button.closest<HTMLElement>('[data-pane-id]')?.dataset.paneId;
      if (liveSource.hiddenPages?.includes(frame.page)) { setJumpError(true); return; }
      const pageIndex = listPdfPages(liveSource.pageCount, liveSource.virtualPages, liveSource.hiddenPages).findIndex(({ id }) => id === frame.page);
      const pageNumber = pageIndex >= 0 ? pageIndex + 1 : frame.page;
      const opened = await openDocumentReference(frame.docId, linkContext?.workspaceId ?? ownerDocId, paneId);
      if (opened) useInkStore.getState().requestPdfJump(pageNumber, undefined, frame.docId);
      else setJumpError(true);
    } catch {
      setJumpError(true);
    }
  }

  return <div className="ink-object page-frame-card" data-page-frame-id={frame.id} data-selected={selected || undefined}
    aria-label={`${title} · 第 ${frame.page} 页`}
    style={{ left: frame.x, top: frame.y, width: frame.w, height: frame.h, transform: `rotate(${frame.rotation ?? 0}rad)` }}>
    {sha256 && source ? <PageFrameRaster key={JSON.stringify([frame.docId, frame.page, workspaceId, sha256])}
      frame={frame} zoom={zoom} rasterPriority={rasterPriority} sha256={sha256} name={source.title} workspaceId={workspaceId} />
      : <PageFrameStatus error="找不到 PDF 源文件" />}
    <LiquidSurface tier="control" className="page-frame-card-source">
      <span className="page-frame-card-source-title">{title}</span>
      {canJump ? <button type="button" className="page-frame-card-jump" title={jumpLabel} aria-label={jumpLabel}
        onPointerDown={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()}
        onClick={(event) => void jumpToSource(event.currentTarget)}>
        <span>第 {frame.page} 页</span><ArrowUpRight size={14} strokeWidth={1.5} aria-hidden="true" />
      </button> : <span className="page-frame-card-source-page">第 {frame.page} 页</span>}
      {jumpError && <span className="page-frame-card-jump-error" role="status">无法打开来源 PDF</span>}
    </LiquidSurface>
  </div>;
});
