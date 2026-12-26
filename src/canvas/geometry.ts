import { snapLine } from '../engine/magneticSnap';
import { activeRulerSnap, maximumStrokeRadius, rulerSmoothingThreshold } from '../engine/pressure';
import { shouldUseInkEngineV2 } from '../engine/v2';
import { computePointsBBox } from '../engine/spatialIndex';
import { computeShapeBBox } from '../engine/shapeSnap';
import { isClosedShape, shapeCornerRadius, shapeFrame, shapeStrokePaths, shapeStrokePoints } from '../engine/shapeStroke';
import { normalizeDocRefCard } from '../store/docRefCards';
import { normalizePageFrame } from '../store/pageFrames';
import type { BBox, BrushPreset, CanvasPageFrame, InkSelection, ShapeStrokeData, SnappedShape, Stroke } from '../types/ink';

export interface Point { x: number; y: number }
export interface Matrix { a: number; b: number; c: number; d: number; e: number; f: number }
export interface Camera { x: number; y: number; zoom: number }
interface Positioned extends Point { width: number; height: number; rotation?: number; skew?: number }

export const translate = (x: number, y: number): Matrix => ({ a: 1, b: 0, c: 0, d: 1, e: x, f: y });
export const emptySelection: InkSelection = { strokes: [], images: [], notes: [], clips: [], pageFrames: [] };
export const screen = (p: Point, c: Camera): Point => ({ x: p.x * c.zoom + c.x, y: p.y * c.zoom + c.y });
export const world = (p: Point, c: Camera): Point => ({ x: (p.x - c.x) / c.zoom, y: (p.y - c.y) / c.zoom });
export const center = (b: BBox): Point => ({ x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 });
export const applyMatrix = (p: Point, m: Matrix): Point => ({ x: m.a * p.x + m.c * p.y + m.e, y: m.b * p.x + m.d * p.y + m.f });
export const scaleAround = (pivot: Point, sx: number, sy = sx): Matrix => ({
  a: sx, b: 0, c: 0, d: sy, e: pivot.x * (1 - sx), f: pivot.y * (1 - sy),
});
export const flipMatrix = (pivot: Point, axis: 'horizontal' | 'vertical'): Matrix =>
  scaleAround(pivot, axis === 'horizontal' ? -1 : 1, axis === 'vertical' ? -1 : 1);

export function rotateAround(pivot: Point, radians: number): Matrix {
  const a = Math.cos(radians), b = Math.sin(radians);
  return { a, b, c: -b, d: a, e: pivot.x * (1 - a) + pivot.y * b, f: pivot.y * (1 - a) - pivot.x * b };
}

export function multiplyMatrix(a: Matrix, b: Matrix): Matrix {
  return {
    a: a.a * b.a + a.c * b.b, b: a.b * b.a + a.d * b.b,
    c: a.a * b.c + a.c * b.d, d: a.b * b.c + a.d * b.d,
    e: a.a * b.e + a.c * b.f + a.e, f: a.b * b.e + a.d * b.f + a.f,
  };
}

export function invertMatrix(m: Matrix): Matrix | null {
  const det = m.a * m.d - m.b * m.c;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  return {
    a: m.d / det,
    b: -m.b / det,
    c: -m.c / det,
    d: m.a / det,
    e: (m.c * m.f - m.d * m.e) / det,
    f: (m.b * m.e - m.a * m.f) / det,
  };
}

export function snapRotationRadians(radians: number, shiftKey: boolean): { radians: number; degrees: number; snapped: boolean } {
  const degrees = radians * 180 / Math.PI;
  const step = shiftKey ? 15 : 90;
  const nearest = Math.round(degrees / step) * step || 0;
  return shiftKey || Math.abs(nearest - degrees) <= 3.5
    ? { radians: nearest * Math.PI / 180, degrees: nearest, snapped: true }
    : { radians, degrees, snapped: false };
}

export const boxCorners = ({ minX, minY, maxX, maxY }: BBox): Point[] => [
  { x: minX, y: minY }, { x: maxX, y: minY }, { x: maxX, y: maxY }, { x: minX, y: maxY },
];

export function objectCorners(object: Positioned | CanvasPageFrame): Point[] {
  const { x, y, rotation = 0 } = object;
  const width = 'w' in object ? object.w : object.width;
  const height = 'h' in object ? object.h : object.height;
  const skew = 'width' in object ? object.skew ?? 0 : 0;
  const a = Math.cos(rotation);
  const b = Math.sin(rotation);
  const shear = Math.tan(skew);
  return boxCorners({ minX: 0, minY: 0, maxX: width, maxY: height }).map((p) =>
    applyMatrix(p, { a, b, c: a * shear - b, d: b * shear + a, e: x, f: y }));
}

export function getSelectionBounds({ strokes, notes, clips, images, docRefs = [], pageFrames }: InkSelection): BBox | null {
  const points = [...strokes.flatMap(({ bbox }) => boxCorners(bbox)),
    ...[...notes, ...clips, ...images, ...docRefs, ...pageFrames].flatMap(objectCorners)];
  return points.length ? computePointsBBox(points) : null;
}

function transformShape(shape: SnappedShape, m: Matrix): SnappedShape {
  const points = shape.points.map((p) => applyMatrix(p, m));
  if (!shape.center || shape.rx === undefined || shape.ry === undefined) return { ...shape, points };
  const angle = shape.angle ?? 0;
  const cosine = Math.cos(angle), sine = Math.sin(angle);
  const u = (m.a * cosine + m.c * sine) * shape.rx;
  const v = (m.b * cosine + m.d * sine) * shape.rx;
  const s = (m.c * cosine - m.a * sine) * shape.ry;
  const t = (m.d * cosine - m.b * sine) * shape.ry;
  const xx = u * u + s * s, yy = v * v + t * t, xy = u * v + s * t;
  const delta = Math.hypot(xx - yy, 2 * xy);
  const rx = Math.sqrt(Math.max(0, (xx + yy + delta) / 2));
  const ry = rx > 0 ? Math.abs(u * t - v * s) / rx : 0;
  return {
    ...shape, points, center: applyMatrix(shape.center, m), rx, ry,
    kind: Math.abs(rx - ry) < .001 ? 'circle' : 'ellipse',
    angle: Math.atan2(2 * xy, xx - yy) / 2,
  };
}

function transformShapeStroke(shape: ShapeStrokeData, matrix: Matrix, widthScale: number, scaleStrokeWidth: boolean): ShapeStrokeData {
  const strokeWidth = scaleStrokeWidth ? Math.max(.25, shape.strokeWidth * widthScale) : shape.strokeWidth;
  if (!isClosedShape(shape)) {
    const rotation = shape.rotation ?? 0;
    const { cx, cy } = shapeFrame(shape);
    const transform = multiplyMatrix(matrix, rotateAround({ x: cx, y: cy }, rotation));
    const start = applyMatrix({ x: shape.x1, y: shape.y1 }, transform);
    const end = applyMatrix({ x: shape.x2, y: shape.y2 }, transform);
    return { ...shape, x1: start.x, y1: start.y, x2: end.x, y2: end.y, rotation: 0, strokeWidth };
  }
  const { cx, cy, width, height } = shapeFrame(shape);
  const origin = applyMatrix({ x: cx, y: cy }, matrix);
  const angle = shape.rotation ?? 0;
  const determinant = matrix.a * matrix.d - matrix.b * matrix.c;
  const u = { x: matrix.a * Math.cos(angle) + matrix.c * Math.sin(angle),
    y: matrix.b * Math.cos(angle) + matrix.d * Math.sin(angle) };
  const length = Math.hypot(u.x, u.y) || 1;
  // Preserve the frame's horizontal edge and keep triangular tips facing the transformed vertical axis.
  const rotation = Math.atan2(u.y, u.x) + (determinant < 0 ? Math.PI : 0);
  const ellipse = shape.kind === 'ellipse' ? transformShape({
    kind: 'ellipse', points: [], center: { x: cx, y: cy }, rx: width / 2, ry: height / 2, angle,
  }, matrix) : undefined;
  const halfWidth = (ellipse?.rx ?? width * length / 2) * (Math.sign(shape.x2 - shape.x1) || 1);
  const halfHeight = (ellipse?.ry ?? height * Math.abs(determinant) / (2 * length)) * (Math.sign(shape.y2 - shape.y1) || 1);
  const cornerRadius = shape.kind === 'rounded-rect' ? (shape.cornerRadius ?? 8) * widthScale : shape.cornerRadius;
  const translating = matrix.a === 1 && matrix.d === 1 && matrix.b === 0 && matrix.c === 0;
  if (translating) return { ...shape, x1: shape.x1 + matrix.e, x2: shape.x2 + matrix.e,
    y1: shape.y1 + matrix.f, y2: shape.y2 + matrix.f, strokeWidth };
  return { ...shape, x1: origin.x - halfWidth, x2: origin.x + halfWidth, y1: origin.y - halfHeight,
    y2: origin.y + halfHeight, rotation: ellipse?.angle ?? rotation, strokeWidth, cornerRadius };
}

export function shapeStrokeBounds(shape: ShapeStrokeData): BBox {
  const padding = Math.max(0, shape.strokeWidth / 2);
  if (shape.kind === 'rounded-rect' && shape.rotation) {
    const { width, height, cx, cy } = shapeFrame(shape);
    const r = shapeCornerRadius(shape);
    const c = Math.abs(Math.cos(shape.rotation)), s = Math.abs(Math.sin(shape.rotation));
    const dx = (width / 2 - r) * c + (height / 2 - r) * s + r + padding;
    const dy = (width / 2 - r) * s + (height / 2 - r) * c + r + padding;
    return { minX: cx - dx, minY: cy - dy, maxX: cx + dx, maxY: cy + dy };
  }
  return computePointsBBox(shapeStrokePaths(shape).flat(), padding);
}

export function strokeBounds(stroke: Pick<Stroke, 'points' | 'brush' | 'pointerType' | 'snappedShape' | 'rulerSnap' | 'shape' | 'engineVersion'>,
  previewLegacyWithV2 = false): BBox {
  const { brush, points, pointerType, snappedShape, shape } = stroke;
  if (shape) return shapeStrokeBounds(shape);
  const legacyPadding = brush.size * (brush.kind === 'pencil' ? 1.4 : brush.kind === 'fountain' ? .75 : .5);
  const padding = shouldUseInkEngineV2(stroke, previewLegacyWithV2) ? maximumStrokeRadius(brush) :
    brush.kind === 'engineering' ? brush.size * 4 :
    brush.kind === 'neon' || (pointerType && !snappedShape) ? maximumStrokeRadius(brush) : legacyPadding;
  if (snappedShape) return computeShapeBBox(snappedShape, padding);
  const ruler = activeRulerSnap(stroke);
  return computePointsBBox(ruler ? [ruler.start, ruler.end] : points, padding);
}

/** History can have older, narrower persisted boxes. Expand them only in the render index. */
export function strokeDisplayBounds(stroke: Stroke, previewLegacyWithV2: boolean): BBox {
  if (!shouldUseInkEngineV2(stroke, previewLegacyWithV2) || !stroke.points.length) return stroke.bbox;
  const bounds = strokeBounds(stroke, previewLegacyWithV2);
  return {
    minX: Math.min(bounds.minX, stroke.bbox.minX), minY: Math.min(bounds.minY, stroke.bbox.minY),
    maxX: Math.max(bounds.maxX, stroke.bbox.maxX), maxY: Math.max(bounds.maxY, stroke.bbox.maxY),
  };
}

export function applyStrokeBrushPatch(stroke: Stroke, patch: Partial<BrushPreset>, magneticSnapEnabled: boolean): Stroke {
  const { shape } = stroke;
  if (shape) {
    const { color, size, opacity } = patch;
    if (color === undefined && size === undefined && opacity === undefined) return stroke;

    const nextShape = { ...shape };
    const nextBrush = { ...stroke.brush };
    if (size !== undefined) {
      nextShape.strokeWidth = size;
      nextBrush.size = size;
    }
    if (opacity !== undefined) {
      nextShape.opacity = opacity;
      nextBrush.opacity = opacity;
    }
    if (color !== undefined) {
      nextBrush.color = color;
      if (shape.maskReveal || shape.fillMode === 'fill') {
        nextShape.fillColor = color;
      } else {
        nextShape.strokeColor = color;
        if (shape.fillMode === 'both' && (!shape.fillColor || shape.fillColor === shape.strokeColor)) {
          nextShape.fillColor = color;
        }
      }
    }
    return { ...stroke, brush: nextBrush, shape: nextShape };
  }

  const next = { ...stroke, brush: { ...stroke.brush, ...patch } };
  if (magneticSnapEnabled && !stroke.snappedShape && !stroke.rulerSnap &&
    patch.smoothing !== undefined && patch.smoothing >= rulerSmoothingThreshold && stroke.points.length >= 2) {
    const { start, end, guide } = snapLine(stroke.points[0], stroke.points[stroke.points.length - 1]);
    if (guide) next.rulerSnap = { start: { x: start.x, y: start.y }, end: { x: end.x, y: end.y } };
  }
  return next;
}

export function transformSelection(selection: InkSelection, m: Matrix, { scaleStrokeWidth = false }: { scaleStrokeWidth?: boolean } = {}): InkSelection {
  const now = Date.now();
  const determinant = m.a * m.d - m.b * m.c;
  const widthScale = Math.sqrt(Math.abs(determinant));
  function object<T extends Positioned>(value: T): T {
    const [origin, right, opposite, down] = objectCorners(value).map((p) => applyMatrix(p, m));
    let u = { x: right.x - origin.x, y: right.y - origin.y };
    let v = { x: down.x - origin.x, y: down.y - origin.y };
    if (determinant < 0) {
      const angle = value.rotation ?? 0;
      // Keep the transformed frame right-handed and its horizontal edge facing the same way when possible.
      if (u.x * Math.cos(angle) + u.y * Math.sin(angle) < 0) u = { x: -u.x, y: -u.y };
      else v = { x: -v.x, y: -v.y };
    }
    const width = Math.max(.001, Math.hypot(u.x, u.y));
    const height = Math.max(.001, Math.abs(u.x * v.y - u.y * v.x) / width);
    return { ...value, x: (origin.x + opposite.x - u.x - v.x) / 2, y: (origin.y + opposite.y - u.y - v.y) / 2,
      width, height, rotation: Math.atan2(u.y, u.x),
      skew: Math.atan((u.x * v.x + u.y * v.y) / (width * height)) };
  }
  return {
    strokes: selection.strokes.map((stroke) => {
      const shape = stroke.shape && transformShapeStroke(stroke.shape, m, widthScale, scaleStrokeWidth);
      const points = shape ? shapeStrokePoints(shape, stroke.points[0]?.timestamp ?? 0) :
        stroke.points.map((p) => ({ ...p, ...applyMatrix(p, m) }));
      const next = { ...stroke, shape, points,
        snappedShape: stroke.snappedShape && transformShape(stroke.snappedShape, m),
        rulerSnap: stroke.rulerSnap && { start: applyMatrix(stroke.rulerSnap.start, m), end: applyMatrix(stroke.rulerSnap.end, m) },
        brush: scaleStrokeWidth ? { ...stroke.brush, size: Math.max(.25, stroke.brush.size * widthScale) } : stroke.brush,
        cluster_id: null, transcription: undefined, dirty: true, updatedAt: now };
      return { ...next, bbox: strokeBounds(next) };
    }),
    notes: selection.notes.map((note) => ({ ...object(note), updatedAt: now })),
    clips: selection.clips.map(object),
    ...(selection.docRefs && { docRefs: selection.docRefs.map((card) => {
      const { x, y, width, height, rotation } = object(card);
      return normalizeDocRefCard({ ...card, x, y, width, height, rotation, updatedAt: now });
    }) }),
    pageFrames: selection.pageFrames.map((frame) => {
      if (m.a === 1 && m.b === 0 && m.c === 0 && m.d === 1) return normalizePageFrame({ ...frame, ...applyMatrix(frame, m) });
      const { x, y, width, height, rotation = 0, skew = 0 } = object<Positioned>({ ...frame, width: frame.w, height: frame.h });
      // Keep the center of the transformed page when an anisotropic scale produces shear.
      const shift = Math.tan(skew) * height / 2;
      return normalizePageFrame({ ...frame, x: x + Math.cos(rotation) * shift, y: y + Math.sin(rotation) * shift,
        w: width, h: height, rotation });
    }),
    images: selection.images.map(object),
  };
}

export function pointInPolygon(point: Point, polygon: readonly Point[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i], b = polygon[j];
    if ((a.y > point.y) !== (b.y > point.y) && point.x < (b.x - a.x) * (point.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

function clipPolygonEdge(polygon: readonly Point[], axis: keyof Point, edge: number, direction: 1 | -1): Point[] {
  const clipped: Point[] = [];
  const otherAxis = axis === 'x' ? 'y' : 'x';
  let previous = polygon[polygon.length - 1];
  let previousDistance = (previous[axis] - edge) * direction;
  for (const point of polygon) {
    const distance = (point[axis] - edge) * direction;
    if ((previousDistance >= 0) !== (distance >= 0)) {
      const fraction = previousDistance / (previousDistance - distance);
      const otherCoordinate = previous[otherAxis] + (point[otherAxis] - previous[otherAxis]) * fraction;
      clipped.push(axis === 'x' ? { x: edge, y: otherCoordinate } : { x: otherCoordinate, y: edge });
    }
    if (distance >= 0) clipped.push(point);
    previous = point;
    previousDistance = distance;
  }
  return clipped;
}

export function polygonBoxIntersectionArea(polygon: readonly Point[], { minX, minY, maxX, maxY }: BBox): number {
  if (!(maxX > minX && maxY > minY) || polygon.length < 3) return 0;
  // Sutherland–Hodgman clips the polygon against each half-plane of the box.
  const edges = [
    ['x', minX, 1], ['x', maxX, -1], ['y', minY, 1], ['y', maxY, -1],
  ] as const;
  let clipped = polygon;
  for (const [axis, edge, direction] of edges) {
    clipped = clipPolygonEdge(clipped, axis, edge, direction);
    if (clipped.length < 3) return 0;
  }

  // Shift the shoelace calculation to a local origin to preserve precision on large canvases.
  const origin = clipped[0];
  let twiceArea = 0;
  for (let i = 1; i < clipped.length - 1; i++) {
    const a = clipped[i], b = clipped[i + 1];
    twiceArea += (a.x - origin.x) * (b.y - origin.y) - (a.y - origin.y) * (b.x - origin.x);
  }
  return Math.abs(twiceArea) / 2;
}

export function intersectsPolygon(path: readonly Point[], polygon: Point[], closed = false): boolean {
  if (path.some((p) => pointInPolygon(p, polygon))) return true;
  if (closed && polygon.some((p) => pointInPolygon(p, path))) return true;
  const side = (a: Point, b: Point, p: Point) => (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
  return path.some((a, i) => {
    const b = path[i + 1] ?? (closed ? path[0] : undefined);
    return b && polygon.some((c, j) => {
      const d = polygon[(j + 1) % polygon.length];
      return side(a, b, c) * side(a, b, d) <= 0 && side(c, d, a) * side(c, d, b) <= 0 &&
        Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x)) <= Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x)) &&
        Math.max(Math.min(a.y, b.y), Math.min(c.y, d.y)) <= Math.min(Math.max(a.y, b.y), Math.max(c.y, d.y));
    });
  });
}
