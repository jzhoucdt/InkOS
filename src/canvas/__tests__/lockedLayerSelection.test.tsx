// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import objectStyles from '../../components/markdownNoteLayer.css?raw';
import { createDefaultLayers } from '../../store/layers';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { CanvasImage, InkSelection, InkTool, MarkdownNote, PdfClipCard, Stroke } from '../../types/ink';
import { CanvasInteractionProvider, useCanvasInteraction } from '../canvasInteraction';
import { InkCanvas } from '../InkCanvas';

const targetId = 'board:layer-selection';
const board = {
  ...newDocument('board', 'Layer selection', 'layer-selection'),
  layers: [...createDefaultLayers().map((layer) => layer.id === 'tool:pencil' ? { ...layer, locked: true } : layer),
    { id: 'custom:locked', name: 'Read only', locked: true, visible: true, opacity: 0.3 }],
};
const imageDataUrl = 'data:image/png;base64,aW5r';
const noop = () => undefined;

function fixtures(locked: boolean) {
  const x = locked ? 25 : 90;
  const name = locked ? 'locked' : 'editable';
  const layerId = locked ? 'custom:locked' : undefined;
  const kind = locked ? 'pencil' : 'gel';
  const stroke: Stroke = {
    id: `${name}-stroke`, targetId, layerId: 'main', cluster_id: null, dirty: true, createdAt: 0, updatedAt: 0,
    brush: { id: kind, name: kind, kind, color: '#202124', size: 2, opacity: 1, smoothing: 0 },
    bbox: { minX: x, minY: 15, maxX: x + 15, maxY: 17 },
    points: [0, 15].map((offset) => ({ x: x + offset, y: 16, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: offset })),
  };
  const note: MarkdownNote = {
    id: `${name}-note`, targetId, layerId, x, y: 30, width: 36, height: 28,
    content: name, collapsed: false, createdAt: 0, updatedAt: 0,
  };
  const image: CanvasImage = {
    id: `${name}-image`, targetId, layerId, x, y: 65, width: 36, height: 25, imageDataUrl, createdAt: 0,
  };
  const clip: PdfClipCard = {
    id: `${name}-clip`, targetId, layerId, x, y: 100, width: 36, height: 25, createdAt: 0,
    sourceDocId: 'book', sourcePage: 1, sourceRect: { minX: 0, minY: 0, maxX: 36, maxY: 25 }, imageDataUrl,
  };
  return { stroke, note, image, clip };
}

describe('locked layers in the mounted ink canvas', () => {
  let mount: HTMLDivElement;
  let root: Root;
  let styles: HTMLStyleElement;
  let selection: () => InkSelection;
  const jumpToClip = vi.fn();

  beforeEach(() => {
    const items = [fixtures(true), fixtures(false)];
    useInkStore.setState({ ...useInkStore.getInitialState(), documents: [board], activeTabId: board.id,
      strokesByTarget: { [targetId]: items.map(({ stroke }) => stroke) },
      notesByTarget: { [targetId]: items.map(({ note }) => note) },
      imagesByTarget: { [targetId]: items.map(({ image }) => image) },
      clipsByTarget: { [targetId]: items.map(({ clip }) => clip) },
    }, true);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    jumpToClip.mockClear();
    styles = document.createElement('style');
    styles.textContent = objectStyles;
    document.head.append(styles);
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    await useInkStore.getState().flushPersistence();
    mount.remove();
    styles.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function Canvas({ darkPaper }: { darkPaper: boolean }) {
    const { getSelection } = useCanvasInteraction();
    useEffect(() => { selection = () => getSelection(targetId)!; }, [getSelection]);
    return <InkCanvas targetId={targetId} zoom={1} darkPaper={darkPaper} onClipSource={jumpToClip} />;
  }

  async function render(tool: InkTool, darkPaper = false) {
    useInkStore.setState({ activeTool: tool });
    await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}><Canvas darkPaper={darkPaper} /></CanvasInteractionProvider>));
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    Object.assign(canvas, { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop });
    return canvas;
  }

  it.each(['select-lasso', 'select-rect'] as const)('%s includes only editable strokes, notes, images, and clips', async (tool) => {
    const canvas = await render(tool);
    const pointer = (type: string, x: number, y: number) => canvas.dispatchEvent(new PointerEvent(type, {
      pointerType: 'mouse', pointerId: 1, clientX: x, clientY: y, button: 0, buttons: type === 'pointerup' ? 0 : 1,
      bubbles: true, cancelable: true,
    }));
    await act(() => {
      pointer('pointerdown', 2, 2);
      pointer('pointermove', 160, 2);
      pointer('pointermove', 160, 150);
      if (tool === 'select-lasso') pointer('pointermove', 2, 150);
      pointer('pointerup', tool === 'select-rect' ? 160 : 2, 150);
    });

    const selected = selection();
    expect(selected.strokes.map(({ id }) => id)).toEqual(['editable-stroke']);
    expect(selected.notes.map(({ id }) => id)).toEqual(['editable-note']);
    expect(selected.images.map(({ id }) => id)).toEqual(['editable-image']);
    expect(selected.clips.map(({ id }) => id)).toEqual(['editable-clip']);
  });

  it('stacks default images and clips below ink, and applies manual order and object opacity', async () => {
    const canvas = await render('note');
    const world = (id: string) => canvas.querySelector<HTMLElement>(`[data-layer-id="${id}"]`)!;
    const order = (element: Element) => Array.from(canvas.children).indexOf(element);
    const imageLayer = world('tool:images');
    const noteLayer = world('tool:text');
    const lockedLayer = world('custom:locked');
    expect(imageLayer.classList.contains('ink-object-world-under')).toBe(true);
    expect(imageLayer.querySelector('.ink-pdf-clip')).toBeTruthy();
    expect(imageLayer.querySelector('.ink-canvas-image')).toBeTruthy();
    expect(order(imageLayer)).toBeLessThan(order(canvas.querySelector('.ink-static-canvas')!));
    expect(order(noteLayer)).toBeGreaterThan(order(canvas.querySelector('.ink-static-canvas')!));
    expect(Array.from(lockedLayer.querySelectorAll<HTMLElement>('.ink-object')).map((item) => [item.style.opacity, item.dataset.interactive]))
      .toEqual([['0.3', 'false'], ['0.3', 'false'], ['0.3', 'false']]);

    await act(() => useInkStore.getState().reorderLayer('tool:images', 'custom:locked'));
    expect(world('tool:images').classList.contains('ink-object-world-over')).toBe(true);
    expect(order(world('tool:images'))).toBeGreaterThan(order(canvas.querySelector('.ink-active-canvas')!));

    await act(() => useInkStore.getState().toggleLayerVisibility('tool:images'));
    expect(world('tool:images')).toBeNull();
  });

  it.each(['gel', 'highlighter', 'eraser', 'pan', 'select-lasso', 'select-rect'] as const)(
    '%s passes through card bodies and keeps the external page jump clickable', async (tool) => {
      const canvas = await render(tool);
      const objects = canvas.querySelector('.ink-object-world[data-layer-id="tool:images"]')!;
      const clip = objects.querySelector<HTMLElement>('.ink-pdf-clip')!;
      const clipImage = clip.querySelector('img')!;
      const image = objects.querySelector<HTMLElement>('.ink-canvas-image')!;
      const badge = clip.querySelector<HTMLButtonElement>('.ink-clip-page')!;
      for (const card of [clip, image]) expect(card.dataset.interactive).toBe('false');
      for (const body of [clip, clipImage, image]) expect(getComputedStyle(body).pointerEvents).toBe('none');
      expect(getComputedStyle(clip)).toMatchObject({ overflow: 'visible', padding: '0px' });
      expect(getComputedStyle(clipImage)).toMatchObject({ objectFit: 'contain', width: '100%', height: '100%' });
      expect(getComputedStyle(badge)).toMatchObject({
        position: 'absolute', left: 'calc(100% + 6px)', top: '0px', bottom: '', right: '',
        whiteSpace: 'nowrap', visibility: 'visible', pointerEvents: 'auto',
      });

      const canvasPointerDown = vi.fn();
      document.body.addEventListener('pointerdown', canvasPointerDown, { once: true });
      await act(() => {
        badge.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, pointerType: 'pen' }));
        badge.click();
      });
      document.body.removeEventListener('pointerdown', canvasPointerDown);
      expect(canvasPointerDown).not.toHaveBeenCalled();
      expect(jumpToClip).toHaveBeenCalledExactlyOnceWith('book', 1);
    },
  );

  it.each([[false, 'multiply'], [true, 'screen']] as const)(
    'blends the isolated highlighter layer and active canvas on darkPaper=%s', async (darkPaper, blend) => {
      const canvas = await render('highlighter', darkPaper);
      const layers = [...canvas.children];
      const cards = canvas.querySelector('.ink-object-world[data-layer-id="tool:images"]')!;
      const highlighter = canvas.querySelector<HTMLCanvasElement>('.ink-static-canvas[data-layer-id="tool:highlighter"]')!;
      const opaqueInk = canvas.querySelector<HTMLCanvasElement>('.ink-static-canvas:not([data-layer-id])')!;
      const active = canvas.querySelector<HTMLCanvasElement>('.ink-active-canvas')!;
      expect(layers.indexOf(cards)).toBeLessThan(layers.indexOf(highlighter));
      expect(layers.indexOf(highlighter)).toBeLessThan(layers.indexOf(opaqueInk));
      expect(highlighter.style.mixBlendMode).toBe(blend);
      expect(opaqueInk.style.mixBlendMode).toBe('');
      expect(active.style.mixBlendMode).toBe(blend);
      await act(() => useInkStore.setState({ activeTool: 'gel' }));
      expect(active.style.mixBlendMode).toBe('');
      expect(highlighter.style.mixBlendMode).toBe(blend);
    },
  );
});
