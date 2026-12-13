import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { useInkStore } from '../../store/useInkStore';
import type { BrushPreset, Stroke, StrokePoint } from '../../types/ink';
import { decimatePointsForZoom } from '../lod';
import { computePointsBBox, StrokeSpatialIndex } from '../spatialIndex';

function point(x: number, y: number, timestamp = 1): StrokePoint {
  return { x, y, timestamp, pressure: 0.62, tiltX: -13, tiltY: 22 };
}

function makeStroke(id: string, points: StrokePoint[]): Stroke {
  return {
    id,
    targetId: 'board:performance',
    layerId: 'tool:gel',
    brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: 0.4 },
    points,
    bbox: computePointsBBox(points, 1),
    cluster_id: 'C1',
    dirty: false,
    createdAt: 1,
    updatedAt: 2,
  };
}

describe('performance and stroke re-editing', () => {
  it('queries a viewport among 10,000 strokes in under 15 ms', () => {
    const strokes = Array.from({ length: 10_000 }, (_, index) => {
      const x = (index % 100) * 200 + 10;
      const y = Math.floor(index / 100) * 200 + 10;
      return makeStroke(`s${index}`, [point(x, y), point(x + 40, y + 18, 2)]);
    });
    const index = new StrokeSpatialIndex(strokes);
    const viewport = { minX: 8_020, minY: 9_020, maxX: 9_010, maxY: 9_810 };

    const start = performance.now();
    const visible = index.queryViewport(viewport);
    const elapsed = performance.now() - start;
    console.info(`10,000-stroke viewport query: ${elapsed.toFixed(3)} ms (${visible.length} strokes)`);

    const expectedIds = strokes.filter(({ bbox }) => bbox.maxX >= viewport.minX && bbox.minX <= viewport.maxX &&
      bbox.maxY >= viewport.minY && bbox.minY <= viewport.maxY).map(({ id }) => id);
    expect(expectedIds).toHaveLength(30);
    expect(visible.map(({ id }) => id).sort()).toEqual(expectedIds.sort());
    expect(elapsed).toBeLessThan(15);
  });

  it('decimates at low zoom and preserves the source samples and endpoints', () => {
    const points = Array.from({ length: 257 }, (_, i) => point(i, Math.sin(i / 8) * 2, i));
    const original = JSON.stringify(points);
    points.forEach((sample) => Object.freeze(sample));
    Object.freeze(points);

    const reduced = decimatePointsForZoom(points, 0.25);

    expect(reduced.length).toBeLessThan(points.length);
    expect(reduced[0]).toEqual(points[0]);
    expect(reduced.at(-1)).toEqual(points.at(-1));
    expect(JSON.stringify(points)).toBe(original);
    expect(decimatePointsForZoom(points, 0.75)).toEqual(points);
  });

  it('updates brush and bounds without changing raw points, and supports undo, redo, and hydration', async () => {
    const stroke = makeStroke('edited', [point(10, 20), point(40, 60, 2)]);
    const other = makeStroke('other', [point(45, 30)]);
    const { targetId } = stroke;
    const original = JSON.stringify(stroke.points);
    const patch: Partial<BrushPreset> = {
      kind: 'fountain', size: 8, opacity: 0.35, smoothing: 0.75, color: '#3456ab',
    };
    const store = useInkStore.getState();
    store.addStroke(stroke);
    store.addStroke(other);
    const readStrokes = () => useInkStore.getState().strokesByTarget[targetId];

    store.updateSelectedStrokesBrush(targetId, [stroke.id], patch);
    const [edited, untouched] = readStrokes();
    expect(edited.brush).toEqual({ ...stroke.brush, ...patch });
    expect(edited.bbox).toEqual({ minX: 4, minY: 14, maxX: 46, maxY: 66 });
    expect(edited.dirty).toBe(true);
    expect(edited.updatedAt).toBeGreaterThan(stroke.updatedAt);
    expect(edited.points).toBe(stroke.points);
    expect(JSON.stringify(edited.points)).toBe(original);
    expect(untouched).toBe(other);

    store.updateSelectedStrokesBrush(targetId, [stroke.id], patch);
    store.undo(targetId);
    expect(readStrokes()[0]).toBe(stroke);
    store.redo(targetId);
    expect(readStrokes()[0]).toBe(edited);

    await store.flushPersistence();
    useInkStore.setState(useInkStore.getInitialState(), true);
    await store.hydrateWorkspace('performance');
    expect(readStrokes()).toEqual([edited, other]);
    expect(JSON.stringify(readStrokes()[0].points)).toBe(original);
    await inkDb.delete();
  });
});
