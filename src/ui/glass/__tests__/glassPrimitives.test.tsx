// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  deferDuringWritingFreeze, isWritingFrozen, resetWritingFreezeForTest, subscribeWritingFreeze, waitForWritingIdle,
} from '../../../runtime/writingFreeze';
import {
  REFRACT_BUCKETS,
  computeGlisseDisplacementField,
  createGlisseRefractionMap,
  detectDefaultTier,
  enterWritingLock,
  exitWritingLock,
  getOpticalTier,
  getRefractScales,
  installKeyboardFocusGuard,
  mountRefractionFilters,
  pulseGlassMotion,
  recordInkFrame,
  setOpticalTier,
  stepSpring,
  stepUnitSpring,
  updateProximity,
} from '../glassEngine';
import opticsSource from '../glassOptics.css?raw';
import tokenStyles from '../../../styles/tokens.css?raw';
import transferPillSource from '../../../components/transferStatusPill.css?raw';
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
  resetWritingFreezeForTest();
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.innerHTML = '';
  delete document.documentElement.dataset.inkLock;
  document.documentElement.classList.remove('is-kbd-nav');
});

describe('Liquid Glass optical primitives', () => {
  it('uses specular as the universal default optical tier', () => {
    expect(detectDefaultTier()).toBe('specular');
  });

  it('locks dark glass tones to frozen Obsidian tokens after theme declarations', () => {
    const darkThemeIndex = tokenStyles.indexOf(':root.dark, [data-theme="dark"]');
    const toneIndex = tokenStyles.lastIndexOf('[data-glass-tone="dark"]');
    expect(darkThemeIndex).toBeGreaterThanOrEqual(0);
    expect(toneIndex).toBeGreaterThan(darkThemeIndex);
    expect(tokenStyles).toContain('--fv-fixed-dark-ink-primary: #ECEDEF');
    expect(tokenStyles).toMatch(/--fv-ink-primary:\s*var\(--fv-fixed-dark-ink-primary\)/);
    expect(tokenStyles).not.toMatch(/--fv-ink-primary:\s*var\(--fv-ink-primary\)/);
    expect(opticsSource).toContain('blur(6px) var(--lg-refract-image)');
  });

  it('unlocks glass at 200 ms but holds background work for 500 ms from lift', () => {
    vi.useFakeTimers();
    enterWritingLock();
    expect(isWritingFrozen()).toBe(true);
    exitWritingLock();
    vi.advanceTimersByTime(199);
    expect(document.documentElement.dataset.inkLock).toBe('writing');
    vi.advanceTimersByTime(1);
    expect(document.documentElement.dataset.inkLock).toBeUndefined();
    vi.advanceTimersByTime(299);
    expect(isWritingFrozen()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(isWritingFrozen()).toBe(false);
  });

  it('resumes subscribers, waiters and deferred jobs after an external ink lock clears', async () => {
    vi.useFakeTimers();
    const task = vi.fn();
    const listener = vi.fn();
    subscribeWritingFreeze(listener);
    document.documentElement.dataset.inkLock = 'writing';
    expect(isWritingFrozen()).toBe(true);
    const idle = waitForWritingIdle();
    deferDuringWritingFreeze('external', task);
    await vi.advanceTimersByTimeAsync(1000);
    expect(task).not.toHaveBeenCalled();
    delete document.documentElement.dataset.inkLock;
    await idle;
    vi.runAllTimers();
    expect(task).toHaveBeenCalledOnce();
    expect(listener.mock.calls).toEqual([[true], [false]]);
  });

  it('keeps every refraction bucket above the minimum displacement scale', () => {
    for (const bucket of REFRACT_BUCKETS) {
      expect(createGlisseRefractionMap(bucket).scale, bucket.id).toBeGreaterThan(8);
      expect(computeGlisseDisplacementField(bucket).scale, bucket.id).toBeGreaterThan(8);
    }
  });

  it('uses one-quarter field dimensions and reuses lazily generated maps for scales and filters', () => {
    expect(REFRACT_BUCKETS.map(({ id, width, height }) => [id, width, height])).toEqual([
      ['lg-refract-lens', 32, 12],
      ['lg-refract-droplet', 24, 16],
      ['lg-refract-pill-sm', 48, 16],
      ['lg-refract-pill-lg', 80, 16],
      ['lg-refract-orb', 24, 24],
      ['lg-refract-compass', 72, 72],
      ['lg-refract-sidebar', 64, 128],
      ['lg-refract-card', 72, 40],
    ]);

    const imageData = { data: new Uint8ClampedArray(80 * 128 * 4) };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ({
      createImageData: () => imageData,
      putImageData: vi.fn(),
    }) as unknown as CanvasRenderingContext2D);
    const toDataURL = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,AA==');
    document.body.innerHTML = '<svg id="lg-svg-defs"></svg>';

    const scales = getRefractScales();
    mountRefractionFilters();

    expect(Object.keys(scales)).toHaveLength(8);
    expect(toDataURL).toHaveBeenCalledTimes(8);
  });

  it('mounts eight single-channel displacement filters without blend/color matrix stages', () => {
    const imageData = { data: new Uint8ClampedArray(80 * 128 * 4) };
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

  it('requires an accessible name for iconOnly pill buttons at compile time and exposes it at runtime', () => {
    render(
      <>
        <LiquidPillButton iconOnly aria-label="Close panel">×</LiquidPillButton>
        <span id="pill-refresh-label">Refresh list</span>
        <LiquidPillButton iconOnly aria-labelledby="pill-refresh-label">↻</LiquidPillButton>
      </>,
    );
    expect(screen.getByRole('button', { name: 'Close panel' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Refresh list' })).toBeTruthy();

    // Compile-time guard: iconOnly buttons must provide aria-label or aria-labelledby.
    const invalidIconOnlyCheck = () => (
      <>
        {/* @ts-expect-error iconOnly requires aria-label or aria-labelledby */}
        <LiquidPillButton iconOnly>×</LiquidPillButton>
        {/* @ts-expect-error iconOnly={true} requires aria-label or aria-labelledby */}
        <LiquidPillButton iconOnly={true}>×</LiquidPillButton>
      </>
    );
    expect(typeof invalidIconOnlyCheck).toBe('function');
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

  it('toggles writing lock without changing control opacity and fades nearby targets', () => {
    const control = document.createElement('div');
    control.className = 'lg-control';
    control.style.opacity = '0.72';
    const target = document.createElement('div');
    target.dataset.lgProximityTarget = '';
    const measure = vi.fn(() => ({ left: 0, top: 0, right: 20, bottom: 20, width: 20, height: 20 } as DOMRect));
    target.getBoundingClientRect = measure;
    document.body.append(control, target);

    vi.useFakeTimers();
    enterWritingLock();
    expect(document.documentElement.getAttribute('data-ink-lock')).toBe('writing');
    expect(control.style.opacity).toBe('0.72');
    updateProximity(21, 21);
    act(() => vi.advanceTimersByTime(16));
    expect(target.classList.contains('is-proximity-faded')).toBe(true);
    updateProximity(200, 200);
    act(() => vi.advanceTimersByTime(16));
    expect(target.classList.contains('is-proximity-faded')).toBe(false);
    act(() => exitWritingLock());
    act(() => vi.advanceTimersByTime(200));
    expect(document.documentElement.hasAttribute('data-ink-lock')).toBe(false);
    expect(control.style.opacity).toBe('0.72');
  });

  it('locks glass motion and releases it after the settling window', () => {
    vi.useFakeTimers();
    const request = vi.spyOn(window, 'requestAnimationFrame');
    enterWritingLock(10, 10);
    recordInkFrame(16, 11, 12);
    expect(request).not.toHaveBeenCalled();
    expect(document.documentElement.dataset.glassMotion).toBe('active');
    act(() => exitWritingLock());
    expect(document.documentElement.dataset.glassMotion).toBe('active');
    act(() => vi.advanceTimersByTime(210));
    expect(document.documentElement.dataset.glassMotion).toBeUndefined();
  });

  it('shares a single on-demand frame and cancels pending work before visual unlock', () => {
    vi.useFakeTimers();
    const target = document.createElement('div');
    target.dataset.lgProximityTarget = '';
    target.getBoundingClientRect = () => new DOMRect(0, 0, 20, 20);
    document.body.append(target);
    const request = vi.spyOn(window, 'requestAnimationFrame');
    const cancel = vi.spyOn(window, 'cancelAnimationFrame');
    enterWritingLock(10, 10);
    pulseGlassMotion();
    recordInkFrame(12, 200, 200);
    vi.advanceTimersByTime(250);
    expect(request).toHaveBeenCalledOnce();
    expect(target.classList.contains('is-proximity-faded')).toBe(false);
    updateProximity(10, 10);
    expect(request).toHaveBeenCalledTimes(2);
    exitWritingLock();
    expect(cancel).toHaveBeenCalledWith(request.mock.results[1].value);
    updateProximity(10, 10);
    vi.advanceTimersToNextFrame();
    expect(request).toHaveBeenCalledTimes(2);
    expect(target.classList.contains('is-proximity-faded')).toBe(false);
    expect(document.documentElement.dataset.inkLock).toBe('writing');
    vi.advanceTimersByTime(210);
  });

  it('keeps full-tier glass backdrop-filter and refraction intact during writing and glass motion', () => {
    expect(opticsSource).not.toMatch(/data-ink-lock="writing"[^}]*backdrop-filter:\s*none/s);
    expect(opticsSource).not.toMatch(/data-glass-motion="active"[^}]*backdrop-filter:\s*none/s);
    expect(opticsSource).not.toMatch(/data-ink-lock="writing"[^}]*\.lg-refract-backdrop/s);
    expect(opticsSource).not.toMatch(/data-glass-motion="active"[^}]*\.lg-refract-backdrop/s);
    expect(opticsSource).not.toMatch(/data-glass-motion="active"[^}]*rgba\(252,\s*252,\s*254/s);
  });

  it('fades capsules without changing hit testing for them or their descendants', () => {
    expect(opticsSource).toMatch(/\.is-proximity-faded\s*\{\s*opacity:\s*0\.14\s*!important;\s*\}/);
    expect(opticsSource).not.toMatch(/\.is-proximity-faded\b[^}]*pointer-events\s*:/i);
  });

  it('keeps syncing transfer pill glass backdrop-filter and refraction intact', () => {
    expect(transferPillSource).toMatch(/data-transfer-state="syncing"\]\s+\.transfer-pill-ring[^}]*isolation:\s*isolate/s);
    expect(transferPillSource).not.toMatch(/data-transfer-state="syncing"[^}]*backdrop-filter:\s*none/s);
    expect(transferPillSource).not.toMatch(/data-transfer-state="syncing"[^}]*lg-refract-backdrop[^}]*opacity:\s*0/s);
  });

  it('never downgrades the selected optical tier during writing, motion, or slow frames', () => {
    vi.useFakeTimers();
    setOpticalTier('full', { source: 'default' });
    const target = document.createElement('div');
    target.dataset.lgProximityTarget = '';
    target.getBoundingClientRect = () => new DOMRect(0, 0, 20, 20);
    document.body.append(target);
    let now = 0;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      return window.setTimeout(() => {
        now += 80;
        cb(now);
      }, 80);
    });

    enterWritingLock(10, 10);
    pulseGlassMotion();
    for (let i = 0; i < 8; i++) {
      updateProximity(10 + i, 10);
      vi.advanceTimersByTime(85);
    }
    expect(document.documentElement.dataset.opticalTier).toBe('full');
    expect(getOpticalTier()).toBe('full');

    exitWritingLock();
    vi.advanceTimersByTime(250);
    expect(document.documentElement.dataset.opticalTier).toBe('full');
    rafSpy.mockRestore();
    nowSpy.mockRestore();
  });

  it('measures proximity targets once per writing lock and reuses their rects', () => {
    vi.useFakeTimers();
    const target = document.createElement('div');
    target.dataset.lgProximityTarget = '';
    const measure = vi.fn(() => ({ left: 0, top: 0, right: 20, bottom: 20, width: 20, height: 20 } as DOMRect));
    target.getBoundingClientRect = measure;
    document.body.append(target);

    enterWritingLock();
    expect(measure).toHaveBeenCalledOnce();
    updateProximity(21, 21);
    updateProximity(22, 22);
    act(() => vi.advanceTimersByTime(16));
    expect(measure).toHaveBeenCalledOnce();
    expect(target.classList.contains('is-proximity-faded')).toBe(true);
    measure.mockReturnValue(new DOMRect(100, 100, 20, 20));
    window.dispatchEvent(new Event('resize'));
    updateProximity(22, 22);
    vi.advanceTimersToNextFrame();
    expect(measure).toHaveBeenCalledTimes(2);
    expect(target.classList.contains('is-proximity-faded')).toBe(false);
    exitWritingLock();
    vi.advanceTimersByTime(210);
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
