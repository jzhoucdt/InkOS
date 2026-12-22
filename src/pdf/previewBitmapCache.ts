import type { CanvasPageFrame } from '../types/ink';
import { releaseCanvas } from './pdfClipCapture';
import type { PdfRasterSurface } from './pdfRasterPool';

export const PREVIEW_BITMAP_CACHE_CAPACITY = 6;

export interface PreviewBitmapMetadata {
  page: number;
  zoom: number;
  sourceSha?: string;
  revision: string | number;
  backend?: 'pdfjs' | 'pdfium' | 'pending';
  invalidated?: boolean;
}

export interface PreviewBitmap<TCanvas extends HTMLCanvasElement = HTMLCanvasElement> {
  canvas: TCanvas;
  metadata: PreviewBitmapMetadata;
  /** The raster pool owns the pixels and removes this entry when it releases them. */
  borrowed?: boolean;
  /** Pool surface currently owning this bitmap when backed by pdfRasterPool. */
  surface?: PdfRasterSurface;
  /** Releases the backing pool surface when this unmounted cache entry is evicted or invalidated. */
  releasePool?: () => void;
}

/** Shared least-recently-used cache for rendered page bitmaps. */
export class PreviewBitmapCache<TCanvas extends HTMLCanvasElement = HTMLCanvasElement> {
  private readonly entries = new Map<string, PreviewBitmap<TCanvas>>();

  constructor(readonly capacity = PREVIEW_BITMAP_CACHE_CAPACITY,
    private readonly release: (canvas: TCanvas) => void = releaseCanvas) {}

  get size(): number { return this.entries.size; }

  get(docId: string, page: number, expected?: Partial<PreviewBitmapMetadata>): PreviewBitmap<TCanvas> | undefined {
    const key = this.key(docId, page);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.metadata.invalidated || (expected && Object.entries(expected).some(([field, value]) =>
      value !== undefined && entry.metadata[field as keyof PreviewBitmapMetadata] !== value))) {
      this.deleteKey(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  set(docId: string, bitmap: PreviewBitmap<TCanvas>): void {
    const key = this.key(docId, bitmap.metadata.page);
    const previous = this.entries.get(key);
    if (previous && previous.canvas !== bitmap.canvas) this.deleteKey(key);
    this.entries.delete(key);
    this.entries.set(key, bitmap);
    while (this.entries.size > this.capacity) this.deleteKey(this.entries.keys().next().value!);
  }

  delete(docId: string, page: number, canvas: TCanvas): void {
    const key = this.key(docId, page);
    if (this.entries.get(key)?.canvas === canvas) this.deleteKey(key);
  }

  invalidate(docId: string, page?: number): void {
    for (const [key, entry] of this.entries) {
      if (key.startsWith(`${docId}:`) && (page === undefined || entry.metadata.page === page)) {
        this.deleteKey(key);
      }
    }
  }

  clear(): void {
    for (const key of this.entries.keys()) this.deleteKey(key);
  }

  private key(docId: string, page: number): string { return `${docId}:${page}`; }

  private deleteKey(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    if (entry.releasePool) entry.releasePool();
    else if (!entry.borrowed) this.release(entry.canvas);
  }
}

export const previewBitmapCache = new PreviewBitmapCache();

export function pageFrameBitmapKey(docId: string): string {
  return `canvas-page-frame:${docId}`;
}

export function cachedPageFrameCanvas(frame: Pick<CanvasPageFrame, 'docId' | 'page'>): HTMLCanvasElement | undefined {
  return previewBitmapCache.get(pageFrameBitmapKey(frame.docId), frame.page)?.canvas;
}
