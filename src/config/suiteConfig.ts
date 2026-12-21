import { useLayoutEffect } from 'react';
import { useInkStore } from '../store/useInkStore';

export interface SuiteApp {
  id: string;
  label: string;
  url?: string;
  icon?: string;
  subtitle?: string;
  downloadUrl?: string;
  desktopProtocol?: string;
}

export interface CloudExtensionConfig {
  enabled: boolean;
  defaultServerUrl: string;
  authMode: 'password' | 'phone-sms' | 'hybrid';
  phoneAuthBasePath?: string;
  requireLogin?: boolean;
  allowRegistration?: boolean;
  fallbackPasswordEnabled?: boolean;
  tokenLoginEnabled?: boolean;
}

export interface SuiteExtensionConfig {
  enabled: boolean;
  suiteName?: string;
  apps: SuiteApp[];
  auth?: { loginUrl?: string };
  sso?: { endpoint: string; profilePath: string; themeSyncEnabled: boolean };
  cloud?: CloudExtensionConfig;
}

export const suiteConfig: SuiteExtensionConfig = {
  enabled: false,
  apps: [],
  ...(import.meta.env.VITE_SUITE_LOGIN_URL ? { auth: { loginUrl: import.meta.env.VITE_SUITE_LOGIN_URL } } : {}),
};

export const defaultDaySuiteApp: SuiteApp = {
  id: 'day',
  label: '行板 · Folven Day',
  subtitle: '日程与专注',
  icon: '/icons/folven-day-ceramic.svg',
  downloadUrl: import.meta.env.VITE_FOLVEN_DAY_DOWNLOAD_URL || 'https://github.com/jzhoucdt/folven-day',
  desktopProtocol: import.meta.env.VITE_FOLVEN_DAY_PROTOCOL,
};

export function suiteAppDestination(app: SuiteApp, desktop: boolean) {
  const webUrl = app.url?.trim();
  const protocol = app.desktopProtocol?.trim();
  const downloadUrl = app.downloadUrl?.trim();
  if (webUrl && /^https?:\/\//i.test(webUrl) && URL.canParse(webUrl)) {
    return { kind: 'web', url: webUrl, label: '打开 ↗' } as const;
  }
  if (desktop && protocol && /^[a-z][a-z\d+.-]*:\/\//i.test(protocol) && URL.canParse(protocol)) {
    return { kind: 'desktop', url: protocol, label: '打开桌面端 ↗' } as const;
  }
  if (downloadUrl && /^https?:\/\//i.test(downloadUrl) && URL.canParse(downloadUrl)) {
    return { kind: 'web', url: downloadUrl, label: '了解与获取 ↗' } as const;
  }
  return null;
}

export const DEFAULT_ACCENT = '#0A0A0A';
const darkDefaultAccent = '#ECEDEF';
const legacyDefaultAccents = ['#5A4FD8', '#4F46E5', '#007AFF', '#0A84FF', DEFAULT_ACCENT, darkDefaultAccent];

function isHexColor(value: unknown): value is string {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
}

export function effectiveAccent(mode: 'light' | 'dark', color: string): string {
  if (legacyDefaultAccents.includes(color.toUpperCase())) {
    return mode === 'dark' ? darkDefaultAccent : DEFAULT_ACCENT;
  }
  return color;
}

/** Custom-property names that an accent preset overrides on `document.documentElement`. */
export const ACCENT_PROPERTIES = ['--accent', '--accent-hover', '--accent-soft', '--accent-ring'] as const;

function parseHexRgb(hex: string): [number, number, number] {
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ];
}

function blendRgb(base: [number, number, number], target: [number, number, number], weight: number): string {
  const inverse = 1 - weight;
  const r = Math.round(base[0] * weight + target[0] * inverse);
  const g = Math.round(base[1] * weight + target[1] * inverse);
  const b = Math.round(base[2] * weight + target[2] * inverse);
  return `rgb(${r}, ${g}, ${b})`;
}

/** Resolves the accent preset to the prototype's four accent tokens, or `null` to keep the stylesheet defaults. */
export function accentTokens(mode: 'light' | 'dark', color: string): Record<(typeof ACCENT_PROPERTIES)[number], string> | null {
  if (!isHexColor(color) || legacyDefaultAccents.includes(color.toUpperCase())) return null;
  const dark = mode === 'dark';
  const rgb = parseHexRgb(color);
  const target: [number, number, number] = dark ? [255, 255, 255] : [0, 0, 0];
  return {
    '--accent': color,
    '--accent-hover': blendRgb(rgb, target, 0.86),
    '--accent-soft': `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${dark ? 0.14 : 0.1})`,
    '--accent-ring': `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${dark ? 0.34 : 0.28})`,
  };
}

export function useAppTheme(followSystemTheme = false): void {
  const theme = useInkStore((state) => state.themeSettings);

  useLayoutEffect(() => {
    const root = document.documentElement;
    const systemTheme = followSystemTheme ? window.matchMedia?.('(prefers-color-scheme: dark)') : undefined;
    const applyMode = () => {
      const mode = systemTheme ? (systemTheme.matches ? 'dark' : 'light') : theme.mode;
      root.classList.toggle('dark', mode === 'dark');
      root.dataset.theme = mode;
      const tokens = accentTokens(mode, theme.accentColor);
      for (const property of ACCENT_PROPERTIES) {
        if (tokens) root.style.setProperty(property, tokens[property]);
        else root.style.removeProperty(property);
      }
      const accent = effectiveAccent(mode, theme.accentColor);
      const channels = /^#([0-9a-f]{6})$/i.exec(accent)?.[1];
      if (channels) {
        const rgb = [0, 2, 4].map((offset) => Number.parseInt(channels.slice(offset, offset + 2), 16)).join(', ');
        root.style.setProperty('--accent-rgb', rgb);
      } else {
        root.style.removeProperty('--accent-rgb');
      }
    };
    applyMode();
    systemTheme?.addEventListener('change', applyMode);

    // UI Scale: normalize to 100 | 110 | 120, then convert to decimal factor
    const uiScalePct = typeof theme.uiScale === 'number' && [100, 110, 120].includes(theme.uiScale)
      ? theme.uiScale
      : 110;
    const scale = uiScalePct / 100;
    root.style.setProperty('--ink-ui-scale', String(scale));
    root.style.setProperty('--ui-scale', String(scale));
    root.dataset.uiScale = String(uiScalePct);

    // Legacy names set by earlier builds.
    root.style.removeProperty('--accent-strong');
    root.style.removeProperty('--accent-muted');
    return () => systemTheme?.removeEventListener('change', applyMode);
  }, [theme, followSystemTheme]);
}
