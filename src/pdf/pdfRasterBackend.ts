import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { renderPdfPage } from './pdfPageLifetime';
import { mayHaveShading, probeShading, releaseShadingProbe } from './pdfShadingProbe';

export const MAX_PDFIUM_BYTES = 32 * 1024 * 1024;
type Backend = 'pdfjs' | 'pdfium';
export type RasterBackend = Backend | 'pending';
interface RasterSource {
  blob: Blob;
  fingerprint: string;
  controller: AbortController;
  pages: Map<number, Backend>;
  close?: () => void;
}

const sources = new WeakMap<PDFDocumentProxy, RasterSource>();

export function prepareRasterBlob(bytes: Uint8Array, original?: Blob): Blob | undefined {
  if (bytes.byteLength > MAX_PDFIUM_BYTES) {
    console.debug('[PDF] Over 32 MiB; using PDF.js only.');
    return;
  }
  if (!mayHaveShading(bytes)) return;
  return original ?? new Blob([new Uint8Array(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength)]);
}

export function registerPdfRasterSource(pdf: PDFDocumentProxy, blob: Blob, sha?: string) {
  if (blob.size > MAX_PDFIUM_BYTES) {
    console.debug('[PDF] Over 32 MiB; using PDF.js only.');
    return;
  }
  const source: RasterSource = {
    blob, fingerprint: `${sha ?? ''}:${pdf.fingerprints?.[0] ?? ''}`,
    controller: new AbortController(), pages: new Map(),
  };
  sources.set(pdf, source);
  return () => {
    if (sources.get(pdf) !== source) return;
    sources.delete(pdf);
    source.controller.abort();
    source.close?.();
    releaseShadingProbe(blob);
  };
}

export function rasterBackend(pdf: PDFDocumentProxy, pageNumber: number): RasterBackend {
  const source = sources.get(pdf);
  return source ? source.pages.get(pageNumber) ?? 'pending' : 'pdfjs';
}

export async function drawWithFallback(page: PDFPageProxy, params: Parameters<PDFPageProxy['render']>[0],
  signal: AbortSignal, pdf: PDFDocumentProxy): Promise<Backend> {
  signal.throwIfAborted();
  const source = sources.get(pdf);
  const pageNumber = page.pageNumber;
  if (source && source.pages.get(pageNumber) !== 'pdfjs') {
    const active = AbortSignal.any([signal, source.controller.signal]);
    try {
      const hit = source.pages.get(pageNumber) === 'pdfium' ||
        await probeShading(source.blob, source.fingerprint, pageNumber - 1) === 'type1';
      active.throwIfAborted();
      if (hit) {
        const { renderPdfium, closePdfium } = await import('./pdfiumRenderer');
        active.throwIfAborted();
        source.close = () => closePdfium(source.blob);
        await renderPdfium(source.blob, page, params, active);
        active.throwIfAborted();
        source.pages.set(pageNumber, 'pdfium');
        return 'pdfium';
      }
    } catch (error) {
      active.throwIfAborted();
      if (error instanceof Error && error.name === 'AbortError') throw error;
    }
    source.pages.set(pageNumber, 'pdfjs');
  }
  await renderPdfPage(page, params, signal);
  return 'pdfjs';
}
