// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Profiler, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider, useCanvasInteraction } from '../../canvas/canvasInteraction';
import { PdfWorkspace } from '../../pdf/PdfWorkspace';
import pdfStyles from '../../pdf/pdfWorkspace.css?raw';
import { useInkStore } from '../../store/useInkStore';
import { PRISM_ANGLE_MAX, PRISM_ANGLE_MIN, PRISM_STOPS } from '../colorWheelPalette';
import {
  applyViewportGuard, clampOrbCenter, computeOrbitalExtent, loadStoredWheelAnchor, mirrorStoredAnchor,
  ORBITAL_GEOMETRY as orbit, ORBITAL_ORIENTATIONS, orbitalPoint, orbitalPosition, orbitalSpectrum,
  PEN_WHEEL_STORAGE_KEY, projectOrbitalAngle, resolvePenWheelTarget, resolveStoredAnchor, saveStoredWheelAnchor,
  selectOrbitalOrientation, snapOrbCenterToEdges, type OrbitalOrientation,
} from '../orbitalOrientation';
import {
  computePdfBarDodgeOffset, getPenWheelObstacle, subscribePenWheelObstacle, type ViewportRect,
} from '../penWheelGeometryBus';
import { RadialPenWheel } from '../RadialPenWheel';
import type { CanvasTargetId } from '../../types/ink';
import wheelStyles from '../radialWheel.css?raw';

vi.mock('../../pdf/pdfLoader', () => ({
  loadPdf: () => ({
    promise: Promise.resolve({ numPages: 1, getPage: async () => ({
      getViewport: ({ scale }: { scale: number }) => ({ width: 640 * scale, height: 360 * scale }),
      render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }), cleanup: vi.fn(),
    }) }),
    destroy: async () => undefined,
  }),
}));

vi.mock('../../canvas/InkCanvas', () => ({ InkCanvas: () => <div className="ink-canvas" /> }));

const safe = { left: 0, top: 64, right: 1000, bottom: 800 };
const orientations = [
  ['up-left', 952, 752], ['up-right', 48, 752], ['down-left', 952, 112], ['down-right', 48, 112],
  ['left', 952, 432], ['right', 48, 432], ['up', 500, 752], ['down', 500, 112],
] as const;
const source = { id: 'dodge-pdf', name: 'Dodge.pdf', bytes: new Uint8Array() };
const noop = () => undefined;
const dragId = 27;

function element<T extends Element = HTMLElement>(selector: string) {
  const match = document.querySelector<T>(selector);
  expect(match, selector).not.toBeNull();
  return match!;
}

const primary = () => element<HTMLButtonElement>('[data-orbital-primary]');
const wheel = () => element('.rpw-root');
const obstacle = () => {
  const current = getPenWheelObstacle();
  expect(current).not.toBeNull();
  return current!;
};

function dispatchPointer(target: Element | Window, type: string, clientX: number, clientY: number, pointerId = dragId) {
  fireEvent(target, new PointerEvent(type, {
    bubbles: true, cancelable: true, pointerType: 'pen', pointerId, clientX, clientY,
    button: type === 'pointermove' ? -1 : 0, buttons: type === 'pointerup' ? 0 : 1,
  }));
}

function startDrag(target: HTMLElement = primary()) {
  const { cx, cy } = obstacle();
  dispatchPointer(target, 'pointerdown', cx, cy);
  return { cx, cy };
}

function moveDrag(cx: number, cy: number) {
  dispatchPointer(window, 'pointermove', cx, cy);
}

function finishDrag(cx: number, cy: number) {
  dispatchPointer(window, 'pointerup', cx, cy);
}

function dragTo(cx: number, cy: number, button = primary()) {
  startDrag(button);
  moveDrag(cx, cy);
  finishDrag(cx, cy);
  fireEvent.click(button, { detail: 1 });
}

function mount(children?: ReactNode, onWheelRender = noop) {
  return render(<CanvasInteractionProvider onOpenPdf={noop}>
    <header className="ink-top-bar" />
    <div className="ink-workspace" style={{ position: 'relative' }}>
      {children}
      <Profiler id="Wheel" onRender={onWheelRender}>
        <RadialPenWheel historyTarget="board:dodge" />
      </Profiler>
    </div>
  </CanvasInteractionProvider>);
}

function areaOfOverlap(a: ViewportRect, b: ViewportRect) {
  return Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
    Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
}

let workspace: DOMRect;
let sidebar: DOMRect;
let pdfPane: DOMRect;
let webPane: DOMRect;

beforeEach(() => {
  window.localStorage.removeItem(PEN_WHEEL_STORAGE_KEY);
  const initial = useInkStore.getInitialState();
  useInkStore.setState({ ...initial, activePdfDocId: source.id, scratchpadOpen: false,
    themeSettings: { ...initial.themeSettings, uiScale: 100 },
    workspaceSettings: { ...initial.workspaceSettings, handedness: 'right' },
  }, true);
  workspace = new DOMRect(0, 0, 1000, 800);
  sidebar = new DOMRect();
  pdfPane = workspace;
  webPane = new DOMRect();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: noop, removeEventListener: noop }));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const measured = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.matches('.ink-workspace')) return workspace;
    if (this.matches('.ink-top-bar')) return new DOMRect(0, 0, workspace.width, 64);
    if (this.matches('#workspace-explorer')) return sidebar;
    if (this.matches('.web-pane-workspace')) return webPane;
    if (this.matches('.pdf-scroll-stage')) return pdfPane;
    if (this.matches('.pdf-quick-jump')) {
      const dodge = Number.parseFloat(this.style.getPropertyValue('--pdf-jump-dodge-x')) || 0;
      return new DOMRect(pdfPane.left + (pdfPane.width - 160) / 2 + dodge, pdfPane.bottom - 14 - 36, 160, 36);
    }
    if (this.matches('.rpw-stage')) {
      const { left, top, right, bottom, width, height } = this.style;
      const w = Number.parseFloat(width);
      const h = Number.parseFloat(height);
      return new DOMRect(
        left ? workspace.left + Number.parseFloat(left) : workspace.right - Number.parseFloat(right || '0') - w,
        top ? workspace.top + Number.parseFloat(top) : workspace.bottom - Number.parseFloat(bottom || '0') - h,
        w, h,
      );
    }
    return measured.call(this);
  });
  const offsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')!.get!;
  const offsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')!.get!;
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.matches('.pdf-quick-jump') ? 160 : offsetWidth.call(this);
  });
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.matches('.pdf-quick-jump') ? 36 : offsetHeight.call(this);
  });
});

afterEach(async () => {
  cleanup();
  await useInkStore.getState().flushPersistence();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('orbital orientation and free anchors', () => {
  it.each(orientations)('selects %s at (%i, %i)', (orientation, x, y) => {
    expect(selectOrbitalOrientation(x, y, safe, 1)).toBe(orientation);
  });

  it('uses available space and resolves exact interior ties by handedness', () => {
    expect(selectOrbitalOrientation(350, 540, safe, 1)).toBe('up-right');
    expect(selectOrbitalOrientation(650, 300, safe, 1, 'left')).toBe('down-left');
    expect(selectOrbitalOrientation(500, 432, safe, 1)).toBe('up-left');
    expect(selectOrbitalOrientation(500, 432, safe, 1, 'left')).toBe('up-right');
    expect(selectOrbitalOrientation(180, 140, { left: 0, top: 0, right: 1000, bottom: 280 }, 1)).toBe('right');
  });

  it('only snaps each axis at the inclusive 28 px threshold', () => {
    expect(snapOrbCenterToEdges(76, 450, safe, 1)).toEqual({ x: 48, y: 450,
      anchor: { rx: 0, ry: 338 / 640, edgeX: 'left', edgeY: null },
    });
    expect(snapOrbCenterToEdges(924, 724, safe, 1)).toEqual({ x: 952, y: 752,
      anchor: { rx: 1, ry: 1, edgeX: 'right', edgeY: 'bottom' },
    });
    const free = snapOrbCenterToEdges(77, 141, safe, 1);
    expect(free).toMatchObject({ x: 77, y: 141, anchor: { edgeX: null, edgeY: null } });
    expect(resolveStoredAnchor(free.anchor, safe, 1)).toEqual({ x: 77, y: 141 });
    expect(clampOrbCenter(-20, 900, safe, 1)).toEqual({ x: 48, y: 752 });
  });

  it('restores proportional and edge anchors inside resized or narrower safe bounds', () => {
    const anchor = { rx: .25, ry: .5, edgeX: null, edgeY: 'bottom' } as const;
    expect(resolveStoredAnchor(anchor, safe, 1)).toEqual({ x: 274, y: 752 });
    expect(resolveStoredAnchor(anchor, { left: 200, right: 800, top: 90, bottom: 500 }, .5))
      .toEqual({ x: 362, y: 476 });
    expect(resolveStoredAnchor(anchor, { left: 90, right: 110, top: 90, bottom: 110 }, 1))
      .toEqual({ x: 100, y: 100 });
    expect(mirrorStoredAnchor({ ...anchor, edgeX: 'left' }))
      .toEqual({ ...anchor, rx: .75, edgeX: 'right' });
  });

  it('round-trips the anchor and tolerates corrupt cached values', () => {
    const { anchor } = snapOrbCenterToEdges(405, 475, safe, 1);
    saveStoredWheelAnchor(anchor);
    expect(loadStoredWheelAnchor()).toEqual(anchor);
    window.localStorage.setItem(PEN_WHEEL_STORAGE_KEY, '{');
    expect(loadStoredWheelAnchor()).toBeNull();
    window.localStorage.setItem(PEN_WHEEL_STORAGE_KEY, '{"rx":"bad", "ry":0.5}');
    expect(loadStoredWheelAnchor()).toBeNull();
    saveStoredWheelAnchor(null);
    expect(window.localStorage.getItem(PEN_WHEEL_STORAGE_KEY)).toBeNull();
  });

  it('temporarily shifts detail tracks inside the 8 px margin and restores the same dock on collapse', () => {
    const docked = { x: 360, y: 440 };
    const detail = applyViewportGuard(docked.x, docked.y, 'up-left', 'detail', safe, 1);
    const extent = computeOrbitalExtent('up-left', 'detail', 1);
    expect(detail.shifted).toBe(true);
    expect(detail.cx + extent.minX).toBeGreaterThanOrEqual(safe.left + 8);
    expect(detail.cx + extent.maxX).toBeLessThanOrEqual(safe.right - 8);
    expect(detail.cy + extent.minY).toBeGreaterThanOrEqual(safe.top + 8);
    expect(detail.cy + extent.maxY).toBeLessThanOrEqual(safe.bottom - 8);
    expect(applyViewportGuard(docked.x, docked.y, 'up-left', 'daily', safe, 1))
      .toEqual({ cx: docked.x, cy: docked.y, shifted: false });
  });

  it.each(orientations)('inverts scaled slider and prism angles in %s', (orientation) => {
    const spec = ORBITAL_ORIENTATIONS[orientation];
    const scale = .74;
    const stageRect = new DOMRect(96, 127, spec.planeW * scale, spec.planeH * scale);
    for (const [radius, start, end] of [[orbit.size, ...spec.sliderRange], [orbit.prism, PRISM_ANGLE_MIN, PRISM_ANGLE_MAX]]) {
      const project = (angle: number) => {
        const { x, y } = orbitalPoint(radius, angle, orientation);
        return projectOrbitalAngle(stageRect.left + (spec.originX + x) * scale,
          stageRect.top + (spec.originY + y) * scale, stageRect, scale, orientation, start, end);
      };
      const angles = [start, start + 10, (start + end) / 2, end - 10, end];
      const projected = angles.map(project);
      projected.forEach((angle, index) => expect(angle).toBeCloseTo(angles[index], 9));
      expect(projected).toEqual([...projected].sort((a, b) => a - b));
      expect(project(start - 5)).toBe(start);
      expect(project(end + 5)).toBe(end);
    }
    const gradient = orbitalSpectrum(orientation);
    const stops = [...gradient.matchAll(/(#[0-9A-F]+) ([\d.]+)deg/g)];
    const angles = stops.map(([, , angle]) => Number(angle));
    const expectedStops = spec.dir === -1 ? [...PRISM_STOPS].reverse() : PRISM_STOPS;
    expect(stops.map(([, hex]) => hex)).toEqual(expectedStops.map(({ hex }) => hex));
    expect(angles.every((value, index) => value >= 0 && value < 360 && (index === 0 || value > angles[index - 1]))).toBe(true);
    if (orientation === 'up-left' || orientation === 'up-right') {
      expect(gradient).toMatch(/^conic-gradient\(at /);
    } else {
      const from = ((spec.baseDeg + spec.dir * 45 - 90) % 360 + 360) % 360;
      expect(gradient).toContain(`from ${from}deg at ${spec.originX}px ${spec.originY}px in srgb`);
      expect(angles).toEqual(expectedStops.map(({ angle }) => 180 + spec.dir * (angle - 45)));
    }
  });
});

describe('wheel and page bar in the DOM', () => {
  it('keeps a <6 px gesture a click and makes a 6 px gesture a drag without toggling', () => {
    mount();
    const button = primary();
    const capture = vi.fn();
    Object.assign(button, { setPointerCapture: capture });
    const { cx, cy } = startDrag(button);
    expect(capture).toHaveBeenCalledWith(dragId);
    moveDrag(cx - 5, cy);
    expect(wheel().dataset.dragging).toBeUndefined();
    finishDrag(cx - 5, cy);
    fireEvent.click(button, { detail: 1 });
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(loadStoredWheelAnchor()).toBeNull();
    fireEvent.click(button);
    const next = startDrag(button);
    moveDrag(next.cx - 6, next.cy);
    expect(wheel().dataset.dragging).toBe('true');
    expect(obstacle().dragging).toBe(true);
    finishDrag(next.cx - 6, next.cy);
    fireEvent.click(button, { detail: 1 });
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(loadStoredWheelAnchor()).toMatchObject({ edgeX: 'right', edgeY: 'bottom' });
  });

  it.each(['select-lasso', 'pan'] as const)('drags the disabled primary orb with %s and ignores a short tap', (tool) => {
    mount();
    act(() => useInkStore.getState().setActiveTool(tool));
    const button = primary();
    expect(button.disabled).toBe(true);
    const handle = element('[data-orbital-primary-drag="true"]');
    expect(handle.getAttribute('aria-hidden')).toBe('true');
    expect(handle.style.cssText).toBe(button.style.cssText);

    const { cx, cy } = startDrag(handle);
    moveDrag(cx - 5, cy);
    dispatchPointer(handle, 'pointerup', cx - 5, cy);
    fireEvent.click(handle, { detail: 1 });
    expect(obstacle()).toMatchObject({ cx, cy, dragging: false });
    expect(loadStoredWheelAnchor()).toBeNull();
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(element('.orb-expanded').dataset.open).toBe('false');

    startDrag(handle);
    moveDrag(cx - 6, cy);
    expect(obstacle().dragging).toBe(true);
    moveDrag(390, 480);
    expect(obstacle()).toMatchObject({ cx: 390, cy: 480, dragging: true });
    finishDrag(390, 480);
    expect(obstacle()).toMatchObject({ cx: 390, cy: 480, dragging: false });
    expect(loadStoredWheelAnchor()).toMatchObject({ edgeX: null, edgeY: null });

    startDrag(handle);
    moveDrag(76, 449);
    expect(obstacle()).toMatchObject({ cx: 76, cy: 449, dragging: true });
    expect(wheel().dataset.orientation).toBe('right');
    finishDrag(76, 449);
    expect(obstacle()).toMatchObject({ cx: 48, cy: 449, dragging: false });
    expect(loadStoredWheelAnchor()).toMatchObject({ edgeX: 'left', edgeY: null });
  });

  it('persists a free drop, responds to sidebar and resize, mirrors it, and resets from the menu', () => {
    const mounted = mount(<aside id="workspace-explorer" />);
    dragTo(390, 480);
    expect(obstacle()).toMatchObject({ cx: 390, cy: 480, dragging: false });
    expect(wheel().dataset.repositioned).toBe('true');
    expect(element('.rpw-controls').style.right).toBe('24px');
    const anchor = loadStoredWheelAnchor();
    expect(anchor).toMatchObject({ edgeX: null, edgeY: null });
    mounted.unmount();
    expect(getPenWheelObstacle()).toBeNull();
    mount(<aside id="workspace-explorer" />);
    expect(obstacle()).toMatchObject({ cx: 390, cy: 480 });

    workspace = new DOMRect(0, 0, 900, 700);
    sidebar = new DOMRect(0, 64, 140, 636);
    fireEvent(window, new Event('resize'));
    const resized = { left: 140, top: 64, right: 900, bottom: 700 };
    const { x, y } = resolveStoredAnchor(anchor!, resized, 1);
    expect(obstacle().cx).toBeCloseTo(x);
    expect(obstacle().cy).toBeCloseTo(y);
    fireEvent.click(screen.getByRole('button', { name: '切换左手 / 右手镜像' }));
    expect(loadStoredWheelAnchor()).toEqual(mirrorStoredAnchor(anchor!));
    expect(obstacle().cx).toBeCloseTo(resized.left + resized.right - x);
    expect(element('.rpw-controls').style.left).toBe('164px');
    fireEvent.click(screen.getByRole('button', { name: '更多工具与笔盒设置' }));
    fireEvent.click(screen.getByText('复位笔轮位置'));
    expect(loadStoredWheelAnchor()).toBeNull();
    expect(wheel().dataset.repositioned).toBeUndefined();
    expect(wheel().dataset.orientation).toBe('up-right');
    expect(element('.rpw-stage').style.left).toBe('140px');
  });

  it('drags the compact orb and cancels safely on pointer cancellation and window blur', () => {
    mount();
    fireEvent.click(screen.getByRole('button', { name: '折叠环形笔轮' }));
    const compact = element<HTMLButtonElement>('.rpw-compact-orb');
    for (const cancel of [() => dispatchPointer(window, 'pointercancel', 450, 460), () => fireEvent.blur(window)]) {
      startDrag(compact);
      moveDrag(450, 460);
      expect(wheel().dataset.dragging).toBe('true');
      cancel();
      expect(wheel().dataset.dragging).toBeUndefined();
      expect(loadStoredWheelAnchor()).toBeNull();
    }
    dragTo(75, 449, compact);
    expect(loadStoredWheelAnchor()).toMatchObject({ edgeX: 'left', edgeY: null });
    expect(obstacle()).toMatchObject({ cx: 48, cy: 449 });
    expect(wheel().dataset.orientation).toBe('right');
    expect(element('.rpw-compact-orb')).toBe(compact);
  });

  it('restores the dock when closing Track 5 and scales a side fan to a short viewport', () => {
    const anchor = snapOrbCenterToEdges(952, 304, safe, 1).anchor;
    saveStoredWheelAnchor(anchor);
    mount();
    const daily = obstacle();
    expect(wheel().dataset.orientation).toBe('left');
    fireEvent.click(element('[data-wheel-slot="0"]'));
    const detail = obstacle();
    expect(detail.cx).toBe(daily.cx);
    expect(detail.cy).toBeGreaterThan(daily.cy);
    expect(detail.union.top).toBeCloseTo(safe.top + 8);
    expect(loadStoredWheelAnchor()).toEqual(anchor);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(obstacle()).toEqual(daily);

    workspace = new DOMRect(0, 0, 1000, 500);
    fireEvent(window, new Event('resize'));
    dragTo(950, 282);
    expect(wheel().dataset.orientation).toBe('left');
    expect(element('.rpw-stage').getBoundingClientRect().height).toBeLessThan(600);
    fireEvent.click(primary());
    const { union } = obstacle();
    expect(union.top).toBeGreaterThanOrEqual(72);
    expect(union.bottom).toBeLessThanOrEqual(492);
  });

  it.each(orientations)('renders upright, spaced labels and monotonic DOM sliders in %s', (orientation: OrbitalOrientation, x, y) => {
    saveStoredWheelAnchor(snapOrbCenterToEdges(x, y, safe, 1).anchor);
    mount();
    fireEvent.click(primary());
    expect(wheel().dataset.orientation).toBe(orientation);
    expect(wheel().dataset.repositioned).toBe('true');
    expect(element('.rpw-stage').dataset.positioned).toBe('true');
    expect(wheelStyles.match(/\.orb-value\s*\{([^}]+)\}/)?.[1]).not.toMatch(/transform|rotate/);
    const spec = ORBITAL_ORIENTATIONS[orientation];
    const labels = [...document.querySelectorAll<HTMLElement>('.orb-value')];
    expect(labels.map((label) => label.firstChild?.textContent)).toEqual(['粗细', '不透明', '平滑']);
    const topOffsets = labels.map((label, index) => {
      const radius = [orbit.size, orbit.opacity, orbit.smoothing][index];
      const endpoint = orbitalPosition(radius, spec.sliderRange[1], orientation);
      expect(label.style.transform).toBe('');
      expect(label.style.rotate).toBe('');
      const side = spec.labelAlign === 'left' ? endpoint.left + 10 : spec.planeW - endpoint.left + 10;
      expect(Number.parseFloat(label.style[spec.labelAlign])).toBeCloseTo(side);
      const top = Number.parseFloat(label.style.top);
      expect(top).toBeCloseTo(endpoint.top - 7);
      const left = spec.labelAlign === 'left' ? side : spec.planeW - side - 92;
      for (const [radius, angle, halfWidth] of [[orbit.tools, 5, 29], [orbit.tools, 85, 29],
        [orbit.history, 17, 30], [orbit.history, 71, 30]]) {
        const control = orbitalPosition(radius, angle, orientation);
        const dx = Math.max(left - control.left, control.left - left - 92, 0);
        const dy = Math.max(top - control.top, control.top - top - 14, 0);
        expect(Math.hypot(dx, dy)).toBeGreaterThanOrEqual(halfWidth);
      }
      return top;
    });
    expect(Math.abs(topOffsets[0] - topOffsets[1])).toBeGreaterThanOrEqual(17);
    expect(Math.abs(topOffsets[1] - topOffsets[2])).toBeGreaterThanOrEqual(17);

    const size = element<SVGPathElement>('[data-orbital-slider="size"]');
    const hue = element<SVGPathElement>('[data-orbital-slider="hue"]');
    const stage = element('.rpw-stage').getBoundingClientRect();
    const scale = stage.width / spec.planeW;
    const gesture = (control: SVGPathElement, radius: number, start: number, end: number) => {
      const steps = ['pointerdown', 'pointermove', 'pointerup'];
      return steps.map((event, index) => {
        const angle = start + (end - start) * index / (steps.length - 1);
        const point = orbitalPosition(radius, angle, orientation);
        dispatchPointer(index === 0 ? control : window, event, stage.left + point.left * scale, stage.top + point.top * scale);
        return Number(control.getAttribute('aria-valuenow'));
      });
    };
    const sizeValues = gesture(size, orbit.size, ...spec.sliderRange);
    expect(sizeValues[0]).toBeGreaterThan(sizeValues[1]);
    expect(sizeValues[1]).toBeGreaterThan(sizeValues[2]);
    const hueValues = gesture(hue, orbit.prism, PRISM_ANGLE_MIN, PRISM_ANGLE_MAX);
    expect(hueValues[0]).toBeCloseTo(PRISM_ANGLE_MIN);
    expect(hueValues[1]).toBeCloseTo(45);
    expect(hueValues[2]).toBeCloseTo(PRISM_ANGLE_MAX);
  });

  it('leaves the geometry bus and wheel render idle while writing', () => {
    function WritingButton() {
      const { isWriting, setWriting } = useCanvasInteraction();
      return <button onClick={() => setWriting(!isWriting())}>Toggle writing</button>;
    }
    const renders = vi.fn();
    mount(<WritingButton />, renders);
    const latest = obstacle();
    const initialRenders = renders.mock.calls.length;
    const published = vi.fn();
    const unsubscribe = subscribePenWheelObstacle(published);
    try {
      const toggleWriting = screen.getByText('Toggle writing');
      fireEvent.click(toggleWriting);
      expect(wheel().classList.contains('is-writing')).toBe(true);
      dispatchPointer(primary(), 'pointerdown', latest.cx, latest.cy);
      moveDrag(500, 500);
      finishDrag(500, 500);
      workspace = new DOMRect(0, 0, 900, 800);
      fireEvent(window, new Event('resize'));
      expect(wheel().dataset.dragging).toBeUndefined();
      expect(getPenWheelObstacle()).toBe(latest);
      expect(published).not.toHaveBeenCalled();
      expect(renders).toHaveBeenCalledTimes(initialRenders);
      fireEvent.click(toggleWriting);
      expect(obstacle().cx).toBe(852);
    } finally {
      unsubscribe();
    }
  });

  it('dodges a bottom-center drag and returns to center without committing an extra PDF render', async () => {
    const renders = vi.fn();
    await act(async () => {
      mount(<Profiler id="PDF" onRender={renders}>
        <PdfWorkspace source={source} zoom={1} setZoom={noop} registerFit={noop} onOpen={noop} readOnly />
      </Profiler>);
      await import('../../pdf/pdfLoader');
    });
    const bar = element('.pdf-quick-jump');
    expect(pdfStyles).toMatch(/\.pdf-quick-jump\.lg-control\s*\{[^}]*left:\s*50%/);
    expect(bar.dataset.dodgeX).toBe('0');
    expect(bar.getBoundingClientRect().left).toBe(420);
    expect(areaOfOverlap(bar.getBoundingClientRect(), obstacle().union)).toBe(0);
    const initialRenders = renders.mock.calls.length;

    startDrag();
    moveDrag(500, 752);
    expect(wheel().dataset.orientation).toBe('up');
    expect(bar.dataset.dodgingLive).toBe('true');
    expect(bar.dataset.dodgeImmediate).toBe('true');
    expect(Number(bar.dataset.dodgeX)).not.toBe(0);
    expect(areaOfOverlap(bar.getBoundingClientRect(), obstacle().union)).toBe(0);
    finishDrag(500, 752);
    fireEvent.click(primary(), { detail: 1 });
    expect(bar.dataset.dodgingLive).toBeUndefined();
    expect(areaOfOverlap(bar.getBoundingClientRect(), obstacle().union)).toBe(0);

    dragTo(500, 270);
    expect(bar.style.getPropertyValue('--pdf-jump-dodge-x')).toBe('0px');
    expect(bar.dataset.dodgeX).toBe('0');
    expect(bar.getBoundingClientRect().left).toBe(420);
    expect(renders).toHaveBeenCalledTimes(initialRenders);
  });
});

describe('page bar obstacle solver', () => {
  it('prefers the full union, uses the shortest offset, and breaks ties away from the wheel center', () => {
    const bar = { left: 350, right: 450, top: 260, bottom: 290 };
    const pane = { left: 0, right: 800, top: 0, bottom: 300 };
    const union = { left: 368, right: 432, top: 250, bottom: 290 };
    const wheel = { cx: 390, cy: 270, union, rects: [union], dragging: false };
    expect(computePdfBarDodgeOffset(bar, pane, null)).toBe(0);
    expect(computePdfBarDodgeOffset(bar, pane, wheel)).toBe(98);
    const moved = { ...union, left: 410, right: 474 };
    expect(computePdfBarDodgeOffset(bar, pane, { ...wheel, cx: 442, union: moved, rects: [moved] })).toBe(-56);
    expect(computePdfBarDodgeOffset(bar, pane, { ...wheel, union: { ...union, top: 50, bottom: 150 } })).toBe(0);
  });

  it('uses the vertically relevant rectangles when the full union cannot fit on either side', () => {
    const bar = { left: 100, right: 200, top: 260, bottom: 290 };
    const pane = { left: 0, right: 300, top: 0, bottom: 300 };
    const union = { left: 20, right: 280, top: 100, bottom: 290 };
    const rects = [{ ...union, bottom: 180 }, { left: 100, right: 140, top: 250, bottom: 290 }];
    const offset = computePdfBarDodgeOffset(bar, pane, { cx: 120, cy: 270, union, rects, dragging: true });
    expect(offset).toBe(56);
    const dodge = { ...bar, left: bar.left + offset, right: bar.right + offset };
    expect(rects.map((rect) => areaOfOverlap(dodge, rect))).toEqual([0, 0]);
  });
});

describe('web pane native child webview dodging', () => {
  it('keeps the orbital wheel, controls, and collapsed compact orb inside the left PDF pane when a right WebPane is open', () => {
    webPane = new DOMRect(500, 64, 500, 736);
    mount(<section className="web-pane-workspace" />);

    expect(element<HTMLElement>('.rpw-stage').style.right).toBe('500px');
    expect(element<HTMLElement>('.rpw-controls').style.left).toBe('24px');
    expect(obstacle().union.right).toBeLessThanOrEqual(500);

    // Collapsing the wheel must keep the restore orb strictly inside the left PDF pane,
    // never occluded behind the right-side native child WebView.
    fireEvent.click(element('.rpw-collapse'));
    expect(document.querySelector('.rpw-controls')).toBeNull();
    const compactOrb = element<HTMLButtonElement>('.rpw-compact-orb');
    expect(element<HTMLElement>('.rpw-stage').style.right).toBe('500px');
    expect(obstacle().cx).toBeLessThan(500);
    expect(obstacle().union.right).toBeLessThanOrEqual(500);

    // Clicking the visible compact orb restores both the wheel and the 3 controls.
    fireEvent.click(compactOrb);
    expect(element('.rpw-controls')).toBeTruthy();
    expect(element<HTMLElement>('.rpw-stage').style.right).toBe('500px');

    // Mirroring keeps both the wheel (left) and the 3 controls (right of PDF pane) out of the WebPane.
    fireEvent.click(screen.getByRole('button', { name: '切换左手 / 右手镜像' }));
    expect(element<HTMLElement>('.rpw-stage').style.left).toBe('0px');
    expect(element<HTMLElement>('.rpw-controls').style.right).toBe('524px');
  });

  it('suppresses positioned-stage transitions on mount and pane-switch layout changes', async () => {
    saveStoredWheelAnchor(snapOrbCenterToEdges(952, 752, safe, 1).anchor);
    mount();

    expect(wheel().dataset.positioned).toBe('true');
    expect(wheel().dataset.positionTransitionReady).toBeUndefined();
    expect(wheelStyles).toMatch(/\.rpw-root\[data-position-transition-ready="true"\] \.rpw-stage\[data-positioned="true"\]\s*\{\s*transition:\s*left 240ms/);
    await act(async () => { await new Promise<void>((resolve) => requestAnimationFrame(() => resolve())); });
    expect(wheel().dataset.positionTransitionReady).toBe('true');

    workspace = new DOMRect(200, 0, 800, 800);
    fireEvent(window, new Event('resize'));
    expect(wheel().dataset.positionTransitionReady).toBeUndefined();
  });

  it('retains the last writable pane target while a visible video pane has focus', () => {
    const pdfTarget = 'pdf:three-pane-pdf:page:1' as CanvasTargetId;
    const canvasTarget = 'board:three-pane-canvas' as CanvasTargetId;
    const visibleTargets = [pdfTarget, canvasTarget] as const;
    expect(resolvePenWheelTarget('canvas', canvasTarget, undefined, visibleTargets)).toBe(canvasTarget);
    const videoFocusTarget = resolvePenWheelTarget('video', null, canvasTarget, visibleTargets);
    expect(videoFocusTarget).toBe(canvasTarget);
    expect(resolvePenWheelTarget('video', null, undefined, visibleTargets)).toBe(pdfTarget);
    expect(resolvePenWheelTarget('video', null, canvasTarget, [])).toBeUndefined();

    const { rerender } = render(<CanvasInteractionProvider onOpenPdf={noop}>
      <div className="ink-workspace" style={{ position: 'relative' }}>
        <div data-pane-kind="pdf" />
        <div data-pane-kind="video" />
        <div data-pane-kind="canvas" />
        {resolvePenWheelTarget('canvas', canvasTarget, undefined, visibleTargets) &&
          <RadialPenWheel historyTarget={canvasTarget} />}
      </div>
    </CanvasInteractionProvider>);
    const mountedWheel = wheel();
    rerender(<CanvasInteractionProvider onOpenPdf={noop}>
      <div className="ink-workspace" style={{ position: 'relative' }}>
        <div data-pane-kind="pdf" />
        <div data-pane-kind="video" data-focused="true" />
        <div data-pane-kind="canvas" />
        {videoFocusTarget && <RadialPenWheel historyTarget={videoFocusTarget} />}
      </div>
    </CanvasInteractionProvider>);
    expect(wheel()).toBe(mountedWheel);
    expect(wheel().isConnected).toBe(true);
    expect(wheel().getAttribute('aria-hidden')).toBeNull();
  });

  it('clamps a previously persisted right-edge wheel anchor inside the left PDF pane on reload', () => {
    const legacyRightAnchor = snapOrbCenterToEdges(952, 752, safe, 1).anchor;
    saveStoredWheelAnchor(legacyRightAnchor);
    webPane = new DOMRect(500, 64, 500, 736);
    mount(<section className="web-pane-workspace" />);

    expect(obstacle().cx).toBeLessThan(500);
    expect(obstacle().union.right).toBeLessThanOrEqual(500);

    fireEvent.click(element('.rpw-collapse'));
    expect(element('.rpw-compact-orb')).toBeTruthy();
    expect(obstacle().cx).toBeLessThan(500);
  });

  it('lifts the wheel, controls, and compact orb above a full-width bottom WebPane without collapsing scale', () => {
    webPane = new DOMRect(0, 440, 1000, 360);
    mount(<section className="web-pane-workspace" />);

    expect(element<HTMLElement>('.rpw-stage').style.bottom).toBe('360px');
    expect(element<HTMLElement>('.rpw-controls').style.bottom).toBe('384px');
    expect(obstacle().cy).toBeLessThan(440);
    expect(obstacle().union.bottom).toBeLessThanOrEqual(440);

    fireEvent.click(element('.rpw-collapse'));
    expect(element('.rpw-compact-orb')).toBeTruthy();
    expect(element<HTMLElement>('.rpw-stage').style.bottom).toBe('360px');
    expect(obstacle().cy).toBeLessThan(440);
  });
});
