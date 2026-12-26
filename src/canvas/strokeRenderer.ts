import { applyPressureCurve, computeTiltWidthMultiplier, resolveSimulatePressure } from '../engine/pressure';
import type { SnappedShape, Stroke } from '../types/ink';
import { prepareStrokeGeometry, type PreparedStrokeGeometry } from '../workers/inkGeometry';
import type { Point } from './geometry';
import { shapePaint, traceShapeStroke, type StrokePath } from './shapePaint';

const pathsV1 = new WeakMap<Stroke | PreparedStrokeGeometry, Path2D>();
const pathsV2Preview = new WeakMap<Stroke | PreparedStrokeGeometry, Path2D>();
const preparedV1 = new WeakMap<Stroke, PreparedStrokeGeometry>();
const preparedV2Preview = new WeakMap<Stroke, PreparedStrokeGeometry>();
const darkSurfaceColors = new Map<string, string>();

function arrow(path: StrokePath, start: Point, end: Point, size: number): void {
  const direction = Math.atan2(end.y - start.y, end.x - start.x);
  const length = Math.min(size * 4, Math.hypot(end.x - start.x, end.y - start.y) * .6);
  path.moveTo(end.x - Math.cos(direction - .45) * length, end.y - Math.sin(direction - .45) * length);
  path.lineTo(end.x, end.y);
  path.lineTo(end.x - Math.cos(direction + .45) * length, end.y - Math.sin(direction + .45) * length);
}

function shapePath(path: StrokePath, shape: SnappedShape): void {
  const [first, tip, wing1, wing2] = shape.points;
  if (shape.center && shape.rx !== undefined && shape.ry !== undefined) {
    path.ellipse(shape.center.x, shape.center.y, Math.max(.01, shape.rx), Math.max(.01, shape.ry), shape.angle ?? 0, 0, 2 * Math.PI);
  } else if (first) {
    path.moveTo(first.x, first.y);
    if (shape.kind === 'arrow' && tip && wing1 && wing2) {
      path.lineTo(tip.x, tip.y);
      path.moveTo(wing1.x, wing1.y);
      path.lineTo(tip.x, tip.y);
      path.lineTo(wing2.x, wing2.y);
    } else {
      for (const p of shape.points.slice(1)) path.lineTo(p.x, p.y);
      if (shape.kind !== 'line') path.closePath();
    }
  }
}

function traceCenterline(path: StrokePath, points: Stroke['points'], smoothing: number,
  startsPath = true, endsPath = true): void {
  const first = points[0];
  const last = points[points.length - 1];
  if (smoothing <= 0 || startsPath) path.moveTo(first.x, first.y);
  else path.moveTo((first.x + points[1].x) / 2, (first.y + points[1].y) / 2);
  if (points.length === 1) path.lineTo(first.x + .001, first.y);
  else if (smoothing <= 0) {
    for (let i = 1; i < points.length; i++) path.lineTo(points[i].x, points[i].y);
  } else {
    for (let i = 1; i < points.length - 1; i++) {
      const { x, y } = points[i];
      const next = points[i + 1];
      path.quadraticCurveTo(x, y, (x + next.x) / 2, (y + next.y) / 2);
    }
    if (endsPath) path.lineTo(last.x, last.y);
  }
}

export function strokeStyle(stroke: Stroke, points = stroke.points) {
  const { brush, snappedShape } = stroke;
  let pencilOpacity = 1;
  if (brush.kind === 'pencil' && points.length) {
    const meanPressure = resolveSimulatePressure(points, stroke.pointerType) ? .5 :
      points.reduce((sum, { pressure }) => sum + applyPressureCurve(pressure, stroke.pressureGamma ?? 1), 0) / points.length;
    const meanTiltOpacity = points.reduce(
      (sum, { tiltX, tiltY }) => sum + computeTiltWidthMultiplier('pencil', tiltX, tiltY).opacityScale, 0,
    ) / points.length;
    pencilOpacity = (.35 + .65 * meanPressure) * meanTiltOpacity;
  }
  const dash = brush.kind !== 'engineering' ? [] :
    brush.engineeringSubMode === 'dashed' ? [brush.size * 3, brush.size * 2] :
      brush.engineeringSubMode === 'dotted' ? [.01, brush.size * 2.1] : [];
  const fill = !snappedShape && brush.kind !== 'engineering' && brush.kind !== 'neon';
  return { fill, opacity: brush.opacity * pencilOpacity, dash };
}

export function traceStroke(path: StrokePath, stroke: Stroke, geometry = prepareStrokeGeometry(stroke, 1)): void {
  const { brush, snappedShape, shape } = stroke;
  if (shape) {
    traceShapeStroke(path, shape);
    return;
  }
  const points = geometry.points ?? stroke.points;
  if (!points.length) return;
  if (snappedShape) shapePath(path, snappedShape);
  else if (brush.kind !== 'engineering' && brush.kind !== 'neon') {
    const polygon = geometry.outline;
    if (!polygon?.length) return;
    if (geometry.outlineMode === 'polyline') {
      path.moveTo(polygon[0][0], polygon[0][1]);
      for (let index = 1; index < polygon.length; index++) {
        path.lineTo(polygon[index][0], polygon[index][1]);
      }
      path.closePath();
      return;
    }
    const previous = polygon[polygon.length - 1];
    path.moveTo((polygon[0][0] + previous[0]) / 2, (polygon[0][1] + previous[1]) / 2);
    for (let index = 0; index < polygon.length; index++) {
      const point = polygon[index];
      const next = polygon[index + 1] ?? polygon[0];
      path.quadraticCurveTo(point[0], point[1], (point[0] + next[0]) / 2, (point[1] + next[1]) / 2);
    }
    path.closePath();
  } else {
    const smoothed = geometry.centerline;
    const segments = geometry.centerlineParts;
    if (segments) {
      // 相邻段合为一条子路径，所有子路径共享一次描边与混合。
      for (const part of segments) traceCenterline(path, part.points, brush.smoothing, part.startsPath, part.endsPath);
    } else if (smoothed?.length) traceCenterline(path, smoothed, brush.smoothing);
    const endpoints = segments ? stroke.points : smoothed;
    if (brush.kind === 'engineering' && brush.engineeringSubMode === 'arrow' && endpoints && endpoints.length > 1) {
      arrow(path, endpoints[0], endpoints[endpoints.length - 1], brush.size);
    }
  }
}

export function tracePencilGrain(stroke: Stroke, points: Stroke['points'], dot: (x: number, y: number, size: number) => void): void {
  if (stroke.brush.kind !== 'pencil' || stroke.snappedShape || stroke.shape) return;
  for (let i = 0; i < points.length; i++) {
    const { x, y, tiltX, tiltY } = points[i];
    const { widthScale, isSideShading } = computeTiltWidthMultiplier('pencil', tiltX, tiltY);
    const width = widthScale * stroke.brush.size;
    const previous = points[Math.max(0, i - 1)];
    const next = points[Math.min(i + 1, points.length - 1)];
    const angle = Math.atan2(next.y - previous.y, next.x - previous.x);
    const cosine = Math.cos(angle);
    const sine = Math.sin(angle);
    const grainCount = isSideShading ? 3 : 1;
    for (let grain = 0; grain < grainCount; grain++) {
      const seed = Math.imul(i * 3 + grain + 13, 2654435761);
      const across = (((seed >>> 8) & 255) / 255 - .5) * width * .8;
      const along = (((seed >>> 16) & 255) / 255 - .5) * width * .5;
      const size = .3 + (seed >>> 24) / 255 * .5;
      dot(x + cosine * along - sine * across - size / 2, y + sine * along + cosine * across - size / 2, size);
    }
  }
}

function dimmedStrokeColor(color: string, darkPaper: boolean): string {
  const neutral = darkPaper ? [148, 155, 168] : [118, 123, 132];
  if (!/^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(color)) return `rgb(${neutral.join(' ')})`;
  const hex = color.length <= 5 ? Array.from(color.slice(1), (digit) => digit.repeat(2)).join('') : color.slice(1);
  const red = Number.parseInt(hex.slice(0, 2), 16);
  const green = Number.parseInt(hex.slice(2, 4), 16);
  const blue = Number.parseInt(hex.slice(4, 6), 16);
  const luminance = .2126 * red + .7152 * green + .0722 * blue;
  const channels = neutral.map((channel) => Math.round(channel + (luminance - 128) * .28));
  const alpha = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1;
  return `rgb(${channels.join(' ')} / ${alpha})`;
}

/** Auto-adapts dark neutral ink (black/charcoal) to crisp chalk-white on dark paper, matching Apple Notes/Freeform. */
export function adaptStrokeColorForSurface(color: string, isDarkSurface: boolean, brushKind: Stroke['brush']['kind']): string {
  if (!isDarkSurface || brushKind === 'highlighter' || brushKind === 'neon') return color;
  const cached = darkSurfaceColors.get(color);
  if (cached !== undefined) return cached;
  if (!/^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(color)) return color;
  const adapted = adaptDarkInk(color);
  if (darkSurfaceColors.size >= 128) darkSurfaceColors.clear();
  darkSurfaceColors.set(color, adapted);
  return adapted;
}

function adaptDarkInk(color: string): string {
  const hex = color.length <= 5 ? Array.from(color.slice(1), (digit) => digit.repeat(2)).join('') : color.slice(1);
  const red = Number.parseInt(hex.slice(0, 2), 16);
  const green = Number.parseInt(hex.slice(2, 4), 16);
  const blue = Number.parseInt(hex.slice(4, 6), 16);
  const chroma = Math.max(red, green, blue) - Math.min(red, green, blue);
  const luminance = .2126 * red + .7152 * green + .0722 * blue;
  if (chroma > 32 || luminance >= 62) return color;
  const lift = (channel: number, target: number) =>
    Math.max(196, Math.min(248, Math.round(target - channel * .35))).toString(16).padStart(2, '0');
  const alpha = hex.length === 8 ? hex.slice(6, 8) : '';
  return `#${lift(red, 242)}${lift(green, 244)}${lift(blue, 247)}${alpha}`;
}

function neonHighlight(color: string): string {
  const short = /^#([\da-f])([\da-f])([\da-f])$/i.exec(color);
  const hex = short ? short.slice(1).map((digit) => digit.repeat(2)).join('') : color.slice(1);
  if (!/^[\da-f]{6}$/i.test(hex)) return '#FFFFFF';
  return '#' + [0, 2, 4].map((i) =>
    Math.round(parseInt(hex.slice(i, i + 2), 16) * .32 + 255 * .68).toString(16).padStart(2, '0'),
  ).join('');
}

interface NeonPaintLayer {
  color: string;
  width: number;
  opacity: number;
  blur: number;
  blend: GlobalCompositeOperation;
}

export function neonPaintLayers(color: string, width: number, isDarkSurface: boolean): NeonPaintLayer[] {
  const tube = (ratio: number, opacity: number, blur: number, ink = color,
    blend: GlobalCompositeOperation = 'source-over'): NeonPaintLayer =>
    ({ color: ink, width: ratio * width, opacity, blur: blur * width, blend });
  return isDarkSurface
    ? [tube(2.1, .42, 2.8, color, 'lighter'), tube(1.05, .95, 1.1), tube(.38, .95, 0, '#FFFFFF')]
    : [tube(2.2, .24, 2.2), tube(1.5, .38, 2.2), tube(1, .95, 0), tube(.34, .88, 0, neonHighlight(color))];
}

export function drawStroke(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  stroke: Stroke,
  isDarkSurface = false,
  cache = true,
  geometry?: PreparedStrokeGeometry,
  layerOpacity = 1,
  dimmed = false,
  opaqueComposite = false,
  previewLegacyWithV2 = false,
): void {
  const { brush, snappedShape, shape } = stroke;
  if (!shape && !stroke.points.length) return;
  ctx.save();
  const color = dimmed ? dimmedStrokeColor(brush.color, isDarkSurface) : adaptStrokeColorForSurface(brush.color, isDarkSurface, brush.kind);
  ctx.fillStyle = ctx.strokeStyle = color;
  const style = strokeStyle(stroke);
  ctx.globalAlpha = opaqueComposite ? 1 : style.opacity * layerOpacity * (dimmed ? .34 : 1);
  if (!opaqueComposite && brush.kind === 'highlighter' && !shape) ctx.globalCompositeOperation = isDarkSurface ? 'screen' : 'multiply';
  const cacheKey = geometry ?? stroke;
  const pathCache = previewLegacyWithV2 ? pathsV2Preview : pathsV1;
  const preparedCache = previewLegacyWithV2 ? preparedV2Preview : preparedV1;
  let path = cache ? pathCache.get(cacheKey) : undefined;
  const pencilGrain = !opaqueComposite && brush.kind === 'pencil' && !snappedShape && !shape;
  let prepared = geometry ?? (cache ? preparedCache.get(stroke) : undefined);
  if (!prepared && (!path || pencilGrain)) {
    prepared = prepareStrokeGeometry(stroke, 1, { previewLegacyWithV2 });
    if (cache) preparedCache.set(stroke, prepared);
  }
  if (!path) {
    path = new Path2D();
    traceStroke(path, stroke, prepared);
    if (cache) pathCache.set(cacheKey, path);
  }
  if (shape) {
    const paint = shapePaint(shape, layerOpacity, dimmed, isDarkSurface);
    const paintPath = (geometry: Path2D, part: NonNullable<typeof paint.fill>) => {
      ctx.globalAlpha = part.opacity;
      if (part.width === undefined) {
        ctx.fillStyle = part.color;
        ctx.fill(geometry);
      } else {
        ctx.strokeStyle = part.color;
        ctx.lineWidth = part.width;
        ctx.setLineDash(part.dash ?? []);
        ctx.stroke(geometry);
      }
    };
    ctx.lineCap = ctx.lineJoin = 'round';
    if (paint.fill) paintPath(path, paint.fill);
    if (paint.border) paintPath(path, paint.border);
    for (const decoration of paint.decorations) {
      const decorationPath = new Path2D();
      decoration.trace(decorationPath);
      paintPath(decorationPath, decoration);
    }
  } else if (brush.kind === 'neon') {
    // Shadow blur is expressed in device pixels and is unaffected by the context transform.
    const transform = ctx.getTransform?.();
    const scale = transform ? Math.hypot(transform.a, transform.b) : 1;
    const alpha = ctx.globalAlpha;
    ctx.lineCap = ctx.lineJoin = 'round';
    for (const layer of neonPaintLayers(color, brush.size, isDarkSurface)) {
      ctx.globalAlpha = alpha * layer.opacity;
      ctx.globalCompositeOperation = layer.blend;
      ctx.strokeStyle = ctx.shadowColor = layer.color;
      ctx.shadowBlur = scale * layer.blur;
      ctx.lineWidth = layer.width;
      ctx.stroke(path);
    }
  } else if (style.fill) ctx.fill(path);
  else {
    ctx.lineWidth = brush.size;
    ctx.lineCap = ctx.lineJoin = 'round';
    if (style.dash.length) ctx.setLineDash(style.dash);
    ctx.stroke(path);
  }
  if (pencilGrain) {
    ctx.globalAlpha *= .28;
    tracePencilGrain(stroke, prepared?.points ?? stroke.points, (x, y, size) => ctx.fillRect(x, y, size, size));
  }
  ctx.restore();
}
