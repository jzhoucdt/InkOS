export const THUMBNAIL_BATCH_SIZE = 50;
export const THUMBNAIL_HEADER_LIMIT = 16 + THUMBNAIL_BATCH_SIZE * 8;
const magic = new TextEncoder().encode('INKTHUMB');

export interface ThumbnailPackHeader {
  version: 1;
  pageCount: number;
  headerSize: number;
  offsets: number[];
  sizes: number[];
  byteLength: number;
}

function headerSize(count: number) {
  if (count < 1 || count > THUMBNAIL_BATCH_SIZE) throw new RangeError('Invalid thumbnail page count');
  return 16 + 8 * count;
}

export function encodeThumbnailPack(frames: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const count = frames.length;
  let offset = headerSize(count);
  const length = frames.reduce((sum, frame) => sum + frame.byteLength, offset);
  if (length > 0xffffffff || frames.some((frame) => !frame.length)) throw new RangeError('Invalid thumbnail size');
  const bytes = new Uint8Array(length);
  const view = new DataView(bytes.buffer);
  bytes.set(magic);
  view.setUint16(8, 1, true);
  view.setUint16(10, count, true);
  frames.forEach((frame, index) => {
    view.setUint32(16 + index * 4, offset, true);
    view.setUint32(16 + (count + index) * 4, frame.byteLength, true);
    bytes.set(frame, offset);
    offset += frame.byteLength;
  });
  return bytes;
}

export function parseThumbnailPackHeader(bytes: Uint8Array): ThumbnailPackHeader {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 16 || magic.some((byte, i) => bytes[i] !== byte) ||
      view.getUint16(8, true) !== 1 || view.getUint32(12, true) !== 0) {
    throw new Error('Invalid INKTHUMB header');
  }
  const pageCount = view.getUint16(10, true);
  const size = headerSize(pageCount);
  if (bytes.length < size) throw new Error('Truncated thumbnail tables');
  const offsets: number[] = [];
  const sizes: number[] = [];
  let byteLength = size;
  for (let i = 0; i < pageCount; i++) {
    const offset = view.getUint32(16 + i * 4, true);
    const length = view.getUint32(16 + (pageCount + i) * 4, true);
    if (offset !== byteLength || !length || offset + length > 0xffffffff) throw new Error('Invalid thumbnail tables');
    offsets.push(offset);
    sizes.push(length);
    byteLength += length;
  }
  return { version: 1, pageCount, headerSize: size, offsets, sizes, byteLength };
}

// Frame indices are zero based within each pack. HTTP byte ranges include both endpoints.
export function thumbnailFrameRange(header: ThumbnailPackHeader, index: number) {
  if (!Number.isInteger(index) || index < 0 || index >= header.pageCount) throw new RangeError('Invalid thumbnail index');
  const start = header.offsets[index];
  return { start, endInclusive: start + header.sizes[index] - 1 };
}

export function extractThumbnailFrame(bytes: Uint8Array, index: number, header = parseThumbnailPackHeader(bytes)) {
  const { start, endInclusive } = thumbnailFrameRange(header, index);
  if (endInclusive >= bytes.length) throw new Error('Truncated thumbnail frame');
  return bytes.subarray(start, endInclusive + 1);
}

export function decodeThumbnailPack(bytes: Uint8Array) {
  const header = parseThumbnailPackHeader(bytes);
  if (header.byteLength !== bytes.length) throw new Error('Invalid thumbnail pack length');
  return header.offsets.map((_, index) => extractThumbnailFrame(bytes, index, header));
}
