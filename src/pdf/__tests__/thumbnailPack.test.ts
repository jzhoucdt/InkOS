import { afterEach, expect, it, vi } from 'vitest';
import {
  decodeThumbnailPack, encodeThumbnailPack, extractThumbnailFrame, parseThumbnailPackHeader,
  THUMBNAIL_HEADER_LIMIT, thumbnailFrameRange,
} from '../thumbnailPackFormat';
import { generateThumbnailPacks } from '../thumbnailPackImport';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('round trips 50 variable-sized WebP frames and uses absolute little-endian offsets in a header-only read', () => {
  const frames = Array.from({ length: 50 }, (_, i) => new Uint8Array(100 + i).fill(i));
  const pack = encodeThumbnailPack(frames);
  expect(new TextDecoder().decode(pack.subarray(0, 8))).toBe('INKTHUMB');
  expect([...pack.subarray(8, 16)]).toEqual([1, 0, 50, 0, 0, 0, 0, 0]);
  const embedded = new Uint8Array(420);
  embedded.set(pack.subarray(0, THUMBNAIL_HEADER_LIMIT), 4);
  const header = parseThumbnailPackHeader(embedded.subarray(4));
  expect(header).toMatchObject({ pageCount: 50, headerSize: 416, byteLength: pack.length });
  expect(thumbnailFrameRange(header, 0)).toEqual({ start: 416, endInclusive: 515 });
  expect(thumbnailFrameRange(header, 1)).toEqual({ start: 516, endInclusive: 616 });
  expect(thumbnailFrameRange(header, 49)).toEqual({ start: pack.length - 149, endInclusive: pack.length - 1 });
  expect(extractThumbnailFrame(pack, 49)).toEqual(frames[49]);
  expect(decodeThumbnailPack(pack)).toEqual(frames);
  expect(() => thumbnailFrameRange(header, 50)).toThrow();
});

it('rejects corrupt headers, invalid page counts, overlapping frames and incomplete data', () => {
  expect(() => encodeThumbnailPack([])).toThrow();
  expect(() => encodeThumbnailPack(Array(51).fill(new Uint8Array(2)))).toThrow();
  expect(() => encodeThumbnailPack([new Uint8Array()])).toThrow();
  const bytes = encodeThumbnailPack([new Uint8Array(2), new Uint8Array(4)]);
  for (const position of [0, 8, 10, 12, 16, 20, 24]) {
    const broken = bytes.slice();
    broken[position] = position === 10 ? 51 : position === 12 ? 1 : 0;
    expect(() => parseThumbnailPackHeader(broken)).toThrow();
  }
  expect(() => parseThumbnailPackHeader(bytes.subarray(0, 31))).toThrow();
  expect(() => decodeThumbnailPack(bytes.subarray(0, -1))).toThrow();
  expect(() => extractThumbnailFrame(bytes.subarray(0, -1), 1)).toThrow();
});

it('hands the worker the imported Blob and discards partial results after an error', async () => {
  const source = new Blob(['local PDF']);
  const terminate = vi.fn();
  const postMessage = vi.fn();
  vi.stubGlobal('OffscreenCanvas', class {});
  vi.stubGlobal('Worker', class {
    terminate = terminate;
    onmessage!: (event: { data: unknown }) => void;
    postMessage(blob: Blob) {
      postMessage(blob);
      this.onmessage({ data: { type: 'batch', sha256: 'a'.repeat(64), blob: new Blob(['one']) } });
      this.onmessage({ data: { type: 'error' } });
    }
  });
  await expect(generateThumbnailPacks(source)).resolves.toEqual([]);
  expect(postMessage).toHaveBeenCalledExactlyOnceWith(source);
  expect(terminate).toHaveBeenCalledOnce();
});

it('renders 51 local pages as two 320 by 440 WebP batches at quality 0.75', async () => {
  const render = vi.fn(() => ({ promise: Promise.resolve() }));
  const cleanup = vi.fn();
  const destroy = vi.fn();
  const getPage = vi.fn(async () => ({
    getViewport: ({ scale }: { scale: number }) => ({ width: 640 * scale, height: 480 * scale }), render, cleanup,
  }));
  const getDocument = vi.fn(() => ({ promise: Promise.resolve({ numPages: 51, getPage }), destroy }));
  vi.doMock('pdfjs-dist/legacy/build/pdf.mjs', () => ({ getDocument, GlobalWorkerOptions: {} }));
  const convertToBlob = vi.fn(async () => new Blob(['RIFF1234WEBP'], { type: 'image/webp' }));
  const dimensions = vi.fn();
  vi.stubGlobal('OffscreenCanvas', class {
    constructor(width: number, height: number) { dimensions(width, height); }
    getContext() { return {}; }
    convertToBlob = convertToBlob;
  });
  vi.stubGlobal('Worker', class { terminate() {} });
  const messages: Array<{ type: string; blob: Blob }> = [];
  const scope = { postMessage: (data: typeof messages[number]) => messages.push(data), onmessage: vi.fn() };
  vi.stubGlobal('self', scope);
  try {
    await import('../thumbnailPack.worker');
    scope.onmessage({ data: new Blob(['pdf']) });
    await vi.waitFor(() => expect(messages.at(-1)?.type).toBe('done'));
    expect(messages.map(({ type }) => type)).toEqual(['batch', 'batch', 'done']);
    for (const [index, count] of [50, 1].entries()) {
      const bytes = new Uint8Array(await messages[index].blob.arrayBuffer());
      expect(decodeThumbnailPack(bytes)).toHaveLength(count);
    }
    expect(getPage).toHaveBeenCalledTimes(51);
    expect(dimensions).toHaveBeenCalledWith(320, 440);
    expect(convertToBlob).toHaveBeenCalledWith({ type: 'image/webp', quality: 0.75 });
    expect(cleanup).toHaveBeenCalledTimes(51);
    expect(destroy).toHaveBeenCalledOnce();
  } finally {
    vi.doUnmock('pdfjs-dist/legacy/build/pdf.mjs');
  }
});
