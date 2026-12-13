import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { Point } from '../canvas/geometry';
import { useInkStore } from '../store/useInkStore';
import type { CanvasTargetId } from '../types/ink';
import { normalizeImportPageSize, placeImportSpread, type ImportPageSize } from './pageFrameImport';
import { retainPdfPage } from './pdfPageLifetime';

export const PDF_PAGE_FRAME_MIME = 'application/x-inkos-pdf-page-frame';
const importGap = 24;

export async function measureImportPage(pdf: PDFDocumentProxy, page: number, measured?: { width: number; height: number }) {
  if (measured) return normalizeImportPageSize(page, measured.width, measured.height);
  const proxy = await pdf.getPage(page);
  const release = retainPdfPage(proxy);
  try {
    const { width, height } = proxy.getViewport({ scale: 1 });
    return normalizeImportPageSize(page, width, height);
  } finally {
    release();
  }
}

export function insertImportedPageFrames(targetId: CanvasTargetId, docId: string, pages: readonly ImportPageSize[],
  placement: { center: Point } | { drop: Point }): boolean {
  const store = useInkStore.getState();
  const positions = 'center' in placement ? placeImportSpread(pages, placement.center, importGap)
    : pages.map((page) => ({ ...page, ...placement.drop }));
  const z = (store.pageFramesByTarget[targetId] ?? []).reduce((highest, frame) => Math.max(highest, frame.z), -1);
  const createdAt = Date.now();
  return store.importPageFramesToCanvas(targetId, docId, positions.map((position, index) => ({
    ...position, id: crypto.randomUUID(), targetId, docId, z: z + 1 + index, createdAt,
  })));
}

// Keep the active reader's PDF available for the drop without reopening it or serializing page data.
let draggedPage: { token: string; workspaceId: string; docId: string; measure(): Promise<ImportPageSize> } | undefined;

export function startPageFrameDrag(data: DataTransfer, workspaceId: string, docId: string, measure: () => Promise<ImportPageSize>) {
  const token = crypto.randomUUID();
  data.setData(PDF_PAGE_FRAME_MIME, token);
  data.effectAllowed = 'copy';
  draggedPage = { token, workspaceId, docId, measure };
}

export function clearPageFrameDrag() {
  draggedPage = undefined;
}

export function takePageFrameDrag(data: DataTransfer, workspaceId: string | undefined) {
  const page = draggedPage;
  if (!page || page.workspaceId !== workspaceId || page.token !== data.getData(PDF_PAGE_FRAME_MIME)) return undefined;
  clearPageFrameDrag();
  return page;
}
