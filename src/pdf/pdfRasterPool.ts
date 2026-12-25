import { isWritingFrozen, subscribeWritingFreeze } from '../runtime/writingFreeze';

export const MAX_PDF_RASTER_PIXELS = 8_000_000;
export const MAX_PDF_RASTER_EDGE = 8192;
export const MAX_PDF_RASTER_IN_FLIGHT = 2;
export const MAX_PDF_POOL_PIXELS = 48_000_000;

export enum PdfRasterPriority {
  CachedPreview = -1,
  Background = 0,
  Thumbnail,
  Overscan,
  Visible,
  FocusedPane,
  FocusedPage,
  Clip,
}

export interface PdfRasterSurface {
  priority: PdfRasterPriority;
}

type DisposeRaster = (evicted: boolean) => void;
interface RasterJob {
  pixels: number;
  priority: PdfRasterPriority;
  surface?: PdfRasterSurface;
  execute: () => Promise<void>;
}

interface RasterRequest<T> {
  pixels: number;
  priority: PdfRasterPriority;
  surface?: PdfRasterSurface;
  signal: AbortSignal;
  run: (signal: AbortSignal, retain: (dispose: DisposeRaster) => void) => Promise<T> | T;
}

export class PdfRasterPool {
  private readonly queue: RasterJob[] = [];
  private readonly active = new Set<RasterJob>();
  private readonly retained = new Map<PdfRasterSurface, { pixels: number; dispose: DisposeRaster }>();
  private pumpScheduled = false;
  private unsubscribeFreeze?: () => void;

  constructor(
    readonly maxInFlight: number,
    readonly maxPixels: number,
    readonly replacementPixels: number,
  ) {}

  get usage() {
    let retainedPixels = 0;
    let inFlightPixels = 0;
    for (const raster of this.retained.values()) retainedPixels += raster.pixels;
    for (const job of this.active) inFlightPixels += job.pixels;
    return {
      inFlight: this.active.size,
      queued: this.queue.length,
      retainedPixels,
      inFlightPixels,
      totalPixels: retainedPixels + inFlightPixels,
    };
  }

  setPriority(surface: PdfRasterSurface, priority: PdfRasterPriority) {
    surface.priority = priority;
    this.wake();
  }

  release(surface: PdfRasterSurface) {
    this.drop(surface, false);
    this.wake();
  }

  transfer(from: PdfRasterSurface, to: PdfRasterSurface, dispose: DisposeRaster): boolean {
    const raster = this.retained.get(from);
    if (!raster) return false;
    if (from !== to) {
      this.drop(to, false);
      this.retained.delete(from);
    }
    this.retained.set(to, { pixels: raster.pixels, dispose });
    this.wake();
    return true;
  }

  schedule<T>({ pixels, priority, surface, signal, run }: RasterRequest<T>): { promise: Promise<T> } {
    const promise = new Promise<T>((resolve, reject) => {
      signal.throwIfAborted();
      if (!Number.isSafeInteger(pixels) || pixels < 1 || pixels > this.maxPixels ||
        (surface && pixels > this.maxPixels - this.replacementPixels)) {
        throw new RangeError('PDF raster exceeds the pixel budget');
      }
      const job: RasterJob = { pixels, priority, surface, execute: async () => {
        signal.removeEventListener('abort', cancelQueued);
        try {
          signal.throwIfAborted();
          const result = await run(signal, retain);
          signal.throwIfAborted();
          resolve(result);
        } catch (error) {
          reject(error);
        } finally {
          this.active.delete(job);
          this.wake();
        }
      } };
      const retain = (dispose: DisposeRaster) => {
        signal.throwIfAborted();
        if (!surface || !job.pixels || !this.active.has(job)) throw new Error('No active PDF raster to retain');
        this.drop(surface, false);
        this.retained.set(surface, { pixels: job.pixels, dispose });
        job.pixels = 0;
      };
      const cancelQueued = () => {
        const index = this.queue.indexOf(job);
        if (index < 0) return;
        this.queue.splice(index, 1);
        reject(signal.reason);
        this.wake();
      };
      this.queue.push(job);
      signal.addEventListener('abort', cancelQueued, { once: true });
      this.wake();
    });
    return { promise };
  }

  private drop(surface: PdfRasterSurface, evicted: boolean) {
    const raster = this.retained.get(surface);
    if (!raster) return;
    this.retained.delete(surface);
    raster.dispose(evicted);
  }

  private wake() {
    if (this.pumpScheduled) return;
    this.pumpScheduled = true;
    // Collect requests and priority updates from the same React commit.
    queueMicrotask(() => {
      this.pumpScheduled = false;
      this.pump();
    });
  }

  private pump() {
    const priority = (job: RasterJob) => job.surface?.priority ?? job.priority;
    this.queue.sort((a, b) => priority(b) - priority(a));
    while (this.queue.length && this.active.size < this.maxInFlight) {
      const frozen = isWritingFrozen();
      const index = this.queue.findIndex((job) => {
        const current = priority(job);
        return (!frozen || current > PdfRasterPriority.Thumbnail) && this.makeRoom(job, current);
      });
      if (index < 0) break;
      const [job] = this.queue.splice(index, 1);
      this.active.add(job);
      void job.execute();
    }
    if (this.queue.length && isWritingFrozen()) {
      this.unsubscribeFreeze ??= subscribeWritingFreeze((frozen) => {
        if (!frozen) this.wake();
      });
    } else {
      this.unsubscribeFreeze?.();
      this.unsubscribeFreeze = undefined;
    }
  }

  private makeRoom(job: RasterJob, priority: PdfRasterPriority) {
    if (priority <= PdfRasterPriority.Thumbnail && this.maxInFlight > 1 &&
      [...this.active].some((running) => running.priority <= PdfRasterPriority.Thumbnail)) return false;
    const activeSurfaces = new Set<PdfRasterSurface>();
    let pendingGrowth = 0;
    const growth = (candidate: RasterJob, surface: PdfRasterSurface) =>
      Math.max(0, candidate.pixels - (this.retained.get(surface)?.pixels ?? 0));
    for (const running of this.active) {
      if (!running.surface) continue;
      if (running.surface === job.surface) return false;
      activeSurfaces.add(running.surface);
      pendingGrowth += growth(running, running.surface);
    }
    const { totalPixels, retainedPixels } = this.usage;
    // Keep room for one new full-size raster even when the display cache is full.
    const displayOverflow = job.surface ? retainedPixels + pendingGrowth + growth(job, job.surface) -
      (this.maxPixels - this.replacementPixels) : 0;
    let needed = Math.max(totalPixels + job.pixels - this.maxPixels, displayOverflow);
    if (needed <= 0) return true;

    const candidates: Array<{ surface: PdfRasterSurface; pixels: number }> = [];
    for (const [surface, raster] of this.retained) {
      if (surface === job.surface || activeSurfaces.has(surface) ||
        surface.priority > PdfRasterPriority.Overscan || surface.priority >= priority) continue;
      candidates.push({ surface, pixels: raster.pixels });
    }
    candidates.sort((a, b) => a.surface.priority - b.surface.priority);

    const victims: PdfRasterSurface[] = [];
    for (const candidate of candidates) {
      victims.push(candidate.surface);
      needed -= candidate.pixels;
      if (needed <= 0) break;
    }
    if (needed > 0) return false;
    for (const victim of victims) this.drop(victim, true);
    return true;
  }
}

export const pdfRasterPool = new PdfRasterPool(MAX_PDF_RASTER_IN_FLIGHT, MAX_PDF_POOL_PIXELS, MAX_PDF_RASTER_PIXELS);

export function pdfRasterSize(width: number, height: number, dpr: number) {
  const density = Math.min(Math.max(1, dpr || 1), MAX_PDF_RASTER_EDGE / Math.max(width, height, 1),
    Math.sqrt(MAX_PDF_RASTER_PIXELS / Math.max(1, width * height)));
  const extent = (length: number, scale: number) => Math.min(MAX_PDF_RASTER_EDGE, Math.max(1, Math.ceil(length * scale)));
  const fits = (scale: number) => extent(width, scale) * extent(height, scale) <= MAX_PDF_RASTER_PIXELS;
  let scale = density;
  if (!fits(scale)) {
    // Test the rounded dimensions while preserving a single uniform render scale.
    scale = 0;
    let upper = density;
    for (let step = 0; step < 24; step++) {
      const middle = (scale + upper) / 2;
      if (fits(middle)) scale = middle;
      else upper = middle;
    }
  }
  return { width: extent(width, scale), height: extent(height, scale), density: scale };
}
