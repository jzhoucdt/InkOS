// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { InkCanvas } from '../../canvas/InkCanvas';
import { newDocument } from '../../store/library';
import { AI_AUTHOR_KEY, authorFilterHelper, selectActiveLayers, useInkStore } from '../../store/useInkStore';
import type { Stroke } from '../../types/ink';
import { LayerPanel } from '../LayerPanel';

const board = newDocument('board', 'Authors', 'authors');
const targetId = 'board:authors';
const legacy: Stroke = {
  id: 'legacy', targetId, layerId: 'main', cluster_id: null, dirty: true, createdAt: 0, updatedAt: 0,
  brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: 0 },
  bbox: { minX: 9, minY: 14, maxX: 21, maxY: 16 },
  points: [10, 20].map((x) => ({ x, y: 15, pressure: .5, tiltX: 0, tiltY: 0, timestamp: x })),
};
const strokes: Stroke[] = [
  legacy,
  { ...legacy, id: 'a', authorUserId: 'Ada', via: 'gui' },
  { ...legacy, id: 'b', authorUserId: 'Bo', via: 'api' },
  { ...legacy, id: 'mcp', authorUserId: 'Bo', via: 'mcp', batchId: 'batch' },
  { ...legacy, id: 'ai', layerId: 'ai-notes' },
];

describe('author filters', () => {
  let mount: HTMLDivElement;
  let root: Root;
  const panel = <LayerPanel ownerDocId={board.id} resourceKind="canvas" targetId={targetId} />;
  const buttons = () => Array.from(mount.querySelectorAll<HTMLButtonElement>('[aria-label="作者筛选"] button[title^="高亮 "]'));
  const click = (label: string) => act(() => buttons().find((button) => button.title === `高亮 ${label}`)!.click());
  const toggleVisibility = (label: string) => act(() => {
    const authorId = label === 'AI' ? AI_AUTHOR_KEY : label;
    const visible = !useInkStore.getState().hiddenAuthorIds.includes(authorId);
    mount.querySelector<HTMLButtonElement>(`[aria-label="${visible ? '隐藏' : '显示'} ${label}"]`)!.click();
  });
  const resetVisibility = () => act(() => {
    Array.from(mount.querySelectorAll<HTMLButtonElement>('[aria-label="作者筛选"] button'))
      .find((button) => button.textContent === '显示所有笔迹')?.click();
  });

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    useInkStore.setState({ ...useInkStore.getInitialState(), activeTabId: board.id, documents: [board],
      strokesByTarget: { [targetId]: strokes, 'board:other': [{ ...legacy, targetId: 'board:other', authorUserId: 'Other' }] } }, true);
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
  });

  afterEach(() => {
    act(() => root.unmount());
    mount.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps legacy ink visible and combines user and AI exclusions', () => {
    const layers = selectActiveLayers(useInkStore.getState());
    const visible = (keys: string[]) => strokes.filter(authorFilterHelper(keys, layers)).map(({ id }) => id);
    expect(visible(['Bo'])).toEqual(['legacy', 'a', 'ai']);
    expect(visible(['Ada', 'via:mcp'])).toEqual(['legacy', 'b']);
    expect(visible([])).toHaveLength(strokes.length);
  });

  it('only lists authors in this document, merges AI sources and resets all toggles', async () => {
    await act(() => root.render(panel));
    expect(buttons().map((button) => button.title.replace('高亮 ', ''))).toEqual(['Ada', 'Bo', 'AI']);
    await click('Ada');
    await click('AI');
    expect(useInkStore.getState().highlightedAuthorId).toBe(AI_AUTHOR_KEY);
    act(() => Array.from(mount.querySelectorAll<HTMLButtonElement>('[aria-label="作者筛选"] button'))
      .find((button) => button.textContent === '显示全部作者')!.click());
    expect(useInkStore.getState().highlightedAuthorId).toBeNull();
    toggleVisibility('Ada');
    toggleVisibility('AI');
    expect(useInkStore.getState().hiddenAuthorIds).toEqual(['Ada', 'via:mcp']);
    toggleVisibility('Ada');
    expect(useInkStore.getState().hiddenAuthorIds).toEqual(['via:mcp']);
    resetVisibility();
    expect(useInkStore.getState().hiddenAuthorIds).toEqual([]);
    expect(useInkStore.getState().strokesByTarget[targetId]).toBe(strokes);
  });

  it('counts AI ink once across document targets without rescanning for filter or other-document edits', async () => {
    const readAuthor = vi.fn(() => 'Bo');
    const page = 'pdf-page:authors:2';
    const extra: Stroke = { ...legacy, id: 'both', targetId: page, layerId: 'ai-notes', via: 'mcp',
      get authorUserId() { return readAuthor(); } };
    const byTarget = { [targetId]: strokes, [page]: [extra] };
    useInkStore.setState({ strokesByTarget: byTarget });
    await act(() => root.render(panel));
    const counts = () => buttons().map((button) => button.lastElementChild?.textContent);
    expect(counts()).toEqual(['1', '3', '3']);
    readAuthor.mockClear();
    toggleVisibility('AI');
    await act(() => useInkStore.setState({ strokesByTarget: { ...byTarget,
      'board:other': [{ ...strokes[3], id: 'other', targetId: 'board:other' }] } }));
    expect(counts()).toEqual(['1', '3', '3']);
    expect(readAuthor).not.toHaveBeenCalled();
    await act(() => useInkStore.setState({ strokesByTarget: { [targetId]: strokes } }));
    expect(counts()).toEqual(['1', '2', '2']);
  });

  it('hides empty controls until the default AI layer contains ink', async () => {
    useInkStore.setState({ strokesByTarget: { [targetId]: [legacy] } });
    await act(() => root.render(panel));
    expect(mount.querySelector('[aria-label="作者筛选"]')).toBeNull();
    act(() => useInkStore.setState({ strokesByTarget: { [targetId]: [legacy, strokes[4]] } }));
    expect(buttons().map((button) => button.title.replace('高亮 ', ''))).toEqual(['AI']);
  });

  it.each(['ai-review', 'custom:assistant'])('filters %s ink independently of its author', async (layerId) => {
    const layers = [...selectActiveLayers(useInkStore.getState()), {
      id: 'custom:assistant', name: 'Review', visible: true, locked: false, opacity: 1, isAiLayer: true,
    }];
    const ink = [strokes[1], { ...strokes[1], id: 'review', layerId }];
    useInkStore.setState({ documents: [{ ...board, layers }], strokesByTarget: { [targetId]: ink } });
    await act(() => root.render(panel));
    expect(buttons().map((button) => button.title.replace('高亮 ', ''))).toEqual(['Ada', 'AI']);
    toggleVisibility('AI');
    expect(mount.querySelector<HTMLButtonElement>('[aria-label="显示 AI"]')?.getAttribute('aria-pressed')).toBe('false');
    const state = useInkStore.getState();
    expect(ink.filter(authorFilterHelper(state.hiddenAuthorIds, selectActiveLayers(state)))).toEqual([strokes[1]]);
  });

  it('excludes hidden ink from canvas hits, existing selections and eraser previews', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    useInkStore.setState({ activeTool: 'select-rect', selectionByTarget: { [targetId]: ['a', 'b', 'mcp', 'ai'] } });
    await act(() => root.render(<CanvasInteractionProvider onOpenPdf={() => undefined}>
      {panel}
      <InkCanvas targetId={targetId} zoom={1} initialOrigin={{ x: 0, y: 0 }} />
    </CanvasInteractionProvider>));
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    Object.assign(canvas, { setPointerCapture: vi.fn(), hasPointerCapture: () => true, releasePointerCapture: vi.fn() });
    toggleVisibility('Ada');
    toggleVisibility('AI');
    expect(useInkStore.getState().selectionByTarget[targetId]).toEqual(['b']);
    const state = useInkStore.getState();
    act(() => state.setTargetSelection(targetId, [], { recordHistory: false }));
    act(() => {
      for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
        const position = type === 'pointerdown' ? 1 : 40;
        canvas.dispatchEvent(new PointerEvent(type, { pointerType: 'mouse', pointerId: 1, button: 0,
          buttons: type === 'pointerup' ? 0 : 1, clientX: position, clientY: position, bubbles: true, cancelable: true }));
      }
    });
    expect(new Set(useInkStore.getState().selectionByTarget[targetId])).toEqual(new Set(['b', 'legacy']));
    act(() => {
      state.beginEraseSession(targetId);
      state.applyLiveErase(targetId, [{ x: 15, y: 15 }], 8, 'stroke');
    });
    const preview = useInkStore.getState().erasePreviewByTarget[targetId]!;
    expect([...preview.keys()].map(({ id }) => id).sort()).toEqual(['b', 'legacy']);
    act(() => state.cancelEraseSession(targetId));
  });
});
