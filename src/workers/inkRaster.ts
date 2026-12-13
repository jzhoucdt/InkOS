import { drawStroke } from '../canvas/strokeRenderer';
import type { Stroke } from '../types/ink';
import type { PreparedStrokeGeometry } from './inkGeometry';

export interface InkRasterRequest {
  width: number;
  height: number;
  scale: number;
  translateX: number;
  translateY: number;
  darkPaper: boolean;
  strokes: readonly { stroke: Stroke; geometry?: PreparedStrokeGeometry; opacity?: number }[];
}

export type InkRasterMessage = { id: number; request: InkRasterRequest };
export type InkRasterResponse = { id: number } & ({ kind: 'bitmap'; bitmap: ImageBitmap } | { kind: 'error' });

export function rasterizeInkTile(request: InkRasterRequest): ImageBitmap {
  const { width, height, scale, translateX, translateY, darkPaper, strokes } = request;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('OffscreenCanvas 2D context unavailable');
  ctx.setTransform(scale, 0, 0, scale, translateX, translateY);
  // 沿用主线程的笔刷混合和图层顺序。每个请求的几何是独立快照，跳过 Path2D 缓存。
  for (const { stroke, geometry, opacity = 1 } of strokes) {
    if (opacity > 0) drawStroke(ctx, stroke, darkPaper, false, geometry, opacity);
  }
  return canvas.transferToImageBitmap();
}
