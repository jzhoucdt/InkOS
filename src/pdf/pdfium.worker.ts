/// <reference lib="webworker" />

import { init, type WrappedPdfiumModule } from '@embedpdf/pdfium';
import wasmUrl from '@embedpdf/pdfium/pdfium.wasm?url&no-inline';
import { fetchLocalAssetBuffer } from '../services/assetFetchService';
import { MAX_PDF_RASTER_EDGE, MAX_PDF_RASTER_PIXELS } from './pdfRasterPool';
import { pdfiumRenderMatrix } from './pdfiumGeometry';

export type PdfiumRequest = {
  id: number;
  sourceId: number;
  blob?: Blob;
  pageIndex: number;
  width: number;
  height: number;
  matrix: number[];
  view: number[];
  rotation: number;
};

type Pdfium = WrappedPdfiumModule & { pdfium: { HEAPU8: Uint8Array<ArrayBuffer> } };
const scope = self as unknown as DedicatedWorkerGlobalScope;
const FPDF_ANNOT = 0x01;
const FPDF_REVERSE_BYTE_ORDER = 0x10;
const FPDF_ANNOT_WIDGET = 20;
const MATRIX_BYTES = 6 * Float32Array.BYTES_PER_ELEMENT;
const RECT_BYTES = 4 * Float32Array.BYTES_PER_ELEMENT;
let pdfium: Pdfium | undefined;
let active: { sourceId: number; handle: number; pointer: number } | undefined;

async function initialize(): Promise<Pdfium> {
  const wasmBinary = await fetchLocalAssetBuffer(wasmUrl, 'PDFium WASM load failed');
  const api = await init({ wasmBinary }) as Pdfium;
  api.PDFiumExt_Init();
  return api;
}

function closeDocument(api: Pdfium) {
  if (!active) return;
  const { handle, pointer } = active;
  active = undefined;
  try {
    api.FPDF_CloseDocument(handle);
  } finally {
    api.pdfium.wasmExports.free(pointer);
  }
}

async function openDocument(api: Pdfium, { sourceId, blob }: PdfiumRequest) {
  if (active?.sourceId === sourceId) return active.handle;
  if (!blob?.size || blob.size > 32 * 1024 * 1024) throw new Error('Missing or oversized PDF source');
  closeDocument(api);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const pointer = api.pdfium.wasmExports.malloc(bytes.length);
  if (!pointer) throw new Error('PDFium source allocation failed');
  let handle = 0;
  try {
    api.pdfium.HEAPU8.set(bytes, pointer);
    handle = api.FPDF_LoadMemDocument(pointer, bytes.length, '');
    if (!handle) throw new Error(`PDFium document load failed (${api.FPDF_GetLastError()})`);
    active = { sourceId, handle, pointer };
    return handle;
  } finally {
    if (!handle) api.pdfium.wasmExports.free(pointer);
  }
}

function checkAnnotations(api: Pdfium, page: number) {
  const count = api.FPDFPage_GetAnnotCount(page);
  for (let index = 0; index < count; index++) {
    const annotation = api.FPDFPage_GetAnnot(page, index);
    if (!annotation) throw new Error('PDFium annotation load failed');
    try {
      if (api.FPDFAnnot_GetSubtype(annotation) === FPDF_ANNOT_WIDGET) {
        throw new Error('PDF form widgets require PDF.js');
      }
    } finally {
      api.FPDFPage_CloseAnnot(annotation);
    }
  }
}

function render(api: Pdfium, document: number, request: PdfiumRequest): ArrayBuffer {
  const { pageIndex, width, height, matrix, view, rotation } = request;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      width > MAX_PDF_RASTER_EDGE || height > MAX_PDF_RASTER_EDGE || width * height > MAX_PDF_RASTER_PIXELS ||
      !Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= api.FPDF_GetPageCount(document)) {
    throw new Error('Invalid PDFium raster request');
  }
  const transform = pdfiumRenderMatrix(matrix, view, rotation);
  const page = api.FPDF_LoadPage(document, pageIndex);
  if (!page) throw new Error(`PDFium page load failed (${api.FPDF_GetLastError()})`);
  let bitmap = 0;
  let params = 0;
  try {
    checkAnnotations(api, page);
    params = api.pdfium.wasmExports.malloc(MATRIX_BYTES + RECT_BYTES);
    if (!params) throw new Error('PDFium matrix allocation failed');
    const clip = params + MATRIX_BYTES;
    if (api.FPDFPage_GetRotation(page) * 90 !== rotation || !api.FPDF_GetPageBoundingBox(page, clip)) {
      throw new Error('Incompatible PDFium page geometry');
    }
    const rect = new Float32Array(api.pdfium.HEAPU8.buffer, clip, 4);
    const [left, bottom, right, top] = view;
    if (![left, top, right, bottom].every((value, index) => Math.abs(value - rect[index]) < 0.001)) {
      throw new Error('Incompatible PDFium crop box');
    }
    rect.set([0, 0, width, height]);
    new Float32Array(api.pdfium.HEAPU8.buffer, params, 6).set(transform);
    bitmap = api.FPDFBitmap_Create(width, height, 1);
    if (!bitmap || api.FPDFBitmap_GetStride(bitmap) !== width * 4 ||
        !api.FPDFBitmap_FillRect(bitmap, 0, 0, width, height, 0xffffffff)) {
      throw new Error('PDFium bitmap creation failed');
    }
    api.FPDF_RenderPageBitmapWithMatrix(bitmap, page, params, clip, FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER);
    const buffer = api.FPDFBitmap_GetBuffer(bitmap);
    if (!buffer) throw new Error('Missing PDFium bitmap buffer');
    return api.pdfium.HEAPU8.slice(buffer, buffer + width * height * 4).buffer;
  } finally {
    if (bitmap) api.FPDFBitmap_Destroy(bitmap);
    if (params) api.pdfium.wasmExports.free(params);
    api.FPDF_ClosePage(page);
  }
}

scope.onmessage = async ({ data }: MessageEvent<PdfiumRequest | { close: true }>) => {
  if ('close' in data) {
    try {
      if (pdfium) {
        closeDocument(pdfium);
        pdfium.FPDF_DestroyLibrary();
      }
    } finally {
      scope.close();
    }
    return;
  }
  try {
    pdfium ??= await initialize();
    const document = await openDocument(pdfium, data);
    const pixels = render(pdfium, document, data);
    scope.postMessage({ id: data.id, pixels }, [pixels]);
  } catch (error) {
    scope.postMessage({ id: data.id, error: error instanceof Error ? error.message : String(error) });
  }
};
