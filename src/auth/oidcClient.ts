import { normalizeSyncUrl, SyncHttpError, type AuthSession } from '../sync/syncClient';

export interface OidcConfig {
  enabled: boolean;
  canonical_origin?: string;
  issuer?: string;
  clientId?: string;
  authorizationEndpoint?: string;
  scopes?: string;
  supportsPkce?: boolean;
}

interface OidcAuthorization {
  authorizeUrl: string;
  state: string;
  codeVerifier: string;
}

interface OidcCallback {
  code: string;
  codeVerifier: string;
  redirectUri: string;
  state?: string;
}

const pkceKey = 'inkos.oidc.pkce';
export const oidcCallbackPath = '/auth/oidc/callback';

export const FOLVEN_TAURI_OIDC_REDIRECT_URI = 'folven-canvas://auth/callback';
export const LEGACY_TAURI_OIDC_REDIRECT_URI = 'inkos://auth/callback';
const SUPPORTED_TAURI_OIDC_REDIRECT_URIS = new Set([FOLVEN_TAURI_OIDC_REDIRECT_URI, LEGACY_TAURI_OIDC_REDIRECT_URI]);

export function resolveOidcRedirectUri(platform: 'web' | 'tauri'): string {
  return platform === 'tauri' ? LEGACY_TAURI_OIDC_REDIRECT_URI : window.location.origin + oidcCallbackPath;
}

export function isSupportedOidcRedirectUri(uri: string, platform: 'web' | 'tauri'): boolean {
  return platform === 'tauri'
    ? SUPPORTED_TAURI_OIDC_REDIRECT_URIS.has(uri)
    : uri === window.location.origin + oidcCallbackPath;
}

async function request<Result>(serverUrl: string, action: 'config' | 'authorize' | 'callback', signal?: AbortSignal, body?: object): Promise<Result> {
  const response = await fetch(`${normalizeSyncUrl(serverUrl)}/api/auth/oidc/${action}`, {
    method: body ? 'POST' : 'GET',
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    signal,
    ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new SyncHttpError(response.status);
  return response.json();
}

export function fetchOidcConfig(serverUrl: string, signal?: AbortSignal): Promise<OidcConfig> {
  return request(serverUrl, 'config', signal);
}

export async function startOidcAuthorize(serverUrl: string, redirectUri: string, signal?: AbortSignal): Promise<OidcAuthorization> {
  const result = await request<OidcAuthorization>(serverUrl, 'authorize', signal, { redirectUri });
  signal?.throwIfAborted();
  const { authorizeUrl, state, codeVerifier } = result;
  if (![authorizeUrl, state, codeVerifier].every((value) => typeof value === 'string' && value.trim()) ||
      !URL.canParse(authorizeUrl) || !['https:', 'http:'].includes(new URL(authorizeUrl).protocol)) {
    throw new Error('服务器未返回有效的统一身份登录信息');
  }
  if (typeof window !== 'undefined') {
    window.sessionStorage.setItem(pkceKey, JSON.stringify({ state, codeVerifier, serverUrl: normalizeSyncUrl(serverUrl) }));
  }
  return result;
}

export function completeOidcCallback(serverUrl: string, payload: OidcCallback, signal?: AbortSignal): Promise<AuthSession> {
  return request(serverUrl, 'callback', signal, payload);
}

/** Only the pending request in this tab determines where the code and verifier are sent. */
export function consumeOidcRedirect(url: URL, platform: 'web' | 'tauri'): { serverUrl: string; payload: OidcCallback } {
  const matchedUri = url.href.split(/[?#]/)[0];
  const state = url.searchParams.get('state');
  const stored = window.sessionStorage.getItem(pkceKey);
  const invalid = new Error('统一身份登录已失效，请重新登录');
  if (!isSupportedOidcRedirectUri(matchedUri, platform) || !stored || !state) throw invalid;
  let pending;
  try { pending = JSON.parse(stored); } catch { throw invalid; }
  if (pending?.state !== state || typeof pending.codeVerifier !== 'string' || !pending.codeVerifier ||
      typeof pending.serverUrl !== 'string') throw invalid;
  window.sessionStorage.removeItem(pkceKey);
  if (url.searchParams.has('error')) throw new Error('统一身份登录未完成，请重试');
  const code = url.searchParams.get('code');
  if (!code) throw invalid;
  return { serverUrl: normalizeSyncUrl(pending.serverUrl), payload: { code, codeVerifier: pending.codeVerifier, redirectUri: matchedUri, state } };
}
