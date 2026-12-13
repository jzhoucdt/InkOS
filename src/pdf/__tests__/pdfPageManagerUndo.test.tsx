// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { inkDb } from '../../db/inkDb';
import { defaultReadingState } from '../../store/libraryState';
import { useInkStore } from '../../store/useInkStore';
import type { InkDocument, VirtualPdfPage } from '../../types/ink';
import { PdfWorkspace } from '../PdfWorkspace';

vi.mock('../pdfLoader', () => ({
  loadPdf: () => ({
    promise: Promise.resolve({ numPages: 3, getPage: async () => ({
      getViewport: ({ scale }: { scale: number }) => ({ width: 400 * scale, height: 540 * scale }),
      render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
      cleanup: vi.fn(),
    }) }),
    destroy: async () => undefined,
  }),
}));

vi.mock('../PdfPageFrame', () => ({ PdfPageFrame: () => null }));

const initialStore = useInkStore.getState();
const noop = () => undefined;
const readingState = { ...defaultReadingState, page: 3 };

afterEach(async () => {
  await useInkStore.getState().flushPersistence();
  useInkStore.setState(initialStore);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(['store', 'standalone'] as const)('deletes and restores a page in the %s reader and light table', async (mode) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/webp;base64,aW5r');
  const id = `page-manager-${mode}`;
  const source = { id, name: 'Reader', bytes: new Uint8Array() };
  if (mode === 'store') {
    const doc: InkDocument = {
      id, title: source.name, kind: 'pdf', folderId: null, tags: [], starred: false, pinned: false,
      trashedAt: null, coverDataUrl: null, sourceSha256: null, pageCount: 3, syncState: 'unsynced',
      readingState, lastOpenedAt: 1, createdAt: 1, updatedAt: 1,
    };
    await inkDb.documents.put(doc);
    useInkStore.setState({ documents: [doc], activeTabId: id });
  }

  function Reader() {
    const [virtualPages, setVirtualPages] = useState<VirtualPdfPage[]>([]);
    return <CanvasInteractionProvider onOpenPdf={noop}>
      <PdfWorkspace source={source} zoom={1} setZoom={noop} registerFit={noop} onOpen={noop} readingState={readingState}
        virtualPages={mode === 'standalone' ? virtualPages : undefined}
        onVirtualPagesChange={mode === 'standalone' ? setVirtualPages : undefined} />
    </CanvasInteractionProvider>;
  }

  const mount = document.body.appendChild(document.createElement('div'));
  const root = createRoot(mount);
  const button = (label: string) => mount.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  const sendKey = (target: EventTarget, key: string) => target.dispatchEvent(new KeyboardEvent('keydown', {
    key, ctrlKey: true, bubbles: true, cancelable: true,
  }));
  try {
    await act(() => root.render(<Reader />));
    await act(() => mount.querySelector<HTMLButtonElement>('.pdf-thumbnail-open')!.click());
    expect(useInkStore.getState().pdfCurrentPage).toBe(3);
    expect(mount.querySelector('.pdf-scroll-stage')?.hasAttribute('inert')).toBe(true);
    expect(mount.querySelector('.pdf-quick-jump')).toBeNull();
    const scroll = mount.querySelector<HTMLElement>('.pdf-thumbnail-scroll')!;
    await act(() => button('删除第 3 页').click());
    expect(useInkStore.getState().pdfPageCount).toBe(2);
    expect(useInkStore.getState().pdfCurrentPage).toBe(2);
    expect(mount.querySelector('[role="status"]')?.textContent).toContain('已删除 1 页');
    expect(button('跳到第 3 页')).toBeNull();

    await act(() => mount.querySelector<HTMLButtonElement>('.pdf-thumbnail-panel [role="status"] button')!.click());
    expect(useInkStore.getState().pdfPageCount).toBe(3);
    await act(() => sendKey(scroll, 'y'));
    expect(useInkStore.getState().pdfPageCount).toBe(2);
    await act(() => button('关闭页面管理').click());
    await act(() => sendKey(window, 'z'));
    expect(useInkStore.getState().pdfPageCount).toBe(3);
    expect(mount.querySelector('.pdf-quick-jump')).not.toBeNull();
    await act(() => mount.querySelector<HTMLButtonElement>('.pdf-thumbnail-open')!.click());
    await act(() => button('跳到第 3 页').click());
    expect(mount.querySelector('.pdf-thumbnail-panel')).toBeNull();
    expect(useInkStore.getState().pdfCurrentPage).toBe(3);
  } finally {
    await act(() => root.unmount());
    mount.remove();
  }
});
