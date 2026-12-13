import { isClosedShape, rotateShapePoint, shapeCornerRadius, shapeFrame, shapeMaskBadge, shapeStrokePaths } from '../engine/shapeStroke';
import type { ShapeStrokeData } from '../types/ink';

export type StrokePath = Pick<Path2D, 'moveTo' | 'lineTo' | 'quadraticCurveTo' | 'bezierCurveTo' | 'ellipse' | 'closePath'>;

interface ShapePaint {
  color: string;
  opacity: number;
  width?: number;
  dash?: number[];
}

interface ShapeDecoration extends ShapePaint {
  trace(path: StrokePath): void;
}

const maskRevealOpacity = .14;
let maskShapePeeks = new WeakMap<ShapeStrokeData, number>();

export function setMaskShapePeek(shape: ShapeStrokeData, opacity: number | null): void {
  if (opacity === null) {
    clearMaskShapePeek(shape);
  } else if (Number.isFinite(opacity)) {
    maskShapePeeks.set(shape, Math.max(maskRevealOpacity, Math.min(1, opacity)));
  }
}

export function clearMaskShapePeek(shape?: ShapeStrokeData): void {
  if (shape) maskShapePeeks.delete(shape);
  else maskShapePeeks = new WeakMap<ShapeStrokeData, number>();
}

export function traceShapeStroke(path: StrokePath, shape: ShapeStrokeData): void {
  if (shape.kind === 'ellipse') {
    const { cx, cy, width, height } = shapeFrame(shape);
    path.ellipse(cx, cy, Math.max(.01, width / 2), Math.max(.01, height / 2), shape.rotation ?? 0, 0, 2 * Math.PI);
    return;
  }
  if (shape.kind === 'rounded-rect') {
    const { x, y, width, height } = shapeFrame(shape);
    const right = x + width, bottom = y + height;
    const radius = shapeCornerRadius(shape);
    const control = radius * (1 - .5522847498307936);
    const point = (x: number, y: number) => rotateShapePoint(shape, { x, y });
    const line = (x: number, y: number) => {
      const next = point(x, y);
      path.lineTo(next.x, next.y);
    };
    const curve = (x1: number, y1: number, x2: number, y2: number, x: number, y: number) => {
      const a = point(x1, y1), b = point(x2, y2), end = point(x, y);
      path.bezierCurveTo(a.x, a.y, b.x, b.y, end.x, end.y);
    };
    const start = point(x + radius, y);
    path.moveTo(start.x, start.y);
    line(right - radius, y);
    curve(right - control, y, right, y + control, right, y + radius);
    line(right, bottom - radius);
    curve(right, bottom - control, right - control, bottom, right - radius, bottom);
    line(x + radius, bottom);
    curve(x + control, bottom, x, bottom - control, x, bottom - radius);
    line(x, y + radius);
    curve(x, y + control, x + control, y, x + radius, y);
    path.closePath();
    return;
  }
  const closed = isClosedShape(shape);
  for (const points of shapeStrokePaths(shape)) {
    path.moveTo(points[0].x, points[0].y);
    for (const { x, y } of (closed ? points.slice(1, -1) : points.slice(1))) path.lineTo(x, y);
    if (closed) path.closePath();
  }
}

function opaqueMaskColor(value: string): string {
  // Wheel colors are hexadecimal. Drop any alpha from older or imported masking colors.
  const match = /^#([\da-f]{6}|[\da-f]{3})([\da-f]{2}|[\da-f])?$/i.exec(value);
  return match ? `#${match[1]}` : '#E7DEC6';
}

export function shapePaint(shape: ShapeStrokeData, layerOpacity: number, muted: boolean, dark: boolean) {
  const closed = isClosedShape(shape);
  const mask = shape.maskReveal && closed;
  const covered = mask && !shape.revealed;
  const fillColor = mask ? opaqueMaskColor(shape.fillColor || shape.strokeColor) : shape.fillColor;
  const guide = dark ? '#B8BEC5' : '#55524B';
  const opacity = shape.opacity * layerOpacity * (muted ? .34 : 1);
  const peekOpacity = covered ? (maskShapePeeks.get(shape) ?? 1) : 1;
  const fill: ShapePaint | undefined = closed && (mask || shape.fillMode !== 'stroke')
    ? { color: fillColor, opacity: covered ? peekOpacity : mask ? maskRevealOpacity * layerOpacity : opacity } : undefined;
  const border: ShapePaint | undefined = (mask ? !covered : !closed || shape.fillMode !== 'fill')
    ? { color: mask ? guide : shape.fillMode === 'fill' ? fillColor : shape.strokeColor,
      opacity: mask ? .64 * layerOpacity : opacity, width: shape.strokeWidth, dash: mask ? [5, 4] : undefined } : undefined;
  return { fill, border, decorations: mask ? shapeMaskDecorations(shape, guide, layerOpacity, peekOpacity) : [] };
}

function shapeMaskDecorations(shape: ShapeStrokeData, guide: string, layerOpacity: number, peekOpacity: number): ShapeDecoration[] {
  const decorations: ShapeDecoration[] = [];
  if (!shape.revealed) {
    decorations.push({
      color: guide, opacity: .16 * peekOpacity, width: .7,
      trace(path) {
        // Intersect diagonal hatch lines with the same perimeter used for selection.
        const [points] = shapeStrokePaths(shape);
        const sums = points.map(({ x, y }) => x + y);
        const min = Math.min(...sums), max = Math.max(...sums);
        const step = Math.max(8, (max - min) / 140);
        const lines = Math.min(140, Math.round((max - min) / step));
        for (let line = 0; line < lines; line++) {
          const level = min + (line + .5) * step;
          const xs: number[] = [];
          for (let i = 1; i < points.length; i++) {
            const a = sums[i - 1], b = sums[i];
            if (level < Math.min(a, b) || level >= Math.max(a, b)) continue;
            const fraction = (level - a) / (b - a);
            xs.push(points[i - 1].x + (points[i].x - points[i - 1].x) * fraction);
          }
          if (xs.length < 2) continue;
          const inset = .5;
          const start = Math.min(...xs) + inset, end = Math.max(...xs) - inset;
          if (start >= end) continue;
          path.moveTo(start, level - start);
          path.lineTo(end, level - end);
        }
      },
    }, {
      color: '#B7A383', opacity: .42 * peekOpacity, width: .85,
      trace: (path) => traceShapeStroke(path, shape),
    });
  }
  const badge = shapeMaskBadge(shape);
  if (!badge) return decorations;
  const { radius } = badge;
  const point = (x: number, y: number) => rotateShapePoint(shape, { x: badge.x + radius * x, y: badge.y + radius * y });
  const circle = (path: StrokePath, radius: number) => {
    const { x, y } = point(0, 0);
    path.ellipse(x, y, radius, radius, 0, 0, 2 * Math.PI);
  };
  const badgeOpacity = shape.revealed ? layerOpacity : 1;
  const eyeColor = '#F8F5EC';
  decorations.push({
    color: '#514D44', opacity: (shape.revealed ? .62 : .85) * badgeOpacity,
    trace: (path) => circle(path, radius),
  }, {
    color: eyeColor, opacity: .95 * badgeOpacity, width: Math.max(.8, radius * .13),
    trace(path) {
      const left = point(-.64, 0), right = point(.64, 0), top = point(0, -.84), bottom = point(0, .84);
      path.moveTo(left.x, left.y);
      path.quadraticCurveTo(top.x, top.y, right.x, right.y);
      path.quadraticCurveTo(bottom.x, bottom.y, left.x, left.y);
      path.closePath();
      if (shape.revealed) {
        const start = point(-.5, -.58), end = point(.5, .58);
        path.moveTo(start.x, start.y);
        path.lineTo(end.x, end.y);
      }
    },
  });
  if (!shape.revealed) {
    decorations.push({ color: eyeColor, opacity: .95, trace: (path) => circle(path, radius * .16) });
  }
  return decorations;
}
