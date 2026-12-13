// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { PdfThumbnailGrid } from '../PdfThumbnailGrid';
import { retainPdfPage } from '../pdfPageLifetime';
import { loadPdfThumbnail } from '../pdfThumbnail';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('waits for a canceled thumbnail render to settle before filling its grid slot', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(232);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/webp;base64,aW5r');

  let finishFirstRender!: () => void;
  const firstRender = new Promise<void>((resolve) => { finishFirstRender = resolve; });
  const cancel = vi.fn();
  const cleanup = vi.fn();
  const getViewport = ({ scale }: { scale: number }) => ({ width: 800 * scale, height: 400 * scale });
  const render = vi.fn((_params: { canvas: HTMLCanvasElement }) => ({ promise: firstRender, cancel }));
  const getPage = vi.fn(async (page: number) => page === 1
    ? { getViewport, render, cleanup }
    : { getViewport, render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }), cleanup: vi.fn() });
  const pdf = { getPage } as unknown as PDFDocumentProxy;
  const mount = document.createElement('div');
  const root = createRoot(mount);

  try {
    await act(() => root.render(<PdfThumbnailGrid pdf={pdf} pages={Array.from({ length: 10 }, (_, index) => ({ id: index + 1 }))}
      currentPage={1} annotated={new Set()} concurrency={1} onClose={() => undefined} onJump={() => undefined} />));
    const canvas = render.mock.calls[0][0].canvas;
    expect([canvas.width, canvas.height]).toEqual([200, 100]);

    await act(() => {
      const scroll = mount.querySelector<HTMLDivElement>('.pdf-thumbnail-scroll')!;
      scroll.scrollTop = 5 * 232;
      scroll.dispatchEvent(new Event('scroll'));
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(cleanup).not.toHaveBeenCalled();
    expect(getPage.mock.calls).toEqual([[1]]);
    expect([canvas.width, canvas.height]).toEqual([200, 100]);

    await act(() => finishFirstRender());
    expect(cleanup).toHaveBeenCalledOnce();
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
    expect(getPage).toHaveBeenNthCalledWith(2, 6);
  } finally {
    await act(() => {
      root.unmount();
      finishFirstRender();
    });
  }
});

it('cleans up a thumbnail page that arrives after cancellation', async () => {
  const cleanup = vi.fn();
  const render = vi.fn();
  const page = { cleanup, render };
  let finishGetPage!: (value: typeof page) => void;
  const getPage = vi.fn(() => new Promise<typeof page>((resolve) => { finishGetPage = resolve; }));
  const controller = new AbortController();
  const pending = loadPdfThumbnail({ getPage } as unknown as PDFDocumentProxy, undefined, 1, controller.signal);
  expect(getPage).toHaveBeenCalledExactlyOnceWith(1);
  controller.abort();
  finishGetPage(page);
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(cleanup).toHaveBeenCalledOnce();
  expect(render).not.toHaveBeenCalled();
});

it('defers thumbnail page cleanup while the reader still owns the page', async () => {
  const dataUrl = 'data:image/webp;base64,aW5r';
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(dataUrl);
  const cleanup = vi.fn();
  const page = {
    cleanup,
    getViewport: ({ scale }: { scale: number }) => ({ width: 800 * scale, height: 400 * scale }),
    render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
  } as unknown as PDFPageProxy;
  const pdf = { getPage: async () => page } as unknown as PDFDocumentProxy;
  const releaseReaderPage = retainPdfPage(page);
  try {
    await expect(loadPdfThumbnail(pdf, undefined, 1, new AbortController().signal)).resolves.toBe(dataUrl);
    expect(cleanup).not.toHaveBeenCalled();
  } finally {
    releaseReaderPage();
  }
  expect(cleanup).toHaveBeenCalledOnce();
});

it('keeps a separate cache entry for the 640-pixel comparison thumbnail', async () => {
  const dimensions: number[][] = [];
  const render = vi.fn(({ canvas }: { canvas: HTMLCanvasElement }) => {
    dimensions.push([canvas.width, canvas.height]);
    return { promise: Promise.resolve(), cancel: vi.fn() };
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/webp;base64,aW5r');
  const pdf = { getPage: async () => ({
    getViewport: ({ scale }: { scale: number }) => ({ width: 800 * scale, height: 400 * scale }),
    cleanup: vi.fn(), render,
  }) } as unknown as PDFDocumentProxy;
  const signal = new AbortController().signal;
  const large = { maxWidth: 640, maxHeight: 640 };
  await loadPdfThumbnail(pdf, 'thumbnail-resolution', 1, signal);
  await loadPdfThumbnail(pdf, 'thumbnail-resolution', 1, signal, large);
  await loadPdfThumbnail(pdf, 'thumbnail-resolution', 1, signal, large);
  expect(dimensions).toEqual([[200, 100], [640, 320]]);
});

it('zooms the light table and keeps navigation, range selection, deletion and history independent', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(232);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
  const pdf = { numPages: 3, getPage: vi.fn().mockRejectedValue(new Error('no thumbnail')) } as unknown as PDFDocumentProxy;
  const mount = document.body.appendChild(document.createElement('div'));
  const root = createRoot(mount);
  const onClose = vi.fn();
  const onJump = vi.fn();
  const onInsert = vi.fn();
  const onDeletePages = vi.fn();
  const onUndo = vi.fn();
  const onRedo = vi.fn();
  const button = (label: string) => mount.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  const checkbox = (page: number) => mount.querySelector<HTMLInputElement>(`input[aria-label="选择第 ${page} 页"]`)!;
  try {
    await act(() => root.render(<PdfThumbnailGrid pdf={pdf} currentPage={1} annotated={new Set()} concurrency={1}
      pages={[{ id: 1 }, { id: 4, paper: 'grid' }, { id: 2 }, { id: 3 }]}
      measuredPageSizes={new Map([[1, { width: 1600, height: 900 }]])}
      onClose={onClose} onJump={onJump} onInsert={onInsert} onDeletePages={onDeletePages}
      canUndo canRedo onUndo={onUndo} onRedo={onRedo} />));
    const grid = mount.querySelector<HTMLElement>('.pdf-thumbnail-grid')!;
    const scroll = mount.querySelector<HTMLElement>('.pdf-thumbnail-scroll')!;
    expect(grid.style.gridTemplateColumns).toBe('repeat(4, minmax(0, 1fr))');
    expect(grid.style.gridAutoRows).toBe('172px');
    const cards = grid.querySelectorAll('.pdf-thumbnail-jump');
    expect(cards).toHaveLength(4);
    for (const card of cards) {
      expect(card.classList.contains('lg-surface')).toBe(true);
      expect(card.firstElementChild?.matches('.lg-refract-backdrop[data-refract-bucket="card"][aria-hidden="true"]')).toBe(true);
    }
    const slider = mount.querySelector<HTMLInputElement>('input[aria-label="缩略图缩放"]')!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(slider, '400');
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(grid.style.gridTemplateColumns).toBe('repeat(2, minmax(0, 1fr))');
    const pinch = new WheelEvent('wheel', { ctrlKey: true, deltaY: 450, bubbles: true, cancelable: true });
    await act(() => scroll.dispatchEvent(pinch));
    expect(pinch.defaultPrevented).toBe(true);
    expect(slider.value).toBe('220');
    expect(grid.style.gridAutoRows).toBe('172px');

    await act(() => checkbox(1).click());
    await act(() => checkbox(3).dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true })));
    expect([checkbox(1).checked, checkbox(2).checked, checkbox(3).checked, checkbox(4).checked]).toEqual([true, true, true, false]);
    expect(onClose).not.toHaveBeenCalled();
    expect(onJump).not.toHaveBeenCalled();
    await act(() => button('在第 2 页后插入笔记页').click());
    expect(onInsert).toHaveBeenCalledWith('dot-ruled', undefined, 2);
    await act(() => button('删除第 4 页').click());
    expect(onDeletePages).toHaveBeenLastCalledWith([3]);
    const batchDelete = [...mount.querySelectorAll('button')].find((item) => item.textContent?.includes('删除选中'))!;
    await act(() => checkbox(4).click());
    expect(batchDelete.disabled).toBe(true);
    await act(() => checkbox(4).click());
    await act(() => batchDelete.click());
    expect(onDeletePages).toHaveBeenLastCalledWith([1, 4, 2]);

    for (const options of [{ ctrlKey: true, key: 'z' }, { metaKey: true, shiftKey: true, key: 'Z' }]) {
      await act(() => scroll.dispatchEvent(new KeyboardEvent('keydown', { ...options, bubbles: true, cancelable: true })));
    }
    expect(onUndo).toHaveBeenCalledOnce();
    expect(onRedo).toHaveBeenCalledOnce();
    await act(() => button('跳到第 2 页').click());
    expect(onJump).toHaveBeenCalledExactlyOnceWith(2);
    expect(onClose).toHaveBeenCalledOnce();
  } finally {
    await act(() => root.unmount());
    mount.remove();
  }
});

it('combines range and checkbox selections and waits for confirmation above 300 pages', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(232);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600);
  const dialogMethods = { showModal(this: HTMLDialogElement) { this.open = true; }, close(this: HTMLDialogElement) { this.open = false; } };
  const addedMethods = Object.entries(dialogMethods).filter(([method]) => !(method in HTMLDialogElement.prototype));
  for (const [method, value] of addedMethods) Object.defineProperty(HTMLDialogElement.prototype, method, { configurable: true, value });

  const pdf = { numPages: 302, getPage: vi.fn().mockRejectedValue(new Error('no thumbnail')) } as unknown as PDFDocumentProxy;
  const pages = Array.from({ length: pdf.numPages }, (_, index) => ({ id: index + 1 }));
  const importPages = vi.fn().mockResolvedValue(undefined);
  const onClose = vi.fn();
  const mount = document.body.appendChild(document.createElement('div'));
  const root = createRoot(mount);
  const button = (label: string) => [...mount.querySelectorAll('button')].find((item) => item.textContent?.trim() === label)!;
  const checkbox = (page: number) => mount.querySelector<HTMLInputElement>(`input[aria-label="选择第 ${page} 页"]`)!;
  try {
    await act(() => root.render(<PdfThumbnailGrid pdf={pdf} pages={pages} currentPage={1} annotated={new Set([2, 3])}
      concurrency={1} onClose={onClose} onJump={vi.fn()} canvasImport={{ importPages, startDrag: vi.fn(), endDrag: vi.fn() }} />));
    await act(() => button('把 PDF 页插入画布').click());
    const range = mount.querySelector<HTMLInputElement>('input[placeholder]')!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(range, '1-301');
      range.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(checkbox(1).checked).toBe(true);
    await act(() => checkbox(1).click());
    expect(range.value).toBe('2-301');
    expect(checkbox(1).checked).toBe(false);
    await act(() => checkbox(1).click());
    expect(range.value).toBe('2-301');

    await act(() => mount.querySelector<HTMLInputElement>('.pdf-thumbnail-controls input[type="checkbox"]')!.click());
    expect(checkbox(1)).toBeNull();
    expect(checkbox(2).checked).toBe(true);
    await act(() => button('导入选中页（301）').click());
    expect(mount.querySelector('dialog')?.open).toBe(true);
    expect(importPages).not.toHaveBeenCalled();
    await act(() => button('取消').click());
    expect(mount.querySelector('dialog')).toBeNull();
    expect(importPages).not.toHaveBeenCalled();
    await act(() => button('导入选中页（301）').click());
    await act(() => button('确认导入').click());
    expect(importPages).toHaveBeenCalledExactlyOnceWith(pages.slice(0, 301).map(({ id }) => id), expect.any(AbortSignal));
    expect(onClose).toHaveBeenCalledOnce();
  } finally {
    await act(() => root.unmount());
    mount.remove();
    for (const [method] of addedMethods) Reflect.deleteProperty(HTMLDialogElement.prototype, method);
  }
});
