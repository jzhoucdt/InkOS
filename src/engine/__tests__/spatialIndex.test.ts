import { describe, expect, it } from 'vitest';
import type { Stroke, StrokePoint } from '../../types/ink';
import { computePointsBBox, sliceStrokeByEraser, StrokeSpatialIndex } from '../spatialIndex';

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
