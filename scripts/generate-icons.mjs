import { mkdirSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const size = 32;
const directory = new URL('../src-tauri/icons/', import.meta.url);
const pixels = Buffer.alloc(size * size * 4);

for (let y = 0; y < size; y++) {
  for (let x = 0; x < size; x++) {
    const isPen = x + y >= 27 && x + y <= 34 && x - y >= -10 && x - y <= 14;
    pixels.set(isPen ? [244, 246, 255, 255] : [37, 48, 77, 255], (y * size + x) * 4);
  }
}

function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  let crc = 0xffffffff;
  for (const byte of body) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE((~crc) >>> 0);
  return Buffer.concat([length, body, checksum]);
}

const rowBytes = size * 4;
const scanlines = Buffer.alloc(size * (rowBytes + 1));
for (let y = 0; y < size; y++) {
  pixels.copy(scanlines, y * (rowBytes + 1) + 1, y * rowBytes, (y + 1) * rowBytes);
}

const pngHeader = Buffer.alloc(13);
pngHeader.writeUInt32BE(size, 0);
pngHeader.writeUInt32BE(size, 4);
pngHeader[8] = 8;
pngHeader[9] = 6;
const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  pngChunk('IHDR', pngHeader),
  pngChunk('IDAT', deflateSync(scanlines)),
  pngChunk('IEND', Buffer.alloc(0)),
]);

// Store a 32-bit Windows bitmap with bottom-up BGRA rows and an opaque AND mask.
const bitmapHeader = Buffer.alloc(40);
bitmapHeader.writeUInt32LE(bitmapHeader.length, 0);
bitmapHeader.writeInt32LE(size, 4);
bitmapHeader.writeInt32LE(size * 2, 8);
bitmapHeader.writeUInt16LE(1, 12);
bitmapHeader.writeUInt16LE(32, 14);
const bitmapPixels = Buffer.alloc(pixels.length);
for (let y = 0; y < size; y++) {
  for (let x = 0; x < size; x++) {
    const pixel = (y * size + x) * 4;
    const flipped = ((size - 1 - y) * size + x) * 4;
    bitmapPixels.set([pixels[pixel + 2], pixels[pixel + 1], pixels[pixel], pixels[pixel + 3]], flipped);
  }
}
const mask = Buffer.alloc(Math.ceil(size / 32) * 4 * size);
const icoHeader = Buffer.alloc(22);
icoHeader.writeUInt16LE(1, 2);
icoHeader.writeUInt16LE(1, 4);
icoHeader[6] = size;
icoHeader[7] = size;
icoHeader.writeUInt16LE(1, 10);
icoHeader.writeUInt16LE(32, 12);
icoHeader.writeUInt32LE(bitmapHeader.length + bitmapPixels.length + mask.length, 14);
icoHeader.writeUInt32LE(icoHeader.length, 18);

mkdirSync(directory, { recursive: true });
writeFileSync(new URL('icon.png', directory), png);
writeFileSync(new URL('icon.ico', directory), Buffer.concat([icoHeader, bitmapHeader, bitmapPixels, mask]));
