import type { BBox } from '../types/ink';

export function combineBounds(a: BBox, b: BBox): BBox {
  return { minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY),
    maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY) };
}

export function boundsTouch(a: BBox, b: BBox): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

/** 合并相交或贴边的设备像素区域，避免同一像素上的半透明笔迹被重复合成。 */
export function mergeDirtyRects(rects: readonly BBox[]): BBox[] {
  const merged: BBox[] = [];
  for (const rect of rects) {
    let area = rect;
    for (let i = merged.length - 1; i >= 0; i--) {
      if (!boundsTouch(area, merged[i])) continue;
      area = combineBounds(area, merged[i]);
      merged.splice(i, 1);
      i = merged.length;
    }
    merged.push(area);
  }
  return merged;
}
