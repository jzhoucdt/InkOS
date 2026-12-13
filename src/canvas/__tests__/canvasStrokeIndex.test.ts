import { afterEach, expect, it, vi } from 'vitest';
import { getIncrementalStrokeChanges, type ErasePreviewChange } from '../../store/useInkStore';
import type { Stroke } from '../../types/ink';
import { CanvasStrokeIndex } from '../canvasStrokeIndex';

vi.mock('../../store/useInkStore', () => ({ getIncrementalStrokeChanges: vi.fn() }));

function makeStroke(id: string): Stroke {
  return {
    id, targetId: 'board:erase', layerId: 'tool:gel',
    brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#111111', size: 2, opacity: .6, smoothing: .4 },
    points: [{ x: 10, y: 10, pressure: .5, tiltX: 0, tiltY: 0, timestamp: 1 }],
    bbox: { minX: 9, minY: 9, maxX: 11, maxY: 11 }, cluster_id: null, dirty: true, createdAt: 1, updatedAt: 1,
  };
}

afterEach(() => vi.clearAllMocks());

it('updates the render index only for hit IDs and keeps split strokes in place for blending', () => {
  const committed = Array.from({ length: 128 }, (_, i) => makeStroke(`original-${i}`));
  const canvas = new CanvasStrokeIndex();
  canvas.setSource(committed);
  const reload = vi.spyOn(canvas.index, 'load');
  const insert = vi.spyOn(canvas.index, 'insert');
  const frames = 12;

  for (let i = 0; i < frames; i++) {
    const original = committed[i + 1];
    const fragments = [makeStroke(`left-${i}`), makeStroke(`right-${i}`)];
    const change: ErasePreviewChange = { original, previous: [original], current: fragments,
      removed: [original], inserted: fragments };
    expect(canvas.applyErasePreview([change])).toEqual({ removed: [original], inserted: fragments });
    expect(canvas.index.get(original.id)).toBeUndefined();
    const rank = (stroke: Stroke) => canvas.order.get(stroke.id)!;
    expect(rank(fragments[0])).toBeLessThan(rank(fragments[1]));
    expect(rank(fragments[1])).toBeLessThan(rank(committed[i + 2]));
  }

  expect(insert).toHaveBeenCalledTimes(frames * 2);
  expect(reload).not.toHaveBeenCalled();
  expect(getIncrementalStrokeChanges).not.toHaveBeenCalled();
  expect([...canvas.visibleStrokes()].map(({ id }) => id).slice(0, 6)).toEqual([
    'original-0', 'left-0', 'right-0', 'left-1', 'right-1', 'left-2',
  ]);
});

it('keeps a remote replacement of an erased original and rolls back another preview on cancel', () => {
  const first = makeStroke('first');
  const second = makeStroke('second');
  const fragment = makeStroke('fragment');
  const remote = { ...first, updatedAt: 2 };
  const preview = new Map([[first, []], [second, [fragment]]]);
  const canvas = new CanvasStrokeIndex();
  canvas.setSource([first, second], preview);
  vi.mocked(getIncrementalStrokeChanges).mockReturnValueOnce({ changed: true, recorded: true, removed: [first], inserted: [remote] });
  canvas.setSource([remote, second], preview);

  const reset: ErasePreviewChange[] = [
    { original: first, previous: [], current: [first], removed: [], inserted: [first] },
    { original: second, previous: [fragment], current: [second], removed: [fragment], inserted: [second] },
  ];
  expect(canvas.applyErasePreview(reset)).toEqual({ removed: [fragment], inserted: [second] });
  expect(canvas.index.get(first.id)).toBe(remote);
  expect(canvas.index.get(second.id)).toBe(second);
  expect(canvas.index.get(fragment.id)).toBeUndefined();
});
