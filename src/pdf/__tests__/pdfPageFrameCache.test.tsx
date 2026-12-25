// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { PdfPageFrame } from '../PdfPageFrame';
import { MAX_PDF_POOL_PIXELS, MAX_PDF_RASTER_PIXELS, pdfRasterPool, PdfRasterPriority } from '../pdfRasterPool';
import { previewBitmapCache } from '../previewBitmapCache';

vi.mock('../../canvas/InkCanvas', () => ({
  InkCanvas: ({ targetId }: { targetId: string }) => <div className="ink-canvas" data-target-id={targetId} />,
}));

const noop = () => undefined;

function createPdf(numPages: number, pageWidth = 800, pageHeight = 400) {
  const getViewport = vi.fn(({ scale }: { scale: number }) => ({ width: pageWidth * scale, height: pageHeight * scale }));
  const render = vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() }));
  const cleanup = vi.fn();
  const pdf = { numPages, getPage: async () => ({ getViewport, render, cleanup }) } as unknown as PDFDocumentProxy;
  return { pdf, getViewport, render, cleanup };
}

function pageFrameElement(pdf: PDFDocumentProxy, docId: string, pageId: number, options?: {
  zoom?: number;
  width?: number;
  height?: number;
  rasterPriority?: PdfRasterPriority;
}) {
  const zoom = options?.zoom ?? 1;
  const width = (options?.width ?? 800) * zoom;
  const height = (options?.height ?? 400) * zoom;
  return <PdfPageFrame
    key={`${docId}:${pageId}`}
    pdf={pdf}
    docId={docId}
    sourceSha="sha-test"
    pageNumber={pageId}
    isActive={options?.rasterPriority === PdfRasterPriority.FocusedPage}
    orderedPage={{ id: pageId }}
    frame={{ top: 0, contentWidth: width, contentHeight: height, width, height }}
    zoom={zoom}
    marginPx={0}
    pulse={null}
    onPulseEnd={noop}
    onMeasure={noop}
    onActivate={noop}
    onPan={noop}
    onZoomChange={noop}
    onReadingStateChange={noop}
    onClip={noop}
    onClipSource={noop}
    rasterPriority={options?.rasterPriority ?? PdfRasterPriority.Visible}
  />;
}

describe('PdfPageFrame unified raster pool and preview cache ownership', () => {
  afterEach(() => {
    previewBitmapCache.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('transfers pooled canvas ownership on unmount and remount without cloning', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('devicePixelRatio', 2);
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    const createElementSpy = vi.spyOn(document, 'createElement');

    const { pdf, render, cleanup } = createPdf(2);
    const mount = document.createElement('div');
    document.body.append(mount);
    const root = createRoot(mount);

    try {
      await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
        {pageFrameElement(pdf, 'doc-transfer', 1, { rasterPriority: PdfRasterPriority.FocusedPage })}
      </CanvasInteractionProvider>));

      const firstCanvas = mount.querySelector<HTMLCanvasElement>('.pdf-page-raster')!;
      expect(firstCanvas).not.toBeNull();
      const expectedPixels = firstCanvas.width * firstCanvas.height;
      expect(render).toHaveBeenCalledTimes(1);
      expect(drawImage).not.toHaveBeenCalled();
      expect(createElementSpy.mock.calls.filter(([tag]) => tag === 'canvas')).toHaveLength(1);
      expect(pdfRasterPool.usage.retainedPixels).toBe(expectedPixels);

      // Unmount transfers ownership to an unmounted CachedPreview surface tracked by pdfRasterPool.
      await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>{null}</CanvasInteractionProvider>));
      expect(firstCanvas.isConnected).toBe(false);
      expect(firstCanvas.width * firstCanvas.height).toBe(expectedPixels);
      expect(pdfRasterPool.usage.retainedPixels).toBe(expectedPixels);
      expect(cleanup).toHaveBeenCalledTimes(1);
      const cached = previewBitmapCache.get('doc-transfer', 1);
      expect(cached?.canvas).toBe(firstCanvas);
      expect(cached?.surface?.priority).toBe(PdfRasterPriority.CachedPreview);

      // Remount reuses the exact same pooled canvas with zero clones and zero re-renders.
      await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
        {pageFrameElement(pdf, 'doc-transfer', 1, { rasterPriority: PdfRasterPriority.FocusedPage })}
      </CanvasInteractionProvider>));

      const remountedCanvas = mount.querySelector<HTMLCanvasElement>('.pdf-page-raster')!;
      expect(remountedCanvas).toBe(firstCanvas);
      expect(render).toHaveBeenCalledTimes(1);
      expect(drawImage).not.toHaveBeenCalled();
      expect(createElementSpy.mock.calls.filter(([tag]) => tag === 'canvas')).toHaveLength(1);
      expect(pdfRasterPool.usage.retainedPixels).toBe(expectedPixels);
    } finally {
      await act(() => root.unmount());
      mount.remove();
    }

    previewBitmapCache.clear();
    expect(pdfRasterPool.usage.totalPixels).toBe(0);
  });

  it('does not republish an invalidated mounted preview on unmount', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
    const { pdf } = createPdf(1);
    const mount = document.createElement('div');
    const root = createRoot(mount);
    try {
      await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
        {pageFrameElement(pdf, 'doc-invalidated', 1)}
      </CanvasInteractionProvider>));
      const canvas = mount.querySelector<HTMLCanvasElement>('.pdf-page-raster')!;
      expect(previewBitmapCache.get('doc-invalidated', 1)?.canvas).toBe(canvas);

      previewBitmapCache.invalidate('doc-invalidated');
      expect(canvas.width * canvas.height).toBeGreaterThan(0);
      await act(() => root.render(null));

      expect(previewBitmapCache.get('doc-invalidated', 1)).toBeUndefined();
      expect([canvas.width, canvas.height]).toEqual([0, 0]);
      expect(pdfRasterPool.usage.totalPixels).toBe(0);
    } finally {
      await act(() => root.unmount());
    }
  });

  it('never attaches the same DOM canvas to two concurrently mounted PdfPageFrame instances', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('devicePixelRatio', 1);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);

    const { pdf, render } = createPdf(1);
    const mount = document.createElement('div');
    document.body.append(mount);
    const root = createRoot(mount);

    try {
      await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
        <div data-pane="a">{pageFrameElement(pdf, 'doc-shared', 1)}</div>
        <div data-pane="b">{pageFrameElement(pdf, 'doc-shared', 1)}</div>
      </CanvasInteractionProvider>));

      const canvasA = mount.querySelector<HTMLCanvasElement>('[data-pane="a"] .pdf-page-raster')!;
      const canvasB = mount.querySelector<HTMLCanvasElement>('[data-pane="b"] .pdf-page-raster')!;
      expect(canvasA).not.toBeNull();
      expect(canvasB).not.toBeNull();
      expect(canvasA).not.toBe(canvasB);
      expect(render).toHaveBeenCalledTimes(2);
      expect(pdfRasterPool.usage.retainedPixels).toBe(canvasA.width * canvasA.height + canvasB.width * canvasB.height);
    } finally {
      await act(() => root.unmount());
      mount.remove();
    }

    previewBitmapCache.clear();
    expect(pdfRasterPool.usage.totalPixels).toBe(0);
  });

  it('keeps 6 max-resolution pages within MAX_PDF_POOL_PIXELS and evicts unmounted previews via releaseCanvas', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('devicePixelRatio', 5);
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);

    const { pdf } = createPdf(6, 800, 400);
    const mount = document.createElement('div');
    document.body.append(mount);
    const root = createRoot(mount);
    const renderedCanvases: HTMLCanvasElement[] = [];

    try {
      for (let page = 1; page <= 6; page++) {
        await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
          {pageFrameElement(pdf, 'doc-maxres', page, { zoom: 4, rasterPriority: PdfRasterPriority.FocusedPage })}
        </CanvasInteractionProvider>));
        const canvas = mount.querySelector<HTMLCanvasElement>('.pdf-page-raster')!;
        expect(canvas).not.toBeNull();
        expect(canvas.width * canvas.height).toBeGreaterThan(7_900_000);
        expect(canvas.width * canvas.height).toBeLessThanOrEqual(MAX_PDF_RASTER_PIXELS);
        renderedCanvases.push(canvas);
        expect(pdfRasterPool.usage.totalPixels).toBeLessThanOrEqual(MAX_PDF_POOL_PIXELS);
      }

      expect(drawImage).not.toHaveBeenCalled();
      // At least one earliest unmounted preview had to be evicted to stay within MAX_PDF_POOL_PIXELS.
      expect(renderedCanvases[0]).toMatchObject({ width: 0, height: 0 });
      expect(previewBitmapCache.get('doc-maxres', 1)).toBeUndefined();
      expect(pdfRasterPool.usage.totalPixels).toBeLessThanOrEqual(MAX_PDF_POOL_PIXELS);
    } finally {
      await act(() => root.unmount());
      mount.remove();
    }

    previewBitmapCache.clear();
    expect(pdfRasterPool.usage.totalPixels).toBe(0);
    expect(renderedCanvases.every((canvas) => canvas.width === 0 && canvas.height === 0)).toBe(true);
  });
});
