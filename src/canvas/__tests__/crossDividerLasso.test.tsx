// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { maximumStrokeRadius } from '../../engine/pressure';
import { StrokeSpatialIndex } from '../../engine/spatialIndex';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { CanvasImage, CanvasTargetId, PdfClipCard } from '../../types/ink';
import { getActiveLassoOwner } from '../activeLassoLock';
import { CanvasInteractionProvider } from '../canvasInteraction';
import { strokeBounds } from '../geometry';
import { clampFiniteStrokeBBox, InkCanvas } from '../InkCanvas';

const doc = newDocument('pdf', 'Split canvas', 'split-canvas');
const page = 'pdf-page:split-canvas:1';
const scratch = 'pdf-scratch-doc:split-canvas';
const image: CanvasImage = {
  id: 'page-image', targetId: page, x: 70, y: 35, width: 25, height: 30,
  imageDataUrl: 'data:image/png;base64,aW5r', createdAt: 0,
};
const clip: PdfClipCard = {
  ...image, id: 'page-clip', sourceDocId: doc.id, sourcePage: 1,
  sourceRect: { minX: 0, minY: 0, maxX: 25, maxY: 30 },
};
const noop = () => undefined;
type Coord = readonly [number, number];

describe('split canvas pointer gestures', () => {
  let mount: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useInkStore.setState({
      ...useInkStore.getInitialState(), documents: [doc], activeTabId: doc.id,
      imagesByTarget: { [page]: [image], [scratch]: [{ ...image, id: 'scratch-image', targetId: scratch, x: 5 }] },
    }, true);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(100);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(100);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return new DOMRect(this.dataset.targetId === scratch ? 110 : 0, 0, 100, 100);
    });
    mount = document.body.appendChild(document.createElement('div'));
    root = createRoot(mount);
  });

  afterEach(() => {
    act(() => root.unmount());
    expect(getActiveLassoOwner()).toBeNull();
    mount.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function render(showPage = true, zoom = 1, x = 0) {
    await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
      {showPage && <InkCanvas targetId={page} finite finiteOrigin={{ x, y: 0 }} zoom={zoom} />}
      <InkCanvas targetId={scratch} zoom={1} />
    </CanvasInteractionProvider>));
    for (const element of mount.querySelectorAll('.ink-canvas')) {
      const captured = new Set<number>();
      Object.assign(element, {
        setPointerCapture: vi.fn((id: number) => captured.add(id)),
        hasPointerCapture: (id: number) => captured.has(id),
        releasePointerCapture: vi.fn((id: number) => captured.delete(id)),
      });
    }
  }

  function canvas(target: CanvasTargetId) {
    return mount.querySelector<HTMLElement>(`[data-target-id="${target}"]`)!;
  }

  function send(target: EventTarget, type: string, [clientX, clientY]: Coord, {
    pointerId = 1, pointerType = 'pen', buttons = 1, button = -1, coalesced = [],
  }: { pointerId?: number; pointerType?: string; buttons?: number; button?: number; coalesced?: Coord[] } = {}) {
    const init = { pointerId, pointerType, button, buttons, pressure: buttons & 1 ? .4 : 0, bubbles: true, cancelable: true };
    const samples = coalesced.map(([x, y]) => new PointerEvent(type, { ...init, clientX: x, clientY: y }));
    const event = new PointerEvent(type, { ...init, clientX, clientY });
    Object.defineProperty(event, 'getCoalescedEvents', { value: () => samples });
    target.dispatchEvent(event);
  }

  function selected(target: CanvasTargetId) {
    return canvas(target).classList.contains('ink-selection-focus');
  }

  it('keeps a hover lasso through pointerleave and includes coalesced samples across the divider', async () => {
    await render();
    const a = canvas(page), b = canvas(scratch);
    act(() => send(a, 'pointermove', [60, 24], { buttons: 2 }));
    const owner = getActiveLassoOwner();
    expect(owner?.pointerId).toBe(1);

    act(() => {
      send(a, 'pointerout', [100, 24], { buttons: 2 });
      send(a, 'pointerleave', [100, 24], { buttons: 2 });
      send(b, 'pointermove', [130, 76], { buttons: 2, coalesced: [[130, 24]] });
      send(b, 'pointermove', [125, 45], { pointerId: 2, buttons: 2 });
      send(a, 'pointermove', [60, 76], { buttons: 2 });
    });
    expect(getActiveLassoOwner()).toBe(owner);
    expect(selected(page)).toBe(false);
    expect(selected(scratch)).toBe(false);

    act(() => send(window, 'pointermove', [60, 24], { buttons: 0 }));
    expect(getActiveLassoOwner()).toBeNull();
    expect(selected(page)).toBe(true);
    expect(selected(scratch)).toBe(false);
  });

  it.each(['select-lasso', 'select-rect'] as const)('keeps %s on the initiating canvas and releases on outside pointerup', async (tool) => {
    useInkStore.setState({ activeTool: tool });
    await render();
    const a = canvas(page), b = canvas(scratch);
    const blockedCapture = vi.spyOn(b, 'setPointerCapture');
    act(() => {
      send(a, 'pointerdown', [60, 24], { button: 0 });
      send(b, 'pointerdown', [125, 45], { button: 0, pointerId: 2 });
      send(b, 'pointerup', [125, 45], { buttons: 0, button: 0, pointerId: 2 });
      send(b, 'pointermove', [130, 24]);
      send(b, 'pointermove', [130, 76]);
      if (tool === 'select-lasso') send(a, 'pointermove', [60, 76]);
    });
    expect(getActiveLassoOwner()?.pointerId).toBe(1);
    expect(a.hasPointerCapture(1)).toBe(true);
    expect(blockedCapture).not.toHaveBeenCalled();
    expect(selected(scratch)).toBe(false);

    act(() => send(window, 'pointerup', tool === 'select-lasso' ? [60, 24] : [130, 76], { buttons: 0 }));
    expect(selected(page)).toBe(true);
    expect(a.hasPointerCapture(1)).toBe(false);
    expect(getActiveLassoOwner()).toBeNull();

    act(() => {
      send(b, 'pointerdown', [125, 45], { button: 0, pointerId: 2 });
      send(b, 'pointerup', [125, 45], { buttons: 0, button: 0, pointerId: 2 });
    });
    expect(selected(scratch)).toBe(true);
  });

  it.each(['pointercancel', 'blur'])('commits hover selection and cleans up on %s', async (event) => {
    await render();
    canvas(scratch).focus();
    act(() => send(canvas(page), 'pointermove', [80, 45], { buttons: 2 }));
    expect(getActiveLassoOwner()).not.toBeNull();
    act(() => {
      if (event === 'blur') window.dispatchEvent(new Event('blur'));
      else send(window, event, [80, 45], { buttons: 0 });
    });
    expect(selected(page)).toBe(true);
    expect(getActiveLassoOwner()).toBeNull();
  });

  it('releases the lock and window handlers when the owning canvas unmounts', async () => {
    await render();
    act(() => send(canvas(page), 'pointermove', [80, 45], { buttons: 2 }));
    expect(getActiveLassoOwner()).not.toBeNull();
    await render(false);
    expect(getActiveLassoOwner()).toBeNull();
    act(() => {
      send(canvas(scratch), 'pointermove', [125, 45], { buttons: 2 });
      send(window, 'pointermove', [125, 45], { buttons: 0 });
    });
    expect(selected(scratch)).toBe(true);
  });

  it.each(['select-lasso', 'select-rect'] as const)('uses the 6px tap threshold for %s and clears on empty space', async (tool) => {
    // The endpoint is still on the underlying image but outside the newest clip.
    const earlier = { ...clip, id: 'earlier', width: 30 };
    const later = { ...clip, id: 'later', width: 11 };
    useInkStore.setState({ activeTool: tool, clipsByTarget: { [page]: [earlier, later] } });
    await render();
    const a = canvas(page);
    const tap = (from: Coord, to: Coord) => act(() => {
      send(a, 'pointerdown', from, { pointerType: 'mouse', button: 0 });
      send(a, 'pointermove', to, { pointerType: 'mouse' });
      send(a, 'pointerup', to, { pointerType: 'mouse', buttons: 0 });
    });

    tap([78, 50], [83, 50]);
    const outline = () => a.querySelector('.ink-selection-interior')?.getAttribute('points');
    expect(outline()).toBe('70,35 100,35 100,65 70,65');
    tap([73, 50], [78, 50]);
    expect(outline()).toBe('70,35 81,35 81,65 70,65');
    tap([25, 55], [28, 55]);
    expect(outline()).toBeUndefined();
  });

  it('keeps finite-page stroke samples and bounds the indexed tail at the zoomed page edge', async () => {
    await render(true, 2, 20);
    const a = canvas(page);
    const draw = (points: Coord[]) => act(() => {
      send(a, 'pointerdown', points[0], { button: 0 });
      for (const point of points.slice(1)) send(a, 'pointermove', point);
      send(a, 'pointerup', points.at(-1)!, { buttons: 0 });
    });
    draw([[30, 40], [55, 38], [80, 45]]);
    draw([[85, 50], [95, 44], [180, 10], [330, -30], [480, -75]]);

    const [inside, tail] = useInkStore.getState().strokesByTarget[page];
    expect(useInkStore.getState().strokesByTarget[scratch]).toBeUndefined();
    expect(inside.bbox).toEqual(strokeBounds(inside));
    expect(tail.points.map(({ x, y }) => [x, y])).toEqual([[32.5, 25], [37.5, 22], [80, 5], [155, -15], [230, -37.5]]);
    const pad = maximumStrokeRadius(tail.brush);
    const pageBounds = { minX: -10, minY: 0, maxX: 40, maxY: 50 };
    expect(tail.bbox).toEqual({ minX: 32.5 - pad, minY: -pad, maxX: 40 + pad, maxY: 25 + pad });
    expect(tail.bbox).toEqual(clampFiniteStrokeBBox(strokeBounds(tail), pageBounds, pad));
    expect(new StrokeSpatialIndex([inside, tail]).queryViewport({ minX: 70, minY: -40, maxX: 240, maxY: 10 })).toEqual([]);
  });
});
