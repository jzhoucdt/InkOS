import { useLayoutEffect } from 'react';
import { getLocale, type ResolvedLocale } from '../i18n';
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

export function suiteAppDestination(app: SuiteApp, desktop: boolean, locale: ResolvedLocale = getLocale()) {
  const english = locale === 'en-US';
  const webUrl = app.url?.trim();
  const protocol = app.desktopProtocol?.trim();
  const downloadUrl = app.downloadUrl?.trim();
  if (webUrl && /^https?:\/\//i.test(webUrl) && URL.canParse(webUrl)) {
    return { kind: 'web', url: webUrl, label: english ? 'Open ↗' : '打开 ↗' } as const;
  }
  if (desktop && protocol && /^[a-z][a-z\d+.-]*:\/\//i.test(protocol) && URL.canParse(protocol)) {
    return { kind: 'desktop', url: protocol, label: english ? 'Open desktop ↗' : '打开桌面端 ↗' } as const;
  }
  if (downloadUrl && /^https?:\/\//i.test(downloadUrl) && URL.canParse(downloadUrl)) {
    return { kind: 'web', url: downloadUrl, label: english ? 'Learn more ↗' : '了解与获取 ↗' } as const;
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

/** Resolves the accent preset to the prototype's four accent tokens, or `null` to keep the stylesheet defaults. */
export function accentTokens(mode: 'light' | 'dark', color: string): Record<(typeof ACCENT_PROPERTIES)[number], string> | null {
  if (!isHexColor(color) || legacyDefaultAccents.includes(color.toUpperCase())) return null;
  const dark = mode === 'dark';
  return {
    '--accent': color,
    '--accent-hover': `color-mix(in srgb, ${color} 86%, ${dark ? 'white' : 'black'})`,
    '--accent-soft': `color-mix(in srgb, ${color} ${dark ? 14 : 10}%, transparent)`,
    '--accent-ring': `color-mix(in srgb, ${color} ${dark ? 34 : 28}%, transparent)`,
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
