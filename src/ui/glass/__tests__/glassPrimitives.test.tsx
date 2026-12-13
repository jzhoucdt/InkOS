// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  REFRACT_BUCKETS,
  computeGlisseDisplacementField,
  createGlisseRefractionMap,
  enterWritingLock,
  exitWritingLock,
  installKeyboardFocusGuard,
  mountRefractionFilters,
  stepSpring,
  stepUnitSpring,
  updateProximity,
} from '../glassEngine';
import { LiquidModal } from '../LiquidModal';
import { LiquidNavRail } from '../LiquidNavRail';
import { LiquidPillButton } from '../LiquidPillButton';
import { LiquidSegmented } from '../LiquidSegmented';
import { LiquidSlider } from '../LiquidSlider';
import { LiquidSurface } from '../LiquidSurface';
import { LiquidSwitch } from '../LiquidSwitch';

vi.hoisted(() => {
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', { configurable: true, value: () => null });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.innerHTML = '';
  delete document.documentElement.dataset.inkLock;
  document.documentElement.classList.remove('is-kbd-nav');
});

describe('Liquid Glass optical primitives', () => {
  it('keeps every refraction bucket above the minimum displacement scale', () => {
    for (const bucket of REFRACT_BUCKETS) {
      expect(createGlisseRefractionMap(bucket).scale, bucket.id).toBeGreaterThan(8);
      expect(computeGlisseDisplacementField(bucket).scale, bucket.id).toBeGreaterThan(8);
    }
  });

  it('mounts eight single-channel displacement filters without blend/color matrix stages', () => {
    const imageData = { data: new Uint8ClampedArray(320 * 520 * 4) };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ({
      createImageData: () => imageData,
      putImageData: vi.fn(),
    }) as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,AA==');
    document.body.innerHTML = '<svg id="lg-svg-defs"></svg>';

    mountRefractionFilters();

    const filters = [...document.querySelectorAll('#lg-svg-defs filter')];
    expect(filters).toHaveLength(8);
    for (const filter of filters) {
      expect([...filter.children].map((node) => node.localName)).toEqual([
        'feGaussianBlur', 'feImage', 'feDisplacementMap',
      ]);
      expect(filter.querySelector('feBlend, feColorMatrix')).toBeNull();
    }
  });

  it('settles scalar and unit springs without oscillating indefinitely', () => {
    const scalar = { x: 0, v: 0 };
    const unit = { x: 0, v: 0 };
    let scalarActive = true;
    let unitActive = true;
    for (let i = 0; i < 600 && (scalarActive || unitActive); i += 1) {
      scalarActive = stepSpring(scalar, 120, 23, 0.72, 1 / 60);
      unitActive = stepUnitSpring(unit, 1, 23, 0.72, 1 / 60);
    }
    expect(scalarActive).toBe(false);
    expect(unitActive).toBe(false);
    expect(scalar.x).toBe(120);
    expect(unit.x).toBe(1);
    expect(scalar.v).toBe(0);
    expect(unit.v).toBe(0);
  });

  it('renders a refracting backdrop and forwards dark-tone/ref attributes', () => {
    const ref = createRef<HTMLElement>();
    render(<LiquidSurface ref={ref} as="section" bucket="lg-refract-card" darkTone data-testid="sample">Card</LiquidSurface>);

    const surface = screen.getByTestId('sample');
    expect(surface.tagName).toBe('SECTION');
    expect(surface.getAttribute('data-glass-tone')).toBe('dark');
    expect(surface.querySelector('.lg-refract-backdrop')?.getAttribute('aria-hidden')).toBe('true');
    expect(ref.current).toBe(surface);
  });

  it('renders segmented options and changes selection with click and arrow keys', () => {
    const onChange = vi.fn();
    render(<LiquidSegmented
      ariaLabel="View mode"
      options={[{ value: 'canvas', label: 'Canvas' }, { value: 'pages', label: 'Pages' }]}
      value="canvas"
      onChange={onChange}
    />);

    const canvas = screen.getByRole('radio', { name: 'Canvas' });
    expect(canvas.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('radio', { name: 'Pages' }));
    expect(onChange).toHaveBeenCalledWith('pages');
    fireEvent.keyDown(canvas, { key: 'ArrowRight' });
    expect(onChange).toHaveBeenLastCalledWith('pages');
  });

  it('toggles the switch and renders its forced liquid preview state', () => {
    const onChange = vi.fn();
    render(<LiquidSwitch checked={false} onChange={onChange} label="Sync" forceDropletOpen />);
    const toggle = screen.getByRole('switch', { name: 'Sync' });
    expect(toggle.classList.contains('is-liquid-open')).toBe(true);
    fireEvent.click(toggle);
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it('renders slider ticks and reports value changes and commit', () => {
    const onChange = vi.fn();
    const onCommit = vi.fn();
    render(<LiquidSlider value={25} min={0} max={100} ticks={[0, 50, 100]} onChange={onChange} onCommit={onCommit} ariaLabel="Opacity" />);
    const range = screen.getByRole('slider', { name: 'Opacity' });
    expect(document.querySelectorAll('.lg-slider-tick')).toHaveLength(3);
    fireEvent.change(range, { target: { value: '50' } });
    expect(onChange).toHaveBeenCalledWith(50);
    fireEvent.pointerUp(range, { pointerId: 1 });
    expect(onCommit).toHaveBeenCalledWith(50);
  });

  it('renders and activates a pill button', () => {
    const onClick = vi.fn();
    render(<LiquidPillButton variant="prominent" onClick={onClick}>Continue</LiquidPillButton>);
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('renders nav items and calls selection handlers', () => {
    const onSelect = vi.fn();
    render(<LiquidNavRail
      ariaLabel="Library"
      activeId="notes"
      onSelect={onSelect}
      items={[{ id: 'notes', label: 'Notes' }, { id: 'books', label: 'Books' }]}
    />);
    expect(screen.getByRole('tablist', { name: 'Library' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Books' }));
    expect(onSelect).toHaveBeenCalledWith('books');
  });

  it('renders an open modal and closes it with Escape', () => {
    const onClose = vi.fn();
    render(<LiquidModal open onClose={onClose} ariaLabel="Preferences">Dialog body</LiquidModal>);
    expect(screen.getByRole('dialog', { name: 'Preferences' })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('toggles writing lock without changing control opacity and fades nearby targets', () => {
    const control = document.createElement('div');
    control.className = 'lg-control';
    control.style.opacity = '0.72';
    const target = document.createElement('div');
    target.dataset.lgProximityTarget = '';
    target.getBoundingClientRect = () => ({ left: 0, top: 0, right: 20, bottom: 20, width: 20, height: 20 } as DOMRect);
    document.body.append(control, target);

    vi.useFakeTimers();
    enterWritingLock();
    expect(document.documentElement.getAttribute('data-ink-lock')).toBe('writing');
    expect(control.style.opacity).toBe('0.72');
    updateProximity(21, 21);
    expect(target.classList.contains('is-proximity-faded')).toBe(true);
    updateProximity(200, 200);
    expect(target.classList.contains('is-proximity-faded')).toBe(false);
    act(() => exitWritingLock());
    act(() => vi.advanceTimersByTime(200));
    expect(document.documentElement.hasAttribute('data-ink-lock')).toBe(false);
    expect(control.style.opacity).toBe('0.72');
  });

  it('adds keyboard navigation focus state on Tab and removes it on pointer input', () => {
    const removeGuard = installKeyboardFocusGuard();
    fireEvent.keyDown(window, { key: 'Tab' });
    expect(document.documentElement.classList.contains('is-kbd-nav')).toBe(true);
    fireEvent.pointerDown(window);
    expect(document.documentElement.classList.contains('is-kbd-nav')).toBe(false);
    removeGuard();
  });
});
