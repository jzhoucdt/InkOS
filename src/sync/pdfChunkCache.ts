import type { BlobChunk, InkOSDB } from '../db/inkDb';
import { RANGE_CHUNK_SIZE as CHUNK } from './transferConstants';
import type { BlobDownloadProgress } from './syncClient';
import { sha256Bytes } from '../utils/folderDropImport';

export const PDF_CACHE_LIMIT = 500 * 1024 * 1024;
export const PDF_CACHE_BYTES_KEY = 'pdf-chunk-cache-bytes';
const EXPORT_BLOCK = 4 * 1024 * 1024;
type ReadRange = (begin: number, end: number, signal?: AbortSignal, priority?: RequestPriority) => Promise<Uint8Array>;

function chunksFor(db: InkOSDB, hash: string) {
  return db.blob_chunks.where('[sha256+chunkIndex]').between([hash, 0], [hash, Infinity]);
}

async function cacheBytes(db: InkOSDB) {
  const value = (await db.kv.get(PDF_CACHE_BYTES_KEY))?.value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  let bytes = 0;
  await db.blob_chunks.each(({ data }) => { bytes += data.size; });
  return bytes;
}

async function removeChunks(db: InkOSDB, hash: string) {
  await db.transaction('rw', db.blob_chunks, db.kv, async () => {
    let bytes = await cacheBytes(db);
    const chunks = chunksFor(db, hash);
    let removed = 0;
    await chunks.each(({ data }) => { removed += data.size; });
    await chunks.delete();
    bytes = Math.max(0, bytes - removed);
    await db.kv.put({ key: PDF_CACHE_BYTES_KEY, value: bytes });
  });
}

async function evictOldChunks(db: InkOSDB, bytes: number) {
  if (bytes <= PDF_CACHE_LIMIT) return bytes;
  const table = db.blob_chunks;
  let count = await table.count();
  while (bytes > PDF_CACHE_LIMIT) {
    const oldest = await table.orderBy('lastAccessedAt').limit(Math.ceil(count / 10)).toArray();
    if (!oldest.length) return 0;
    await table.bulkDelete(oldest.map(({ sha256, chunkIndex }) => [sha256, chunkIndex]));
    for (const row of oldest) bytes -= row.data.size;
    count -= oldest.length;
  }
  return bytes;
}

async function storeChunks(db: InkOSDB, sha256: string, totalLength: number, begin: number, bytes: Uint8Array) {
  const now = Date.now();
  const rows: BlobChunk[] = [];
  for (let offset = 0; offset < bytes.length; offset += CHUNK) {
    rows.push({ sha256, chunkIndex: (begin + offset) / CHUNK, totalLength,
      data: new Blob([bytes.slice(offset, offset + CHUNK)]), cachedAt: now, lastAccessedAt: now });
  }
  await db.transaction('rw', db.blob_chunks, db.kv, async () => {
    const total = await cacheBytes(db);
    const previous = await db.blob_chunks.bulkGet(rows.map(row => [row.sha256, row.chunkIndex]));
    const replaced = previous.reduce((sum, row) => sum + (row?.data.size ?? 0), 0);
    await db.blob_chunks.bulkPut(rows);
    const remaining = await evictOldChunks(db, total + bytes.length - replaced);
    await db.kv.put({ key: PDF_CACHE_BYTES_KEY, value: remaining });
  });
}

async function readChunks(db: InkOSDB, hash: string, length: number, begin: number, end: number) {
  const keys: [string, number][] = [];
  for (let index = Math.floor(begin / CHUNK); index * CHUNK < end; index++) keys.push([hash, index]);
  const rows = await db.blob_chunks.bulkGet(keys);
  const hits = rows.filter((row): row is BlobChunk => !!row && row.totalLength === length &&
    row.data.size === Math.min(CHUNK, length - row.chunkIndex * CHUNK));
  if (hits.length) {
    const lastAccessedAt = Date.now();
    await db.blob_chunks.bulkUpdate(hits.map(({ chunkIndex }) => ({
      key: [hash, chunkIndex], changes: { lastAccessedAt },
    }))).catch(() => undefined);
  }
  return hits;
}

// PDF.js can detach the delivered ArrayBuffer. Always assemble into a fresh view.
export function cachedPdfReader(db: InkOSDB, hash: string, length: number, fetchBytes: ReadRange): ReadRange {
  return async (begin, end, signal, priority) => {
    signal?.throwIfAborted();
    const local = await db.blobs.get(hash);
    if (local) return new Uint8Array(await local.blob.slice(begin, end).arrayBuffer());
    const hits = await readChunks(db, hash, length, begin, end).catch(() => []);
    const cached = new Map(hits.map(row => [row.chunkIndex, row]));
    const result = new Uint8Array(end - begin);
    for (let start = Math.floor(begin / CHUNK) * CHUNK; start < end; start += CHUNK) {
      signal?.throwIfAborted();
      const stop = Math.min(start + CHUNK, length);
      const hit = cached.get(start / CHUNK);
      const bytes = hit ? new Uint8Array(await hit.data.arrayBuffer()) : await fetchBytes(start, stop, signal, priority);
      if (bytes.length !== stop - start) throw new Error('PDF 数据不完整');
      signal?.throwIfAborted();
      if (!hit) await storeChunks(db, hash, length, start, bytes).catch(() => undefined);
      result.set(bytes.subarray(Math.max(0, begin - start), end - start), Math.max(0, start - begin));
    }
    return result;
  };
}

export async function cachedPdfLength(db: InkOSDB, hash: string) {
  return (await chunksFor(db, hash).first())?.totalLength;
}

export async function assemblePdf(db: InkOSDB, hash: string, length: number, fetchBytes: ReadRange,
  signal?: AbortSignal, onProgress?: (progress: BlobDownloadProgress) => void) {
  signal?.throwIfAborted();
  const hits = await readChunks(db, hash, length, 0, length).catch(() => []);
  const cached = new Set(hits.map(row => row.chunkIndex));
  const gaps: { begin: number; end: number }[] = [];
  for (let begin = 0; begin < length; begin += CHUNK) {
    if (cached.has(begin / CHUNK)) continue;
    const end = Math.min(length, begin + CHUNK);
    const previous = gaps.at(-1);
    if (previous?.end === begin && end - previous.begin <= EXPORT_BLOCK) previous.end = end;
    else gaps.push({ begin, end });
  }
  const result = new Uint8Array(length);
  let loaded = 0;
  function append(begin: number, bytes: Uint8Array) {
    result.set(bytes, begin);
    loaded += bytes.length;
    onProgress?.({ loaded, total: length, percent: Math.floor(loaded * 100 / length) });
  }
  for (const row of hits) {
    signal?.throwIfAborted();
    append(row.chunkIndex * CHUNK, new Uint8Array(await row.data.arrayBuffer()));
  }
  const controller = new AbortController();
  const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let next = 0;
  async function fill() {
    while (next < gaps.length) {
      requestSignal.throwIfAborted();
      const { begin, end } = gaps[next++];
      const bytes = await fetchBytes(begin, end, requestSignal);
      requestSignal.throwIfAborted();
      if (bytes.length !== end - begin) throw new Error('PDF 数据不完整');
      append(begin, bytes);
      await storeChunks(db, hash, length, begin, bytes).catch(() => undefined);
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(3, gaps.length) }, fill));
  } catch (error) {
    controller.abort();
    throw error;
  }
  signal?.throwIfAborted();
  if (await sha256Bytes(result.buffer) !== hash) {
    await removeChunks(db, hash);
    throw new Error('PDF 文件校验失败，请重新下载');
  }
  return new Blob([result], { type: 'application/pdf' });
}
