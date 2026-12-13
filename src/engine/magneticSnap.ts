import type { BBox } from '../types/ink';

type Point = { x: number; y: number };
type Axis = 'x' | 'y';

export interface MagneticSnapGuide {
  label: '0° 水平' | '90° 垂直' | '45°' | '1:1' | '已拉正';
  start: Point;
  end: Point;
  paperAligned?: true;
}

export interface MagneticSnapOptions {
  enabled?: boolean;
  paperLine?: (axis: Axis, start: Point, end: Point) => number | undefined;
}

const eighthTurn = Math.PI / 4;
const degrees = Math.PI / 180;
const epsilon = 1e-10;
const alignmentTolerance = 4;
const directions = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];

export function snapLine(start: Point, end: Point, options: MagneticSnapOptions = {}, constrain = false): {
  start: Point; end: Point; guide?: MagneticSnapGuide;
} {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = Math.hypot(dx, dy);
  if (!Number.isFinite(length) || !length) return { start, end };

  const angle = Math.atan2(dy, dx);
  const step = Math.round(angle / eighthTurn);
  const [x, y] = directions[(step + 8) % 8];
  const diagonal = x !== 0 && y !== 0;
  const magnetized = options.enabled !== false && Math.abs(angle - step * eighthTurn) <= (diagonal ? 4 : 6) * degrees + epsilon;
  if (!constrain && !magnetized) return { start, end };

  const component = diagonal ? length / Math.SQRT2 : length;
  let snappedStart = start;
  let snappedEnd = { x: start.x + x * component, y: start.y + y * component };
  let paperAligned: true | undefined;
  if (!diagonal && options.enabled !== false && options.paperLine) {
    const axis = x === 0 ? 'x' : 'y';
    const position = options.paperLine(axis, start, snappedEnd);
    if (position !== undefined && Math.abs(start[axis] - position) <= alignmentTolerance + epsilon) {
      snappedStart = { ...start, [axis]: position };
      snappedEnd = { ...snappedEnd, [axis]: position };
      paperAligned = true;
    }
  }
  const label: MagneticSnapGuide['label'] = diagonal ? '45°' : x === 0 ? '90° 垂直' : '0° 水平';
  const guide = magnetized || paperAligned ? { start: snappedStart, end: snappedEnd, label, paperAligned } : undefined;
  return { start: snappedStart, end: snappedEnd, guide };
}

export function snapAspectRatio(width: number, height: number, enabled = true): number | undefined {
  const largest = Math.max(width, height);
  if (enabled && Math.min(width, height) >= 10 - epsilon && Math.abs(width - height) <= largest * .08 + epsilon) {
    return (width + height) / 2;
  }
}

export function levelShapeRotation(angle: number, enabled = true): number | undefined {
  const quarterTurn = Math.PI / 2;
  const turns = Math.round(angle / quarterTurn);
  if (enabled && Math.abs(angle - turns * quarterTurn) <= 7 * degrees + epsilon) return turns;
}

export function snapBoundsTranslation(moving: readonly BBox[], targets: readonly BBox[], delta: Point, zoom: number): Point {
  const tolerance = alignmentTolerance / zoom;
  const axes = (min: number, max: number) => [min, (min + max) / 2, max];
  const snap = (axis: Axis, min: 'minX' | 'minY', max: 'maxX' | 'maxY') => {
    const sourceLines = moving.flatMap((bounds) => axes(bounds[min], bounds[max]));
    let correction = 0;
    let nearest = tolerance + epsilon;
    for (const target of targets) {
      for (const line of axes(target[min], target[max])) {
        for (const source of sourceLines) {
          const offset = line - source - delta[axis];
          if (Math.abs(offset) < nearest) {
            nearest = Math.abs(offset);
            correction = offset;
          }
        }
      }
    }
    return delta[axis] + correction;
  };
  return { x: snap('x', 'minX', 'maxX'), y: snap('y', 'minY', 'maxY') };
}
