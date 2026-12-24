export function pdfiumRenderMatrix(matrix: number[], view: number[], rotation: number): number[] {
  const [left, bottom, right, top] = view;
  if (view.length !== 4 || !view.every(Number.isFinite) || left >= right || bottom >= top ||
      matrix.length !== 6 || !matrix.every(Number.isFinite)) {
    throw new Error('Invalid PDF page geometry');
  }

  const [xx, yx, xy, yy, tx, ty] = matrix;
  const fromDisplay = (originX: number, originY: number, axes: number[]) => [
    ...axes,
    xx * originX + xy * originY + tx,
    yx * originX + yy * originY + ty,
  ];
  switch (rotation) {
    case 0: return fromDisplay(left, top, [xx, yx, -xy, -yy]);
    case 90: return fromDisplay(left, bottom, [xy, yy, xx, yx]);
    case 180: return fromDisplay(right, bottom, [-xx, -yx, xy, yy]);
    case 270: return fromDisplay(right, top, [-xy, -yy, -xx, -yx]);
    default: throw new Error('Invalid PDF page rotation');
  }
}
