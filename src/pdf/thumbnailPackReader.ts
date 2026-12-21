import { createBlobRangeSyncClient, getLocalBlobRecord } from '../services/localDataService';
import type { InkDocument } from '../types/ink';
import { parseThumbnailPackHeader, THUMBNAIL_BATCH_SIZE, thumbnailFrameRange } from './thumbnailPackFormat';

async function openBatch(hash: string, count: number) {
  const local = await getLocalBlobRecord(hash);
  const read = local
    ? async (begin: number, end: number) => new Uint8Array(await local.blob.slice(begin, end).arrayBuffer())
    : await openRemoteBatch(hash);
  // The last batch can be shorter than 50 pages, including its header.
  const header = parseThumbnailPackHeader(await read(0, 16 + 8 * count));
  if (header.pageCount !== count) throw new Error('Unexpected thumbnail count');
  return async (index: number, signal: AbortSignal) => {
    signal.throwIfAborted();
    const { start, endInclusive } = thumbnailFrameRange(header, index);
    const bytes = await read(start, endInclusive + 1, signal, 'low');
    signal.throwIfAborted();
    if (bytes.length !== header.sizes[index] || String.fromCharCode(...bytes.subarray(0, 4)) !== 'RIFF' ||
        String.fromCharCode(...bytes.subarray(8, 12)) !== 'WEBP') throw new Error('Invalid WebP thumbnail');
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(new Blob([bytes.slice()], { type: 'image/webp' }));
    });
  };
}

async function openRemoteBatch(hash: string) {
  const { getGuestShareAuthHeaders, useCollabStore } = await import('../store/collabStore');
  const shareHeaders = getGuestShareAuthHeaders();
  if (shareHeaders) {
    return createBlobRangeSyncClient({ serverUrl: useCollabStore.getState().serverUrl, shareHeaders }).createBlobRangeReader(hash, 'thumbnail');
  }
  const { useInkStore } = await import('../store/useInkStore');
  const settings = useInkStore.getState().workspaceSettings;
  if (!settings.syncEnabled || !settings.serverUrl.trim()) throw new Error('Offline');
  return createBlobRangeSyncClient(settings).createBlobRangeReader(hash, 'thumbnail');
}

export function createThumbnailPackReader(pdfHash: string | undefined, packs: InkDocument['thumbnailPacks'], numPages: number) {
  if (!pdfHash || packs?.pdfSha256 !== pdfHash || !Array.isArray(packs.batches)) return undefined;
  const readers = new Map<number, ReturnType<typeof openBatch>>();
  return async (page: number, signal: AbortSignal) => {
    signal.throwIfAborted();
    const batch = Math.floor((page - 1) / THUMBNAIL_BATCH_SIZE);
    const hash = packs.batches[batch];
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash) || hash === pdfHash) throw new Error('Missing thumbnail pack');
    let reader = readers.get(batch);
    if (!reader) {
      reader = openBatch(hash, Math.min(THUMBNAIL_BATCH_SIZE, numPages - batch * THUMBNAIL_BATCH_SIZE));
      readers.set(batch, reader);
    }
    return (await reader)((page - 1) % THUMBNAIL_BATCH_SIZE, signal);
  };
}
