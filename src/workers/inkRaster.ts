import { drawStroke } from '../canvas/strokeRenderer';
import { StrokeSegmentCache } from '../canvas/strokeSegmentCache';
import type { BBox, Stroke } from '../types/ink';
import { prepareStrokeGeometry, type PreparedStrokeGeometry } from './inkGeometry';

interface TileTransform {
  width: number;
  height: number;
  scale: number;
  translateX: number;
  translateY: number;
  darkPaper: boolean;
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

const pointFields = ['x', 'y', 'pressure', 'tiltX', 'tiltY', 'timestamp'] as const;
const pointStride = pointFields.length;
export const maxCachedRasterStrokes = 4096;

export function trimRasterCache<Value>(cache: Map<string, Value>, protectedIds: ReadonlySet<string> = new Set()): void {
  if (cache.size <= maxCachedRasterStrokes) return;
  for (const id of cache.keys()) {
    if (protectedIds.has(id)) continue;
    cache.delete(id);
    if (cache.size <= maxCachedRasterStrokes) break;
  }
}

export function packRasterStrokes(changes: readonly Stroke[]): StrokeDelta {
  const buffer = new Float64Array(changes.reduce((total, stroke) => total + stroke.points.length, 0) * pointStride);
  let extended: StrokeDelta['extended'];
  let offset = 0;
  const strokes = changes.map(({ points, ...stroke }) => {
    for (const point of points) {
      if (Object.keys(point).length !== pointStride || pointFields.some((key) => typeof point[key] !== 'number')) {
        (extended ??= new Map()).set(offset, point);
      }
      buffer[offset++] = point.x;
      buffer[offset++] = point.y;
      buffer[offset++] = point.pressure;
      buffer[offset++] = point.tiltX;
      buffer[offset++] = point.tiltY;
      buffer[offset++] = point.timestamp;
    }
    return { ...stroke, pointCount: points.length };
  });
  return { strokes, points: buffer, extended };
}

interface CachedStroke {
  stroke: Stroke;
  zoom?: number;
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
    const { bounds, zoom, opacities } = tile;
    const strokes = entries.map((entry, index) => {
      const { stroke } = entry;
      let geometry = this.segments.get(stroke, zoom, bounds);
      if (!geometry) {
        if (entry.zoom !== zoom) {
          entry.geometry = prepareStrokeGeometry(stroke, zoom);
          entry.zoom = zoom;
        }
        geometry = entry.geometry;
      }
      return { stroke, geometry, opacity: opacities?.[index] };
    });
    return { id, kind: 'bitmap', bitmap: rasterizeInkTile({ ...tile, strokes }, true) };
  }
}

export function rasterizeInkTile(request: InkRasterRequest, cachePaths = false): ImageBitmap {
  const { width, height, scale, translateX, translateY, darkPaper, strokes } = request;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('OffscreenCanvas 2D context unavailable');
  ctx.setTransform(scale, 0, 0, scale, translateX, translateY);
  for (const { stroke, geometry, opacity = 1 } of strokes) {
    if (opacity > 0) drawStroke(ctx, stroke, darkPaper, cachePaths, geometry, opacity);
  }
  return canvas.transferToImageBitmap();
}
