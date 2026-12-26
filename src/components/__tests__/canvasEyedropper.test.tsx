// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { strokeBounds } from '../../canvas/geometry';
import { InkCanvas } from '../../canvas/InkCanvas';
import { PdfPageFrame } from '../../pdf/PdfPageFrame';
import { createDefaultLayers } from '../../store/layers';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { CanvasTargetId, Stroke } from '../../types/ink';
import { CanvasEyedropper } from '../CanvasEyedropper';

const board = newDocument('board', 'Eyedropper board', 'eyedropper-board');
const pdfDoc = newDocument('pdf', 'Eyedropper PDF', 'eyedropper-pdf');
const boardTarget = `board:${board.id}` as const;
const pdfTarget = `pdf-page:${pdfDoc.id}:4` as const;
const noop = () => undefined;
const pick = vi.fn();
const readPixels = vi.fn();
const pointer = (clientX: number, clientY: number) => ({ clientX, clientY, pointerType: 'mouse', pointerId: 1, button: 0 });
const eyedropper = () => screen.getByRole('application');
const pointElementsDescriptor = Object.getOwnPropertyDescriptor(document, 'elementsFromPoint');
let hitSurface: HTMLElement | undefined;

function line(id: string, color: string, options: {
  targetId?: CanvasTargetId; kind?: Stroke['brush']['kind']; layerId?: string; end?: number;
} = {}): Stroke {
  const { targetId = boardTarget, kind = 'highlighter', layerId = 'tool:highlighter', end = 80 } = options;
  const geometry = {
    brush: { kind, color, id: kind, name: kind, size: 12, opacity: .3, smoothing: 0 },
    points: [20, end].map((x) => ({ x, y: 20, pressure: .5, tiltX: 0, tiltY: 0, timestamp: x })),
  };
  return { ...geometry, bbox: strokeBounds(geometry), targetId, layerId, id, createdAt: 1, updatedAt: 1,
    cluster_id: null, dirty: false };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  Object.defineProperty(document, 'elementsFromPoint', { configurable: true,
    value: () => hitSurface ? [eyedropper(), hitSurface] : [] });
  useInkStore.setState(useInkStore.getInitialState(), true);
  pick.mockReset();
  readPixels.mockReset().mockReturnValue({ data: [254, 240, 185, 255] });
  const sampleContext = { fillRect: vi.fn(), drawImage: vi.fn(), getImageData: readPixels };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    return this.width === 1 || this.closest('[data-ink-eyedropper]') ? sampleContext : null;
  } as HTMLCanvasElement['getContext']);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  if (pointElementsDescriptor) Object.defineProperty(document, 'elementsFromPoint', pointElementsDescriptor);
  else Reflect.deleteProperty(document, 'elementsFromPoint');
  hitSurface = undefined;
  useInkStore.setState(useInkStore.getInitialState(), true);
});

function placeSurface(surface: HTMLElement, left: number, top: number) {
  hitSurface = surface;
  return vi.spyOn(surface, 'getBoundingClientRect').mockReturnValue(new DOMRect(left, top, 420, 260));
}

function mountBoard(strokes: Stroke[]) {
  const layers = createDefaultLayers().map((layer) => ({ ...layer,
    visible: layer.id !== 'tool:fountain', opacity: layer.id === 'tool:engineering' ? 0 : 1 }));
  useInkStore.setState({ documents: [{ ...board, layers }], activeTabId: board.id, strokesByTarget: { [boardTarget]: strokes } });
  const { container } = render(<div className="ink-workspace" style={{ backgroundColor: 'white' }}>
    <CanvasInteractionProvider onOpenPdf={noop}>
      <InkCanvas targetId={boardTarget} zoom={1.5} initialOrigin={{ x: -14, y: 11 }} />
      <CanvasEyedropper active onPick={pick} onCancel={noop} />
    </CanvasInteractionProvider>
  </div>);
  placeSurface(container.querySelector<HTMLElement>('.ink-canvas')!, 90, 60);
}

it('previews and picks the original translucent yellow ink instead of the white-paper composite', () => {
  mountBoard([line('yellow', '#facc15')]);
  // This lands four canvas units off the centerline, inside the actual highlighter width.
  const point = pointer(151, 107);
  fireEvent.pointerMove(eyedropper(), point);
  act(() => { vi.advanceTimersToNextFrame(); });
  const label = screen.getByText('#FACC15');
  expect(label.closest<HTMLElement>('.ink-loupe')?.style.getPropertyValue('--loupe-color')).toBe('#FACC15');
  expect(readPixels).toHaveBeenCalledWith(0, 0, 11, 11);
  fireEvent.pointerDown(eyedropper(), point);
  expect(pick).toHaveBeenCalledExactlyOnceWith('#FACC15');
  expect(readPixels).not.toHaveBeenCalledWith(0, 0, 1, 1);
});

it('picks in reverse paint order and skips hidden, transparent, eraser and removed strokes', () => {
  mountBoard([
    line('red', '#c11', { kind: 'gel', layerId: 'tool:gel' }),
    line('blue', '#15c', { kind: 'gel', layerId: 'tool:gel', end: 110 }),
    line('eraser', '#fff', { kind: 'eraser', layerId: 'tool:gel' }),
    line('hidden', '#afa', { kind: 'fountain', layerId: 'tool:fountain' }),
    line('transparent', '#faf', { kind: 'engineering', layerId: 'tool:engineering' }),
    line('yellow', '#facc15'),
  ]);
  const sample = () => fireEvent.pointerDown(eyedropper(), pointer(151, 101));
  sample();
  expect(pick).toHaveBeenLastCalledWith('#1155CC');

  const store = useInkStore.getState();
  act(() => {
    store.beginEraseSession(boardTarget);
    store.applyLiveErase(boardTarget, [{ x: 100, y: 20 }], 2, 'stroke');
    vi.advanceTimersToNextFrame();
  });
  sample();
  expect(pick).toHaveBeenLastCalledWith('#CC1111');

  act(() => {
    store.commitEraseSession(boardTarget);
    store.eraseStrokes(boardTarget, new Map([['red', []]]));
  });
  sample();
  expect(pick).toHaveBeenLastCalledWith('#FACC15');
  expect(pick).toHaveBeenCalledTimes(3);
});

it('samples the PDF annotation pigment using current scroll position, zoom and page margin', () => {
  readPixels.mockReturnValue({ data: [65, 55, 19, 255] });
  useInkStore.setState({ documents: [pdfDoc], activeTabId: pdfDoc.id, activePdfDocId: pdfDoc.id,
    strokesByTarget: { [pdfTarget]: [line('pdf-yellow', '#facc15', { targetId: pdfTarget })] } });
  const pdf = { getPage: () => new Promise(() => undefined) } as unknown as PDFDocumentProxy;
  const { container } = render(<div className="ink-workspace">
    <CanvasInteractionProvider onOpenPdf={noop}>
      <PdfPageFrame pdf={pdf} docId={pdfDoc.id} pageNumber={3} isActive orderedPage={{ id: 4 }}
        frame={{ top: 500, contentWidth: 320, contentHeight: 260, width: 392, height: 260 }} zoom={2} marginPx={18}
        pulse={null} onPulseEnd={noop} onReadingStateChange={noop} onMeasure={noop} onActivate={noop} onPan={noop}
        onZoomChange={noop} onClip={noop} onClipSource={noop} />
      <CanvasEyedropper active onPick={pick} onCancel={noop} />
    </CanvasInteractionProvider>
  </div>);
  const rect = placeSurface(container.querySelector<HTMLElement>('.pdf-page-frame .ink-canvas')!, 40, 360);
  rect.mockReturnValue(new DOMRect(40, 90, 392, 260));
  fireEvent.pointerDown(eyedropper(), pointer(162, 130));
  expect(pick).toHaveBeenCalledExactlyOnceWith('#FACC15');
  expect(readPixels).not.toHaveBeenCalled();
});

it('uses getImageData where no vector stroke is hit', () => {
  readPixels.mockReturnValue({ data: [12, 34, 56, 255] });
  mountBoard([line('yellow', '#facc15')]);
  fireEvent.pointerDown(eyedropper(), pointer(151, 151));
  expect(readPixels).toHaveBeenCalledWith(0, 0, 1, 1);
  expect(pick).toHaveBeenCalledExactlyOnceWith('#0C2238');
});
