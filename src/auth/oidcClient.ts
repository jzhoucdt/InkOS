import { normalizeSyncUrl, SyncHttpError, type AuthSession } from '../sync/syncClient';
import { safeSessionStorage } from '../utils/safeStorage';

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

export function resolveOidcRedirectUri(platform: 'web' | 'tauri'): string {
  return platform === 'tauri' ? 'inkos://auth/callback' : window.location.origin + oidcCallbackPath;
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
    safeSessionStorage.setItem(pkceKey, JSON.stringify({ state, codeVerifier, serverUrl: normalizeSyncUrl(serverUrl) }));
  }
  return result;
}

export function completeOidcCallback(serverUrl: string, payload: OidcCallback, signal?: AbortSignal): Promise<AuthSession> {
  return request(serverUrl, 'callback', signal, payload);
}

/** Only the pending request in this tab determines where the code and verifier are sent. */
export function consumeOidcRedirect(url: URL, platform: 'web' | 'tauri'): { serverUrl: string; payload: OidcCallback } {
  const redirectUri = resolveOidcRedirectUri(platform);
  const state = url.searchParams.get('state');
  const stored = safeSessionStorage.getItem(pkceKey);
  const invalid = new Error('统一身份登录已失效，请重新登录');
  if (url.href.split(/[?#]/)[0] !== redirectUri || !state) throw invalid;
  if (!stored) {
    if (!safeSessionStorage.isNativeAvailable()) {
      throw new Error('当前浏览器或 WebView 禁用了会话存储（Session Storage），页面跳转后无法保留登录状态。请关闭隐私/无痕模式或更换浏览器后重试统一身份登录（Session storage is blocked, so sign-in state could not be preserved across the redirect.）');
    }
    throw invalid;
  }
  let pending;
  try { pending = JSON.parse(stored); } catch { throw invalid; }
  if (pending?.state !== state || typeof pending.codeVerifier !== 'string' || !pending.codeVerifier ||
      typeof pending.serverUrl !== 'string') throw invalid;
  safeSessionStorage.removeItem(pkceKey);
  if (url.searchParams.has('error')) throw new Error('统一身份登录未完成，请重试');
  const code = url.searchParams.get('code');
  if (!code) throw invalid;
  return { serverUrl: normalizeSyncUrl(pending.serverUrl), payload: { code, codeVerifier: pending.codeVerifier, redirectUri, state } };
}
