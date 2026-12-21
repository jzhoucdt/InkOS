// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InkTileCache } from '../../canvas/tileCache';
import { inkDb } from '../../db/inkDb';
import { PdfRasterPool, pdfRasterSize } from '../../pdf/pdfRasterPool';
import { resetCheckedLegacyClipsForTest, upgradeLegacyClips } from '../../pdf/upgradeLegacyClips';
import { useInkStore } from '../../store/useInkStore';
import type { PdfClipCard } from '../../types/ink';
import {
  detectBrowserEngine,
  resetHardwareProfileForTest,
  resolveHardwareProfile,
  setHardwareProfileOverrideForTest,
} from '../hardwareProfile';

const { getDocumentMock } = vi.hoisted(() => ({
  getDocumentMock: vi.fn(() => ({ promise: Promise.resolve({}), destroy: vi.fn() })),
}));

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  getDocument: getDocumentMock,
  GlobalWorkerOptions: { workerSrc: '', rendererSrc: '' },
  PDFDataRangeTransport: class {},
}));

import { loadPdf } from '../../pdf/pdfLoader';

const CHROME_DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const FIREFOX_DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:136.0) Gecko/20100101 Firefox/136.0';
const SAFARI_DESKTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const ANDROID_TABLET_UA = 'Mozilla/5.0 (Linux; Android 13; Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const IOS_CHROME_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/134.0.0.0 Mobile/15E148 Safari/604.1';

function pngHeader(width: number, height: number) {
  const bytes = new Uint8Array(24);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
  const data = new DataView(bytes.buffer);
  data.setUint32(16, width);
  data.setUint32(20, height);
  return `data:image/png;base64,${btoa(String.fromCharCode(...bytes))}`;
}

afterEach(() => {
  resetHardwareProfileForTest();
  resetCheckedLegacyClipsForTest();
  getDocumentMock.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('hardware capability profile', () => {
  it('detects browser engines including iOS WebKit browsers', () => {
    expect(detectBrowserEngine(CHROME_DESKTOP_UA, true)).toBe('chromium');
    expect(detectBrowserEngine(FIREFOX_DESKTOP_UA, false)).toBe('firefox');
    expect(detectBrowserEngine(SAFARI_DESKTOP_UA, false)).toBe('safari');
    expect(detectBrowserEngine(IOS_CHROME_UA, false)).toBe('safari');
    expect(detectBrowserEngine('CustomAgent/1.0', false)).toBe('other');
  });

  it('classifies constrained, balanced, and high-capacity devices deterministically', () => {
    const lowRam = resolveHardwareProfile({
      deviceMemory: 4,
      hardwareConcurrency: 8,
      maxTouchPoints: 0,
      viewportWidth: 1440,
      coarsePointer: false,
      userAgent: CHROME_DESKTOP_UA,
      hasWindowChrome: true,
      softwareRenderer: false,
    });
    expect(lowRam.tier).toBe('constrained');
    expect(lowRam.pdf.enableHWA).toBe(false);

    const lowCoreMobile = resolveHardwareProfile({
      deviceMemory: undefined,
      hardwareConcurrency: 4,
      maxTouchPoints: 5,
      viewportWidth: 820,
      coarsePointer: true,
      userAgent: ANDROID_TABLET_UA,
      hasWindowChrome: true,
      softwareRenderer: false,
    });
    expect(lowCoreMobile.tier).toBe('constrained');
    expect(lowCoreMobile.isMobileOrTablet).toBe(true);
    expect(lowCoreMobile.pdf.enableHWA).toBe(false);

    const softwareGpu = resolveHardwareProfile({
      deviceMemory: 16,
      hardwareConcurrency: 12,
      maxTouchPoints: 0,
      viewportWidth: 1920,
      coarsePointer: false,
      userAgent: CHROME_DESKTOP_UA,
      hasWindowChrome: true,
      softwareRenderer: true,
    });
    expect(softwareGpu.tier).toBe('constrained');
    expect(softwareGpu.pdf.enableHWA).toBe(false);

    const midRange = resolveHardwareProfile({
      deviceMemory: 6,
      hardwareConcurrency: 8,
      maxTouchPoints: 0,
      viewportWidth: 1440,
      coarsePointer: false,
      userAgent: CHROME_DESKTOP_UA,
      hasWindowChrome: true,
      softwareRenderer: false,
    });
    expect(midRange.tier).toBe('balanced');
    expect(midRange.pdf.enableHWA).toBe(true);

    const modernTablet = resolveHardwareProfile({
      deviceMemory: undefined,
      hardwareConcurrency: 8,
      maxTouchPoints: 5,
      viewportWidth: 1024,
      coarsePointer: true,
      userAgent: SAFARI_DESKTOP_UA,
      hasWindowChrome: false,
      softwareRenderer: false,
    });
    expect(modernTablet.tier).toBe('balanced');
    expect(modernTablet.isMobileOrTablet).toBe(true);

    const safariDesktop = resolveHardwareProfile({
      deviceMemory: undefined,
      hardwareConcurrency: 8,
      maxTouchPoints: 0,
      viewportWidth: 1728,
      coarsePointer: false,
      userAgent: SAFARI_DESKTOP_UA,
      hasWindowChrome: false,
      softwareRenderer: false,
    });
    expect(safariDesktop.tier).toBe('high-capacity');
    expect(safariDesktop.engine).toBe('safari');
    expect(safariDesktop.pdf.enableHWA).toBe(true);

    const chromeDesktop = resolveHardwareProfile({
      deviceMemory: 16,
      hardwareConcurrency: 12,
      maxTouchPoints: 10,
      viewportWidth: 1920,
      coarsePointer: false,
      userAgent: CHROME_DESKTOP_UA,
      hasWindowChrome: true,
      softwareRenderer: false,
    });
    expect(chromeDesktop.tier).toBe('high-capacity');
    expect(chromeDesktop.isMobileOrTablet).toBe(false);
    expect(chromeDesktop.pdf.enableHWA).toBe(true);
  });

  it('cuts combined bitmap budgets by at least 50% on constrained profiles vs 960 MB baseline', () => {
    const high = resolveHardwareProfile({
      deviceMemory: 16,
      hardwareConcurrency: 12,
      maxTouchPoints: 0,
      viewportWidth: 1920,
      coarsePointer: false,
      userAgent: CHROME_DESKTOP_UA,
      hasWindowChrome: true,
      softwareRenderer: false,
    });
    const constrained = resolveHardwareProfile({
      deviceMemory: 4,
      hardwareConcurrency: 4,
      maxTouchPoints: 5,
      viewportWidth: 768,
      coarsePointer: true,
      userAgent: ANDROID_TABLET_UA,
      hasWindowChrome: true,
      softwareRenderer: false,
    });

    const combinedBytes = (profile: typeof high) =>
      (profile.budgets.tileCache.globalPixelBudget
        + profile.budgets.inkCanvas.infiniteAggregateBudget
        + profile.budgets.pdfRaster.maxPoolPixels) * 4;

    expect(combinedBytes(high)).toBe(960_000_000);
    expect(combinedBytes(constrained)).toBeLessThanOrEqual(480_000_000);
    expect(constrained.budgets.pdfRaster.maxInFlight).toBe(1);
    expect(constrained.budgets.pdfClip.minLegacyDpr).toBe(1);
  });

  it('scales InkTileCache and PdfRasterPool defaults while preserving constructor overrides', () => {
    const constrained = resolveHardwareProfile({
      deviceMemory: 2,
      hardwareConcurrency: 2,
      maxTouchPoints: 5,
      viewportWidth: 390,
      coarsePointer: true,
      userAgent: ANDROID_TABLET_UA,
      hasWindowChrome: true,
      softwareRenderer: false,
    });
    setHardwareProfileOverrideForTest(constrained);

    const defaultCache = new InkTileCache();
    expect(defaultCache.pixelBudget).toBe(constrained.budgets.tileCache.pixelBudget);
    expect(defaultCache.globalPixelBudget).toBe(constrained.budgets.tileCache.globalPixelBudget);

    const customCache = new InkTileCache({ pixelBudget: 5_000_000, globalPixelBudget: 10_000_000 });
    expect(customCache.pixelBudget).toBe(5_000_000);
    expect(customCache.globalPixelBudget).toBe(10_000_000);

    const defaultPool = new PdfRasterPool();
    expect(defaultPool.maxInFlight).toBe(constrained.budgets.pdfRaster.maxInFlight);
    expect(defaultPool.maxPixels).toBe(constrained.budgets.pdfRaster.maxPoolPixels);
    expect(defaultPool.replacementPixels).toBe(constrained.budgets.pdfRaster.maxRasterPixels);

    const customPool = new PdfRasterPool(3, 24, 6);
    expect(customPool.maxInFlight).toBe(3);
    expect(customPool.maxPixels).toBe(24);
    expect(customPool.replacementPixels).toBe(6);

    const capped = pdfRasterSize(4000, 4000, 4);
    expect(capped.width * capped.height).toBeLessThanOrEqual(constrained.budgets.pdfRaster.maxRasterPixels);
  });

  it('gates PDF.js enableHWA via the hardware capability profile', () => {
    const constrained = resolveHardwareProfile({
      deviceMemory: 4,
      hardwareConcurrency: 4,
      maxTouchPoints: 0,
      viewportWidth: 1280,
      coarsePointer: false,
      userAgent: CHROME_DESKTOP_UA,
      hasWindowChrome: true,
      softwareRenderer: false,
    });
    setHardwareProfileOverrideForTest(constrained);
    loadPdf(new Uint8Array([1, 2, 3]));
    expect(getDocumentMock).toHaveBeenLastCalledWith(expect.objectContaining({ enableHWA: false }));

    const high = resolveHardwareProfile({
      deviceMemory: 16,
      hardwareConcurrency: 8,
      maxTouchPoints: 0,
      viewportWidth: 1920,
      coarsePointer: false,
      userAgent: CHROME_DESKTOP_UA,
      hasWindowChrome: true,
      softwareRenderer: false,
    });
    setHardwareProfileOverrideForTest(high);
    loadPdf(new Uint8Array([1, 2, 3]));
    expect(getDocumentMock).toHaveBeenLastCalledWith(expect.objectContaining({ enableHWA: true }));
  });

  it('does not force dpr >= 2 in upgradeLegacyClips on constrained 1x displays', async () => {
    const constrained = resolveHardwareProfile({
      deviceMemory: 2,
      hardwareConcurrency: 2,
      maxTouchPoints: 5,
      viewportWidth: 768,
      coarsePointer: true,
      userAgent: ANDROID_TABLET_UA,
      hasWindowChrome: true,
      softwareRenderer: false,
    });
    setHardwareProfileOverrideForTest(constrained);
    vi.stubGlobal('devicePixelRatio', 1);

    const previous = useInkStore.getState();
    const targetId = 'board:constrained-legacy-clip';
    const clip: PdfClipCard = {
      id: 'constrained-clip',
      targetId,
      sourceDocId: 'constrained-doc',
      sourcePage: 1,
      sourceRect: { minX: 10, minY: 20, maxX: 110, maxY: 40 },
      imageDataUrl: pngHeader(200, 40),
      x: 10,
      y: 20,
      width: 100,
      height: 20,
      createdAt: 1,
    };
    useInkStore.setState({ clipsByTarget: { [targetId]: [clip] } });
    await inkDb.clips.put(clip);

    const getViewport = vi.fn(({ scale, offsetX, offsetY }: { scale: number; offsetX?: number; offsetY?: number }) =>
      ({ width: 800 * scale, height: 600 * scale, offsetX, offsetY }));
    const render = vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() }));
    const pdf = { numPages: 1, getPage: async () => ({ getViewport, render, cleanup: vi.fn() }) } as unknown as PDFDocumentProxy;
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(function (this: HTMLCanvasElement) {
      return pngHeader(this.width, this.height);
    });

    try {
      await upgradeLegacyClips(pdf, clip.sourceDocId, new AbortController().signal);
      // With dpr = 1 (not forced to 2), computeClipCaptureScale(100, 20, 1) yields 3.5 -> 350x70 instead of 400x80.
      expect(getViewport).toHaveBeenCalledWith({ scale: 3.5, offsetX: -35, offsetY: -70 });
      expect(useInkStore.getState().clipsByTarget[targetId]?.[0]?.imageDataUrl).toBe(pngHeader(350, 70));
    } finally {
      await useInkStore.getState().flushPersistence();
      await inkDb.clips.delete(clip.id);
      useInkStore.setState(previous);
    }
  });
});
