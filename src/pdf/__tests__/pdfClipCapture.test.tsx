// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import * as clipboard from '../../canvas/clipboard';
import * as nativeDrag from '../../canvas/selectionNativeDrag';
import { inkDb } from '../../db/inkDb';
import { clipLinkId, createClipSpatialLink } from '../../store/spatialLinks';
import { useInkStore } from '../../store/useInkStore';
import type { CanvasTargetId, PdfClipCard, Stroke } from '../../types/ink';
import { computeClipCaptureScale } from '../pdfClipCapture';
import * as clipCapture from '../pdfClipCapture';
import { loadPdf } from '../pdfLoader';
import { PdfPageFrame } from '../PdfPageFrame';
import { MAX_PDF_POOL_PIXELS, MAX_PDF_RASTER_IN_FLIGHT, MAX_PDF_RASTER_PIXELS, pdfRasterPool, PdfRasterPriority } from '../pdfRasterPool';
import { previewBitmapCache } from '../previewBitmapCache';
import { PdfWorkspace } from '../PdfWorkspace';
import { resetCheckedLegacyClipsForTest, upgradeLegacyClips } from '../upgradeLegacyClips';

const { inkDown } = vi.hoisted(() => ({ inkDown: vi.fn() }));

vi.mock('../../canvas/InkCanvas', () => ({
  InkCanvas: ({ targetId }: { targetId: CanvasTargetId }) => <div className="ink-canvas" data-target-id={targetId}
    onPointerDown={(event) => inkDown(event.nativeEvent)}><canvas className="ink-active-canvas" /></div>,
}));
vi.mock('../pdfLoader', () => ({ loadPdf: vi.fn() }));

const noop = () => undefined;
const imageDataUrl = 'data:image/png;base64,aW5r';

function createPdf(numPages: number) {
  const getViewport = vi.fn(({ scale, offsetX, offsetY }: { scale: number; offsetX?: number; offsetY?: number }) =>
    ({ width: 800.5 * scale, height: 400.25 * scale, offsetX, offsetY }));
  const render = vi.fn((_params: { canvas: HTMLCanvasElement; viewport: ReturnType<typeof getViewport> }) =>
    ({ promise: Promise.resolve(), cancel: vi.fn() }));
  const pdf = { numPages, getPage: async () => ({ getViewport, render, cleanup: vi.fn() }) } as unknown as PDFDocumentProxy;
  return { pdf, getViewport, render };
}

function pngHeader(width: number, height: number) {
  const bytes = new Uint8Array(24);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
  const data = new DataView(bytes.buffer);
  data.setUint32(16, width);
  data.setUint32(20, height);
  return `data:image/png;base64,${btoa(String.fromCharCode(...bytes))}`;
}

async function drawClip(overlay: HTMLDivElement, bounds: DOMRect) {
  Object.assign(overlay, { setPointerCapture: noop, getBoundingClientRect: () => bounds });
  const pointer = (type: string, clientX: number, clientY: number) => overlay.dispatchEvent(new PointerEvent(type, {
    bubbles: true, cancelable: true, button: 0, pointerType: 'pen', pointerId: 1, clientX, clientY,
  }));
  await act(() => {
    pointer('pointerdown', 42, 60);
    pointer('pointerup', 362, 68);
  });
}

describe('PDF page clip capture', () => {
  afterEach(() => {
    useInkStore.setState({ clipMode: false });
    previewBitmapCache.clear();
    resetCheckedLegacyClipsForTest();
    inkDown.mockClear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('destroys the failed PDF loading task before the reader closes', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const destroy = vi.fn(async () => undefined);
    const source = { id: 'broken-pdf', name: 'Broken.pdf', bytes: new Uint8Array() };
    vi.mocked(loadPdf).mockReturnValueOnce({ promise: Promise.reject(new Error('Unreadable PDF')), destroy } as unknown as ReturnType<typeof loadPdf>);
    const root = createRoot(document.createElement('div'));
    try {
      await act(() => root.render(<PdfWorkspace source={source} zoom={1} setZoom={noop} registerFit={noop} onOpen={noop} />));
      expect(destroy).toHaveBeenCalledTimes(1);
    } finally {
      await act(() => root.unmount());
    }
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('cleans up a page proxy that resolves after virtualization unmounts it', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    let resolvePage!: (page: { getViewport: () => { width: number; height: number }; cleanup: () => void }) => void;
    const cleanup = vi.fn();
    const pendingPage = new Promise<{ getViewport: () => { width: number; height: number }; cleanup: () => void }>((resolve) => {
      resolvePage = resolve;
    });
    const pdf = {
      numPages: 1,
      getPage: vi.fn(() => pendingPage),
    } as unknown as PDFDocumentProxy;
    const mount = document.createElement('div');
    const root = createRoot(mount);
    try {
      await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
        <PdfPageFrame pdf={pdf} docId="late-page" pageNumber={1} isActive orderedPage={{ id: 1 }}
          frame={{ top: 0, contentWidth: 640, contentHeight: 320, width: 640, height: 320 }} zoom={1} marginPx={0} onReadingStateChange={noop}
          pulse={null} onPulseEnd={noop} onMeasure={noop} onActivate={noop} onPan={noop} onZoomChange={noop}
          onClip={noop} onClipSource={noop} />
      </CanvasInteractionProvider>));
      await act(() => root.unmount());
      resolvePage({ getViewport: () => ({ width: 640, height: 320 }), cleanup });
      await act(async () => { await pendingPage; });
      expect(cleanup).toHaveBeenCalledTimes(1);
    } finally {
      root.unmount();
    }
  });

  it.each([[1, 3.5], [2, 4], [4, 4]])('uses crisp PDF capture coordinates at DPR %s', async (density, scale) => {
    useInkStore.setState({ clipMode: true });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('devicePixelRatio', density);
    const mount = document.createElement('div');
    const root = createRoot(mount);
    const { pdf, getViewport, render } = createPdf(1);
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    const outputSize = vi.fn();
    const toDataURL = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(function (this: HTMLCanvasElement) {
      outputSize(this.width, this.height);
      return imageDataUrl;
    });
    const onClip = vi.fn();
    try {
      await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
        <PdfPageFrame pdf={pdf} docId="clip-test" pageNumber={1} isActive orderedPage={{ id: 1 }}
          frame={{ top: 0, contentWidth: 640.4, contentHeight: 320.2, width: 640.4, height: 320.2 }} zoom={1.25} marginPx={0} onReadingStateChange={noop}
          pulse={null} onPulseEnd={noop} onMeasure={noop} onActivate={noop} onPan={noop} onZoomChange={noop}
          onClip={onClip} onClipSource={noop} />
      </CanvasInteractionProvider>));
      const overlay = mount.querySelector<HTMLDivElement>('.pdf-clip-overlay')!;
      await drawClip(overlay, new DOMRect(10, 20, 640.4, 320.2));

      expect(onClip).toHaveBeenCalledExactlyOnceWith(1, { minX: 40, minY: 50, maxX: 440, maxY: 60 }, imageDataUrl);
      const output = toDataURL.mock.contexts[0] as HTMLCanvasElement;
      expect(outputSize).toHaveBeenCalledExactlyOnceWith(400 * scale, 10 * scale);
      expect([output.width, output.height]).toEqual([0, 0]);
      if (density === 4) {
        expect(render).toHaveBeenCalledTimes(1);
        const raster = mount.querySelector('.pdf-page-raster');
        expect(drawImage.mock.lastCall?.[0]).toBe(raster);
        expect(drawImage.mock.lastCall?.slice(-4)).toEqual([0, 0, 1600, 40]);
      } else {
        expect(render).toHaveBeenCalledTimes(2);
        expect(getViewport).toHaveBeenLastCalledWith({ scale, offsetX: -40 * scale, offsetY: -50 * scale });
        expect(render.mock.calls[1][0].canvas).toBe(output);
      }
    } finally {
      await act(() => root.unmount());
    }
  });

  it('lifts a stationary clip region at B with the PDF substrate before native drag', async () => {
    useInkStore.setState({ clipMode: true });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('devicePixelRatio', 2);
    vi.useFakeTimers();
    const mount = document.createElement('div');
    const root = createRoot(mount);
    const { pdf } = createPdf(1);
    const png = new Blob(['pdf-region'], { type: 'image/png' });
    const substrateSpy = vi.spyOn(clipCapture, 'capturePdfRegionToDataUrl').mockResolvedValue(imageDataUrl);
    const renderSpy = vi.spyOn(clipboard, 'renderRegionCopyPng').mockResolvedValue(png);
    const stageSpy = vi.spyOn(nativeDrag, 'stageSelectionNativeDrag').mockResolvedValue({ stagedId: 'pdf-stage', path: 'C:/Temp/pdf.png' });
    let finishNative!: (result: 'dropped') => void;
    const dragSpy = vi.spyOn(nativeDrag, 'startSelectionNativeDrag').mockImplementation(() =>
      new Promise((resolve) => { finishNative = resolve; }));
    try {
      await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
        <PdfPageFrame pdf={pdf} docId="clip-lift" pageNumber={1} isActive orderedPage={{ id: 1 }}
          frame={{ top: 0, contentWidth: 640.4, contentHeight: 320.2, width: 640.4, height: 320.2 }} zoom={1.25} marginPx={0}
          pulse={null} onPulseEnd={noop} onMeasure={noop} onActivate={noop} onPan={noop} onZoomChange={noop}
          onReadingStateChange={noop} onClip={noop} onClipSource={noop} />
      </CanvasInteractionProvider>));
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      const overlay = mount.querySelector<HTMLDivElement>('.pdf-clip-overlay')!;
      Object.assign(overlay, { setPointerCapture: noop, releasePointerCapture: noop,
        getBoundingClientRect: () => new DOMRect(0, 0, 640.4, 320.2) });
      const pointer = (type: string, x: number, y: number) => overlay.dispatchEvent(new PointerEvent(type, {
        bubbles: true, cancelable: true, button: 0, buttons: type === 'pointerup' ? 0 : 1,
        pointerType: 'mouse', pointerId: 7, clientX: x, clientY: y,
      }));
      act(() => { pointer('pointerdown', 20, 30); pointer('pointermove', 50, 60); });
      await act(async () => { vi.advanceTimersByTime(380); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      expect(substrateSpy).toHaveBeenCalledWith(pdf, expect.any(Object), expect.objectContaining({ minX: 25, minY: 37.5, maxX: 62.5, maxY: 75 }), 2,
        expect.any(AbortSignal), expect.any(Function));
      expect(renderSpy).toHaveBeenCalledWith(expect.objectContaining({ minX: 25, minY: 37.5, maxX: 62.5, maxY: 75 }),
        expect.any(Object), expect.objectContaining({ padding: 0, substrate: expect.objectContaining({ imageDataUrl }) }));
      expect(stageSpy).toHaveBeenCalledWith(png);
      expect(dragSpy).toHaveBeenCalledWith(expect.objectContaining({ blob: png, stagedId: 'pdf-stage', pointerType: 'mouse' }));
      expect(mount.querySelector('.ink-lift-ghost')).not.toBeNull();
      await act(async () => { finishNative('dropped'); await Promise.resolve(); });
      expect(mount.querySelector('.ink-lift-ghost')).toBeNull();
    } finally {
      await act(() => root.unmount());
      vi.useRealTimers();
    }
  });

  it('keeps the displayed raster and its clip scale through consecutive zoom renders', async () => {
    useInkStore.setState({ clipMode: true });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('devicePixelRatio', 4);
    const mount = document.createElement('div');
    const root = createRoot(mount);
    const { pdf, render } = createPdf(1);
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(imageDataUrl);
    const onClip = vi.fn();
    const show = (zoom: number) => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
      <PdfPageFrame pdf={pdf} docId="zoom-pool" pageNumber={1} isActive orderedPage={{ id: 1 }}
        frame={{ top: 0, contentWidth: 800.5 * zoom, contentHeight: 400.25 * zoom, width: 800.5 * zoom, height: 400.25 * zoom }}
        zoom={zoom} marginPx={0} pulse={null} onPulseEnd={noop} onMeasure={noop} onActivate={noop} onPan={noop}
        onZoomChange={noop} onReadingStateChange={noop} onClip={onClip} onClipSource={noop} />
    </CanvasInteractionProvider>);
    const raster = () => mount.querySelector<HTMLCanvasElement>('.pdf-page-raster');
    let settleObsolete!: () => void;
    let settleLatest!: () => void;
    const cancel = vi.fn();
    try {
      await act(() => show(1));
      const first = raster()!;
      const firstPixels = first.width * first.height;
      render.mockImplementationOnce(() => ({ promise: new Promise<void>((resolve) => { settleObsolete = resolve; }), cancel }))
        .mockImplementationOnce(() => ({ promise: new Promise<void>((resolve) => { settleLatest = resolve; }), cancel: vi.fn() }));
      await act(() => show(2));
      const obsolete = render.mock.calls[1][0].canvas;
      expect(raster()).toBe(first);
      expect(pdfRasterPool.usage).toMatchObject({ retainedPixels: firstPixels, inFlight: 1,
        inFlightPixels: obsolete.width * obsolete.height });

      await act(() => show(3));
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(render).toHaveBeenCalledTimes(2);
      expect(raster()).toBe(first);
      expect(mount.querySelector('.pdf-page-status')).toBeNull();

      await act(() => settleObsolete());
      expect([obsolete.width, obsolete.height]).toEqual([0, 0]);
      expect(raster()).toBe(first);
      expect(pdfRasterPool.usage.totalPixels).toBeLessThanOrEqual(MAX_PDF_POOL_PIXELS);
      expect(pdfRasterPool.usage.inFlight).toBeLessThanOrEqual(MAX_PDF_RASTER_IN_FLIGHT);
      await drawClip(mount.querySelector<HTMLDivElement>('.pdf-clip-overlay')!, new DOMRect(10, 20, 2401.5, 1200.75));
      expect(onClip).toHaveBeenCalledExactlyOnceWith(1, {
        minX: expect.closeTo(32 / 3), minY: expect.closeTo(40 / 3), maxX: expect.closeTo(352 / 3), maxY: 16,
      }, imageDataUrl);
      expect(drawImage.mock.lastCall?.[0]).toBe(first);
      expect(drawImage.mock.lastCall?.[1]).toBeCloseTo(32 / 3 * 4);

      await act(() => settleLatest());
      expect(raster()).toBe(render.mock.calls[2][0].canvas);
      expect([first.width, first.height]).toEqual([0, 0]);
    } finally {
      await act(() => root.unmount());
      await act(() => { settleObsolete?.(); settleLatest?.(); });
    }
    expect(pdfRasterPool.usage).toMatchObject({ queued: 0, inFlight: 0 });
    expect(pdfRasterPool.usage.totalPixels).toBeLessThanOrEqual(MAX_PDF_POOL_PIXELS);
    previewBitmapCache.clear();
    expect(pdfRasterPool.usage).toMatchObject({ queued: 0, inFlight: 0, totalPixels: 0 });
  });

  it('shares the high-DPR pixel budget across documents and virtual paper', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('devicePixelRatio', 5);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const mount = document.createElement('div');
    const root = createRoot(mount);
    const { pdf, render } = createPdf(1);
    const zoom = 4;
    const frame = { top: 0, contentWidth: 800.5 * zoom, contentHeight: 400.25 * zoom, width: 800.5 * zoom, height: 400.25 * zoom };
    const pageProps = { pdf, frame, zoom, marginPx: 0, isActive: false, pulse: null, onPulseEnd: noop,
      onMeasure: noop, onActivate: noop, onPan: noop, onZoomChange: noop, onReadingStateChange: noop, onClip: noop, onClipSource: noop };
    const show = (visiblePaper: number) => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
      <PdfPageFrame {...pageProps} docId="visible-pdf" pageNumber={1} orderedPage={{ id: 1 }} rasterPriority={PdfRasterPriority.FocusedPage} />
      {Array.from({ length: 6 }, (_, index) => <PdfPageFrame key={index} {...pageProps} docId="paper-pane" pageNumber={index + 1}
        orderedPage={{ id: index + 1, paper: 'blank' }}
        rasterPriority={index + 1 === visiblePaper ? PdfRasterPriority.Visible : PdfRasterPriority.Overscan} />)}
    </CanvasInteractionProvider>);
    const paper = (id: number) => mount.querySelector<HTMLCanvasElement>(`[data-pdf-doc-id="paper-pane"][data-pdf-page-id="${id}"] canvas`);
    try {
      await act(async () => show(0));
      const retainedPaper = [...mount.querySelectorAll<HTMLCanvasElement>('.pdf-virtual-paper')];
      expect(retainedPaper).toHaveLength(4);
      expect(retainedPaper[0].width * retainedPaper[0].height).toBeGreaterThan(7_900_000);
      expect(paper(6)).toBeNull();
      expect(pdfRasterPool.usage.queued).toBeGreaterThan(0);

      await act(async () => show(6));
      expect(retainedPaper.filter((canvas) => canvas.width === 0 && canvas.height === 0)).toHaveLength(1);
      expect(paper(6)!.width).toBeGreaterThan(0);
      expect(render).toHaveBeenCalledTimes(1);
      const canvases = [...mount.querySelectorAll('canvas')];
      expect(canvases.every((canvas) => canvas.width * canvas.height <= MAX_PDF_RASTER_PIXELS)).toBe(true);
      expect(pdfRasterPool.usage.totalPixels).toBe(canvases.reduce((sum, canvas) => sum + canvas.width * canvas.height, 0));
      expect(pdfRasterPool.usage.totalPixels).toBeLessThanOrEqual(MAX_PDF_POOL_PIXELS);
    } finally {
      await act(() => root.unmount());
    }
    expect(pdfRasterPool.usage).toMatchObject({ queued: 0, inFlight: 0 });
    expect(pdfRasterPool.usage.totalPixels).toBeLessThanOrEqual(MAX_PDF_POOL_PIXELS);
    previewBitmapCache.clear();
    expect(pdfRasterPool.usage).toMatchObject({ queued: 0, inFlight: 0, totalPixels: 0 });
  });

  it('caps either dimension of a full-page capture at 2800 pixels', () => {
    expect(computeClipCaptureScale(800, 1600, 3)).toBe(1.75);
    expect(computeClipCaptureScale(1600, 800, 3)).toBe(1.75);
  });

  it.each(['pointerover', 'pointerdown'])('mounts ink on the first %s and preserves the initial pointer down', async (type) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const mount = document.createElement('div');
    document.body.append(mount);
    const root = createRoot(mount);
    const { pdf } = createPdf(1);
    const pointer = { bubbles: true, cancelable: true, button: 0, buttons: 1, pointerType: 'pen', pointerId: 23,
      clientX: 40, clientY: 25, pressure: 0.6, tiltX: 12, tiltY: -5 };
    const onActivate = vi.fn();
    let raster: HTMLCanvasElement | null = null;
    try {
      await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
        <PdfPageFrame pdf={pdf} docId="lazy-test" pageNumber={1} isActive orderedPage={{ id: 1 }}
          frame={{ top: 0, contentWidth: 800.5, contentHeight: 400.25, width: 800.5, height: 400.25 }} zoom={1} marginPx={0} onReadingStateChange={noop}
          pulse={null} onPulseEnd={noop} onMeasure={noop} onActivate={onActivate} onPan={noop} onZoomChange={noop} onClip={noop} onClipSource={noop} />
      </CanvasInteractionProvider>));
      const placeholder = mount.querySelector<HTMLDivElement>('[data-lazy-ink-placeholder="true"]')!;
      expect(placeholder).toBeTruthy();
      raster = mount.querySelector<HTMLCanvasElement>('.pdf-page-raster')!;
      expect([...mount.querySelectorAll('canvas')]).toEqual([raster]);
      expect(raster.width).toBeGreaterThan(0);
      const initial = new PointerEvent(type, pointer);
      await act(() => { placeholder.dispatchEvent(initial); });
      expect(mount.querySelector('.ink-active-canvas')).toBeTruthy();
      expect(mount.contains(placeholder)).toBe(false);
      if (type === 'pointerover') await act(() => { mount.querySelector('.ink-canvas')!.dispatchEvent(new PointerEvent('pointerdown', pointer)); });
      expect(inkDown).toHaveBeenCalledTimes(1);
      const received = inkDown.mock.calls[0][0] as PointerEvent;
      for (const key of Object.keys(pointer) as (keyof PointerEvent)[]) expect(received[key]).toEqual(initial[key]);
      expect(onActivate).toHaveBeenCalledExactlyOnceWith(1);
    } finally {
      await act(() => root.unmount());
      mount.remove();
    }
    previewBitmapCache.clear();
    expect([raster?.width, raster?.height]).toEqual([0, 0]);
  });

  it('silently upgrades old loaded and unopened clips to 4× when opening their source', async () => {
    const source = { id: 'clip-upgrade-test', name: 'Reader', bytes: new Uint8Array() };
    await useInkStore.getState().hydrateFromDb();
    const previous = useInkStore.getState();
    const targetId = 'board:clip-upgrade-memory';
    const legacy: PdfClipCard = { id: 'legacy-loaded', targetId, sourceDocId: source.id, sourcePage: 1,
      sourceRect: { minX: 10, minY: 20, maxX: 110, maxY: 40 }, imageDataUrl: pngHeader(200, 40),
      x: 12, y: 21, width: 124, height: 26, rotation: 0.5, skew: 0.1, createdAt: 1 };
    const sharp: PdfClipCard = { ...legacy, id: 'already-sharp', imageDataUrl: pngHeader(400, 80),
      sourceRect: { minX: 220, minY: 20, maxX: 320, maxY: 40 } };
    const unopened: PdfClipCard = { ...legacy, id: 'legacy-unopened', targetId: 'board:clip-upgrade-unopened' };
    const spatialLink = createClipSpatialLink(source.id, legacy, 'clip-upgrade-memory');
    const stroke: Stroke = {
      id: 'ink-on-legacy-clip', targetId, layerId: 'ink', cluster_id: null, dirty: false, createdAt: 2, updatedAt: 2,
      points: [
        { x: 22, y: 26, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1 },
        { x: 32, y: 30, pressure: 0.6, tiltX: 0, tiltY: 0, timestamp: 2 },
      ],
      bbox: { minX: 22, minY: 26, maxX: 32, maxY: 30 },
      brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 1, opacity: 1, smoothing: 0 },
    };
    const originalLink = structuredClone(spatialLink);
    const originalStroke = structuredClone(stroke);
    useInkStore.setState({ activePdfDocId: source.id, clipsByTarget: { [targetId]: [legacy, sharp] },
      strokesByTarget: { [targetId]: [stroke] }, spatialLinks: [spatialLink],
      undoByTarget: {}, redoByTarget: {}, scratchpadOpen: false });
    await inkDb.clips.put(unopened);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('devicePixelRatio', 1);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(function (this: HTMLCanvasElement) {
      return pngHeader(this.width, this.height);
    });
    const { pdf, render } = createPdf(1);
    vi.mocked(loadPdf).mockReturnValue({ promise: Promise.resolve(pdf), destroy: async () => undefined } as ReturnType<typeof loadPdf>);
    const mount = document.createElement('div');
    const root = createRoot(mount);
    try {
      await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
        <PdfWorkspace source={source} zoom={1} setZoom={noop} registerFit={noop} onOpen={noop} />
      </CanvasInteractionProvider>));
      const upgradedUrl = pngHeader(400, 80);
      await act(() => vi.waitFor(async () => {
        expect(await inkDb.clips.get(unopened.id)).toMatchObject({ ...unopened, imageDataUrl: '',
          imageSha256: expect.stringMatching(/^[a-f0-9]{64}$/), imageMime: 'image/png', imageBytes: expect.any(Number) });
        const state = useInkStore.getState();
        const [upgraded, untouched] = state.clipsByTarget[targetId]!;
        expect(upgraded).toEqual({ ...legacy, imageDataUrl: upgradedUrl });
        expect(untouched).toBe(sharp);
        expect(state.undoByTarget).toEqual({});
        expect(state.redoByTarget).toEqual({});
        expect(state.spatialLinks).toEqual([originalLink]);
        expect(state.spatialLinks[0].id).toBe(clipLinkId(upgraded.id));
        expect(state.strokesByTarget[targetId]).toEqual([originalStroke]);
      }));
      expect(render.mock.calls.flatMap(([{ viewport }]) => viewport.offsetX === undefined ? [] : [viewport.offsetX]))
        .toEqual([-40, -40]);
      await useInkStore.getState().flushPersistence();
      expect(await inkDb.clips.get(legacy.id)).toMatchObject({ ...legacy, imageDataUrl: '',
        imageSha256: expect.stringMatching(/^[a-f0-9]{64}$/), imageMime: 'image/png', imageBytes: expect.any(Number) });
    } finally {
      await act(() => root.unmount());
      await useInkStore.getState().flushPersistence();
      await inkDb.clips.bulkDelete([legacy.id, unopened.id]);
      useInkStore.setState(previous);
    }
  });

  it('cancels an in-flight legacy render without writing and retries on the next open', async () => {
    const previous = useInkStore.getState();
    const targetId = 'board:cancel-clip-upgrade';
    const clip: PdfClipCard = { id: 'legacy-cancelled', targetId, sourceDocId: 'cancel-clip-source', sourcePage: 1,
      sourceRect: { minX: 10, minY: 20, maxX: 110, maxY: 40 }, imageDataUrl: pngHeader(200, 40),
      x: 12, y: 21, width: 100, height: 20, createdAt: 1 };
    const controller = new AbortController();
    const { pdf, render } = createPdf(1);
    const cancel = vi.fn();
    render.mockImplementationOnce(() => ({
      promise: new Promise<void>((_, reject) => {
        cancel.mockImplementation(() => reject(new Error('PDF rendering cancelled')));
      }),
      cancel,
    }));
    const toDataURL = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(pngHeader(400, 80));
    useInkStore.setState({ clipsByTarget: { [targetId]: [clip] } });
    await inkDb.clips.put(clip);
    const upgrade = upgradeLegacyClips(pdf, clip.sourceDocId, controller.signal);
    try {
      await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1));
      const { canvas } = render.mock.calls[0][0];
      expect([canvas.width, canvas.height]).toEqual([400, 80]);

      controller.abort();
      await expect(upgrade).resolves.toBeUndefined();
      expect(cancel).toHaveBeenCalledTimes(1);
      expect([canvas.width, canvas.height]).toEqual([0, 0]);
      expect(toDataURL).not.toHaveBeenCalled();
      expect(useInkStore.getState().clipsByTarget[targetId]).toEqual([clip]);
      await useInkStore.getState().flushPersistence();
      expect(await inkDb.clips.get(clip.id)).toEqual(clip);

      await upgradeLegacyClips(pdf, clip.sourceDocId, new AbortController().signal);
      expect(render).toHaveBeenCalledTimes(2);
      expect(useInkStore.getState().clipsByTarget[targetId]).toEqual([{ ...clip, imageDataUrl: pngHeader(400, 80) }]);
    } finally {
      controller.abort();
      await upgrade;
      await useInkStore.getState().flushPersistence();
      await inkDb.clips.delete(clip.id);
      useInkStore.setState(previous);
    }
  });

  it('follows and pins page notes when a legacy scope preference is still in memory', async () => {
    const source = { id: 'pinned-clip-test', name: 'Reader', bytes: new Uint8Array() };
    const previous = useInkStore.getState();
    useInkStore.setState({ activePdfDocId: source.id, scratchpadOpen: true, scratchpadScope: 'document',
      scratchpadPinnedPageId: null, clipMode: true });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(imageDataUrl);
    vi.mocked(loadPdf).mockReturnValue({ promise: Promise.resolve(createPdf(8).pdf), destroy: async () => undefined } as ReturnType<typeof loadPdf>);
    const mount = document.createElement('div');
    const root = createRoot(mount);
    const pin = () => mount.querySelector<HTMLButtonElement>('.scratchpad-page-pin')!;
    const readerLabel = () => mount.querySelector('.pdf-center-cursor-pill')?.textContent;
    const scratchpadTarget = () => mount.querySelector('.scratchpad [data-target-id]')?.getAttribute('data-target-id');
    const jumpTo = (page: number) => act(async () => useInkStore.getState().requestPdfJump(page));
    const page8Target = `pdf-scratch-page:${source.id}:8` as const;
    const page4Target = `pdf-scratch-page:${source.id}:4` as const;

    try {
      await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
        <PdfWorkspace source={source} zoom={1} setZoom={noop} registerFit={noop} onOpen={noop} />
      </CanvasInteractionProvider>));
      Object.defineProperty(mount.querySelector('.pdf-viewport')!, 'clientHeight', { value: 300 });
      await jumpTo(8);
      expect(pin().textContent).toBe('🔗 跟随 P.8');
      expect(mount.querySelector('.companion-notes-document')?.textContent).toBe(source.name);
      await act(() => pin().click());
      await jumpTo(4);
      expect(pin().textContent).toBe('📌 固定 P.8');
      expect(pin().getAttribute('aria-pressed')).toBe('true');
      expect(readerLabel()).toBe('↔ P.4');
      expect(scratchpadTarget()).toBe(page8Target);

      const overlay = mount.querySelector<HTMLDivElement>('[data-page="4"] .pdf-clip-overlay')!;
      await drawClip(overlay, new DOMRect(10, 20, 800.5, 400.25));
      const { clipsByTarget } = useInkStore.getState();
      expect(clipsByTarget[page8Target]).toEqual([expect.objectContaining({ targetId: page8Target, sourceDocId: source.id,
        sourcePage: 4, sourceRect: { minX: 32, minY: 40, maxX: 352, maxY: 48 }, imageDataUrl })]);
      expect(clipsByTarget[page4Target]).toBeUndefined();
      expect(scratchpadTarget()).toBe(page8Target);

      await act(() => pin().click());
      expect(useInkStore.getState().scratchpadPinnedPageId).toBeNull();
      expect(pin().textContent).toBe('🔗 跟随 P.4');
      expect(pin().getAttribute('aria-pressed')).toBe('false');
      expect(readerLabel()).toBe('↔ P.4');
      expect(scratchpadTarget()).toBe(page4Target);
      await jumpTo(5);
      expect(scratchpadTarget()).toBe(`pdf-scratch-page:${source.id}:5`);

      await act(() => pin().click());
      expect(useInkStore.getState().scratchpadPinnedPageId).toBe(5);
      expect(pin().textContent).toBe('📌 固定 P.5');
      expect(mount.querySelector('.companion-notes-header select')).toBeNull();
      expect(mount.querySelector('.companion-notes-header')?.textContent).not.toContain('全书');
      expect(scratchpadTarget()).toBe(`pdf-scratch-page:${source.id}:5`);
      expect(useInkStore.getState().clipsByTarget[`pdf-scratch-doc:${source.id}`]).toBeUndefined();
    } finally {
      await act(() => root.unmount());
      await useInkStore.getState().flushPersistence();
      useInkStore.setState(previous);
    }
  });
});
