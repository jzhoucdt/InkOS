// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider, useCanvasInteraction } from '../../canvas/canvasInteraction';
import { applyStrokeBrushPatch, emptySelection } from '../../canvas/geometry';
import { InkCanvas } from '../../canvas/InkCanvas';
import { SelectionBox } from '../../canvas/SelectionBox';
import * as strokeRenderer from '../../canvas/strokeRenderer';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { BrushPreset, ShapeStrokeData, Stroke } from '../../types/ink';
import {
  applyViewportGuard, computeOrbitalExtent, ORBITAL_GEOMETRY as orbit, ORBITAL_ORIENTATIONS,
  orbitalPoint, orbitalSelectionBadgeAnchor, orbitalSelectionBadgeWidth, PEN_WHEEL_STORAGE_KEY,
  saveStoredWheelAnchor, type OrbitalOrientation,
} from '../orbitalOrientation';
import { brushLabels, type PenKind } from '../penBoxShared';
import { getPenWheelObstacle } from '../penWheelGeometryBus';
import { RadialPenWheel } from '../RadialPenWheel';
import wheelStyles from '../radialWheel.css?raw';
import { describeSelectionBrush, presetPatch } from '../usePenBoxController';

const target = 'board:selection-restyle';
const kinds: readonly PenKind[] = ['gel', 'fountain', 'ballpoint', 'highlighter', 'pencil', 'engineering', 'neon'];
const orientations = Object.keys(ORBITAL_ORIENTATIONS) as OrbitalOrientation[];
const shortLabels = ['签字', '钢笔', '圆珠', '荧光', '铅笔', '工程', '霓虹'];
const state = useInkStore.getState;
const stored = () => state().strokesByTarget[target];
const history = () => state().undoByTarget[target] ?? [];
const noop = () => undefined;
let viewportWidth = 1200;
let viewportHeight = 900;

function element<T extends Element = HTMLElement>(selector: string) {
  const match = document.querySelector<T>(selector);
  expect(match, selector).not.toBeNull();
  return match!;
}

const primary = () => element('[data-orbital-primary]');
const expanded = () => element('.orb-expanded').getAttribute('data-open') === 'true';
const slot = () => element('[data-wheel-slot="0"]');
const detail = () => document.querySelector('[data-orbital-subarc]');

function stroke(id: string, patch: Partial<BrushPreset> = {}): Stroke {
  return {
    id, targetId: target, layerId: 'tool:gel',
    brush: { id, name: id, kind: 'gel', color: '#112233', size: 3, opacity: .8, smoothing: .15,
      pressureGamma: 1.2, engineeringSubMode: 'dotted', ...patch },
    points: [20, 40].map((x) => ({ x, y: 30, pressure: .5, tiltX: 0, tiltY: 0, timestamp: x })),
    bbox: { minX: 18, minY: 28, maxX: 42, maxY: 32 },
    cluster_id: null, dirty: false, createdAt: 0, updatedAt: 0,
  };
}

function shapeStroke(patch: Partial<ShapeStrokeData> = {}): Stroke {
  return {
    ...stroke('shape', { color: '#999999', size: 1, opacity: .2, smoothing: .7 }),
    shape: { kind: 'rect', x1: 20, y1: 20, x2: 100, y2: 90, fillMode: 'stroke',
      strokeColor: '#334455', fillColor: '#667788', strokeWidth: 5, opacity: .65, ...patch },
    layerId: 'tool:shape', bbox: { minX: 17, minY: 17, maxX: 103, maxY: 93 },
  };
}

function SelectionReporter() {
  const { reportSelection, selectionBrushDraft } = useCanvasInteraction();
  const strokes = useInkStore((s) => s.strokesByTarget[target]);
  const ids = useInkStore((s) => s.selectionByTarget[target]);
  useLayoutEffect(() => reportSelection(target, strokes.filter(({ id }) => ids?.includes(id))), [strokes, ids, reportSelection]);
  return <output data-selection-draft="">{JSON.stringify(selectionBrushDraft?.patch ?? null)}</output>;
}

function ActivateCanvasTarget() {
  const { setActiveTarget } = useCanvasInteraction();
  useLayoutEffect(() => setActiveTarget(target), [setActiveTarget]);
  return null;
}

function mount(strokes = [stroke('first')], selected = strokes.map(({ id }) => id), realCanvas = false) {
  const board = newDocument('board', 'Selection restyling', 'selection-restyle');
  useInkStore.setState({ documents: [board], activeTabId: board.id, strokesByTarget: { [target]: strokes },
    selectionByTarget: { [target]: selected }, activeTool: realCanvas ? 'select-rect' : 'gel' });
  return render(<CanvasInteractionProvider onOpenPdf={noop}>
    <div className="ink-workspace" style={{ position: 'relative' }}>
      {realCanvas && <ActivateCanvasTarget />}
      {realCanvas ? <InkCanvas targetId={target} zoom={1} initialOrigin={{ x: 0, y: 0 }} /> : <SelectionReporter />}
      <RadialPenWheel historyTarget={target} />
    </div>
  </CanvasInteractionProvider>);
}

function select(ids: string[]) {
  act(() => useInkStore.setState({ selectionByTarget: { [target]: ids } }));
}

function draft(): Partial<BrushPreset> | null {
  return JSON.parse(element('[data-selection-draft]').textContent!);
}

function expectHistory(original: Stroke[], edited: Stroke[]) {
  expect(history()).toHaveLength(1);
  act(() => state().undo(target));
  expect(stored()).toEqual(original);
  expect(history()).toHaveLength(0);
  act(() => state().redo(target));
  expect(stored()).toEqual(edited);
}

function scrub(attribute: 'size' | 'opacity' | 'hue', angle: number, finish = true) {
  const control = element(`[data-orbital-slider="${attribute}"]`);
  const track = control.closest('.orb-track')!;
  const stage = element('.rpw-stage');
  const rect = stage.getBoundingClientRect();
  const orientation = element('.rpw-root').getAttribute('data-orientation') as OrbitalOrientation;
  const spec = ORBITAL_ORIENTATIONS[orientation];
  const scale = rect.width / spec.planeW;
  const offset = orbitalPoint(attribute === 'hue' ? orbit.prism : orbit[attribute], angle, orientation);
  const init = { pointerType: 'pen', pointerId: 7, button: 0,
    clientX: rect.left + (spec.originX + offset.x) * scale,
    clientY: rect.top + (spec.originY + offset.y) * scale };
  fireEvent.pointerDown(control, { ...init, buttons: 1 });
  if (finish) fireEvent.pointerUp(track, { ...init, buttons: 0 });
  return () => fireEvent.pointerUp(track, { ...init, buttons: 0 });
}

beforeEach(() => {
  viewportWidth = 1200;
  viewportHeight = 900;
  window.localStorage.removeItem(PEN_WHEEL_STORAGE_KEY);
  const initial = useInkStore.getInitialState();
  useInkStore.setState({ ...initial, themeSettings: { ...initial.themeSettings, uiScale: 100 },
    workspaceSettings: { ...initial.workspaceSettings, handedness: 'right' }, magneticSnapEnabled: false }, true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => viewportWidth);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => viewportHeight);
  const measure = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.matches('.ink-workspace, .ink-canvas')) return new DOMRect(0, 0, viewportWidth, viewportHeight);
    if (this.matches('.rpw-stage')) {
      const { left, right, top, bottom, width, height } = this.style;
      const w = Number.parseFloat(width), h = Number.parseFloat(height);
      return new DOMRect(left ? Number.parseFloat(left) : viewportWidth - Number.parseFloat(right || '0') - w,
        top ? Number.parseFloat(top) : viewportHeight - Number.parseFloat(bottom || '0') - h, w, h);
    }
    return measure.call(this);
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  await state().flushPersistence();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.removeItem(PEN_WHEEL_STORAGE_KEY);
});

describe('selection expansion and concentric slot editing', () => {
  it('opens on entry and closes on exit for handwriting and shapes', () => {
    const source = [stroke('ink'), shapeStroke()];
    mount(source, []);
    expect(expanded()).toBe(false);
    for (const item of source) {
      select([item.id]);
      expect(expanded()).toBe(true);
      expect(primary().getAttribute('aria-expanded')).toBe('true');
      select([]);
      expect(expanded()).toBe(false);
      expect(element('.orb-island').getAttribute('data-open')).toBe('true');
    }
  });

  it('respects manual collapse and expansion while selected and resets on a new selection', () => {
    mount();
    expect(expanded()).toBe(true);
    fireEvent.click(primary());
    expect(expanded()).toBe(false);
    fireEvent.click(primary());
    expect(expanded()).toBe(true);
    select([]);
    expect(expanded()).toBe(true);
    fireEvent.click(primary());
    select(['first']);
    expect(expanded()).toBe(true);
    select([]);
    expect(expanded()).toBe(false);
  });

  it('keeps the compact orb collapsed when a selection enters', () => {
    mount([stroke('first')], []);
    fireEvent.click(element('.rpw-collapse'));
    select(['first']);
    expect(document.querySelector('[data-orbital-primary]')).toBeNull();
    expect(document.querySelector('[data-orbital-selection-kinds]')).toBeNull();
    expect(element('.rpw-compact-orb')).toBeTruthy();
    fireEvent.click(element('.rpw-compact-orb'));
    expect(expanded()).toBe(false);
  });

  it('closes existing sublayers on selection entry and selection detail arcs on exit', () => {
    mount([stroke('first')], []);
    fireEvent.contextMenu(slot());
    expect(detail()).not.toBeNull();
    select(['first']);
    expect(detail()).toBeNull();
    expect(expanded()).toBe(true);
    fireEvent.contextMenu(slot());
    expect(detail()).not.toBeNull();
    select([]);
    expect(detail()).toBeNull();
    expect(expanded()).toBe(false);
  });

  it('applies even the active slot preset before considering details in one undo step', () => {
    const original = [stroke('first'), stroke('second', { kind: 'neon', color: '#778899', size: 9 })];
    mount(original);
    expect(slot().getAttribute('aria-pressed')).toBe('true');
    const wheelSlot = state().wheelSlots[0];
    expect(wheelSlot.kind).toBe('brush');
    if (wheelSlot.kind !== 'brush') throw new Error('Expected a brush slot');
    const active = wheelSlot.preset ?? state().brushSlots.find(({ id }) => id === wheelSlot.brushId)!;
    fireEvent.click(slot());
    expect(stored().map(({ brush }) => brush)).toEqual(original.map(({ brush }) => ({ ...brush, ...presetPatch(active) })));
    expect(detail()).toBeNull();
    expect(document.querySelector('.rpw-detail-panel')).toBeNull();
    expectHistory(original, stored());
  });

  it.each(['long press', 'right click', 'double click'])('opens a pure concentric detail arc with %s while selected', (gesture) => {
    vi.useFakeTimers();
    mount();
    if (gesture === 'long press') {
      fireEvent.pointerDown(slot(), { pointerType: 'pen', pointerId: 1, button: 0 });
      act(() => vi.advanceTimersByTime(419));
      expect(detail()).toBeNull();
      act(() => vi.advanceTimersByTime(1));
      fireEvent.pointerUp(slot(), { pointerType: 'pen', pointerId: 1, button: 0 });
      fireEvent.click(slot());
    } else if (gesture === 'right click') fireEvent.contextMenu(slot());
    else fireEvent.doubleClick(slot());
    expect(detail()).not.toBeNull();
    expect(detail()?.closest('.orb-plane')).not.toBeNull();
    expect(document.querySelector('.rpw-detail-panel')).toBeNull();
    expect(history()).toHaveLength(0);
  });
});

describe('selection badge and Track 5 geometry', () => {
  it('keeps the glass badge upright inside the orbital plane', () => {
    mount([stroke('one'), stroke('two')]);
    const badge = element('.rpw-badge');
    expect(badge.parentElement?.classList.contains('orb-plane')).toBe(true);
    expect(badge.textContent?.replace(/\s/g, '')).toContain('已选2笔');
    expect(badge.style.top).not.toBe('-28px');
    expect(badge.style.transform).toBe('translateY(-50%)');
    expect(wheelStyles).toMatch(/\.rpw-root \.orb-glass,[\s\S]*?\.rpw-root \.rpw-badge\s*\{[^}]*background:\s*var\(--workspace-glass-bg\)/);
    expect(wheelStyles).toMatch(/\.rpw-root \.orb-glass,[\s\S]*?\.rpw-root \.rpw-badge\s*\{[^}]*backdrop-filter:\s*blur\(var\(--orb-blur\)\) saturate\(var\(--orb-sat\)\)/);
    expect(wheelStyles).not.toMatch(/\.rpw-root \.rpw-badge\s*\{[^}]*top:\s*-28px/);
  });

  it.each(orientations)('anchors the upright badge and contains Track 5 in %s', (orientation) => {
    const spec = ORBITAL_ORIENTATIONS[orientation];
    const anchor = orbitalSelectionBadgeAnchor(orientation);
    const expected = {
      'up-left': [-44, 24, true], 'up-right': [44, 24, false],
      'down-left': [-44, -24, true], 'down-right': [44, -24, false],
      left: [28, 52, true], right: [-28, 52, false], up: [44, 18, false], down: [44, -18, false],
    } as const;
    const [dx, dy, alignRight] = expected[orientation];
    expect(anchor).toEqual({ ...(alignRight ? { right: spec.planeW - spec.originX - dx } : { left: spec.originX + dx }),
      top: spec.originY + dy, transform: 'translateY(-50%)' });
    const badgeWidth = orbitalSelectionBadgeWidth(2);
    const minX = alignRight ? dx - badgeWidth : dx;
    const maxX = minX + badgeWidth;
    const closestX = Math.max(minX, Math.min(0, maxX));
    const closestY = Math.max(dy - 12, Math.min(0, dy + 12));
    const gap = Math.hypot(closestX, closestY) - 30;
    expect(gap).toBeGreaterThanOrEqual(10);
    expect(gap).toBeLessThanOrEqual(24);
    const distanceFromBadge = (radius: number, angle: number) => {
      const point = orbitalPoint(radius, angle, orientation);
      const x = Math.max(minX, Math.min(point.x, maxX));
      const y = Math.max(dy - 12, Math.min(point.y, dy + 12));
      return Math.hypot(point.x - x, point.y - y);
    };
    for (const angle of [17, 71]) expect(distanceFromBadge(orbit.history, angle)).toBeGreaterThan(30);
    for (let index = 0; index < 8; index++) expect(distanceFromBadge(orbit.tools, 84 - 78 * index / 7)).toBeGreaterThan(24);
    for (const radius of [orbit.size, orbit.opacity, orbit.smoothing]) {
      for (let angle = spec.sliderRange[0]; angle <= spec.sliderRange[1]; angle++) {
        expect(distanceFromBadge(radius, angle)).toBeGreaterThan(12);
      }
    }
    for (const count of [2, 123456]) {
      const selection = { selectionKindVisible: true, selectionBadgeCount: count };
      const extent = computeOrbitalExtent(orientation, 'expanded', 1, selection);
      const badgeMinX = alignRight ? dx - orbitalSelectionBadgeWidth(count) : dx;
      const badgeMaxX = badgeMinX + orbitalSelectionBadgeWidth(count);
      for (const angle of [17, 71]) {
        const history = orbitalPoint(orbit.history, angle, orientation);
        const nearestX = Math.max(badgeMinX, Math.min(history.x, badgeMaxX));
        const nearestY = Math.max(dy - 12, Math.min(history.y, dy + 12));
        expect(Math.hypot(history.x - nearestX, history.y - nearestY)).toBeGreaterThanOrEqual(30);
      }
      expect(extent.minX).toBeLessThanOrEqual(badgeMinX);
      expect(extent.maxX).toBeGreaterThanOrEqual(badgeMinX + orbitalSelectionBadgeWidth(count));
      expect(extent.minY).toBeLessThanOrEqual(dy - 12);
      expect(extent.maxY).toBeGreaterThanOrEqual(dy + 12);
      for (let angle = 11; angle <= 83; angle++) {
        const point = orbitalPoint(406, angle, orientation);
        expect(point.x).toBeGreaterThanOrEqual(extent.minX - .001);
        expect(point.x).toBeLessThanOrEqual(extent.maxX + .001);
        expect(point.y).toBeGreaterThanOrEqual(extent.minY - .001);
        expect(point.y).toBeLessThanOrEqual(extent.maxY + .001);
      }
      const safe = { left: 0, top: 0, right: 1000, bottom: 900 };
      const guarded = applyViewportGuard(20, 20, orientation, 'expanded', safe, 1, 8, selection);
      expect(guarded.cx + extent.minX).toBeGreaterThanOrEqual(8);
      expect(guarded.cx + extent.maxX).toBeLessThanOrEqual(safe.right - 8);
      expect(guarded.cy + extent.minY).toBeGreaterThanOrEqual(8);
      expect(guarded.cy + extent.maxY).toBeLessThanOrEqual(safe.bottom - 8);
    }
  });

  it('shows all seven upright kind beads on the concentric outer glass track', () => {
    mount();
    const group = element('[data-orbital-selection-kinds]');
    expect(group.getAttribute('role')).toBe('group');
    expect(group.getAttribute('aria-label')).toBe('选区笔型');
    const beads = Array.from(group.querySelectorAll<HTMLElement>('[data-selection-brush-kind]'));
    expect(beads.map((bead) => bead.dataset.selectionBrushKind)).toEqual(kinds);
    const center = { x: parseFloat(primary().style.left), y: parseFloat(primary().style.top) };
    for (const [index, bead] of beads.entries()) {
      expect(bead.classList.contains('orb-at')).toBe(true);
      expect(bead.classList.contains('orb-glass')).toBe(true);
      expect(bead.classList.contains('orb-outer-bead')).toBe(true);
      expect(bead.getAttribute('aria-label')).toBe(brushLabels[kinds[index]]);
      expect(bead.getAttribute('aria-pressed')).toBe(String(index === 0));
      expect(bead.textContent).toBe(shortLabels[index]);
      expect(bead.querySelector('svg')?.getAttribute('width')).toBe('14');
      const offset = orbitalPoint(384, 80 - index * 11, 'up-left');
      expect(parseFloat(bead.style.left)).toBeCloseTo(center.x + offset.x);
      expect(parseFloat(bead.style.top)).toBeCloseTo(center.y + offset.y);
      expect(bead.style.transform).not.toContain('rotate');
    }
    const ribbon = group.querySelector('path')!;
    expect(ribbon.getAttribute('d')).toContain('A406 406');
    expect(ribbon.getAttribute('d')).toContain('A362 362');
    expect(362 - (orbit.prism + 10.5 / 2)).toBeGreaterThanOrEqual(10);
    fireEvent.click(primary());
    expect(document.querySelector('[data-orbital-selection-kinds]')).toBeNull();
  });

  it.each([['up-left', 1, 1], ['up-right', 0, 1], ['down-left', 1, 0], ['down-right', 0, 0],
    ['left', 1, .5], ['right', 0, .5], ['up', .5, 1], ['down', .5, 0]] as const)(
    'keeps the selected wheel inside the viewport at %s', (orientation, rx, ry) => {
      saveStoredWheelAnchor({ rx, ry, edgeX: rx === 1 ? 'right' : rx === 0 ? 'left' : null,
        edgeY: ry === 1 ? 'bottom' : ry === 0 ? 'top' : null });
      mount();
      expect(element('.rpw-root').getAttribute('data-orientation')).toBe(orientation);
      const obstacle = getPenWheelObstacle()!;
      expect(obstacle.union.left).toBeGreaterThanOrEqual(8 - .001);
      expect(obstacle.union.top).toBeGreaterThanOrEqual(8 - .001);
      expect(obstacle.union.right).toBeLessThanOrEqual(1200 - 8 + .001);
      expect(obstacle.union.bottom).toBeLessThanOrEqual(900 - 8 + .001);
    });

  it.each(orientations.flatMap((orientation) => ([100, 120] as const).map((uiScale) => ({ orientation, uiScale }))))(
    'fits $orientation selection geometry on a narrow viewport at $uiScale percent', ({ orientation, uiScale }) => {
      viewportWidth = 320;
      viewportHeight = 480;
      useInkStore.setState({ themeSettings: { ...state().themeSettings, uiScale } });
      saveStoredWheelAnchor({ rx: 1, ry: 1, edgeX: 'right', edgeY: 'bottom' });
      mount();
      const selection = { selectionKindVisible: true, selectionBadgeCount: 123456 };
      const extent = computeOrbitalExtent(orientation, 'expanded', 1, selection);
      const scale = Math.min(uiScale / 100, (viewportWidth - 16) / (extent.maxX - extent.minX),
        (viewportHeight - 16) / (extent.maxY - extent.minY));
      const guarded = applyViewportGuard(300, 460, orientation, 'expanded',
        { left: 0, right: viewportWidth, top: 0, bottom: viewportHeight }, scale, 8, selection);
      expect(guarded.cx + extent.minX * scale).toBeGreaterThanOrEqual(8 - .001);
      expect(guarded.cx + extent.maxX * scale).toBeLessThanOrEqual(viewportWidth - 8 + .001);
      expect(guarded.cy + extent.minY * scale).toBeGreaterThanOrEqual(8 - .001);
      expect(guarded.cy + extent.maxY * scale).toBeLessThanOrEqual(viewportHeight - 8 + .001);
      const obstacle = getPenWheelObstacle()!;
      expect(obstacle.union.left).toBeGreaterThanOrEqual(8 - .001);
      expect(obstacle.union.top).toBeGreaterThanOrEqual(8 - .001);
      expect(obstacle.union.right).toBeLessThanOrEqual(viewportWidth - 8 + .001);
      expect(obstacle.union.bottom).toBeLessThanOrEqual(viewportHeight - 8 + .001);
    });
});

describe('kind-only selection restyling and history', () => {
  it('offers all seven kinds in the SelectionBox editor for a highlighter selection', () => {
    const source = stroke('highlighter', { kind: 'highlighter' });
    const change = vi.fn();
    render(<SelectionBox box={source.bbox} targetId={target} camera={{ x: 0, y: 0, zoom: 1 }} preview={{ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }}
      selection={{ ...emptySelection, strokes: [source] }} rotationDegrees={null} scalePercent={null}
      isTransforming={false} lockStrokeWidth onToggleLockStrokeWidth={noop} onFlipHorizontal={noop} onFlipVertical={noop}
      viewport={{ width: 1200, height: 900 }} onStart={noop} brushDraft={null} onBrushPreview={noop} onBrushChange={change}
      onCrop={noop} onKeepForeground={noop} onDuplicate={noop} onCopy={noop} onDelete={noop} onTransfer={() => false} />);
    fireEvent.click(element('[aria-label="编辑笔迹"]'));
    const picker = element('[aria-label="笔型"]');
    fireEvent.click(picker);
    const options = Array.from(document.querySelectorAll('[role="option"]'));
    expect(options).toHaveLength(7);
    expect(options.map((option) => option.textContent).sort()).toEqual(kinds.map((kind) => brushLabels[kind]).sort());
    fireEvent.click(options.find((option) => option.textContent === brushLabels.neon)!);
    expect(change).toHaveBeenCalledWith({ kind: 'neon' });
  });

  it.each(kinds)('changes to %s from every handwritten kind without altering other brush attributes', (kind) => {
    const original = [...kinds.map((source, index) => stroke(`ink-${index}`, { kind: source,
      color: `#${index + 1}12233`, size: 2 + index, opacity: .35 + index * .05, smoothing: .1 + index * .1 })),
      stroke('unselected', { kind: 'pencil' })];
    mount(original, original.slice(0, -1).map(({ id }) => id));
    expect(Array.from(document.querySelectorAll('[data-selection-brush-kind]'))
      .every((bead) => bead.getAttribute('aria-pressed') === 'false')).toBe(true);
    const activeBrush = state().activeBrushPreset;
    fireEvent.click(element(`[data-selection-brush-kind="${kind}"]`));
    expect(stored().map(({ brush }) => brush)).toEqual(original.map(({ brush }, index) =>
      index === original.length - 1 ? brush : { ...brush, kind }));
    expect(state().activeBrushPreset).toEqual(activeBrush);
    expect(element(`[data-selection-brush-kind="${kind}"]`).getAttribute('aria-pressed')).toBe('true');
    expectHistory(original, stored());
  });

  it('skips shape strokes for kind and smoothing-only edits in a mixed selection', () => {
    const original = [shapeStroke(), stroke('handwriting', { kind: 'highlighter' })];
    mount(original);
    fireEvent.click(element('[data-selection-brush-kind="neon"]'));
    expect(stored()[0]).toBe(original[0]);
    expect(stored()[1].brush).toEqual({ ...original[1].brush, kind: 'neon' });
    expectHistory(original, stored());
    const before = stored();
    act(() => state().updateSelectedStrokesBrush(target, before.map(({ id }) => id), { smoothing: .45 }));
    expect(stored()[0]).toBe(before[0]);
    expect(stored()[1].brush.smoothing).toBe(.45);
  });
});

const shapeCases: Array<[string, Partial<ShapeStrokeData>]> = [
  ['stroke', { fillMode: 'stroke' }], ['fill', { fillMode: 'fill' }],
  ['both with separate colors', { fillMode: 'both' }],
  ['both with matching colors', { fillMode: 'both', fillColor: '#334455' }],
  ['both with missing fill', { fillMode: 'both', fillColor: undefined }],
  ['mask reveal', { fillMode: 'both', maskReveal: true, revealed: false }],
];

function expectedShape(source: ShapeStrokeData, patch: Partial<BrushPreset>): ShapeStrokeData {
  const next = { ...source };
  if (patch.size !== undefined) next.strokeWidth = patch.size;
  if (patch.opacity !== undefined) next.opacity = patch.opacity;
  if (patch.color !== undefined) {
    if (source.maskReveal || source.fillMode === 'fill') next.fillColor = patch.color;
    else {
      next.strokeColor = patch.color;
      if (source.fillMode === 'both' && (!source.fillColor || source.fillColor === source.strokeColor)) next.fillColor = patch.color;
    }
  }
  return next;
}

describe('shape selection styles and live canvas preview', () => {
  it.each(shapeCases)('reads actual %s style and ignores handwriting-only preview attributes', (_label, shape) => {
    const source = shapeStroke(shape);
    const color = source.shape!.maskReveal || source.shape!.fillMode === 'fill'
      ? source.shape!.fillColor || source.shape!.strokeColor : source.shape!.strokeColor;
    expect(describeSelectionBrush([source])).toMatchObject({ color, size: 5, opacity: .65 });
    expect(describeSelectionBrush([source], { color: '#ABCDEF', size: 8, opacity: .4, kind: 'neon', smoothing: .1 }))
      .toMatchObject({ color: '#ABCDEF', size: 8, opacity: .4, kind: source.brush.kind, smoothing: source.brush.smoothing });
    expect(applyStrokeBrushPatch(source, { kind: 'neon', smoothing: .2, pressureGamma: .5,
      engineeringSubMode: 'arrow', id: 'new', name: 'new' }, false)).toBe(source);
  });

  it.each(shapeCases)('previews and commits %s color, width and opacity through the wheel in one undo step', (_label, shape) => {
    vi.useFakeTimers();
    const source = shapeStroke(shape);
    const original = [source];
    mount(original);
    expect(expanded()).toBe(true);
    expect(document.querySelector('[data-orbital-selection-kinds]')).toBeNull();
    expect(element('[data-orbital-slider="smoothing"]').getAttribute('aria-disabled')).toBe('true');
    for (const attribute of ['size', 'opacity', 'hue']) {
      const control = element(`[data-orbital-slider="${attribute}"]`);
      expect(control.getAttribute('aria-disabled')).toBe('false');
      expect(fireEvent.wheel(control, { deltaY: -100, deltaMode: 0 })).toBe(false);
    }
    const patch = draft()!;
    expect(Object.keys(patch).sort()).toEqual(['color', 'opacity', 'size']);
    expect(patch.size).toBeGreaterThan(5);
    expect(patch.opacity).toBeGreaterThan(.65);
    expect(stored()).toEqual(original);
    expect(history()).toHaveLength(0);
    const preview = applyStrokeBrushPatch(source, patch, false);
    expect(preview.shape).toEqual(expectedShape(source.shape!, patch));
    expect(preview.brush).toEqual({ ...source.brush, ...patch });
    act(() => vi.advanceTimersByTime(350));
    expect(draft()).toBeNull();
    expect(stored()[0].shape).toEqual(preview.shape);
    expect(stored()[0].brush).toEqual(preview.brush);
    expectHistory(original, stored());
  });

  it.each(shapeCases)('reports and paints a selected %s shape from the real canvas while scrubbing', (_label, shape) => {
    const source = shapeStroke(shape);
    const paint = vi.spyOn(strokeRenderer, 'drawStroke').mockImplementation(noop);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      if (!(this as HTMLCanvasElement).classList.contains('ink-selected-strokes')) return null;
      return { canvas: this, resetTransform: noop, clearRect: noop, setTransform: noop } as unknown as CanvasRenderingContext2D;
    } as HTMLCanvasElement['getContext']);
    mount([source], [source.id], true);
    expect(element('.rpw-root').getAttribute('data-editing-selection')).toBe('true');
    expect(expanded()).toBe(true);
    for (const attribute of ['size', 'opacity', 'hue'] as const) {
      const original = stored();
      const before = original[0];
      const historyLength = history().length;
      paint.mockClear();
      const release = scrub(attribute, attribute === 'size' ? 40 : 30, false);
      expect(stored()).toEqual(original);
      expect(history()).toHaveLength(historyLength);
      const rendered = paint.mock.calls.filter(([ctx, ink]) => (ctx.canvas as HTMLCanvasElement).classList.contains('ink-selected-strokes') && ink.id === source.id).at(-1)?.[1];
      expect(rendered, `live ${attribute} shape`).toBeDefined();
      const channel = attribute === 'hue' ? 'color' : attribute;
      const patch = { [channel]: rendered!.brush[channel] };
      expect(rendered!.shape).toEqual(expectedShape(before.shape!, patch));
      expect(rendered!.shape).not.toEqual(before.shape);
      release();
      expect(stored()[0].shape).toEqual(rendered!.shape);
      expect(history()).toHaveLength(historyLength + 1);
      const edited = stored();
      act(() => state().undo(target));
      expect(stored()).toEqual(original);
      act(() => state().redo(target));
      expect(stored()).toEqual(edited);
    }
  });

  it('does not record no-op shape-only kind and smoothing patches', () => {
    const source = shapeStroke();
    mount([source]);
    act(() => state().updateSelectedStrokesBrush(target, [source.id], { kind: 'neon', smoothing: .2 }));
    expect(stored()[0]).toBe(source);
    expect(history()).toHaveLength(0);
  });
});
