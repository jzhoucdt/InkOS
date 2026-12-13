import type { PDFPageProxy } from 'pdfjs-dist';

const pageUsers = new WeakMap<PDFPageProxy, number>();

export async function renderPdfPage(page: PDFPageProxy, params: Parameters<PDFPageProxy['render']>[0], signal: AbortSignal) {
  signal.throwIfAborted();
  const task = page.render(params);
  const cancel = () => task.cancel();
  if (signal.aborted) cancel();
  else signal.addEventListener('abort', cancel, { once: true });
  try {
    await task.promise;
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

// PDF.js can return the same page proxy to the reader, clips and thumbnails.
export function retainPdfPage(page: PDFPageProxy): () => void {
  pageUsers.set(page, (pageUsers.get(page) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const users = pageUsers.get(page)!;
    if (users > 1) {
      pageUsers.set(page, users - 1);
    } else {
      pageUsers.delete(page);
      page.cleanup();
    }
  };
}
