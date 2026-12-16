// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent } from '@testing-library/react';
import { CanvasInteractionProvider, useCanvasInteraction } from '../../canvas/canvasInteraction';
import { scrollPanPosition } from '../../canvas/useScrollPan';
import { createPenWheelRouter } from '../../canvas/wheelRouter';
import { defaultReadingState } from '../../store/libraryState';
import { useInkStore } from '../../store/useInkStore';
import type { ReadingState, VirtualPdfPage } from '../../types/ink';
import type { PdfPageFrame } from '../PdfPageFrame';
import { PdfWorkspace } from '../PdfWorkspace';

vi.mock('../pdfLoader', () => ({
  loadPdf: () => ({
    promise: Promise.resolve({ numPages: 20, getPage: async () => ({ getViewport: () => ({ width: 400, height: 540 }) }) }),
    destroy: async () => undefined,
  }),
}));

vi.mock('../PdfPageFrame', () => ({
  PdfPageFrame: ({ onClip, onReadingStateChange, orderedPage, anchors, onAnchor, onDeleteVirtualPage, frame, marginPx, onMarginPreview }: Parameters<typeof PdfPageFrame>[0]) =>
    <section className="pdf-page-frame" data-frame-page={orderedPage.id}
      style={{ top: frame.top, width: frame.width, height: frame.height }}>
      <button type="button" data-page={orderedPage.id} onClick={() => onClip(orderedPage.id,
        { minX: 10, minY: 20, maxX: 650, maxY: 36 }, 'data:image/png;base64,aW5r')}>Clip</button>
      <button type="button" data-margin-preview onClick={() => onMarginPreview?.(marginPx + 20)}>Preview margin</button>
      <button type="button" data-margin-commit onClick={() => {
        onMarginPreview?.(null);
        onReadingStateChange({ marginPx });
      }}>Commit margin</button>
      {anchors?.map((anchor) => <button key={anchor.clip.id} type="button" data-anchor-page={orderedPage.id}
        onClick={() => onAnchor?.(anchor)}>Anchor</button>)}
      {orderedPage.paper && <button type="button" data-delete-page={orderedPage.id}
        onClick={() => onDeleteVirtualPage?.(orderedPage.id)}>Delete</button>}
    </section>,
}));

vi.mock('../PdfThumbnailGrid', () => ({ PdfThumbnailGrid: () => null }));

const source = { id: 'space-pan', name: 'Reader', bytes: new Uint8Array() };
const initialStore = useInkStore.getState();
const noop = () => undefined;

function StatusProbe() {
  const { status } = useCanvasInteraction();
  return <output>{status}</output>;
}

function dispatchPointer(target: Element, type: string, clientY: number) {
  target.dispatchEvent(new PointerEvent(type, {
    bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', button: 0,
    buttons: type === 'pointerup' ? 0 : 1, clientX: 50, clientY,
  }));
}

describe('PDF scroll pane Space drag', () => {
  let mount: HTMLDivElement;
  let root: Root;
  let animationFrames: Map<number, FrameRequestCallback>;

  beforeEach(() => {
    useInkStore.setState({ ...initialStore, activePdfDocId: source.id, scratchpadOpen: false, scratchpadScope: 'page' });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    animationFrames = new Map();
    let id = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      animationFrames.set(++id, callback);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (handle: number) => animationFrames.delete(handle));
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    await useInkStore.getState().flushPersistence();
    vi.useRealTimers();
    mount.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function frame() {
    for (const [handle, callback] of animationFrames) {
      animationFrames.delete(handle);
      callback(0);
    }
  }

  async function renderReader(change: (patch: Partial<ReadingState>) => void, setZoom: (zoom: number) => void = noop,
    initialVirtualPages: VirtualPdfPage[] = []) {
    function Reader() {
      const [readingState, setReadingState] = useState(defaultReadingState);
      const [virtualPages, setVirtualPages] = useState(initialVirtualPages);
      return <CanvasInteractionProvider onOpenPdf={noop}>
        <StatusProbe />
        <PdfWorkspace source={source} zoom={1} setZoom={setZoom} registerFit={noop} onOpen={noop}
          virtualPages={virtualPages} onVirtualPagesChange={setVirtualPages} readingState={readingState} onReadingStateChange={(patch) => {
            change(patch);
            setReadingState((previous) => ({ ...previous, ...patch,
              pageScratchpadCameras: { ...previous.pageScratchpadCameras, ...patch.pageScratchpadCameras } }));
          }} />
      </CanvasInteractionProvider>;
    }
    await act(() => root.render(<Reader />));
    const pane = mount.querySelector<HTMLDivElement>('.pdf-scroll')!;
    Object.defineProperties(pane, { clientWidth: { value: 600 }, clientHeight: { value: 360 } });
    return pane;
  }

  it('prioritizes a pending region over remembered scroll on mount and consumes it only once', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(200);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(360);
    const state = useInkStore.getState();
    state.setActivePdf('Previous', 'other', 2);
    state.requestPdfJump(5, { minX: 270, minY: 200, maxX: 290, maxY: 240 }, source.id);
    const saved = { ...defaultReadingState, page: 2, cameraX: 9, scrollY: 700, offsetRatio: .4 };
    const change = vi.fn();
    await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
      <PdfWorkspace source={source} zoom={1} setZoom={noop} registerFit={noop} onOpen={noop}
        readingState={saved} onReadingStateChange={change} />
    </CanvasInteractionProvider>));
    const pane = mount.querySelector<HTMLDivElement>('.pdf-scroll')!;
    const pages = Array.from(mount.querySelectorAll<HTMLElement>('[data-frame-page]'));
    const page = pages.find((entry) => entry.dataset.framePage === '5');
    if (!page) throw new Error('missing target page');
    expect(pane.scrollTop).toBe(parseFloat(page.style.top) + 40);
    expect(pane.scrollLeft).toBeGreaterThan(150);
    expect(useInkStore.getState().pdfJumpRequest).toBeNull();
    pane.scrollTop += 35;
    await act(() => {
      fireEvent.scroll(pane);
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(change).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ page: 5, cameraY: 75 }));
  });

  it('calculates clamped positions from one immutable drag origin', () => {
    const start = { clientX: 30, clientY: 60, scrollLeft: 50, scrollTop: 200 };
    expect(scrollPanPosition(start, 110, 40)).toEqual({ left: 0, top: 220 });
    expect(scrollPanPosition(start, 15, 320)).toEqual({ left: 65, top: 0 });
  });

  it('expands the workspace page width live while keeping following pages at the same top', async () => {
    const change = vi.fn<(patch: Partial<ReadingState>) => void>();
    const pane = await renderReader(change);
    const firstPage = mount.querySelector<HTMLElement>('[data-frame-page="1"]')!;
    const nextPage = mount.querySelector<HTMLElement>('[data-frame-page="2"]')!;
    const initialTop = nextPage.style.top;
    const storeWrite = vi.fn();
    const unsubscribe = useInkStore.subscribe(storeWrite);
    expect(firstPage.style.width).toBe('400px');

    try {
      await act(() => fireEvent.click(firstPage.querySelector('[data-margin-preview]')!));

      expect(firstPage.style.width).toBe('440px');
      expect(nextPage.style.top).toBe(initialTop);
      expect(pane.scrollTop).toBe(0);
      expect(change).not.toHaveBeenCalled();
      expect(storeWrite).not.toHaveBeenCalled();

      await act(() => fireEvent.click(firstPage.querySelector('[data-margin-commit]')!));
      expect(firstPage.style.width).toBe('440px');
      expect(nextPage.style.top).toBe(initialTop);
      expect(change).toHaveBeenCalledExactlyOnceWith({ marginPx: 20 });
      expect(storeWrite).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it('drags reader gutters and page surfaces during snapshot preview', async () => {
    const pane = await renderReader(noop);
    act(() => useInkStore.setState({
      activeTool: 'gel',
      timeMachinePreview: {
        workspaceId: source.id, showDiff: false,
        snapshot: {
          id: 'preview', workspaceId: source.id, kind: 'manual', label: 'Preview', createdAt: 1,
          summary: { strokesDelta: 0, notesDelta: 0, clipsDelta: 0, linksDelta: 0, totalStrokes: 0, totalNotes: 0, totalClips: 0, totalLinks: 0 },
          payload: { rootDoc: {}, childDocs: [], strokesByTarget: {}, notesByTarget: {}, clipsByTarget: {}, imagesByTarget: {}, spatialLinks: [] },
        },
      },
    }));
    expect(pane.hasAttribute('data-preview-pan')).toBe(true);

    const button = pane.querySelector('[data-page]')!;
    act(() => dispatchPointer(button, 'pointerdown', 100));
    expect(pane.hasAttribute('data-panning')).toBe(false);

    const canvas = document.createElement('div');
    canvas.className = 'ink-canvas';
    pane.append(canvas);
    const childDown = vi.fn();
    canvas.addEventListener('pointerdown', childDown);
    for (const target of [pane, canvas]) {
      pane.scrollTop = 200;
      act(() => dispatchPointer(target, 'pointerdown', 100));
      expect(pane.hasAttribute('data-panning')).toBe(true);
      act(() => dispatchPointer(pane, 'pointermove', 50));
      expect(pane.scrollTop).toBe(250);
      act(() => dispatchPointer(pane, 'pointerup', 50));
      expect(pane.hasAttribute('data-panning')).toBe(false);
    }
    expect(childDown).not.toHaveBeenCalled();
    canvas.remove();
  });

  it.each([[true, [7, 8, 9]], [false, [7, 8, 9]]])('keeps the expected page range when focus is %s', async (isFocusedPane, expected) => {
    await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
      <PdfWorkspace source={source} zoom={1} setZoom={noop} registerFit={noop} onOpen={noop}
        embeddedInMultiPane isFocusedPane={isFocusedPane} />
    </CanvasInteractionProvider>));
    const pane = mount.querySelector<HTMLDivElement>('.pdf-scroll')!;
    Object.defineProperties(pane, { clientWidth: { value: 600 }, clientHeight: { value: 300 } });
    const eighthPageTop = 44 + (540 + 42) * 7;
    await act(() => {
      pane.scrollTop = eighthPageTop + 80;
      pane.dispatchEvent(new Event('scroll', { bubbles: true }));
      frame();
    });
    expect([...pane.querySelectorAll<HTMLElement>('[data-page]')].map((page) => Number(page.dataset.page))).toEqual(expected);
  });

  it.each([-1, 1])('tracks all 20 moves monotonically in direction %i and writes after scroll settles', async (direction) => {
    vi.useFakeTimers();
    const change = vi.fn<(patch: Partial<ReadingState>) => void>();
    const pane = await renderReader(change);
    const startScrollTop = 1_500;
    const startY = 200;
    const stepSize = 17;
    pane.scrollTop = startScrollTop;
    change.mockClear();
    const capture = vi.fn();
    const release = vi.fn();
    Object.assign(pane, { setPointerCapture: capture, releasePointerCapture: release });

    const space = new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true });
    await act(() => {
      window.dispatchEvent(space);
      dispatchPointer(pane.querySelector('[data-page]')!, 'pointerdown', startY);
    });
    expect(space.defaultPrevented).toBe(true);
    expect(pane.dataset.panning).toBe('true');
    expect(capture).toHaveBeenCalledWith(1);

    let last = startScrollTop;
    for (let step = 1; step <= 20; step++) {
      await act(() => {
        dispatchPointer(pane, 'pointermove', startY + step * stepSize * direction);
        frame();
      });
      expect(pane.scrollTop).toBe(startScrollTop - step * stepSize * direction);
      expect((last - pane.scrollTop) * direction).toBeGreaterThan(0);
      last = pane.scrollTop;
      expect(change).not.toHaveBeenCalled();
    }

    await act(() => {
      dispatchPointer(pane, 'pointerup', startY + 20 * stepSize * direction);
      pane.dispatchEvent(new Event('scroll', { bubbles: true }));
      frame();
      window.dispatchEvent(new KeyboardEvent('keyup', { code: 'Space' }));
    });
    expect(change).not.toHaveBeenCalled();
    await act(() => { vi.advanceTimersByTime(500); });
    expect(change).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ scrollY: last, page: useInkStore.getState().pdfCurrentPage }));
    expect(release).toHaveBeenCalledWith(1);
    expect(pane.hasAttribute('data-panning')).toBe(false);
    expect(pane.hasAttribute('data-pan-ready')).toBe(false);
    expect(pane.style.scrollBehavior).toBe('');
    vi.useRealTimers();
  });

  it('remembers the page camera when a clip opens its untouched scratchpad', async () => {
    const change = vi.fn<(patch: Partial<ReadingState>) => void>();
    const pane = await renderReader(change);
    expect(change.mock.calls.some(([patch]) => patch.pageScratchpadCameras)).toBe(false);

    await act(() => pane.querySelector<HTMLButtonElement>('[data-page="1"]')!.click());
    expect(change).toHaveBeenCalledWith({ pageScratchpadCameras: { 1: { x: 0, y: 0, zoom: 1 } } });
    const clips = useInkStore.getState().clipsByTarget[`pdf-scratch-page:${source.id}:1`];
    expect(clips).toHaveLength(1);
    expect(clips[0]).toMatchObject({ width: 480, height: 12 });
    expect(clips[0].width / clips[0].height).toBe(640 / 16);

    await act(() => pane.querySelector<HTMLButtonElement>('[data-page="1"]')!.click());
    expect(change.mock.calls.filter(([patch]) => patch.pageScratchpadCameras)).toHaveLength(1);
  });

  it('clips to the pinned scratchpad and follows both anchor directions', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const change = vi.fn<(patch: Partial<ReadingState>) => void>();
    const pane = await renderReader(change);
    const state = useInkStore.getState();
    const pin = () => mount.querySelector<HTMLButtonElement>('.scratchpad-page-pin')!;
    const destTarget = `pdf-scratch-page:${source.id}:2` as const;

    await act(() => {
      state.setPdfCurrentPage(2);
      state.setScratchpadOpen(true);
    });
    expect(pin().textContent).toBe('🔗 跟随 P.2');
    await act(() => pin().click());
    expect(pin().getAttribute('aria-pressed')).toBe('true');
    await act(() => {
      state.setScratchpadOpen(false);
      state.setPdfCurrentPage(1);
    });
    await act(() => pane.querySelector<HTMLButtonElement>('[data-page="1"]')!.click());
    expect(change).toHaveBeenCalledWith({ pageScratchpadCameras: { 2: { x: 0, y: 0, zoom: 1 } } });
    expect(useInkStore.getState().clipsByTarget[destTarget]).toEqual([
      expect.objectContaining({ targetId: destTarget, sourcePage: 1 }),
    ]);
    expect(pin().textContent).toBe('📌 固定 P.2');
    expect(mount.querySelector('.pdf-center-cursor-pill')?.textContent).toBe('↔ P.1');

    await act(() => pin().click());
    expect(useInkStore.getState().scratchpadPinnedPageId).toBeNull();
    await act(() => pane.querySelector<HTMLButtonElement>('[data-anchor-page="1"]')!.click());
    expect(useInkStore.getState().scratchpadPinnedPageId).toBe(2);
    expect(mount.querySelector(`.scratchpad [data-target-id="${destTarget}"]`)).toBeTruthy();

    await act(() => state.setPdfCurrentPage(2));
    await act(() => mount.querySelector<HTMLButtonElement>('.ink-clip-page')!.click());
    expect(useInkStore.getState().pdfCurrentPage).toBe(1);
    expect(useInkStore.getState().scratchpadPinnedPageId).toBe(2);
    expect(mount.querySelector(`.scratchpad [data-target-id="${destTarget}"]`)).toBeTruthy();
  });

  it.each([
    ['fine', 0.00042], ['normal', 0.0007], ['fast', 0.0012],
  ] as const)('scrolls and applies %s zoom sensitivity to native and routed PDF wheel input', async (wheelZoomSensitivity, factor) => {
    const setZoom = vi.fn();
    const pane = await renderReader(noop, setZoom);
    act(() => useInkStore.setState((state) => ({ workspaceSettings: { ...state.workspaceSettings, wheelZoomSensitivity } })));
    const inkCanvas = document.createElement('div');
    inkCanvas.className = 'ink-canvas';
    inkCanvas.dataset.targetId = 'pdf-page:space-pan:1';
    pane.append(inkCanvas);
    const router = createPenWheelRouter(() => pane);
    mount.addEventListener('wheel', router.route, { capture: true, passive: false });
    const native = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 40 });
    const canvasWheel = vi.fn();
    inkCanvas.addEventListener('wheel', canvasWheel);
    const dispatch = (input: WheelEventInit) => {
      const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...input });
      expect(inkCanvas.dispatchEvent(event)).toBe(false);
    };
    pane.dispatchEvent(native);
    expect(native.defaultPrevented).toBe(false);
    const nativeZoom = new WheelEvent('wheel', { bubbles: true, cancelable: true, ctrlKey: true, deltaY: -120 });
    expect(pane.dispatchEvent(nativeZoom)).toBe(false);
    router.observePointer({ type: 'pointermove', pointerType: 'pen', clientX: 20, clientY: 20, timeStamp: 1 });
    dispatch({ deltaX: 3, deltaY: 4, deltaMode: 1 });
    expect(pane.scrollTop).toBe(64);
    expect(pane.scrollLeft).toBe(48);
    dispatch({ ctrlKey: true, deltaY: -120 });
    dispatch({ metaKey: true, deltaY: -120 });
    expect(setZoom).toHaveBeenCalledTimes(3);
    expect(setZoom.mock.calls[0][0]).toBeCloseTo(Math.exp(120 * factor), 8);
    expect(setZoom.mock.calls[1][0]).toBeCloseTo(Math.exp(240 * factor), 8);
    expect(setZoom.mock.calls[2][0]).toBeCloseTo(Math.exp(360 * factor), 8);
    expect(pane.scrollTop).toBe(64);
    expect(canvasWheel).not.toHaveBeenCalled();
    inkCanvas.remove();
  });

  it('clears the pin when a virtual destination page is deleted', async () => {
    const pane = await renderReader(noop, noop, [{ id: 101, afterPage: 1, paper: 'blank' }]);
    await act(() => useInkStore.getState().setScratchpadPinnedPageId(101));
    expect(useInkStore.getState().scratchpadPinnedPageId).toBe(101);
    await act(() => pane.querySelector<HTMLButtonElement>('[data-delete-page="101"]')!.click());
    expect(useInkStore.getState().scratchpadPinnedPageId).toBeNull();
  });

  it('announces a blocked clip without opening or remembering a closed scratchpad', async () => {
    useInkStore.setState({ layers: initialStore.layers.map((layer) => layer.id === 'tool:images' ? { ...layer, locked: true } : layer) });
    const change = vi.fn<(patch: Partial<ReadingState>) => void>();
    const pane = await renderReader(change);
    await act(() => pane.querySelector<HTMLButtonElement>('[data-page="1"]')!.click());

    expect(mount.querySelector('output')?.textContent).toBe('当前图层已锁定');
    expect(useInkStore.getState().scratchpadOpen).toBe(false);
    expect(useInkStore.getState().clipsByTarget[`pdf-scratch-page:${source.id}:1`]).toBeUndefined();
    expect(change.mock.calls.some(([patch]) => patch.pageScratchpadCameras)).toBe(false);
  });
});
