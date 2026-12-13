import type { CanvasPageFrame } from '../types/ink';

export function normalizePageFrame(frame: CanvasPageFrame): CanvasPageFrame {
  return {
    id: frame.id,
    targetId: frame.targetId,
    ...(frame.layerId !== undefined ? { layerId: frame.layerId } : {}),
    docId: frame.docId,
    page: Number.isSafeInteger(frame.page) && frame.page > 0 ? frame.page : 1,
    x: Number.isFinite(frame.x) ? frame.x : 0,
    y: Number.isFinite(frame.y) ? frame.y : 0,
    w: Number.isFinite(frame.w) && frame.w > 0 ? frame.w : 612,
    h: Number.isFinite(frame.h) && frame.h > 0 ? frame.h : 792,
    ...(frame.rotation !== undefined ? { rotation: Number.isFinite(frame.rotation) ? frame.rotation : 0 } : {}),
    z: Number.isFinite(frame.z) ? frame.z : 0,
    createdAt: Number.isFinite(frame.createdAt) ? frame.createdAt : 0,
  };
}
