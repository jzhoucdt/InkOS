import { describe, expect, it, vi } from 'vitest';
import { sliceStrokeByEraser } from '../../engine/spatialIndex';
import type { Stroke, StrokePoint } from '../../types/ink';
import { prepareStrokeGeometry } from '../../workers/inkGeometry';
import { strokeBounds } from '../geometry';
import { traceStroke } from '../strokeRenderer';
import { StrokeSegmentCache } from '../strokeSegmentCache';

function stroke(count = 128, smoothing = .4): Stroke {
  const points: StrokePoint[] = Array.from({ length: count }, (_, i) => ({
    x: i * 3, y: Math.sin(i / 3) * 4, timestamp: i, pressure: .5, tiltX: 0, tiltY: 0,
  }));
  const brush: Stroke['brush'] = { id: 'engineering', name: 'Engineering', kind: 'engineering',
    color: '#222222', size: 2, opacity: .6, smoothing };
  return { id: 'stroke', targetId: 'board:segments', layerId: 'main', brush, points,
    bbox: strokeBounds({ brush, points }), dirty: true, cluster_id: null, createdAt: 0, updatedAt: 0 };
}

function commands(ink: Stroke, geometry: NonNullable<ReturnType<StrokeSegmentCache['get']>>) {
  const calls: [string, ...number[]][] = [];
  const method = (name: string) => vi.fn((...args: number[]) => calls.push([name, ...args]));
  traceStroke({ moveTo: method('M'), lineTo: method('L'), quadraticCurveTo: method('Q'),
    bezierCurveTo: vi.fn(), ellipse: vi.fn(), closePath: vi.fn() }, ink, geometry);
  return calls;
}

describe('StrokeSegmentCache', () => {
  it('recomputes only the changed segment and reuses unchanged geometry', () => {
    const cache = new StrokeSegmentCache();
    const original = stroke();
    const first = cache.get(original, 1);
    expect(first).toBeDefined();
    expect(cache.stats()).toEqual({ hits: 0, recomputations: 2 });
    const points = original.points.map((point, i) => i === 20 ? { ...point, y: 14 } : point);
    const edited = { ...original, points };
    const prepared = cache.get(edited, 1)!;
    expect(prepared.centerlineParts![0].points[100]).toBe(first!.centerlineParts![0].points[100]);
    expect(prepared.centerlineParts![0].points[20]).not.toBe(first!.centerlineParts![0].points[20]);
    expect(cache.stats()).toEqual({ hits: 1, recomputations: 3 });
    expect(cache.get(edited, 2)).toBe(prepared);
    expect(cache.stats()).toEqual({ hits: 3, recomputations: 3 });
  });

  it('prepares only visible segments and keeps joins and arrows identical to the whole path', () => {
    const cache = new StrokeSegmentCache();
    const original = stroke(192, .75);
    const ink: Stroke = { ...original, brush: { ...original.brush, engineeringSubMode: 'arrow' } };
    const first = cache.get(ink, 1, { minX: 0, maxX: 100, minY: -10, maxY: 10 })!;
    expect(cache.stats()).toEqual({ hits: 0, recomputations: 1 });
    expect(first.centerlineParts).toHaveLength(1);
    const whole = prepareStrokeGeometry(ink, 1);
    const wholeCommands = commands(ink, whole);
    const arrowCommands = wholeCommands.slice(-3);
    const firstCommands = commands(ink, first);
    expect(firstCommands.slice(0, -3)).toEqual(wholeCommands.slice(0, firstCommands.length - 3));
    expect(firstCommands.slice(-3)).toEqual(arrowCommands);
    const all = cache.get(ink, 1)!;
    expect(commands(ink, all)).toEqual(wholeCommands);
    expect(cache.stats()).toEqual({ hits: 1, recomputations: 3 });
    const last = cache.get(ink, 1, { minX: 480, maxX: 580, minY: -10, maxY: 10 })!;
    const lastCommands = commands(ink, last);
    expect(lastCommands.slice(1)).toEqual(wholeCommands.slice(1 - lastCommands.length));
    const solid = cache.get(original, 1)!;
    expect(solid).not.toBe(all);
    expect(commands(original, solid)).toEqual(wholeCommands.slice(0, -3));
  });

  it('keeps disjoint visible neon runs in the same path', () => {
    const cache = new StrokeSegmentCache(16);
    const original = stroke(96, 0);
    const ink: Stroke = { ...original, brush: { ...original.brush, kind: 'neon' },
      points: original.points.map((point, i) => ({ ...point, x: Math.min(i, 95 - i) * 5 })) };
    const geometry = cache.get(ink, .4, { minX: 0, maxX: 12, minY: -10, maxY: 10 })!;
    expect(geometry.centerlineParts).toHaveLength(2);
    expect(commands(ink, geometry).filter(([name]) => name === 'M')).toHaveLength(2);
    expect(cache.stats()).toEqual({ hits: 0, recomputations: 2 });
  });

  it('reuses intact segments when the eraser cuts the stroke and gives fragments new ids', () => {
    const cache = new StrokeSegmentCache();
    const original = stroke(256, 0);
    expect(cache.get(original, 1)).toBeDefined();
    const [left, right] = sliceStrokeByEraser(original, [{ x: 150, y: 0 }], 8);
    expect(right.id).not.toBe(original.id);
    expect(left.points.length).toBeLessThan(64);
    const fragment = cache.get(right, 1)!;
    expect(commands(right, fragment)).toEqual(commands(right, prepareStrokeGeometry(right, 1)));
    expect(cache.stats()).toEqual({ hits: 3, recomputations: 5 });
  });
});
