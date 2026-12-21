// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, render, waitFor } from '@testing-library/react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { CanvasPageFrame } from '../../types/ink';
import { PageFrameCard } from '../PageFrameCard';
import { loadPdf } from '../pdfLoader';
import { pdfRasterPool, PdfRasterPriority } from '../pdfRasterPool';
import { pageFrameBitmapKey, previewBitmapCache } from '../previewBitmapCache';
import pdfWorkspaceStyles from '../pdfWorkspace.css?raw';

vi.mock('../pdfLoader', () => ({ loadPdf: vi.fn() }));

describe('canvas PDF page frame raster', () => {
  afterEach(() => {
    useInkStore.setState({ documents: [] });
    previewBitmapCache.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shares a source PDF and releases each pool-backed preview when its frame leaves the render window', async () => {
    vi.stubGlobal('devicePixelRatio', 2);
    const doc = { ...newDocument('pdf', 'Source.pdf', 'page-frame-source'), sourceSha256: 'page-frame-sha' };
    useInkStore.setState({ documents: [doc] });
    vi.spyOn(inkDb.blobs, 'get').mockResolvedValue({ sha256: doc.sourceSha256,
      blob: { arrayBuffer: async () => new ArrayBuffer(1) } as Blob });
    const cleanup = vi.fn();
    const getViewport = ({ scale }: { scale: number }) => ({ width: 400 * scale, height: 200 * scale });
    const renderPage = vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() }));
    const getPage = vi.fn(async () => ({ getViewport, render: renderPage, cleanup }));
    const pdf = { numPages: 2, getPage } as unknown as PDFDocumentProxy;
    const destroy = vi.fn(async () => undefined);
    vi.mocked(loadPdf).mockReturnValue({ promise: Promise.resolve(pdf), destroy } as unknown as ReturnType<typeof loadPdf>);
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);

    const frame: CanvasPageFrame = { id: 'first', targetId: 'board:page-frame-board', docId: doc.id, page: 2,
      x: 0, y: 0, w: 160, h: 160, z: 0, createdAt: 0 };
    const card = (item: CanvasPageFrame, snapshotSource?: typeof doc) => <PageFrameCard key={item.id} frame={item} zoom={1}
      rasterPriority={PdfRasterPriority.Visible} snapshotSource={snapshotSource} />;
    const first = card(frame);
    const secondFrame = { ...frame, id: 'second', x: 160 };
    const second = card(secondFrame);
    const { container, rerender, unmount } = render(<>{first}</>);
    try {
      await waitFor(() => expect(container.querySelector('canvas')).not.toBeNull());
      const firstCanvas = container.querySelector('canvas')!;
      expect(firstCanvas).toMatchObject({ width: 320, height: 160 });
      expect(getPage).toHaveBeenCalledExactlyOnceWith(2);
      expect(renderPage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ transform: [2, 0, 0, 2, 0, 0] }));

      rerender(<>{first}{second}</>);
      await waitFor(() => expect(container.querySelectorAll('canvas')).toHaveLength(2));
      expect(loadPdf).toHaveBeenCalledTimes(1);
      expect(renderPage).toHaveBeenCalledTimes(1);
      expect(drawImage).toHaveBeenCalledExactlyOnceWith(firstCanvas, 0, 0);
      expect(pdfRasterPool.usage.retainedPixels).toBe(2 * 320 * 160);
      expect(cleanup).toHaveBeenCalledTimes(2);

      const secondCanvas = container.querySelectorAll('canvas')[1];
      rerender(<>{card(secondFrame, doc)}</>);
      act(() => useInkStore.setState({ documents: [] }));
      expect(firstCanvas).toMatchObject({ width: 0, height: 0 });
      expect(secondCanvas).toMatchObject({ width: 320, height: 160 });
      expect(previewBitmapCache.get(pageFrameBitmapKey(doc.id), frame.page)?.canvas).toBe(secondCanvas);
      expect(destroy).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
    expect(previewBitmapCache.size).toBe(0);
    expect(pdfRasterPool.usage.totalPixels).toBe(0);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('keeps overscan and evicted frames free of loading animation and refractive capsules', async () => {
    const doc = { ...newDocument('pdf', 'Overscan.pdf', 'page-frame-overscan'), sourceSha256: 'overscan-sha' };
    useInkStore.setState({ documents: [doc] });
    vi.spyOn(inkDb.blobs, 'get').mockResolvedValue({ sha256: doc.sourceSha256,
      blob: { arrayBuffer: async () => new ArrayBuffer(1) } as Blob });
    const neverLoaded = new Promise<PDFDocumentProxy>(() => undefined);
    vi.mocked(loadPdf).mockReturnValue({ promise: neverLoaded, destroy: vi.fn(async () => undefined) } as unknown as ReturnType<typeof loadPdf>);
    const frame: CanvasPageFrame = { id: 'overscan', targetId: 'board:page-frame-board', docId: doc.id, page: 1,
      x: 0, y: 0, w: 160, h: 160, z: 0, createdAt: 0 };
    const { container, rerender, unmount } = render(<PageFrameCard frame={frame} zoom={1}
      rasterPriority={PdfRasterPriority.Overscan} snapshotSource={doc} />);
    try {
      await waitFor(() => expect(loadPdf).toHaveBeenCalledOnce());
      expect(container.querySelector('.animate-spin, .pdf-spinner')).toBeNull();
      expect(container.querySelector('[data-refract-bucket="pill-sm"]')).toBeNull();
      expect(container.querySelector('.page-frame-card-source')).not.toBeNull();
      expect(pdfWorkspaceStyles).not.toMatch(/\.pdf-clip-mode-banner\s*\+\s*\.pdf-scroll-stage/);

      rerender(<PageFrameCard frame={frame} zoom={1} rasterPriority={PdfRasterPriority.Visible} snapshotSource={doc} />);
      await waitFor(() => expect(container.querySelector('.animate-spin')).not.toBeNull());
    } finally {
      unmount();
    }
  });
});
