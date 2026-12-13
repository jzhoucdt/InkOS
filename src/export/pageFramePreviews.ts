import type { PDFDocumentLoadingTask, PDFPageProxy } from 'pdfjs-dist';
import { inkDb } from '../db/inkDb';
import { releaseCanvas } from '../pdf/pdfClipCapture';
import { renderPdfPage, retainPdfPage } from '../pdf/pdfPageLifetime';
import { pdfRasterPool, pdfRasterSize, PdfRasterPriority } from '../pdf/pdfRasterPool';
import type { CanvasPageFrame } from '../types/ink';

export type PageFramePreview = (frame: CanvasPageFrame) => string | undefined;

async function renderPreview(page: PDFPageProxy, frames: readonly CanvasPageFrame[], scale: number, signal: AbortSignal) {
  const base = page.getViewport({ scale: 1 });
  const contain = frames.reduce((largest, { w, h }) => Math.max(largest, Math.min(w / base.width, h / base.height)), 0);
  const density = pdfRasterSize(base.width, base.height, contain * scale).density;
  const viewport = page.getViewport({ scale: Math.min(density, contain * scale) });
  const width = Math.max(1, Math.ceil(viewport.width));
  const height = Math.max(1, Math.ceil(viewport.height));
  const releasePage = retainPdfPage(page);
  try {
    return await pdfRasterPool.schedule({ pixels: width * height, priority: PdfRasterPriority.FocusedPage, signal,
      run: async (renderSignal) => {
        const canvas = document.createElement('canvas');
        try {
          canvas.width = width;
          canvas.height = height;
          await renderPdfPage(page, { canvas, viewport }, renderSignal);
          return canvas.toDataURL('image/png');
        } finally {
          releaseCanvas(canvas);
        }
      },
    }).promise;
  } finally {
    releasePage();
  }
}

export async function loadPageFramePreviews(frames: readonly CanvasPageFrame[], scale: number): Promise<PageFramePreview> {
  const byDocument = new Map<string, Map<number, CanvasPageFrame[]>>();
  for (const frame of frames) {
    const pages = byDocument.get(frame.docId) ?? new Map<number, CanvasPageFrame[]>();
    const peers = pages.get(frame.page) ?? [];
    peers.push(frame);
    pages.set(frame.page, peers);
    byDocument.set(frame.docId, pages);
  }
  const previews = new Map<string, string>();
  const { signal } = new AbortController();
  for (const [docId, pages] of byDocument) {
    let task: PDFDocumentLoadingTask | undefined;
    try {
      const source = await inkDb.documents.get(docId);
      if (source?.kind !== 'pdf' || !source.sourceSha256 || source.trashedAt != null) continue;
      const stored = await inkDb.blobs.get(source.sourceSha256);
      if (!stored) continue;
      const { loadPdf } = await import('../pdf/pdfLoader');
      task = loadPdf(new Uint8Array(await stored.blob.arrayBuffer()));
      const pdf = await task.promise;
      for (const [page, peers] of pages) {
        try {
          const preview = await renderPreview(await pdf.getPage(page), peers, scale, signal);
          for (const frame of peers) previews.set(frame.id, preview);
        } catch {
          // The frame still exports with a source-page label if the page cannot render.
        }
      }
    } catch {
      // The frame still exports when the source file cannot load.
    } finally {
      await task?.destroy().catch(() => undefined);
    }
  }
  return (frame) => previews.get(frame.id);
}
