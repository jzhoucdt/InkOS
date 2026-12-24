import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import type { BBox } from '../types/ink';
import { retainPdfPage } from './pdfPageLifetime';
import { drawWithFallback } from './pdfRasterBackend';
import { pdfRasterPool, PdfRasterPriority } from './pdfRasterPool';

export function computeClipCaptureScale(width: number, height: number, dpr: number): number {
  const target = Math.min(4, Math.max(3.5, Math.ceil((dpr || 1) * 2.5)));
  return Math.min(target, 2800 / Math.max(1, width), 2800 / Math.max(1, height));
}

export function releaseCanvas(canvas: HTMLCanvasElement) {
  canvas.width = 0;
  canvas.height = 0;
}

export async function capturePdfRegionToDataUrl(pdf: PDFDocumentProxy, page: PDFPageProxy, rect: BBox, dpr: number,
  signal: AbortSignal, getRaster?: () => { canvas: HTMLCanvasElement; scale: number } | null): Promise<string> {
  const width = Math.max(1, rect.maxX - rect.minX);
  const height = Math.max(1, rect.maxY - rect.minY);
  const scale = computeClipCaptureScale(width, height, dpr);
  const pixelWidth = Math.min(2800, Math.ceil(width * scale));
  const pixelHeight = Math.min(2800, Math.ceil(height * scale));
  const releasePage = retainPdfPage(page);
  try {
    signal.throwIfAborted();
    return await pdfRasterPool.schedule({
      pixels: pixelWidth * pixelHeight,
      priority: getRaster ? PdfRasterPriority.Clip : PdfRasterPriority.Background,
      signal,
      run: async (renderSignal) => {
        const output = document.createElement('canvas');
        output.width = pixelWidth;
        output.height = pixelHeight;
        try {
          const raster = getRaster?.();
          if (raster && raster.scale >= scale * 0.98) {
            const rasterScale = raster.scale;
            output.getContext('2d')?.drawImage(raster.canvas,
              rect.minX * rasterScale, rect.minY * rasterScale, width * rasterScale, height * rasterScale,
              0, 0, width * scale, height * scale);
          } else {
            await drawWithFallback(page, {
              canvas: output,
              viewport: page.getViewport({ scale, offsetX: -rect.minX * scale, offsetY: -rect.minY * scale }),
            }, renderSignal, pdf);
          }
          renderSignal.throwIfAborted();
          return output.toDataURL('image/png');
        } finally {
          releaseCanvas(output);
        }
      },
    }).promise;
  } finally {
    releasePage();
  }
}
