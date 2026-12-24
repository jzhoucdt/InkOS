// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { useLayoutEffect, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider, useCanvasInteraction, useCanvasTargetInteraction } from '../../canvas/canvasInteraction';
import { ROUTED_WHEEL_EVENT } from '../../canvas/wheelRouter';
import { useInkStore } from '../../store/useInkStore';
import type { BrushPreset, ShapeToolConfig, Stroke } from '../../types/ink';
import { ORBITAL_GEOMETRY as orbit, orbitalPoint, orbitalRibbon, orbitalSpectrum, projectOrbitalAngle, RadialPenWheel } from '../RadialPenWheel';
import { MONOCHROME_LENS_RAMP, PRISM_STOPS } from '../colorWheelPalette';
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
const monochrome = '[data-orbital-monochrome]';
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

function expectLayer(layer: HTMLElement, open: boolean) {
  expect(layer.dataset.open).toBe(String(open));
  expect(layer.getAttribute('aria-hidden')).toBe(String(!open));
  expect(layer.hasAttribute('inert')).toBe(!open);
}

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
  expectLayer(element('.orb-expanded'), true);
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

function orbitalClientPoint(rect: DOMRect, scale: number, mirrored: boolean, radius: number, angle: number) {
  const offset = orbitalPoint(radius, angle, mirrored);
  return {
    clientX: (mirrored ? rect.left + orbit.originOffset * scale : rect.right - orbit.originOffset * scale) + offset.x * scale,
    clientY: rect.bottom - orbit.originOffset * scale + offset.y * scale,
  };
}

function railGesture(rail: Rail, supportsCapture = true) {
  const control = slider(rail);
  const track = control.closest<HTMLElement>('.orb-track')!;
  expect(track).toBeInstanceOf(HTMLDivElement);
  const size = parseFloat(stage().style.width);
  const rect = new DOMRect(137, 83, size, size);
  const scale = state().themeSettings.uiScale / 100;
  const mirrored = stage().style.left !== '';
  vi.spyOn(stage(), 'getBoundingClientRect').mockReturnValue(rect);
  const captured = new Set<number>();
  const capture = vi.fn((pointerId: number) => { captured.add(pointerId); });
  const release = vi.fn((pointerId: number) => { captured.delete(pointerId); });
  const captureOnPath = vi.fn();
  Object.assign(control, { setPointerCapture: captureOnPath });
  if (supportsCapture) Object.assign(track, {
    setPointerCapture: capture,
    releasePointerCapture: release,
    hasPointerCapture: (pointerId: number) => captured.has(pointerId),
  });
  function send(type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel' | 'lostpointercapture',
    angle: number, pointerId = 7, outwardOffset = 0) {
    const coordinates = orbitalClientPoint(rect, scale, mirrored, orbit[rail] + outwardOffset / scale, angle);
    const target = type === 'pointerdown' ? control : track;
    if (type === 'lostpointercapture') captured.delete(pointerId);
    fireEvent(target, new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: 'pen', pointerId,
      ...coordinates, button: type === 'pointermove' ? -1 : 0, buttons: type === 'pointerup' ? 0 : 1 }));
  }
  return { send, track, capture, release, captureOnPath };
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
  it('shares one clipped backdrop across the active ribbons and excludes the closed plane', () => {
    mount();
    const backdrop = element('.orb-plane > .orb-ribbon-backdrop');
    const clip = () => backdrop.style.getPropertyValue('--orb-ribbons-clip');
    const tools = orbitalRibbon(orbit.tools, 58, 5, 85);
    const quick = orbitalRibbon(orbit.quick, 64, 12, 78);
    expect(clip()).toBe(`path("${tools} ${quick}")`);
    fireEvent.click(primary());
    expect(all('.orb-ribbon-backdrop')).toEqual([backdrop]);
    const paddedTools = orbitalRibbon(orbit.tools, 58, 5, 85, false, 6);
    expect(clip()).toBe(`path("${paddedTools} ${orbitalRibbon(orbit.prism, 10.5, 5, 85, false, 6)}")`);
    const island = element('.orb-island');
    const transition = (type: string) => fireEvent(island, Object.assign(new Event(type, { bubbles: true }), { propertyName: 'transform' }));
    transition('transitionrun');
    expect(island.hasAttribute('data-moving')).toBe(true);
    expect(backdrop.style.getPropertyValue('--orb-base-clip')).toBe(`path("${paddedTools}")`);
    transition('transitioncancel');
    expect(island.hasAttribute('data-moving')).toBe(false);
    expect(wheelStyles).toMatch(/\[data-open="false"\] \*\s*\{[^}]*backdrop-filter:\s*initial/);
    expect(wheelStyles).not.toMatch(/\.rpw-root \.orb-ribbon\s*\{[^}]*backdrop-filter/);
  });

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

  it.each([false, true])('projects off-orbit coordinates across the atan2 seam, mirrored=%s', (mirrored) => {
    const rect = new DOMRect(137, 83, 500, 500);
    const scale = 1.2;
    for (const [radius, start, end] of [[orbit.prism, 5, 85], [orbit.size, 14, 68]] as const) {
      const project = (angle: number) => {
        const { clientX, clientY } = orbitalClientPoint(rect, scale, mirrored, radius + 200 / scale, angle);
        return projectOrbitalAngle(clientX, clientY, rect, scale, mirrored, start, end);
      };
      expect(project((start + end) / 2)).toBeCloseTo((start + end) / 2);
      expect(project(start - 8)).toBe(start);
      for (const angle of [end + 8, 179.9, -179.9, -160]) expect(project(angle)).toBe(end);
    }
  });

  it('keeps 24 px transparent hit strokes around all four thin rails', () => {
    mount();
    fireEvent.click(primary());
    const hitStrokes = all('.orb-rail-hit');
    expect(hitStrokes).toHaveLength(4);
    expect(hitStrokes.map((path) => Number(path.dataset.radius))).toEqual([184, 159, 134, 344]);
    for (const rail of ['size', 'opacity', 'smoothing'] as const) {
      const strokes = slider(rail).parentElement!.querySelectorAll('path[stroke-width="3"]');
      expect(strokes).toHaveLength(2);
    }
    expect(wheelStyles).toMatch(/\.orb-rail-hit\s*\{[^}]*stroke:\s*transparent;[^}]*stroke-width:\s*24px/);
  });

  it('uses recent inks in preference order and commits a quick selection edit once', () => {
    useInkStore.setState({ recentColors: ['#112233', '#abc', '#aabbcc', '#7689AB'] });
    const original = selectPair();
    fireEvent.click(primary());
    expectLayer(element('.orb-island'), true);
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
    const positions = () => [primary(), historyButton('undo'), historyButton('redo'), ...all('[data-wheel-slot]'),
      ...all(lens), element(monochrome), element(eyedropper)].map(point);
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
    expect(stage().style.width).toBe(size(416));
    expect(stage().style.height).toBe(size(416));
    expect(stage().style.bottom).toBe('0px');
    const island = element('.orb-island');
    const expanded = element('.orb-expanded');
    expectLayer(island, true);
    expectLayer(expanded, false);
    expect(all(lens)).toHaveLength(8);
    expect(all('[data-orbital-slider]')).toHaveLength(4);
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
    expect(element('.orb-island')).toBe(island);
    expect(element('.orb-expanded')).toBe(expanded);
    expectLayer(island, false);
    expectLayer(expanded, true);
    expect(all(quick)).toHaveLength(3);
    expect(all(lens)).toHaveLength(8);
    const swatches = [...all(lens), element(monochrome), element(eyedropper)];
    swatches.forEach((item, index) => {
      checkOrbit(item, orbit.lenses);
      const angle = index < 8 ? 84.5 - index * 9 : index === 8 ? 13 : 5.5;
      const offset = orbitalPoint(orbit.lenses, angle, mirrored);
      expect(point(item)).toEqual({ x: center.x + offset.x, y: center.y + offset.y });
    });
    expect(swatches.map((item) => item.style.getPropertyValue('--orb-stagger'))).toEqual(swatches.map((_, index) => String(index)));
    checkOrbit(element('.orb-loupe'), orbit.prism);
    expect(all('[data-orbital-slider]').map((item) => item.getAttribute('aria-label')).sort()).toEqual(Object.values(labels).sort());
    fireEvent.click(primary());
    expect(fixed()).toEqual(daily);
    expect(stage().style.width).toBe(size(416));
    expect(element('.orb-island')).toBe(island);
    expect(element('.orb-expanded')).toBe(expanded);
    expectLayer(island, true);
    expectLayer(expanded, false);
  });

  it('uses transform and opacity for the orbital reveal, with stagger only on entry and reduced-motion support', () => {
    expect(wheelStyles).toMatch(/transition:\s*[^;{}]*transform[^;{}]*opacity|transition:\s*[^;{}]*opacity[^;{}]*transform/);
    expect(wheelStyles).toMatch(/cubic-bezier\(\s*0?\.22,\s*1,\s*0?\.36,\s*1\s*\)/);
    expect(wheelStyles).toMatch(/transition-delay:\s*calc\(var\(--orb-stagger\)\s*\*\s*15ms\)/);
    expect(wheelStyles).toMatch(/transition-delay:\s*0ms/);
    expect(wheelStyles).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/);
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
    const swatch = element(lens);
    fireEvent.click(swatch);
    expect(brush()).toEqual(previous);
    expectOneEdit(original, { color: swatch.dataset.orbitalLens });
  });

  it.each(['size', 'opacity', 'smoothing', 'prism'] as const)('previews %s live and commits once on release', (rail) => {
    const original = selectPair();
    const previous = brush();
    const { send, track, capture, release, captureOnPath } = railGesture(rail);
    const channel = rail === 'prism' ? 'color' : rail;
    send('pointerdown', 25);
    expect(capture).toHaveBeenCalledWith(7);
    expect(captureOnPath).not.toHaveBeenCalled();
    const first = draft();
    expect(first).toHaveProperty(channel);
    send('pointermove', 40, 8);
    send('pointerup', 40, 8);
    expect(draft()).toEqual(first);
    send('pointermove', 64, 7, 200);
    expect(slider(rail).closest('.orb-track')).toBe(track);
    const live = draft()!;
    expect(Object.keys(live)).toEqual([channel]);
    expect(live[channel]).not.toBe(first![channel]);
    expect(strokes()).toEqual(original);
    expect(undo()).toHaveLength(0);
    send('pointerup', 64, 7, 200);
    expect(release).toHaveBeenCalledExactlyOnceWith(7);
    expect(brush()).toEqual(previous);
    expectOneEdit(original, live);
  });

  it('batches native and routed scroll previews until 350 ms after the last event', () => {
    vi.useFakeTimers();
    const original = selectPair();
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
    const { send, release } = railGesture('size');
    send('pointerdown', 20);
    send('pointermove', 60);
    expect(draft()?.size).toBeDefined();
    send(event, 60);
    send('pointerup', 60);
    if (event === 'pointercancel') expect(release).toHaveBeenCalledExactlyOnceWith(7);
    else expect(release).not.toHaveBeenCalled();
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
    expect(all(`${detail} [role="group"][aria-label="画笔"] button`)).toHaveLength(7);
    fireEvent.click(slot(0));
    expect(document.querySelector(detail)).toBeNull();
    fireEvent.click(slot(1));
    fireEvent.click(primary());
    fireEvent.click(element('.rpw-collapse'));
    expect(stage().style.width).toBe('96px');
    expect(all('[data-wheel-slot], [data-orbital-lens], .rpw-controls')).toHaveLength(0);
    expect(fireEvent.contextMenu(element('.ink-canvas'))).toBe(true);
    fireEvent.click(element('.rpw-compact-orb'));
    expect(stage().style.width).toBe('416px');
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
    expect(element(monochrome).hasAttribute('disabled')).toBe(false);
    fireEvent.keyDown(slider('size'), { key: 'End' });
    expect(brush().size).toBe(64);
    fireEvent.click(slot(5));
    expect(state().activeTool).toBe('select-lasso');
    expect(primary().hasAttribute('disabled')).toBe(true);
    expectLayer(element('.orb-expanded'), false);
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
    expectLayer(element('.orb-expanded'), false);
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

  it('keeps neutral tones active through color selection and returns to the spectrum on prism contact', () => {
    mount();
    fireEvent.click(primary());
    const toggle = element(monochrome);
    const colors = () => all(lens).map((item) => item.dataset.orbitalLens);
    const initialRamp = colors();
    expect(toggle.getAttribute('aria-label')).toBe('中性黑白灰');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(colors()).toEqual(MONOCHROME_LENS_RAMP);
    expect(colors().at(0)).toBe('#14161A');
    expect(colors().at(-1)).toBe('#FFFFFF');
    fireEvent.click(all(lens)[7]);
    expect(brush().color).toBe('#FFFFFF');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(colors()).toEqual(MONOCHROME_LENS_RAMP);
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(colors()).toEqual(initialRamp);
    fireEvent.click(toggle);
    const { send } = railGesture('prism');
    send('pointerdown', 28);
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(colors()).not.toEqual(MONOCHROME_LENS_RAMP);
    const contactColor = brush().color;
    send('pointermove', 46, 7, 200);
    expect(brush().color).not.toBe(contactColor);
    expect(brush().color).toBe(slider('prism').getAttribute('aria-valuetext'));
    send('pointerup', 46, 7, 200);
  });

  it('applies monochrome to the selection as a single edit and keeps the neutral mode active', () => {
    const original = selectPair();
    const previous = brush();
    fireEvent.click(element(monochrome));
    fireEvent.click(all(lens)[0]);
    expect(element(monochrome).getAttribute('aria-pressed')).toBe('true');
    expect(brush()).toEqual(previous);
    expectOneEdit(original, { color: '#14161A' });
  });

  it.each(['right', 'left'] as const)('updates the live brush 200 px off the rail and clamps across the seam, handedness=%s', (handedness) => {
    useInkStore.setState({ workspaceSettings: { ...state().workspaceSettings, handedness } });
    mount();
    fireEvent.click(primary());
    const { send, capture, release } = railGesture('size');
    send('pointerdown', 80);
    expect(brush().size).toBe(0.5);
    expect(capture).toHaveBeenCalledExactlyOnceWith(7);
    send('pointermove', 41, 7, 200);
    expect(brush().size).toBe(2.6);
    for (const angle of [179.9, -179.9, -160]) {
      send('pointermove', angle, 7, 200);
      expect(brush().size).toBe(0.5);
    }
    send('pointerup', 5, 7, 200);
    expect(brush().size).toBe(20);
    expect(release).toHaveBeenCalledExactlyOnceWith(7);
    fireEvent.keyDown(slider('opacity'), { key: 'Home' });
    expect(brush().opacity).toBe(0);
    fireEvent.keyDown(slider('opacity'), { key: 'ArrowUp' });
    expect(brush().opacity).toBe(0.01);
    fireEvent.keyDown(slider('smoothing'), { key: 'End' });
    expect(brush().smoothing).toBe(1);
    expect(undo()).toHaveLength(0);
  });

  it('tracks a gesture outside the wheel when pointer capture is unavailable', () => {
    mount();
    fireEvent.click(primary());
    const { send, captureOnPath } = railGesture('size', false);
    send('pointerdown', 68);
    expect(brush().size).toBe(0.5);
    expect(captureOnPath).not.toHaveBeenCalled();
    send('pointermove', 41, 7, 200);
    expect(brush().size).toBe(2.6);
    send('pointerup', 14, 7, 200);
    expect(brush().size).toBe(20);
    send('pointermove', 68, 7, 200);
    expect(brush().size).toBe(20);
  });

  it('releases a held pointer when folding unmounts the rail', () => {
    mount();
    fireEvent.click(primary());
    const { send, capture, release } = railGesture('size');
    send('pointerdown', 45);
    expect(capture).toHaveBeenCalledExactlyOnceWith(7);
    fireEvent.click(element('.rpw-collapse'));
    expect(release).toHaveBeenCalledExactlyOnceWith(7);
    expect(document.querySelector('.orb-track')).toBeNull();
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
    expectLayer(element('.orb-expanded'), false);
  });
});

describe('orbital detail subarc', () => {
  const category = '[data-orbital-outer="category"]';
  const param = '[data-orbital-outer="param"]';
  const channel = '[data-orbital-shape-channel]';
  const shapeIndex = 2;
  const shapeStroke = '#112233';
  const shapeFill = '#445566';
  const maskLabel = '刷题遮挡（点击揭晓）';
  const group = (label: string) => `${detail} [role="group"][aria-label="${label}"]`;
  const choice = (label: string) => element(`${detail} button[aria-label="${label}"]`);
  const selectCategory = (label: string) => fireEvent.click(element(`${category}[aria-label="${label}"]`));
  const pigment = () => primary().closest<HTMLElement>('.orb-plane')!.style.getPropertyValue('--pigment');
  const brushAngles = Array.from({ length: 7 }, (_, index) => 80 - index * 70 / 6);
  const toolAngles = Array.from({ length: 8 }, (_, index) => 82 - index * 74 / 7);
  const shapeAngles = Array.from({ length: 6 }, (_, index) => 78 - index * 66 / 5);

  function openShape(patch: Partial<ShapeToolConfig> = {}) {
    const slots = [...state().wheelSlots];
    const shapeConfig = { ...state().shapeConfig, color: shapeStroke, fillColor: shapeFill, ...patch };
    slots[shapeIndex] = { slotId: slots[shapeIndex].slotId, kind: 'shape', shapeConfig };
    useInkStore.setState({ wheelSlots: slots, shapeConfig, activeWheelSlotIndex: shapeIndex, activeTool: 'shape' });
    mount();
    fireEvent.click(slot(shapeIndex));
  }

  function expectTracks(options: string, angles: readonly number[], paramAngles: readonly number[], mirrored = false) {
    expect(orbit.subArc).toBe(308);
    expect(orbit.outerArc).toBe(368);
    const center = { x: mirrored ? 48 : 368, y: 368 };
    expect(point(primary())).toEqual(center);
    function check(items: HTMLElement[], radius: number, expectedAngles: readonly number[]) {
      expect(items).toHaveLength(expectedAngles.length);
      items.forEach((item, index) => {
        const { x, y } = point(item);
        const dx = mirrored ? x - center.x : center.x - x;
        const dy = center.y - y;
        expect(Math.hypot(dx, dy)).toBeCloseTo(radius);
        expect(Math.atan2(dy, dx) * 180 / Math.PI).toBeCloseTo(expectedAngles[index]);
      });
    }
    check(all(`${group(options)} button`), orbit.subArc, angles);
    const categories = all(category);
    const params = all(param);
    check(categories, orbit.outerArc, [80, 72, 64]);
    check(params, orbit.outerArc, paramAngles);
    const outer = [...categories, ...params];
    outer.forEach((bead, index) => {
      const { x, y } = point(bead);
      for (const other of outer.slice(index + 1)) {
        const next = point(other);
        expect(Math.hypot(next.x - x, next.y - y)).toBeGreaterThan(42);
      }
    });
    if (params.length) expect(Math.max(...categories.map((bead) => point(bead).y)))
      .toBeLessThan(Math.min(...params.map((bead) => point(bead).y)));

    const ribbons = all(`${detail} .orb-ribbon-bounds`);
    const arcs = paramAngles.length ? [[63.5, 80.5], [Math.min(...paramAngles) - .5, Math.max(...paramAngles) + .5]] : [[63.5, 80.5]];
    const backdrop = element(`${detail} > .orb-ribbon-backdrop`);
    const paths = [orbitalRibbon(308, 54, 5, 85, mirrored, 47),
      ...arcs.map(([start, end]) => orbitalRibbon(368, 46, start, end, mirrored, 47))];
    expect(backdrop.style.getPropertyValue('--orb-ribbons-clip')).toBe(`path("${paths.join(' ')}")`);
    expect(ribbons).toHaveLength(arcs.length);
    ribbons.forEach((bounds, index) => {
      const [start, end] = arcs[index];
      const path = orbitalRibbon(368, 46, start, end, mirrored, 47);
      expect(bounds.style.inset).toBe('-47px');
      expect(bounds.style.width).toBe('510px');
      expect(bounds.style.height).toBe('510px');
      expect(bounds.style.pointerEvents).toBe('none');
      expect(bounds.querySelector<HTMLElement>('.orb-ribbon')!.style.clipPath).toBe(`path("${path}")`);
      expect(bounds.querySelector<HTMLElement>(':scope > .orb-layer')!.style.clipPath).toContain(`M0 0H510V510H0Z ${path}`);
      expect(bounds.querySelector('.orb-shadow path')!.getAttribute('d')).toBe(path);
      expect(bounds.querySelector(':scope > svg > path')!.getAttribute('d')).toBe(path);
    });
    const trackFour = element(`${detail} > .orb-ribbon`);
    expect(trackFour.style.clipPath).toBe(`path("${orbitalRibbon(308, 54, 5, 85, mirrored)}")`);
  }

  function expectShapeColors(color: string, fillColor: string) {
    expect(state().shapeConfig).toMatchObject({ color, fillColor });
    expect(state().wheelSlots[shapeIndex]).toMatchObject({ kind: 'shape', shapeConfig: { color, fillColor } });
  }

  it('renders only concentric beads and switches complete brush and tool sets', () => {
    mount();
    fireEvent.doubleClick(slot(0));
    const subarc = element('[data-orbital-subarc="true"]');
    expect(subarc.dataset.slotIndex).toBe('0');
    expect(subarc.getAttribute('role')).toBe('dialog');
    for (const selector of ['.orb-subarc-header', '.orb-subarc-capsule', '.orb-shape-popover', '.rpw-detail-panel']) {
      expect(document.querySelector(selector), selector).toBeNull();
    }
    expect(subarc.querySelector('input')).toBeNull();
    expect(all(`${group('槽位类别')} ${category}`).map((bead) => bead.getAttribute('aria-label'))).toEqual(['画笔', '工具', '图形']);
    const brushes = ['签字笔', '钢笔', '圆珠笔', '荧光笔', '铅笔', '工程笔', '霓虹发光笔'];
    expect(all(`${group('画笔')} button`).map((bead) => bead.getAttribute('aria-label'))).toEqual(brushes);
    expectTracks('画笔', brushAngles, []);
    expect(element(`${category}[aria-label="画笔"]`).getAttribute('aria-pressed')).toBe('true');
    for (const label of ['圆珠笔', '霓虹发光笔']) {
      fireEvent.click(choice(label));
      expectTracks('画笔', brushAngles, []);
    }
    fireEvent.click(choice('工程笔'));
    expectTracks('画笔', brushAngles, [34, 26, 18]);
    expect(all(`${group('工程笔样式')} ${param}`).map((bead) => bead.getAttribute('aria-label'))).toEqual(['虚线', '点线', '箭头']);
    fireEvent.click(choice('点线'));
    expect(choice('点线').getAttribute('aria-pressed')).toBe('true');
    expect(state().wheelSlots[0]).toMatchObject({ kind: 'brush', preset: { kind: 'engineering', engineeringSubMode: 'dotted' } });

    selectCategory('工具');
    expect(element(`${category}[aria-label="工具"]`).getAttribute('aria-pressed')).toBe('true');
    expectTracks('工具', toolAngles, []);
    selectCategory('画笔');
    expectTracks('画笔', brushAngles, [34, 26, 18]);
    selectCategory('工具');
    fireEvent.click(choice('橡皮擦'));
    expectTracks('工具', toolAngles, [30, 22]);
    expect(all(`${group('橡皮擦模式')} ${param}`).map((bead) => bead.getAttribute('aria-label'))).toEqual(['整笔擦除', '局部擦除']);
    fireEvent.click(choice('整笔擦除'));
    expect(choice('整笔擦除').getAttribute('aria-pressed')).toBe('true');
    expect(state().wheelSlots[0]).toMatchObject({ kind: 'tool', tool: 'eraser', eraserMode: 'stroke' });
    fireEvent.click(choice('框选'));
    expectTracks('工具', toolAngles, []);
    expect(state().wheelSlots[0]).toMatchObject({ kind: 'tool', tool: 'select-rect' });
    expect(state().activeTool).toBe('select-rect');
  });

  it.each([['圆角', { shapeKind: 'rounded-rect' }], ['仅实心', { fillMode: 'fill' }]])(
    'converts a brush slot to a shape after choosing %s', (label, patch) => {
      const { slotId } = state().wheelSlots[0];
      mount();
      fireEvent.click(slot(0));
      selectCategory('图形');
      expect(element(`${category}[aria-label="图形"]`).getAttribute('aria-pressed')).toBe('true');
      expectTracks('图形类型', shapeAngles, [42, 34, 26, 18]);
      expect(all(`${group('图形类型')} button`).map((bead) => bead.getAttribute('aria-label')))
        .toEqual(['矩形', '圆角', '椭圆', '直线', '箭头', '三角形']);
      fireEvent.click(choice(label === '仅实心' ? '矩形' : label));
      if (label === '仅实心') fireEvent.click(choice(label));
      expect(state().wheelSlots[0]).toMatchObject({ slotId, kind: 'shape', shapeConfig: label === '仅实心' ? { shapeKind: 'rect', ...patch } : patch });
      expect(state().shapeConfig).toMatchObject(patch);
      expect(state().activeTool).toBe('shape');
    },
  );

  it('keeps shape styles fixed as the dual-color bead and mask enter or leave', () => {
    openShape();
    expect(all(`${group('图形样式')} ${param}`)).toHaveLength(4);
    const base = all(param).map(point);
    expectTracks('图形类型', shapeAngles, [42, 34, 26, 18]);
    expect(choice('仅描边').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(choice('仅实心'));
    expect(choice('仅实心').getAttribute('aria-pressed')).toBe('true');
    expect(all(param).map(point)).toEqual(base);
    const mask = choice(maskLabel);
    expect(mask.getAttribute('role')).toBe('switch');
    fireEvent.click(mask);
    expect(mask.getAttribute('aria-checked')).toBe('true');
    expect(state().shapeConfig.maskReveal).toBe(true);
    fireEvent.click(choice('描边+实心'));
    expectTracks('图形类型', shapeAngles, [42, 34, 26, 18, 10]);
    expect(all(param).slice(0, 4).map(point)).toEqual(base);
    const channelBead = element(channel);
    expect(channelBead.dataset.orbitalShapeChannel).toBe('stroke');
    expect(channelBead.querySelector('svg')?.getAttribute('width')).toBe('14');
    expect(channelBead.querySelectorAll('.orb-channel-label em')).toHaveLength(2);
    expect(channelBead.querySelector('.orb-channel-label em[data-active="true"]')?.textContent).toBe('描');
    for (const [label, shapeKind] of [['直线', 'line'], ['箭头', 'arrow']]) {
      fireEvent.click(choice(label));
      expect(document.querySelector(`${detail} [role="switch"]`)).toBeNull();
      expectTracks('图形类型', shapeAngles, [42, 34, 26, 18]);
      expect(state().shapeConfig).toMatchObject({ shapeKind, maskReveal: false, fillMode: 'both' });
    }
  });

  it('routes QuickIsland inks to the only visible shape pigment in stroke and fill modes', () => {
    const strokeInk = '#7412A0';
    const fillInk = '#008855';
    useInkStore.setState({ recentColors: [strokeInk, fillInk] });
    openShape();
    expect(pigment()).toBe(shapeStroke);
    fireEvent.click(element(`[data-orbital-quick-ink="${strokeInk}"]`));
    expectShapeColors(strokeInk, shapeFill);
    expect(pigment()).toBe(strokeInk);
    fireEvent.click(choice('仅实心'));
    expect(pigment()).toBe(shapeFill);
    fireEvent.click(element(`[data-orbital-quick-ink="${fillInk}"]`));
    expectShapeColors(strokeInk, fillInk);
    expect(pigment()).toBe(fillInk);
  });

  it('keeps the selected dual-color channel across QuickIsland and ExpandedOrbits edits', () => {
    useInkStore.setState({ recentColors: ['#7412A0', '#008855'] });
    openShape({ fillMode: 'both' });
    const chooseQuick = (hex: string) => fireEvent.click(element(`[data-orbital-quick-ink="${hex}"]`));
    const chooseLens = (index: number) => {
      fireEvent.click(primary());
      expectLayer(element('.orb-expanded'), true);
      const tone = all(lens)[index];
      fireEvent.click(tone);
      return tone.dataset.orbitalLens!;
    };
    const toggle = () => element(channel);
    expect(toggle().getAttribute('aria-label')).toBe('切换调色目标：当前描边色');
    expect(toggle().getAttribute('aria-pressed')).toBe('false');
    chooseQuick('#7412A0');
    expectShapeColors('#7412A0', shapeFill);
    expect(pigment()).toBe('#7412A0');
    const strokeTone = chooseLens(1);
    expectShapeColors(strokeTone, shapeFill);
    expect(pigment()).toBe(strokeTone);

    fireEvent.click(slot(shapeIndex));
    fireEvent.click(toggle());
    expect(toggle().dataset.orbitalShapeChannel).toBe('fill');
    expect(toggle().getAttribute('aria-label')).toBe('切换调色目标：当前填充色');
    expect(toggle().getAttribute('aria-pressed')).toBe('true');
    expect(toggle().querySelector('.orb-channel-label em[data-active="true"]')?.textContent).toBe('填');
    expect(pigment()).toBe(shapeFill);
    chooseQuick('#008855');
    expectShapeColors(strokeTone, '#008855');
    const fillTone = chooseLens(6);
    expectShapeColors(strokeTone, fillTone);
    expect(pigment()).toBe(fillTone);

    fireEvent.click(slot(shapeIndex));
    expect(toggle().dataset.orbitalShapeChannel).toBe('fill');
    fireEvent.click(choice('仅描边'));
    expect(pigment()).toBe(strokeTone);
    fireEvent.click(choice('描边+实心'));
    expect(toggle().dataset.orbitalShapeChannel).toBe('fill');
    expect(pigment()).toBe(fillTone);
  });

  it('routes prism pointer and wheel edits and eyedropper samples to the active fill pigment', () => {
    openShape({ fillMode: 'both' });
    fireEvent.click(element(channel));
    fireEvent.click(primary());
    const { send } = railGesture('prism');
    send('pointerdown', 27);
    send('pointerup', 43);
    const prismColor = slider('prism').getAttribute('aria-valuetext')!;
    expect(prismColor).not.toBe(shapeFill);
    expectShapeColors(shapeStroke, prismColor);
    fireEvent.wheel(slider('prism'), { deltaY: -100 });
    expect(state().shapeConfig.fillColor).not.toBe(prismColor);
    expectShapeColors(shapeStroke, pigment());

    const canvas = element('.ink-canvas');
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 300));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn(),
      getImageData: () => ({ data: new Uint8ClampedArray([18, 52, 86, 255]) }), fillRect: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    fireEvent.click(element(eyedropper));
    const layer = element(picker);
    const press = { pointerType: 'pen', pointerId: 5, clientX: 20, clientY: 20 };
    fireEvent.pointerDown(layer, press);
    fireEvent.pointerUp(layer, press);
    expect(document.querySelector(picker)).toBeNull();
    expectShapeColors(shapeStroke, '#123456');
    expect(pigment()).toBe('#123456');
  });

  it('dismisses on the active slot, Escape and outside pen contact without intercepting the canvas', () => {
    mount();
    fireEvent.click(slot(0));
    expect(element(detail).dataset.slotIndex).toBe('0');
    fireEvent.click(slot(0));
    expect(document.querySelector(detail)).toBeNull();
    fireEvent.click(slot(0));
    fireEvent.keyDown(choice('签字笔'), { key: 'Escape' });
    expect(document.querySelector(detail)).toBeNull();
    fireEvent.click(slot(0));
    const canvas = element('.ink-canvas');
    const reached = vi.fn((event: Event) => event.stopPropagation());
    canvas.addEventListener('pointerdown', reached);
    expect(fireEvent.pointerDown(canvas, { pointerType: 'pen', buttons: 1 })).toBe(true);
    expect(reached).toHaveBeenCalledOnce();
    expect(document.querySelector(detail)).toBeNull();
    expect(slot(0).getAttribute('aria-pressed')).toBe('true');
  });

  it.each([[424, 800], [1000, 455]])('refits the detail in a %i × %i workspace', (width, height) => {
    mount();
    vi.spyOn(element('.ink-workspace'), 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, width, height));
    fireEvent(window, new Event('resize'));
    const daily = Math.round(416 * Math.min(1, (width - 40) / 420, (height - 64) / 420));
    const withDetail = Math.round(416 * Math.min(1, (width - 24) / 456, (height - 64) / 456));
    expect(stage().style.width).toBe(`${daily}px`);
    fireEvent.click(slot(0));
    expect(stage().style.width).toBe(`${withDetail}px`);
    expect(stage().style.height).toBe(`${withDetail}px`);
    expect(element('.orb-plane').style.width).toBe('416px');
    expect(element('.orb-plane').style.height).toBe('416px');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(stage().style.width).toBe(`${daily}px`);
  });

  it('uses smoked dark glass and mirrors all Track 4 and Track 5 beads around the left-handed origin', () => {
    useInkStore.setState({
      workspaceSettings: { ...state().workspaceSettings, handedness: 'right' },
      themeSettings: { ...state().themeSettings, mode: 'dark' },
    });
    openShape({ fillMode: 'both' });
    const subarc = element(detail);
    expect(subarc.dataset.glassTone).toBe('dark');
    expect(subarc.dataset.mirrored).toBe('false');
    const positions = () => [...all(`${group('图形类型')} button`), ...all(category), ...all(param)].map(point);
    expectTracks('图形类型', shapeAngles, [42, 34, 26, 18, 10]);
    const right = positions();
    fireEvent.click(element('[data-orbital-mirror]'));
    expect(subarc.dataset.mirrored).toBe('true');
    expect(subarc.dataset.glassTone).toBe('dark');
    expectTracks('图形类型', shapeAngles, [42, 34, 26, 18, 10], true);
    const left = positions();
    expect(left).toHaveLength(right.length);
    left.forEach(({ x, y }, index) => {
      expect(x).toBeCloseTo(416 - right[index].x);
      expect(y).toBeCloseTo(right[index].y);
    });
  });
});

describe('orbital eyedropper', () => {
  it('previews the canvas pixel under a finger and commits the release pixel to the selection', () => {
    vi.useFakeTimers();
    const original = selectPair();
    const canvas = element('.ink-canvas');
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 30, 400, 300));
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
