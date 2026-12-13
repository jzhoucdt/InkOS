import { inkDb } from '../db/inkDb';
import { InkPdfRangeTransport } from '../pdf/inkPdfRangeTransport';
import { useCollabStore } from '../store/collabStore';
import { cachedPdfReader } from './pdfChunkCache';
import { p2pTransferManager, sha256Matches } from './p2pTransfer';
import { fetchBlobFromRoom, getRoomBlobCache } from './roomP2pTransfer';
import { createSyncClient, SyncHttpError, type BlobDownloadProgress, type ShareAuthHeaders, type SyncConfig } from './syncClient';
import { RANGE_STREAM_THRESHOLD } from './transferConstants';
import { assertWorkspaceSyncAccount, downloadDocumentBlob } from './workspaceSync';

export { InkPdfRangeTransport } from '../pdf/inkPdfRangeTransport';

export interface OpenPdfSourceOptions {
  docId: string;
  workspaceId?: string;
  name: string;
  sha256: string;
  p2pEnabled?: boolean;
  iceServers?: RTCIceServer[];
  onProgress?: (progress: BlobDownloadProgress) => void;
  signal?: AbortSignal;
  shareHeaders?: ShareAuthHeaders;
}

export type PdfBlobSource =
  | { mode: 'bytes'; bytes: Uint8Array; channel: 'local' | 'p2p' | 'room-p2p' | 'direct' }
  | { mode: 'range'; rangeTransport: InkPdfRangeTransport; totalLength: number; channel: 'range';
    fallbackDownload: (signal?: AbortSignal) => Promise<Uint8Array> };

export async function openPdfSourceWithWaterfall(sync: SyncConfig, options: OpenPdfSourceOptions): Promise<PdfBlobSource> {
  const { docId, workspaceId, name, sha256, p2pEnabled, iceServers, onProgress, signal } = options;
  const config = options.shareHeaders ? { ...sync, shareHeaders: options.shareHeaders } : sync;
  const shared = config.shareHeaders;
  const room = useCollabStore.getState();
  const matchesRoom = shared ? room.mode === 'guest' && shared['X-InkOS-Share-Token'] === room.shareToken &&
    (shared['X-InkOS-Share-Session'] ?? null) === room.shareSessionToken : room.mode === 'owner';
  const roomCache = matchesRoom && config.serverUrl === room.serverUrl
    ? getRoomBlobCache(sha256, docId, workspaceId) : undefined;
  const roomOptions = { ...options, workspaceId: workspaceId ?? (roomCache ? room.workspaceId ?? undefined : undefined) };
  signal?.throwIfAborted();
  const cached = shared ? await roomCache?.read() : (await inkDb.blobs.get(sha256))?.blob;
  if (cached) {
    roomCache?.markSource('local', name);
    return { mode: 'bytes', bytes: new Uint8Array(await cached.arrayBuffer()), channel: 'local' };
  }

  if (!shared) await assertWorkspaceSyncAccount(config);
  signal?.throwIfAborted();
  if (p2pEnabled !== false && (roomCache || !shared)) {
    try {
      const request = { sha256, name, documentId: docId, iceServers, onProgress, signal };
      const bytes = roomCache
        ? await fetchBlobFromRoom({ ...request, workspaceId: roomOptions.workspaceId })
        : await p2pTransferManager.fetchBlobFromPeer(config, request);
      if (bytes) return { mode: 'bytes', bytes, channel: roomCache ? 'room-p2p' : 'p2p' };
    } catch {
      // A peer that cannot supply the source leaves the HTTP path available.
    }
  }

  signal?.throwIfAborted();
  const requestSignal = roomCache && signal ? AbortSignal.any([signal, roomCache.signal]) : roomCache?.signal ?? signal;
  const client = createSyncClient(config);
  const head = await client.headBlob(sha256, requestSignal).catch((error: unknown) => {
    requestSignal?.throwIfAborted();
    if (error instanceof SyncHttpError && (error.status === 401 || (shared && [403, 429].includes(error.status)))) throw error;
    return undefined;
  });
  const fallbackDownload = async (fallbackSignal?: AbortSignal) => {
    const downloadSignal = requestSignal && fallbackSignal
      ? AbortSignal.any([requestSignal, fallbackSignal]) : requestSignal ?? fallbackSignal;
    downloadSignal?.throwIfAborted();
    const saved = await roomCache?.read();
    if (saved) return new Uint8Array(await saved.arrayBuffer());
    const blob = shared || roomCache
      ? await client.downloadBlob(sha256, onProgress, { signal: downloadSignal })
      : await downloadDocumentBlob(config, sha256, onProgress, { documentId: docId, name, signal: downloadSignal });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (roomCache) {
      if (!await sha256Matches(bytes, sha256)) throw new Error('PDF SHA-256 verification failed');
      downloadSignal?.throwIfAborted();
      await roomCache.write(blob).catch(() => undefined);
      roomCache.markSource('direct', name);
    }
    return bytes;
  };

  const totalLength = head?.contentLength;
  if (head?.exists && head.acceptRanges && totalLength != null && totalLength > (shared || roomCache ? 0 : RANGE_STREAM_THRESHOLD)) {
    const fetchBytes = client.createBlobRangeReader(sha256, 'pdf_range', totalLength);
    const db = shared ? roomCache?.db : inkDb;
    const read = db ? cachedPdfReader(db, sha256, totalLength, fetchBytes) : fetchBytes;
    const rangeTransport = new InkPdfRangeTransport(totalLength, (begin, end, rangeSignal, priority) => {
      const chunkSignal = requestSignal ? AbortSignal.any([requestSignal, rangeSignal]) : rangeSignal;
      return read(begin, end, chunkSignal, priority);
    });
    roomCache?.markSource('range', name);
    return { mode: 'range', rangeTransport, totalLength, channel: 'range', fallbackDownload };
  }

  return { mode: 'bytes', bytes: await fallbackDownload(), channel: 'direct' };
}
