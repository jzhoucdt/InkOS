import type { ShapeStrokeData, ShapeToolConfig, StrokePoint } from '../types/ink';
import { snapAspectRatio, snapLine, type MagneticSnapGuide, type MagneticSnapOptions } from './magneticSnap';

type Point = Pick<StrokePoint, 'x' | 'y'>;

export function isClosedShape({ kind }: Pick<ShapeStrokeData, 'kind'>): boolean {
  return kind !== 'line' && kind !== 'arrow';
}

export function shapeFrame({ x1, y1, x2, y2 }: ShapeStrokeData) {
  return { x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1),
    cx: (x1 + x2) / 2, cy: (y1 + y2) / 2 };
}

export function shapeCornerRadius(shape: ShapeStrokeData): number {
  const { width, height } = shapeFrame(shape);
  return Math.max(0, Math.min(shape.cornerRadius ?? 8, width / 2, height / 2));
}

export function rotateShapePoint(shape: ShapeStrokeData, point: Point, reverse = false): Point {
  if (!shape.rotation) return point;
  const { cx, cy } = shapeFrame(shape);
  const angle = reverse ? -shape.rotation : shape.rotation;
  const cosine = Math.cos(angle), sine = Math.sin(angle);
  const x = point.x - cx, y = point.y - cy;
  return { x: cx + x * cosine - y * sine, y: cy + x * sine + y * cosine };
}

export function shapeMaskBadge(shape: ShapeStrokeData): (Point & { radius: number }) | undefined {
  if (!shape.maskReveal || !isClosedShape(shape)) return undefined;
  const { x, y, width, height, cx } = shapeFrame(shape);
  const radius = Math.min(7, width / 8, height / 8);
  if (radius < 2) return undefined;
  const inset = radius * 1.5;
  if (shape.kind === 'triangle') return { x: cx, y: y + height - inset, radius };
  if (shape.kind === 'ellipse') return { x: x + width - inset, y: y + height / 2, radius };
  return { x: x + width - inset - (shape.kind === 'rounded-rect' ? shapeCornerRadius(shape) / 3 : 0),
    y: y + inset, radius };
}

export function pointInShapeFill(shape: ShapeStrokeData, point: Point): boolean {
  if (!isClosedShape(shape)) return false;
  const local = rotateShapePoint(shape, point, true);
  const { x, y, cx, cy, width, height } = shapeFrame(shape);
  if (!width || !height || local.x < x || local.x > x + width || local.y < y || local.y > y + height) return false;
  const dx = Math.abs(local.x - cx), dy = Math.abs(local.y - cy);
  if (shape.kind === 'ellipse') return (2 * dx / width) ** 2 + (2 * dy / height) ** 2 <= 1;
  if (shape.kind === 'triangle') return 2 * dx / width <= (local.y - y) / height;
  if (shape.kind === 'rounded-rect') {
    const r = shapeCornerRadius(shape);
    return Math.hypot(Math.max(0, dx - width / 2 + r), Math.max(0, dy - height / 2 + r)) <= r;
  }
  return true;
}

export function shapeFromDrag(config: ShapeToolConfig, start: Point, end: Point, constrain: boolean,
  options?: MagneticSnapOptions): ShapeStrokeData {
  return shapeDragPreview(config, start, end, constrain, options).shape;
}

export function shapeDragPreview(config: ShapeToolConfig, start: Point, end: Point, constrain: boolean,
  options: MagneticSnapOptions = {}): { shape: ShapeStrokeData; guide?: MagneticSnapGuide } {
  const { shapeKind: kind, fillMode, color, fillColor = color, strokeWidth, opacity, maskReveal } = config;
  const closed = isClosedShape({ kind });
  let guide: MagneticSnapGuide | undefined;
  if (closed) {
    const dx = end.x - start.x, dy = end.y - start.y;
    const square = snapAspectRatio(Math.abs(dx), Math.abs(dy), options.enabled);
    if (constrain) {
      const ratio = kind === 'triangle' ? Math.sqrt(3) / 2 : 1;
      const width = Math.max(Math.abs(dx), Math.abs(dy) / ratio);
      end = { x: start.x + (Math.sign(dx) || 1) * width, y: start.y + (Math.sign(dy) || 1) * width * ratio };
    } else if (square !== undefined) {
      end = { x: start.x + Math.sign(dx) * square, y: start.y + Math.sign(dy) * square };
      guide = { label: '1:1', start, end };
    }
  } else {
    ({ start, end, guide } = snapLine(start, end, options, constrain));
  }
  return { shape: { kind, x1: start.x, y1: start.y, x2: end.x, y2: end.y,
    fillMode, strokeColor: color, fillColor, strokeWidth, opacity, maskReveal: maskReveal && closed }, guide };
}

export function shapeArrowHead(shape: ShapeStrokeData): [Point, Point, Point] {
  const { x1, y1, x2, y2, strokeWidth } = shape;
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const length = Math.min(Math.hypot(x2 - x1, y2 - y1) * .42, Math.max(9, strokeWidth * 4));
  const wing = (side: number) => ({ x: x2 - length * Math.cos(angle + side * .5),
    y: y2 - length * Math.sin(angle + side * .5) });
  return [wing(-1), { x: x2, y: y2 }, wing(1)];
}

export function shapeStrokePaths(shape: ShapeStrokeData): Point[][] {
  const { kind, x1, y1, x2, y2 } = shape;
  const { x, y, width, height, cx, cy } = shapeFrame(shape);
  let paths: Point[][];
  if (kind === 'line' || kind === 'arrow') {
    paths = [[{ x: x1, y: y1 }, { x: x2, y: y2 }]];
    if (kind === 'arrow') paths.push(shapeArrowHead(shape));
  } else if (kind === 'ellipse') {
    const rotation = shape.rotation ?? 0;
    // Include the exact extrema of the rotated ellipse alongside the sampled perimeter.
    const maxX = Math.atan2(-height * Math.sin(rotation), width * Math.cos(rotation));
    const maxY = Math.atan2(height * Math.cos(rotation), width * Math.sin(rotation));
    const turn = 2 * Math.PI;
    const angles = [...Array.from({ length: 64 }, (_, i) => i * turn / 64),
      ...[maxX, maxY, maxX + Math.PI, maxY + Math.PI].map((angle) => (angle + turn) % turn)]
      .sort((a, b) => a - b);
    const perimeter = angles.map((angle) => ({ x: cx + width / 2 * Math.cos(angle), y: cy + height / 2 * Math.sin(angle) }));
    paths = [[...perimeter, perimeter[0]]];
  } else if (kind === 'triangle') {
    paths = [[{ x: cx, y }, { x: x + width, y: y + height }, { x, y: y + height }, { x: cx, y }]];
  } else if (kind === 'rounded-rect') {
    const r = shapeCornerRadius(shape);
    const corners = [{ x: x + width - r, y: y + r }, { x: x + width - r, y: y + height - r },
      { x: x + r, y: y + height - r }, { x: x + r, y: y + r }];
    const perimeter = corners.flatMap((corner, quadrant) => Array.from({ length: 9 }, (_, i) => {
      const angle = (quadrant - 1 + i / 8) * Math.PI / 2;
      return { x: corner.x + r * Math.cos(angle), y: corner.y + r * Math.sin(angle) };
    }));
    paths = [[...perimeter, perimeter[0]]];
  } else {
    paths = [[{ x, y }, { x: x + width, y }, { x: x + width, y: y + height }, { x, y: y + height }, { x, y }]];
  }
  return shape.rotation ? paths.map((path) => path.map((point) => rotateShapePoint(shape, point))) : paths;
}

export function shapeStrokePoints(shape: ShapeStrokeData, timestamp: number): StrokePoint[] {
  return shapeStrokePaths(shape).flat().map((point) => ({ ...point, pressure: .5, tiltX: 0, tiltY: 0, timestamp }));
}
