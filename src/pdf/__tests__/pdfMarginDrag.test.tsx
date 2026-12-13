// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render } from '@testing-library/react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { afterEach, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { useInkStore } from '../../store/useInkStore';
import { PdfPageFrame } from '../PdfPageFrame';
import { createLayout } from '../PdfWorkspace';

const noop = () => undefined;
const pointer = { pointerId: 7, pointerType: 'mouse', button: 0 };

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderMarginFrames() {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const onReadingStateChange = vi.fn();
  const onActivate = vi.fn();
  const common = {
    pdf: { getPage: () => new Promise(() => undefined) } as unknown as PDFDocumentProxy,
    docId: 'margin-test',
    zoom: 2,
    marginPx: 70,
    pulse: null,
    onReadingStateChange,
    onActivate,
    onPulseEnd: noop,
    onMeasure: noop,
    onPan: noop,
    onZoomChange: noop,
    onClip: noop,
    onClipSource: noop,
  };
  const frame = { top: 0, contentWidth: 600, contentHeight: 800, width: 880, height: 940 };
  const { getByRole, getByLabelText } = render(<CanvasInteractionProvider onOpenPdf={noop}>
    <PdfPageFrame {...common} pageNumber={1} isActive orderedPage={{ id: 1 }} frame={frame} />
    <PdfPageFrame {...common} pageNumber={2} isActive={false} orderedPage={{ id: 2 }} frame={{ ...frame, top: 980 }} />
  </CanvasInteractionProvider>);
  const rightHandle = getByRole('separator', { name: '拖拽调节 PDF 页边距' });
  const leftHandle = getByRole('separator', { name: '拖拽调节左侧 PDF 页边距' });
  const releasePointerCapture = vi.fn();
  for (const handle of [rightHandle, leftHandle]) {
    Object.assign(handle, { setPointerCapture: vi.fn(), hasPointerCapture: () => true, releasePointerCapture });
  }
  const activePage = getByLabelText('第 1 页');
  const nextPage = getByLabelText('第 2 页');
  const preview = () => activePage.querySelector<HTMLElement>('.pdf-margin-resize-preview');
  return { rightHandle, leftHandle, activePage, nextPage, preview, onReadingStateChange, onActivate, releasePointerCapture };
}

it('creates two-sided margins without changing vertical layout height', () => {
  const layout = createLayout([{ id: 1 }, { id: 2 }], { width: 600, height: 800 }, new Map(), 1, 70);
  expect(layout.frames[0]).toMatchObject({ width: 740, height: 800 });
  expect(layout.frames[1].top).toBe(884);
});

it.each([
  { side: 'right', startX: 880, firstX: 920, secondX: 960, finalX: 966 },
  { side: 'left', startX: 0, firstX: -40, secondX: -80, finalX: -86 },
])('previews from the $side handle live and commits the final margin once', ({ side, startX, firstX, secondX, finalX }) => {
  const { rightHandle, leftHandle, activePage, nextPage, preview, onReadingStateChange, onActivate } = renderMarginFrames();
  const handle = side === 'right' ? rightHandle : leftHandle;
  const storeWrite = vi.fn();
  const unsubscribe = useInkStore.subscribe(storeWrite);
  try {
    expect(activePage.style.height).toBe('800px');
    expect(activePage.querySelectorAll('.pdf-page-margin-rule')).toHaveLength(2);
    expect([...activePage.querySelectorAll<HTMLElement>('.pdf-page-margin-rule')].map((rule) => rule.style.left))
      .toEqual(['140px', '740px']);
    fireEvent.pointerDown(handle, { ...pointer, clientX: startX });
    fireEvent.pointerMove(handle, { ...pointer, clientX: firstX });
    expect(activePage.style.width).toBe('960px');
    fireEvent.pointerMove(handle, { ...pointer, clientX: secondX });

    expect(preview()?.textContent).toBe('110px');
    expect(activePage.style.width).toBe('1040px');
    expect(nextPage.style.top).toBe('980px');
    expect(nextPage.querySelector('.pdf-margin-resize-preview')).toBeNull();
    expect(onActivate).not.toHaveBeenCalled();
    expect(onReadingStateChange).not.toHaveBeenCalled();
    expect(storeWrite).not.toHaveBeenCalled();

    fireEvent.pointerUp(handle, { ...pointer, clientX: finalX });
    fireEvent.lostPointerCapture(handle, pointer);
    fireEvent.pointerUp(handle, { ...pointer, clientX: finalX });

    expect(onReadingStateChange).toHaveBeenCalledExactlyOnceWith({ marginPx: 113 });
    expect(activePage.style.width).toBe('880px');
    expect(preview()).toBeNull();
    expect(storeWrite).not.toHaveBeenCalled();
  } finally {
    unsubscribe();
  }
});

it.each(['pointercancel', 'lostpointercapture', 'Escape'])('rolls the live width back on %s', (reason) => {
  const { rightHandle: handle, activePage, preview, onReadingStateChange, releasePointerCapture } = renderMarginFrames();
  fireEvent.pointerDown(handle, { ...pointer, clientX: 880 });
  fireEvent.pointerMove(handle, { ...pointer, clientX: 960 });
  expect(preview()).not.toBeNull();
  expect(activePage.style.width).toBe('1040px');

  if (reason === 'Escape') fireEvent.keyDown(window, { key: 'Escape' });
  else if (reason === 'pointercancel') fireEvent.pointerCancel(handle, pointer);
  else fireEvent.lostPointerCapture(handle, pointer);
  fireEvent.pointerUp(handle, { ...pointer, clientX: 966 });

  expect(preview()).toBeNull();
  expect(activePage.style.width).toBe('880px');
  expect(onReadingStateChange).not.toHaveBeenCalled();
  expect(releasePointerCapture).toHaveBeenCalledExactlyOnceWith(pointer.pointerId);
});
