import RBush from 'rbush';
import type { BBox, SnappedShape, Stroke, StrokePoint } from '../types/ink';
import { activeRulerSnap, smoothPoints } from './pressure';
import { pointInShapeFill, shapeStrokePaths } from './shapeStroke';

type Point = Pick<StrokePoint, 'x' | 'y'>;

interface IndexedStroke extends BBox {
  stroke: Stroke;
}

interface EraserSegment extends BBox {
  start: Point;
  end: Point;
}

interface Interval {
  start: number;
  end: number;
}

const EPSILON = 1e-10;

/** Returns the bounds of the sampled centerline with optional canvas-unit padding. */
export function computePointsBBox(points: readonly Point[], padding = 0): BBox {
  if (points.length === 0) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  }

  let { x: minX, y: minY } = points[0];
  let maxX = minX;
  let maxY = minY;

  for (const { x, y } of points) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }

  const inset = Number.isFinite(padding) ? Math.max(0, padding) : 0;
  return { minX: minX - inset, minY: minY - inset, maxX: maxX + inset, maxY: maxY + inset };
}

function snappedPaths(shape: SnappedShape): readonly (readonly Point[])[] {
  const { kind, points, center, rx, ry = rx, angle = 0 } = shape;
  if (kind === 'line') return [points];
  if (kind === 'arrow') {
    const [tail, tip, firstWing, secondWing] = points;
    return points.length === 4 ? [[tail, tip], [firstWing, tip, secondWing]] : [points];
  }

  if ((kind === 'circle' || kind === 'ellipse') && center && rx !== undefined && ry !== undefined) {
    const cosAngle = Math.cos(angle);
    const sinAngle = Math.sin(angle);
    const segmentCount = Math.min(256, Math.max(64, Math.ceil(Math.sqrt(Math.max(rx, ry)) * 8)));
    const perimeter = Array.from({ length: segmentCount }, (_, index) => {
      const radians = (index / segmentCount) * 2 * Math.PI;
      const x = Math.cos(radians) * rx;
      const y = Math.sin(radians) * ry;
      return { x: center.x + x * cosAngle - y * sinAngle, y: center.y + x * sinAngle + y * cosAngle };
    });
    return [[...perimeter, perimeter[0]]];
  }

  return [points.length > 1 ? [...points, points[0]] : points];
}

export function strokePaths(stroke: Stroke): readonly (readonly Point[])[] {
  if (stroke.shape) return shapeStrokePaths(stroke.shape);
  if (stroke.snappedShape) return snappedPaths(stroke.snappedShape);
  const ruler = activeRulerSnap(stroke);
  return ruler ? [[ruler.start, ruler.end]] : [stroke.points];
}

function squaredDistanceToSegment(point: Point, start: Point, end: Point): number {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const lengthSquared = dx * dx + dy * dy;
  const projection = lengthSquared === 0 ? 0 :
    Math.min(1, Math.max(0, ((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared));
  return (point.x - start.x - projection * dx) ** 2 + (point.y - start.y - projection * dy) ** 2;
}

/** Indexes stroke bounds for coarse visibility queries and centerlines for precise eraser hits. */
export class StrokeSpatialIndex {
  private readonly tree = new RBush<IndexedStroke>();
  private readonly items = new Map<string, IndexedStroke>();

  constructor(strokes: readonly Stroke[] = []) {
    this.load(strokes);
  }

  /** Adds a stroke or updates the indexed geometry for an existing ID. */
  insert(stroke: Stroke): void {
    this.remove(stroke.id);
    const item = { ...stroke.bbox, stroke };
    this.items.set(stroke.id, item);
    this.tree.insert(item);
  }

  /** Bulk-adds strokes, replacing any existing entries with the same IDs. */
  load(strokes: readonly Stroke[]): void {
    this.tree.clear();
    this.items.clear();
    const entries = new Map<string, IndexedStroke>();
    for (const stroke of strokes) {
      entries.set(stroke.id, { ...stroke.bbox, stroke });
    }
    for (const [id, item] of entries) this.items.set(id, item);
    this.tree.load([...entries.values()]);
  }

  remove(id: string): void {
    const item = this.items.get(id);
    if (item) {
      this.tree.remove(item);
      this.items.delete(id);
    }
  }

  get(id: string): Stroke | undefined {
    return this.items.get(id)?.stroke;
  }

  clear(): void {
    this.tree.clear();
    this.items.clear();
  }

  queryViewport(bbox: BBox): Stroke[] {
    return this.tree.search(bbox).map(({ stroke }) => stroke);
  }

  /** Finds strokes whose centerline intersects a circle in canvas coordinates. */
  hitTestPoint(x: number, y: number, radius: number): Stroke[] {
    if (!Number.isFinite(radius) || radius < 0) return [];

    const point = { x, y };
    return this.queryViewport(computePointsBBox([point], radius)).filter((stroke) => {
      const shape = stroke.shape;
      if (shape && (shape.fillMode !== 'stroke' || shape.maskReveal) && pointInShapeFill(shape, point)) return true;
      const radiusSquared = (radius + (shape?.strokeWidth ?? 0) / 2) ** 2;
      return strokePaths(stroke).some((path) => path.some((start, index) =>
        squaredDistanceToSegment(point, start, path[index + 1] ?? start) <= radiusSquared,
      ));
    });
  }
}

function circleInterval(start: Point, end: Point, center: Point, radius: number): Interval | null {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const x = start.x - center.x;
  const y = start.y - center.y;
  const lengthSquared = dx * dx + dy * dy;
  const radiusSquared = radius * radius;
  if (lengthSquared === 0) {
    return x * x + y * y <= radiusSquared ? { start: 0, end: 1 } : null;
  }

  const projection = -(x * dx + y * dy) / lengthSquared;
  const distanceSquared = (x * dy - y * dx) ** 2 / lengthSquared;
  if (distanceSquared > radiusSquared) return null;

  const halfSpan = Math.sqrt((radiusSquared - distanceSquared) / lengthSquared);
  return { start: Math.max(0, projection - halfSpan), end: Math.min(1, projection + halfSpan) };
}

function coordinateInterval(value: number, delta: number, min: number, max: number): Interval | null {
  if (delta === 0) return value >= min && value <= max ? { start: 0, end: 1 } : null;
  const first = (min - value) / delta;
  const second = (max - value) / delta;
  return { start: Math.max(0, Math.min(first, second)), end: Math.min(1, Math.max(first, second)) };
}

/** Finds intersections with the swept circle by clipping against its rectangle and end caps. */
function capsuleIntervals(start: Point, end: Point, eraser: EraserSegment, radius: number): Interval[] {
  const dx = eraser.end.x - eraser.start.x;
  const dy = eraser.end.y - eraser.start.y;
  const length = Math.hypot(dx, dy);
  const firstCap = circleInterval(start, end, eraser.start, radius);
  const intervals = firstCap ? [firstCap] : [];
  if (length === 0) return intervals;

  const secondCap = circleInterval(start, end, eraser.end, radius);
  if (secondCap) intervals.push(secondCap);

  const alongX = dx / length;
  const alongY = dy / length;
  const x = start.x - eraser.start.x;
  const y = start.y - eraser.start.y;
  const travelX = end.x - start.x;
  const travelY = end.y - start.y;
  const along = coordinateInterval(x * alongX + y * alongY, travelX * alongX + travelY * alongY, 0, length);
  const across = coordinateInterval(y * alongX - x * alongY, travelY * alongX - travelX * alongY, -radius, radius);
  if (along && across) {
    intervals.push({ start: Math.max(along.start, across.start), end: Math.min(along.end, across.end) });
  }

  return intervals;
}

function interpolatePoint(start: StrokePoint, end: StrokePoint, fraction: number): StrokePoint {
  if (fraction <= 0) return start;
  if (fraction >= 1) return end;
  return {
    x: start.x + (end.x - start.x) * fraction,
    y: start.y + (end.y - start.y) * fraction,
    pressure: start.pressure + (end.pressure - start.pressure) * fraction,
    tiltX: start.tiltX + (end.tiltX - start.tiltX) * fraction,
    tiltY: start.tiltY + (end.tiltY - start.tiltY) * fraction,
    timestamp: start.timestamp + (end.timestamp - start.timestamp) * fraction,
  };
}

function resampleFragment(points: StrokePoint[], maxStep: number, minimumLength: number): StrokePoint[] {
  if (points.length === 1) return points; // A surviving dot from the original geometry.

  const resampled = [points[0]];
  let length = 0;
  for (let index = 1; index < points.length; index += 1) {
    const start = points[index - 1];
    const end = points[index];
    const distance = Math.hypot(end.x - start.x, end.y - start.y);
    length += distance;
    const steps = Math.ceil(distance / maxStep);
    for (let step = 1; step < steps; step += 1) {
      resampled.push(interpolatePoint(start, end, step / steps));
    }
    resampled.push(end);
  }
  return length > minimumLength ? resampled : [];
}

function toStrokePoints(path: readonly Point[], samples: StrokePoint[]): StrokePoint[] {
  if (samples.length === 0) {
    return path.map((point) => ({ ...point, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 0 }));
  }

  return path.map(({ x, y }, index) => {
    const sampleIndex = (index / Math.max(1, path.length - 1)) * (samples.length - 1);
    const before = Math.floor(sampleIndex);
    const sample = interpolatePoint(samples[before], samples[Math.ceil(sampleIndex)], sampleIndex - before);
    return { ...sample, x, y };
  });
}

function mergeIntervals(intervals: Interval[]): Interval[] {
  const merged: Interval[] = [];
  intervals.sort((a, b) => a.start - b.start);
  for (const interval of intervals) {
    if (interval.end - interval.start <= EPSILON) continue;

    const last = merged.at(-1);
    if (last && interval.start <= last.end + EPSILON) last.end = Math.max(last.end, interval.end);
    else merged.push(interval);
  }
  return merged;
}

const LINEAR_ERASER_SEGMENT_LIMIT = 16;

export interface EraserSegmentIndex {
  readonly points: readonly Point[];
  readonly segments: readonly EraserSegment[];
  readonly tree: RBush<EraserSegment> | null;
}

/** Precomputes unpadded eraser segment bounds (and an R-tree for larger batches) once per move batch. */
export function createEraserSegmentIndex(eraserPoints: readonly Point[]): EraserSegmentIndex {
  if (eraserPoints.length === 0) {
    return { points: eraserPoints, segments: [], tree: null };
  }
  const segmentCount = Math.max(1, eraserPoints.length - 1);
  const segments = new Array<EraserSegment>(segmentCount);
  for (let index = 0; index < segmentCount; index += 1) {
    const start = eraserPoints[index];
    const end = eraserPoints[index + 1] ?? start;
    segments[index] = {
      minX: start.x < end.x ? start.x : end.x,
      minY: start.y < end.y ? start.y : end.y,
      maxX: start.x > end.x ? start.x : end.x,
      maxY: start.y > end.y ? start.y : end.y,
      start,
      end,
    };
  }
  let tree: RBush<EraserSegment> | null = null;
  if (segmentCount > LINEAR_ERASER_SEGMENT_LIMIT) {
    tree = new RBush<EraserSegment>();
    tree.load(segments);
  }
  return { points: eraserPoints, segments, tree };
}

/** Subtracts a pre-indexed eraser batch's swept circle from a stroke's centerline in canvas coordinates. */
export function sliceStrokeByEraserBatch(stroke: Stroke, eraser: EraserSegmentIndex, radius: number): Stroke[] {
  if (eraser.segments.length === 0 || !Number.isFinite(radius) || radius < 0) return [stroke];

  if (stroke.shape && (stroke.shape.fillMode !== 'stroke' || stroke.shape.maskReveal) &&
    eraser.points.some((point) => pointInShapeFill(stroke.shape!, point))) return [];
  const ruler = activeRulerSnap(stroke);
  const paths = stroke.snappedShape || stroke.shape
    ? strokePaths(stroke).map((path) => toStrokePoints(path, stroke.points))
    : [ruler ? smoothPoints(stroke.points, stroke.brush.smoothing, ruler) : stroke.points];
  const fragments: StrokePoint[][] = [];
  const queryBox: BBox = { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  const radiusSquared = radius * radius;
  const { segments, tree } = eraser;
  let cut = false;

  for (const path of paths) {
    const pathFragments: StrokePoint[][] = [];
    if (path.length === 1) {
      const [point] = path;
      const minX = point.x - radius;
      const minY = point.y - radius;
      const maxX = point.x + radius;
      const maxY = point.y + radius;
      let erased = false;
      if (tree) {
        queryBox.minX = minX;
        queryBox.minY = minY;
        queryBox.maxX = maxX;
        queryBox.maxY = maxY;
        const hits = tree.search(queryBox);
        for (let i = 0; i < hits.length; i += 1) {
          if (squaredDistanceToSegment(point, hits[i].start, hits[i].end) <= radiusSquared) {
            erased = true;
            break;
          }
        }
      } else {
        for (let i = 0; i < segments.length; i += 1) {
          const segment = segments[i];
          if (segment.maxX < minX || segment.minX > maxX || segment.maxY < minY || segment.minY > maxY) continue;
          if (squaredDistanceToSegment(point, segment.start, segment.end) <= radiusSquared) {
            erased = true;
            break;
          }
        }
      }
      if (erased) cut = true;
      else pathFragments.push(path);
    }

    let active: StrokePoint[] = [];
    for (let index = 1; index < path.length; index += 1) {
      const start = path[index - 1];
      const end = path[index];
      const minX = (start.x < end.x ? start.x : end.x) - radius;
      const minY = (start.y < end.y ? start.y : end.y) - radius;
      const maxX = (start.x > end.x ? start.x : end.x) + radius;
      const maxY = (start.y > end.y ? start.y : end.y) + radius;

      const rawIntervals: Interval[] = [];
      if (tree) {
        queryBox.minX = minX;
        queryBox.minY = minY;
        queryBox.maxX = maxX;
        queryBox.maxY = maxY;
        const hits = tree.search(queryBox);
        for (let i = 0; i < hits.length; i += 1) {
          const hitIntervals = capsuleIntervals(start, end, hits[i], radius);
          for (let j = 0; j < hitIntervals.length; j += 1) rawIntervals.push(hitIntervals[j]);
        }
      } else {
        for (let i = 0; i < segments.length; i += 1) {
          const segment = segments[i];
          if (segment.maxX < minX || segment.minX > maxX || segment.maxY < minY || segment.minY > maxY) continue;
          const hitIntervals = capsuleIntervals(start, end, segment, radius);
          for (let j = 0; j < hitIntervals.length; j += 1) rawIntervals.push(hitIntervals[j]);
        }
      }

      if (rawIntervals.length === 0) {
        if (active.length === 0) active.push(start);
        active.push(end);
        continue;
      }

      const intervals = mergeIntervals(rawIntervals);
      let cursor = 0;
      for (const interval of intervals) {
        if (stroke.shape) return [];
        cut = true;
        if (interval.start > cursor) {
          if (active.length === 0) active.push(interpolatePoint(start, end, cursor));
          active.push(interpolatePoint(start, end, interval.start));
        }
        if (active.length > 0) pathFragments.push(active);
        active = [];
        cursor = interval.end;
      }

      if (cursor < 1) {
        if (active.length === 0) active.push(interpolatePoint(start, end, cursor));
        active.push(end);
      }
    }
    if (active.length > 0) pathFragments.push(active);

    const first = pathFragments[0];
    const last = pathFragments.at(-1);
    if (stroke.snappedShape && first && last && first !== last) {
      const start = path[0];
      const end = path[path.length - 1];
      if (start.x === end.x && start.y === end.y && first[0] === start && last.at(-1) === end) {
        pathFragments.pop();
        pathFragments[0] = toStrokePoints([...last, ...first.slice(1)], stroke.points);
      }
    }
    fragments.push(...pathFragments);
  }

  if (!cut) return [stroke];

  const { snappedShape: _snappedShape, rulerSnap: _rulerSnap, ...original } = stroke;
  const updatedAt = Date.now();
  const maxStep = Math.max(6, radius * 0.5);
  const minimumLength = Math.max(EPSILON, Math.min(stroke.brush.size, radius) * 0.25);
  return fragments.flatMap((fragment) => {
    const points = resampleFragment(fragment, maxStep, minimumLength);
    if (!points.length) return [];
    return [{
      ...original,
      id: globalThis.crypto.randomUUID(),
      points,
      bbox: computePointsBBox(points, stroke.brush.size / 2),
      dirty: true,
      updatedAt,
    }];
  });
}

/** Subtracts the eraser's swept circle from a stroke's centerline in canvas coordinates. */
export function sliceStrokeByEraser(stroke: Stroke, eraserPoints: readonly Point[], radius: number): Stroke[] {
  if (eraserPoints.length === 0 || !Number.isFinite(radius) || radius < 0) return [stroke];
  return sliceStrokeByEraserBatch(stroke, createEraserSegmentIndex(eraserPoints), radius);
}
