// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { afterEach, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { loadPdfThumbnail } from '../pdfThumbnail';
import { encodeThumbnailPack } from '../thumbnailPackFormat';
import { createThumbnailPackReader } from '../thumbnailPackReader';

const { read, open } = vi.hoisted(() => {
  const read = vi.fn();
  return { read, open: vi.fn(() => read) };
});
vi.mock('../../sync/syncClient', () => ({ createSyncClient: () => ({ createBlobRangeReader: open }) }));
vi.mock('../../store/collabStore', () => ({ getGuestShareAuthHeaders: () => null, useCollabStore: {} }));
vi.mock('../../store/useInkStore', () => ({ useInkStore: { getState: () => ({
  workspaceSettings: { syncEnabled: true, serverUrl: 'https://sync.example' },
}) } }));

const pdfHash = 'a'.repeat(64);
const packHash = 'b'.repeat(64);
const signal = new AbortController().signal;

afterEach(async () => {
  await inkDb.thumbnails.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('shares a short final header and requests only the two visible frames from the thumbnail blob', async () => {
  const frame = new TextEncoder().encode('RIFF1234WEBP');
  const pack = encodeThumbnailPack([frame, frame]);
  read.mockImplementation(async (begin: number, end: number) => pack.subarray(begin, end));
  const readPack = createThumbnailPackReader(pdfHash, { pdfSha256: pdfHash, batches: ['c'.repeat(64), packHash] }, 52);
  const getPage = vi.fn();
  const pdf = { getPage } as unknown as PDFDocumentProxy;
  const results = await Promise.all([51, 52].map((page) => loadPdfThumbnail(pdf, pdfHash, page, signal, { readPack })));
  expect(results).toEqual(Array(2).fill('data:image/webp;base64,UklGRjEyMzRXRUJQ'));
  expect(open).toHaveBeenCalledExactlyOnceWith(packHash, 'thumbnail');
  expect(read.mock.calls.map(([begin, end]) => [begin, end])).toEqual([[0, 32], [32, 44], [44, 56]]);
  expect(getPage).not.toHaveBeenCalled();
});

it('uses cached thumbnails and renders only requested pages on an older remote PDF, without a full read or worker', async () => {
  const worker = vi.fn();
  const fetch = vi.fn();
  vi.stubGlobal('Worker', worker);
  vi.stubGlobal('fetch', fetch);
  const getData = vi.fn();
  const getPage = vi.fn(async () => ({
    getViewport: () => ({ width: 100, height: 160 }),
    render: () => ({ promise: Promise.resolve() }), cleanup: vi.fn(),
  }));
  const pdf = { getPage, getData } as unknown as PDFDocumentProxy;
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/webp;base64,YQ==');
  await inkDb.thumbnails.put({ key: pdfHash + ':22', sha256: pdfHash, page: 22, dataUrl: 'cached' });
  const readPack = createThumbnailPackReader(pdfHash, undefined, 1000);
  expect(readPack).toBeUndefined();
  await expect(loadPdfThumbnail(pdf, pdfHash, 22, signal, { readPack })).resolves.toBe('cached');
  await expect(loadPdfThumbnail(pdf, pdfHash, 23, signal, { readPack })).resolves.toBe('data:image/webp;base64,YQ==');
  expect(getPage).toHaveBeenCalledExactlyOnceWith(23);
  expect(getData).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  expect(worker).not.toHaveBeenCalled();
});

it('rejects manifests that would read the PDF itself as a pack and respects cancellation', async () => {
  const readPack = createThumbnailPackReader(pdfHash, { pdfSha256: pdfHash, batches: [pdfHash] }, 1)!;
  await expect(readPack(1, signal)).rejects.toThrow('Missing thumbnail pack');
  await expect(readPack(1, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
  expect(open).not.toHaveBeenCalled();
});
