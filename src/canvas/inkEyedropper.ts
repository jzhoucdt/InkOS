import { normalizeHex } from '../components/colorWheelPalette';
import { isClosedShape, pointInShapeFill } from '../engine/shapeStroke';
import { strokePaths } from '../engine/spatialIndex';
import type { Stroke } from '../types/ink';
import { prepareStrokeGeometry } from '../workers/inkGeometry';
import { pointInPolygon, type Point } from './geometry';

type InkColorSampler = (point: Point) => string | null;
const samplers = new WeakMap<Element, InkColorSampler>();

export function registerInkColorSampler(surface: Element, sample: InkColorSampler): () => void {
  samplers.set(surface, sample);
  return () => { samplers.delete(surface); };
}

export function sampleInkColorAtClientPoint(x: number, y: number): string | null {
  for (const element of document.elementsFromPoint?.(x, y) ?? []) {
    if (element.closest('[data-ink-eyedropper], [data-ink-pen-ui]')) continue;
    const surface = element.closest('.ink-canvas');
    if (!surface) continue;
    const sample = samplers.get(surface);
    if (!sample) continue;
    // The frontmost surface owns the point, including its empty regions.
    const rect = surface.getBoundingClientRect();
    return sample({ x: x - rect.left, y: y - rect.top });
  }
  return null;
}

export const inkHitRadius = (zoom: number): number => 3 / zoom;

interface HitGeometry {
  zoom: number;
  outline?: Point[];
  paths: readonly (readonly Point[])[];
}

const hitGeometry = new WeakMap<Stroke, HitGeometry>();

function geometryForStroke(stroke: Stroke, zoom: number): HitGeometry {
  const geometryZoom = zoom >= .75 ? 1 : zoom;
  const cached = hitGeometry.get(stroke);
  if (cached?.zoom === geometryZoom) return cached;
  const geometry = prepareStrokeGeometry(stroke, geometryZoom);
  const centerline = geometry.centerline ?? geometry.points;
  const prepared = {
    zoom: geometryZoom,
    outline: geometry.outline?.map(([x, y]) => ({ x, y })),
    paths: centerline ? [centerline] : strokePaths(stroke),
  };
  hitGeometry.set(stroke, prepared);
  return prepared;
}

function pathHitsPoint(path: readonly Point[], point: Point, radiusSquared: number): boolean {
  return path.some((start, index) => {
    const end = path[index + 1] ?? start;
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const lengthSquared = dx * dx + dy * dy;
    const x = point.x - start.x;
    const y = point.y - start.y;
    const fraction = lengthSquared ? Math.max(0, Math.min(1, (x * dx + y * dy) / lengthSquared)) : 0;
    return (x - fraction * dx) ** 2 + (y - fraction * dy) ** 2 <= radiusSquared;
  });
}

/** Read the original pigment using the same outline and centerline geometry as the canvas. */
export function hitInkStrokeColor(stroke: Stroke, point: Point, zoom: number): string | null {
  const { brush, shape, bbox } = stroke;
  if (brush.kind === 'eraser' || (shape?.opacity ?? brush.opacity) <= 0) return null;
  const tolerance = inkHitRadius(zoom);
  if (point.x < bbox.minX - tolerance || point.x > bbox.maxX + tolerance ||
    point.y < bbox.minY - tolerance || point.y > bbox.maxY + tolerance) return null;

  const { outline, paths } = geometryForStroke(stroke, zoom);
  const filled = shape && isClosedShape(shape) && (shape.maskReveal || shape.fillMode !== 'stroke');
  const fillOnly = filled && (shape.maskReveal || shape.fillMode === 'fill');
  const radius = outline?.length ? tolerance : Math.max(tolerance, (shape?.strokeWidth ?? brush.size) / 2);
  if (!fillOnly &&
    (outline?.length && pointInPolygon(point, outline) || paths.some((path) => pathHitsPoint(path, point, radius ** 2)))) {
    return normalizeHex(shape?.fillMode === 'fill' ? shape.fillColor : shape?.strokeColor ?? brush.color);
  }
  return filled && pointInShapeFill(shape, point) ? normalizeHex(shape.fillColor) : null;
}
