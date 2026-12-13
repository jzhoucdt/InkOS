import { isTauri } from '@tauri-apps/api/core';
import { useEffect, useSyncExternalStore } from 'react';
import type { SuiteExtensionConfig } from '../config/suiteConfig';
import { isTauriLocalOrigin, remoteHttpServerUrl } from '../config/tauriOrigin';
import { useInkStore } from '../store/useInkStore';

export interface SuiteProfile {
  accountId?: string;
  name?: string;
  phone?: string;
  avatarUrl?: string;
  accentColor?: string;
  lightAccentColor?: string;
  darkAccentColor?: string;
  themeMode?: 'light' | 'dark' | 'system';
}

function safeAvatar(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  if (/^\/(?!\/)[^\\\x00-\x20\x7f]*$/.test(value)) return value;
  if (/^data:image\/(png|jpeg|webp|gif);base64,[a-z0-9+/]+=*$/i.test(value)) return value;
  if (!/^https:\/\//i.test(value)) return;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch { /* The avatar is optional. */ }
}

export function parseSuiteProfile(value: unknown): SuiteProfile | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const record = value as Record<string, unknown>;
  const string = (entry: unknown) => typeof entry === 'string' ? entry.trim() || undefined : undefined;
  const color = (entry: unknown) => typeof entry === 'string' && /^#[0-9a-f]{6}$/i.test(entry) ? entry : undefined;
  const themeMode = record.themeMode;
  return {
    accountId: string(record.accountId), name: string(record.name), phone: string(record.phone),
    avatarUrl: safeAvatar(record.avatarUrl), accentColor: color(record.accentColor),
    lightAccentColor: color(record.lightAccentColor), darkAccentColor: color(record.darkAccentColor),
    themeMode: themeMode === 'light' || themeMode === 'dark' || themeMode === 'system' ? themeMode : undefined,
  };
}

export async function fetchSuiteProfile(config: SuiteExtensionConfig, options: {
  token?: string; signal?: AbortSignal;
} = {}): Promise<SuiteProfile | undefined> {
  if (!config.enabled || !config.sso) return;
  const { endpoint, profilePath } = config.sso;
  const origin = window.location.origin;
  const fallback = isTauri() || isTauriLocalOrigin(window.location.href)
    ? remoteHttpServerUrl(config.cloud?.defaultServerUrl) : origin;
  const serverUrl = endpoint.trim() || fallback;
  if (!serverUrl) return;
  const base = new URL(serverUrl, window.location.href);
  if (isTauriLocalOrigin(base)) return;
  const url = new URL(profilePath, `${base.href.replace(/\/$/, '')}/`);
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== base.origin || url.username || url.password) {
    throw new Error('Invalid suite profile endpoint');
  }
  const response = await fetch(url, { credentials: 'include', signal: options.signal, redirect: 'error', cache: 'no-store',
    headers: options.token ? { Authorization: `Bearer ${options.token}` } : undefined });
  if (!response.ok) throw new Error(`Suite profile request failed (${response.status})`);
  return parseSuiteProfile(await response.json());
}

let activeProfile: SuiteProfile | undefined;
let signInProfile: SuiteProfile | undefined;
let activeToken: string | undefined;
let anonymousProfileSuppressed = false;
let appliedTheme: string | undefined;
let fetchedProfile: { config: SuiteExtensionConfig; token?: string } | undefined;
let currentRequest: { config: SuiteExtensionConfig; token?: string; controller: AbortController; promise: Promise<void> } | undefined;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useActiveSuiteProfile(): SuiteProfile | undefined {
  return useSyncExternalStore(subscribe, () => activeProfile, () => undefined);
}

function publish(profile: SuiteProfile | undefined): void {
  if (JSON.stringify(activeProfile) === JSON.stringify(profile)) return;
  activeProfile = profile;
  for (const listener of listeners) listener();
}

function applyProfileTheme(config: SuiteExtensionConfig, profile: SuiteProfile): void {
  if (!config.sso?.themeSyncEnabled) return;
  const { themeMode, accentColor, lightAccentColor, darkAccentColor } = profile;
  if (!themeMode && !accentColor && !lightAccentColor && !darkAccentColor) return;
  const signature = JSON.stringify([profile.accountId, themeMode, accentColor, lightAccentColor, darkAccentColor]);
  if (signature === appliedTheme) return;
  appliedTheme = signature;
  const state = useInkStore.getState();
  const mode = themeMode === 'system' ? (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : themeMode;
  const accent = ((mode ?? state.themeSettings.mode) === 'dark' ? darkAccentColor : lightAccentColor) ?? accentColor;
  if (mode || accent) state.setThemeSettings({ ...(mode && { mode }), ...(accent && { accentColor: accent }) });
}

export function setActiveSuiteProfile(profile: SuiteProfile | undefined, token?: string): void {
  if (activeToken !== token) {
    currentRequest?.controller.abort();
    currentRequest = undefined;
    fetchedProfile = undefined;
    if (activeProfile?.accountId !== profile?.accountId) appliedTheme = undefined;
  }
  activeToken = token;
  if (token) anonymousProfileSuppressed = false;
  signInProfile = parseSuiteProfile(profile);
  publish(signInProfile);
}

export function clearActiveSuiteProfile(): void {
  currentRequest?.controller.abort();
  currentRequest = undefined;
  fetchedProfile = undefined;
  signInProfile = undefined;
  activeToken = undefined;
  anonymousProfileSuppressed = true;
  appliedTheme = undefined;
  publish(undefined);
}

export function refreshActiveSuiteProfile(config: SuiteExtensionConfig, token?: string): Promise<void> {
  if (activeToken !== token) setActiveSuiteProfile(undefined, token);
  if (activeProfile) applyProfileTheme(config, activeProfile);
  if (!config.enabled || !config.sso || (!token && (config.cloud?.enabled || anonymousProfileSuppressed))) {
    return Promise.resolve();
  }
  if (currentRequest?.config === config && currentRequest.token === token) return currentRequest.promise;
  currentRequest?.controller.abort();
  const controller = new AbortController();
  const promise = fetchSuiteProfile(config, { token, signal: controller.signal }).then((profile) => {
    if (controller.signal.aborted || !profile) return;
    publish({
      ...signInProfile,
      ...Object.fromEntries(Object.entries(profile).filter(([, value]) => value !== undefined)),
    });
    if (activeProfile) applyProfileTheme(config, activeProfile);
  }).catch(() => undefined).finally(() => {
    if (currentRequest?.controller !== controller) return;
    fetchedProfile = { config, token };
    currentRequest = undefined;
  });
  currentRequest = { config, token, controller, promise };
  return promise;
}

export function useSuiteProfile(config: SuiteExtensionConfig, token?: string): SuiteProfile | undefined {
  const hydrated = useInkStore((state) => state.hydrated);
  const profile = useActiveSuiteProfile();
  useEffect(() => {
    if (hydrated && (fetchedProfile?.config !== config || fetchedProfile.token !== token)) {
      void refreshActiveSuiteProfile(config, token);
    }
  }, [config, hydrated, token]);
  return profile;
}
