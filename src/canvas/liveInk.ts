import { resolveSimulatePressure } from '../engine/pressure';
import type { BBox, Stroke, StrokePoint } from '../types/ink';
import { prepareStrokeGeometry, type PreparedStrokeGeometry } from '../workers/inkGeometry';
import { combineBounds } from './dirtyRects';
import { strokeBounds, type Camera } from './geometry';
import { drawStroke } from './strokeRenderer';
import { overlayDamage, pixelBounds } from './tileCache';

const contexts = new WeakMap<HTMLCanvasElement, CanvasRenderingContext2D | null>();

export function getLowLatency2DContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D | null {
  if (contexts.has(canvas)) return contexts.get(canvas)!;
  let context: CanvasRenderingContext2D | null = null;
  try {
    context = canvas.getContext('2d', { desynchronized: true });
  } catch {
    context = null;
  }
  context ??= canvas.getContext('2d');
  contexts.set(canvas, context);
  return context;
}

interface LiveFrame {
  stroke: Stroke;
  geometry: PreparedStrokeGeometry;
  bounds: BBox;
  pixels: BBox;
  snappedShape: Stroke['snappedShape'];
  rulerSnap: Stroke['rulerSnap'];
  screenScale: number;
  offsetX: number;
  offsetY: number;
  opacity: number;
  darkPaper: boolean;
  predicted: boolean;
}

function clear(context: CanvasRenderingContext2D, area: BBox) {
  context.clearRect(area.minX, area.minY, area.maxX - area.minX, area.maxY - area.minY);
}

export class LiveInkLayer {
  private previous?: LiveFrame;

  clear(canvas: HTMLCanvasElement | null) {
    if (!this.previous || !canvas) return;
    const context = getLowLatency2DContext(canvas);
    if (context) clear(context, this.previous.pixels);
    canvas.style.mixBlendMode = '';
    this.previous = undefined;
  }

  paint(canvas: HTMLCanvasElement, real: Stroke, predicted: readonly StrokePoint[], camera: Camera, dpr: number,
    darkPaper: boolean, opacity: number, final: boolean): boolean {
    const context = getLowLatency2DContext(canvas);
    if (!context) return false;
    const before = this.previous;
    const transform = { screenScale: camera.zoom * dpr, offsetX: camera.x * dpr, offsetY: camera.y * dpr };
    const sameView = before && before.stroke.id === real.id && before.screenScale === transform.screenScale &&
      before.offsetX === transform.offsetX && before.offsetY === transform.offsetY && before.opacity === opacity &&
      before.darkPaper === darkPaper;
    const tail = predicted.length && resolveSimulatePressure(real.points, real.pointerType)
      ? predicted.map((point) => ({ ...point, pressure: real.points.at(-1)!.pressure })) : predicted;
    const stroke = tail.length ? { ...real, points: real.points.concat(tail) } : real;
    const geometry = prepareStrokeGeometry(stroke, camera.zoom >= .75 ? 1 : camera.zoom, { isFinal: final },
      sameView && !before.predicted ? before.geometry : undefined);
    const bounds = strokeBounds(stroke);
    for (const [horizontal, vertical] of geometry.outline ?? []) {
      bounds.minX = Math.min(bounds.minX, horizontal);
      bounds.maxX = Math.max(bounds.maxX, horizontal);
      bounds.minY = Math.min(bounds.minY, vertical);
      bounds.maxY = Math.max(bounds.maxY, vertical);
    }
    const pixels = pixelBounds(transform, bounds);
    const next = { ...transform, stroke, geometry, bounds, pixels, darkPaper, opacity, predicted: !!tail.length,
      snappedShape: stroke.snappedShape, rulerSnap: stroke.rulerSnap };
    this.previous = next;
    canvas.style.mixBlendMode = stroke.brush.kind === 'highlighter' ? (darkPaper ? 'screen' : 'multiply') : '';
    let damage = pixels;
    if (sameView) {
      const changed = overlayDamage(before, next);
      if (!changed) return true;
      damage = pixelBounds(transform, changed);
    } else if (before) damage = combineBounds(before.pixels, pixels);
    context.save();
    context.resetTransform();
    context.beginPath();
    context.rect(damage.minX, damage.minY, damage.maxX - damage.minX, damage.maxY - damage.minY);
    context.clip();
    clear(context, damage);
    context.setTransform(transform.screenScale, 0, 0, transform.screenScale, transform.offsetX, transform.offsetY);
    drawStroke(context, stroke, darkPaper, false, geometry, opacity);
    context.restore();
    return true;
  }
}
