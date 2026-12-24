import RBush from 'rbush';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BBox, SnappedShape, Stroke, StrokePoint } from '../../types/ink';
import { activeRulerSnap, smoothPoints } from '../pressure';
import { pointInShapeFill, shapeStrokePaths } from '../shapeStroke';
import {
  computePointsBBox, createEraserSegmentIndex, sliceStrokeByEraser, sliceStrokeByEraserBatch, StrokeSpatialIndex,
} from '../spatialIndex';

function point(x: number, y: number, pressure = 0.5, timestamp = 0): StrokePoint {
  return { x, y, pressure, timestamp, tiltX: 0, tiltY: 0 };
}

function stroke(id: string, points: StrokePoint[]): Stroke {
  return {
    id,
    targetId: 'board:sample',
    layerId: 'main',
    brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#111111', size: 2, opacity: 1, smoothing: 0 },
    points,
    bbox: computePointsBBox(points, 1),
    cluster_id: 'C1',
    dirty: false,
    createdAt: 1,
    updatedAt: 2,
  };
}

describe('computePointsBBox', () => {
  it('handles negative coordinates, padding, and empty input', () => {
    expect(computePointsBBox([point(4, -9), point(-6, 8)], 2)).toEqual({ minX: -8, minY: -11, maxX: 6, maxY: 10 });
    expect(computePointsBBox([], 5)).toEqual({ minX: 0, minY: 0, maxX: 0, maxY: 0 });
  });
});

describe('StrokeSpatialIndex', () => {
  it('returns viewport overlaps and tracks replacement, removal and clearing', () => {
    const first = stroke('s1', [point(-2, 5), point(8, 5)]);
    const second = stroke('s2', [point(20, 20)]);
    const index = new StrokeSpatialIndex([first, second]);
    const viewport = { minX: 0, minY: 0, maxX: 10, maxY: 10 };
    expect(index.queryViewport(viewport)).toEqual([first]);

    const moved = stroke('s2', [point(10, 10)]);
    index.insert(moved);
    expect(index.queryViewport(viewport)).toHaveLength(2);
    expect(index.hitTestPoint(20, 20, 1)).toEqual([]);
    index.remove(first.id);
    expect(index.queryViewport(viewport)).toEqual([moved]);
    index.clear();
    expect(index.queryViewport(viewport)).toEqual([]);
  });

  it('tests segment geometry instead of treating the entire bounding box as ink', () => {
    const diagonal = stroke('s1', [point(0, 0), point(100, 100)]);
    const dot = stroke('s2', [point(50, 52)]);
    const index = new StrokeSpatialIndex([diagonal, dot]);
    expect(index.hitTestPoint(50, 40, 1)).toEqual([]);
    expect(index.hitTestPoint(50, 50, 0)).toEqual([diagonal]);
    expect(index.hitTestPoint(50, 52, 1)).toEqual([dot]);
  });

  it('uses the snapped line for hit testing', () => {
    const original = stroke('s1', [point(0, 0), point(10, 10), point(20, 0)]);
    original.snappedShape = { kind: 'line', points: [{ x: 0, y: 0 }, { x: 20, y: 0 }] };
    const index = new StrokeSpatialIndex([original]);
    expect(index.hitTestPoint(10, 10, 1)).toEqual([]);
    expect(index.hitTestPoint(10, 0, 1)).toEqual([original]);
  });
});

describe('sliceStrokeByEraser', () => {
  const original = stroke('s1', [point(0, 0, 0.2, 0), point(100, 0, 0.8, 1000)]);
  const xBounds = ({ points }: Stroke) => [points[0].x, points.at(-1)?.x];

  it('splits a sparse stroke at circle boundaries and interpolates pen metadata', () => {
    const [left, right] = sliceStrokeByEraser(original, [{ x: 50, y: 0 }], 10);
    expect(xBounds(left)).toEqual([0, 40]);
    expect(xBounds(right)).toEqual([60, 100]);
    expect(left.points[1].x).toBeCloseTo(40 / 7);
    expect(left.points[1].timestamp).toBeCloseTo(400 / 7);
    expect(left.points.at(-1)?.pressure).toBeCloseTo(0.44);
    expect(right.points[0].timestamp).toBe(600);
    expect(left.bbox).toEqual({ minX: -1, minY: -1, maxX: 41, maxY: 1 });
    expect(new Set([original.id, left.id, right.id]).size).toBe(3);
    expect(left).toMatchObject({ dirty: true, createdAt: original.createdAt, cluster_id: original.cluster_id });
    expect(original.points).toHaveLength(2);
    expect(original.dirty).toBe(false);
  });

  it('subtracts swept segments across gaps between eraser samples', () => {
    const fragments = sliceStrokeByEraser(original, [
      { x: 25, y: -10 }, { x: 25, y: 10 }, { x: 75, y: 10 }, { x: 75, y: -10 },
    ], 5);
    expect(fragments.map(xBounds)).toEqual([[0, 20], [30, 70], [80, 100]]);
  });

  it('returns zero fragments for full coverage and the original for a miss', () => {
    expect(sliceStrokeByEraser(original, [{ x: 0, y: 0 }, { x: 100, y: 0 }], 1)).toEqual([]);
    expect(sliceStrokeByEraser(original, [{ x: 50, y: 5 }], 4)[0]).toBe(original);
    expect(sliceStrokeByEraser(original, [], 50)[0]).toBe(original);
  });

  it('handles a trimmed endpoint and a fully erased dot', () => {
    const [survivor] = sliceStrokeByEraser(original, [{ x: 0, y: 0 }], 10);
    expect(xBounds(survivor)).toEqual([10, 100]);
    expect(sliceStrokeByEraser(stroke('dot', [point(1, 1)]), [{ x: 0, y: 1 }], 1)).toEqual([]);
  });

  it('drops a degenerate cut remnant and preserves an untouched dot', () => {
    const repeatedStart = stroke('repeated-start', [point(0, 0), point(0, 0), point(100, 0)]);
    const dot = stroke('dot', [point(0, 0)]);
    const eraser = [{ x: 10.1, y: 0 }];
    const fragments = sliceStrokeByEraser(repeatedStart, eraser, 10);
    expect(fragments).toHaveLength(1);
    expect(fragments[0].points[0].x).toBeCloseTo(20.1);
    expect(sliceStrokeByEraser(dot, eraser, 10)).toEqual([dot]);
  });

  it('keeps the uncut perimeter connected when a closed snapped shape is cut once', () => {
    const square = stroke('s1', [point(0, 0), point(10, 0), point(10, 10), point(0, 10)]);
    square.snappedShape = { kind: 'square', points: square.points };
    const result = sliceStrokeByEraser(square, [{ x: 5, y: 0 }], 2);
    expect(result).toHaveLength(1);
    expect(result[0].snappedShape).toBeUndefined();
    const { points } = result[0];
    expect(points[0]).toMatchObject({ x: 7, y: 0 });
    expect(points.at(-1)).toMatchObject({ x: 3, y: 0 });
    expect(points.filter(({ x, y }) => x % 10 === 0 && y % 10 === 0).map(({ x, y }) => [x, y]))
      .toEqual([[10, 0], [10, 10], [0, 10], [0, 0]]);
  });
});

describe('batched eraser parity with b607de9', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it.each([1, 3, 16, 17, 23])('matches legacy fragments with %i eraser segments', (segmentCount) => {
    const eraser = [{ x: 25, y: -20 }, { x: 25, y: 20 }];
    if (segmentCount > 1) {
      eraser.push({ x: 75, y: 20 }, { x: 75, y: -20 });
      while (eraser.length <= segmentCount) eraser.push({ x: 75 + eraser.length, y: -20 });
    }
    const batch = createEraserSegmentIndex(eraser);
    expect(batch.segments).toHaveLength(segmentCount);
    expect(batch.tree !== null).toBe(segmentCount > 16);
    const radius = 4;
    vi.spyOn(Date, 'now').mockReturnValue(123456);
    let serial = 0;
    vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(() =>
      `00000000-0000-4000-8000-${String(++serial).padStart(12, '0')}`);

    for (const size of [2, 8, 20]) {
      const cases: [string, StrokePoint[], number][] = [
        ['miss', [point(-30, 0), point(-10, 0)], 1],
        ['split', [point(0, 0, 0.2, 1), point(50, 0, 0.9, 50)], 2],
        ['multi-split', [point(0, 0), point(50, 1), point(100, 0)], segmentCount === 1 ? 2 : 3],
        ['full erase', [point(23, 0), point(27, 0)], 0],
        ['empty', [], 1],
        ['dot hit', [point(25, 0)], 0],
        ['dot miss', [point(50, 0)], 1],
        ['brush-dependent dot', [point(31, 0)], size === 2 ? 1 : 0],
      ];
      for (const [name, points, count] of cases) {
        const candidate = stroke(name, points);
        candidate.brush.size = size;
        candidate.bbox = computePointsBBox(points, size / 2);
        const effectiveRadius = radius + candidate.brush.size * 0.25;
        serial = 0;
        const expected = legacySliceStrokeByEraser(structuredClone(candidate), eraser, effectiveRadius);
        expect(expected, name).toHaveLength(count);
        serial = 0;
        const actual = sliceStrokeByEraserBatch(candidate, batch, effectiveRadius);
        expect(actual, name).toStrictEqual(expected);
        if (count === 1) expect(actual[0]).toBe(candidate);
      }
    }
  });

  it.each([16, 17])('builds at most one tree across 30 strokes for %i segments', (segmentCount) => {
    const eraser = Array.from({ length: segmentCount + 1 }, (_, index) => ({
      x: 10 + index * 4, y: index % 2 === 0 ? -8 : 8,
    }));
    const load = vi.spyOn(RBush.prototype, 'load');
    const batch = createEraserSegmentIndex(eraser);
    for (let index = 0; index < 30; index += 1) {
      const candidate = stroke(String(index), [point(0, index / 2), point(120, index / 2)]);
      candidate.brush.size = 2 + (index % 5) * 4;
      sliceStrokeByEraserBatch(candidate, batch, 5 + candidate.brush.size * 0.25);
    }
    expect(load).toHaveBeenCalledTimes(segmentCount > 16 ? 1 : 0);
  });
});

type Point = Pick<StrokePoint, 'x' | 'y'>;

interface EraserSegment extends BBox {
  start: Point;
  end: Point;
}

interface Interval {
  start: number;
  end: number;
}

const EPSILON = 1e-10;

function legacyPointsBBox(points: readonly Point[], padding = 0): BBox {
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
      const offsetX = Math.cos(radians) * rx;
      const offsetY = Math.sin(radians) * ry;
      return { x: center.x + offsetX * cosAngle - offsetY * sinAngle, y: center.y + offsetX * sinAngle + offsetY * cosAngle };
    });
    return [[...perimeter, perimeter[0]]];
  }

  return [points.length > 1 ? [...points, points[0]] : points];
}

function legacyStrokePaths(stroke: Stroke): readonly (readonly Point[])[] {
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

function circleInterval(start: Point, end: Point, center: Point, radius: number): Interval | null {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const offsetX = start.x - center.x;
  const offsetY = start.y - center.y;
  const lengthSquared = dx * dx + dy * dy;
  const radiusSquared = radius * radius;
  if (lengthSquared === 0) {
    return offsetX * offsetX + offsetY * offsetY <= radiusSquared ? { start: 0, end: 1 } : null;
  }

  const projection = -(offsetX * dx + offsetY * dy) / lengthSquared;
  const distanceSquared = (offsetX * dy - offsetY * dx) ** 2 / lengthSquared;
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
  const offsetX = start.x - eraser.start.x;
  const offsetY = start.y - eraser.start.y;
  const travelX = end.x - start.x;
  const travelY = end.y - start.y;
  const along = coordinateInterval(offsetX * alongX + offsetY * alongY, travelX * alongX + travelY * alongY, 0, length);
  const across = coordinateInterval(offsetY * alongX - offsetX * alongY, travelY * alongX - travelX * alongY, -radius, radius);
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
  intervals.sort((left, right) => left.start - right.start);
  for (const interval of intervals) {
    if (interval.end - interval.start <= EPSILON) continue;

    const last = merged.at(-1);
    if (last && interval.start <= last.end + EPSILON) last.end = Math.max(last.end, interval.end);
    else merged.push(interval);
  }
  return merged;
}

function legacySliceStrokeByEraser(stroke: Stroke, eraserPoints: readonly Point[], radius: number): Stroke[] {
  if (eraserPoints.length === 0 || !Number.isFinite(radius) || radius < 0) return [stroke];

  const eraser = new RBush<EraserSegment>();
  const starts = eraserPoints.length === 1 ? eraserPoints : eraserPoints.slice(0, -1);
  eraser.load(starts.map((start, index) => {
    const end = eraserPoints[index + 1] ?? start;
    return { ...legacyPointsBBox([start, end], radius), start, end };
  }));

  if (stroke.shape && (stroke.shape.fillMode !== 'stroke' || stroke.shape.maskReveal) &&
    eraserPoints.some((point) => pointInShapeFill(stroke.shape!, point))) return [];
  const ruler = activeRulerSnap(stroke);
  const paths = stroke.snappedShape || stroke.shape
    ? legacyStrokePaths(stroke).map((path) => toStrokePoints(path, stroke.points))
    : [ruler ? smoothPoints(stroke.points, stroke.brush.smoothing, ruler) : stroke.points];
  const fragments: StrokePoint[][] = [];
  let cut = false;

  for (const path of paths) {
    const pathFragments: StrokePoint[][] = [];
    if (path.length === 1) {
      const [point] = path;
      const erased = eraser.search(legacyPointsBBox([point])).some(({ start, end }) =>
        squaredDistanceToSegment(point, start, end) <= radius * radius,
      );
      if (erased) cut = true;
      else pathFragments.push(path);
    }

    let active: StrokePoint[] = [];
    for (let index = 1; index < path.length; index += 1) {
      const start = path[index - 1];
      const end = path[index];
      const intervals = mergeIntervals(eraser.search(legacyPointsBBox([start, end])).flatMap((segment) =>
        capsuleIntervals(start, end, segment, radius),
      ));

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
      bbox: legacyPointsBBox(points, stroke.brush.size / 2),
      dirty: true,
      updatedAt,
    }];
  });
}
