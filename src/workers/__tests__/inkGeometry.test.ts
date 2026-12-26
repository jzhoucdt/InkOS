import { afterEach, describe, expect, it, vi } from 'vitest';
import { drawStroke } from '../../canvas/strokeRenderer';
import { shapeFromDrag } from '../../engine/shapeStroke';
import type { BrushKind, Stroke } from '../../types/ink';
import { performGeometryRequest, prepareStrokeGeometry } from '../inkGeometry';
import { InkRasterCache, packRasterStrokes } from '../inkRaster';
import { strokeBounds } from '../../canvas/geometry';
import { smoothPoints } from '../../engine/pressure';
import { StrokeSegmentCache } from '../../canvas/strokeSegmentCache';

function stroke(kind: BrushKind, smoothing: number): Stroke {
  const points = Array.from({ length: 90 }, (_, index) => ({
    x: index * 2, y: 30 + Math.sin(index / 4) * 10, pressure: .25 + index / 160,
    tiltX: index % 25, tiltY: -5, timestamp: index * 8,
  }));
  return { id: kind, targetId: 'board:test', layerId: 'main', points, pointerType: 'pen', pressureGamma: .85,
    brush: { id: kind, name: kind, kind, smoothing, size: 3, color: '#221122', opacity: 1 },
    bbox: { minX: -10, minY: 0, maxX: 200, maxY: 70 }, cluster_id: null, dirty: false, createdAt: 0, updatedAt: 0 };
}

class RecordedPath {
  commands: number[][] = [];
  moveTo(...coordinates: number[]) { this.commands.push(coordinates); }
  lineTo(...coordinates: number[]) { this.commands.push(coordinates); }
  quadraticCurveTo(...coordinates: number[]) { this.commands.push(coordinates); }
  closePath() { this.commands.push([]); }
}

afterEach(() => vi.unstubAllGlobals());

describe('live and worker contour parity', () => {
  it('switches cached raster outlines with the preview setting without a stroke delta', () => {
    const ink = stroke('fountain', .28);
    const original = structuredClone(ink);
    const paths: RecordedPath[] = [];
    const context = { save: vi.fn(), restore: vi.fn(), setTransform: vi.fn(), fill(path: RecordedPath) { paths.push(path); } };
    vi.stubGlobal('Path2D', RecordedPath);
    vi.stubGlobal('OffscreenCanvas', class {
      getContext() { return context; }
      transferToImageBitmap() { return {}; }
    });
    const zoom = 1;
    const tile = { width: 600, height: 210, scale: zoom, zoom, translateX: 0, translateY: 0, darkPaper: false, bounds: ink.bbox };
    const cache = new InkRasterCache();
    const delta = structuredClone(packRasterStrokes([ink]));
    expect(delta.points.length).toBe(ink.points.length * 6);
    expect(delta.extended).toBeUndefined();
    expect(cache.render({ kind: 'render', id: 1, strokeIds: [ink.id], tile, delta }).kind).toBe('bitmap');

    const options = { previewLegacyWithV2: true };
    const reference = prepareStrokeGeometry(ink, zoom, options);
    expect(reference.outlineMode).toBe('polyline');
    expect(performGeometryRequest({ kind: 'prepare', strokes: [structuredClone(ink)], zoom, options }))
      .toEqual({ kind: 'prepare', geometry: [reference] });
    expect(cache.render({ kind: 'render', id: 2, strokeIds: [ink.id], tile: { ...tile, ...options } }).kind).toBe('bitmap');
    expect(paths[1].commands).toEqual([...(reference.outline ?? []), []]);

    expect(cache.render({ kind: 'render', id: 3, strokeIds: [ink.id], tile }).kind).toBe('bitmap');
    expect(paths[2]).toEqual(paths[0]);
    expect(ink).toEqual(original);
  });

  it.each(['gel', 'ballpoint', 'fountain'] as const)('traces exactly the same legacy %s path on both canvases', (kind) => {
    const ink = stroke(kind, .65);
    const reference = prepareStrokeGeometry(ink, 1);
    for (const [index, point] of ink.points.entries()) {
      point.timestamp = 0;
      if (index % 3 === 0) Reflect.deleteProperty(point, 'timestamp');
    }
    const original = structuredClone(ink);
    const paths: RecordedPath[] = [];
    const context = { save: vi.fn(), restore: vi.fn(), setTransform: vi.fn(), fill(path: RecordedPath) { paths.push(path); } };
    vi.stubGlobal('Path2D', RecordedPath);
    vi.stubGlobal('OffscreenCanvas', class {
      getContext() { return context; }
      transferToImageBitmap() { return {}; }
    });
    const cache = new InkRasterCache();
    for (const zoom of [1, .45, 3]) {
      const live = prepareStrokeGeometry(ink, zoom, { isFinal: false });
      if (zoom >= .75) expect(live.outline).toEqual(reference.outline);
      expect(live.outline?.flat().every(Number.isFinite)).toBe(true);
      expect(performGeometryRequest({ kind: 'prepare', strokes: [structuredClone(ink)], zoom }))
        .toEqual({ kind: 'prepare', geometry: [live] });
      drawStroke(context as unknown as CanvasRenderingContext2D, ink, false, false, live);
      const tile = { width: 600, height: 210, scale: zoom, zoom, translateX: 0, translateY: 0, darkPaper: false, bounds: ink.bbox };
      expect(cache.render({ kind: 'render', id: 1, strokeIds: [ink.id], tile,
        delta: zoom === 1 ? structuredClone(packRasterStrokes([ink])) : undefined }).kind).toBe('bitmap');
      expect(paths.at(-2)?.commands.slice(1, -1).map((command) => command.slice(0, 2))).toEqual(live.outline);
      expect(paths.at(-1)).toEqual(paths.at(-2));
    }
    expect(ink).toEqual(original);
  });

  it.each([.15, .4, .75, .9])('matches full recomputation when a fold arrives across the append boundary at %s', (smoothing) => {
    const ink = stroke('fountain', smoothing);
    const tail = ink.points.splice(65);
    const corner = ink.points.at(-1)!;
    const options = { isFinal: false };
    let previous = prepareStrokeGeometry(ink, 1, options);
    for (const [index, point] of tail.slice(0, 5).entries()) {
      ink.points.push({ ...point, x: corner.x, y: corner.y + 4 * (index + 1) });
      const next = prepareStrokeGeometry(ink, 1, options, previous);
      expect(next).toEqual(prepareStrokeGeometry(ink, 1));
      previous = next;
    }
  });

  it.each(['engineering', 'neon'] as const)('keeps %s on the legacy centerline smoothing path', (kind) => {
    const ink = stroke(kind, .65);
    const expected = smoothPoints(ink.points, ink.brush.smoothing, undefined, false);
    expect(prepareStrokeGeometry(ink, 1)).toEqual({ points: expected, centerline: expected });
    const cache = new StrokeSegmentCache();
    const cached = cache.get(ink, 1);
    expect(cached?.centerlineParts?.flatMap((part) => part.points)).toEqual(expected);
  });

  it('keeps highly curved coarse spline samples inside the original padded bbox', () => {
    const ink = stroke('gel', 0);
    ink.points = [
      { x: 0, y: 0, pressure: .4, tiltX: 0, tiltY: 0, timestamp: 0 },
      { x: 30, y: 100, pressure: .5, tiltX: 0, tiltY: 0, timestamp: 8 },
      { x: 60, y: -100, pressure: .6, tiltX: 0, tiltY: 0, timestamp: 16 },
      { x: 90, y: 0, pressure: .7, tiltX: 0, tiltY: 0, timestamp: 24 },
    ];
    ink.bbox = strokeBounds(ink);
    const geometry = prepareStrokeGeometry(ink, 1);
    const coordinates = geometry.outline ?? [];
    expect(coordinates.every(([x, y]) => x >= ink.bbox.minX && x <= ink.bbox.maxX &&
      y >= ink.bbox.minY && y <= ink.bbox.maxY)).toBe(true);
  });

  it('bypasses the outline pipeline for revealable masks', () => {
    const ink = stroke('gel', .4);
    ink.shape = shapeFromDrag({ shapeKind: 'rect', fillMode: 'both', color: '#AA0011', fillColor: '#EFDEBF',
      strokeWidth: 3, opacity: .6 }, { x: 10, y: 10 }, { x: 90, y: 60 }, false);
    ink.shape.maskReveal = true;
    expect(prepareStrokeGeometry(ink, 1)).toEqual({});
  });
});
