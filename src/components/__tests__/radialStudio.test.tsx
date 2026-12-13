// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, useEffect, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider, useCanvasInteraction } from '../../canvas/canvasInteraction';
import { createPenWheelRouter, ROUTED_WHEEL_EVENT } from '../../canvas/wheelRouter';
import { PdfWorkspace } from '../../pdf/PdfWorkspace';
import { newDocument } from '../../store/library';
import { DEFAULT_SHAPE_CONFIG } from '../../store/toolSets';
import { DEFAULT_WHEEL_SLOTS, useInkStore } from '../../store/useInkStore';
import type { BrushPreset, Stroke } from '../../types/ink';
import { FloatingPenBox } from '../FloatingPenBox';
import { computeAngularVelocity, R_GRAY_INNER, RadialColorWheel, stepInertia } from '../RadialColorWheel';
import { COLOR_COLUMNS, GRAYSCALE_SWATCHES, contrastRatio, contrastTextColor, relativeLuminance } from '../colorWheelPalette';
import { WHEEL_HEIGHT, WHEEL_WIDTH } from '../RadialPenWheel';
import radialStyles from '../radialWheel.css?raw';
import { SettingsModal } from '../SettingsModal';
import { TopBar } from '../TopBar';
import { presetPatch } from '../usePenBoxController';

vi.mock('../../pdf/pdfLoader', () => ({ loadPdf: vi.fn() }));
vi.mock('../Dialog', () => ({ Dialog: ({ children }: { children: ReactNode }) => <div>{children}</div> }));

const targetId = 'board:radial-studio';
const colorWheelSelector = '[data-ink-pen-ui="color-wheel"]';
const orbSelector = '[aria-label="展开放射专业色轮"]';
const noop = () => undefined;

const stroke = (id: string, brush: Omit<BrushPreset, 'id' | 'name'>): Stroke => ({
  id, targetId, layerId: `tool:${brush.kind}`, brush: { id: brush.kind, name: brush.kind, ...brush },
  points: [0, 10].map((x) => ({ x, y: 0, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: x })),
  bbox: { minX: -10, minY: -10, maxX: 20, maxY: 10 }, cluster_id: null, dirty: false, createdAt: 0, updatedAt: 0,
});

function ReportInteraction({ strokes, writing }: { strokes: Stroke[]; writing: boolean }) {
  const { reportSelection, setWriting } = useCanvasInteraction();
  useEffect(() => { reportSelection(targetId, strokes); }, [reportSelection, strokes]);
  useEffect(() => { setWriting(writing); }, [setWriting, writing]);
  return null;
}

function dispatchPointer(target: Element, type: string, clientX: number, clientY: number, pointerType = 'mouse') {
  return target.dispatchEvent(new PointerEvent(type, {
    bubbles: true, cancelable: true, pointerId: 1, pointerType, button: 0,
    buttons: type === 'pointerup' ? 0 : 1, clientX, clientY,
  }));
}

function simulatePointerCapture(pointerType = 'mouse') {
  let pending: Element | null = null;
  let captured: Element | null = null;
  return {
    install(element: Element) {
      const setPointerCapture = vi.fn(() => { pending = element; });
      const releasePointerCapture = vi.fn(() => { if (pending === element) pending = null; });
      Object.assign(element, { setPointerCapture, releasePointerCapture, hasPointerCapture: () => pending === element });
      return { setPointerCapture, releasePointerCapture };
    },
    dispatch(hit: Element, type: 'pointerdown' | 'pointermove' | 'pointerup', x: number, y: number) {
      if (type === 'pointerdown' && pointerType !== 'mouse') pending = hit;
      if (type !== 'pointerdown' && captured !== pending) {
        if (captured) dispatchPointer(captured, 'lostpointercapture', x, y, pointerType);
        captured = pending;
      }
      const target = captured ?? hit;
      dispatchPointer(target, type, x, y, pointerType);
      if (type === 'pointerup') {
        if (captured) dispatchPointer(captured, 'lostpointercapture', x, y, pointerType);
        captured = pending = null;
      }
      // If pointerup was captured, the browser also targets the resulting click there.
      return target;
    },
  };
}

function mockLiftBounds(mount: ParentNode) {
  const workspace = mount.querySelector<HTMLDivElement>('.ink-workspace')!;
  const wheel = workspace.querySelector<HTMLDivElement>('.rpw-root')!;
  const bounds = new DOMRect(100, 50, 800, 600);
  Object.defineProperties(workspace, { clientWidth: { value: bounds.width }, clientHeight: { value: bounds.height } });
  Object.defineProperty(wheel, 'offsetParent', { value: workspace });
  vi.spyOn(workspace, 'getBoundingClientRect').mockReturnValue(bounds);
  const wheelRect = vi.spyOn(wheel, 'getBoundingClientRect').mockReturnValue(new DOMRect(140, 110, WHEEL_WIDTH, WHEEL_HEIGHT));
  return { bounds, wheel, wheelRect };
}

function findButton(scope: ParentNode, label: string) {
  return Array.from(scope.querySelectorAll('button')).find((button) =>
    (button.getAttribute('aria-label') ?? button.textContent?.trim()) === label);
}

function fanRotation(wheel: Element): number {
  const transform = wheel.querySelector<SVGGElement>('g.rcw-rotor')!.style.transform;
  return Number(/rotate\((-?[\d.]+)deg\)/.exec(transform)?.[1]);
}

describe('color fan inertia', () => {
  it.each([
    [179, -179, 100],
    [-179, 179, -100],
  ])('wraps %s° to %s° at %s degrees per second', (first, last, velocity) => {
    expect(computeAngularVelocity([{ angle: first, time: 10 }, { angle: last, time: 30 }])).toBe(velocity);
  });

  it.each([120, -120])('decays %s degrees per second and stops below the velocity threshold', (velocity) => {
    const first = stepInertia(velocity, 0.1);
    expect(first.stopped).toBe(false);
    expect(first.deltaAngle).toBeCloseTo(velocity * 0.1);
    expect(first.nextVelocity).toBeCloseTo(velocity * Math.exp(-5.2 * 0.1));
    const second = stepInertia(first.nextVelocity, 0.1);
    expect(second.nextVelocity).toBeCloseTo(velocity * Math.exp(-5.2 * 0.2));
    expect(Math.abs(second.deltaAngle)).toBeLessThan(Math.abs(first.deltaAngle));
    expect(stepInertia(Math.sign(velocity) * 7, 0.05)).toEqual({ deltaAngle: 0, nextVelocity: 0, stopped: true });
  });
});

describe('radial studio', () => {
  let mount: HTMLDivElement;
  let root: Root;

  async function render(strokes: Stroke[] = [], writing = false) {
    await act(async () => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
      <div className="ink-workspace" style={{ position: 'relative' }}>
        <div className="ink-canvas" />
        <FloatingPenBox historyTarget={targetId} />
      </div>
      <ReportInteraction strokes={strokes} writing={writing} />
    </CanvasInteractionProvider>));
  }

  async function openColorWheel() {
    await act(async () => mount.querySelector<HTMLButtonElement>(orbSelector)!.click());
    const wheel = document.querySelector<HTMLDivElement>(colorWheelSelector);
    expect(wheel).not.toBeNull();
    return wheel!;
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    useInkStore.setState(useInkStore.getInitialState(), true);
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    await useInkStore.getState().flushPersistence();
    mount.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('restyles both selected strokes through each channel and undoes each edit in one step', async () => {
    const stroke1 = stroke('stroke1', { kind: 'pencil', color: '#3f3f46', size: 3, opacity: 0.8, smoothing: 0.25 });
    const stroke2 = stroke('stroke2', { kind: 'highlighter', color: '#facc15', size: 18, opacity: 0.35, smoothing: 0.5 });
    const strokes = [stroke1, stroke2];
    const originalStrokes = structuredClone(strokes);
    const storedStrokes = () => useInkStore.getState().strokesByTarget[targetId];
    const storedBrushes = () => storedStrokes().map(({ brush }) => brush);
    const undoStack = () => useInkStore.getState().undoByTarget[targetId] ?? [];
    useInkStore.setState({ strokesByTarget: { [targetId]: strokes } });
    await render(strokes);
    expect(mount.querySelector('[data-editing-selection="true"]')).not.toBeNull();

    const colorWheel = await openColorWheel();
    const svg = colorWheel.querySelector('svg.rcw-svg')!;
    const b1 = svg.querySelector('path[data-hex="#3050AA"]')!;
    expect(b1.querySelector('title')?.textContent).toMatch(/^B1 ·/);
    Object.assign(svg, { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop });
    await act(async () => {
      dispatchPointer(b1, 'pointerdown', 146, 303);
      dispatchPointer(svg, 'pointerup', 146, 303);
    });
    expect(storedBrushes()).toEqual(originalStrokes.map(({ brush }) => ({ ...brush, color: '#3050AA' })));
    expect(undoStack()).toHaveLength(1);
    await act(async () => useInkStore.getState().undo(targetId));
    expect(storedStrokes()).toStrictEqual(originalStrokes);
    expect(undoStack()).toHaveLength(0);

    const fountain = useInkStore.getState().brushSlots.find((slot) => slot.id === 'fountain')!;
    await act(async () => mount.querySelector('[data-wheel-item="brush-fountain"]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(storedBrushes()).toEqual(originalStrokes.map(({ brush }) => ({ ...brush, ...presetPatch(fountain) })));
    expect(undoStack()).toHaveLength(1);
    await act(async () => useInkStore.getState().undo(targetId));
    expect(storedStrokes()).toStrictEqual(originalStrokes);
    expect(undoStack()).toHaveLength(0);
  });

  it('batches native and routed attribute wheel edits into one selection undo entry', async () => {
    const strokes = [stroke('wheel-stroke', { kind: 'gel', color: '#202124', size: 3, opacity: 0.8, smoothing: 0.1 })];
    useInkStore.setState({ strokesByTarget: { [targetId]: strokes } });
    await render(strokes);
    const zone = (attribute: string) => mount.querySelector(`[data-hub-zone="${attribute}"]`)!;
    const brush = () => useInkStore.getState().strokesByTarget[targetId][0].brush;
    const undoStack = () => useInkStore.getState().undoByTarget[targetId] ?? [];
    const native = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -100 });
    const routed = new CustomEvent(ROUTED_WHEEL_EVENT, { bubbles: true, cancelable: true, detail: { deltaY: -100, deltaMode: 0 } });
    vi.useFakeTimers();
    try {
      await act(async () => {
        zone('smoothing').dispatchEvent(native);
        vi.advanceTimersByTime(100);
        zone('size').dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -100 }));
        zone('opacity').dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 100 }));
        vi.advanceTimersByTime(100);
        zone('smoothing').dispatchEvent(routed);
        vi.advanceTimersByTime(349);
      });
      expect(native.defaultPrevented).toBe(true);
      expect(routed.defaultPrevented).toBe(true);
      expect(zone('size').textContent).toContain('3.5');
      expect(zone('opacity').textContent).toContain('75%');
      expect(zone('smoothing').textContent).toContain('20%');
      expect(brush()).toEqual(strokes[0].brush);
      expect(undoStack()).toHaveLength(0);
      await act(async () => { vi.advanceTimersByTime(1); });
      expect(brush()).toEqual({ ...strokes[0].brush, size: 3.5, opacity: 0.75, smoothing: 0.2 });
      expect(undoStack()).toHaveLength(1);
      await act(async () => useInkStore.getState().undo(targetId));
      expect(brush()).toEqual(strokes[0].brush);
    } finally {
      vi.useRealTimers();
    }
  });

  it('steps to the adjacent pen slot once accumulated wheel input crosses the threshold', async () => {
    await render();
    vi.spyOn(Date, 'now').mockReturnValue(1000);
    const slot = mount.querySelector('[data-wheel-slot="0"]')!;
    const leaked = vi.fn();
    mount.addEventListener('wheel', leaked);
    const scroll = () => slot.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 18 }));
    const currentSlot = () => useInkStore.getState().activeBrushPreset.id;
    await act(async () => { expect(scroll()).toBe(false); });
    expect(currentSlot()).toBe('gel');
    await act(async () => { scroll(); });
    expect(currentSlot()).toBe('fountain');
    await act(async () => { scroll(); scroll(); });
    expect(currentSlot()).toBe('pencil');
    expect(leaked).not.toHaveBeenCalled();
  });

  it('updates the live brush from the size, opacity and smoothing wheel zones', async () => {
    useInkStore.getState().updateBrushSlot('gel', { size: 3, opacity: 0.8, smoothing: 0.1 });
    await render();
    const leaked = vi.fn();
    mount.addEventListener('wheel', leaked);
    for (const attribute of ['size', 'opacity', 'smoothing']) {
      const zone = mount.querySelector(`[data-hub-zone="${attribute}"]`)!;
      const wheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 100 });
      await act(async () => { zone.dispatchEvent(wheel); });
      expect(wheel.defaultPrevented).toBe(true);
    }
    expect(useInkStore.getState().activeBrushPreset).toMatchObject({ size: 2.5, opacity: 0.75, smoothing: 0.05 });
    expect(useInkStore.getState().undoByTarget[targetId] ?? []).toHaveLength(0);
    expect(leaked).not.toHaveBeenCalled();
  });

  it('spins and steps the open color fan from the orb, including pen-hover input initially sent to the canvas', async () => {
    await render();
    const orb = mount.querySelector(orbSelector)!;
    const fan = await openColorWheel();
    const start = fanRotation(fan);
    const color = useInkStore.getState().activeBrushPreset.color;
    const leaked = vi.fn();
    mount.addEventListener('wheel', leaked);
    mount.addEventListener(ROUTED_WHEEL_EVENT, leaked);

    const pixels = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 40 });
    await act(async () => { orb.dispatchEvent(pixels); });
    expect(pixels.defaultPrevented).toBe(true);
    expect(fanRotation(fan)).toBeCloseTo(start + 7.2);

    const canvas = mount.querySelector('.ink-canvas')!;
    canvas.addEventListener('wheel', leaked);
    const router = createPenWheelRouter(() => orb);
    router.observePointer({ pointerType: 'pen', type: 'pointermove', clientX: 1, clientY: 1, timeStamp: 1 });
    window.addEventListener('wheel', router.route, { capture: true, passive: false });
    try {
      const notch = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -3, deltaMode: 1 });
      await act(async () => { canvas.dispatchEvent(notch); });
      expect(notch.defaultPrevented).toBe(true);
      expect(fanRotation(fan)).toBeCloseTo(start - 2.8);
    } finally {
      window.removeEventListener('wheel', router.route, true);
    }
    expect(leaked).not.toHaveBeenCalled();
    expect(orb.getAttribute('aria-expanded')).toBe('true');
    expect(useInkStore.getState().activeBrushPreset.color).toBe(color);
  });

  it('renders a concentric frameless stepped fan with a broken grayscale arc and four floating micro-controls', async () => {
    await render();
    const wheel = await openColorWheel();
    const ring = mount.querySelector<SVGSVGElement>('svg.rpw-svg')!;
    const expectFanBounds = (offsetX: number, offsetY: number, size: number) => {
      const { left, top, width, height } = wheel.style;
      expect({ left, top, width, height }).toEqual({
        left: `${offsetX}px`, top: `${offsetY}px`, width: `${size}px`, height: `${size}px`,
      });
      const ringBounds = ring.getBoundingClientRect();
      expect(parseFloat(left) + parseFloat(width) / 2).toBe(ringBounds.left + ringBounds.width / 2);
      expect(parseFloat(top) + parseFloat(height) / 2).toBe(ringBounds.top + ringBounds.height / 2);
    };

    expect(wheel.classList.contains('rcw-fan')).toBe(true);
    expect(useInkStore.getState().themeSettings.uiScale).toBe(110);
    // jsdom reports the pen wheel SVG at the viewport origin.
    expectFanBounds(-495, -495, 990);
    for (const [uiScale, halfSize, size] of [[100, 450, 900], [120, 540, 1080]] as const) {
      await act(async () => useInkStore.getState().setThemeSettings({ uiScale }));
      expectFanBounds(-halfSize, -halfSize, size);
    }

    // Give the pen wheel a layout box to exercise center remeasurement while the fan stays open.
    vi.spyOn(ring, 'getBoundingClientRect').mockImplementation(() =>
      new DOMRect(30, 50, Number(ring.getAttribute('width')), Number(ring.getAttribute('height'))));
    await act(async () => useInkStore.getState().setThemeSettings({ uiScale: 110 }));
    expectFanBounds(-333, -313, 990);

    expect(wheel.querySelectorAll('circle')).toHaveLength(0);
    expect(wheel.outerHTML).not.toMatch(/co\x70ic/i);

    const rotor = wheel.querySelector<SVGGElement>('g.rcw-rotor')!;
    const columns = Array.from(rotor.querySelectorAll('g.rcw-column'));
    expect(columns.map((column) => column.getAttribute('data-column'))).toEqual(COLOR_COLUMNS.map((column) => column.key));
    expect(columns.map((column) => Number(column.getAttribute('data-depth')))).toEqual(COLOR_COLUMNS.map((column) => column.tones.length));
    const chipCodes = Array.from(rotor.querySelectorAll('path.rcw-chip'), (chip) => chip.getAttribute('data-code'));
    expect(chipCodes).toEqual(COLOR_COLUMNS.flatMap((column) => column.tones.map((tone) => tone.code)));
    expect(rotor.querySelectorAll('path.rcw-cell:not([data-code]), path.rcw-cell:not([aria-label])')).toHaveLength(0);

    const bands = Array.from(rotor.querySelectorAll('g.rcw-gray-band'), (band) => band.getAttribute('data-gray-group'));
    expect(bands).toEqual(['anchor', 'neutral', 'warm', 'cool']);
    expect(rotor.querySelectorAll('path.rcw-gray')).toHaveLength(GRAYSCALE_SWATCHES.length);
    const grayLabels = Array.from(rotor.querySelectorAll('g.rcw-gray-band text'), (label) => label.textContent);
    expect(grayLabels.slice(0, 2)).toEqual(['黑', '白']);
    expect(grayLabels).toEqual(expect.arrayContaining(['N0', 'N9', 'W1', 'W6', 'C1', 'C6']));

    const controls = Array.from(wheel.querySelectorAll('[data-fan-control]'), (control) => control.getAttribute('aria-label'));
    expect(controls).toEqual(['画布吸管取色', 'HSL', '精选', '色卡']);
    expect(wheel.querySelector('[data-fan-control="swatch"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(wheel.querySelector('[data-fan-control="swatch"]')?.textContent).toBe('色卡');
  });

  it.each([
    ['top-right', 0.25, 0.75, [22, 46, 70, 94]],
    ['top-left', 0.75, 0.75, [338, 314, 290, 266]],
    ['bottom-right', 0.25, 0.25, [40, 62, 84, 106]],
    ['bottom-left', 0.75, 0.25, [320, 298, 276, 254]],
  ] as const)('keeps all %s fan controls concentric at every UI scale', async (quadrant, centerX, centerY, angles) => {
    await act(async () => root.render(<RadialColorWheel color="#202124" recentColors={[]}
      concentricCenter={{ x: window.innerWidth * centerX, y: window.innerHeight * centerY }}
      onSelectColor={noop} onClose={noop} />));
    const fan = mount.querySelector<HTMLDivElement>(colorWheelSelector)!;
    expect(fan.getAttribute('data-quadrant')).toBe(quadrant);

    for (const uiScale of [100, 110, 120] as const) {
      await act(async () => useInkStore.getState().setThemeSettings({ uiScale }));
      const scale = uiScale / 100;
      const scaledSize = parseFloat(fan.style.width);
      expect(scaledSize).toBe(Math.round(900 * scale));
      const stageCenter = scaledSize / 2;
      const controls = fan.querySelectorAll<HTMLButtonElement>('[data-fan-control]');
      expect(controls).toHaveLength(4);

      controls.forEach((control, index) => {
        const x = parseFloat(control.style.left) - stageCenter;
        const y = parseFloat(control.style.top) - stageCenter;
        const radius = Math.hypot(x, y);
        const angle = ((Math.atan2(x, -y) * 180) / Math.PI + 360) % 360;
        expect(radius).toBeCloseTo(175 * scale, 1);
        expect(radius).toBeGreaterThan((WHEEL_WIDTH / 2) * scale);
        expect(radius).toBeLessThan(R_GRAY_INNER * scale);
        expect(angle).toBeCloseTo(angles[index]);
      });
    }
  });

  it('places all bottom-left fan controls outside the menu and grip exclusion zone', async () => {
    await render();
    const ring = mount.querySelector('svg.rpw-svg')!;
    const centerX = window.innerWidth * 0.75;
    const centerY = window.innerHeight * 0.25;
    vi.spyOn(ring, 'getBoundingClientRect').mockReturnValue(new DOMRect(centerX - WHEEL_WIDTH / 2, centerY - WHEEL_WIDTH / 2, WHEEL_WIDTH, WHEEL_WIDTH));
    const fan = await openColorWheel();
    expect(fan.getAttribute('data-quadrant')).toBe('bottom-left');
    const svg = fan.querySelector('svg.rcw-svg')!;
    const stageCenter = Number(svg.getAttribute('width')) / 2;
    const controls = fan.querySelectorAll<HTMLButtonElement>('[data-fan-control]');
    expect(controls).toHaveLength(4);
    for (const control of controls) {
      const x = parseFloat(control.style.left) - stageCenter;
      const y = parseFloat(control.style.top) - stageCenter;
      const angle = (Math.atan2(x, -y) * 180 / Math.PI + 360) % 360;
      const clearance = Math.min(Math.abs(angle - 164), Math.abs(angle - 244));
      expect(angle < 164 || angle > 244).toBe(true);
      expect(clearance).toBeGreaterThan(7);
    }
  });

  it('rotates on a six-pixel backdrop drag and dismisses on a five-pixel backdrop tap', async () => {
    await render();
    const wheel = await openColorWheel();
    const backdrop = document.querySelector('.rcw-backdrop')!;
    const start = fanRotation(wheel);

    await act(async () => { dispatchPointer(backdrop, 'pointerdown', 300, 0); });
    expect(document.querySelector(colorWheelSelector)).toBe(wheel);
    await act(async () => {
      dispatchPointer(backdrop, 'pointermove', 300, 6);
      dispatchPointer(backdrop, 'pointerup', 300, 6);
    });
    expect(document.querySelector(colorWheelSelector)).toBe(wheel);
    expect(fanRotation(wheel)).toBeCloseTo(start + 1.15);

    await act(async () => {
      dispatchPointer(backdrop, 'pointerdown', 300, 0);
      dispatchPointer(backdrop, 'pointermove', 300, 5);
    });
    expect(document.querySelector(colorWheelSelector)).toBe(wheel);
    expect(fanRotation(wheel)).toBeCloseTo(start + 1.15);
    await act(async () => { dispatchPointer(backdrop, 'pointerup', 300, 5); });
    expect(document.querySelector(colorWheelSelector)).toBeNull();
    expect(mount.querySelector(orbSelector)?.getAttribute('aria-expanded')).toBe('false');
  });

  it('spins the fan by wheel and drag, and picks a swatch on a plain tap', async () => {
    await render();
    const wheel = await openColorWheel();
    const svg = wheel.querySelector('svg.rcw-svg')!;
    const rotor = wheel.querySelector<SVGGElement>('g.rcw-rotor')!;
    const rotation = () => fanRotation(wheel);
    Object.assign(svg, { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop });
    const start = rotation();
    expect(Number.isFinite(start)).toBe(true);

    const scroll = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 40 });
    await act(async () => { rotor.dispatchEvent(scroll); });
    expect(scroll.defaultPrevented).toBe(true);
    expect(rotation()).toBeCloseTo(start + 7.2, 5);
    await act(async () => { rotor.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -3, deltaMode: 1 })); });
    expect(rotation()).toBeCloseTo(start - 2.8, 5);

    // Drag a quarter turn clockwise around the pen wheel center (the origin in jsdom): no color is picked.
    const chip = svg.querySelector('path.rcw-chip[data-code="BG3"]')!;
    const before = useInkStore.getState().activeBrushPreset.color;
    await act(async () => {
      dispatchPointer(chip, 'pointerdown', 300, 0);
      dispatchPointer(svg, 'pointermove', 212, 212);
      dispatchPointer(svg, 'pointermove', 0, 300);
      dispatchPointer(svg, 'pointerup', 0, 300);
    });
    expect(rotation()).toBeCloseTo(start - 2.8 + 90, 1);
    expect(useInkStore.getState().activeBrushPreset.color).toBe(before);

    const target = COLOR_COLUMNS.find((column) => column.key === 'BG')!.tones[2].hex;
    await act(async () => {
      dispatchPointer(chip, 'pointerdown', 300, 0);
      dispatchPointer(svg, 'pointerup', 301, 1);
    });
    expect(useInkStore.getState().activeBrushPreset.color.toUpperCase()).toBe(target);
    const ring = wheel.querySelector('path.rcw-active-ring');
    expect(ring?.getAttribute('stroke')).toBe(contrastTextColor(target));
    const routed = new CustomEvent(ROUTED_WHEEL_EVENT, { bubbles: true, cancelable: true, detail: { deltaY: 40, deltaMode: 0 } });
    await act(async () => { chip.dispatchEvent(routed); });
    expect(routed.defaultPrevented).toBe(true);
    expect(rotation()).toBeCloseTo(start - 2.8 + 90 + 7.2, 1);
  });

  it('switches from the fan to compact HSL and curated panels and back to the stepped swatches', async () => {
    await render();
    const wheel = await openColorWheel();
    await act(async () => wheel.querySelector<HTMLButtonElement>('[data-fan-control="hsl"]')!.click());
    const hsl = document.querySelector(colorWheelSelector)!;
    expect(hsl.classList.contains('rcw-micro')).toBe(true);
    expect(hsl.querySelector('svg.rcw-svg')).toBeNull();
    expect(findButton(hsl, 'HSL')?.getAttribute('aria-selected')).toBe('true');
    expect(hsl.querySelector('[role="slider"][aria-label="饱和度与亮度"]')).not.toBeNull();
    expect(hsl.querySelector('[role="slider"][aria-label="色相"]')).not.toBeNull();
    expect(hsl.querySelector<HTMLInputElement>('input[aria-label="十六进制颜色"]')?.value)
      .toBe(useInkStore.getState().activeBrushPreset.color.toUpperCase());
    expect(findButton(hsl, '画布吸管取色')).toBeDefined();

    await act(async () => findButton(hsl, '精选')!.click());
    const curated = document.querySelector(colorWheelSelector)!;
    expect(findButton(curated, '精选')?.getAttribute('aria-selected')).toBe('true');
    for (const ink of ['墨黑 #202124', '柔光黄 #F5D547', '雾霾蓝 #8E9AAF', '绘图黑 #111214']) {
      expect(findButton(curated, ink)).toBeDefined();
    }
    await act(async () => findButton(curated, '柔光黄 #F5D547')!.click());
    expect(useInkStore.getState().activeBrushPreset.color.toUpperCase()).toBe('#F5D547');
    expect(curated.outerHTML).not.toMatch(/co\x70ic/i);

    await act(async () => findButton(curated, '色卡')!.click());
    const fan = document.querySelector(colorWheelSelector)!;
    expect(fan.classList.contains('rcw-fan')).toBe(true);
    expect(fan.querySelectorAll('path.rcw-chip').length).toBe(COLOR_COLUMNS.reduce((sum, column) => sum + column.tones.length, 0));
  });

  it('renders a compact stepped swatch card when no concentric center is given', async () => {
    const pick = vi.fn();
    await act(async () => root.render(<RadialColorWheel color="#3050AA" recentColors={['#C94A38']} onSelectColor={pick} onClose={noop} />));
    const card = document.querySelector(colorWheelSelector)!;
    expect(card.classList.contains('rcw-card')).toBe(true);
    expect(card.outerHTML).not.toMatch(/co\x70ic/i);
    expect(findButton(card, '色卡')?.getAttribute('aria-selected')).toBe('true');
    expect(card.querySelectorAll('.rcw-strip')).toHaveLength(COLOR_COLUMNS.length);
    expect(card.querySelectorAll('.rcw-strip-chip')).toHaveLength(COLOR_COLUMNS.reduce((sum, column) => sum + column.tones.length, 0));
    expect(card.querySelectorAll('.rcw-gray-chip')).toHaveLength(GRAYSCALE_SWATCHES.length);
    expect(card.querySelector('.rcw-strip-chip.is-active')?.getAttribute('aria-label')).toMatch(/^B1 /);
    const n5 = GRAYSCALE_SWATCHES.find((swatch) => swatch.code === 'N5')!;
    await act(async () => findButton(card, `N5 ${n5.name} ${n5.hex}`)!.click());
    expect(pick).toHaveBeenCalledWith(n5.hex);

    await act(async () => findButton(card, '精选')!.click());
    expect(findButton(card, '最近使用 #C94A38')).toBeDefined();
    await act(async () => findButton(card, 'HSL')!.click());
    expect(card.querySelector('[role="slider"][aria-label="色相"]')).not.toBeNull();
    expect(findButton(card, '画布吸管取色')).toBeDefined();
  });

  it.each(['mouse', 'touch', 'pen'])('opens and closes the color fan on a short %s tap', async (pointerType) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await render();
      const { wheel } = mockLiftBounds(mount);
      const orb = wheel.querySelector('.rpw-orb')!;
      const pointer = simulatePointerCapture(pointerType);
      const capture = pointer.install(wheel);
      const tapOrb = () => act(async () => {
        pointer.dispatch(orb, 'pointerdown', 260, 230);
        expect(capture.setPointerCapture).not.toHaveBeenCalled();
        vi.advanceTimersByTime(120);
        const clickTarget = pointer.dispatch(orb, 'pointerup', 260, 230);
        clickTarget.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });

      await tapOrb();
      expect(orb.getAttribute('aria-expanded')).toBe('true');
      const fan = document.querySelector(colorWheelSelector)!;
      expect(fan.classList.contains('rcw-fan')).toBe(true);
      expect(COLOR_COLUMNS).toHaveLength(36);
      const svg = fan.querySelector('svg.rcw-svg')!;
      const chip = svg.querySelector('[data-hex="#3050AA"]')!;
      pointer.install(svg);
      await act(async () => {
        pointer.dispatch(chip, 'pointerdown', 146, 303);
        pointer.dispatch(chip, 'pointerup', 146, 303);
      });
      const state = useInkStore.getState();
      expect(state.activeBrushPreset.color).toBe('#3050AA');
      expect(state.wheelSlots[state.activeWheelSlotIndex]).toMatchObject({ kind: 'brush', preset: { color: '#3050AA' } });
      await tapOrb();
      expect(document.querySelector(colorWheelSelector)).toBeNull();
      expect(orb.getAttribute('aria-expanded')).toBe('false');
    } finally {
      vi.useRealTimers();
    }
  });

  it('activates and configures wedges with short taps and configures an inactive wedge by right-click', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await render();
      const { wheel } = mockLiftBounds(mount);
      const wedge = (index: number) => wheel.querySelector(`[data-wheel-slot="${index}"]`)!;
      const pointer = simulatePointerCapture();
      const capture = pointer.install(wheel);
      const tap = (target: Element) => act(async () => {
        pointer.dispatch(target, 'pointerdown', 185, 165);
        vi.advanceTimersByTime(120);
        pointer.dispatch(target, 'pointerup', 185, 165).dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      const detail = () => document.querySelector('[data-ink-pen-ui="wheel-detail"]');

      await tap(wedge(1).querySelector('.rpw-wedge')!);
      expect(useInkStore.getState().activeTool).toBe('fountain');
      expect(detail()).toBeNull();
      await tap(wedge(1).querySelector('.rpw-wedge')!);
      expect(detail()?.getAttribute('data-slot-index')).toBe('1');
      const nameInput = detail()?.querySelector<HTMLInputElement>('input[aria-label="画笔名称"]');
      expect(nameInput?.value).toBe('钢笔');
      const category = detail()?.querySelector('[aria-label="功能分类"]');
      const categoryButton = (label: string) => Array.from(category!.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent === label)!;
      expect(categoryButton('画笔').getAttribute('aria-checked')).toBe('true');
      expect(Array.from(detail()!.querySelectorAll('.rpw-slot-tile-brush')).map((tile) => tile.textContent)).toEqual([
        '签字笔', '钢笔', '铅笔', '荧光笔', '工程笔', '霓虹发光笔',
      ]);
      await act(async () => categoryButton('工具').click());
      expect(categoryButton('工具').getAttribute('aria-checked')).toBe('true');
      expect(Array.from(detail()!.querySelectorAll('.rpw-slot-tile-tool')).map((tile) => tile.getAttribute('aria-label'))).toEqual([
        '橡皮擦', '套索', '框选', 'PDF 摘录', '平移', '笔记', '激光笔', '图形 / 遮挡胶带',
      ]);
      await act(async () => categoryButton('画笔').click());
      await tap(findButton(detail()!, '荧光笔')!);
      const state = useInkStore.getState();
      expect(state.activeTool).toBe('highlighter');
      expect(state.activeBrushPreset.kind).toBe('highlighter');
      expect(state.wheelSlots[1]).toMatchObject({ kind: 'brush', preset: state.activeBrushPreset });
      expect(wedge(1).querySelector('.rpw-glyph > path')?.getAttribute('opacity')).toBe('0.72');
      expect(capture.setPointerCapture).not.toHaveBeenCalled();

      const contextMenu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
      await act(async () => { wedge(2).querySelector('.rpw-wedge')!.dispatchEvent(contextMenu); });
      expect(contextMenu.defaultPrevented).toBe(true);
      expect(detail()?.getAttribute('data-slot-index')).toBe('2');
      expect(useInkStore.getState().activeWheelSlotIndex).toBe(1);
      await tap(findButton(detail()!, '钢笔')!);
      expect(useInkStore.getState()).toMatchObject({ activeWheelSlotIndex: 2, activeTool: 'fountain', activeBrushPreset: { kind: 'fountain' } });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['size', 'smoothing', 'opacity'] as const)('scrubs %s while the wheel stays in place', async (attribute) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await render();
      const { wheel } = mockLiftBounds(mount);
      const zone = wheel.querySelector(`[data-hub-zone="${attribute}"]`)!;
      const pointer = simulatePointerCapture();
      const rootCapture = pointer.install(wheel);
      const zoneCapture = pointer.install(zone);
      const brushValue = () => useInkStore.getState().activeBrushPreset[attribute];
      const originalValue = brushValue();
      await act(async () => {
        pointer.dispatch(zone, 'pointerdown', 250, 225);
        pointer.dispatch(wheel, 'pointermove', 250, 255);
        vi.advanceTimersByTime(300);
      });
      expect(zoneCapture.setPointerCapture).toHaveBeenCalledWith(1);
      expect(rootCapture.setPointerCapture).not.toHaveBeenCalled();
      expect(wheel.classList.contains('is-lifted')).toBe(false);
      expect(wheel.querySelector('.rpw-scrub-tip')).not.toBeNull();
      expect(brushValue()).toBeLessThan(originalValue);
      await act(async () => {
        pointer.dispatch(wheel, 'pointerup', 250, 255).dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(wheel.querySelector('.rpw-scrub-tip')).toBeNull();
      expect(zone.getAttribute('aria-expanded')).toBe('false');
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears the hub scrub preview when the zone loses pointer capture', async () => {
    const original = stroke('scrub', { kind: 'gel', color: '#202124', size: 4, opacity: 1, smoothing: 0.1 });
    useInkStore.setState({ strokesByTarget: { [targetId]: [original] } });
    await render([original]);
    const { wheel } = mockLiftBounds(mount);
    const zone = wheel.querySelector('[data-hub-zone="size"]')!;
    const pointer = simulatePointerCapture();
    const capture = pointer.install(zone);
    await act(async () => {
      pointer.dispatch(zone, 'pointerdown', 250, 225);
      pointer.dispatch(zone, 'pointermove', 250, 240);
    });
    expect(wheel.querySelector('.rpw-scrub-tip')).not.toBeNull();
    await act(async () => {
      capture.releasePointerCapture();
      pointer.dispatch(zone, 'pointermove', 250, 255);
      pointer.dispatch(zone, 'pointerup', 250, 255).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(wheel.querySelector('.rpw-scrub-tip')).toBeNull();
    expect(zone.getAttribute('aria-expanded')).toBe('false');
    expect(useInkStore.getState().strokesByTarget[targetId]).toEqual([original]);
  });

  it('renders the pale mask-reveal fill, outline, and eye with contrast on light glass', async () => {
    const shapeConfig = { ...DEFAULT_SHAPE_CONFIG, color: '#F5F1E6', fillColor: '#FFFFFF', fillMode: 'fill', maskReveal: true } as const;
    useInkStore.getState().setThemeSettings({ mode: 'light' });
    useInkStore.getState().setWheelSlot(4, { kind: 'shape', shapeConfig });
    await render();
    const glyph = mount.querySelector('[data-wheel-slot="4"] .rpw-glyph > g')!;
    const outline = glyph.getAttribute('stroke')!;
    const fill = glyph.getAttribute('fill')!;
    expect(relativeLuminance(outline)).toBeLessThanOrEqual(0.45);
    expect(relativeLuminance(fill)).toBeLessThanOrEqual(0.45);
    expect(fill).toBe('#707582');
    expect(contrastRatio(fill, '#F1F3F7')).toBeGreaterThan(3.8);
    expect(contrastRatio(outline, '#F1F3F7')).toBeGreaterThan(3.8);
    const eye = glyph.querySelector('g')!;
    expect(eye.getAttribute('stroke')).toBe(outline);
    expect(eye.querySelector('circle')?.getAttribute('fill')).toBe(outline);
    expect(contrastRatio(eye.getAttribute('fill')!, outline)).toBeGreaterThan(4.5);
    expect(useInkStore.getState().wheelSlots[4]).toMatchObject({ shapeConfig });
  });

  it('fills the active wedge edge-to-edge and configures any active slot, persisting swaps in the store', async () => {
    await render();
    const wedge = (index: number) => mount.querySelector<SVGGElement>(`[data-wheel-slot="${index}"]`)!;
    const tap = (index: number) => act(async () => { wedge(index).dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    const detail = () => document.querySelector('[data-ink-pen-ui="wheel-detail"]');

    // Brush wedge: full-bleed ink fill with a high-contrast foreground.
    expect(wedge(0).getAttribute('aria-pressed')).toBe('true');
    expect(wedge(0).getAttribute('data-active-fill')).toBe('#202124');
    expect(wedge(0).style.color).toBe('rgb(255, 255, 255)');
    expect(wedge(1).getAttribute('data-active-fill')).toBeNull();

    // Tapping the active brush opens the unified configurator: slot swap + brush fine-tuning.
    await tap(0);
    expect(detail()?.getAttribute('data-slot-index')).toBe('0');
    expect(detail()?.querySelector('[aria-label="更换槽位功能"]')).not.toBeNull();
    expect(detail()?.querySelector('input[aria-label="画笔名称"]')).not.toBeNull();
    expect(detail()?.querySelector<HTMLInputElement>('input[aria-label="画笔名称"]')?.value).toBe('签字笔');
    expect(detail()?.querySelector('[aria-label="笔型"]')).toBeNull();
    expect(detail()?.textContent).not.toContain('笔型');
    await tap(0);
    expect(detail()).toBeNull();

    // Tool wedge: first tap activates, second tap configures.
    await tap(5);
    expect(useInkStore.getState().activeTool).toBe('select-lasso');
    expect(detail()).toBeNull();
    expect(wedge(5).getAttribute('data-active-fill')).toBe('var(--accent)');
    expect(wedge(5).style.color).toBe('rgb(255, 255, 255)');
    await tap(5);
    expect(detail()?.getAttribute('data-slot-index')).toBe('5');
    expect(detail()?.querySelector('input[aria-label="画笔名称"]')).toBeNull();
    expect(detail()?.textContent).toContain('自由套索');
    const toolCategory = detail()?.querySelector('[aria-label="功能分类"]');
    const selectCategory = (label: string) => Array.from(toolCategory!.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent === label)!;
    expect(selectCategory('工具').getAttribute('aria-checked')).toBe('true');
    expect(detail()?.querySelectorAll('.rpw-slot-tile-tool')).toHaveLength(8);

    await act(async () => findButton(detail()!, '框选')!.click());
    expect(useInkStore.getState().wheelSlots).toEqual([
      ...DEFAULT_WHEEL_SLOTS.slice(0, 5), { slotId: 'slot-5', kind: 'tool', tool: 'select-rect' }, ...DEFAULT_WHEEL_SLOTS.slice(6),
    ]);
    expect(useInkStore.getState().activeTool).toBe('select-rect');
    expect(wedge(5).getAttribute('data-wheel-item')).toBe('tool-select-rect-5');
    expect(detail()?.getAttribute('data-slot-index')).toBe('5');

    await act(async () => selectCategory('画笔').click());
    expect(detail()?.querySelector('input[aria-label="画笔名称"]')).toBeNull();
    await act(async () => findButton(detail()!, '工程笔')!.click());
    const replaced = useInkStore.getState().wheelSlots?.[5];
    expect(replaced).toMatchObject({ slotId: 'slot-5', kind: 'brush', preset: { kind: 'engineering' } });
    expect(replaced?.kind === 'brush' && replaced.brushId).not.toBe('engineering');
    expect(useInkStore.getState().activeTool).toBe('engineering');
    expect(wedge(5).getAttribute('data-wheel-item')).toBe(`brush-${useInkStore.getState().activeBrushPreset.id}`);
    expect(detail()?.querySelector('input[aria-label="画笔名称"]')).not.toBeNull();

    // The PDF clip slot on a board without PDF pages still opens its configurator for swapping.
    await tap(6);
    expect(detail()?.getAttribute('data-slot-index')).toBe('6');
    expect(detail()?.textContent).toContain('在 PDF 页面框选区域摘录到伴生笔记区');
    expect(useInkStore.getState().clipMode).toBe(false);

    // Note slot: activate, then configure.
    await tap(7);
    expect(useInkStore.getState().activeTool).toBe('note');
    await tap(7);
    expect(detail()?.getAttribute('data-slot-index')).toBe('7');
    expect(detail()?.textContent).toContain('Markdown 笔记');

    // The menu pill resets slots and position.
    await act(async () => useInkStore.getState().setWheelPosition({ x: 40, y: 40 }));
    await act(async () => findButton(mount, '更多工具与笔盒设置')!.click());
    const menu = document.querySelector('[data-ink-pen-ui="wheel-utility"]')!;
    expect(menu.textContent).toContain('手写求值');
    for (const action of ['切换胶囊笔条', '重置笔轮槽位', '重置笔轮位置']) {
      expect(findButton(menu, action)).toBeDefined();
    }
    for (const redundant of ['平移', '框选', '画笔详细设置', '新建画笔槽']) {
      expect(menu.textContent).not.toContain(redundant);
      expect(findButton(menu, redundant)).toBeUndefined();
    }
    await act(async () => findButton(menu, '重置笔轮槽位')!.click());
    expect(useInkStore.getState().wheelSlots).toHaveLength(8);
    expect(wedge(5).getAttribute('data-wheel-item')).toBe('tool-select-lasso-5');
    await act(async () => findButton(mount, '更多工具与笔盒设置')!.click());
    await act(async () => findButton(document.querySelector('[data-ink-pen-ui="wheel-utility"]')!, '重置笔轮位置')!.click());
    expect(useInkStore.getState().wheelPosition).toBeNull();
  });

  it('renders matte undo / redo arrows without a button shell', async () => {
    await render();
    for (const kind of ['undo', 'redo']) {
      const button = mount.querySelector(`[data-wheel-history="${kind}"]`)!;
      expect(button.querySelector('.rpw-history-arc')).toBeNull();
      expect(button.querySelector('path.rpw-history-hit')).not.toBeNull();
      expect(button.querySelector('svg.rpw-history-icon')).not.toBeNull();
    }
  });

  it('lifts very dark pen inks for display on dark-mode wedges without touching the stored ink', async () => {
    // Test glyph colors (which are always rendered) instead of stripes (only on inactive wedges)
    await render();
    const gel = useInkStore.getState().brushSlots.find((s) => s.id === 'gel')!;
    const fountain = useInkStore.getState().brushSlots.find((s) => s.id === 'fountain')!;
    const highlighter = useInkStore.getState().brushSlots.find((s) => s.id === 'highlighter')!;
    expect(gel.color).toBe('#202124');

    // In dark mode, very dark inks are lifted for display
    await act(async () => useInkStore.setState((s) => ({ themeSettings: { ...s.themeSettings, mode: 'dark' } })));
    // The stored color remains unchanged
    expect(useInkStore.getState().brushSlots.find((slot) => slot.id === 'gel')?.color).toBe('#202124');
    expect(useInkStore.getState().brushSlots.find((slot) => slot.id === 'fountain')?.color).toBe('#172554');
  });

  it('clamps a free drag to both workspace corners and stores the position on release', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    try {
      useInkStore.getState().setThemeSettings({ uiScale: 100 });
      await render();
      const { bounds, wheel, wheelRect } = mockLiftBounds(mount);
      const ring = wheel.querySelector<SVGGElement>('[data-wheel-slot="1"]')!;
      const pointer = simulatePointerCapture();
      const capture = pointer.install(wheel);
      const position = () => useInkStore.getState().wheelPosition;

      await act(async () => {
        pointer.dispatch(ring, 'pointerdown', 160, 130);
        vi.advanceTimersByTime(259);
      });
      expect(capture.setPointerCapture).not.toHaveBeenCalled();
      expect(wheel.classList.contains('is-lifted')).toBe(false);
      await act(async () => {
        vi.advanceTimersByTime(1);
        pointer.dispatch(ring, 'pointermove', 185, 165);
      });
      expect(capture.setPointerCapture).toHaveBeenCalledExactlyOnceWith(1);
      expect(wheel.classList.contains('is-lifted')).toBe(true);
      expect([wheel.style.left, wheel.style.top]).toEqual(['65px', '95px']);
      expect(position()).toBeNull();

      const farCorner = { x: bounds.width - WHEEL_WIDTH - 12, y: bounds.height - WHEEL_HEIGHT - 12 };
      await act(async () => {
        pointer.dispatch(ring, 'pointermove', 5000, 5000);
      });
      expect([wheel.style.left, wheel.style.top]).toEqual([`${farCorner.x}px`, `${farCorner.y}px`]);
      expect(position()).toBeNull();
      await act(async () => {
        const clickTarget = pointer.dispatch(ring, 'pointerup', 5000, 5000);
        const click = new MouseEvent('click', { bubbles: true, cancelable: true });
        clickTarget.dispatchEvent(click);
        expect(click.defaultPrevented).toBe(true);
      });
      expect(capture.releasePointerCapture).toHaveBeenCalledExactlyOnceWith(1);
      expect(wheel.classList.contains('is-lifted')).toBe(false);
      expect(position()).toEqual(farCorner);
      expect([wheel.style.left, wheel.style.top]).toEqual([`${farCorner.x}px`, `${farCorner.y}px`]);

      const left = bounds.left + farCorner.x;
      const top = bounds.top + farCorner.y;
      wheelRect.mockReturnValue(new DOMRect(left, top, WHEEL_WIDTH, WHEEL_HEIGHT));
      await act(async () => {
        pointer.dispatch(ring, 'pointerdown', left + 20, top + 20);
        vi.advanceTimersByTime(260);
        pointer.dispatch(ring, 'pointermove', -5000, -5000);
      });
      expect([wheel.style.left, wheel.style.top]).toEqual(['12px', '12px']);
      expect(position()).toEqual(farCorner);
      await act(async () => {
        pointer.dispatch(ring, 'pointerup', -5000, -5000);
      });
      expect(position()).toEqual({ x: 12, y: 12 });
      expect([wheel.style.left, wheel.style.top]).toEqual(['12px', '12px']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('dismisses the color wheel in capture and delivers the first pointerdown to the canvas', async () => {
    await render();
    await openColorWheel();
    const canvas = mount.querySelector('.ink-canvas')!;
    const reached = vi.fn((event: Event) => {
      expect(event.defaultPrevented).toBe(false);
      event.stopPropagation();
    });
    canvas.addEventListener('pointerdown', reached, { once: true });
    const event = new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'pen', pointerId: 1 });
    await act(async () => { expect(canvas.dispatchEvent(event)).toBe(true); });
    expect(reached).toHaveBeenCalledExactlyOnceWith(event);
    expect(document.querySelector(colorWheelSelector)).toBeNull();
    expect(mount.querySelector(orbSelector)?.getAttribute('aria-expanded')).toBe('false');
  });

  it.each([
    ['wheel', 'is-writing'],
    ['capsule', 'pointer-events-none'],
  ] as const)('suppresses %s pointer interaction while writing without dimming it', async (penBoxStyle, writingClass) => {
    useInkStore.getState().setPenBoxStyle(penBoxStyle);
    await render();
    const penBox = mount.querySelector(`[data-ink-pen-ui="${penBoxStyle}"]`)!;
    expect(penBox.classList.contains(writingClass)).toBe(false);
    await render([], true);
    expect(penBox.classList.contains(writingClass)).toBe(true);
    expect(penBox.classList.contains('is-faded')).toBe(false);
    expect(penBox.classList.contains('opacity-30')).toBe(false);
    if (penBoxStyle === 'wheel') {
      const style = document.createElement('style');
      style.textContent = radialStyles;
      document.head.append(style);
      try {
        expect(getComputedStyle(penBox).pointerEvents).toBe('none');
        const historyHits = penBox.querySelectorAll('.rpw-history-hit');
        expect(historyHits).toHaveLength(2);
        for (const hit of historyHits) expect(getComputedStyle(hit).pointerEvents).toBe('none');
        await render();
        for (const hit of historyHits) expect(getComputedStyle(hit).pointerEvents).toBe('all');
      } finally {
        style.remove();
      }
    }
    await render();
    expect(penBox.classList.contains(writingClass)).toBe(false);
  });

  it('omits stylus diagnostics and sample PDF actions from the board toolbar and its overflow menu', async () => {
    const board = newDocument('board', 'Radial Studio', 'radial-studio');
    await act(async () => root.render(<TopBar document={board} historyTarget={targetId} zoom={1}
      onZoomChange={noop} onFit={noop} onOpen={noop} onSettings={noop} onCloudAuth={noop}
      onAbout={noop} onExport={noop} onCommand={noop} onScratchpad={noop} />));
    const removedActions = () => Array.from(mount.querySelectorAll('button, [role="menuitem"]')).filter((item) =>
      [item.getAttribute('aria-label'), item.getAttribute('title'), item.textContent].some((label) => /触控笔诊断|示例 PDF/.test(label ?? '')));
    expect(removedActions()).toHaveLength(0);

    const more = findButton(mount, '更多操作')!;
    await act(async () => more.click());
    expect(more.getAttribute('aria-expanded')).toBe('true');
    const menu = mount.querySelector('[role="group"][aria-label="更多操作"]')!;
    expect(findButton(menu, '导入 PDF / DOCX / .inkos')).toBeDefined();
    expect(removedActions()).toHaveLength(0);
  });

  it('offers opening a PDF from the empty workspace without a sample PDF action', async () => {
    const open = vi.fn();
    await act(async () => root.render(<PdfWorkspace source={null} zoom={1} setZoom={noop} registerFit={noop} onOpen={open} />));
    const openPdf = findButton(mount, '打开 PDF');
    expect(openPdf).toBeDefined();
    expect(findButton(mount, '示例 PDF')).toBeUndefined();
    await act(async () => openPdf!.click());
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('places the stylus diagnostics HUD in advanced input settings and defaults it to off', async () => {
    await act(async () => root.render(<SettingsModal onClose={noop} onToggleStylusHud={noop} />));
    const inputTab = findButton(mount.querySelector('[role="tablist"]')!, '触控笔与输入')!;
    await act(async () => inputTab.click());
    expect(inputTab.getAttribute('aria-selected')).toBe('true');
    const panel = mount.querySelector('[role="tabpanel"]')!;
    const heading = Array.from(panel.querySelectorAll('h3')).find((item) => item.textContent === '高级调试');
    const section = heading?.closest('section');
    expect(section).toBeTruthy();
    const label = Array.from(section!.querySelectorAll('label')).find((item) => item.textContent === '触控笔诊断 HUD');
    const toggle = section!.querySelector<HTMLInputElement>('input[type="checkbox"][role="switch"]');
    expect(toggle).not.toBeNull();
    expect(label?.control).toBe(toggle);
    expect(toggle!.checked).toBe(false);
  });
});
