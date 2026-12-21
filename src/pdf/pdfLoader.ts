import { getDocument, GlobalWorkerOptions, PDFDataRangeTransport } from 'pdfjs-dist/legacy/build/pdf.mjs';
import pdfWorkerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import pdfRendererUrl from 'pdfjs-dist/legacy/build/pdf.renderer.min.mjs?url';
import { RANGE_CHUNK_SIZE } from '../sync/transferConstants';
import { getHardwareProfile } from '../runtime/hardwareProfile';
import { LocalPdfResources } from './pdfResources';

GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
GlobalWorkerOptions.rendererSrc = pdfRendererUrl;

export function loadPdf(source: Uint8Array | PDFDataRangeTransport) {
  const input = source instanceof PDFDataRangeTransport
    ? { range: source, rangeChunkSize: RANGE_CHUNK_SIZE, disableAutoFetch: true, disableStream: true }
    : { data: source };
  const { enableHWA } = getHardwareProfile().pdf;
  return getDocument({ ...input, BinaryDataFactory: LocalPdfResources, enableHWA });
}
