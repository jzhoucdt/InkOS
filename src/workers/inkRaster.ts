import { drawStroke } from '../canvas/strokeRenderer';
import { StrokeSegmentCache } from '../canvas/strokeSegmentCache';
import { shouldUseInkEngineV2 } from '../engine/v2';
import type { BBox, Stroke } from '../types/ink';
import { prepareStrokeGeometry, type PreparedStrokeGeometry } from './inkGeometry';

interface TileTransform {
  width: number;
  height: number;
  scale: number;
  translateX: number;
  translateY: number;
  darkPaper: boolean;
  previewLegacyWithV2?: boolean;
}

export interface InkRasterRequest extends TileTransform {
  strokes: readonly { stroke: Stroke; geometry?: PreparedStrokeGeometry; opacity?: number }[];
}

export interface InkRasterTile extends TileTransform {
  zoom: number;
  bounds: BBox;
  opacities?: readonly number[];
}

export interface InkRasterTileRequest {
  tile: InkRasterTile;
  strokes: readonly Stroke[];
  revision?: number;
}

export interface StrokeDelta {
  strokes: (Omit<Stroke, 'points'> & { pointCount: number })[];
  points: Float64Array;
  extended?: Map<number, Stroke['points'][number]>;
}

export type InkRasterMessage =
  | { id: number; request: InkRasterRequest }
  | { kind: 'delete'; strokeIds: string[] }
  | { kind: 'render'; id: number; tile: InkRasterTile; strokeIds: string[]; delta?: StrokeDelta };
export type InkRasterResponse = { id: number } & (
  | { kind: 'bitmap'; bitmap: ImageBitmap }
  | { kind: 'missing'; strokeIds: string[] }
  | { kind: 'error' });

const pointStride = 6;
export const maxCachedRasterStrokes = 4096;

export function trimRasterCache<Value>(
  cache: Map<string, Value>,
  protectedIds: ReadonlySet<string> = new Set(),
  maxEntries = maxCachedRasterStrokes,
): void {
  const limit = Math.max(maxEntries, protectedIds.size);
  if (cache.size <= limit) return;
  for (const id of cache.keys()) {
    if (protectedIds.has(id)) continue;
    cache.delete(id);
    if (cache.size <= limit) break;
  }
}

function isExtendedPoint(point: Stroke['points'][number]): boolean {
  if (typeof point.x !== 'number' || typeof point.y !== 'number' || typeof point.pressure !== 'number' ||
    typeof point.tiltX !== 'number' || typeof point.tiltY !== 'number' || typeof point.timestamp !== 'number') {
    return true;
  }
  let count = 0;
  for (const key in point) {
    if (key !== 'x' && key !== 'y' && key !== 'pressure' && key !== 'tiltX' && key !== 'tiltY' && key !== 'timestamp') {
      return true;
    }
    count++;
  }
  return count !== pointStride;
}

export function packRasterStrokes(changes: readonly Stroke[]): StrokeDelta {
  let totalPoints = 0;
  for (let index = 0; index < changes.length; index++) totalPoints += changes[index].points.length;
  const buffer = new Float64Array(totalPoints * pointStride);
  let extended: StrokeDelta['extended'];
  let offset = 0;
  const strokes = new Array<Omit<Stroke, 'points'> & { pointCount: number }>(changes.length);
  for (let index = 0; index < changes.length; index++) {
    const { points, ...stroke } = changes[index];
    for (let pointIndex = 0; pointIndex < points.length; pointIndex++) {
      const point = points[pointIndex];
      if (isExtendedPoint(point)) {
        (extended ??= new Map()).set(offset, point);
      }
      buffer[offset] = point.x;
      buffer[offset + 1] = point.y;
      buffer[offset + 2] = point.pressure;
      buffer[offset + 3] = point.tiltX;
      buffer[offset + 4] = point.tiltY;
      buffer[offset + 5] = point.timestamp;
      offset += pointStride;
    }
    strokes[index] = { ...stroke, pointCount: points.length };
  }
  return { strokes, points: buffer, extended };
}

interface CachedStroke {
  stroke: Stroke;
  zoom?: number;
  engineV2?: boolean;
  geometry?: PreparedStrokeGeometry;
}

export class InkRasterCache {
  private readonly strokes = new Map<string, CachedStroke>();
  private readonly segments = new StrokeSegmentCache();

  remove(strokeIds: string[]): void {
    for (const id of strokeIds) this.strokes.delete(id);
  }

  clear(): void {
    this.strokes.clear();
    this.segments.clear();
  }

  private apply({ strokes, points: buffer, extended }: StrokeDelta): void {
    let offset = 0;
    for (const { pointCount, ...stroke } of strokes) {
      const points: Stroke['points'] = new Array(pointCount);
      for (let index = 0; index < pointCount; index++) {
        points[index] = extended?.get(offset) ?? { x: buffer[offset], y: buffer[offset + 1], pressure: buffer[offset + 2],
          tiltX: buffer[offset + 3], tiltY: buffer[offset + 4], timestamp: buffer[offset + 5] };
        offset += pointStride;
      }
      this.strokes.set(stroke.id, { stroke: { ...stroke, points } });
    }
  }

  render({ id, tile, strokeIds, delta }: Extract<InkRasterMessage, { kind: 'render' }>): InkRasterResponse {
    if (delta) this.apply(delta);
    const missing: string[] = [];
    const entries: CachedStroke[] = [];
    for (const strokeId of strokeIds) {
      const entry = this.strokes.get(strokeId);
      if (!entry) {
        missing.push(strokeId);
        continue;
      }
      this.strokes.delete(strokeId);
      this.strokes.set(strokeId, entry);
      entries.push(entry);
    }
    trimRasterCache(this.strokes, new Set(strokeIds));
    if (missing.length) return { id, kind: 'missing', strokeIds: missing };
    const { bounds, zoom, opacities, previewLegacyWithV2 = false } = tile;
    const strokes = entries.map((entry, index) => {
      const { stroke } = entry;
      let geometry = this.segments.get(stroke, zoom, bounds);
      if (!geometry) {
        const engineV2 = shouldUseInkEngineV2(stroke, previewLegacyWithV2);
        if (entry.zoom !== zoom || entry.engineV2 !== engineV2) {
          entry.geometry = prepareStrokeGeometry(stroke, zoom, { previewLegacyWithV2 });
          entry.zoom = zoom;
          entry.engineV2 = engineV2;
        }
        geometry = entry.geometry;
      }
      return { stroke, geometry, opacity: opacities?.[index] };
    });
    return { id, kind: 'bitmap', bitmap: rasterizeInkTile({ ...tile, strokes }, true) };
  }
}

let scratchCtor: typeof OffscreenCanvas | undefined;
let scratchCanvas: OffscreenCanvas | undefined;
let scratchCtx: OffscreenCanvasRenderingContext2D | null = null;
let scratchWidth = 0;
let scratchHeight = 0;

function acquireScratchCanvas(width: number, height: number): { canvas: OffscreenCanvas; ctx: OffscreenCanvasRenderingContext2D } {
  if (!scratchCanvas || !scratchCtx || scratchCtor !== OffscreenCanvas) {
    scratchCtor = OffscreenCanvas;
    scratchCanvas = new OffscreenCanvas(width, height);
    scratchCtx = scratchCanvas.getContext('2d');
    if (!scratchCtx) {
      scratchCanvas = undefined;
      scratchWidth = 0;
      scratchHeight = 0;
      throw new Error('OffscreenCanvas 2D context unavailable');
    }
    scratchWidth = width;
    scratchHeight = height;
  } else if (scratchWidth !== width || scratchHeight !== height) {
    scratchCanvas.width = width;
    scratchCanvas.height = height;
    scratchWidth = width;
    scratchHeight = height;
  }
  return { canvas: scratchCanvas, ctx: scratchCtx };
}

export function rasterizeInkTile(request: InkRasterRequest, cachePaths = false): ImageBitmap {
  const { width, height, scale, translateX, translateY, darkPaper, strokes, previewLegacyWithV2 = false } = request;
  const { canvas, ctx } = acquireScratchCanvas(width, height);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect?.(0, 0, width, height);
  ctx.setTransform(scale, 0, 0, scale, translateX, translateY);
  for (const { stroke, geometry, opacity = 1 } of strokes) {
    if (opacity > 0) {
      const prepared = geometry ?? (previewLegacyWithV2 && stroke.engineVersion === undefined && shouldUseInkEngineV2(stroke, true)
        ? prepareStrokeGeometry(stroke, 1, { previewLegacyWithV2 }) : undefined);
      drawStroke(ctx, stroke, darkPaper, cachePaths, prepared, opacity);
    }
  }
  return canvas.transferToImageBitmap();
}
