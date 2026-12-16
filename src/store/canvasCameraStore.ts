import type { CanvasTargetId, InkDocument, ScratchpadCamera } from '../types/ink';

const key = (target: CanvasTargetId, paneId?: string) => 'inkos:camera:' + target + (paneId ? `:pane:${paneId}` : '');
const pending = new Map<string, ScratchpadCamera>();
let timer: ReturnType<typeof setTimeout> | undefined;

export function readCanvasCamera(target: CanvasTargetId, owner?: InkDocument, paneId?: string): ScratchpadCamera {
  const reading = owner?.readingState;
  const legacy = target.startsWith('board:') && reading
    ? { x: reading.cameraX, y: reading.cameraY, zoom: reading.zoom }
    : target.startsWith('pdf-scratch-page:')
      ? reading?.pageScratchpadCameras?.[Number(target.slice(target.lastIndexOf(':') + 1))]
      : reading?.docScratchpadCamera;
  let value = pending.get(key(target, paneId));
  if (!value) {
    try {
      const stored = JSON.parse(localStorage.getItem(key(target, paneId)) ?? localStorage.getItem(key(target)) ?? 'null');
      if (stored && [stored.x, stored.y, stored.zoom].every(Number.isFinite)) value = stored;
    } catch { /* Storage may be unavailable in a private window. */ }
  }
  if (!value && !target.startsWith('workspace-canvas:')) value = legacy;
  const safe = (n?: number) => n && Number.isFinite(n) ? Math.max(-1e7, Math.min(1e7, n)) : 0;
  return { x: safe(value?.x), y: safe(value?.y), zoom: Math.min(5, Math.max(.1, safe(value?.zoom) || 1)) };
}

export function flushCanvasCameras() {
  clearTimeout(timer);
  timer = undefined;
  try {
    for (const [storageKey, camera] of pending) {
      localStorage.setItem(storageKey, JSON.stringify(camera));
      pending.delete(storageKey);
    }
  } catch { /* Keep session values when local storage is full. */ }
}

export function saveCanvasCamera(target: CanvasTargetId, camera: ScratchpadCamera, paneId?: string) {
  pending.set(key(target, paneId), { x: camera.x, y: camera.y, zoom: camera.zoom });
  timer ??= setTimeout(flushCanvasCameras, 200);
}

if (typeof window !== 'undefined') window.addEventListener('pagehide', flushCanvasCameras);
