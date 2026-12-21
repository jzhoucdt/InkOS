export type HardwareTier = 'constrained' | 'balanced' | 'high-capacity';
export type BrowserEngine = 'chromium' | 'firefox' | 'safari' | 'other';

export interface HardwareSignals {
  deviceMemory?: number;
  hardwareConcurrency?: number;
  maxTouchPoints: number;
  viewportWidth: number;
  coarsePointer: boolean;
  userAgent: string;
  hasWindowChrome: boolean;
  prefersReducedTransparency: boolean;
  prefersReducedMotion: boolean;
  softwareRenderer: boolean;
}

export interface HardwareBudgets {
  tileCache: {
    pixelBudget: number;
    globalPixelBudget: number;
  };
  inkCanvas: {
    finitePixelBudget: number;
    infinitePixelBudget: number;
    finiteAggregateBudget: number;
    infiniteAggregateBudget: number;
  };
  pdfRaster: {
    maxPoolPixels: number;
    maxRasterPixels: number;
    maxInFlight: number;
  };
  pdfClip: {
    minLegacyDpr: number;
  };
}

export interface HardwareCapabilityProfile {
  tier: HardwareTier;
  engine: BrowserEngine;
  isMobileOrTablet: boolean;
  softwareRenderer: boolean;
  prefersReducedTransparency: boolean;
  prefersReducedMotion: boolean;
  pdf: {
    enableHWA: boolean;
  };
  budgets: HardwareBudgets;
}

const TIER_BUDGETS: Record<HardwareTier, HardwareBudgets> = {
  'high-capacity': {
    tileCache: {
      pixelBudget: 32_000_000,
      globalPixelBudget: 128_000_000,
    },
    inkCanvas: {
      finitePixelBudget: 6_000_000,
      infinitePixelBudget: 16_000_000,
      finiteAggregateBudget: 24_000_000,
      infiniteAggregateBudget: 64_000_000,
    },
    pdfRaster: {
      maxPoolPixels: 48_000_000,
      maxRasterPixels: 8_000_000,
      maxInFlight: 2,
    },
    pdfClip: {
      minLegacyDpr: 2,
    },
  },
  balanced: {
    tileCache: {
      pixelBudget: 24_000_000,
      globalPixelBudget: 88_000_000,
    },
    inkCanvas: {
      finitePixelBudget: 4_500_000,
      infinitePixelBudget: 12_000_000,
      finiteAggregateBudget: 18_000_000,
      infiniteAggregateBudget: 48_000_000,
    },
    pdfRaster: {
      maxPoolPixels: 32_000_000,
      maxRasterPixels: 6_000_000,
      maxInFlight: 2,
    },
    pdfClip: {
      minLegacyDpr: 2,
    },
  },
  constrained: {
    tileCache: {
      pixelBudget: 12_000_000,
      globalPixelBudget: 48_000_000,
    },
    inkCanvas: {
      finitePixelBudget: 3_000_000,
      infinitePixelBudget: 8_000_000,
      finiteAggregateBudget: 12_000_000,
      infiniteAggregateBudget: 28_000_000,
    },
    pdfRaster: {
      maxPoolPixels: 20_000_000,
      maxRasterPixels: 4_000_000,
      maxInFlight: 1,
    },
    pdfClip: {
      minLegacyDpr: 1,
    },
  },
};

function matchesMedia(query: string): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return Boolean(window.matchMedia(query)?.matches);
  } catch {
    return false;
  }
}

function finitePositiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function detectBrowserEngine(userAgent: string, hasWindowChrome: boolean): BrowserEngine {
  // All iOS browsers run on WebKit regardless of UA branding (CriOS/FxiOS/EdgiOS).
  if (/iPhone|iPad|iPod/i.test(userAgent)) return 'safari';
  if (/Firefox|FxiOS/i.test(userAgent)) return 'firefox';
  if (hasWindowChrome || /Edg|Chrome|Chromium|OPR|Brave/i.test(userAgent)) return 'chromium';
  if (/Safari/i.test(userAgent)) return 'safari';
  return 'other';
}

export function readHardwareSignals(): HardwareSignals {
  const nav = typeof navigator !== 'undefined'
    ? (navigator as Navigator & { deviceMemory?: number })
    : undefined;
  const win = typeof window !== 'undefined'
    ? (window as Window & { chrome?: unknown })
    : undefined;

  const userAgent = nav?.userAgent ?? '';
  const deviceMemory = finitePositiveNumber(nav?.deviceMemory);
  const hardwareConcurrency = finitePositiveNumber(nav?.hardwareConcurrency);
  const maxTouchPoints = typeof nav?.maxTouchPoints === 'number' && Number.isFinite(nav.maxTouchPoints)
    ? Math.max(0, nav.maxTouchPoints)
    : 0;
  const viewportWidth = typeof win?.innerWidth === 'number' && Number.isFinite(win.innerWidth)
    ? Math.max(0, win.innerWidth)
    : 0;
  const hasWindowChrome = Boolean(win?.chrome);
  const coarsePointer = matchesMedia('(pointer: coarse)');
  const prefersReducedTransparency = matchesMedia('(prefers-reduced-transparency: reduce)');
  const prefersReducedMotion = matchesMedia('(prefers-reduced-motion: reduce)');
  const softwareRenderer = /SwiftShader|llvmpipe|Software\s*Renderer|Mesa\s*OffScreen/i.test(userAgent);

  return {
    deviceMemory,
    hardwareConcurrency,
    maxTouchPoints,
    viewportWidth,
    coarsePointer,
    userAgent,
    hasWindowChrome,
    prefersReducedTransparency,
    prefersReducedMotion,
    softwareRenderer,
  };
}

export function resolveHardwareProfile(overrides?: Partial<HardwareSignals>): HardwareCapabilityProfile {
  const signals: HardwareSignals = {
    ...readHardwareSignals(),
    ...overrides,
  };

  const engine = detectBrowserEngine(signals.userAgent, signals.hasWindowChrome);
  const isMobileUa = /Android|iPhone|iPad|iPod|Mobile|Tablet/i.test(signals.userAgent)
    || (/Macintosh/i.test(signals.userAgent) && signals.maxTouchPoints > 1);
  const hasTouch = signals.maxTouchPoints > 0 || signals.coarsePointer;
  const isCompactViewport = signals.viewportWidth > 0 && signals.viewportWidth <= 1024;
  const isMobileOrTablet = isMobileUa || (hasTouch && isCompactViewport);

  const memory = finitePositiveNumber(signals.deviceMemory);
  const cores = finitePositiveNumber(signals.hardwareConcurrency);

  let tier: HardwareTier;
  if (
    signals.softwareRenderer
    || (memory !== undefined && memory <= 4)
    || (cores !== undefined && cores <= 2)
    || (isMobileOrTablet && (memory === undefined || memory <= 4) && (cores === undefined || cores <= 4))
  ) {
    tier = 'constrained';
  } else if (
    (memory !== undefined && memory < 8)
    || (isMobileOrTablet && (memory === undefined || memory < 8))
    || (memory === undefined && cores !== undefined && cores < 4)
  ) {
    tier = 'balanced';
  } else {
    tier = 'high-capacity';
  }

  return {
    tier,
    engine,
    isMobileOrTablet,
    softwareRenderer: signals.softwareRenderer,
    prefersReducedTransparency: signals.prefersReducedTransparency,
    prefersReducedMotion: signals.prefersReducedMotion,
    pdf: {
      enableHWA: tier !== 'constrained' && !signals.softwareRenderer,
    },
    budgets: TIER_BUDGETS[tier],
  };
}

let profileOverrideForTest: HardwareCapabilityProfile | null = null;

export function getHardwareProfile(): HardwareCapabilityProfile {
  return profileOverrideForTest ?? resolveHardwareProfile();
}

export function setHardwareProfileOverrideForTest(profile: HardwareCapabilityProfile | null): void {
  profileOverrideForTest = profile;
}

export function resetHardwareProfileForTest(): void {
  profileOverrideForTest = null;
}
