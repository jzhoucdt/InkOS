import type { SourceBlob } from '../services/localDataService';

// Bound memory on folder imports. Only an imported local Blob can enter this queue.
let pending = Promise.resolve();

export function generateThumbnailPacks(source: Blob): Promise<SourceBlob[]> {
  if (!source.size || typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') return Promise.resolve([]);
  const job = pending.then(async () => {
    const worker = new Worker(new URL('./thumbnailPack.worker.ts', import.meta.url), { type: 'module' });
    try {
      return await new Promise<SourceBlob[]>((resolve) => {
        const batches: SourceBlob[] = [];
        worker.onmessage = ({ data }) => {
          if (data.type === 'batch') batches.push({ sha256: data.sha256, blob: data.blob });
          else resolve(data.type === 'done' ? batches : []);
        };
        worker.onerror = worker.onmessageerror = () => resolve([]);
        worker.postMessage(source);
      });
    } finally {
      worker.terminate();
    }
  });
  pending = job.then(() => undefined, () => undefined);
  return job;
}
