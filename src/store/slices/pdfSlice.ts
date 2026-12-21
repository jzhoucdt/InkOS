import { clampMarginPx } from '../../pdf/margin';
import { listPdfPages } from '../../pdf/pdfPageOrder';
import { canEditWorkspaceContent } from '../collabStore';
import type { BBox } from '../../types/ink';
import { pdfPagesSnapshot, sameValue, type InkGetState, type InkSetState, type InkStoreRuntime, type PdfPagesSnapshot } from './types';

function normalizePageCount(count: number): number {
  return Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
}

function normalizePage(page: number, pageCount: number): number {
  const clampedPage = Number.isFinite(page) ? Math.max(1, Math.trunc(page)) : 1;
  return pageCount > 0 ? Math.min(clampedPage, pageCount) : clampedPage;
}

export function createPdfSlice(set: InkSetState, get: InkGetState, runtime: InkStoreRuntime) {
  return {
    activePdfName: null as string | null,
    activePdfDocId: null as string | null,
    scratchpadPinnedPageId: null as number | null,
    pdfPageCount: 0,
    pdfCurrentPage: 1,
    pdfJumpRequest: null as { page: number; nonce: number; bbox?: BBox; docId?: string; paneId?: string } | null,

    setActivePdf: (activePdfName: string | null, activePdfDocId: string | null, pageCount = 0) => set({
      activePdfName,
      activePdfDocId,
      scratchpadPinnedPageId: activePdfDocId === get().activePdfDocId ? get().scratchpadPinnedPageId : null,
      pdfPageCount: normalizePageCount(pageCount),
      pdfCurrentPage: 1,
      pdfJumpRequest: get().pdfJumpRequest?.docId === activePdfDocId ? get().pdfJumpRequest : null,
    }),
    updatePdfPages: (docId: string, next: Partial<PdfPagesSnapshot>) => {
      if (!canEditWorkspaceContent()) return false;
      const doc = get().documents.find(({ id }) => id === docId);
      if (doc?.kind !== 'pdf') return false;
      const before = pdfPagesSnapshot(doc.pageCount, doc);
      const after = pdfPagesSnapshot(doc.pageCount, {
        virtualPages: next.virtualPages ?? before.virtualPages,
        hiddenPages: next.hiddenPages ?? before.hiddenPages,
      });
      if (sameValue(before, after) || (doc.pageCount > 0 && !listPdfPages(doc.pageCount, after.virtualPages, after.hiddenPages).length)) return false;
      runtime.commitWorkspace(doc.parentWorkspaceId ?? doc.id, [{ collection: 'pdfPages', docId, before, after }]);
      return true;
    },
    setPdfPageCount: (pageCount: number) => {
      const pdfPageCount = normalizePageCount(pageCount);
      const { activePdfDocId, pdfCurrentPage, pdfJumpRequest } = get();
      const foreign = pdfJumpRequest?.docId && pdfJumpRequest.docId !== activePdfDocId;
      set({
        pdfPageCount,
        pdfCurrentPage: normalizePage(pdfCurrentPage, pdfPageCount),
        pdfJumpRequest: foreign ? pdfJumpRequest : pdfJumpRequest && {
          ...pdfJumpRequest,
          page: normalizePage(pdfJumpRequest.page, pdfPageCount),
        },
      });
    },
    setPdfCurrentPage: (page: number) => set({ pdfCurrentPage: normalizePage(page, get().pdfPageCount) }),
    setPdfMarginPx: (margin: number) => {
      if (Number.isFinite(margin)) runtime.savePreferences({ pdfMarginPx: clampMarginPx(margin) });
    },
    requestPdfJump: (page: number, bbox?: BBox, docId?: string, paneId?: string) => {
      // A jump into another pane's PDF cannot be clamped against the active PDF's page count.
      const foreign = docId !== undefined && docId !== get().activePdfDocId;
      const target = foreign ? Math.max(1, Math.round(Number.isFinite(page) ? page : 1)) : normalizePage(page, get().pdfPageCount);
      set({ pdfJumpRequest: { page: target, nonce: ++runtime.pdfJumpNonce, bbox, ...(docId !== undefined && { docId }), ...(paneId && { paneId }) } });
    },
    clearPdfJumpRequest: (nonce?: number) => {
      if (nonce === undefined || nonce === get().pdfJumpRequest?.nonce) set({ pdfJumpRequest: null });
    },
    setScratchpadPinnedPageId: (scratchpadPinnedPageId: number | null) => set({ scratchpadPinnedPageId }),
  };
}
