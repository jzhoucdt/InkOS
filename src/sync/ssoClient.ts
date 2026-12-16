import { isTauri } from '@tauri-apps/api/core';
import { useEffect, useSyncExternalStore } from 'react';
import type { SuiteExtensionConfig } from '../config/suiteConfig';
import { isTauriLocalOrigin, remoteHttpServerUrl } from '../config/tauriOrigin';
import { useInkStore } from '../store/useInkStore';

export interface SuiteProfile {
  accountId?: string;
  name?: string;
  username?: string;
  phone?: string;
  avatarUrl?: string;
  accentColor?: string;
  lightAccentColor?: string;
  darkAccentColor?: string;
  themeMode?: 'light' | 'dark' | 'system';
}

function safeAvatar(value: unknown, base?: string): string | undefined {
  if (typeof value !== 'string') return;
  if (/^data:image\/(png|jpeg|webp|gif);base64,[a-z0-9+/]+=*$/i.test(value)) return value;
  if (!value || /[\\\x00-\x1f\x7f]/.test(value) || value.startsWith('//')) return;
  try {
    if (!base && value.startsWith('/')) return value;
    const resolvedBase = base ? new URL(`${base.replace(/\/+$/, '')}/`, globalThis.location?.href) : undefined;
    const url = new URL(value, resolvedBase);
    if (url.username || url.password || isTauriLocalOrigin(url)) return;
    if (url.protocol === 'https:' || (url.protocol === 'http:' && url.origin === resolvedBase?.origin)) return url.href;
  } catch { /* The avatar is optional. */ }
}

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function parseSuiteProfile(value: unknown, base?: string): SuiteProfile | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const outer = fields(value);
  const data = fields(outer.data);
  const user = fields(data.user ?? outer.user);
  const record = { ...outer, ...data, ...user, ...fields(user.profile), ...fields(data.profile ?? outer.profile) };
  const string = (entry: unknown) => typeof entry === 'string' ? entry.trim() || undefined : undefined;
  const color = (entry: unknown) => typeof entry === 'string' && /^#[0-9a-f]{6}$/i.test(entry) ? entry : undefined;
  const themeMode = record.themeMode;
  return {
    accountId: string(record.accountId) ?? string(record.account_id),
    name: string(record.nickname) ?? string(record.display_name) ?? string(record.displayName) ?? string(record.name),
    username: string(record.username), phone: string(record.phone),
    avatarUrl: safeAvatar(string(record.avatarUrl) ?? string(record.avatar_url), base), accentColor: color(record.accentColor),
    lightAccentColor: color(record.lightAccentColor), darkAccentColor: color(record.darkAccentColor),
    themeMode: themeMode === 'light' || themeMode === 'dark' || themeMode === 'system' ? themeMode : undefined,
  };
}

function profileBase(config: SuiteExtensionConfig, serverUrl?: string): string | undefined {
  const desktop = isTauri() || isTauriLocalOrigin(window.location.href);
  const fallback = desktop ? remoteHttpServerUrl(serverUrl) ?? remoteHttpServerUrl(config.cloud?.defaultServerUrl) : window.location.origin;
  const endpoint = config.sso?.endpoint.trim();
  if (!endpoint || isTauriLocalOrigin(endpoint)) return fallback;
  if (!fallback) return remoteHttpServerUrl(endpoint);
  return remoteHttpServerUrl(new URL(endpoint, fallback).href);
}

export async function fetchSuiteProfile(config: SuiteExtensionConfig, options: {
  token?: string; signal?: AbortSignal; serverUrl?: string;
} = {}): Promise<SuiteProfile | undefined> {
  if (!config.enabled || !config.sso) return;
  const { profilePath } = config.sso;
  const serverUrl = profileBase(config, options.serverUrl);
  if (!serverUrl) return;
  const base = new URL(serverUrl);
  const url = new URL(profilePath, `${base.href.replace(/\/$/, '')}/`);
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== base.origin || url.username || url.password) {
    throw new Error('Invalid suite profile endpoint');
  }
  const response = await fetch(url, { credentials: options.token ? 'omit' : 'include', signal: options.signal, redirect: 'error', cache: 'no-store',
    headers: options.token ? { Authorization: `Bearer ${options.token}` } : undefined });
  if (!response.ok) throw new Error(`Suite profile request failed (${response.status})`);
  return parseSuiteProfile(await response.json(), serverUrl);
}

export function isAccountAvatar(url: string, config: SuiteExtensionConfig, serverUrl: string): boolean {
  try {
    const origin = new URL(url).origin;
    const server = new URL(serverUrl, window.location.href);
    if (origin === server.origin && !isTauriLocalOrigin(server)) return true;
    const base = config.enabled && config.sso && profileBase(config, serverUrl);
    return Boolean(base && origin === new URL(base).origin);
  } catch { return false; }
}

let activeProfile: SuiteProfile | undefined;
let remoteProfile: SuiteProfile | undefined;
let activeToken: string | undefined;
let anonymousProfileSuppressed = false;
let appliedTheme: string | undefined;
interface ProfileRequest { config: SuiteExtensionConfig; token?: string; serverUrl: string }
let fetchedProfile: ProfileRequest | undefined;
let currentRequest: (ProfileRequest & { controller: AbortController; promise: Promise<void> }) | undefined;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useActiveSuiteProfile(): SuiteProfile | undefined {
  const { authToken, accountId } = useInkStore((state) => state.workspaceSettings);
  return useSyncExternalStore(subscribe, () => {
    if ((authToken || undefined) !== activeToken || (accountId && activeProfile?.accountId && accountId !== activeProfile.accountId)) return;
    return activeProfile;
  }, () => undefined);
}

function publish(profile: SuiteProfile | undefined): void {
  const state = useInkStore.getState();
  const settings = state.workspaceSettings;
  if (profile && activeToken && activeToken === settings.authToken && settings.accountId && settings.accountId === profile.accountId) {
    const { name, username, avatarUrl } = profile;
    const accountProfile = { name, username, avatarUrl: avatarUrl?.includes('?') ? undefined : avatarUrl };
    const previous = settings.accountProfile;
    if (previous?.name !== name || previous?.username !== username || previous?.avatarUrl !== accountProfile.avatarUrl) {
      state.setWorkspaceSettings({ accountProfile });
    }
  }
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

function mergeProfiles(...profiles: (SuiteProfile | undefined)[]): SuiteProfile {
  return Object.fromEntries(profiles.flatMap((profile) => Object.entries(profile ?? {}).filter(([, value]) => value !== undefined)));
}

function setActiveSuiteProfile(profile: SuiteProfile | undefined, token?: string): void {
  if (activeToken !== token) {
    currentRequest?.controller.abort();
    currentRequest = undefined;
    fetchedProfile = undefined;
    remoteProfile = undefined;
    if (activeProfile?.accountId !== profile?.accountId) appliedTheme = undefined;
  }
  activeToken = token;
  if (token) anonymousProfileSuppressed = false;
  publish(profile);
}

export function applyVerifiedAccount(account: { accountId: string }, token: string, login?: unknown): void {
  const { serverUrl } = useInkStore.getState().workspaceSettings;
  const previous = activeToken === token && (!activeProfile?.accountId || activeProfile.accountId === account.accountId) ? activeProfile : undefined;
  const remote = previous && (!remoteProfile?.accountId || remoteProfile.accountId === account.accountId) ? remoteProfile : undefined;
  setActiveSuiteProfile(mergeProfiles(previous, parseSuiteProfile(login, serverUrl), parseSuiteProfile(account, serverUrl),
    remote, { accountId: account.accountId }), token);
}

export function clearActiveSuiteProfile(): void {
  currentRequest?.controller.abort();
  currentRequest = undefined;
  fetchedProfile = undefined;
  remoteProfile = undefined;
  activeToken = undefined;
  anonymousProfileSuppressed = true;
  appliedTheme = undefined;
  publish(undefined);
}

export function refreshActiveSuiteProfile(config: SuiteExtensionConfig, token?: string): Promise<void> {
  const { serverUrl, accountId, accountProfile } = useInkStore.getState().workspaceSettings;
  if (activeToken !== token) {
    const cached = token && accountId && accountProfile ? { ...parseSuiteProfile(accountProfile, serverUrl), accountId } : undefined;
    setActiveSuiteProfile(cached, token);
  }
  if (activeProfile) applyProfileTheme(config, activeProfile);
  if (!config.enabled || !config.sso || (!token && (config.cloud?.enabled || anonymousProfileSuppressed))) {
    return Promise.resolve();
  }
  if (currentRequest?.config === config && currentRequest.token === token && currentRequest.serverUrl === serverUrl) return currentRequest.promise;
  currentRequest?.controller.abort();
  const controller = new AbortController();
  const promise = fetchSuiteProfile(config, { token, serverUrl, signal: controller.signal }).then((profile) => {
    if (controller.signal.aborted || !profile) return;
    const current = useInkStore.getState().workspaceSettings;
    if ((current.authToken || undefined) !== token || current.serverUrl !== serverUrl) return;
    const verifiedId = current.accountId;
    if (verifiedId && profile.accountId && profile.accountId !== verifiedId) return;
    remoteProfile = profile;
    publish(mergeProfiles(activeProfile, profile, { accountId: verifiedId }));
    if (activeProfile) applyProfileTheme(config, activeProfile);
  }).catch(() => undefined).finally(() => {
    if (currentRequest?.controller !== controller) return;
    fetchedProfile = { config, token, serverUrl };
    currentRequest = undefined;
  });
  currentRequest = { config, token, serverUrl, controller, promise };
  return promise;
}

export function useSuiteProfile(config: SuiteExtensionConfig, token?: string): SuiteProfile | undefined {
  const hydrated = useInkStore((state) => state.hydrated);
  const serverUrl = useInkStore((state) => state.workspaceSettings.serverUrl);
  const profile = useActiveSuiteProfile();
  useEffect(() => {
    if (hydrated && (fetchedProfile?.config !== config || fetchedProfile.token !== token || fetchedProfile.serverUrl !== serverUrl)) {
      void refreshActiveSuiteProfile(config, token);
    }
  }, [config, hydrated, token, serverUrl]);
  return profile;
}
