import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { documentSourceForExport } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { InkDocument } from '../../types/ink';
import { sha256Bytes } from '../../utils/folderDropImport';
import { assemblePdf, cachedPdfReader, PDF_CACHE_LIMIT } from '../pdfChunkCache';
import { RANGE_CHUNK_SIZE as chunk } from '../transferConstants';
import modal from '../../components/ExportModal.tsx?raw';
import status from '../../components/TransferStatusPill.tsx?raw';

describe('PDF chunk cache', () => {
  beforeEach(async () => { await inkDb.open(); });
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await inkDb.delete();
  });

  it('aligns partial reads to 512 KiB, reuses both chunks, touches LRU and prefers a complete local file', async () => {
    expect(chunk).toBe(524288);
    const bytes = new Uint8Array(chunk + 17);
    bytes.set([1, 2, 3], chunk - 1);
    const fetchBytes = vi.fn(async (start: number, end: number) => bytes.slice(start, end));
    const read = cachedPdfReader(inkDb, 'file', bytes.length, fetchBytes);
    expect(await read(chunk - 1, chunk + 2)).toEqual(new Uint8Array([1, 2, 3]));
    expect(fetchBytes.mock.calls.map(([a, b]) => [a, b])).toEqual([[0, chunk], [chunk, bytes.length]]);
    const rows = await inkDb.blob_chunks.toArray();
    expect(rows.map(row => row.data.size)).toEqual([chunk, 17]);
    await inkDb.blob_chunks.update(['file', 1], { lastAccessedAt: 1 });
    expect(await read(chunk, chunk + 2)).toEqual(new Uint8Array([2, 3]));
    expect((await inkDb.blob_chunks.get(['file', 1]))!.lastAccessedAt).toBeGreaterThan(1);
    await inkDb.blobs.put({ sha256: 'file', blob: new Blob([new Uint8Array([9, 8, 7])]) });
    expect(await read(0, 2)).toEqual(new Uint8Array([9, 8]));
    expect(fetchBytes).toHaveBeenCalledTimes(2);
  });

  it('evicts the least recently used ten percent only after crossing 500 MiB', async () => {
    expect(PDF_CACHE_LIMIT).toBe(500 * 1024 * 1024);
    const data = new Blob([new Uint8Array(chunk)]);
    const count = PDF_CACHE_LIMIT / chunk;
    await inkDb.blob_chunks.bulkPut(Array.from({ length: count - 1 }, (_, chunkIndex) => ({
      sha256: 'older', chunkIndex, totalLength: PDF_CACHE_LIMIT, data, cachedAt: chunkIndex, lastAccessedAt: count - chunkIndex,
    })));
    const read = cachedPdfReader(inkDb, 'newer', 2 * chunk, async () => new Uint8Array(chunk));
    await read(0, 1);
    expect(await inkDb.blob_chunks.count()).toBe(count);
    await read(chunk, chunk + 1);
    expect(await inkDb.blob_chunks.count()).toBe(count + 1 - Math.ceil((count + 1) / 10));
    expect(await inkDb.blob_chunks.get(['older', count - 2])).toBeUndefined();
    expect(await inkDb.blob_chunks.get(['older', 0])).toBeDefined();
    expect(await inkDb.blob_chunks.get(['newer', 1])).toBeDefined();
  });

  it('merges gaps up to 4 MiB, downloads three at once and reassembles offline with no HTTP', async () => {
    const source = new Uint8Array(chunk * 27 + 7);
    for (let index = 0; index < source.length; index += chunk) source[index] = index / chunk;
    const hash = await sha256Bytes(source.buffer);
    const local = cachedPdfReader(inkDb, hash, source.length, async (begin, end) => source.slice(begin, end));
    await local(chunk, chunk + 1);
    let active = 0;
    let maximum = 0;
    const read = vi.fn(async (start: number, end: number) => {
      maximum = Math.max(maximum, ++active);
      await Promise.resolve();
      active--;
      return source.slice(start, end);
    });
    const blob = await assemblePdf(inkDb, hash, source.length, read);
    expect(maximum).toBe(3);
    expect(read.mock.calls.map(([a, b]) => [a, b])).toEqual([
      [0, chunk], [2 * chunk, 10 * chunk], [10 * chunk, 18 * chunk], [18 * chunk, 26 * chunk], [26 * chunk, source.length],
    ]);
    expect(await sha256Bytes(await blob.arrayBuffer())).toBe(hash);
    const network = vi.fn();
    vi.stubGlobal('fetch', network);
    const doc = { kind: 'pdf', sourceSha256: hash } as InkDocument;
    const offline = await documentSourceForExport(doc);
    expect(await sha256Bytes(await offline!.arrayBuffer())).toBe(hash);
    expect((await inkDb.blobs.get(hash))?.blob.size).toBe(source.length);
    expect(network).not.toHaveBeenCalled();
  });

  it('downloads only missing bytes through the normal export entry point and caches a verified file', async () => {
    const settings = useInkStore.getState().workspaceSettings;
    const source = new Uint8Array(chunk + 3).fill(8);
    const hash = await sha256Bytes(source.buffer);
    const local = cachedPdfReader(inkDb, hash, source.length, async (begin, end) => source.slice(begin, end));
    await local(0, 1);
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/url?')) return Response.json({ direct: false });
      expect(new Headers(init?.headers).get('Range')).toBe('bytes=524288-524290');
      return new Response(source.slice(chunk), { status: 206, headers: { 'Content-Range': 'bytes 524288-524290/524291' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    useInkStore.setState({ workspaceSettings: { ...settings, syncEnabled: true, serverUrl: 'https://example.test' } });
    try {
      const progress = vi.fn();
      const doc = { id: 'doc', kind: 'pdf', title: 'Paper', sourceSha256: hash } as InkDocument;
      const result = await documentSourceForExport(doc, progress);
      expect(progress.mock.calls).toEqual([[true], [false]]);
      expect(fetchMock.mock.calls[0][0]).toContain('purpose=export');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(await sha256Bytes(await result!.arrayBuffer())).toBe(hash);
      expect((await inkDb.blobs.get(hash))?.blob.size).toBe(source.length);
    } finally {
      useInkStore.setState({ workspaceSettings: settings });
    }
  });

  it('rejects corrupt data and clears poisoned chunks before retry', async () => {
    const hash = 'b'.repeat(64);
    await expect(assemblePdf(inkDb, hash, 10, async () => new Uint8Array(10))).rejects.toThrow('SHA-256');
    expect(await inkDb.blob_chunks.count()).toBe(0);
    expect(await inkDb.blobs.get(hash)).toBeUndefined();
    await inkDb.blobs.put({ sha256: hash, blob: new Blob(['invalid']) });
    await expect(documentSourceForExport({ kind: 'pdf', sourceSha256: hash } as InkDocument)).rejects.toThrow('SHA-256');
  });

  it('uses natural cloud download copy in progress and transfer labels', () => {
    for (const source of [modal, status]) {
      expect(source).toContain('正在从云端下载 PDF…');
      expect(source).not.toMatch(/['"`][^'"\n`]*(?:\bCDN\b|\bRange\b|补齐分块)[^'"\n`]*['"`]/);
    }
  });
});
