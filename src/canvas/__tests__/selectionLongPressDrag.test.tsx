// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { BBox, InkSelection, Stroke } from '../../types/ink';
import { CanvasInteractionProvider, useCanvasInteraction } from '../canvasInteraction';
import { InkCanvas } from '../InkCanvas';

const { renderCopyPng, renderRegionPng, nativeDrag, stageNative } = vi.hoisted(() => ({ renderCopyPng: vi.fn(), renderRegionPng: vi.fn(), nativeDrag: vi.fn(), stageNative: vi.fn() }));
vi.mock('../clipboard', async (importOriginal) => ({ ...(await importOriginal<typeof import('../clipboard')>()), renderSelectionCopyPng: renderCopyPng, renderRegionCopyPng: renderRegionPng }));
vi.mock('../selectionNativeDrag', () => ({ startSelectionNativeDrag: nativeDrag, stageSelectionNativeDrag: stageNative }));

const targetId = 'board:long-press';
const board = newDocument('board', 'Long press', 'long-press');
const stroke: Stroke = {
  id: 'stroke', targetId, layerId: 'main', cluster_id: null, dirty: true, createdAt: 0, updatedAt: 0,
  brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: 0 },
  bbox: { minX: 10, minY: 10, maxX: 20, maxY: 20 },
  points: [{ x: 10, y: 15, pressure: .5, tiltX: 0, tiltY: 0, timestamp: 0 }, { x: 20, y: 15, pressure: .5, tiltX: 0, tiltY: 0, timestamp: 1 }],
};
let captureSubstrate: ReturnType<typeof vi.fn<(region: BBox, signal: AbortSignal) => Promise<{ imageDataUrl: string; bounds: BBox; opacity?: number } | null>>>;

describe('selection long-press drag-out', () => {
  let mount: HTMLDivElement;
  let root: Root;
  let selection: () => InkSelection;

  beforeEach(() => {
    useInkStore.setState({ ...useInkStore.getInitialState(), documents: [board], activeTabId: board.id,
      activeTool: 'select-rect', strokesByTarget: { [targetId]: [stroke] } }, true);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    renderCopyPng.mockReset().mockResolvedValue(new Blob(['png'], { type: 'image/png' }));
    nativeDrag.mockReset().mockResolvedValue('dropped');
    stageNative.mockReset().mockResolvedValue({ stagedId: 'stage-1', path: 'C:/temp/stage-1.png' });
    renderRegionPng.mockReset().mockResolvedValue(new Blob(['region'], { type: 'image/png' }));
    captureSubstrate = vi.fn().mockResolvedValue(null);
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
  });

  afterEach(() => {
    act(() => root.unmount());
    mount.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function Canvas() {
    const { getSelection } = useCanvasInteraction();
    useEffect(() => { selection = () => getSelection(targetId)!; }, [getSelection]);
    return <InkCanvas targetId={targetId} zoom={1} initialOrigin={{ x: 0, y: 0 }} onCaptureSubstrateRegion={(region, signal) =>
      (captureSubstrate as unknown as (region: BBox, signal: AbortSignal) => Promise<{ imageDataUrl: string; bounds: BBox; opacity?: number } | null>)(region, signal)} />;
  }

  async function render() {
    await act(() => root.render(<CanvasInteractionProvider onOpenPdf={() => undefined}><Canvas /></CanvasInteractionProvider>));
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    canvas.setPointerCapture = () => undefined;
    canvas.hasPointerCapture = () => false;
    canvas.releasePointerCapture = () => undefined;
    act(() => {
      pointer(canvas, 'pointerdown', 5, 5);
      pointer(canvas, 'pointermove', 25, 25);
      pointer(canvas, 'pointerup', 25, 25);
    });
    return canvas;
  }

  function pointer(target: Element, type: string, clientX: number, clientY: number, pointerType = 'mouse') {
    target.dispatchEvent(new PointerEvent(type, { pointerType, pointerId: 1, clientX, clientY,
      button: 0, buttons: type === 'pointerup' ? 0 : 1, bubbles: true, cancelable: true }));
  }

  it('lifts, renders with copy options, starts native drag and leaves canvas coordinates unchanged', async () => {
    vi.useFakeTimers();
    let finishNative!: (result: 'dropped') => void;
    nativeDrag.mockImplementation(() => new Promise((resolve) => { finishNative = resolve; }));
    const canvas = await render();
    const original = useInkStore.getState().strokesByTarget[targetId][0];
    const interior = mount.querySelector<SVGPolygonElement>('.ink-selection-interior')!;
    const releaseCapture = vi.fn();
    Object.assign(interior, { setPointerCapture: () => undefined, hasPointerCapture: () => true, releasePointerCapture: releaseCapture });

    act(() => pointer(interior, 'pointerdown', 15, 15));
    await act(async () => { vi.advanceTimersByTime(380); await Promise.resolve(); });
    expect(mount.querySelector('.ink-selection')?.getAttribute('data-lifted')).toBe('true');
    expect(mount.querySelector('.ink-lift-ghost')).not.toBeNull();
    expect(mount.querySelector('[role="toolbar"]')).toBeNull();
    expect(renderCopyPng).toHaveBeenCalledWith(selection(), expect.objectContaining({ layers: expect.any(Array) }));

    expect(releaseCapture).toHaveBeenCalledWith(1);
    expect(nativeDrag).toHaveBeenCalledWith(expect.objectContaining({ blob: expect.any(Blob), stagedId: 'stage-1', pointerType: 'mouse' }));
    await act(async () => { finishNative('dropped'); await Promise.resolve(); });
    expect(mount.querySelector('.ink-lift-ghost')).toBeNull();
    expect(useInkStore.getState().strokesByTarget[targetId][0]).toEqual(original);
  });

  it('cancels the lift on an immediate drag and lowers on pointercancel without side effects', async () => {
    vi.useFakeTimers();
    const canvas = await render();
    const interior = mount.querySelector<SVGPolygonElement>('.ink-selection-interior')!;
    Object.assign(interior, { setPointerCapture: () => undefined });
    const original = useInkStore.getState().strokesByTarget[targetId][0];

    act(() => {
      pointer(interior, 'pointerdown', 15, 15);
      pointer(canvas, 'pointermove', 25, 15);
      vi.advanceTimersByTime(400);
    });
    expect(mount.querySelector('[data-lifted="true"]')).toBeNull();
    expect(renderCopyPng).not.toHaveBeenCalled();
    act(() => pointer(canvas, 'pointerup', 25, 15));
    expect(useInkStore.getState().strokesByTarget[targetId][0].points[0].x).toBe(original.points[0].x + 10);

    act(() => {
      pointer(interior, 'pointerdown', 15, 15);
      vi.advanceTimersByTime(380);
    });
    expect(mount.querySelector('[data-lifted="true"]')).not.toBeNull();
    act(() => pointer(canvas, 'pointercancel', 15, 15));
    expect(mount.querySelector('[data-lifted="true"]')).toBeNull();
    expect(nativeDrag).not.toHaveBeenCalled();
  });

  it('lowers on pointerup after lift without dragging or invoking native drag', async () => {
    vi.useFakeTimers();
    const canvas = await render();
    const interior = mount.querySelector<SVGPolygonElement>('.ink-selection-interior')!;
    Object.assign(interior, { setPointerCapture: () => undefined });

    act(() => {
      pointer(interior, 'pointerdown', 15, 15);
      vi.advanceTimersByTime(380);
    });
    expect(mount.querySelector('[data-lifted="true"]')).not.toBeNull();
    act(() => pointer(canvas, 'pointerup', 15, 15));
    expect(mount.querySelector('[data-lifted="true"]')).toBeNull();
    expect(nativeDrag).not.toHaveBeenCalled();
  });

  it('lifts a select-rect A-to-B region while held and includes the PDF substrate', async () => {
    vi.useFakeTimers();
    let finishNative!: (result: 'dropped') => void;
    nativeDrag.mockImplementation(() => new Promise((resolve) => { finishNative = resolve; }));
    captureSubstrate.mockResolvedValue({ imageDataUrl: 'data:image/png;base64,AA==', bounds: { minX: 35, minY: 35, maxX: 55, maxY: 55 }, opacity: .8 });
    const canvas = await render();
    act(() => {
      pointer(canvas, 'pointerdown', 35, 35);
      pointer(canvas, 'pointermove', 55, 55);
    });
    await act(async () => { vi.advanceTimersByTime(380); await Promise.resolve(); await Promise.resolve(); });

    expect(captureSubstrate).toHaveBeenCalledWith(expect.objectContaining({ minX: 35, minY: 35, maxX: 55, maxY: 55 }), expect.any(AbortSignal));
    expect(renderRegionPng).toHaveBeenCalledWith(expect.objectContaining({ minX: 35, minY: 35, maxX: 55, maxY: 55 }), expect.any(Object),
      expect.objectContaining({ substrate: expect.objectContaining({ opacity: .8 }) }));
    expect(mount.querySelector('.ink-selection')?.getAttribute('data-lifted')).toBe('true');
    expect(mount.querySelector('.ink-lift-ghost')).not.toBeNull();
    expect(nativeDrag).toHaveBeenCalledWith(expect.objectContaining({ stagedId: 'stage-1', pointerType: 'mouse' }));
    act(() => pointer(canvas, 'lostpointercapture', 55, 55));
    expect(mount.querySelector('.ink-lift-ghost')).not.toBeNull();

    await act(async () => { finishNative('dropped'); await Promise.resolve(); });
    expect(mount.querySelector('.ink-lift-ghost')).toBeNull();
  });

  it('keeps an 8px pen wobble inside the stationary lift tolerance', async () => {
    vi.useFakeTimers();
    let finishNative!: (result: 'dropped') => void;
    nativeDrag.mockImplementation(() => new Promise((resolve) => { finishNative = resolve; }));
    const canvas = await render();
    const interior = mount.querySelector<SVGPolygonElement>('.ink-selection-interior')!;
    Object.assign(interior, { setPointerCapture: () => undefined, hasPointerCapture: () => false });
    act(() => {
      pointer(interior, 'pointerdown', 15, 15, 'pen');
      pointer(canvas, 'pointermove', 23, 15, 'pen');
    });
    await act(async () => { vi.advanceTimersByTime(360); await Promise.resolve(); });
    expect(mount.querySelector('.ink-selection')?.getAttribute('data-lifted')).toBe('true');
    expect(nativeDrag).toHaveBeenCalledOnce();
    await act(async () => { finishNative('dropped'); await Promise.resolve(); });
  });
});
