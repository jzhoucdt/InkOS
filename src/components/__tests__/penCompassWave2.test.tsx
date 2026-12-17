// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, useEffect, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider, useCanvasInteraction } from '../../canvas/canvasInteraction';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { annularSector, RadialPenWheel, R_HISTORY, SATELLITE_R, SATELLITE_SIZE, WHEEL_HEIGHT, WHEEL_VIEW, WHEEL_WIDTH } from '../RadialPenWheel';
import radialStyles from '../radialWheel.css?raw';

const noop = () => undefined;

function ReportWriting({ writing }: { writing: boolean }) {
  const { setWriting } = useCanvasInteraction();
  useEffect(() => setWriting(writing), [setWriting, writing]);
  return null;
}

function dispatchPointer(target: EventTarget, type: string, clientX: number, clientY: number) {
  return target.dispatchEvent(new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    pointerType: 'mouse',
    button: 0,
    buttons: type === 'pointerup' ? 0 : 1,
    clientX,
    clientY,
  }));
}

describe('pen compass Wave 2', () => {
  let mount: HTMLDivElement;
  let root: Root;

  async function render(writing = false) {
    await act(async () => root.render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <div className="ink-workspace" style={{ position: 'relative' }}>
          <div className="ink-canvas" />
          <RadialPenWheel />
        </div>
        <ReportWriting writing={writing} />
      </CanvasInteractionProvider>,
    ));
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
    vi.useRealTimers();
    await act(async () => root.unmount());
    await useInkStore.getState().flushPersistence();
    mount.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('uses the 264px concentric layout and keeps each ring radius collision-free', async () => {
    await render();

    const wheel = mount.querySelector<HTMLElement>('[data-wheel-zone="pen-wheel"]')!;
    const svg = wheel.querySelector<SVGSVGElement>('svg.rpw-svg')!;
    expect(WHEEL_VIEW).toBe(264);
    expect(WHEEL_WIDTH).toBe(264);
    expect(svg.getAttribute('viewBox')).toBe('0 0 264 264');
    expect(svg.querySelector('.rpw-base')?.getAttribute('r')).toBe('122');
    expect(svg.querySelector('.rpw-base')?.getAttribute('cx')).toBe('132');
    expect(svg.querySelector('.rpw-base')?.getAttribute('cy')).toBe('132');
    expect(svg.querySelector('.rpw-wedge-group.is-active path.rpw-wedge')?.getAttribute('d')).toContain('A 127 127');
    expect(WHEEL_HEIGHT).toBe(264);

    const glyph = svg.querySelector<SVGGElement>('.rpw-glyph')!;
    const [glyphX, glyphY] = /translate\(([-\d.]+) ([-\d.]+)\)/.exec(glyph.getAttribute('transform')!)!.slice(1).map(Number);
    expect(Math.hypot(glyphX - 132, glyphY - 132)).toBeCloseTo(89, 1);
    const label = svg.querySelector<SVGTextElement>('.rpw-size')!;
    expect(Math.hypot(Number(label.getAttribute('x')) - 132, Number(label.getAttribute('y')) - 132)).toBeCloseTo(112, 1);
  });

  it('does not observe style or class mutations across the workspace subtree', async () => {
    const observe = vi.spyOn(MutationObserver.prototype, 'observe');
    await render();

    expect(observe.mock.calls.some(([, options]) => options?.attributes)).toBe(false);
  });

  it.each([100, 110, 120] as const)('keeps circular glass satellites outside the rim and within the wheel at %i%% scale', async (scalePercent) => {
    useInkStore.getState().setThemeSettings({ uiScale: scalePercent });
    await render();

    const style = document.createElement('style');
    style.textContent = radialStyles;
    document.head.append(style);
    try {
      const wheel = mount.querySelector<HTMLElement>('.rpw-root')!;
      const scale = scalePercent / 100;
      const diameter = Number.parseFloat(wheel.style.width);
      expect(diameter).toBe(Math.round(264 * scale));
      const center = diameter / 2;
      const compassRadius = 132 * scale;
      expect(SATELLITE_R).toBe(154);
      expect(SATELLITE_SIZE).toBe(30);

      for (const [selector, side] of [['.rpw-switcher', 'left'], ['.rpw-collapse', 'right']] as const) {
        const satellite = wheel.querySelector<HTMLButtonElement>(selector)!;
        expect(satellite.classList.contains('lg-control')).toBe(true);
        expect(satellite.querySelector('.lg-refract-backdrop[data-refract-bucket="orb"]')?.getAttribute('aria-hidden')).toBe('true');
        const computed = getComputedStyle(satellite);
        expect(computed.borderRadius).toBe('50%');
        expect(computed.position).toBe('absolute');
        expect(computed.zIndex).toBe('5');

        const size = Number.parseFloat(satellite.style.width);
        expect(size).toBe(Math.round(SATELLITE_SIZE * scale));
        expect(Number.parseFloat(satellite.style.height)).toBe(size);
        const inset = Number.parseFloat(satellite.style[side]);
        const left = side === 'left' ? inset : diameter - size - inset;
        const top = Number.parseFloat(satellite.style.top);
        expect(left).toBeGreaterThanOrEqual(0);
        expect(top).toBeGreaterThanOrEqual(0);
        expect(left + size).toBeLessThanOrEqual(diameter);
        expect(top + size).toBeLessThanOrEqual(diameter);

        const satelliteRadius = size / 2;
        const distance = Math.hypot(left + satelliteRadius - center, top + satelliteRadius - center);
        expect(Math.abs(distance - SATELLITE_R * scale)).toBeLessThan(1);
        expect(distance - satelliteRadius).toBeGreaterThanOrEqual(compassRadius + 5);
      }
    } finally {
      style.remove();
    }
  });

  it('centers undo and redo symmetrically in the left crescent and fills each hit sector', async () => {
    await render();

    const center = WHEEL_VIEW / 2;
    expect(R_HISTORY).toBe(92);
    for (const [kind, angle, start, end] of [
      ['undo', 201, 182, 220],
      ['redo', 159, 140, 178],
    ] as const) {
      const button = mount.querySelector(`[data-wheel-history="${kind}"]`)!;
      const icon = button.querySelector<SVGSVGElement>('.rpw-history-icon')!;
      const width = Number(icon.getAttribute('width'));
      const height = Number(icon.getAttribute('height'));
      expect(width).toBe(16);
      expect(height).toBe(16);
      expect(Number(icon.getAttribute('stroke-width'))).toBe(2.3);
      const x = Number(icon.getAttribute('x')) + width / 2 - center;
      const y = Number(icon.getAttribute('y')) + height / 2 - center;
      expect(Math.hypot(x, y)).toBeCloseTo(R_HISTORY, 1);
      expect((Math.atan2(y, x) * 180 / Math.PI + 360) % 360).toBeCloseTo(angle, 1);
      expect(button.querySelector('.rpw-history-hit')?.getAttribute('d')).toBe(annularSector(66, 122, start, end));
    }
  });

  it('lifts after 260ms, follows a drag, persists the docked center, and suppresses the release click', async () => {
    vi.useFakeTimers();
    await render();

    const wheel = mount.querySelector<HTMLElement>('[data-wheel-zone="pen-wheel"]')!;
    const item = wheel.querySelector<SVGGElement>('[data-wheel-slot="1"]')!;
    const workspace = mount.querySelector<HTMLElement>('.ink-workspace')!;
    Object.defineProperty(workspace, 'clientWidth', { configurable: true, value: 800 });
    Object.defineProperty(workspace, 'clientHeight', { configurable: true, value: 600 });
    workspace.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
    Object.defineProperty(wheel, 'offsetParent', { configurable: true, value: workspace });
    wheel.getBoundingClientRect = () => new DOMRect(Number.parseFloat(wheel.style.left) || 28,
      Number.parseFloat(wheel.style.top) || 100, WHEEL_WIDTH, WHEEL_HEIGHT);
    const initialSlot = useInkStore.getState().activeWheelSlotIndex;
    await act(async () => {
      dispatchPointer(item, 'pointerdown', 200, 200);
      vi.advanceTimersByTime(259);
    });
    expect(wheel.classList.contains('is-lifted')).toBe(false);
    await act(async () => vi.advanceTimersByTime(1));
    expect(wheel.classList.contains('is-lifted')).toBe(true);

    await act(async () => {
      dispatchPointer(window, 'pointermove', 260, 240);
      dispatchPointer(window, 'pointerup', 260, 240);
    });
    expect(wheel.classList.contains('is-lifted')).toBe(false);
    expect(useInkStore.getState().wheelPosition).toEqual({ x: 88, y: 140 });
    await act(async () => item.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(useInkStore.getState().activeWheelSlotIndex).toBe(initialSlot);
  });

  it('keeps the wheel fully visible while writing far away and fades only within 44px', async () => {
    vi.useFakeTimers();
    await render();
    const wheel = mount.querySelector<HTMLElement>('[data-wheel-zone="pen-wheel"]')!;
    wheel.getBoundingClientRect = () => new DOMRect(100, 100, 264, 264);
    await render(true);
    const move = (clientX: number, clientY: number) => act(() => {
      window.dispatchEvent(new PointerEvent('pointermove', { clientX, clientY }));
      vi.advanceTimersToNextFrame();
    });
    move(0, 0);
    expect(wheel.classList.contains('is-writing')).toBe(true);
    expect(wheel.classList.contains('is-proximity-faded')).toBe(false);
    expect(getComputedStyle(wheel).opacity).not.toBe('0.14');
    expect(radialStyles).toMatch(/\.rpw-root\.is-writing\s*\{[^}]*pointer-events:\s*none;/);

    move(55, 232);
    expect(wheel.classList.contains('is-proximity-faded')).toBe(false);
    move(56, 232);
    expect(wheel.classList.contains('is-proximity-faded')).toBe(false);
    move(57, 232);
    expect(wheel.classList.contains('is-proximity-faded')).toBe(true);
    move(56, 232);
    expect(wheel.classList.contains('is-proximity-faded')).toBe(false);
  });

  it('summons with Q and selects a slot only when the held flick meets both speed gates', async () => {
    vi.useFakeTimers();
    await render();

    const wheel = mount.querySelector<HTMLElement>('[data-wheel-zone="pen-wheel"]')!;
    const initialSlot = useInkStore.getState().activeWheelSlotIndex;
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'q', bubbles: true }));
    });
    expect(wheel.getAttribute('data-summoned')).toBe('true');

    const flick = async (distance: number, elapsed: number) => act(async () => {
      dispatchPointer(window, 'pointerdown', 100, 100);
      vi.advanceTimersByTime(elapsed);
      dispatchPointer(window, 'pointermove', 100 + distance, 100);
      dispatchPointer(window, 'pointerup', 100 + distance, 100);
    });
    await flick(38, 40);
    expect(useInkStore.getState().activeWheelSlotIndex).toBe(initialSlot);
    await flick(39, 61);
    expect(useInkStore.getState().activeWheelSlotIndex).toBe(initialSlot);
    await flick(39, 60);
    expect(useInkStore.getState().activeWheelSlotIndex).toBe(4);
  });

  it('renders the brush glyph inside an SVG when collapsed to 58px without logging errors', async () => {
    const consoleError = vi.spyOn(console, 'error');
    useInkStore.setState((state) => ({ themeSettings: { ...state.themeSettings, uiScale: 100 } }));
    await render();

    const wheel = mount.querySelector<HTMLElement>('.rpw-root')!;
    const workspace = mount.querySelector<HTMLElement>('.ink-workspace')!;
    workspace.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
    wheel.getBoundingClientRect = () => new DOMRect(28, 100, WHEEL_WIDTH, WHEEL_HEIGHT);
    Object.defineProperty(wheel, 'offsetParent', { configurable: true, value: workspace });
    await act(async () => wheel.querySelector<HTMLButtonElement>('.rpw-collapse')!.click());

    expect(wheel.style.width).toBe('58px');
    expect(wheel.style.height).toBe('58px');
    expect(wheel.querySelector('.rpw-compact-tip > svg')).toBeInstanceOf(SVGSVGElement);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('uses dark glass for a chalkboard document override with a light theme and kokuyo board default', async () => {
    await render();
    const wheel = mount.querySelector<HTMLElement>('.rpw-root')!;
    const satellites = wheel.querySelectorAll('.rpw-switcher, .rpw-collapse');
    expect(satellites).toHaveLength(2);
    expect(wheel.getAttribute('data-glass-tone')).toBeNull();
    for (const satellite of satellites) expect(satellite.getAttribute('data-glass-tone')).toBeNull();

    const { boardPaper, themeSettings } = useInkStore.getState();
    const doc = {
      ...newDocument('board', 'Chalkboard', 'chalkboard-test'),
      paperOverride: { ...boardPaper, tone: 'chalkboard' as const },
    };
    await act(async () => useInkStore.setState({
      activeTabId: doc.id,
      documents: [doc],
      boardPaper: { ...boardPaper, tone: 'kokuyo' },
      themeSettings: { ...themeSettings, mode: 'light' },
    }));

    expect(wheel.getAttribute('data-glass-tone')).toBe('dark');
    for (const satellite of satellites) expect(satellite.getAttribute('data-glass-tone')).toBe('dark');
  });

  it('omits the legacy bottom grip button and keeps canvas right-click free for lasso', async () => {
    useInkStore.setState({ wheelPosition: { x: 80, y: 120 } });
    await render();

    const wheel = mount.querySelector<HTMLElement>('[data-wheel-zone="pen-wheel"]')!;
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    expect(wheel.querySelector('.rpw-grip, [data-wheel-drag-handle]')).toBeNull();

    const rightClick = new PointerEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      pointerId: 2,
      pointerType: 'pen',
      button: 2,
      buttons: 2,
      clientX: 520,
      clientY: 360,
    });
    await act(async () => {
      canvas.dispatchEvent(rightClick);
    });
    expect(rightClick.defaultPrevented).toBe(false);
    expect(wheel.getAttribute('data-summoned')).toBeNull();
    expect(useInkStore.getState().wheelPosition).toEqual({ x: 80, y: 120 });
  });

  it('allows the 58px compact orb to dock to the bottom-right edge and preserves edge round-trip on expand/collapse', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    useInkStore.getState().setThemeSettings({ uiScale: 100 });
    useInkStore.setState({ wheelPosition: { x: 200, y: 180 } });
    await render();

    const workspace = mount.querySelector<HTMLElement>('.ink-workspace')!;
    const wheel = mount.querySelector<HTMLElement>('.rpw-root')!;
    Object.defineProperty(workspace, 'clientWidth', { configurable: true, value: 800 });
    Object.defineProperty(workspace, 'clientHeight', { configurable: true, value: 600 });
    workspace.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
    Object.defineProperty(wheel, 'offsetParent', { configurable: true, value: workspace });
    wheel.getBoundingClientRect = () => new DOMRect(
      Number.parseFloat(wheel.style.left) || 0,
      Number.parseFloat(wheel.style.top) || 0,
      Number.parseFloat(wheel.style.width) || WHEEL_WIDTH,
      Number.parseFloat(wheel.style.height) || WHEEL_HEIGHT,
    );

    await act(async () => wheel.querySelector<HTMLButtonElement>('.rpw-collapse')!.click());
    expect(wheel.style.width).toBe('58px');
    expect(wheel.style.height).toBe('58px');

    const orb = wheel.querySelector<HTMLButtonElement>('.rpw-compact-orb')!;
    const edgePos = { x: 800 - 58 - 12, y: 600 - 58 - 12 };
    await act(async () => {
      dispatchPointer(orb, 'pointerdown', 330, 310);
      vi.advanceTimersByTime(260);
      dispatchPointer(window, 'pointermove', 2000, 2000);
      dispatchPointer(window, 'pointerup', 2000, 2000);
    });
    expect(useInkStore.getState().wheelPosition).toEqual(edgePos);
    expect([wheel.style.left, wheel.style.top]).toEqual([`${edgePos.x}px`, `${edgePos.y}px`]);

    // Advance past post-drag click suppression, then expand from the bottom-right edge.
    await act(async () => vi.advanceTimersByTime(300));
    await act(async () => orb.click());
    const safeExpanded = { x: 800 - WHEEL_WIDTH - 12, y: 600 - WHEEL_HEIGHT - 12 };
    expect(wheel.style.width).toBe(`${WHEEL_WIDTH}px`);
    expect(useInkStore.getState().wheelPosition).toEqual(safeExpanded);

    // Collapsing again without dragging the expanded wheel returns cleanly to the docked edge orb spot.
    await act(async () => wheel.querySelector<HTMLButtonElement>('.rpw-collapse')!.click());
    expect(useInkStore.getState().wheelPosition).toEqual(edgePos);

    // Expanding, dragging to the center, and collapsing again collapses around the new expanded center.
    await act(async () => wheel.querySelector<HTMLButtonElement>('.rpw-compact-orb')!.click());
    const ring = wheel.querySelector<SVGGElement>('[data-wheel-slot="1"]')!;
    await act(async () => {
      dispatchPointer(ring, 'pointerdown', safeExpanded.x + 40, safeExpanded.y + 40);
      vi.advanceTimersByTime(260);
      dispatchPointer(window, 'pointermove', 240, 200);
      dispatchPointer(window, 'pointerup', 240, 200);
    });
    const movedExpanded = useInkStore.getState().wheelPosition!;
    await act(async () => vi.advanceTimersByTime(300));
    await act(async () => wheel.querySelector<HTMLButtonElement>('.rpw-collapse')!.click());
    expect(useInkStore.getState().wheelPosition).toEqual({
      x: Math.round(movedExpanded.x + (WHEEL_WIDTH - 58) / 2),
      y: Math.round(movedExpanded.y + (WHEEL_HEIGHT - 58) / 2),
    });
  });
});
