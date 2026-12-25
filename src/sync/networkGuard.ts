import { isCaptivePortalResponse } from '@folven/auth';

export type NetworkErrorKind = 'captive_portal' | 'server_unavailable' | 'malformed_response' | 'offline' | 'timeout';

const messages = {
  captive_portal: ['当前网络需要网页认证（如校园网或酒店 Wi-Fi），笔记已安全留在本地', 'This network requires web login (e.g., campus or hotel Wi-Fi). Your notes remain safely saved locally.'],
  server_unavailable: ['服务器短暂维护中，笔记已安全留在本地，稍后将自动重试', 'Server is temporarily unavailable. Your notes remain safely saved locally and will retry automatically.'],
  offline: ['当前处于离线状态，笔记已安全留在本地', 'You are currently offline. Your notes remain safely saved locally.'],
  timeout: ['网络连接超时，笔记已安全留在本地，稍后将自动重试', 'Network request timed out. Your notes remain safely saved locally and will retry automatically.'],
  malformed_response: ['服务器返回了异常响应，笔记已安全留在本地，稍后将自动重试', 'Received an unexpected server response. Your notes remain safely saved locally and will retry automatically.'],
} as const;

export class NetworkResilienceError extends Error {
  readonly retryable = true;
  readonly isNetworkResilienceError = true;
  readonly userMessage: string;
  constructor(readonly kind: NetworkErrorKind, options: { status?: number; url?: string; cause?: unknown; message?: string } = {}) {
    super(options.message ?? messages[kind][0]);
    this.name = 'NetworkResilienceError';
    this.status = options.status;
    this.url = options.url;
    this.cause = options.cause;
    this.userMessage = messages[kind][0];
  }
  readonly status?: number;
  readonly url?: string;
  override readonly cause?: unknown;
}

export function isNetworkResilienceError(error: unknown): error is NetworkResilienceError {
  return error instanceof NetworkResilienceError || Boolean(error && typeof error === 'object' && (error as { isNetworkResilienceError?: unknown }).isNetworkResilienceError === true);
}

const serverStatuses = new Set([502, 503, 504, 520, 521, 522, 523, 524, 525, 526]);
const htmlPrefix = /^\s*(?:<!doctype\s+html|<html\b|<head\b|<body\b|<title\b|<!--|<script\b|<meta\b)/i;

export function isHtmlPayload(text: string, contentType?: string | null): boolean {
  return /(?:text\/html|application\/xhtml)/i.test(contentType ?? '') || htmlPrefix.test(text.replace(/^\uFEFF/, ''));
}

export function classifyNetworkError(error: unknown): NetworkErrorKind | null {
  if (isNetworkResilienceError(error)) return error.kind;
  if (error && typeof error === 'object') {
    const status = (error as { status?: unknown }).status;
    if (typeof status === 'number' && serverStatuses.has(status)) return 'server_unavailable';
    if (status === 408) return 'timeout';
  }
  if (globalThis.navigator?.onLine === false && (error == null || error instanceof TypeError)) return 'offline';
  const text = typeof error === 'string' ? error : error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? '');
  if (/captive_portal|当前网络需要网页认证|web login|redirect mode is set to error|opaqueredirect/i.test(text)) return 'captive_portal';
  if (/\b(502|503|504|520|521|522|523|524|525|526)\b/.test(text)) return 'server_unavailable';
  if (/\b408\b|timeout|timed out|etimedout|aborterror/i.test(text)) return 'timeout';
  if (/failed to fetch|networkerror|load failed|err_internet_disconnected|err_network_changed|econnrefused|\bcurrently offline\b|^offline$/i.test(text)) return 'offline';
  if (/syntaxerror|unexpected token|unexpected end of json|<!doctype\s+html|<html\b/i.test(text)) return 'malformed_response';
  return null;
}

export function isTransientNetworkError(error: unknown): boolean {
  return classifyNetworkError(error) !== null || error instanceof TypeError;
}

export function formatNetworkError(error: unknown, locale: 'zh' | 'en' = 'zh'): string {
  const kind = classifyNetworkError(error);
  if (kind) return messages[kind][locale === 'en' ? 1 : 0];
  const text = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
  if (!text || isHtmlPayload(text) || /syntaxerror|unexpected token|unexpected end of json/i.test(text)) return messages.malformed_response[locale === 'en' ? 1 : 0];
  return text.replace(/<[^>]*>/g, '').slice(0, 300) || messages.malformed_response[locale === 'en' ? 1 : 0];
}

export function sanitizeErrorBody(text: string, contentType?: string | null): string | undefined {
  return isHtmlPayload(text, contentType) ? undefined : text.trim().slice(0, 1000) || undefined;
}
export const readApiErrorText = sanitizeErrorBody;

function fail(kind: NetworkErrorKind, response: Response, cause?: unknown): never {
  throw new NetworkResilienceError(kind, { status: response.status, url: response.url || undefined, cause });
}

export function assertApiResponseOrigin(response: Response, requestUrl?: string, allowCrossOriginRedirect = false): void {
  const expected = requestUrl ? new URL(requestUrl, globalThis.location?.href ?? 'http://localhost') : undefined;
  let actual: URL | undefined;
  try { actual = response.url ? new URL(response.url, expected?.href) : undefined; } catch { actual = undefined; }
  if (response.type === 'opaqueredirect' || (response.redirected && expected && actual && actual.origin !== expected.origin && !allowCrossOriginRedirect)) fail('captive_portal', response);
}

export async function parseApiJsonResponse<T>(response: Response, requestUrl?: string, allowCrossOriginRedirect = false): Promise<T> {
  assertApiResponseOrigin(response, requestUrl, allowCrossOriginRedirect);
  if (serverStatuses.has(response.status)) fail('server_unavailable', response);
  let text: string;
  try { text = await response.text(); } catch (cause) { throw new NetworkResilienceError('malformed_response', { status: response.status, cause }); }
  const html = isHtmlPayload(text, response.headers.get('content-type'));
  let expectedOrigin: string | undefined;
  if (requestUrl) {
    try {
      expectedOrigin = new URL(requestUrl, globalThis.location?.href ?? 'http://localhost').origin;
    } catch {
      expectedOrigin = undefined;
    }
  }
  if (isCaptivePortalResponse(response, text, { expectedOrigin })) fail('captive_portal', response);
  if (html && (response.ok || response.status < 400 || response.status === 407)) fail('captive_portal', response);
  if (!response.ok) {
    if (html) fail('server_unavailable', response);
    throw new Error(sanitizeErrorBody(text, response.headers.get('content-type')) ?? `HTTP ${response.status}`);
  }
  if (html || !text.trim()) fail('malformed_response', response);
  try { return JSON.parse(text) as T; } catch (cause) { throw new NetworkResilienceError('malformed_response', { status: response.status, url: response.url || requestUrl, cause }); }
}

function record(data: unknown): Record<string, unknown> | null {
  return data !== null && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : null;
}
function malformed(): never { throw new NetworkResilienceError('malformed_response'); }
export function validateCursorWindowResponse(data: unknown) {
  const value = record(data);
  if (!value || !Number.isFinite(value.oldestRetainedCursor) || !Number.isFinite(value.headCursor)) malformed();
  return data as { oldestRetainedCursor: number; headCursor: number };
}
export function validateSyncOpsPullResponse<T = { operations: unknown[] }>(data: unknown): T {
  const value = record(data);
  if (!value || !Array.isArray(value.operations) || value.operations.some((op) => !record(op))) malformed();
  for (const key of ['cursor', 'nextCursor', 'headCursor']) if (value[key] !== undefined && !Number.isFinite(value[key])) malformed();
  return data as T;
}
export function validateSyncOpsPushResponse<T = { cursors: number[] }>(data: unknown): T {
  const value = record(data);
  if (!value || !Array.isArray(value.cursors) || value.cursors.some((cursor) => !Number.isFinite(cursor))) malformed();
  return data as T;
}
export function validateAuthConfigResponse(data: unknown) {
  const value = record(data);
  if (!value) malformed();
  for (const key of ['auth_mode', 'signup_mode', 'server_version', 'api_version', 'canonical_origin']) if (value[key] !== undefined && typeof value[key] !== 'string') malformed();
  for (const key of ['require_auth', 'needs_setup', 'oidc_enabled']) if (value[key] !== undefined && typeof value[key] !== 'boolean') malformed();
  return data;
}
export function validateIdConfigResponse(data: unknown) {
  const value = record(data);
  if (!value) malformed();
  for (const [key, field] of Object.entries(value)) if (/(enabled|captcha)/i.test(key) && field !== undefined && typeof field !== 'boolean' && typeof field !== 'string' && typeof field !== 'object') malformed();
  return data;
}
