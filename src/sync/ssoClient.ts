import { isTauri } from '@tauri-apps/api/core';
import { useEffect, useSyncExternalStore } from 'react';
import type { AliyunCaptchaConfig } from '../auth/useAliyunCaptcha';
import type { SuiteExtensionConfig } from '../config/suiteConfig';
import { isTauriLocalOrigin, remoteHttpServerUrl } from '../config/tauriOrigin';
import { revokeAccountSession } from '../db/accountSessionGuard';
import { isLanguagePreference, normalizeLanguageHint, useI18nStore, type LanguagePreference } from '../i18n';
import { deferDuringWritingFreeze, isWritingFrozen } from '../runtime/writingFreeze';
import { useInkStore } from '../store/useInkStore';
import { isMissingSyncEndpoint, isTransientAuthResponse, normalizeSyncUrl, SyncHttpError, type AuthSession } from './syncClient';
import { isHtmlPayload, parseApiJsonResponse, validateIdConfigResponse } from './networkGuard';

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
  language?: LanguagePreference;
  languageUpdatedAt?: number | null;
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

export function isInternalAccountId(value: string | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  return /^dailyos:/i.test(trimmed)
    || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed);
}

function visibleProfileLabel(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed || isInternalAccountId(trimmed)) return undefined;
  return trimmed;
}

export function parseSuiteProfile(value: unknown, base?: string): SuiteProfile | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const outer = fields(value);
  const data = fields(outer.data);
  const user = fields(data.user ?? outer.user);
  const record = { ...outer, ...data, ...user, ...fields(user.profile), ...fields(data.profile ?? outer.profile) };
  const prefs = { ...fields(record.preferences), ...fields(record.prefs_json), ...fields(user.preferences), ...fields(user.prefs_json) };
  const string = (entry: unknown) => typeof entry === 'string' ? entry.trim() || undefined : undefined;
  const color = (entry: unknown) => typeof entry === 'string' && /^#[0-9a-f]{6}$/i.test(entry) ? entry : undefined;
  const themeMode = record.themeMode;
  const rawLanguage = record.language ?? prefs.language;
  const language = isLanguagePreference(rawLanguage) ? rawLanguage : normalizeLanguageHint(rawLanguage);
  const rawLangUpdatedAt = record.languageUpdatedAt ?? record.language_updated_at ?? prefs.languageUpdatedAt ?? prefs.language_updated_at;
  const parsedLangUpdatedAt = typeof rawLangUpdatedAt === 'number' ? rawLangUpdatedAt
    : typeof rawLangUpdatedAt === 'string' ? Date.parse(rawLangUpdatedAt) : NaN;
  const languageUpdatedAt = Number.isFinite(parsedLangUpdatedAt) ? parsedLangUpdatedAt : null;
  const avatar = [record.avatarUrl, record.avatar_url, record.avatar].find((value) => value !== undefined);
  const avatarUrl = safeAvatar(string(avatar), base);
  const removeAvatar = avatar === null || (typeof avatar === 'string' && !avatar.trim());
  return {
    accountId: string(record.accountId) ?? string(record.account_id),
    name: visibleProfileLabel(string(record.nickname))
      ?? visibleProfileLabel(string(record.display_name))
      ?? visibleProfileLabel(string(record.displayName))
      ?? visibleProfileLabel(string(record.name)),
    username: visibleProfileLabel(string(record.username)),
    phone: string(record.phone),
    ...(avatarUrl || removeAvatar ? { avatarUrl } : {}), accentColor: color(record.accentColor),
    lightAccentColor: color(record.lightAccentColor), darkAccentColor: color(record.darkAccentColor),
    themeMode: themeMode === 'light' || themeMode === 'dark' || themeMode === 'system' ? themeMode : undefined,
    ...(language ? { language, languageUpdatedAt } : {}),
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
  if (!response.ok) {
    const errorText = await response.clone().text().catch(() => '');
    if ([407, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526].includes(response.status) || isHtmlPayload(errorText, response.headers.get('content-type'))) {
      await parseApiJsonResponse(response, url.href);
    }
    const body = fields(await response.clone().json().catch(() => undefined));
    const nested = fields(body.detail ?? body.error);
    const detail = configString(body.detail, nested.detail, body.message);
    const code = configString(body.code, nested.code);
    throw new SyncHttpError(response.status, [code, detail].filter(Boolean).join(' · ') || undefined);
  }
  return parseSuiteProfile(await parseApiJsonResponse<unknown>(response, url.href), serverUrl);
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
interface ProfileSession { token?: string; serverUrl: string; accountId?: string }
let activeSession: ProfileSession | undefined;
let appliedTheme: string | undefined;
const profileCooldownMs = 60_000;
const transientLifeosErrors = new WeakSet<Error>();
let lastAttempt: { source: string; startedAt: number } | undefined;
let currentRequest: { controller: AbortController; promise: Promise<void> } | undefined;
const listeners = new Set<() => void>();

function sameSession(token: string | undefined, serverUrl: string, accountId?: string): boolean {
  return activeSession !== undefined && activeSession.token === token && activeSession.serverUrl === serverUrl &&
    activeSession.accountId === accountId;
}

function resetRefresh(): void {
  currentRequest?.controller.abort();
  currentRequest = undefined;
  lastAttempt = undefined;
  remoteProfile = undefined;
  appliedTheme = undefined;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useActiveSuiteProfile(): SuiteProfile | undefined {
  const { authToken, serverUrl, accountId } = useInkStore((state) => state.workspaceSettings);
  return useSyncExternalStore(subscribe, () => {
    if (!sameSession(authToken || undefined, serverUrl, accountId)) return;
    return activeProfile;
  }, () => undefined);
}

function publish(profile: SuiteProfile | undefined): void {
  const state = useInkStore.getState();
  const settings = state.workspaceSettings;
  if (profile && settings.authToken && settings.accountId && settings.accountId === profile.accountId &&
      sameSession(settings.authToken, settings.serverUrl, settings.accountId)) {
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

function applyProfileLanguage(profile: SuiteProfile): void {
  if (!profile.language) return;
  const scope = profile.accountId ?? activeSession?.accountId ?? activeSession?.serverUrl;
  if (!scope) return;
  const i18n = useI18nStore.getState();
  i18n.selectScope(scope);
  useI18nStore.getState().acceptCloudLanguage(scope, {
    preference: profile.language,
    updatedAt: profile.languageUpdatedAt ?? null,
  });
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
  return Object.fromEntries(profiles.flatMap((profile) => Object.entries(profile ?? {})
    .filter(([key, value]) => value !== undefined || key === 'avatarUrl')));
}

function setActiveSuiteProfile(profile: SuiteProfile | undefined, session: ProfileSession): void {
  if (!sameSession(session.token, session.serverUrl, session.accountId)) resetRefresh();
  activeSession = session;
  publish(profile);
}

export function applyVerifiedAccount(account: { accountId: string }, token: string, login?: unknown): void {
  const { serverUrl, authToken, accountId } = useInkStore.getState().workspaceSettings;
  if (authToken !== token || (accountId && accountId !== account.accountId)) return;
  const previous = sameSession(token, serverUrl, accountId) && (!activeProfile?.accountId || activeProfile.accountId === account.accountId) ? activeProfile : undefined;
  const remote = previous && (!remoteProfile?.accountId || remoteProfile.accountId === account.accountId) ? remoteProfile : undefined;
  setActiveSuiteProfile(mergeProfiles(previous, parseSuiteProfile(login, serverUrl), parseSuiteProfile(account, serverUrl),
    remote, { accountId: account.accountId }), { token, serverUrl, accountId });
}

export function clearActiveSuiteProfile(): void {
  resetRefresh();
  activeSession = undefined;
  useI18nStore.getState().selectScope(null);
  publish(undefined);
}

export function refreshActiveSuiteProfile(config: SuiteExtensionConfig, token?: string): Promise<void> {
  const { serverUrl, accountId, accountProfile, authToken, refreshToken, syncMode } = useInkStore.getState().workspaceSettings;
  if ((authToken || undefined) !== token) return Promise.resolve();
  if (!sameSession(token, serverUrl, accountId)) {
    const cached = token && accountId && accountProfile ? { ...parseSuiteProfile(accountProfile, serverUrl), accountId } : undefined;
    setActiveSuiteProfile(cached, { token, serverUrl, accountId });
  }
  const hasSsoEndpoint = Boolean(config.enabled && config.sso?.endpoint.trim() && config.sso.profilePath.trim());
  const canFetchLifeosMe = Boolean(serverUrl.trim() && (accountId?.startsWith('dailyos:') || refreshToken?.trim() || syncMode === 'cloud'));
  if ((!hasSsoEndpoint && !canFetchLifeosMe) || !token) {
    resetRefresh();
    return Promise.resolve();
  }
  const source = hasSsoEndpoint
    ? JSON.stringify([config.sso!.endpoint, config.sso!.profilePath, config.cloud?.defaultServerUrl])
    : JSON.stringify(['lifeos-me', serverUrl, accountId]);
  if (lastAttempt && lastAttempt.source !== source) resetRefresh();
  if (activeProfile) {
    applyProfileTheme(config, activeProfile);
    applyProfileLanguage(activeProfile);
  }
  if (currentRequest) return currentRequest.promise;
  const startedAt = Date.now();
  if (lastAttempt && startedAt - lastAttempt.startedAt < profileCooldownMs) return Promise.resolve();
  lastAttempt = { source, startedAt };
  const controller = new AbortController();
  const loadProfile = hasSsoEndpoint
    ? fetchSuiteProfile(config, { token, serverUrl, signal: controller.signal })
    : fetchLifeosMe(serverUrl, token, controller.signal).then((me) => parseSuiteProfile(me, serverUrl));
  const promise = loadProfile.then((profile) => {
    if (controller.signal.aborted || !profile) return;
    const current = useInkStore.getState().workspaceSettings;
    if ((current.authToken || undefined) !== token || current.serverUrl !== serverUrl || current.accountId !== accountId) return;
    const verifiedId = current.accountId;
    if (verifiedId && profile.accountId && profile.accountId !== verifiedId) return;
    const { avatarUrl, ...details } = profile;
    remoteProfile = details;
    publish(mergeProfiles(activeProfile, profile, { accountId: verifiedId }));
    if (activeProfile) {
      applyProfileTheme(config, activeProfile);
      applyProfileLanguage(activeProfile);
    }
  }).catch((error: unknown) => {
    if (!controller.signal.aborted && !(error instanceof Error && transientLifeosErrors.has(error))) revokeAccountSession(error, { authToken: token, accountId });
  }).finally(() => {
    if (currentRequest?.controller !== controller) return;
    currentRequest = undefined;
  });
  currentRequest = { controller, promise };
  return promise;
}

export function useSuiteProfile(config: SuiteExtensionConfig, token?: string): SuiteProfile | undefined {
  const hydrated = useInkStore((state) => state.hydrated);
  const serverUrl = useInkStore((state) => state.workspaceSettings.serverUrl);
  const accountId = useInkStore((state) => state.workspaceSettings.accountId);
  const profile = useActiveSuiteProfile();
  useEffect(() => {
    if (!token) { resetRefresh(); return; }
    if (!hydrated) return;
    void refreshActiveSuiteProfile(config, token);
    if (!config.enabled || !config.sso?.endpoint.trim() || !config.sso.profilePath.trim()) return;
    let cancelDeferred: (() => void) | undefined;
    const refresh = () => {
      cancelDeferred?.();
      cancelDeferred = undefined;
      if (document.visibilityState === 'visible' && sameSession(token, serverUrl, accountId)) {
        if (isWritingFrozen()) {
          cancelDeferred = deferDuringWritingFreeze('sso-profile-refresh', refresh);
          return;
        }
        void refreshActiveSuiteProfile(config, token);
      }
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      cancelDeferred?.();
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [config, hydrated, token, serverUrl, accountId]);
  return profile;
}

export interface LifeosIdConfig extends AliyunCaptchaConfig {
  brand_name: string;
  signup_mode: string;
  terms_version: string;
  privacy_version: string;
  reset_password_url?: string;
  account_url?: string;
  apply_url?: string;
  sms_enabled?: boolean;
  [key: string]: unknown;
}

export interface InviteValidationResult {
  valid: boolean;
  message?: string;
  [key: string]: unknown;
}

export interface LifeosIdMe {
  accountId?: string;
  account_id?: string;
  id?: string;
  username?: string;
  email?: string;
  phone?: string;
  [key: string]: unknown;
}

export interface LifeosIdRegistration {
  phone: string;
  email?: string;
  sms_code: string;
  password: string;
  display_name?: string;
  invite_code?: string;
  terms_accepted: true;
  terms_version: string;
  privacy_version: string;
}

export type LifeosIdLogin = { phone: string; password: string } | { phone: string; sms_code: string } | { email: string; password: string };

export const fallbackLifeosIdConfig: LifeosIdConfig = {
  brand_name: '织野账号 · Folven ID',
  signup_mode: 'invite',
  terms_version: '2026-12-17',
  privacy_version: '2026-12-17',
  captcha_enabled: false,
};

export function lifeosIdPageUrl(serverUrl: string, config: LifeosIdConfig | undefined, page: 'account' | 'reset-password'): string | undefined {
  try {
    const normalized = normalizeSyncUrl(serverUrl);
    const base = new URL(`${normalized.replace(/\/+$/, '')}/`);
    const fallback = new URL(page === 'account' ? '/account' : '/reset-password', base).href;
    const configured = page === 'account' ? config?.account_url : config?.reset_password_url;
    if (typeof configured !== 'string' || !configured.trim()) return fallback;
    const candidate = configured.trim();
    if (candidate.startsWith('//') || candidate.includes('\\')) return fallback;
    const url = new URL(candidate, base);
    const sameOrigin = url.origin === base.origin && url.protocol === base.protocol;
    return !url.username && !url.password && (url.protocol === 'https:' || sameOrigin) ? url.href : fallback;
  } catch {
    return undefined;
  }
}

function lifeosIdBase(serverUrl: string): URL {
  const normalized = normalizeSyncUrl(serverUrl);
  return new URL(`${normalized.replace(/\/+$/, '')}/`);
}

function configRecord(value: unknown): Record<string, unknown> {
  const outer = fields(value);
  return { ...outer, ...fields(outer.data) };
}

function configString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
}

function normalizeCaptchaFields(record: Record<string, unknown>) {
  const nested = fields(record.captcha);
  return {
    captcha_enabled: typeof record.captcha_enabled === 'boolean' ? record.captcha_enabled
      : typeof nested.enabled === 'boolean' ? nested.enabled : undefined,
    captcha_prefix: configString(record.captcha_prefix, nested.prefix),
    captcha_scene_id: configString(record.captcha_scene_id, nested.scene_id, nested.sceneId),
    captcha_region: configString(record.captcha_region, nested.region),
  };
}

async function lifeosIdRequest<T>(
  serverUrl: string,
  path: string,
  options: { method?: 'GET' | 'POST'; body?: unknown; token?: string; signal?: AbortSignal } = {},
): Promise<T> {
  const base = lifeosIdBase(serverUrl);
  const url = new URL(path.replace(/^\/+/, ''), base);
  if (url.origin !== base.origin || !url.pathname.startsWith(`${base.pathname}api/id/`)) {
    throw new Error('Invalid Folven ID endpoint');
  }
  const headers = new Headers();
  if (options.body !== undefined) headers.set('Content-Type', 'application/json');
  if (options.token?.trim()) headers.set('Authorization', `Bearer ${options.token.trim()}`);
  const response = await fetch(url, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    credentials: isTauri() ? 'omit' : 'include',
    signal: options.signal,
    redirect: 'error',
    cache: 'no-store',
  });
  if (!response.ok) {
    const errorText = await response.clone().text().catch(() => '');
    if ([407, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526].includes(response.status) || isHtmlPayload(errorText, response.headers.get('content-type'))) {
      await parseApiJsonResponse(response, url.href);
    }
    const value: unknown = await response.clone().json().catch(() => undefined);
    const record = fields(value);
    const nested = fields(record.detail ?? record.error);
    const code = configString(record.code, nested.code);
    const detail = configString(record.detail, record.message, nested.detail, nested.message, record.error);
    const error = new SyncHttpError(response.status, [code, detail].filter(Boolean).join(' · ') || undefined);
    if (isTransientAuthResponse(response)) transientLifeosErrors.add(error);
    else if (options.token && !options.signal?.aborted) revokeAccountSession(error, { authToken: options.token });
    throw error;
  }
  return parseApiJsonResponse<T>(response, url.href);
}

function normalizeLifeosIdConfig(value: unknown): LifeosIdConfig {
  const record = configRecord(value);
  const captcha = normalizeCaptchaFields(record);
  return {
    ...fallbackLifeosIdConfig,
    ...record,
    ...captcha,
    brand_name: configString(record.brand_name) ?? fallbackLifeosIdConfig.brand_name,
    signup_mode: configString(record.signup_mode) ?? fallbackLifeosIdConfig.signup_mode,
    terms_version: configString(record.terms_version) ?? fallbackLifeosIdConfig.terms_version,
    privacy_version: configString(record.privacy_version) ?? fallbackLifeosIdConfig.privacy_version,
    captcha_enabled: captcha.captcha_enabled ?? false,
  };
}

export async function fetchInkAuthCaptchaConfig(serverUrl: string, signal?: AbortSignal): Promise<AliyunCaptchaConfig> {
  const url = new URL('api/auth/captcha-config', lifeosIdBase(serverUrl));
  const response = await fetch(url, { credentials: 'omit', signal, redirect: 'error', cache: 'no-store' });
  if ([404, 405, 501].includes(response.status)) return { captcha_enabled: false };
  if (!response.ok) throw new SyncHttpError(response.status);
  const record = configRecord(await response.json().catch(() => undefined));
  const captcha = normalizeCaptchaFields({ ...record, captcha: record.captcha ?? record });
  return { ...captcha, captcha_enabled: captcha.captcha_enabled ?? false };
}

export async function fetchLifeosIdConfig(serverUrl: string, signal?: AbortSignal): Promise<LifeosIdConfig> {
  let value: unknown;
  try {
    value = validateIdConfigResponse(await lifeosIdRequest<unknown>(serverUrl, 'api/id/config', { signal }));
  } catch (error) {
    if (signal?.aborted || !isMissingSyncEndpoint(error)) throw error;
  }
  const config = normalizeLifeosIdConfig(value);
  const { captcha_enabled: declared } = normalizeCaptchaFields(configRecord(value));
  if (declared === false || (declared && config.captcha_prefix && config.captcha_scene_id)) return config;
  const captcha = await fetchInkAuthCaptchaConfig(serverUrl, signal);
  return {
    ...config,
    captcha_enabled: declared ?? captcha.captcha_enabled,
    captcha_prefix: config.captcha_prefix ?? captcha.captcha_prefix,
    captcha_scene_id: config.captcha_scene_id ?? captcha.captcha_scene_id,
    captcha_region: config.captcha_region ?? captcha.captcha_region,
  };
}

export function validateInviteCode(serverUrl: string, inviteCode: string, signal?: AbortSignal): Promise<InviteValidationResult> {
  return lifeosIdRequest(serverUrl, 'api/id/invites/validate', {
    method: 'POST', body: { code: inviteCode.trim() }, signal,
  });
}

export function sendLifeosSmsCode(serverUrl: string, payload: {
  phone: string; purpose: 'register' | 'login'; invite_code?: string; captcha_verify_param?: string;
}, signal?: AbortSignal): Promise<{ ok?: boolean; message?: string }> {
  return lifeosIdRequest(serverUrl, 'api/id/sms/send-code', { method: 'POST', body: payload, signal });
}

export function registerLifeosId(serverUrl: string, payload: LifeosIdRegistration, signal?: AbortSignal): Promise<AuthSession> {
  return lifeosIdRequest(serverUrl, 'api/id/register', { method: 'POST', body: payload, signal });
}

export function loginLifeosId(serverUrl: string, payload: LifeosIdLogin, signal?: AbortSignal): Promise<AuthSession> {
  return lifeosIdRequest(serverUrl, 'api/id/login', { method: 'POST', body: payload, signal });
}

export function fetchLifeosMe(serverUrl: string, token?: string, signal?: AbortSignal): Promise<LifeosIdMe> {
  return lifeosIdRequest(serverUrl, 'api/id/me', { token, signal });
}

export function refreshLifeosSession(serverUrl: string, refreshToken?: string, signal?: AbortSignal): Promise<AuthSession> {
  return lifeosIdRequest(serverUrl, 'api/id/refresh', {
    method: 'POST',
    body: refreshToken?.trim() ? { refresh_token: refreshToken.trim() } : {},
    signal,
  });
}
