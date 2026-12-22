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
import { InkTileCache } from '../tileCache';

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
    sourceDocId: 'book', sourcePage: 144, sourceRect: { minX: 0, minY: 0, maxX: 36, maxY: 25 }, imageDataUrl,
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
      pageFramesByTarget: {},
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
    const { getSelection, setActiveTarget } = useCanvasInteraction();
    useEffect(() => { setActiveTarget(targetId); selection = () => getSelection(targetId)!; }, [getSelection, setActiveTarget]);
    return <InkCanvas targetId={targetId} zoom={1} darkPaper={darkPaper} onClipSource={jumpToClip} />;
  }

  async function render(tool: InkTool, darkPaper = false) {
    useInkStore.setState({ activeTool: tool });
    await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}><Canvas darkPaper={darkPaper} /></CanvasInteractionProvider>));
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    Object.assign(canvas, { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop });
    return canvas;
  }

  it('keeps tile caches for equivalent layer sets and rebuilds when the last object-layer stroke disappears', async () => {
    const { stroke, note, image, clip } = fixtures(false);
    const objectInk = { ...stroke, layerId: 'tool:images' };
    useInkStore.setState({ strokesByTarget: { [targetId]: [objectInk] } });
    await render('gel');
    const clear = vi.spyOn(InkTileCache.prototype, 'clear');
    const locked = fixtures(true);
    await act(() => useInkStore.setState({
      notesByTarget: { [targetId]: [{ ...note, content: 'edited' }, locked.note, { ...note, id: 'duplicate-layer' }] },
      imagesByTarget: { [targetId]: [{ ...image, x: 45 }, locked.image] },
      clipsByTarget: { [targetId]: [{ ...clip, y: 90 }, locked.clip] },
      strokesByTarget: { [targetId]: [objectInk, { ...objectInk, id: 'second' }] },
    }));
    await act(() => useInkStore.setState({ strokesByTarget: { [targetId]: [objectInk] } }));
    expect(clear).not.toHaveBeenCalled();
    await act(() => useInkStore.setState({ strokesByTarget: { [targetId]: [] } }));
    expect(clear).toHaveBeenCalled();
  });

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

  it.each(['auto', 'manual'] as const)('copies and pastes page frames, clips and masks together in %s mode', async (layerMode) => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(640);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(480);
    const layers = createDefaultLayers().filter(({ id }) => id === 'tool:images' || id === 'tool:shape').reverse()
      .map((layer) => ({ ...layer, opacity: layer.id === 'tool:images' ? .6 : .8 }));
    useInkStore.setState({ documents: [{ ...board, layers, layerMode, activeLayerId: 'tool:shape' }],
      strokesByTarget: {}, clipsByTarget: {}, imagesByTarget: {}, notesByTarget: {} });
    const canvas = await render('select-rect');
    const { stroke, clip } = fixtures(false);
    const source: InkSelection = { notes: [], images: [], clips: [clip], pageFrames: [
      { id: 'source-frame', targetId, docId: 'book', page: 9, x: 80, y: 90, w: 60, h: 80, z: 2, createdAt: 0 },
    ], strokes: [{ ...stroke,
      layerId: 'tool:shape', points: [], bbox: { minX: 92, minY: 102, maxX: 120, maxY: 122 },
      shape: { kind: 'rect', x1: 92, y1: 102, x2: 120, y2: 122, maskReveal: true, revealed: false,
        fillMode: 'fill', fillColor: '#ff0000', strokeColor: '#000000', strokeWidth: 1, opacity: 1 },
    }] };
    const html = `<div data-inkos-clipboard='${JSON.stringify({ version: 1, selection: source })}'></div>`;
    const clipboardData = { getData: (type: string) => type === 'text/html' ? html : '', items: [], files: [], types: ['text/html'] };
    expect(html).toContain('source-frame');
    await act(async () => {
      window.dispatchEvent(Object.assign(new Event('paste', { cancelable: true }), { clipboardData }));
    });
    const pasted = selection();
    const cardLayer = layerMode === 'manual' ? 'tool:shape' : 'tool:images';
    expect(pasted.pageFrames).toMatchObject([{ docId: 'book', page: 9, w: 60, h: 80, z: 2, layerId: cardLayer }]);
    expect(pasted.pageFrames[0].id).not.toBe('source-frame');
    expect(pasted.strokes[0].id).not.toBe(stroke.id);
    expect(pasted.strokes[0].shape!.x1 - pasted.pageFrames[0].x).toBeCloseTo(12);
    expect(pasted.strokes[0].shape!.y1 - pasted.pageFrames[0].y).toBeCloseTo(12);
    expect(pasted.clips).toMatchObject([{ sourcePage: 144, layerId: layerMode === 'manual' ? 'tool:shape' : 'tool:images' }]);
    expect(pasted.strokes).toMatchObject([{ layerId: 'tool:shape', shape: { maskReveal: true, revealed: false } }]);
    expect(pasted.strokes[0].shape!.x1 - pasted.clips[0].x).toBeCloseTo(2);
    const assertCardOrder = (mask: Element) => {
      const frame = canvas.querySelector('.page-frame-card')!;
      expect(frame.getAttribute('data-page-frame-id')).toBe(pasted.pageFrames[0].id);
      expect(frame.closest<HTMLElement>('.ink-object-layer')!.style.opacity).toBe(layerMode === 'manual' ? '0.8' : '0.6');
      const pdfWorld = frame.closest('.ink-object-world')!;
      const maskOrder = Array.from(canvas.children).indexOf(mask);
      expect(Array.from(canvas.children).indexOf(pdfWorld)).toBeLessThan(maskOrder);
      const clipWorld = canvas.querySelector('.ink-pdf-clip')!.closest('.ink-object-world')!;
      expect(Array.from(canvas.children).indexOf(clipWorld)).toBeLessThan(maskOrder);
    };
    assertCardOrder(canvas.querySelector('.ink-selected-strokes')!);
    await act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    expect(canvas.querySelector('.ink-selected-strokes')).toBeNull();
    assertCardOrder(canvas.querySelector('.ink-static-canvas')!);
    await act(() => useInkStore.getState().toggleLayerVisibility(cardLayer));
    expect(canvas.querySelector('.page-frame-card, .ink-pdf-clip')).toBeNull();
  });

  it('stacks default images and clips below ink, and applies manual order and object opacity', async () => {
    const canvas = await render('note');
    const worlds = (id: string) => [...canvas.querySelectorAll<HTMLElement>(`[data-layer-id="${id}"]`)];
    const order = (element: Element) => Array.from(canvas.children).indexOf(element);
    const imageLayer = worlds('tool:images').find((element) => element.querySelector('.ink-canvas-image'))!;
    const pdfLayer = worlds('tool:images').find((element) => element.querySelector('.ink-pdf-clip'))!;
    const noteLayer = worlds('tool:text')[0];
    const lockedObjects = canvas.querySelectorAll<HTMLElement>('[data-layer-id="custom:locked"] .ink-object');
    expect(imageLayer.classList.contains('ink-object-world-under')).toBe(true);
    expect(imageLayer.querySelector('.ink-canvas-image')).toBeTruthy();
    expect(pdfLayer.classList.contains('ink-object-world-under')).toBe(true);
    expect(pdfLayer.querySelector('.ink-pdf-clip')).toBeTruthy();
    expect(order(imageLayer)).toBeLessThan(order(canvas.querySelector('.ink-static-canvas')!));
    expect(order(noteLayer)).toBeGreaterThan(order(canvas.querySelector('.ink-static-canvas')!));
    expect(Array.from(lockedObjects, (item) => [item.style.opacity, item.dataset.interactive]))
      .toEqual([['0.3', 'false'], ['0.3', 'false'], ['0.3', 'false']]);

    await act(() => useInkStore.getState().reorderLayer('tool:images', 'custom:locked'));
    const reorderedImageLayer = worlds('tool:images').find((element) => element.querySelector('.ink-canvas-image'))!;
    expect(order(reorderedImageLayer)).toBeGreaterThan(order(pdfLayer));

    await act(() => useInkStore.getState().toggleLayerVisibility('tool:images'));
    expect(worlds('tool:images')).toHaveLength(0);
  });

  it.each(['gel', 'highlighter', 'eraser', 'pan', 'select-lasso', 'select-rect'] as const)(
    '%s passes through card bodies and keeps the external page jump clickable', async (tool) => {
      const canvas = await render(tool);
      const objects = [...canvas.querySelectorAll<HTMLElement>('.ink-object-world[data-layer-id="tool:images"]')];
      const pdfObjects = objects.find((element) => element.querySelector('.ink-pdf-clip'))!;
      const imageObjects = objects.find((element) => element.querySelector('.ink-canvas-image'))!;
      const clip = pdfObjects.querySelector<HTMLElement>('.ink-pdf-clip')!;
      const clipImage = clip.querySelector('img')!;
      const image = imageObjects.querySelector<HTMLElement>('.ink-canvas-image')!;
      const badge = clip.querySelector<HTMLButtonElement>('.ink-clip-page')!;
      for (const card of [clip, image]) expect(card.dataset.interactive).toBe('false');
      for (const body of [clip, clipImage, image]) expect(getComputedStyle(body).pointerEvents).toBe('none');
      expect(getComputedStyle(clip)).toMatchObject({ overflow: 'visible', padding: '0px' });
      expect(getComputedStyle(clipImage)).toMatchObject({ objectFit: 'contain', width: '100%', height: '100%' });
      expect(badge.textContent).toBe('P.144');
      expect(getComputedStyle(badge)).toMatchObject({
        width: 'max-content', fontVariantNumeric: 'tabular-nums', paddingRight: '8px',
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
      expect(jumpToClip).toHaveBeenCalledExactlyOnceWith('book', 144);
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
