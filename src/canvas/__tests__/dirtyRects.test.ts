import { describe, expect, it } from 'vitest';
import { mergeDirtyRects } from '../dirtyRects';

const rect = (minX: number, minY: number, maxX: number, maxY: number) => ({ minX, minY, maxX, maxY });

describe('mergeDirtyRects', () => {
  it('keeps empty input and disjoint damage separate', () => {
    expect(mergeDirtyRects([])).toEqual([]);
    const disjoint = [rect(0, 0, 10, 10), rect(11, 0, 20, 10)];
    expect(mergeDirtyRects(disjoint)).toEqual(disjoint);
  });

  it('merges overlapping and touching damage transitively without mutating the input', () => {
    const areas = [rect(0, 0, 10, 10), rect(20, 0, 30, 10), rect(5, 5, 20, 15)];
    expect(mergeDirtyRects(areas)).toEqual([rect(0, 0, 30, 15)]);
    expect(areas).toEqual([rect(0, 0, 10, 10), rect(20, 0, 30, 10), rect(5, 5, 20, 15)]);
  });
});
