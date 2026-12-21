// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  resetHardwareProfileForTest,
  resolveHardwareProfile,
  setHardwareProfileOverrideForTest,
} from '../../../runtime/hardwareProfile';
import {
  detectDefaultTier,
  getOpticalTier,
  mountSpringLens,
  resetRefractionFilterCacheForTest,
  setOpticalTier,
} from '../glassEngine';
import { LiquidGlassDefs } from '../LiquidGlassDefs';

const CHROME_DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const FIREFOX_DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:136.0) Gecko/20100101 Firefox/136.0';
const SAFARI_DESKTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';

function stubDisplacementCanvas() {
  const imageData = { data: new Uint8ClampedArray(80 * 128 * 4) };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ({
    createImageData: () => imageData,
    putImageData: vi.fn(),
  }) as unknown as CanvasRenderingContext2D);
  return vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,AA==');
}

function mockBox(el: HTMLElement, x: number, y: number, w: number, h: number) {
  Object.defineProperty(el, 'offsetLeft', { configurable: true, value: x });
  Object.defineProperty(el, 'offsetTop', { configurable: true, value: y });
  Object.defineProperty(el, 'offsetWidth', { configurable: true, value: w });
  Object.defineProperty(el, 'offsetHeight', { configurable: true, value: h });
  el.getBoundingClientRect = () => ({
    left: x, top: y, right: x + w, bottom: y + h, width: w, height: h, x, y, toJSON: () => ({}),
  } as DOMRect);
}

afterEach(() => {
  cleanup();
  resetHardwareProfileForTest();
  resetRefractionFilterCacheForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  delete document.documentElement.dataset.opticalTier;
});

describe('hardware-aware glass optics and reduced motion', () => {
  it('selects satin on constrained devices and reduced-transparency, specular on Firefox/Safari, and full only on capable Chromium', () => {
    setHardwareProfileOverrideForTest(resolveHardwareProfile({
      deviceMemory: 4,
      hardwareConcurrency: 4,
      maxTouchPoints: 0,
      viewportWidth: 1280,
      coarsePointer: false,
      userAgent: CHROME_DESKTOP_UA,
      hasWindowChrome: true,
      prefersReducedTransparency: false,
      softwareRenderer: false,
    }));
    expect(detectDefaultTier()).toBe('satin');

    setHardwareProfileOverrideForTest(resolveHardwareProfile({
      deviceMemory: 16,
      hardwareConcurrency: 12,
      maxTouchPoints: 0,
      viewportWidth: 1920,
      coarsePointer: false,
      userAgent: CHROME_DESKTOP_UA,
      hasWindowChrome: true,
      prefersReducedTransparency: true,
      softwareRenderer: false,
    }));
    expect(detectDefaultTier()).toBe('satin');

    setHardwareProfileOverrideForTest(resolveHardwareProfile({
      deviceMemory: 16,
      hardwareConcurrency: 12,
      maxTouchPoints: 0,
      viewportWidth: 1920,
      coarsePointer: false,
      userAgent: FIREFOX_DESKTOP_UA,
      hasWindowChrome: false,
      prefersReducedTransparency: false,
      softwareRenderer: false,
    }));
    expect(detectDefaultTier()).toBe('specular');

    setHardwareProfileOverrideForTest(resolveHardwareProfile({
      deviceMemory: undefined,
      hardwareConcurrency: 8,
      maxTouchPoints: 0,
      viewportWidth: 1728,
      coarsePointer: false,
      userAgent: SAFARI_DESKTOP_UA,
      hasWindowChrome: false,
      prefersReducedTransparency: false,
      softwareRenderer: false,
    }));
    expect(detectDefaultTier()).toBe('specular');

    setHardwareProfileOverrideForTest(resolveHardwareProfile({
      deviceMemory: 16,
      hardwareConcurrency: 12,
      maxTouchPoints: 0,
      viewportWidth: 1920,
      coarsePointer: false,
      userAgent: CHROME_DESKTOP_UA,
      hasWindowChrome: true,
      prefersReducedTransparency: false,
      softwareRenderer: false,
    }));
    expect(detectDefaultTier()).toBe('full');
  });

  it('defers mounting SVG refraction filters at startup on non-Chromium/constrained devices and mounts lazily once when entering full', () => {
    const toDataURL = stubDisplacementCanvas();
    setHardwareProfileOverrideForTest(resolveHardwareProfile({
      deviceMemory: 16,
      hardwareConcurrency: 12,
      maxTouchPoints: 0,
      viewportWidth: 1920,
      coarsePointer: false,
      userAgent: FIREFOX_DESKTOP_UA,
      hasWindowChrome: false,
      prefersReducedTransparency: false,
      softwareRenderer: false,
    }));

    render(<LiquidGlassDefs />);
    expect(getOpticalTier()).toBe('specular');
    expect(document.querySelectorAll('#lg-svg-defs filter')).toHaveLength(0);
    expect(toDataURL).not.toHaveBeenCalled();

    // Switching manually to 'full' populates #lg-svg-defs lazily once.
    setOpticalTier('full', { source: 'user' });
    expect(getOpticalTier()).toBe('full');
    expect(document.querySelectorAll('#lg-svg-defs filter')).toHaveLength(8);
    expect(toDataURL).toHaveBeenCalledTimes(8);

    // Switching away and back does not remount or regenerate displacement canvases.
    setOpticalTier('satin', { source: 'user' });
    setOpticalTier('full', { source: 'user' });
    expect(document.querySelectorAll('#lg-svg-defs filter')).toHaveLength(8);
    expect(toDataURL).toHaveBeenCalledTimes(8);
  });

  it('mounts SVG refraction filters when capable Chromium defaults to full', () => {
    const toDataURL = stubDisplacementCanvas();
    setHardwareProfileOverrideForTest(resolveHardwareProfile({
      deviceMemory: 16,
      hardwareConcurrency: 12,
      maxTouchPoints: 0,
      viewportWidth: 1920,
      coarsePointer: false,
      userAgent: CHROME_DESKTOP_UA,
      hasWindowChrome: true,
      prefersReducedTransparency: false,
      softwareRenderer: false,
    }));

    render(<LiquidGlassDefs />);
    expect(getOpticalTier()).toBe('full');
    expect(document.querySelectorAll('#lg-svg-defs filter')).toHaveLength(8);
    expect(toDataURL).toHaveBeenCalledTimes(8);
  });

  it('snaps mountSpringLens synchronously without requestAnimationFrame when prefers-reduced-motion is active', () => {
    setHardwareProfileOverrideForTest(resolveHardwareProfile({
      deviceMemory: 16,
      hardwareConcurrency: 12,
      maxTouchPoints: 0,
      viewportWidth: 1920,
      coarsePointer: false,
      userAgent: CHROME_DESKTOP_UA,
      hasWindowChrome: true,
      prefersReducedMotion: true,
      softwareRenderer: false,
    }));

    const container = document.createElement('div');
    const lens = document.createElement('div');
    lens.className = 'lg-segmented-lens';
    const first = document.createElement('button');
    first.setAttribute('aria-pressed', 'true');
    const second = document.createElement('button');
    second.setAttribute('aria-pressed', 'false');
    container.append(lens, first, second);
    document.body.append(container);

    Object.defineProperty(first, 'offsetParent', { configurable: true, value: container });
    Object.defineProperty(second, 'offsetParent', { configurable: true, value: container });
    mockBox(container, 0, 0, 200, 40);
    mockBox(first, 4, 4, 80, 32);
    mockBox(second, 92, 4, 100, 32);

    const rafSpy = vi.spyOn(window, 'requestAnimationFrame');
    const controller = mountSpringLens(container)!;

    expect(lens.style.width).toBe('80px');
    expect(lens.style.height).toBe('32px');
    expect(lens.style.transform).toBe('translate3d(4px, 4px, 0)');
    expect(rafSpy).not.toHaveBeenCalled();

    first.setAttribute('aria-pressed', 'false');
    second.setAttribute('aria-pressed', 'true');
    controller.sync(true);

    expect(lens.style.width).toBe('100px');
    expect(lens.style.height).toBe('32px');
    expect(lens.style.transform).toBe('translate3d(92px, 4px, 0)');
    expect(lens.classList.contains('is-liquid-open')).toBe(false);
    expect(rafSpy).not.toHaveBeenCalled();

    controller.destroy();
  });
});
