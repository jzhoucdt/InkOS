import { describe, expect, it } from 'vitest';
import type { CanvasPageFrame, Stroke } from '../../types/ink';
import { applyMatrix, boxCorners, center, emptySelection, flipMatrix, getSelectionBounds, objectCorners,
  polygonBoxIntersectionArea, rotateAround, scaleAround, snapRotationRadians, transformSelection, translate } from '../geometry';

const frame: CanvasPageFrame = {
  id: 'frame', targetId: 'board:test', docId: 'pdf', page: 2, x: 10, y: 20, w: 60, h: 80, z: 3, createdAt: 0,
};

describe('selection transforms', () => {
  it('translates, scales, and rotates a PDF page frame while preserving its source and paint order', () => {
    const selection = { ...emptySelection, pageFrames: [frame] };
    const [translated] = transformSelection(selection, translate(10, -5)).pageFrames;
    expect(translated).toEqual({ ...frame, x: 20, y: 15 });
    const [scaled] = transformSelection(selection, scaleAround({ x: 0, y: 0 }, 2, 3)).pageFrames;
    expect(scaled).toEqual({ ...frame, x: 20, y: 60, w: 120, h: 240, rotation: 0 });
    const [rotated] = transformSelection(selection, rotateAround({ x: 0, y: 0 }, Math.PI / 2)).pageFrames;
    expect(rotated.x).toBeCloseTo(-20);
    expect(rotated.y).toBeCloseTo(10);
    expect(rotated.w).toBeCloseTo(60);
    expect(rotated.h).toBeCloseTo(80);
    expect(rotated.rotation).toBeCloseTo(Math.PI / 2);
    expect(rotated.z).toBe(frame.z);
  });

  it('includes rotated page corners in mixed selection bounds', () => {
    const bounds = getSelectionBounds({ ...emptySelection, pageFrames: [{ ...frame, rotation: Math.PI / 2 }],
      images: [{ id: 'image', targetId: 'board:test', x: 20, y: 10, width: 5, height: 10, imageDataUrl: '', createdAt: 0 }] });
    expect(bounds).toEqual({ minX: -70, minY: 10, maxX: 25, maxY: 80 });
  });

  it('scales stroke geometry while preserving brush size by default and scaling it when opted in', () => {
    const stroke: Stroke = {
      id: 'stroke', targetId: 'board:test', layerId: 'main', cluster_id: null, dirty: true, createdAt: 0, updatedAt: 0,
      bbox: { minX: 1, minY: 3, maxX: 7, maxY: 7 },
      points: [{ x: 2, y: 4, pressure: .3, tiltX: 10, tiltY: 0, timestamp: 1 },
        { x: 6, y: 6, pressure: .8, tiltX: -5, tiltY: 12, timestamp: 2 }],
      brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: 0 },
    };
    const selection = { ...emptySelection, strokes: [stroke] };
    const matrix = scaleAround({ x: 4, y: 5 }, 2.5);
    const locked = transformSelection(selection, matrix).strokes[0];
    const unlocked = transformSelection(selection, matrix, { scaleStrokeWidth: true }).strokes[0];
    expect(locked.brush).toEqual(stroke.brush);
    expect(unlocked.brush).toEqual({ ...stroke.brush, size: 5 });
    expect(locked.points).toEqual([
      { ...stroke.points[0], x: -1, y: 2.5 }, { ...stroke.points[1], x: 9, y: 7.5 },
    ]);
    expect(unlocked.points).toEqual(locked.points);
  });

  it.each(['horizontal', 'vertical'] as const)('reflects a rotated, skewed box %s without collapsing it', (axis) => {
    const image = { id: 'image', targetId: 'board:test' as const, x: 32, y: 20, width: 21, height: 15,
      rotation: .2, skew: .1, imageDataUrl: 'data:image/png;base64,', createdAt: 0 };
    const selection = { ...emptySelection, images: [image] };
    const pivot = { x: -80, y: 100 };
    const matrix = flipMatrix(pivot, axis);
    const flipped = transformSelection(selection, matrix);
    expect(flipped.images[0].width).toBeCloseTo(image.width);
    expect(flipped.images[0].height).toBeCloseTo(image.height);
    const expected = applyMatrix(center(getSelectionBounds(selection)!), matrix);
    const actual = center(getSelectionBounds(flipped)!);
    expect(actual.x).toBeCloseTo(expected.x);
    expect(actual.y).toBeCloseTo(expected.y);
    const corners = objectCorners(flipped.images[0]);
    for (const point of objectCorners(image).map((corner) => applyMatrix(corner, matrix))) {
      expect(corners.some((corner) => Math.hypot(corner.x - point.x, corner.y - point.y) < 1e-8)).toBe(true);
    }
  });

  it('uses a magnetic window or fixed increments for rotation', () => {
    expect(snapRotationRadians(-87 * Math.PI / 180, false)).toEqual({ radians: -Math.PI / 2, degrees: -90, snapped: true });
    expect(snapRotationRadians(85 * Math.PI / 180, false).snapped).toBe(false);
    expect(snapRotationRadians(24 * Math.PI / 180, true).degrees).toBe(30);
  });
});

describe('polygonBoxIntersectionArea', () => {
  const box = { minX: 0, minY: 0, maxX: 10, maxY: 10 };

  it('clips diagonal edges at the box boundaries', () => {
    const triangle = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 10 }];
    const clipBox = { minX: 2, minY: 2, maxX: 8, maxY: 8 };
    expect(polygonBoxIntersectionArea(triangle, clipBox)).toBe(18);
  });

  it('sums disconnected regions of a clipped concave polygon', () => {
    const concave = [
      { x: -2, y: -2 }, { x: 8, y: -2 }, { x: 8, y: 8 }, { x: 6, y: 8 },
      { x: 6, y: 0 }, { x: 0, y: 0 }, { x: 0, y: 8 }, { x: -2, y: 8 },
    ];
    const clipBox = { minX: -1, minY: 1, maxX: 7, maxY: 7 };
    expect(polygonBoxIntersectionArea(concave, clipBox)).toBe(12);
  });

  it('computes the same area regardless of winding or repeated closing points', () => {
    const rect = boxCorners({ minX: -2, minY: 3, maxX: 7, maxY: 9 });
    const reversed = [...rect].reverse();
    expect(polygonBoxIntersectionArea(rect, box)).toBe(42);
    expect(polygonBoxIntersectionArea([...reversed, reversed[0], reversed[0]], box)).toBe(42);
  });

  it('measures fully contained boxes and selections', () => {
    const outer = boxCorners({ minX: -2, minY: -2, maxX: 12, maxY: 12 });
    const inner = boxCorners({ minX: 1, minY: 2, maxX: 4, maxY: 7 });
    expect(polygonBoxIntersectionArea(outer, box)).toBe(100);
    expect(polygonBoxIntersectionArea(inner, box)).toBe(15);
    expect(polygonBoxIntersectionArea(boxCorners(box), box)).toBe(100);
  });

  it.each([
    { minX: 11, minY: 2, maxX: 13, maxY: 8 },
    { minX: 10, minY: 2, maxX: 13, maxY: 8 },
    { minX: 10, minY: 10, maxX: 13, maxY: 13 },
  ])('returns zero for disjoint or touching rectangles (%o)', (selectionBox) => {
    expect(polygonBoxIntersectionArea(boxCorners(selectionBox), box)).toBe(0);
  });

  it('returns zero for degenerate polygons and boxes', () => {
    const points = [{ x: 1, y: 1 }, { x: 2, y: 2 }, { x: 3, y: 3 }];
    expect(polygonBoxIntersectionArea([], box)).toBe(0);
    expect(polygonBoxIntersectionArea(points.slice(0, 2), box)).toBe(0);
    expect(polygonBoxIntersectionArea(points, box)).toBe(0);
    expect(polygonBoxIntersectionArea(boxCorners(box), { ...box, maxY: box.minY })).toBe(0);
    expect(polygonBoxIntersectionArea(boxCorners(box), { ...box, maxX: -1, maxY: -1 })).toBe(0);
  });

  it('preserves area far from the canvas origin', () => {
    const offset = 1e12;
    const farBox = { minX: offset, minY: offset, maxX: offset + 10, maxY: offset + 10 };
    const rect = boxCorners({ minX: offset - 2, minY: offset + 3, maxX: offset + 7, maxY: offset + 9 });
    expect(polygonBoxIntersectionArea(rect, farBox)).toBe(42);
  });
});
