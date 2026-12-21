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
