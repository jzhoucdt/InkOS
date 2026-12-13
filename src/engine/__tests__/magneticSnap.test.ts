import { describe, expect, it } from 'vitest';
import { createPaperSnapResolver } from '../../canvas/paperRenderer';
import { DEFAULT_SHAPE_CONFIG } from '../../store/toolSets';
import type { PaperPattern, ShapeToolKind } from '../../types/ink';
import { snapLine } from '../magneticSnap';
import { computeShapeBBox, recognizeShapeWithGuide, snapRecognizedShape } from '../shapeSnap';
import { shapeDragPreview, shapeFrame } from '../shapeStroke';

const radians = (degrees: number) => degrees * Math.PI / 180;
const origin = { x: 0, y: 0 };
const atAngle = (degrees: number) => ({ x: 100 * Math.cos(radians(degrees)), y: 100 * Math.sin(radians(degrees)) });
const paperLine = (pattern: PaperPattern) => createPaperSnapResolver(
  { pattern, spacing: 24, tone: 'kokuyo', opacity: .8 }, { ...origin, zoom: 1 }, 1,
);

function drag(kind: ShapeToolKind, end: typeof origin, enabled = true, constrain = false, start = origin, pattern?: PaperPattern) {
  return shapeDragPreview({ ...DEFAULT_SHAPE_CONFIG, shapeKind: kind }, start, end, constrain,
    { enabled, paperLine: pattern ? paperLine(pattern) : undefined });
}

function closedStroke(kind: 'rectangle' | 'ellipse', width: number, height: number, tilt: number) {
  const vertices = kind === 'rectangle' ? [[-1, -1], [1, -1], [1, 1], [-1, 1], [-1, -1]] :
    Array.from({ length: 49 }, (_, i) => [Math.cos(i * Math.PI / 24), Math.sin(i * Math.PI / 24)]);
  const angle = radians(tilt);
  return vertices.map(([u, v], timestamp) => {
    const x = u * width / 2, y = v * height / 2;
    return { x: x * Math.cos(angle) - y * Math.sin(angle), y: x * Math.sin(angle) + y * Math.cos(angle),
      pressure: .5, tiltX: 0, tiltY: 0, timestamp };
  });
}

describe('magnetic line angles', () => {
  it.each(['line', 'arrow'] as const)('snaps and releases in all eight directions for %s', (kind) => {
    for (let angle = 0; angle < 360; angle += 45) {
      const diagonal = angle % 90 !== 0;
      const limit = diagonal ? 4 : 6;
      const label = diagonal ? '45°' : angle % 180 === 0 ? '0° 水平' : '90° 垂直';
      for (const direction of [-1, 1]) {
        for (const delta of [limit - 1, limit]) {
          const snapped = drag(kind, atAngle(angle + direction * delta));
          expect(snapped.guide?.label).toBe(label);
          expect(snapped.shape.x2).toBeCloseTo(atAngle(angle).x);
          expect(snapped.shape.y2).toBeCloseTo(atAngle(angle).y);
        }
        for (const delta of [limit + .5, limit + 1]) {
          const end = atAngle(angle + direction * delta);
          const released = drag(kind, end);
          expect(released.guide).toBeUndefined();
          expect(released.shape).toMatchObject({ x2: end.x, y2: end.y });
        }
      }
    }
  });

  it('rotates recognized arrow wings with the shaft and releases the fitted geometry', () => {
    const start = { x: 0, y: 26 }, tip = { x: 100, y: 32 }, wing = { x: 79, y: 46 };
    const arrow = { kind: 'arrow' as const, points: [start, tip, wing, { x: 80, y: 16 }] };
    const snapped = snapRecognizedShape(arrow, { paperLine: paperLine('ruled') });
    expect(snapped.guide).toMatchObject({ label: '0° 水平', paperAligned: true });
    const [, end, snappedWing] = snapped.shape.points;
    expect(end.y).toBe(24.5);
    expect(snappedWing.y).not.toBe(wing.y);
    expect(Math.hypot(snappedWing.x - end.x, snappedWing.y - end.y)).toBeCloseTo(Math.hypot(wing.x - tip.x, wing.y - tip.y));
    expect(snapRecognizedShape(arrow, { enabled: false, paperLine: paperLine('ruled') })).toEqual({ shape: arrow });
  });

  it.each(['line', 'arrow'] as const)('disables gentle %s angles and keeps hard Shift stepping', (kind) => {
    const end = atAngle(4);
    expect(drag(kind, end, false).shape).toMatchObject({ x2: end.x, y2: end.y });
    expect(drag(kind, atAngle(27), false, true)).toMatchObject({ shape: { x2: expect.closeTo(atAngle(45).x), y2: expect.closeTo(atAngle(45).y) } });
    expect(drag(kind, end, false, true).guide).toBeUndefined();
  });
});

describe('magnetic 1:1 aspect ratio and leveling', () => {
  it.each(['rect', 'rounded-rect', 'ellipse', 'triangle'] as const)('snaps a %s drag to 1:1 and obeys the size and release thresholds', (kind) => {
    const close = drag(kind, { x: -100, y: -92 });
    expect(close.guide?.label).toBe('1:1');
    expect(shapeFrame(close.shape)).toMatchObject({ width: 96, height: 96 });
    expect(drag(kind, { x: 100, y: 90 }).guide).toBeUndefined();
    expect(drag(kind, { x: 9, y: 9 }).guide).toBeUndefined();
    expect(drag(kind, { x: 100, y: 92 }, false).shape).toMatchObject({ x2: 100, y2: 92 });
    const { width, height } = shapeFrame(drag(kind, { x: 100, y: 65 }, false, true).shape);
    expect(height / width).toBeCloseTo(kind === 'triangle' ? Math.sqrt(3) / 2 : 1);
  });

  it.each(['rectangle', 'ellipse'] as const)('levels %s up to 7° in either direction of all cardinal axes', (kind) => {
    for (const axis of [0, 90, 180, 270]) {
      for (const tilt of [-7, -5, 5, 7]) {
        const result = recognizeShapeWithGuide(closedStroke(kind, 120, 60, axis + tilt));
        expect(result?.shape.kind).toBe(kind);
        expect(result?.shape.angle).toBe(0);
        expect(result?.guide?.label).toBe('已拉正');
        const bounds = computeShapeBBox(result!.shape);
        expect(bounds.maxX - bounds.minX).toBeCloseTo(axis % 180 === 0 ? 120 : 60);
        expect(bounds.maxY - bounds.minY).toBeCloseTo(axis % 180 === 0 ? 60 : 120);
      }
    }
    for (const [tilt, enabled] of [[10, true], [5, false]] as const) {
      const result = recognizeShapeWithGuide(closedStroke(kind, 120, 60, tilt), { enabled });
      expect(result?.shape).toEqual(result?.fitted);
      expect(result?.guide).toBeUndefined();
      const { minX, maxX } = computeShapeBBox(result!.shape);
      expect(maxX - minX).not.toBeCloseTo(120);
    }
  });

  it.each([['rectangle', 'square'], ['ellipse', 'circle']] as const)('fits a freehand %s to a %s only inside the enabled threshold', (kind, target) => {
    const close = closedStroke(kind, 100, 92, 22);
    const result = recognizeShapeWithGuide(close);
    expect(result?.shape.kind).toBe(target);
    expect(result?.guide?.label).toBe('1:1');
    const released = recognizeShapeWithGuide(closedStroke(kind, 100, 90, 22));
    expect(released?.shape.kind).toBe(kind);
    expect(released?.guide).toBeUndefined();
    const disabled = recognizeShapeWithGuide(close, { enabled: false });
    expect(disabled?.shape).toEqual(disabled?.fitted);
    expect(disabled?.shape.kind).toBe(kind);
  });
});

describe('paper alignment', () => {
  it.each(['ruled', 'dot-ruled', 'grid', 'dot'] as const)('aligns horizontal segments within 4px on %s', (pattern) => {
    for (const offset of [-5, -4, -3, 3, 4, 5]) {
      const y = 24.5 + offset;
      const start = { x: 0, y }, end = { x: 100, y: y + 5 };
      const result = drag('arrow', end, true, false, start, pattern);
      const expected = Math.abs(offset) <= 4 ? 24.5 : y;
      expect(result.shape).toMatchObject({ y1: expected, y2: expected });
      expect(result.guide?.paperAligned).toBe(Math.abs(offset) <= 4 ? true : undefined);
    }
  });

  it('uses the same segment geometry for straight-line pulls and ignores blank paper and disabled alignment', () => {
    const start = { x: 0, y: 25 }, end = { x: 100, y: 30 };
    expect(snapLine(start, end, { paperLine: paperLine('ruled') })).toMatchObject({
      start: { y: 24.5 }, end: { y: 24.5 }, guide: { paperAligned: true },
    });
    expect(snapLine(start, end, { paperLine: paperLine('blank') })).toMatchObject({ start: { y: 25 }, end: { y: 25 } });
    expect(snapLine(start, end, { enabled: false, paperLine: paperLine('ruled') })).toEqual({ start, end });
  });
});
