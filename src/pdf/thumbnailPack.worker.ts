import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import { sha256Bytes } from '../utils/folderDropImport';
import { LocalPdfResources } from './pdfResources';
import { encodeThumbnailPack, THUMBNAIL_BATCH_SIZE } from './thumbnailPackFormat';

const width = 320;
const height = 440;

async function generate(source: Blob) {
  // PDF.js normally uses window.location and document.createElement on the viewer thread.
  const port = new Worker(workerUrl, { type: 'module' });
  GlobalWorkerOptions.workerPort = port;
  port.onerror = () => self.postMessage({ type: 'error' });
  const ownerDocument = {
    fonts: self.fonts,
    createElement: () => new OffscreenCanvas(1, 1),
  } as unknown as Document;
  const task = getDocument({ data: new Uint8Array(await source.arrayBuffer()),
    ownerDocument, BinaryDataFactory: LocalPdfResources });
  try {
    const pdf = await task.promise;
    for (let start = 1; start <= pdf.numPages; start += THUMBNAIL_BATCH_SIZE) {
      const frames: Uint8Array[] = [];
      for (let index = start; index < start + THUMBNAIL_BATCH_SIZE && index <= pdf.numPages; index++) {
        const page = await pdf.getPage(index);
        try {
          const size = page.getViewport({ scale: 1 });
          const viewport = page.getViewport({ scale: Math.min(width / size.width, height / size.height) });
          const canvas = new OffscreenCanvas(width, height);
          const context = canvas.getContext('2d')!;
          await page.render({ canvas: null, canvasContext: context as unknown as CanvasRenderingContext2D, viewport,
            transform: [1, 0, 0, 1, (width - viewport.width) / 2, (height - viewport.height) / 2] }).promise;
          const frame = await canvas.convertToBlob({ type: 'image/webp', quality: 0.75 });
          if (frame.type !== 'image/webp') throw new Error('WebP unavailable');
          frames.push(new Uint8Array(await frame.arrayBuffer()));
        } finally {
          page.cleanup();
        }
      }
      const bytes = encodeThumbnailPack(frames);
      const sha256 = await sha256Bytes(bytes.buffer);
      self.postMessage({ type: 'batch', sha256, blob: new Blob([bytes], { type: 'application/octet-stream' }) });
    }
  } finally {
    await task.destroy();
    port.terminate();
  }
}

self.onmessage = ({ data }: MessageEvent<Blob>) => {
  void generate(data).then(() => self.postMessage({ type: 'done' }), () => self.postMessage({ type: 'error' }));
};
