// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, useLayoutEffect, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { boardTarget, CanvasInteractionProvider, useCanvasInteraction } from '../../canvas/canvasInteraction';
import { emptySelection } from '../../canvas/geometry';
import { useInkStore } from '../../store/useInkStore';
import type { Stroke } from '../../types/ink';
import { FloatingPenBox } from '../FloatingPenBox';
import { SettingsModal } from '../SettingsModal';
import type { ScrubAttribute } from '../usePenBoxController';

vi.mock('../Dialog', () => ({ Dialog: ({ children }: { children: ReactNode }) => <div>{children}</div> }));

const drawerSelector = '[data-ink-pen-ui="wheel-slider"]';
const ringSelector = '[data-preview-ring="true"]';
const activePresetSelector = 'button[data-preset-active="true"]';
const cameraZoom = 2.5;
const noop = () => undefined;

function CanvasState({ selectStroke }: { selectStroke: boolean }) {
  const { register, reportSelection } = useCanvasInteraction();
  const strokes = useInkStore((state) => state.strokesByTarget[boardTarget] ?? emptySelection.strokes);

  useLayoutEffect(() => register(boardTarget, {
    camera: () => ({ x: 0, y: 0, zoom: cameraZoom }),
    center: () => ({ x: 0, y: 0 }),
    fit: noop, copy: () => false, paste: () => false, duplicate: noop,
    remove: noop, clear: () => false, note: noop, mathNote: noop,
    selection: () => emptySelection,
  }), [register]);

  useLayoutEffect(() => {
    if (selectStroke) reportSelection(boardTarget, strokes);
  }, [reportSelection, selectStroke, strokes]);
  return null;
}

function mockSliderTrack(drawer: HTMLElement) {
  const track = drawer.querySelector<HTMLElement>('[role="slider"]')!;
  const rect = new DOMRect(100, 400, 250, 20);
  const setPointerCapture = vi.fn();
  const releasePointerCapture = vi.fn();
  Object.assign(track, { setPointerCapture, releasePointerCapture });
  vi.spyOn(track, 'getBoundingClientRect').mockReturnValue(rect);

  function pointer(type: 'pointerdown' | 'pointermove' | 'pointerup', clientX: number, clientY: number) {
    // jsdom does not retarget captured events. Dispatch them on the track with the off-track coordinates.
    return act(() => {
      track.dispatchEvent(new PointerEvent(type, {
        bubbles: true, cancelable: true, pointerId: 7, pointerType: 'mouse',
        button: type === 'pointermove' ? -1 : 0, buttons: type === 'pointerup' ? 0 : 1,
        clientX, clientY,
      }));
    });
  }

  return { track, rect, pointer, setPointerCapture, releasePointerCapture };
}

describe('Concepts parameter drawer', () => {
  let mount: HTMLDivElement;
  let root: Root;

  const brush = () => useInkStore.getState().activeBrushPreset;
  const previewRing = () => document.querySelector<SVGSVGElement>(ringSelector);
  const hubZone = (attribute: ScrubAttribute) => mount.querySelector<HTMLButtonElement>(`[data-hub-zone="${attribute}"]`)!;

  async function renderWheel(selectStroke = false) {
    if (selectStroke) {
      const stroke: Stroke = {
        id: 'drawer-stroke', targetId: boardTarget, layerId: 'tool:gel', brush: { ...brush() },
        points: [0, 10].map((x) => ({ x, y: 0, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: x })),
        bbox: { minX: 0, minY: 0, maxX: 10, maxY: 0 }, cluster_id: null, dirty: false, createdAt: 0, updatedAt: 0,
      };
      useInkStore.setState({ strokesByTarget: { [boardTarget]: [stroke] } });
    }
    await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
      <div className="ink-workspace" style={{ position: 'relative' }}>
        <FloatingPenBox historyTarget={boardTarget} />
      </div>
      <CanvasState selectStroke={selectStroke} />
    </CanvasInteractionProvider>));
  }

  async function openDrawer(attribute: ScrubAttribute) {
    // Opening the fan measures the wheel center. The first-click path is covered independently.
    const orb = mount.querySelector<HTMLButtonElement>('.rpw-orb')!;
    await act(() => orb.click());
    await act(() => orb.click());
    await act(() => hubZone(attribute).click());
    const drawer = mount.querySelector<HTMLElement>(drawerSelector);
    expect(drawer?.getAttribute('data-attribute')).toBe(attribute);
    return drawer!;
  }

  async function editActivePreset(drawer: HTMLElement, value: string) {
    const active = drawer.querySelector<HTMLButtonElement>(activePresetSelector)!;
    expect(active.classList.contains('is-active')).toBe(true);
    await act(() => active.click());
    const input = active.querySelector<HTMLInputElement>('input')!;
    expect(document.activeElement).toBe(input);
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(input.value).toBe(value);
    return input;
  }

  function pressKey(input: HTMLInputElement, key: 'Enter' | 'Escape') {
    return act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    });
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useInkStore.setState(useInkStore.getInitialState(), true);
    useInkStore.getState().updateBrushSlot('gel', { size: 1.5, opacity: 1 });
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    await useInkStore.getState().flushPersistence();
    mount.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('opens the size drawer on the first hub click', async () => {
    await renderWheel();

    await act(() => hubZone('size').click());

    expect(mount.querySelector(drawerSelector)?.getAttribute('data-attribute')).toBe('size');
    expect(previewRing()).not.toBeNull();
  });

  it('joins the size drawer to the highlighted hub and centers a zoom-scaled preview ring on it', async () => {
    await renderWheel();
    const hub = mount.querySelector<HTMLElement>('.rpw-hub')!;
    const sizeSector = hub.querySelector('svg > path')!;
    const penWheel = mount.querySelector('svg.rpw-svg')!;
    const diameter = Number(penWheel.getAttribute('width'));
    vi.spyOn(penWheel, 'getBoundingClientRect').mockReturnValue(new DOMRect(220, 160, diameter, diameter));
    expect(sizeSector.getAttribute('fill')).toBe('transparent');
    expect(previewRing()).toBeNull();

    const drawer = await openDrawer('size');

    expect(hubZone('size').getAttribute('aria-expanded')).toBe('true');
    expect(hubZone('size').classList.contains('is-open')).toBe(true);
    expect(sizeSector.getAttribute('fill')).not.toBe('transparent');
    expect(drawer.style.left).toBe(hub.style.left);
    expect(drawer.style.top).toBe(hub.style.top);
    expect(drawer.style.height).toBe(hub.style.height);
    expect(parseFloat(drawer.style.width)).toBeGreaterThan(parseFloat(hub.style.width));
    const ring = previewRing()!;
    expect(ring.dataset.ringCx).toBe((220 + diameter / 2).toFixed(2));
    expect(ring.dataset.ringCy).toBe((160 + diameter / 2).toFixed(2));
    expect(Number(ring.dataset.ringR)).toBeGreaterThan(diameter / 2);
    expect(ring.dataset.ringStrokeWidth).toBe((brush().size * cameraZoom).toFixed(2));
  });

  it('captures the drag, tracks horizontal motion 250 px outside the slider and commits once on release', async () => {
    await renderWheel(true);
    const drawer = await openDrawer('size');
    const { track, rect, pointer, setPointerCapture, releasePointerCapture } = mockSliderTrack(drawer);
    const storedSize = () => useInkStore.getState().strokesByTarget[boardTarget][0].brush.size;
    const undoEntries = () => useInkStore.getState().undoByTarget[boardTarget] ?? [];

    await pointer('pointerdown', 130, rect.top + rect.height / 2);
    expect(setPointerCapture).toHaveBeenCalledExactlyOnceWith(7);
    expect(track.getAttribute('aria-valuenow')).toBe('1');
    await pointer('pointermove', 190, rect.top - 250);
    expect(track.getAttribute('aria-valuenow')).toBe('2');
    expect(previewRing()?.dataset.ringStrokeWidth).toBe('5.00');
    await pointer('pointermove', 220, rect.bottom + 250);
    expect(track.getAttribute('aria-valuenow')).toBe('2.5');
    expect(previewRing()?.dataset.ringStrokeWidth).toBe('6.25');
    expect(storedSize()).toBe(1.5);
    expect(undoEntries()).toHaveLength(0);

    await pointer('pointerup', 250, rect.bottom + 250);
    expect(releasePointerCapture).toHaveBeenCalledExactlyOnceWith(7);
    expect(storedSize()).toBe(3);
    expect(track.getAttribute('aria-valuenow')).toBe('3');
    expect(undoEntries()).toHaveLength(1);
  });

  it('jumps directly to a non-active preset value', async () => {
    await renderWheel();
    const drawer = await openDrawer('size');
    const preset = Array.from(drawer.querySelectorAll<HTMLButtonElement>('button[data-preset-active="false"]'))
      .find((button) => button.textContent?.trim() === '4.0pt')!;

    await act(() => preset.click());

    expect(brush().size).toBe(4);
    expect(preset.getAttribute('data-preset-active')).toBe('true');
    expect(drawer.querySelector('input')).toBeNull();
  });

  it('opens an inline input from the active preset and commits a precise value on Enter', async () => {
    await renderWheel();
    const drawer = await openDrawer('size');
    const input = await editActivePreset(drawer, '2.4');

    await pressKey(input, 'Enter');

    expect(brush().size).toBe(2.4);
    expect(drawer.querySelector('input')).toBeNull();
    expect(drawer.querySelector(activePresetSelector)?.textContent).toBe('2.4pt');
  });

  it('cancels an inline edit on Escape and keeps the drawer open', async () => {
    await renderWheel();
    const drawer = await openDrawer('size');
    const input = await editActivePreset(drawer, '4.8');

    await pressKey(input, 'Escape');

    expect(brush().size).toBe(1.5);
    expect(mount.querySelector(drawerSelector)).toBe(drawer);
    expect(drawer.querySelector('input')).toBeNull();
    expect(drawer.querySelector(activePresetSelector)?.textContent).toBe('1.5pt');
  });

  it('reveals the checkerboard on the orb and updates the live ring opacity', async () => {
    await renderWheel();
    const orb = mount.querySelector('.rpw-orb')!;
    expect(orb.classList.contains('is-translucent')).toBe(false);

    const drawer = await openDrawer('opacity');
    expect(orb.classList.contains('is-translucent')).toBe(true);
    expect(previewRing()?.dataset.ringOpacity).toBe('1.00');

    const { pointer, rect } = mockSliderTrack(drawer);
    const clientY = rect.top + rect.height / 2;
    await pointer('pointerdown', 350, clientY);
    await pointer('pointermove', 250, clientY);
    expect(previewRing()?.dataset.ringOpacity).toBe('0.60');
    expect(previewRing()?.querySelector('circle')?.getAttribute('stroke-opacity')).toBe('0.6');
    await pointer('pointerup', 250, clientY);
    expect(brush().opacity).toBe(0.6);
  });

  it('opens the smoothing drawer without a size or opacity preview ring', async () => {
    await renderWheel();
    await openDrawer('smoothing');
    expect(hubZone('smoothing').getAttribute('aria-expanded')).toBe('true');
    expect(previewRing()).toBeNull();
  });

  it('offers the three UI scales in Settings → 外观 and applies 120%', async () => {
    await act(() => root.render(<SettingsModal onClose={noop} />));
    const appearance = Array.from(mount.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((tab) => tab.textContent?.trim() === '外观')!;
    await act(() => appearance.click());
    expect(appearance.getAttribute('aria-selected')).toBe('true');

    const options = Array.from(mount.querySelectorAll<HTMLButtonElement>('[role="tabpanel"] button[data-ui-scale-option]'));
    expect(options.map((option) => [option.dataset.uiScaleOption, option.textContent, option.getAttribute('aria-pressed')])).toEqual([
      ['100', '标准 100%', 'false'],
      ['110', '舒适 110%（推荐）', 'true'],
      ['120', '大号 120%', 'false'],
    ]);

    await act(() => options[2].click());

    expect(useInkStore.getState().themeSettings.uiScale).toBe(120);
    expect(options.map((option) => option.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'true']);
  });
});
