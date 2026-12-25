import { describe, expect, it } from 'vitest';
import { pdfiumRenderMatrix } from '../pdfiumGeometry';

const view = [-20, 10, 130, 90];

describe('pdfiumRenderMatrix', () => {
  it.each([
    { rotation: 0, matrix: [3, 0, 0, -3, 36, 255] },
    { rotation: 90, matrix: [0, 3, 3, 0, -54, 45] },
    { rotation: 180, matrix: [-3, 0, 0, 3, 366, -45] },
    { rotation: 270, matrix: [0, -3, -3, 0, 246, 375] },
  ])('preserves combined scale and clip offsets at $rotation degrees', ({ rotation, matrix }) => {
    const transform = pdfiumRenderMatrix(matrix, view, rotation);
    const expected = [3, 0, 0, 3, -24, -15];
    transform.forEach((value, index) => expect(value).toBeCloseTo(expected[index]));
  });

  it.each([
    { rotation: 0, expected: [2, 1, -3, 4, 237, -369] },
    { rotation: 90, expected: [3, -4, 2, 1, -3, -49] },
    { rotation: 180, expected: [-2, -1, 3, -4, 297, 101] },
    { rotation: 270, expected: [-3, 4, -2, -1, 537, -219] },
  ])('removes only the intrinsic $rotation degree rotation from an affine transform', ({ rotation, expected }) => {
    expect(pdfiumRenderMatrix([2, 1, 3, -4, 7, 11], view, rotation)).toEqual(expected);
  });

  it('rejects invalid geometry before rendering', () => {
    const matrix = [1, 0, 0, -1, 0, 0];
    expect(() => pdfiumRenderMatrix(matrix, view, 45)).toThrow();
    expect(() => pdfiumRenderMatrix(matrix, [10, 0, 10, 20], 0)).toThrow();
    expect(() => pdfiumRenderMatrix([1, 0, 0, -1, NaN, 0], view, 0)).toThrow();
  });
});
