import type { PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { InkPdfRangeTransport } from './inkPdfRangeTransport';
import type { OrderedPdfPage } from './pdfPageOrder';

type PageLoader = (page: number, signal: AbortSignal) => Promise<unknown>;
type WindowLoader = (pages: number[], signal: AbortSignal) => Promise<void>;

export class PdfPrefetchController {
  private active?: AbortController;

  constructor(private readonly pages: readonly OrderedPdfPage[], private readonly loadCurrent: PageLoader,
    private readonly prefetch: WindowLoader) {}

  onPageChange(page: number) {
    this.dispose();
    if (page < 1 || page > this.pages.length) return;
    const controller = new AbortController();
    this.active = controller;
    const { signal } = controller;
    const current = this.pages[page - 1];
    const nearby: number[] = [];
    for (let distance = 1; distance <= 3; distance++) {
      for (const index of [page - 1 + distance, page - 1 - distance]) {
        const neighbor = this.pages[index];
        if (neighbor && !neighbor.paper) nearby.push(neighbor.id);
      }
    }
    const visible = current.paper ? Promise.resolve() : this.loadCurrent(current.id, signal);
    void visible.then(() => {
      if (!signal.aborted && nearby.length) return this.prefetch(nearby, signal);
    }).catch(() => { /* Normal rendering owns error reporting and retries. */ });
  }

  dispose() {
    this.active?.abort();
    this.active = undefined;
  }
}

// PDF.js exposes no cancellable getPage or public xref offsets. A separate reader
// resolves actual page resources and can be torn down without aborting visible pages.
export function createPdfPrefetch(pages: readonly OrderedPdfPage[], pdf: PDFDocumentProxy, source: InkPdfRangeTransport) {
  return new PdfPrefetchController(pages, page => pdf.getPage(page), async (neighbors, signal) => {
    const { loadPdf } = await import('./pdfLoader');
    signal.throwIfAborted();
    const range = source.fork('low');
    const task = loadPdf(range);
    const stop = () => range.abort();
    signal.addEventListener('abort', stop, { once: true });
    async function warmPages() {
      const document = await task.promise;
      for (const id of neighbors) {
        signal.throwIfAborted();
        const page = await document.getPage(id);
        signal.throwIfAborted();
        await page.getOperatorList();
        page.cleanup();
      }
    }
    try {
      await Promise.race([warmPages(), range.failure]);
    } finally {
      signal.removeEventListener('abort', stop);
      range.abort();
      await task.destroy();
    }
  });
}
