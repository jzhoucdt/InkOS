// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { render, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { PdfPageFrame } from '../PdfPageFrame';
import { PdfRasterPriority } from '../pdfRasterPool';

it('commits the first pen stroke when contact starts on a lazy PDF page', async () => {
  const doc = newDocument('pdf', 'Pen activation', 'pdf-lazy-pen');
  const targetId = `pdf-page:${doc.id}:1` as const;
  const noop = () => undefined;
  const capture = vi.fn();
  const previous = useInkStore.getState();
  useInkStore.setState({ ...useInkStore.getInitialState(), activeTabId: doc.id, activePdfDocId: doc.id, documents: [doc] });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const mount = document.createElement('div');
  document.body.append(mount);
  const root = createRoot(mount);
  const setCapture = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'setPointerCapture');
  Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', { configurable: true, value: capture });
  const pdf = { getPage: async () => ({
    getViewport: ({ scale }: { scale: number }) => ({ width: 500 * scale, height: 400 * scale }),
    render: () => ({ promise: Promise.resolve(), cancel: noop }), cleanup: noop,
  }) } as unknown as PDFDocumentProxy;
  function pointer(target: HTMLElement, type: string, x: number, y: number) {
    target.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 5, isPrimary: true, pointerType: 'pen',
      buttons: type === 'pointerup' ? 0 : 1, pressure: type === 'pointerup' ? 0 : 0.5,
    }));
  }
  try {
    await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
      <PdfPageFrame pdf={pdf} docId={doc.id} pageNumber={1} isActive orderedPage={{ id: 1 }}
        frame={{ top: 0, contentWidth: 500, contentHeight: 400, width: 500, height: 400 }} zoom={1} marginPx={0} onReadingStateChange={noop}
        pulse={null} onPulseEnd={noop} onMeasure={noop} onActivate={noop} onPan={noop} onZoomChange={noop} onClip={noop} onClipSource={noop} />
    </CanvasInteractionProvider>));
    expect(mount.querySelectorAll('canvas')).toHaveLength(1);
    await act(() => {
      pointer(mount.querySelector<HTMLDivElement>('.pdf-ink-lazy-placeholder')!, 'pointerdown', 45, 62);
      const canvas = mount.querySelector<HTMLDivElement>('.ink-canvas')!;
      Object.assign(canvas, { hasPointerCapture: () => true, releasePointerCapture: noop });
      pointer(canvas, 'pointermove', 61, 74);
      pointer(canvas, 'pointerup', 68, 80);
    });
    expect(capture).toHaveBeenCalledWith(5);
    const strokes = useInkStore.getState().strokesByTarget[targetId];
    expect(strokes).toHaveLength(1);
    expect(strokes[0].points[0]).toMatchObject({ x: 45, y: 62, pressure: 0.5 });
  } finally {
    await act(() => root.unmount());
    mount.remove();
    if (setCapture) Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', setCapture);
    else Reflect.deleteProperty(HTMLElement.prototype, 'setPointerCapture');
    await useInkStore.getState().flushPersistence();
    useInkStore.setState(previous);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it('does not mount a PDF loading spinner or capsule for an overscan page', async () => {
  const doc = newDocument('pdf', 'Overscan status', 'pdf-overscan-status');
  const noop = () => undefined;
  const previous = useInkStore.getState();
  useInkStore.setState({ ...useInkStore.getInitialState(), activeTabId: doc.id, activePdfDocId: doc.id, documents: [doc] });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const pdf = { getPage: async () => ({
    getViewport: ({ scale }: { scale: number }) => ({ width: 500 * scale, height: 400 * scale }),
    render: () => ({ promise: Promise.resolve(), cancel: noop }), cleanup: noop,
  }) } as unknown as PDFDocumentProxy;
  const { container, unmount } = render(<CanvasInteractionProvider onOpenPdf={noop}>
    <PdfPageFrame pdf={pdf} docId={doc.id} pageNumber={1} isActive orderedPage={{ id: 1 }}
      frame={{ top: 0, contentWidth: 500, contentHeight: 400, width: 500, height: 400 }} zoom={1} marginPx={0}
      onReadingStateChange={noop} pulse={null} onPulseEnd={noop} onMeasure={noop} onActivate={noop}
      onPan={noop} onZoomChange={noop} onClip={noop} onClipSource={noop} rasterPriority={PdfRasterPriority.Overscan} />
  </CanvasInteractionProvider>);
  try {
    await waitFor(() => expect(container.querySelector('.pdf-page-frame')).not.toBeNull());
    expect(container.querySelector('.pdf-spinner')).toBeNull();
    expect(container.querySelector('.pdf-page-status-pill')).toBeNull();
    expect(container.querySelector('[data-refract-bucket="pill-sm"]')).toBeNull();
  } finally {
    unmount();
    useInkStore.setState(previous);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
