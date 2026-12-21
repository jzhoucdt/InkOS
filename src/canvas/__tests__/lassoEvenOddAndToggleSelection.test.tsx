// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shapeStrokePoints } from '../../engine/shapeStroke';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { CanvasImage, InkTool, MarkdownNote, Stroke } from '../../types/ink';
import { CanvasInteractionProvider } from '../canvasInteraction';
import { pointInPolygon, strokeBounds } from '../geometry';
import { InkCanvas } from '../InkCanvas';
import { applyModifierSelection } from '../selection';

const targetId = 'board:modifier-selection';
const board = newDocument('board', 'Modifier selection', 'modifier-selection');
const noop = () => undefined;
const stroke: Stroke = {
  id: 'first', targetId, layerId: 'main', cluster_id: null, dirty: true, createdAt: 0, updatedAt: 0,
  brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: 0 },
  bbox: { minX: 9, minY: 14, maxX: 21, maxY: 16 },
  points: [10, 20].map((x) => ({ x, y: 15, pressure: .5, tiltX: 0, tiltY: 0, timestamp: x })),
};
const shape: Stroke = {
  ...stroke, id: 'shape', shape: { kind: 'rect', x1: 40, y1: 10, x2: 60, y2: 30, fillMode: 'fill',
    strokeColor: '#202124', fillColor: '#202124', strokeWidth: 2, opacity: 1 },
};
shape.points = shapeStrokePoints(shape.shape!, 0);
shape.bbox = strokeBounds(shape);
const image: CanvasImage = {
  id: 'image', targetId, x: 80, y: 10, width: 20, height: 20, createdAt: 0,
  imageDataUrl: 'data:image/png;base64,aW5r',
};
const note: MarkdownNote = {
  id: 'note', targetId, x: 115, y: 10, width: 25, height: 20, content: 'Note',
  collapsed: false, createdAt: 0, updatedAt: 0,
};
type Modifier = 'shiftKey' | 'ctrlKey' | 'metaKey';

describe('lasso evenodd preview and modifier selection', () => {
  let mount: HTMLDivElement;
  let root: Root;
  let frames: Map<number, FrameRequestCallback>;
  let nextFrame: number;
  let fill: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    useInkStore.setState({ ...useInkStore.getInitialState(), documents: [board], activeTabId: board.id,
      strokesByTarget: { [targetId]: [stroke, shape] }, imagesByTarget: { [targetId]: [image] },
      notesByTarget: { [targetId]: [note] } }, true);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    frames = new Map();
    nextFrame = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(++nextFrame, callback);
      return nextFrame;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    fill = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      return this.classList.contains('ink-active-canvas') ? {
        canvas: this, resetTransform: noop, clearRect: noop, setTransform: noop, save: noop, restore: noop,
        beginPath: noop, moveTo: noop, lineTo: noop, arc: noop, fill, stroke: noop,
        setLineDash: noop, closePath: noop, globalAlpha: 1,
      } as unknown as CanvasRenderingContext2D : null;
    } as HTMLCanvasElement['getContext']);
    mount = document.body.appendChild(document.createElement('div'));
    root = createRoot(mount);
  });

  afterEach(() => {
    act(() => root.unmount());
    mount.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function render(tool: InkTool = 'select-lasso') {
    useInkStore.setState({ activeTool: tool });
    await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
      <InkCanvas targetId={targetId} zoom={1} initialOrigin={{ x: 0, y: 0 }} />
    </CanvasInteractionProvider>));
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    Object.assign(canvas, { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop });
    return canvas;
  }

  function pointer(target: EventTarget, type: string, x: number, y: number, modifier?: Modifier) {
    target.dispatchEvent(new PointerEvent(type, { pointerType: 'mouse', pointerId: 1, clientX: x, clientY: y,
      button: 0, buttons: type === 'pointerup' ? 0 : 1, bubbles: true, cancelable: true,
      ...(modifier ? { [modifier]: true } : {}) }));
  }

  function click(canvas: HTMLElement, x: number, y: number, modifier?: Modifier, interior = false) {
    act(() => {
      const target = interior ? mount.querySelector('.ink-selection-interior')! : canvas;
      Object.assign(target, { setPointerCapture: noop });
      pointer(target, 'pointerdown', x, y, modifier);
      pointer(canvas, 'pointerup', x, y, modifier);
    });
  }

  const selected = () => useInkStore.getState().selectionByTarget[targetId] ?? [];

  it('fills the mounted lasso overlay with the evenodd rule', async () => {
    const canvas = await render();
    act(() => {
      pointer(canvas, 'pointerdown', 0, 0);
      pointer(canvas, 'pointermove', 70, 0);
      pointer(canvas, 'pointermove', 70, 60);
      pointer(canvas, 'pointermove', 0, 60);
      pointer(canvas, 'pointermove', 0, 0);
      pointer(canvas, 'pointermove', 20, 20);
      pointer(canvas, 'pointermove', 50, 20);
      pointer(canvas, 'pointermove', 50, 40);
      pointer(canvas, 'pointermove', 20, 40);
      pointer(canvas, 'pointermove', 20, 20);
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach((callback) => callback(16));
    });
    expect(fill).toHaveBeenCalledWith('evenodd');
    act(() => pointer(canvas, 'pointerup', 20, 20));
  });

  it('uses odd-even inclusion for nested loops and self-crossings', () => {
    const nested = [[0, 0], [100, 0], [100, 100], [0, 100], [0, 0],
      [25, 25], [75, 25], [75, 75], [25, 75], [25, 25], [0, 0]].map(([x, y]) => ({ x, y }));
    expect(pointInPolygon({ x: 10, y: 50 }, nested)).toBe(true);
    expect(pointInPolygon({ x: 50, y: 50 }, nested)).toBe(false);
    const crossed = [[0, 0], [100, 100], [0, 100], [100, 0]].map(([x, y]) => ({ x, y }));
    expect(pointInPolygon({ x: 50, y: 20 }, crossed)).toBe(true);
    expect(pointInPolygon({ x: 10, y: 50 }, crossed)).toBe(false);
  });

  it.each(['shiftKey', 'ctrlKey', 'metaKey'] as const)('%s toggles strokes, shapes, notes, and objects and preserves misses', async (modifier) => {
    const canvas = await render();
    click(canvas, 15, 15);
    expect(selected()).toEqual(['first']);
    click(canvas, 50, 20, modifier);
    expect(selected()).toEqual(['first', 'shape']);
    click(canvas, 90, 20, modifier);
    click(canvas, 125, 20, modifier);
    expect(selected()).toEqual(['first', 'shape', 'image', 'note']);
    click(canvas, 170, 70, modifier);
    expect(selected()).toEqual(['first', 'shape', 'image', 'note']);
    click(canvas, 50, 20, modifier, true);
    expect(selected()).toEqual(['first', 'image', 'note']);
    click(canvas, 15, 15, modifier, true);
    expect(selected()).toEqual(['image', 'note']);
  });

  it.each(['shiftKey', 'ctrlKey', 'metaKey'] as const)('%s toggles inside and outside an existing selection with a drawing tool', async (modifier) => {
    const canvas = await render();
    click(canvas, 15, 15);
    act(() => useInkStore.setState({ activeTool: 'gel' }));
    click(canvas, 50, 20, modifier);
    expect(selected()).toEqual(['first', 'shape']);
    click(canvas, 170, 70, modifier);
    expect(selected()).toEqual(['first', 'shape']);
    click(canvas, 15, 15, modifier, true);
    expect(selected()).toEqual(['shape']);
    expect(useInkStore.getState().strokesByTarget[targetId]).toEqual([stroke, shape]);
  });

  it('replaces unmodified selection and keeps helper inputs immutable', () => {
    const current = Object.freeze(['first']);
    expect(applyModifierSelection(current, 'second', true)).toEqual(['first', 'second']);
    expect(applyModifierSelection(current, 'first', true)).toEqual([]);
    expect(applyModifierSelection(current, undefined, true)).toEqual(['first']);
    expect(applyModifierSelection(current, 'second', false)).toEqual(['second']);
    expect(applyModifierSelection(current, undefined, false)).toEqual([]);
    expect(current).toEqual(['first']);
  });

  it.each(['shape', 'laser'] as const)('preserves modifier selection when the %s tool is active', async (tool) => {
    const canvas = await render();
    click(canvas, 15, 15);
    act(() => useInkStore.setState({ activeTool: tool }));
    click(canvas, 50, 20, 'ctrlKey');
    expect(selected()).toEqual(['first', 'shape']);
    expect(useInkStore.getState().strokesByTarget[targetId]).toEqual([stroke, shape]);
  });
});
