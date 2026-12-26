import { afterEach, describe, expect, it, vi } from 'vitest';
import { StrokeSpatialIndex } from '../../engine/spatialIndex';
import type { Stroke } from '../../types/ink';
import { strokeBounds } from '../geometry';
import { drawStroke } from '../strokeRenderer';
import { InkTileCache } from '../tileCache';

const nativeCanvasModule = '@napi-rs/canvas';
const nativeCanvas = await import(/* @vite-ignore */ nativeCanvasModule).catch(() => undefined) as {
  Canvas: new (width: number, height: number) => HTMLCanvasElement;
  Path2D: typeof Path2D;
} | undefined;

class TestPath {
  moveTo() {}
  lineTo() {}
  quadraticCurveTo() {}
  closePath() {}
}

class TestCanvas {
  constructor(public width: number, public height: number) {}

  getContext() {
    return { canvas: this, resetTransform() {}, clearRect() {}, setTransform() {}, save() {}, restore() {},
      beginPath() {}, rect() {}, clip() {}, fill() {}, drawImage() {} } as unknown as CanvasRenderingContext2D;
  }
}

function makeStroke(id: string, x: number, y: number): Stroke {
  const points = Array.from({ length: 8 }, (_, i) => ({
    x: x + i * 2, y: y + Math.sin(i) * 3, pressure: .6, tiltX: 0, tiltY: 0, timestamp: i,
  }));
  const brush = { id: 'gel', name: 'Gel', kind: 'gel' as const, color: '#202124', size: 3, opacity: 1, smoothing: .4 };
  return { id, targetId: 'board:render-perf', layerId: 'main', points, brush, bbox: strokeBounds({ points, brush }),
    cluster_id: null, dirty: true, createdAt: 1, updatedAt: 1 };
}

afterEach(() => vi.unstubAllGlobals());

describe('canvas rendering measurements', () => {
  it('reports viewport counts and measures a warm static frame with two adjacent edits', () => {
    const Canvas = nativeCanvas?.Canvas ?? TestCanvas;
    vi.stubGlobal('OffscreenCanvas', Canvas);
    vi.stubGlobal('Path2D', nativeCanvas?.Path2D ?? TestPath);
    vi.stubGlobal('Worker', undefined);
    const dpr = 1.25;
    const width = 640 * dpr, height = 480 * dpr;
    const camera = { x: 0, y: 0, zoom: 1 };
    const ctx = new Canvas(width, height).getContext('2d')!;
    const naiveCtx = new Canvas(width, height).getContext('2d')!;
    const strokes = Array.from({ length: 400 }, (_, i) => makeStroke(`stroke-${i}`, 27 + (i % 20) * 64,
      23 + Math.floor(i / 20) * 48));
    const index = new StrokeSpatialIndex(strokes);
    const cache = new InkTileCache();
    const order = new Map(strokes.map(({ id }, i) => [id, i]));
    const content = { index, order, strokes, layers: new Set(['main']), hidden: new Set<string>(), darkPaper: false };
    const paint = () => cache.paint(ctx, camera, dpr, camera.zoom, () => {});
    cache.setContent(content);
    paint();
    expect(cache.renderStats()).toMatchObject({ indexScanned: 100, indexHit: 100 });

    const naive = { drawStrokeCalls: 0, repaintPixels: width * height, frameMs: 0 };
    const optimized = { drawStrokeCalls: 0, repaintPixels: 0, frameMs: 0 };
    const editIndices = [9, 29];
    const sampleCount = 15;
    const warmupCount = 3;
    let current = strokes;
    for (let frame = 0; frame < sampleCount + warmupCount; frame++) {
      const next = [...current];
      const removed = editIndices.map((i) => current[i]);
      const inserted = editIndices.map((i) => {
        const base = strokes[i];
        const points = base.points.map((point, j) => ({ ...point,
          y: point.y + (i === 9 ? 15 : -15) + (frame % 2 ? 1.5 : 0) * j / 7 }));
        const stroke = { ...base, points, bbox: strokeBounds({ ...base, points }) };
        index.insert(stroke);
        next[i] = stroke;
        return stroke;
      });
      cache.setContent({ ...content, strokes: next }, { removed, inserted });
      current = next;

      let draws = 0;
      const baselineStart = performance.now();
      naiveCtx.resetTransform();
      naiveCtx.clearRect(0, 0, width, height);
      naiveCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      for (const stroke of current) {
        drawStroke(naiveCtx, stroke);
        draws++;
      }
      const baselineMs = performance.now() - baselineStart;

      const optimizedStart = performance.now();
      paint();
      const optimizedMs = performance.now() - optimizedStart;
      const measured = cache.renderStats();
      expect(measured.indexHit).toBe(100);
      expect(measured.drawStrokeCalls).toBeLessThanOrEqual(draws);
      expect(measured.repaintPixels).toBeGreaterThan(0);
      expect(measured.repaintPixels).toBeLessThan(width * height);
      if (frame < warmupCount) continue;
      naive.drawStrokeCalls += draws;
      naive.frameMs += baselineMs;
      optimized.drawStrokeCalls += measured.drawStrokeCalls;
      optimized.repaintPixels += measured.repaintPixels;
      optimized.frameMs += optimizedMs;
    }

    for (const row of [naive, optimized]) {
      row.drawStrokeCalls /= sampleCount;
      row.frameMs = Number((row.frameMs / sampleCount).toFixed(3));
    }
    optimized.repaintPixels /= sampleCount;
    const { indexScanned, indexHit, indexHitRate } = cache.renderStats();
    console.log(`InkOS 画布基准，${strokes.length} 条笔迹，${sampleCount} 帧均值，${nativeCanvas ? '原生 Canvas 2D' : 'Canvas API 桩'}`);
    console.log({ indexScanned, indexHit, indexHitRate });
    console.table({ naive, optimized });

    const v2Strokes = Array.from({ length: 400 }, (_, i) => ({
      ...makeStroke(`v2-${i}`, 27 + (i % 20) * 64, 23 + Math.floor(i / 20) * 48),
      engineVersion: 2 as const,
      brush: { ...makeStroke(`v2-brush-${i}`, 0, 0).brush, kind: i % 2 ? 'gel' as const : 'fountain' as const },
    }));
    const v2Start = performance.now();
    for (const stroke of v2Strokes) drawStroke(naiveCtx, stroke, false, false);
    const v2RenderMs = Number((performance.now() - v2Start).toFixed(3));
    console.log(`400-stroke v2 render: ${v2RenderMs}ms`);
    expect(Number.isFinite(v2RenderMs)).toBe(true);
    expect(v2RenderMs).toBeLessThan(5000);
    cache.clear();
  });
});
