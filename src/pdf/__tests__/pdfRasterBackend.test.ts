import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  drawWithFallback,
  MAX_PDFIUM_BYTES,
  prepareRasterBlob,
  rasterBackend,
  registerPdfRasterSource,
} from '../pdfRasterBackend';

const renderPdfPage = vi.fn<(...args: unknown[]) => Promise<void>>();
const probeShading = vi.fn<(...args: unknown[]) => Promise<'type1' | 'none' | 'unknown'>>();
const releaseShadingProbe = vi.fn();
const mayHaveShading = vi.fn<(...args: unknown[]) => boolean>();
const renderPdfium = vi.fn<(...args: unknown[]) => Promise<void>>();
const closePdfium = vi.fn();

vi.mock('../pdfPageLifetime', () => ({
  renderPdfPage: (...args: unknown[]) => renderPdfPage(...args),
}));

vi.mock('../pdfShadingProbe', () => ({
  mayHaveShading: (...args: unknown[]) => mayHaveShading(...args),
  probeShading: (...args: unknown[]) => probeShading(...args),
  releaseShadingProbe: (...args: unknown[]) => releaseShadingProbe(...args),
}));

vi.mock('../pdfiumRenderer', () => ({
  renderPdfium: (...args: unknown[]) => renderPdfium(...args),
  closePdfium: (...args: unknown[]) => closePdfium(...args),
}));

function fakePdf(fingerprint = 'fp-1') {
  return { fingerprints: [fingerprint] } as unknown as PDFDocumentProxy;
}

function fakePage(pageNumber = 1) {
  return { pageNumber } as unknown as PDFPageProxy;
}

function fakeParams() {
  return { canvas: {} as HTMLCanvasElement, viewport: { transform: [1, 0, 0, -1, 0, 100] } } as Parameters<PDFPageProxy['render']>[0];
}

describe('pdfRasterBackend fallback policy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mayHaveShading.mockReturnValue(true);
    probeShading.mockResolvedValue('type1');
    renderPdfPage.mockResolvedValue(undefined);
    renderPdfium.mockResolvedValue(undefined);
  });

  it('skips PDFium and logs when source exceeds 32 MiB', () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const huge = new Uint8Array(MAX_PDFIUM_BYTES + 1);
    expect(prepareRasterBlob(huge)).toBeUndefined();
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('32 MiB'));

    const pdf = fakePdf();
    const hugeBlob = new Blob([new Uint8Array(1)]);
    Object.defineProperty(hugeBlob, 'size', { value: MAX_PDFIUM_BYTES + 1 });
    expect(registerPdfRasterSource(pdf, hugeBlob)).toBeUndefined();
    expect(rasterBackend(pdf, 1)).toBe('pdfjs');
    debug.mockRestore();
  });

  it('uses PDFium when Type 1 shading is detected and caches backend per page', async () => {
    const pdf = fakePdf();
    const blob = new Blob([new Uint8Array([1, 2, 3])]);
    const release = registerPdfRasterSource(pdf, blob, 'sha-1');
    const page = fakePage(8);
    const controller = new AbortController();

    expect(rasterBackend(pdf, 8)).toBe('pending');
    await expect(drawWithFallback(page, fakeParams(), controller.signal, pdf)).resolves.toBe('pdfium');
    expect(rasterBackend(pdf, 8)).toBe('pdfium');
    expect(renderPdfium).toHaveBeenCalledTimes(1);
    expect(renderPdfPage).not.toHaveBeenCalled();

    // Second render reuses cached 'pdfium' decision without re-probing.
    await expect(drawWithFallback(page, fakeParams(), controller.signal, pdf)).resolves.toBe('pdfium');
    expect(probeShading).toHaveBeenCalledTimes(1);

    release?.();
    expect(closePdfium).toHaveBeenCalledWith(blob);
    expect(releaseShadingProbe).toHaveBeenCalledWith(blob);
  });

  it('falls back to PDF.js gracefully and locks the page when PDFium fails', async () => {
    renderPdfium.mockRejectedValueOnce(new Error('WASM init failed'));
    const pdf = fakePdf();
    const blob = new Blob([new Uint8Array([1, 2, 3])]);
    registerPdfRasterSource(pdf, blob, 'sha-2');
    const page = fakePage(8);
    const controller = new AbortController();

    await expect(drawWithFallback(page, fakeParams(), controller.signal, pdf)).resolves.toBe('pdfjs');
    expect(rasterBackend(pdf, 8)).toBe('pdfjs');
    expect(renderPdfium).toHaveBeenCalledTimes(1);
    expect(renderPdfPage).toHaveBeenCalledTimes(1);

    // Subsequent render stays on PDF.js without retrying PDFium.
    await expect(drawWithFallback(page, fakeParams(), controller.signal, pdf)).resolves.toBe('pdfjs');
    expect(renderPdfium).toHaveBeenCalledTimes(1);
    expect(renderPdfPage).toHaveBeenCalledTimes(2);
  });

  it('propagates AbortError without falling back to PDF.js', async () => {
    const pdf = fakePdf();
    const blob = new Blob([new Uint8Array([1, 2, 3])]);
    registerPdfRasterSource(pdf, blob, 'sha-3');
    const controller = new AbortController();
    renderPdfium.mockImplementationOnce(async () => {
      controller.abort();
      const err = new Error('Aborted');
      err.name = 'AbortError';
      throw err;
    });

    await expect(drawWithFallback(fakePage(8), fakeParams(), controller.signal, pdf)).rejects.toThrow();
    expect(renderPdfPage).not.toHaveBeenCalled();
  });
});
