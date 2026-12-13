// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider, useCanvasInteraction } from '../../canvas/canvasInteraction';
import { useInkStore } from '../../store/useInkStore';
import { DEFAULT_WHEEL_SLOTS } from '../../store/useInkStore';
import { DEFAULT_SHAPE_CONFIG } from '../../store/toolSets';
import type { BrushPreset, Stroke } from '../../types/ink';
import { FloatingPenBox, placeCapsulePanel } from '../FloatingPenBox';
import { localizeBrushName } from '../penBoxShared';
import { composeWheelItems } from '../RadialPenWheel';
import { describeSelectionBrush, presetPatch } from '../usePenBoxController';

const targetId = 'board:pen-box';
const pen = (id: string, kind: BrushPreset['kind'] = 'gel'): BrushPreset => ({ id, name: id, kind, color: '#202124', size: 3, opacity: 1, smoothing: 0.4 });
const stroke = (id: string, brush: Partial<BrushPreset> = {}): Stroke => ({
  id, targetId, brush: { ...pen('gel'), ...brush }, points: [], bbox: { minX: 0, minY: 0, maxX: 1, maxY: 1 },
  layerId: 'base', cluster_id: null, dirty: false, createdAt: 0, updatedAt: 0,
});

describe('localizeBrushName', () => {
  it('localizes legacy default names case-insensitively and preserves custom names verbatim', () => {
    expect(localizeBrushName('gEL pEN')).toBe('签字笔');
    expect(localizeBrushName('Fountain Pen')).toBe('钢笔');
    expect(localizeBrushName('PENCIL')).toBe('铅笔');
    expect(localizeBrushName('Highlighter')).toBe('荧光笔');
    expect(localizeBrushName('Engineering Pen')).toBe('工程笔');
    expect(localizeBrushName('Neon Pen')).toBe('霓虹发光笔');
    expect(localizeBrushName('Eraser')).toBe('橡皮擦');
    expect(localizeBrushName('  My Custom Pen  ')).toBe('  My Custom Pen  ');
  });
});

describe('composeWheelItems', () => {
  it('fills the default ring with 8 universal slots', () => {
    const items = composeWheelItems(DEFAULT_WHEEL_SLOTS, useInkStore.getInitialState().brushSlots);
    expect(items).toHaveLength(8);
    expect(items.map((item) => item.type === 'tool' ? item.tool : 'brush')).toEqual(['brush', 'brush', 'brush', 'brush', 'eraser', 'select-lasso', 'clip', 'note']);
  });

  it('resolves brush slots by ID', () => {
    const custom = { ...pen('custom-gel'), color: '#A92432' };
    const slots = [pen('gel'), custom];
    const wheelSlots = [...DEFAULT_WHEEL_SLOTS];
    wheelSlots[0] = { slotId: 'slot-0', kind: 'brush', brushId: custom.id };
    const items = composeWheelItems(wheelSlots, slots);
    expect(items).toHaveLength(8);
    const brushes = items.filter((item) => item.type === 'brush');
    expect(brushes).toHaveLength(4);
    expect(brushes[0].preset).toEqual(custom);
  });

  it('handles missing brush IDs gracefully', () => {
    const slots = [pen('gel')];
    const wheelSlots = [...DEFAULT_WHEEL_SLOTS];
    wheelSlots[0] = { slotId: 'slot-0', kind: 'brush', brushId: 'missing' };
    const items = composeWheelItems(wheelSlots, slots);
    expect(items).toHaveLength(8);
    expect(items[0].type).toBe('brush');
  });
});

describe('describeSelectionBrush', () => {
  it('flags mixed attributes and applies the live draft', () => {
    const strokes = [stroke('a', { color: '#111111', size: 2 }), stroke('b', { color: '#222222', size: 2 })];
    const shown = describeSelectionBrush(strokes)!;
    expect(shown.mixedColor).toBe(true);
    expect(shown.mixedSize).toBe(false);
    const drafted = describeSelectionBrush(strokes, { color: '#ABCDEF' })!;
    expect(drafted.mixedColor).toBe(false);
    expect(drafted.color).toBe('#ABCDEF');
  });
});

describe('placeCapsulePanel', () => {
  const viewport = { width: 1000, height: 800 };
  const rect = { left: 20, right: 56, top: 100, bottom: 136, width: 36, height: 36 } as DOMRect;
  it('anchors right of a left dock, centered on the button and clamped to the top safe edge', () => {
    expect(placeCapsulePanel(rect, 'left', 300, 200, viewport, 60)).toEqual({ left: 68, top: 60 });
    expect(placeCapsulePanel({ ...rect, top: 400, bottom: 436 } as DOMRect, 'left', 300, 200, viewport, 60)).toEqual({ left: 68, top: 318 });
  });
  it('anchors left of a right dock', () => {
    const right = { ...rect, left: 940, right: 976 } as DOMRect;
    expect(placeCapsulePanel({ ...right, top: 400 } as DOMRect, 'right', 300, 200, viewport, 60).left).toBe(940 - 300 - 12);
  });
  it('anchors above a bottom-dock button, centered horizontally', () => {
    const bottom = { left: 500, right: 536, top: 740, bottom: 776, width: 36, height: 36 } as DOMRect;
    expect(placeCapsulePanel(bottom, 'bottom', 300, 200, viewport, 60)).toEqual({ left: 368, top: 528 });
  });
});

function ReportSelection({ strokes }: { strokes: Stroke[] }) {
  const { reportSelection } = useCanvasInteraction();
  useEffect(() => { reportSelection(targetId, strokes); }, [reportSelection, strokes]);
  return null;
}

describe('pen box host', () => {
  let mount: HTMLDivElement;
  let root: Root;
  const update = vi.fn();

  async function render(strokes: Stroke[] = []) {
    await act(async () => root.render(<CanvasInteractionProvider onOpenPdf={() => undefined}>
      <div className="ink-workspace" style={{ position: 'relative' }}>
        <div className="ink-canvas" data-testid="canvas" />
        <FloatingPenBox historyTarget={targetId} />
      </div>
      <ReportSelection strokes={strokes} />
    </CanvasInteractionProvider>));
  }

  const tap = (index: number) => act(async () => {
    mount.querySelector(`[data-wheel-slot="${index}"]`)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  const pressedSlots = () => Array.from(mount.querySelectorAll('[data-wheel-slot][aria-pressed="true"]'),
    (slot) => Number(slot.getAttribute('data-wheel-slot')));
  const panel = () => document.querySelector('[data-ink-pen-ui="wheel-detail"]')!;
  const clickLabel = (label: string) => act(async () => {
    const button = Array.from(panel().querySelectorAll('button')).find((control) => (control.getAttribute('aria-label') ?? control.textContent?.trim()) === label);
    expect(button).toBeDefined();
    button!.click();
  });

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    update.mockReset();
    // These preferences are already seeded. Background persistence must not hydrate older test preferences over them.
    useInkStore.setState({ ...useInkStore.getInitialState(), hydrated: true, updateSelectedStrokesBrush: update }, true);
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    await useInkStore.getState().flushPersistence();
    mount.remove();
    vi.unstubAllGlobals();
  });

  it('renders the radial wheel by default and switches to the capsule and back', async () => {
    await render();
    expect(mount.querySelector('[data-ink-pen-ui="wheel"]')).not.toBeNull();
    await act(async () => (mount.querySelector('[aria-label="更多工具与笔盒设置"]') as HTMLButtonElement).click());
    const toCapsule = Array.from(document.querySelectorAll('[role="menuitem"]')).find((item) => item.textContent?.includes('切换胶囊笔条'));
    await act(async () => (toCapsule as HTMLButtonElement).click());
    expect(useInkStore.getState().penBoxStyle).toBe('capsule');
    expect(mount.querySelector('[data-ink-pen-ui="capsule"]')).not.toBeNull();
    await act(async () => (mount.querySelector('[aria-label="切换为悬浮环形笔轮"]') as HTMLButtonElement).click());
    expect(useInkStore.getState().penBoxStyle).toBe('wheel');
  });

  it.each(['wheel', 'capsule'] as const)('highlights exactly the selected duplicate gel or tool slot in the %s', async (penBoxStyle) => {
    const state = useInkStore.getState();
    state.setWheelSlot(1, { kind: 'brush', brushId: 'gel' });
    state.setWheelSlot(6, { kind: 'tool', tool: 'eraser' });
    state.setPenBoxStyle(penBoxStyle);
    await render();
    expect(pressedSlots()).toEqual([0]);
    await tap(1);
    expect(useInkStore.getState().activeWheelSlotIndex).toBe(1);
    expect(pressedSlots()).toEqual([1]);
    await tap(4);
    expect(useInkStore.getState().activeTool).toBe('eraser');
    expect(pressedSlots()).toEqual([4]);
    await tap(6);
    expect(useInkStore.getState().activeWheelSlotIndex).toBe(6);
    expect(pressedSlots()).toEqual([6]);
  });

  it('assigns neon and exposes its recommended swatches and private pressure settings', async () => {
    const state = useInkStore.getState();
    state.setWheelSlot(1, { kind: 'brush', brushId: 'gel' });
    await render();
    await tap(0);
    await clickLabel('霓虹发光笔');
    expect(panel().querySelector('[role="group"][aria-label="霓虹色"]')?.children).toHaveLength(6);
    await clickLabel('霓虹色 #FF2A9D');
    await clickLabel('硬朗');
    expect(useInkStore.getState().wheelSlots?.[0]).toMatchObject({ preset: { kind: 'neon', color: '#FF2A9D', pressureGamma: 1.5 } });
    expect(useInkStore.getState().wheelSlots?.[1]).toMatchObject({ preset: { kind: 'gel', color: '#202124', pressureGamma: 1 } });
  });

  it('edits only the active shape and swaps in a laser with its own defaults', async () => {
    const state = useInkStore.getState();
    state.setWheelSlot(4, { kind: 'shape', shapeConfig: { ...DEFAULT_SHAPE_CONFIG, color: '#AD2020' } });
    state.setWheelSlot(5, { kind: 'shape', shapeConfig: { ...DEFAULT_SHAPE_CONFIG, color: '#2364B3' } });
    await render();
    await tap(4);
    await tap(4);
    expect(panel().querySelector('[aria-label="图形类型"]')?.children).toHaveLength(6);
    await clickLabel('圆角');
    await clickLabel('刷题遮挡（点击揭晓）');
    expect(useInkStore.getState().wheelSlots?.[4]).toMatchObject({ shapeConfig: { shapeKind: 'rounded-rect', maskReveal: true, fillMode: 'fill' } });
    await tap(5);
    expect(useInkStore.getState().shapeConfig).toMatchObject({ shapeKind: 'rect', fillMode: 'stroke', color: '#2364B3' });
    expect(pressedSlots()).toEqual([5]);
    await tap(5);
    await clickLabel('激光笔');
    expect(useInkStore.getState().activeTool).toBe('laser');
    expect(panel().querySelector<HTMLInputElement>('[aria-label="激光尺寸"]')?.value).toBe('6');
    expect(panel().querySelector<HTMLInputElement>('[aria-label="激光颜色"]')?.value).toBe('#ff2e4c');
  });

  it('Channel A: a pen wedge restyles the selection with the full preset and keeps it selected', async () => {
    const strokes = [stroke('a'), stroke('b')];
    await render(strokes);
    expect(mount.querySelector('[data-editing-selection="true"]')).not.toBeNull();
    expect(mount.textContent).toContain('正在编辑选区');
    const fountain = useInkStore.getState().brushSlots.find((slot) => slot.id === 'fountain')!;
    await act(async () => (mount.querySelector('[data-wheel-item="brush-fountain"]') as SVGGElement)
      .dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(targetId, ['a', 'b'], presetPatch(fountain));
    expect(useInkStore.getState().activeBrushPreset.id).toBe('gel');
    expect(mount.querySelector('[data-editing-selection="true"]')).not.toBeNull();
  });

  it('Channel B: a recent color patches only the color of selected strokes', async () => {
    useInkStore.setState({ penBoxStyle: 'capsule' });
    await render([stroke('a', { size: 2 }), stroke('b', { size: 7 })]);
    await act(async () => (mount.querySelector('.ink-pen-settings') as HTMLButtonElement).click());
    const panel = document.querySelector('[data-ink-pen-ui="capsule-popover"]')!;
    expect(panel.getAttribute('data-anchor-slot')).toBe('settings');
    const recent = useInkStore.getState().recentColors[1];
    await act(async () => (panel.querySelector(`[aria-label="墨水颜色 ${recent}"]`) as HTMLButtonElement).click());
    expect(update).toHaveBeenCalledWith(targetId, ['a', 'b'], { color: recent });
  });

  it('dismisses open panels on an outside pointerdown without swallowing it', async () => {
    await render();
    await act(async () => (mount.querySelector('[aria-label="更多工具与笔盒设置"]') as HTMLButtonElement).click());
    for (let i = 0; i < 20 && !document.querySelector('[data-ink-pen-ui="wheel-utility"]'); i += 1) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    }
    expect(document.querySelector('[data-ink-pen-ui="wheel-utility"]')).not.toBeNull();
    const canvas = mount.querySelector('[data-testid="canvas"]')!;
    const reached = vi.fn();
    canvas.addEventListener('pointerdown', reached);
    const event = new MouseEvent('pointerdown', { bubbles: true, cancelable: true });
    await act(async () => { canvas.dispatchEvent(event); });
    expect(reached).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(false);
    expect(document.querySelector('[data-ink-pen-ui="wheel-utility"]')).toBeNull();
  });

  it('keeps panels open for pointerdowns inside pen UI', async () => {
    await render();
    await act(async () => {
      mount.querySelector<HTMLButtonElement>('[aria-label="更多工具与笔盒设置"]')!.click();
      // Exercise the persistence flush that previously rehydrated capsule preferences and unmounted the wheel.
      await useInkStore.getState().flushPersistence();
    });
    const menu = document.querySelector<HTMLElement>('[data-ink-pen-ui="wheel-utility"]');
    expect(menu).not.toBeNull();
    await act(async () => {
      menu!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(document.querySelector('[data-ink-pen-ui="wheel-utility"]')).not.toBeNull();
  });
});
