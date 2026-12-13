// @vitest-environment jsdom
import { createCanvas, loadImage, Path2D, type Canvas } from '@napi-rs/canvas';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InkSelection, PaperConfig } from '../../types/ink';
import { copySelection, readClipboard, selectionPng, validateSelection } from '../clipboard';
import { emptySelection } from '../geometry';

const selection: InkSelection = {
  strokes: [{
    id: 'rectangle', targetId: 'pdf-page:source:1', layerId: 'main', points: [], dirty: false, cluster_id: null, createdAt: 1, updatedAt: 1,
    bbox: { minX: 31, minY: -7, maxX: 51, maxY: 3 },
    brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#000000', size: 1, opacity: 1, smoothing: 0 },
    shape: { kind: 'rect', x1: 31, y1: -7, x2: 51, y2: 3, fillMode: 'fill', strokeColor: '#000000', fillColor: '#000000', strokeWidth: 1, opacity: 1 },
  }],
  notes: [], images: [], clips: [], pageFrames: [],
};
const kokuyo: PaperConfig = { pattern: 'dot-ruled', tone: 'kokuyo', spacing: 24, opacity: 1 };
const kokuyoPixel = [248, 247, 240, 255];
const whitePixel = [255, 255, 255, 255];

class TestClipboardItem {
  constructor(readonly formats: Record<string, Blob | Promise<Blob>>) {}
}

function readBlob(blob: Blob): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

async function rasterize(png: Blob) {
  const image = await loadImage(new Uint8Array(await readBlob(png)));
  const canvas = createCanvas(image.width, image.height);
  const context = canvas.getContext('2d');
  context.drawImage(image, 0, 0);
  return { width: canvas.width, height: canvas.height, pixel: (x: number, y: number) => Array.from(context.getImageData(x, y, 1, 1).data) };
}

describe('PNG and native clipboard selection', () => {
  let write: ReturnType<typeof vi.fn<(items: TestClipboardItem[]) => Promise<void>>>;

  beforeEach(() => {
    vi.stubGlobal('Path2D', Path2D);
    vi.stubGlobal('ClipboardItem', TestClipboardItem);
    write = vi.fn(async (items: TestClipboardItem[]) => { await items[0].formats['image/png']; });
    vi.stubGlobal('navigator', { clipboard: { write } });
    // Use PDF.js's canvas backend to check actual RGBA values and PNG dimensions in jsdom.
    const rasters = new WeakMap<HTMLCanvasElement, Canvas>();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      const raster = createCanvas(this.width, this.height);
      rasters.set(this, raster);
      return raster.getContext('2d');
    } as unknown as HTMLCanvasElement['getContext']);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (this: HTMLCanvasElement, callback) {
      const raster = rasters.get(this)!;
      callback(new Blob([new Uint8Array(raster.encodeSync('png'))], { type: 'image/png' }));
    });
  });

  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function copy(options?: Parameters<typeof copySelection>[1]) {
    await copySelection(selection, options);
    const { formats } = write.mock.lastCall![0][0];
    const png = await formats['image/png'];
    expect(png.type).toBe('image/png');
    return { formats, png, raster: await rasterize(png) };
  }

  it.each([
    { name: 'Kokuyo', options: { paper: kokuyo }, rgba: kokuyoPixel },
    { name: 'white paper', options: { paper: { ...kokuyo, tone: 'white', pattern: 'blank' }, includePaperBackground: true }, rgba: whitePixel },
    { name: 'light PDF fallback', options: undefined, rgba: whitePixel },
    { name: 'dark PDF fallback', options: { darkPaper: true }, rgba: [24, 26, 31, 255] },
  ] satisfies { name: string; options?: Parameters<typeof copySelection>[1]; rgba: number[] }[])(
    'adds an opaque $name background and 18 units of padding per edge', async ({ options, rgba }) => {
      const { raster } = await copy(options);
      expect([raster.width, raster.height]).toEqual([(20 + 2 * 18) * 2, (10 + 2 * 18) * 2]);
      expect(raster.pixel(0, 0)).toEqual(rgba);
      expect(raster.pixel(35, 40)).toEqual(rgba);
      expect(raster.pixel(36, 40)).toEqual([0, 0, 0, 255]);
    },
  );

  it.each(['dot-ruled', 'grid', 'dot', 'ruled'] as const)('aligns the %s pattern to selection world coordinates', async (pattern) => {
    const { raster } = await copy({ paper: { ...kokuyo, pattern } });
    expect(raster.pixel(22, 2)).toEqual([207, 220, 226, 255]); // World point (24, -24).
    expect(raster.pixel(21, 1)).toEqual(kokuyoPixel);
  });

  it('keeps PNG padding transparent when disabled, even with a paper configuration', async () => {
    const { raster } = await copy({ paper: kokuyo, darkPaper: true, includePaperBackground: false, padding: 5 });
    expect([raster.width, raster.height]).toEqual([60, 40]);
    expect(raster.pixel(0, 0)).toEqual([0, 0, 0, 0]);
    expect(raster.pixel(10, 15)).toEqual([0, 0, 0, 255]);
  });

  it('prefers the intact editable selection on paste when an opaque PNG is also available', async () => {
    const { formats, png, raster } = await copy({ paper: kokuyo });
    const html = new TextDecoder().decode(await readBlob(await formats['text/html']));
    const file = new File([png], 'selection.png', { type: png.type });
    const data = {
      types: ['text/html', 'image/png'], getData: (type: string) => type === 'text/html' ? html : '',
      items: [], files: [file],
    } as unknown as DataTransfer;

    expect(raster.pixel(0, 0)).toEqual(kokuyoPixel);
    const pasted = await readClipboard(data);
    expect(pasted).toEqual({ kind: 'inkos', selection });
    if (pasted?.kind !== 'inkos') throw new Error('Expected an editable InkOS selection');
    const internal = await rasterize(await selectionPng(pasted.selection, { padding: 18 }));
    expect(internal.pixel(0, 0)).toEqual([0, 0, 0, 0]);
    expect(internal.pixel(36, 40)).toEqual([0, 0, 0, 255]);
  });

  it('preserves a referenced PDF page in a native clipboard selection and paints a PNG placeholder', async () => {
    const frame = { id: 'frame', targetId: 'board:test' as const, docId: 'source', page: 2, x: 5, y: 10, w: 60, h: 80, z: 2, createdAt: 0 };
    const framesOnly = { ...emptySelection, pageFrames: [frame] };
    await copySelection(framesOnly, { includePaperBackground: false, padding: 0 });
    const { formats } = write.mock.lastCall![0][0];
    const html = new TextDecoder().decode(await readBlob(await formats['text/html']));
    const data = { types: ['text/html'], getData: () => html, items: [], files: [] } as unknown as DataTransfer;
    expect(await readClipboard(data)).toEqual({ kind: 'inkos', selection: framesOnly });
    const { pixel } = await rasterize(await formats['image/png']);
    expect(pixel(100, 100)).toEqual(whitePixel);
    expect(validateSelection({ strokes: [], notes: [], images: [], clips: [] })).toEqual(emptySelection);
  });
});
