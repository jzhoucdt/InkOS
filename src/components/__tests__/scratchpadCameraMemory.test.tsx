// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, useLayoutEffect, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider, useCanvasInteraction } from '../../canvas/canvasInteraction';
import type { createCanvasImage } from '../../canvas/clipboard';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { CanvasTargetId, ReadingState, ScratchpadCamera } from '../../types/ink';
import { CompanionScratchpad } from '../CompanionScratchpad';
import { createScratchpadCameraMemory } from '../scratchpadCamera';

vi.mock('../../canvas/clipboard', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../canvas/clipboard')>(),
  createCanvasImage: async (...[, targetId, at]: Parameters<typeof createCanvasImage>) => ({
    id: 'scratch-image', targetId, x: at.x, y: at.y, width: 40, height: 40,
    dataUrl: 'data:image/png;base64,aW5r', createdAt: 0,
  }),
}));

const initialStore = useInkStore.getState();
const noop = () => undefined;
const docId = 'camera-memory';
const first = { x: 35, y: -24, zoom: 1.8 };

function dispatchPointer(target: Element, type: string, clientX: number, clientY: number, pointerId: number, button = 0) {
  target.dispatchEvent(new PointerEvent(type, {
    bubbles: true, cancelable: true, pointerId, pointerType: 'mouse', button,
    buttons: type === 'pointerup' ? 0 : button === 1 ? 4 : 1, clientX, clientY, pressure: .5,
  }));
}

function zoomCanvas(canvas: HTMLElement, from: number, to: number) {
  const totalDelta = Math.log(from / to) / 0.0007;
  const events = Math.max(1, Math.ceil(Math.abs(totalDelta) / 400));
  for (let i = 0; i < events; i++) {
    canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: totalDelta / events, cancelable: true }));
  }
}

it('restores saved positions and inherits the most recently viewed zoom on unvisited pages', () => {
  const memory = createScratchpadCameraMemory();
  const pages: Record<number, ScratchpadCamera> = {};
  const visit = (page: number) => {
    const camera = memory.cameraFor(pages[page]);
    memory.view(camera);
    return camera;
  };
  const change = (page: number, camera: ScratchpadCamera) => {
    pages[page] = camera;
    memory.view(camera);
  };
  expect(visit(1)).toEqual({ x: 0, y: 0, zoom: 1 });
  change(1, first);
  visit(2);
  visit(3);
  expect(visit(4)).toEqual({ x: 0, y: 0, zoom: 1.8 });
  change(4, { x: 0, y: 0, zoom: 1.4 });
  expect(visit(1)).toBe(first);
  expect(visit(3)).toEqual({ x: 0, y: 0, zoom: 1.8 });
  expect(Object.keys(pages)).toEqual(['1', '4']);
});

describe('mounted CompanionScratchpad camera memory', () => {
  let mount: HTMLDivElement;
  let root: Root;
  let cameras: NonNullable<ReadingState['pageScratchpadCameras']>;
  let getCamera: (target: CanvasTargetId) => ScratchpadCamera | undefined;

  beforeEach(() => {
    cameras = {};
    useInkStore.setState({ ...initialStore, scratchpadScope: 'page', workspaceSettings: {
      ...initialStore.workspaceSettings, mathAutoEval: false,
    } });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    await useInkStore.getState().flushPersistence();
    mount.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function Harness({ page, pinnedPage }: { page: number; pinnedPage?: number }) {
    const workspaceRef = useRef<HTMLDivElement>(null);
    const [saved, setSaved] = useState(cameras);
    return <CanvasInteractionProvider onOpenPdf={noop}>
      <CameraProbe />
      <div ref={workspaceRef}>
        <CompanionScratchpad docId={docId} pageId={page} readingPageNumber={page} pinnedPageId={pinnedPage} pinnedPageNumber={pinnedPage}
          workspaceRef={workspaceRef} onClipSource={noop}
          pageScratchpadCameras={saved} onCameraChange={({ pageScratchpadCameras }) => {
            cameras = { ...cameras, ...pageScratchpadCameras };
            setSaved(cameras);
          }} />
      </div>
    </CanvasInteractionProvider>;
  }

  function CameraProbe() {
    const { getCanvasCamera } = useCanvasInteraction();
    useLayoutEffect(() => { getCamera = getCanvasCamera; }, [getCanvasCamera]);
    return null;
  }

  async function page(number: number) {
    await act(() => root.render(<Harness page={number} />));
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    Object.assign(canvas, { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop });
    return canvas;
  }

  function expectCamera(page: number, x: number, y: number, zoom: number) {
    expect(getCamera(`pdf-scratch-page:${docId}:${page}`)).toEqual({ x, y, zoom: expect.closeTo(zoom) });
  }

  it('follows or pins a page when the previous document scope is present in the store', async () => {
    const title = 'Camera notes.pdf';
    await act(() => useInkStore.setState({ scratchpadScope: 'document', documents: [newDocument('pdf', title, docId)] }));
    const canvas = await page(3);
    const header = () => mount.querySelector('.companion-notes-header')!;
    expect(canvas.dataset.targetId).toBe(`pdf-scratch-page:${docId}:3`);
    expect(header().textContent).toContain('🔗 跟随 P.3');
    expect(header().querySelector('.companion-notes-document')?.textContent).toBe(title);
    expect(header().querySelector('select, option')).toBeNull();
    await act(() => root.render(<Harness page={4} pinnedPage={3} />));
    expect(mount.querySelector('.ink-canvas')).toBe(canvas);
    expect(header().textContent).toContain('📌 固定 P.3');
    expect(header().querySelector('select, option')).toBeNull();
  });

  it('preserves per-page positions and inherits 180% through preview pages', async () => {
    const pageOne = await page(1);
    await act(() => zoomCanvas(pageOne, 1, 1.8));
    await act(() => {
      dispatchPointer(pageOne, 'pointerdown', 10, 40, 1, 1);
      dispatchPointer(pageOne, 'pointermove', 45, 16, 1, 1);
      dispatchPointer(pageOne, 'pointerup', 45, 16, 1, 1);
    });
    expect(cameras[1]).toMatchObject({ x: first.x, y: first.y, zoom: expect.closeTo(first.zoom) });
    await page(2);
    await page(3);
    expect(Object.keys(cameras)).toEqual(['1']);

    const pageFour = await page(4);
    expectCamera(4, 0, 0, 1.8);
    await act(() => zoomCanvas(pageFour, 1.8, 1.4));
    await act(() => {
      dispatchPointer(pageFour, 'pointerdown', 15, 20, 2);
      dispatchPointer(pageFour, 'pointerup', 16, 21, 2);
    });
    expect(cameras[4]).toMatchObject({ x: 0, y: 0, zoom: expect.closeTo(1.4) });
    expect(useInkStore.getState().strokesByTarget[`pdf-scratch-page:${docId}:4`]).toHaveLength(1);

    await page(1);
    expectCamera(1, first.x, first.y, 1.8);
    await page(3);
    expectCamera(3, 0, 0, 1.8);
    expect(Object.keys(cameras)).toEqual(['1', '4']);
  });

  it('persists an untouched inherited camera when committing ink or inserting a note or image', async () => {
    const pageOne = await page(1);
    await act(() => zoomCanvas(pageOne, 1, 1.8));
    const inkPage = await page(5);
    expect(cameras[5]).toBeUndefined();
    await act(() => {
      dispatchPointer(inkPage, 'pointerdown', 15, 20, 1);
      dispatchPointer(inkPage, 'pointerup', 16, 21, 1);
    });
    expect(cameras[5]).toEqual({ x: 0, y: 0, zoom: expect.closeTo(1.8) });

    const notePage = await page(6);
    await act(() => useInkStore.getState().setActiveTool('note'));
    await act(() => {
      dispatchPointer(notePage, 'pointerdown', 20, 25, 2);
      dispatchPointer(notePage, 'pointerup', 20, 25, 2);
    });
    expect(useInkStore.getState().notesByTarget[`pdf-scratch-page:${docId}:6`]).toHaveLength(1);
    expect(cameras[6]).toEqual({ x: 0, y: 0, zoom: expect.closeTo(1.8) });

    const imagePage = await page(7);
    await act(() => {
      const event = new MouseEvent('drop', { bubbles: true, cancelable: true, clientX: 25, clientY: 30 });
      Object.defineProperty(event, 'dataTransfer', { value: { files: [new File(['image'], 'image.png', { type: 'image/png' })] } });
      imagePage.dispatchEvent(event);
    });
    expect(useInkStore.getState().imagesByTarget[`pdf-scratch-page:${docId}:7`]).toHaveLength(1);
    expect(cameras[7]).toEqual({ x: 0, y: 0, zoom: expect.closeTo(1.8) });
  });
});
