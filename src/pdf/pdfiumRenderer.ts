import type { PDFPageProxy } from 'pdfjs-dist';
import type { PdfiumRequest } from './pdfium.worker';

type DrawParams = Parameters<PDFPageProxy['render']>[0];
let worker: Worker | undefined;
let loaded: Blob | undefined;
let sequence = 0;
let sourceId = 0;
let idle: ReturnType<typeof setTimeout> | undefined;
let queue = Promise.resolve();

export function closePdfium(blob: Blob) {
  if (loaded !== blob) return;
  clearTimeout(idle);
  worker?.postMessage({ close: true });
  worker = loaded = undefined;
}

function deviceMatrix({ transform, viewport }: DrawParams): number[] {
  if (!transform) return viewport.transform;
  const [xx, yx, xy, yy, dx, dy] = transform;
  const [scaleX, skewY, skewX, scaleY, left, top] = viewport.transform;
  return [xx * scaleX + xy * skewY, yx * scaleX + yy * skewY,
    xx * skewX + xy * scaleY, yx * skewX + yy * scaleY,
    xx * left + xy * top + dx, yx * left + yy * top + dy];
}

async function draw(blob: Blob, page: PDFPageProxy, params: DrawParams, signal: AbortSignal) {
  signal.throwIfAborted();
  const canvas = params.canvas;
  const context = canvas?.getContext('2d');
  if (!canvas || !context) throw new Error('Missing raster canvas');
  clearTimeout(idle);
  const target = worker ??= new Worker(new URL('./pdfium.worker.ts', import.meta.url), { type: 'module' });
  const request: PdfiumRequest = {
    id: ++sequence, pageIndex: page.pageNumber - 1, view: page.view, rotation: page.rotate,
    width: canvas.width, height: canvas.height, matrix: deviceMatrix(params),
    sourceId: loaded === blob ? sourceId : ++sourceId, blob: loaded === blob ? undefined : blob,
  };
  loaded = blob;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let cancel: () => void;
  try {
    const pixels = await new Promise<ArrayBuffer>((resolve, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
      timeout = setTimeout(() => reject(new Error('PDFium timeout')), 10_000);
      target.onerror = target.onmessageerror = () => reject(new Error('PDFium worker failed'));
      target.onmessage = ({ data }) => {
        if (data.id !== request.id) return;
        if (data.error || data.pixels?.byteLength !== request.width * request.height * 4) {
          reject(new Error(data.error || 'Invalid PDFium raster'));
        } else resolve(data.pixels);
      };
      target.postMessage(request);
    });
    signal.throwIfAborted();
    context.putImageData(new ImageData(new Uint8ClampedArray(pixels), request.width, request.height), 0, 0);
    idle = setTimeout(() => closePdfium(blob), 30_000);
  } catch (error) {
    target.terminate();
    worker = loaded = undefined;
    throw error;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', cancel!);
    target.onmessage = target.onerror = target.onmessageerror = null;
  }
}

export function renderPdfium(blob: Blob, page: PDFPageProxy, params: DrawParams, signal: AbortSignal) {
  const task = queue.then(() => draw(blob, page, params, signal));
  queue = task.catch(() => undefined);
  return task;
}
