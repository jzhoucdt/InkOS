import type { InkRasterMessage, InkRasterRequest, InkRasterResponse } from './inkRaster';

export type { InkRasterRequest } from './inkRaster';

export type InkRasterDegradeReason = 'worker-unavailable' | 'offscreen-canvas-unavailable' | 'offscreen-2d-unavailable' |
  'worker-start-failed' | 'worker-error' | 'worker-message-error' | 'worker-post-failed' | 'rasterization-failed';

export interface InkRasterWorkerStats {
  thread: 'main' | 'worker';
  degraded: boolean;
  reasons: InkRasterDegradeReason[];
}

type ResolveBitmap = (bitmap: ImageBitmap | undefined) => void;
const pending = new Map<number, ResolveBitmap>();
let worker: Worker | null | undefined;
let reasons: InkRasterDegradeReason[] = [];
let nextId = 0;

function disableWorker(...errors: InkRasterDegradeReason[]): void {
  worker?.terminate();
  worker = null;
  reasons = errors;
  // 解开所有待处理瓦片，画布可以立刻使用同步栅格化路径。
  for (const resolve of pending.values()) resolve(undefined);
  pending.clear();
}

function capabilityErrors(): InkRasterDegradeReason[] {
  const errors: InkRasterDegradeReason[] = [];
  if (typeof Worker !== 'function') errors.push('worker-unavailable');
  if (typeof OffscreenCanvas !== 'function') errors.push('offscreen-canvas-unavailable');
  else {
    try {
      if (!new OffscreenCanvas(1, 1).getContext('2d')) errors.push('offscreen-2d-unavailable');
    } catch {
      errors.push('offscreen-2d-unavailable');
    }
  }
  return errors;
}

function getWorker(): Worker | null {
  if (worker !== undefined) return worker;
  const errors = capabilityErrors();
  if (errors.length) {
    disableWorker(...errors);
    return null;
  }
  try {
    worker = new Worker(new URL('./inkRaster.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }: MessageEvent<InkRasterResponse>) => {
      if (data?.kind === 'error') {
        disableWorker('rasterization-failed');
        return;
      }
      if (data?.kind !== 'bitmap' || typeof data.bitmap?.close !== 'function') {
        disableWorker('worker-message-error');
        return;
      }
      const resolve = pending.get(data.id);
      pending.delete(data.id);
      if (resolve) resolve(data.bitmap);
      else data.bitmap.close();
    };
    worker.onerror = (event) => {
      event.preventDefault();
      disableWorker('worker-error');
    };
    worker.onmessageerror = () => disableWorker('worker-message-error');
  } catch {
    disableWorker('worker-start-failed');
    return null;
  }
  return worker;
}

export function canRasterizeInWorker(): boolean {
  return getWorker() !== null;
}

export function rasterizeInkTileInWorker(request: InkRasterRequest): Promise<ImageBitmap | undefined> | undefined {
  const background = getWorker();
  if (!background) return undefined;
  return new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    try {
      background.postMessage({ id, request } satisfies InkRasterMessage);
    } catch {
      disableWorker('worker-post-failed');
    }
  });
}

export function getInkRasterWorkerStats(): InkRasterWorkerStats {
  return { thread: worker ? 'worker' : 'main', degraded: reasons.length > 0, reasons: [...reasons] };
}
