// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { useLayoutEffect, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider, useCanvasInteraction, useCanvasTargetInteraction } from '../../canvas/canvasInteraction';
import { ROUTED_WHEEL_EVENT } from '../../canvas/wheelRouter';
import { useInkStore } from '../../store/useInkStore';
import type { BrushPreset, Stroke } from '../../types/ink';
import { ORBITAL_GEOMETRY as orbit, orbitalPoint, orbitalRibbon, orbitalSpectrum, RadialPenWheel } from '../RadialPenWheel';
import { PRISM_STOPS } from '../colorWheelPalette';
import wheelStyles from '../radialWheel.css?raw';
import popoverStyles from '../opticalColorPopover.css?raw';
import { presetPatch } from '../usePenBoxController';

const target = 'board:orbital';
const state = useInkStore.getState;
const strokes = () => state().strokesByTarget[target];
const undo = () => state().undoByTarget[target] ?? [];
const brush = () => state().activeBrushPreset;
const detail = '[data-ink-pen-ui="wheel-detail"]';
const lens = '[data-orbital-lens]';
const quick = '[data-orbital-quick-ink]';
const thickness = '[data-orbital-thickness-trigger]';
const eyedropper = '[data-orbital-eyedropper]';
const picker = '[data-ink-eyedropper]';
const labels = { size: '粗细', opacity: '不透明', smoothing: '平滑', prism: '棱镜色相滑轨' };
type Rail = keyof typeof labels;

function element(selector: string) {
  const match = document.querySelector<HTMLElement>(selector);
  expect(match, selector).not.toBeNull();
  return match!;
}

const all = (selector: string) => Array.from(document.querySelectorAll<HTMLElement>(selector));
const wheel = () => element('.rpw-root');
const stage = () => element('.rpw-stage');
const slot = (index: number) => element(`[data-wheel-slot="${index}"]`);
const primary = () => element('[data-orbital-primary]');
const slider = (rail: Rail) => element(`[data-orbital-slider][aria-label="${labels[rail]}"]`);
const historyButton = (kind: 'undo' | 'redo') => element(`[data-wheel-history="${kind}"]`);
const point = (item: HTMLElement) => ({ x: parseFloat(item.style.left), y: parseFloat(item.style.top) });

function stroke(id: string, patch: Partial<BrushPreset>): Stroke {
  return {
    id, targetId: target, layerId: 'tool:gel', brush: { ...brush(), ...patch },
    points: [0, 10].map((offset) => ({ x: offset, y: 0, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: offset })),
    bbox: { minX: 0, minY: 0, maxX: 10, maxY: 0 }, cluster_id: null, dirty: false, createdAt: 0, updatedAt: 0,
  };
}

function Selection() {
  const { reportSelection, selectionBrushDraft } = useCanvasInteraction();
  const other = useCanvasTargetInteraction('board:neighbor');
  const current = useInkStore((store) => store.strokesByTarget[target]);
  useLayoutEffect(() => reportSelection(target, current.slice(0, 2)), [current, reportSelection]);
  return <output data-draft="" data-neighbor={JSON.stringify(other.selectionBrushDraft)}>{JSON.stringify(selectionBrushDraft)}</output>;
}

function mount(panes?: ReactNode) {
  return render(<CanvasInteractionProvider onOpenPdf={vi.fn()}>
    <div className="ink-workspace" style={{ position: 'relative' }}>
      <canvas className="ink-canvas" width={800} height={600} />
      {panes}
      <RadialPenWheel historyTarget={target} />
    </div>
    {strokes() && <Selection />}
  </CanvasInteractionProvider>);
}

function selectPair() {
  const original = [
    stroke('first', { color: '#112233', size: 3, opacity: 0.8, smoothing: 0.1 }),
    stroke('second', { color: '#445566', size: 4, opacity: 0.6, smoothing: 0.2 }),
    stroke('unselected', {}),
  ];
  useInkStore.setState({ strokesByTarget: { [target]: structuredClone(original) } });
  mount();
  expect(wheel().dataset.editingSelection).toBe('true');
  return original;
}

function draft(): Partial<BrushPreset> | null {
  const output = element('[data-draft]');
  expect(output.dataset.neighbor).toBe('null');
  const current = JSON.parse(output.textContent!);
  if (!current) return null;
  expect(current.targetId).toBe(target);
  return current.patch;
}

function expectOneEdit(original: Stroke[], patch: Partial<BrushPreset>) {
  expect(draft()).toBeNull();
  expect(strokes().map((item) => item.brush)).toEqual(original.map((item, index) =>
    index < 2 ? { ...item.brush, ...patch } : item.brush));
  expect(strokes()[2]).toEqual(original[2]);
  expect(undo()).toHaveLength(1);
  const edited = strokes();
  fireEvent.click(historyButton('undo'));
  expect(strokes()).toEqual(original);
  expect(undo()).toHaveLength(0);
  fireEvent.click(historyButton('redo'));
  expect(strokes()).toEqual(edited);
}

function railGesture(rail: Rail) {
  const control = slider(rail);
  const size = parseFloat(stage().style.width);
  const rect = new DOMRect(137, 83, size, size);
  const scale = state().themeSettings.uiScale / 100;
  const mirrored = stage().style.left !== '';
  vi.spyOn(stage(), 'getBoundingClientRect').mockReturnValue(rect);
  const capture = vi.fn();
  Object.assign(control, { setPointerCapture: capture, releasePointerCapture: vi.fn(), hasPointerCapture: () => true });
  function send(type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel' | 'lostpointercapture', angle: number, pointerId = 7) {
    const offset = orbitalPoint(orbit[rail], angle, mirrored);
    const clientX = (mirrored ? rect.left + 48 * scale : rect.right - 48 * scale) + offset.x * scale;
    const clientY = rect.bottom - 48 * scale + offset.y * scale;
    fireEvent(control, new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: 'pen', pointerId,
      clientX, clientY, button: type === 'pointermove' ? -1 : 0, buttons: type === 'pointerup' ? 0 : 1 }));
  }
  return { send, capture };
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  const initial = useInkStore.getInitialState();
  useInkStore.setState({ ...initial, themeSettings: { ...initial.themeSettings, uiScale: 100 } }, true);
});

afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  await state().flushPersistence();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('orbital wheel geometry', () => {
  it('retains optical surfaces during writing and lets ink through every gap', () => {
    for (const styles of [wheelStyles, popoverStyles]) {
      expect(styles).not.toMatch(/backdrop-filter\s*:\s*none|\.lg-refract-backdrop[^{}]*\{[^}]*(?:display:\s*none|visibility:\s*hidden|opacity:\s*0\b)/i);
      for (const rule of styles.matchAll(/[^{}]*(?:is-writing|data-ink-lock|is-dragging|is-scrolling|is-syncing)[^{}]*\{([^}]*)\}/g)) {
        expect(rule[1]).not.toMatch(/opacity|background|filter|visibility|display/);
      }
    }
    expect(wheelStyles).toMatch(/\.rpw-root\s*\{[^}]*pointer-events:\s*none/);
    expect(wheelStyles).toMatch(/\.rpw-root\.is-writing \*\s*\{[^}]*pointer-events:\s*none/);
    expect(wheelStyles).toMatch(/-webkit-backdrop-filter:\s*blur\(var\(--orb-blur\)\)\s+saturate\(var\(--orb-sat\)\);\s*backdrop-filter:\s*blur\(var\(--orb-blur\)\)\s+saturate\(var\(--orb-sat\)\);/);
  });

  it.each([false, true])('aligns the sRGB filament with every spectrum stop, mirrored=%s', (mirrored) => {
    const gradient = orbitalSpectrum(mirrored);
    expect(gradient).toContain(`at ${mirrored ? 48 : 368}px 368px in srgb`);
    const stops = mirrored ? [...PRISM_STOPS].reverse() : PRISM_STOPS;
    expect(gradient).toContain(stops.map(({ hex, angle }) => `${hex} ${mirrored ? 90 - angle : 270 + angle}deg`).join(', '));
    expect(orbitalRibbon(344, 4.5, 5, 85, mirrored)).toContain('A346.25 346.25');
    expect(orbitalRibbon(344, 4.5, 5, 85, mirrored)).toContain('A341.75 341.75');
  });

  it('uses recent inks in preference order and commits a quick selection edit once', () => {
    useInkStore.setState({ recentColors: ['#112233', '#abc', '#aabbcc', '#7689AB'] });
    const original = selectPair();
    const inks = all(quick);
    expect(inks.map((item) => item.dataset.orbitalQuickInk)).toEqual(['#112233', '#AABBCC', '#7689AB']);
    fireEvent.click(inks[1]);
    expectOneEdit(original, { color: '#AABBCC' });
  });

  it.each(['size', 'opacity', 'smoothing', 'prism'] as const)('steps %s in both keyboard directions', (rail) => {
    mount();
    fireEvent.click(primary());
    const track = slider(rail);
    const value = () => Number(track.getAttribute('aria-valuenow'));
    fireEvent.keyDown(track, { key: 'Home' });
    const minimum = value();
    for (const key of ['ArrowRight', 'ArrowUp']) {
      fireEvent.keyDown(track, { key });
      expect(value()).toBeGreaterThan(minimum);
      fireEvent.keyDown(track, { key: key === 'ArrowRight' ? 'ArrowLeft' : 'ArrowDown' });
      expect(value()).toBeCloseTo(minimum);
    }
  });

  it.each([7, 8])('preserves all %i configured slots with non-overlapping hit targets', (count) => {
    const wheelSlots = state().wheelSlots.slice(0, count);
    useInkStore.setState({ wheelSlots, wheelPosition: { x: 150, y: 150 } });
    mount();
    expect(stage().style.right).toBe('0px');
    const tools = all('[data-wheel-slot]');
    expect(tools).toHaveLength(count);
    expect(tools.map((item) => item.dataset.slotId)).toEqual(wheelSlots.map((item) => item.slotId));
    for (const [index, item] of tools.entries()) {
      const center = point(item);
      const width = parseFloat(item.style.width);
      expect(width).toBeGreaterThanOrEqual(40);
      for (const other of tools.slice(index + 1)) {
        const next = point(other);
        expect(Math.hypot(next.x - center.x, next.y - center.y)).toBeGreaterThan((width + parseFloat(other.style.width)) / 2);
      }
    }
  });

  it('mirrors the whole plane and uses the scaled left corner for slider input', () => {
    useInkStore.setState({ themeSettings: { ...state().themeSettings, uiScale: 120 } });
    mount();
    fireEvent.click(primary());
    const positions = () => [primary(), historyButton('undo'), historyButton('redo'), ...all('[data-wheel-slot]'), ...all(lens), element(eyedropper)].map(point);
    const right = positions();
    expect(point(primary())).toEqual({ x: 368, y: 368 });
    expect(element('.rpw-controls').style.left).toBe('24px');
    fireEvent.click(element('[data-orbital-mirror]'));
    expect(state().workspaceSettings.handedness).toBe('left');
    expect(stage().style.left).toBe('0px');
    expect(stage().style.right).toBe('');
    expect(element('.rpw-controls').style.right).toBe('24px');
    const left = positions();
    expect(left).toHaveLength(right.length);
    left.forEach(({ x, y }, index) => {
      expect(x).toBeCloseTo(416 - right[index].x);
      expect(y).toBeCloseTo(right[index].y);
    });
    const { send } = railGesture('opacity');
    send('pointerdown', 41);
    expect(brush().opacity).toBe(0.5);
    send('pointerup', 14);
    expect(brush().opacity).toBe(1);
  });

  it('avoids both bottom panes, ignores offscreen panes and refits after a resize', () => {
    mount(<><aside id="workspace-explorer" /><div className="video-workspace" /><div className="video-controls" /></>);
    const bounds = vi.spyOn(element('.ink-workspace'), 'getBoundingClientRect').mockReturnValue(new DOMRect(80, 60, 1200, 800));
    vi.spyOn(element('#workspace-explorer'), 'getBoundingClientRect').mockReturnValue(new DOMRect(80, 60, 230, 800));
    vi.spyOn(element('.video-workspace'), 'getBoundingClientRect').mockReturnValue(new DOMRect(980, 400, 300, 460));
    const controls = vi.spyOn(element('.video-controls'), 'getBoundingClientRect').mockReturnValue(new DOMRect(880, 60, 400, 30));
    fireEvent(window, new Event('resize'));
    expect(stage().style.right).toBe('300px');
    expect(element('.rpw-controls').style.left).toBe('254px');
    fireEvent.click(primary());
    expect(stage().style.width).toBe('416px');
    controls.mockReturnValue(new DOMRect(880, 800, 400, 60));
    fireEvent.transitionEnd(element('.video-controls'));
    expect(stage().style.right).toBe('400px');
    fireEvent.click(element('[data-orbital-mirror]'));
    expect(stage().style.left).toBe('230px');
    expect(element('.rpw-controls').style.right).toBe('424px');
    bounds.mockReturnValue(new DOMRect(80, 60, 570, 720));
    fireEvent(window, new Event('resize'));
    expect(element('.rpw-controls').style.right).toBe('24px');
    expect(parseFloat(stage().style.width)).toBeGreaterThan(250);
    expect(parseFloat(stage().style.width)).toBeLessThanOrEqual(570 - 230 - 40);
    expect(element('.rpw-controls').dataset.narrow).toBe('true');
    expect(state().wheelPosition).toBeNull();
  });

  it('tracks panes mounted and removed after the wheel', async () => {
    mount();
    const workspace = element('.ink-workspace');
    vi.spyOn(workspace, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1200, 800));
    const pane = document.createElement('div');
    pane.className = 'video-workspace';
    pane.getBoundingClientRect = () => new DOMRect(950, 200, 250, 600);
    await act(async () => { workspace.append(pane); });
    expect(stage().style.right).toBe('250px');
    await act(async () => { pane.remove(); });
    expect(stage().style.right).toBe('0px');
  });

  it('uses a single polar origin and reflects only the horizontal offset', () => {
    expect(orbit).toMatchObject({ primary: 0, history: 76, quick: 156, size: 184, opacity: 159, smoothing: 134,
      tools: 235, lenses: 297, prism: 344 });
    for (const angle of [0, 20, 45, 68, 90]) {
      const offset = orbitalPoint(orbit.tools, angle);
      expect(Math.hypot(offset.x, offset.y)).toBeCloseTo(235);
      expect(Math.atan2(-offset.y, -offset.x) * 180 / Math.PI).toBeCloseTo(angle);
      expect(orbitalPoint(orbit.tools, angle, true)).toEqual({ x: -offset.x, y: offset.y });
    }
  });

  it.each([100, 110, 120] as const)('keeps tools and history fixed across expansion at %i%%', (uiScale) => {
    useInkStore.setState({ themeSettings: { ...state().themeSettings, uiScale } });
    mount();
    const size = (base: number) => `${Math.round(base * uiScale / 100)}px`;
    expect(stage().style.width).toBe(size(316));
    expect(stage().style.height).toBe(size(316));
    expect(stage().style.bottom).toBe('0px');
    expect(all(lens)).toHaveLength(0);
    expect(all('[data-orbital-slider]')).toHaveLength(0);
    const center = point(primary());
    const mirrored = center.x === 48;
    expect(center).toEqual({ x: mirrored ? 48 : 368, y: 368 });
    expect(stage().style[mirrored ? 'left' : 'right']).toBe('0px');
    const fixed = () => [primary(), historyButton('undo'), historyButton('redo'), ...all('[data-wheel-slot]')].map(point);
    const daily = fixed();
    const checkOrbit = (item: HTMLElement, radius: number) => {
      const { x, y } = point(item);
      expect(Math.hypot(x - center.x, y - center.y)).toBeCloseTo(radius);
      expect(y).toBeLessThan(center.y);
      expect(mirrored ? x > center.x : x < center.x).toBe(true);
    };
    for (const kind of ['undo', 'redo'] as const) checkOrbit(historyButton(kind), orbit.history);
    expect(point(historyButton('undo')).y).toBeLessThan(point(historyButton('redo')).y);
    for (const [action, angle] of [['undo', 71], ['redo', 17]] as const) {
      const offset = orbitalPoint(orbit.history, angle, mirrored);
      expect(point(historyButton(action))).toEqual({ x: center.x + offset.x, y: center.y + offset.y });
    }
    expect(all('[data-wheel-slot]')).toHaveLength(state().wheelSlots.length);
    for (const item of all('[data-wheel-slot]')) checkOrbit(item, orbit.tools);
    expect(all(quick)).toHaveLength(3);
    for (const item of [...all(quick), element(thickness)]) checkOrbit(item, orbit.quick);
    fireEvent.click(primary());
    expect(stage().style.width).toBe(size(416));
    expect(stage().style.height).toBe(size(416));
    expect(fixed()).toEqual(daily);
    expect(all(quick)).toHaveLength(0);
    expect(all(lens)).toHaveLength(8);
    for (const item of [...all(lens), element(eyedropper)]) checkOrbit(item, orbit.lenses);
    checkOrbit(element('.orb-loupe'), orbit.prism);
    expect(all('[data-orbital-slider]').map((item) => item.getAttribute('aria-label')).sort()).toEqual(Object.values(labels).sort());
    fireEvent.click(primary());
    expect(fixed()).toEqual(daily);
    expect(stage().style.width).toBe(size(316));
  });
});

describe('orbital selection editing', () => {
  it('stamps the entire preset on the selected strokes in one history step', () => {
    const original = selectPair();
    const preset = state().brushSlots.find((item) => item.kind === 'fountain')!;
    fireEvent.click(element('[data-wheel-item="brush-fountain"]'));
    expectOneEdit(original, presetPatch(preset));
  });

  it('applies a lens color without changing brush settings or unselected strokes', () => {
    const original = selectPair();
    const previous = brush();
    fireEvent.click(primary());
    const swatch = element(lens);
    fireEvent.click(swatch);
    expect(brush()).toEqual(previous);
    expectOneEdit(original, { color: swatch.dataset.orbitalLens });
  });

  it.each(['size', 'opacity', 'smoothing', 'prism'] as const)('previews %s live and commits once on release', (rail) => {
    const original = selectPair();
    const previous = brush();
    fireEvent.click(primary());
    const { send, capture } = railGesture(rail);
    const channel = rail === 'prism' ? 'color' : rail;
    send('pointerdown', 25);
    expect(capture).toHaveBeenCalledWith(7);
    const first = draft();
    expect(first).toHaveProperty(channel);
    send('pointermove', 40, 8);
    send('pointerup', 40, 8);
    expect(draft()).toEqual(first);
    send('pointermove', 64);
    const live = draft()!;
    expect(Object.keys(live)).toEqual([channel]);
    expect(live[channel]).not.toBe(first![channel]);
    expect(strokes()).toEqual(original);
    expect(undo()).toHaveLength(0);
    send('pointerup', 64);
    expect(brush()).toEqual(previous);
    expectOneEdit(original, live);
  });

  it('batches native and routed scroll previews until 350 ms after the last event', () => {
    vi.useFakeTimers();
    const original = selectPair();
    fireEvent.click(primary());
    const leaked = vi.fn();
    element('.ink-workspace').addEventListener('wheel', leaked);
    element('.ink-workspace').addEventListener(ROUTED_WHEEL_EVENT, leaked);
    expect(fireEvent.wheel(slider('size'), { deltaY: -100 })).toBe(false);
    act(() => { vi.advanceTimersByTime(100); });
    const routed = new CustomEvent(ROUTED_WHEEL_EVENT, { bubbles: true, cancelable: true, detail: { deltaY: 100, deltaMode: 0 } });
    fireEvent(slider('opacity'), routed);
    expect(routed.defaultPrevented).toBe(true);
    expect(leaked).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(349); });
    expect(strokes()).toEqual(original);
    expect(undo()).toHaveLength(0);
    const patch = draft()!;
    expect(patch.size).toBeGreaterThan(3);
    expect(patch.opacity).toBeLessThan(0.8);
    act(() => { vi.advanceTimersByTime(1); });
    expectOneEdit(original, patch);
  });

  it.each(['pointercancel', 'lostpointercapture'] as const)('discards a selection draft after %s', (event) => {
    const original = selectPair();
    fireEvent.click(primary());
    const { send } = railGesture('size');
    send('pointerdown', 20);
    send('pointermove', 60);
    expect(draft()?.size).toBeDefined();
    send(event, 60);
    send('pointerup', 60);
    expect(draft()).toBeNull();
    expect(strokes()).toEqual(original);
    expect(undo()).toHaveLength(0);
  });
});

describe('tool and color gestures', () => {
  it('opens active slot details, preserves the selected tool across collapse and leaves canvas context menus alone', () => {
    mount();
    fireEvent.click(slot(0));
    expect(element(detail).dataset.slotIndex).toBe('0');
    expect(element(`${detail} input[aria-label="画笔名称"]`)).toBeInstanceOf(HTMLInputElement);
    fireEvent.click(slot(0));
    expect(document.querySelector(detail)).toBeNull();
    fireEvent.click(slot(1));
    fireEvent.click(primary());
    fireEvent.click(element('.rpw-collapse'));
    expect(stage().style.width).toBe('96px');
    expect(all('[data-wheel-slot], [data-orbital-lens], .rpw-controls')).toHaveLength(0);
    expect(fireEvent.contextMenu(element('.ink-canvas'))).toBe(true);
    fireEvent.click(element('.rpw-compact-orb'));
    expect(stage().style.width).toBe('316px');
    expect(slot(1).getAttribute('aria-pressed')).toBe('true');
    expect(state().wheelPosition).toBeNull();
  });

  it('accumulates small wheel deltas only within a burst, and never bubbles to canvas zoom', () => {
    vi.useFakeTimers();
    mount();
    const leaked = vi.fn();
    element('.ink-workspace').addEventListener('wheel', leaked);
    const scroll = () => fireEvent.wheel(slot(0), { deltaY: 18 });
    expect(scroll()).toBe(false);
    act(() => { vi.advanceTimersByTime(351); });
    scroll();
    expect(state().activeWheelSlotIndex).toBe(0);
    scroll();
    expect(state().activeWheelSlotIndex).toBe(1);
    fireEvent.wheel(primary(), { deltaY: -100 });
    expect(primary().getAttribute('aria-expanded')).toBe('true');
    expect(leaked).not.toHaveBeenCalled();
  });

  it('limits eraser edits to size and disables the primary lens for lasso', () => {
    mount();
    fireEvent.click(slot(4));
    expect(state().activeTool).toBe('eraser');
    fireEvent.click(primary());
    expect(slider('size').getAttribute('aria-disabled')).toBe('false');
    for (const rail of ['opacity', 'smoothing', 'prism'] as const) expect(slider(rail).getAttribute('aria-disabled')).toBe('true');
    for (const item of [...all(lens), element(eyedropper)]) expect(item.hasAttribute('disabled')).toBe(true);
    fireEvent.keyDown(slider('size'), { key: 'End' });
    expect(brush().size).toBe(64);
    fireEvent.click(slot(5));
    expect(state().activeTool).toBe('select-lasso');
    expect(primary().hasAttribute('disabled')).toBe(true);
    expect(all(lens)).toHaveLength(0);
  });

  it.each(['mouse', 'pen', 'touch'])('activates a slot on a short %s tap', (pointerType) => {
    vi.useFakeTimers();
    mount();
    const tool = slot(1);
    fireEvent.pointerDown(tool, { pointerType, pointerId: 1, button: 0 });
    act(() => { vi.advanceTimersByTime(120); });
    fireEvent.pointerUp(tool, { pointerType, pointerId: 1 });
    fireEvent.click(tool, { detail: 1 });
    act(() => { vi.advanceTimersByTime(500); });
    expect(state().activeWheelSlotIndex).toBe(1);
    expect(tool.getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelector(detail)).toBeNull();
  });

  it('configures an inactive slot after a hold and suppresses the synthetic click', () => {
    vi.useFakeTimers();
    mount();
    const tool = slot(1);
    fireEvent.pointerDown(tool, { pointerType: 'touch', pointerId: 1 });
    act(() => { vi.advanceTimersByTime(419); });
    expect(document.querySelector(detail)).toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    expect(element(detail).dataset.slotIndex).toBe('1');
    fireEvent.pointerUp(tool, { pointerType: 'touch', pointerId: 1 });
    fireEvent.click(tool, { detail: 1 });
    expect(state().activeWheelSlotIndex).toBe(0);
    expect(element(detail).dataset.slotIndex).toBe('1');
  });

  it('cancels an interrupted hold and lets a context menu edit just the requested slot', () => {
    vi.useFakeTimers();
    mount();
    const before = state().wheelSlots;
    fireEvent.pointerDown(slot(1), { pointerType: 'pen' });
    fireEvent.pointerCancel(slot(1));
    act(() => { vi.advanceTimersByTime(500); });
    expect(document.querySelector(detail)).toBeNull();
    expect(fireEvent.contextMenu(slot(5))).toBe(false);
    expect(element(detail).dataset.slotIndex).toBe('5');
    expect(state().activeWheelSlotIndex).toBe(0);
    fireEvent.click(element(`${detail} [aria-label="框选"]`));
    const expected = [...before];
    expected[5] = { slotId: before[5].slotId, kind: 'tool', tool: 'select-rect' };
    expect(state().wheelSlots).toEqual(expected);
    expect(state().activeWheelSlotIndex).toBe(5);
    expect(state().activeTool).toBe('select-rect');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(document.querySelector(detail)).toBeNull();
  });

  it('applies a quick ink, opens from thickness, and keeps a stable lens ramp while choosing tones', () => {
    mount();
    const ink = all(quick).find((item) => item.dataset.orbitalQuickInk !== brush().color)!;
    fireEvent.click(ink);
    expect(brush().color).toBe(ink.dataset.orbitalQuickInk);
    expect(all(lens)).toHaveLength(0);
    fireEvent.click(element(thickness));
    const colors = () => all(lens).map((item) => item.dataset.orbitalLens);
    const ramp = colors();
    expect(new Set(ramp).size).toBe(8);
    fireEvent.click(all(lens)[2]);
    expect(brush().color).toBe(ramp[2]);
    expect(all(lens)[2].getAttribute('aria-pressed')).toBe('true');
    expect(colors()).toEqual(ramp);
    const gesture = railGesture('prism');
    gesture.send('pointerdown', 28);
    gesture.send('pointermove', 46);
    expect(colors()).not.toEqual(ramp);
    expect(brush().color).toBe(slider('prism').getAttribute('aria-valuetext'));
    gesture.send('pointerup', 46);
    expect(undo()).toHaveLength(0);
  });

  it('updates the live brush on drag, clamps beyond the arc and accepts keyboard steps', () => {
    mount();
    fireEvent.click(primary());
    const { send } = railGesture('size');
    send('pointerdown', 80);
    expect(brush().size).toBe(0.5);
    send('pointermove', 41);
    expect(brush().size).toBe(2.6);
    send('pointerup', 5);
    expect(brush().size).toBe(20);
    fireEvent.keyDown(slider('opacity'), { key: 'Home' });
    expect(brush().opacity).toBe(0);
    fireEvent.keyDown(slider('opacity'), { key: 'ArrowUp' });
    expect(brush().opacity).toBe(0.01);
    fireEvent.keyDown(slider('smoothing'), { key: 'End' });
    expect(brush().smoothing).toBe(1);
    expect(undo()).toHaveLength(0);
  });

  it('dismisses during capture without swallowing the first pen contact on the canvas', () => {
    mount();
    fireEvent.click(primary());
    expect(all(lens)).toHaveLength(8);
    const canvas = element('.ink-canvas');
    const reached = vi.fn((event: Event) => event.stopPropagation());
    canvas.addEventListener('pointerdown', reached);
    expect(fireEvent.pointerDown(canvas, { pointerType: 'pen', buttons: 1 })).toBe(true);
    expect(reached).toHaveBeenCalledTimes(1);
    expect(all(lens)).toHaveLength(0);
  });
});

describe('orbital eyedropper', () => {
  it('previews the canvas pixel under a finger and commits the release pixel to the selection', () => {
    vi.useFakeTimers();
    const original = selectPair();
    const canvas = element('.ink-canvas');
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 30, 400, 300));
    fireEvent.click(primary());
    fireEvent.click(element(eyedropper));
    const layer = element(picker);
    const loupe = layer.querySelector('canvas')!;
    expect([loupe.width, loupe.height]).toEqual([11, 11]);
    const drawImage = vi.fn();
    const getImageData = (_left: number, _top: number, width: number, height: number) => {
      const data = new Uint8ClampedArray(width * height * 4);
      if (width === 1) data.set([drawImage.mock.lastCall?.[1] ?? 0, 34, 51, 255]);
      return { data };
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage, getImageData,
      fillRect: vi.fn() } as unknown as CanvasRenderingContext2D);
    const capture = vi.fn();
    Object.assign(layer, { setPointerCapture: capture });
    const touch = { pointerType: 'touch', pointerId: 5, clientY: 80 };
    fireEvent.pointerDown(layer, { ...touch, clientX: 30 });
    expect(capture).toHaveBeenCalledWith(5);
    fireEvent.pointerMove(layer, { ...touch, clientX: 40 });
    act(() => { vi.advanceTimersToNextFrame(); });
    expect(drawImage).toHaveBeenCalledWith(canvas, 29, 89, 22, 22, 0, 0, 11, 11);
    expect(element('.ink-loupe-hex').textContent).toBe('#282233');
    expect(strokes()).toEqual(original);
    expect(undo()).toHaveLength(0);
    fireEvent.pointerUp(layer, { ...touch, clientX: 60 });
    expect(drawImage).toHaveBeenLastCalledWith(canvas, 80, 100, 1, 1, 0, 0, 1, 1);
    expect(document.querySelector(picker)).toBeNull();
    expectOneEdit(original, { color: '#502233' });
  });

  it('lets Escape cancel sampling without recoloring the active brush', () => {
    mount();
    const previous = brush();
    fireEvent.click(primary());
    fireEvent.click(element(eyedropper));
    expect(element(picker)).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(document.querySelector(picker)).toBeNull();
    expect(brush()).toEqual(previous);
  });
});
