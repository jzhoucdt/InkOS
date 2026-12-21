import type { PDFDocumentProxy } from 'pdfjs-dist';
import { getCachedThumbnail, putCachedThumbnail } from '../services/localDataService';
import { releaseCanvas } from './pdfClipCapture';
import { renderPdfPage, retainPdfPage } from './pdfPageLifetime';
import { pdfRasterPool, PdfRasterPriority } from './pdfRasterPool';

export async function loadPdfThumbnail(pdf: PDFDocumentProxy, sha256: string | undefined, page: number, signal: AbortSignal,
  { maxWidth = 200, maxHeight = 340, readPack }: { maxWidth?: number; maxHeight?: number;
    readPack?: (page: number, signal: AbortSignal) => Promise<string> } = {}): Promise<string> {
  signal.throwIfAborted();
  const key = sha256 ? `${sha256}:${page}${maxWidth > 200 ? ':hi' : ''}` : undefined;
  if (key) {
    const cached = await getCachedThumbnail(key).catch(() => undefined);
    signal.throwIfAborted();
    if (cached) return cached.dataUrl;
    if (readPack && sha256) {
      const dataUrl = await readPack(page, signal).catch(() => undefined);
      signal.throwIfAborted();
      if (dataUrl) {
        void putCachedThumbnail({ key, sha256, page, dataUrl }).catch(() => undefined);
        return dataUrl;
      }
    }
  }

  const source = await pdf.getPage(page);
  const releasePage = retainPdfPage(source);
  try {
    signal.throwIfAborted();
    const size = source.getViewport({ scale: 1 });
    const viewport = source.getViewport({ scale: Math.min(maxWidth / size.width, maxHeight / size.height) });
    const width = Math.max(1, Math.ceil(viewport.width));
    const height = Math.max(1, Math.ceil(viewport.height));
    const dataUrl = await pdfRasterPool.schedule({
      pixels: width * height,
      priority: PdfRasterPriority.Thumbnail,
      signal,
      run: async (renderSignal) => {
        const canvas = document.createElement('canvas');
        try {
          canvas.width = width;
          canvas.height = height;
          await renderPdfPage(source, { canvas, viewport }, renderSignal);
          const webp = canvas.toDataURL('image/webp', 0.76);
          return webp.startsWith('data:image/webp') ? webp : canvas.toDataURL('image/jpeg', 0.76);
        } finally {
          releaseCanvas(canvas);
        }
      },
    }).promise;
    signal.throwIfAborted();
    if (sha256 && key) void putCachedThumbnail({ key, sha256, page, dataUrl }).catch(() => undefined);
    return dataUrl;
  } finally {
    releasePage();
  }
}
