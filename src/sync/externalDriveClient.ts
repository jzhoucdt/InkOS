import { invoke, isTauri } from '@tauri-apps/api/core';
import { isTauriLocalOrigin } from '../config/tauriOrigin';
import { useInkStore } from '../store/useInkStore';
import { normalizeSyncUrl } from './syncClient';

export interface IntegrationsConfig {
  serverUrl: string;
  authToken?: string;
  accountId?: string;
  syncEnabled?: boolean;
}

export interface ExternalDriveItem {
  id: string;
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  mtime: number;
  supported_kind: 'pdf' | 'docx' | 'pptx' | 'video' | 'image' | null;
}

export interface ExternalDriveTreeFile extends ExternalDriveItem {
  relative_path: string;
  parent_relative_path: string;
  is_dir: false;
  content_type?: string;
}

export interface ExternalDriveTreeResponse {
  provider: 'baidu' | 'webdav';
  root_path: string;
  root_name: string;
  folders: string[];
  files: ExternalDriveTreeFile[];
  total_count: number;
  truncated: boolean;
}

export interface WebDavConnectionInput {
  label: string;
  base_url: string;
  username: string;
  password: string;
}

export interface WebDavConnectionSummary {
  id: string;
  label: string;
  base_url: string;
  username: string | null;
  created_at: number;
}

export interface IntegrationsStatus {
  baidu: {
    configured: boolean;
    allowed_for_user: boolean;
    connected: boolean;
    account: { nickname: string; vip_type: number | null; avatar_url: string | null } | null;
    web_video_proxy_allowed?: boolean;
    web_stream_proxy_mode?: 'owner_only' | 'disabled' | 'all';
  };
  webdav: WebDavConnectionSummary[];
}

export interface ExternalStreamTicket {
  ticket: string;
  stream_url: string;
  expires_in: number;
}

interface ExternalDirectLink {
  headers: Record<string, string>;
  filename: string;
  size?: number;
  content_type?: string;
  expires_at?: number;
}

export interface BaiduDirectLink extends ExternalDirectLink {
  dlink: string;
  access_token_url?: string;
}

export interface WebDavDirectLink extends ExternalDirectLink {
  url: string;
}

interface DownloadOptions {
  signal?: AbortSignal;
  onProgress?: (loaded: number, total?: number) => void;
}

interface BaiduFileQuery {
  dir?: string;
  page?: number;
  limit?: number;
  search?: string;
}

interface ExternalDriveTreeOptions {
  maxDepth?: number;
  maxItems?: number;
  signal?: AbortSignal;
}

const api = '/api/integrations';
const importMimeTypes: Record<string, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  ppt: 'application/vnd.ms-powerpoint',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  avif: 'image/avif',
};

export class ExternalDriveError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ExternalDriveError';
  }
}

function isDesktop(): boolean {
  return typeof window !== 'undefined' && (isTauri() || isTauriLocalOrigin(window.location.href));
}

export function resolveIntegrationsConfig(): IntegrationsConfig {
  const { serverUrl, authToken, accountId, syncEnabled } = useInkStore.getState().workspaceSettings;
  return { serverUrl, authToken, accountId, syncEnabled };
}

function freshIntegrationsConfig(fallback: IntegrationsConfig): IntegrationsConfig {
  const live = resolveIntegrationsConfig();
  if (!live.serverUrl?.trim() && !live.authToken?.trim()) return fallback;
  return { ...fallback, ...live, serverUrl: live.serverUrl?.trim() ? live.serverUrl : fallback.serverUrl,
    authToken: live.authToken?.trim() ? live.authToken : undefined,
    accountId: live.accountId ?? fallback.accountId };
}

export function integrationsServerUrl(config: IntegrationsConfig): string {
  const input = config.serverUrl.trim() || (!isDesktop() ? globalThis.location?.origin : undefined);
  if (!input) throw new ExternalDriveError(0, 'NO_SERVER', '请先在云存储与同步中配置素幅服务器');
  try {
    return normalizeSyncUrl(input);
  } catch (error) {
    throw new ExternalDriveError(0, 'INVALID_SERVER', '请检查云存储与同步中的素幅服务器地址', { cause: error });
  }
}

async function responseError(response: Response): Promise<ExternalDriveError> {
  const data = await response.json().catch(() => null) as {
    code?: string;
    detail?: string | { code?: string; message?: string };
    message?: string;
  } | null;
  const detail = data?.detail;
  return new ExternalDriveError(response.status, data?.code ?? (typeof detail === 'object' ? detail?.code : undefined)
    ?? `HTTP_${response.status}`, (typeof detail === 'string' ? detail : detail?.message) ?? data?.message
    ?? `外部云盘请求失败（HTTP ${response.status}）`);
}

// Some self-hosted servers allow cross-origin Bearer requests but do not enable credentialed CORS.
// Detect that on a read-only route before writing, so a failed request cannot replay a write.
const bearerCredentials = new Map<string, RequestCredentials>();

async function request(config: IntegrationsConfig, path: string, init?: RequestInit): Promise<Response> {
  const freshConfig = freshIntegrationsConfig(config);
  const base = integrationsServerUrl(freshConfig);
  const headers = new Headers(init?.headers);
  const token = freshConfig.authToken?.trim();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (/^(POST|PUT|PATCH|DELETE)$/i.test(init?.method ?? '')) headers.set('X-Requested-With', 'InkOS');
  const requestOptions: RequestInit = { ...init, headers, cache: 'no-store', redirect: 'error' };
  let credentials: RequestCredentials = 'include';
  try {
    if (token && globalThis.location && new URL(base).origin !== globalThis.location.origin) {
      const cached = bearerCredentials.get(base);
      if (cached) credentials = cached;
      else {
        const probe = { headers: { Authorization: `Bearer ${token}` }, signal: init?.signal,
          cache: 'no-store', redirect: 'error' } as const;
        let response: Response;
        try {
          response = await fetch(`${base}${api}/status`, { ...probe, credentials });
        } catch (error) {
          if (!(error instanceof TypeError) || init?.signal?.aborted) throw error;
          credentials = 'omit';
          response = await fetch(`${base}${api}/status`, { ...probe, credentials });
        }
        bearerCredentials.set(base, credentials);
        if (path === '/status') {
          if (!response.ok) throw await responseError(response);
          return response;
        }
        await response.body?.cancel();
      }
    }
    const response = await fetch(`${base}${api}${path}`, { ...requestOptions, credentials });
    if (!response.ok) throw await responseError(response);
    return response;
  } catch (error) {
    if (error instanceof ExternalDriveError || init?.signal?.aborted) throw error;
    throw new ExternalDriveError(0, 'NETWORK', '无法连接素幅服务器，请检查服务器地址和网络', { cause: error });
  }
}

async function json<T>(config: IntegrationsConfig, path: string, init?: RequestInit): Promise<T> {
  const response = await request(config, path, init);
  try {
    return await response.json() as T;
  } catch (error) {
    if (init?.signal?.aborted) throw error;
    throw new ExternalDriveError(response.status, 'INVALID_RESPONSE', '素幅服务器未返回有效的云盘数据', { cause: error });
  }
}

function postJson(body: object, signal?: AbortSignal): RequestInit {
  return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal };
}

async function streamTicket(config: IntegrationsConfig, path: string, init: RequestInit): Promise<ExternalStreamTicket> {
  const ticket = await json<ExternalStreamTicket>(config, path, init);
  const base = integrationsServerUrl(config);
  const url = ticket.stream_url.startsWith(`${api}/`) ? new URL(`${base}${ticket.stream_url}`)
    : new URL(ticket.stream_url, `${base}/`);
  return { ...ticket, stream_url: url.href };
}

async function downloadFile(config: IntegrationsConfig, path: string, filename: string, options?: DownloadOptions): Promise<File> {
  const response = await request(config, path, { signal: options?.signal });
  const headerType = response.headers.get('Content-Type')?.split(';', 1)[0].trim();
  const type = headerType && headerType !== 'application/octet-stream' ? headerType
    : importMimeTypes[filename.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';
  const onProgress = options?.onProgress;
  if (!onProgress || !response.body) {
    const blob = await response.blob();
    onProgress?.(blob.size, blob.size);
    return new File([blob], filename, { type });
  }
  const contentLength = Number(response.headers.get('Content-Length'));
  const total = contentLength > 0 ? contentLength : undefined;
  const reader = response.body.getReader();
  const parts: BlobPart[] = [];
  let loaded = 0;
  onProgress(0, total);
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(new Uint8Array(value));
      loaded += value.byteLength;
      onProgress(loaded, total);
    }
  } finally {
    reader.releaseLock();
  }
  return new File(parts, filename, { type });
}

async function downloadDirectLink(link: ExternalDirectLink, url: string, filename: string, options?: DownloadOptions): Promise<File> {
  const registered = await invoke<{ streamId: string; localUrl: string }>('register_direct_stream', {
    request: {
      url,
      headers: link.headers,
      filename: link.filename,
      size: link.size,
      contentType: link.content_type,
      expiresAt: link.expires_at,
    },
  });
  if (!registered?.streamId || !registered.localUrl) {
    if (registered?.streamId) await invoke('unregister_direct_stream', { streamId: registered.streamId }).catch(() => undefined);
    throw new ExternalDriveError(0, 'DESKTOP_DIRECT_STREAM', 'Desktop direct download could not be registered');
  }

  try {
    const response = await fetch(registered.localUrl, { signal: options?.signal, cache: 'no-store' });
    if (!response.ok) throw await responseError(response);
    const headerType = response.headers.get('Content-Type')?.split(';', 1)[0].trim();
    const directType = link.content_type?.trim();
    const type = headerType && headerType !== 'application/octet-stream' ? headerType
      : directType && directType !== 'application/octet-stream' ? directType
        : importMimeTypes[filename.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';
    const contentLength = Number(response.headers.get('Content-Length'));
    const total = contentLength > 0 ? contentLength : link.size;
    if (!options?.onProgress || !response.body) {
      const blob = await response.blob();
      options?.onProgress?.(blob.size, total ?? blob.size);
      return new File([blob], filename, { type });
    }
    const reader = response.body.getReader();
    const parts: BlobPart[] = [];
    let loaded = 0;
    options.onProgress(0, total);
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(new Uint8Array(value));
        loaded += value.byteLength;
        options.onProgress(loaded, total);
      }
    } finally {
      reader.releaseLock();
    }
    return new File(parts, filename, { type });
  } finally {
    await invoke('unregister_direct_stream', { streamId: registered.streamId }).catch(() => undefined);
  }
}

export function getIntegrationsStatus(config: IntegrationsConfig, signal?: AbortSignal): Promise<IntegrationsStatus> {
  return json(config, '/status', { signal });
}

export function getBaiduStatus(config: IntegrationsConfig, signal?: AbortSignal): Promise<IntegrationsStatus['baidu']> {
  return json(config, '/baidu/status', { signal });
}

export function getBaiduAuthUrl(config: IntegrationsConfig): Promise<{ auth_url: string }> {
  return json(config, '/baidu/auth-url');
}

export function disconnectBaidu(config: IntegrationsConfig): Promise<{ ok: boolean }> {
  return json(config, '/baidu/disconnect', { method: 'DELETE' });
}

export function listBaiduFiles(config: IntegrationsConfig, { dir = '/', page = 1, limit = 100, search }: BaiduFileQuery,
  signal?: AbortSignal): Promise<{ dir: string; page: number; limit: number; items: ExternalDriveItem[] }> {
  const query = new URLSearchParams({ dir, page: String(page), limit: String(limit) });
  if (search) query.set('search', search);
  return json(config, `/baidu/files?${query}`, { signal });
}

export async function listBaiduTree(config: IntegrationsConfig, dir: string,
  { maxDepth = 8, maxItems = 500, signal }: ExternalDriveTreeOptions = {}): Promise<ExternalDriveTreeResponse> {
  const query = new URLSearchParams({ dir, max_depth: String(maxDepth), max_items: String(maxItems) });
  try {
    return await json(config, `/baidu/tree?${query}`, { signal });
  } catch (error) {
    // Earlier Baidu integrations expose individual directories but have no tree route.
    if (!(error instanceof ExternalDriveError) || error.code !== 'HTTP_404' || error.message !== 'Not Found') throw error;
    return listBaiduTreeFromDirectories(config, dir, maxDepth, maxItems, signal);
  }
}

async function listBaiduTreeFromDirectories(config: IntegrationsConfig, dir: string,
  maxDepth: number, maxItems: number, signal?: AbortSignal): Promise<ExternalDriveTreeResponse> {
  const pathSegments = dir.split('/').filter(Boolean);
  if (pathSegments.some((segment) => segment === '.' || segment === '..')) {
    throw new ExternalDriveError(400, 'INVALID_PATH', '百度网盘目录无效');
  }
  const rootPath = `/${pathSegments.join('/')}`;
  const result: ExternalDriveTreeResponse = {
    provider: 'baidu', root_path: rootPath, root_name: pathSegments.at(-1) ?? '/',
    folders: [''], files: [], total_count: 0, truncated: false,
  };
  const depthLimit = Math.max(1, Math.min(10, Math.floor(maxDepth)));
  const limit = Math.max(1, Math.min(500, Math.floor(maxItems)));
  const deadline = AbortSignal.timeout(25_000);
  const walkSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const pending = [{ path: rootPath, relativePath: '', depth: 0 }];
  const seen = new Set([rootPath]);
  let remaining = limit;

  try {
    for (const folder of pending) {
      const { items } = await listBaiduFiles(config, { dir: folder.path, limit: remaining + 1 }, walkSignal);
      for (const { name, path, ...item } of items) {
        if (!name || name === '.' || name === '..' || name.includes('/')) continue;
        const expectedPath = `${folder.path === '/' ? '' : folder.path}/${name}`;
        if (path !== expectedPath || seen.has(path)) continue;
        if (remaining === 0) {
          result.truncated = true;
          break;
        }
        seen.add(path);
        remaining -= 1;
        const relativePath = folder.relativePath ? `${folder.relativePath}/${name}` : name;
        if (item.is_dir) {
          result.folders.push(relativePath);
          if (folder.depth < depthLimit) pending.push({ path, relativePath, depth: folder.depth + 1 });
          else result.truncated = true;
        } else {
          result.files.push({ ...item, is_dir: false, name, path, relative_path: relativePath,
            parent_relative_path: folder.relativePath });
        }
      }
      if (remaining === 0) {
        result.truncated ||= folder !== pending.at(-1);
        break;
      }
    }
  } catch (error) {
    if (!deadline.aborted || signal?.aborted) throw error;
    result.truncated = true;
  }
  result.total_count = result.files.length;
  return result;
}

export function getBaiduDirectLink(config: IntegrationsConfig, fsId: string, signal?: AbortSignal,
  options?: { forceRefresh?: boolean }): Promise<BaiduDirectLink> {
  return json(config, '/baidu/direct-link', postJson({ fs_id: fsId, ...(options?.forceRefresh ? { force_refresh: true } : {}) }, signal));
}

export function createBaiduStreamTicket(config: IntegrationsConfig, fsId: string, signal?: AbortSignal): Promise<ExternalStreamTicket> {
  return streamTicket(config, `/baidu/stream-ticket/${encodeURIComponent(fsId)}`, { method: 'POST', signal });
}

export async function downloadBaiduFile(config: IntegrationsConfig, fsId: string, filename: string, options?: DownloadOptions): Promise<File> {
  if (isDesktop()) {
    const link = await getBaiduDirectLink(config, fsId, options?.signal);
    const url = link.access_token_url || link.dlink;
    if (!url) throw new ExternalDriveError(0, 'DESKTOP_DIRECT_LINK', 'Baidu direct download link is unavailable');
    return downloadDirectLink(link, url, filename, options);
  }
  return downloadFile(config, `/baidu/download/${encodeURIComponent(fsId)}`, filename, options);
}

export function createWebDavConnection(config: IntegrationsConfig, connection: WebDavConnectionInput): Promise<WebDavConnectionSummary> {
  return json(config, '/webdav/connections', postJson(connection));
}

export function deleteWebDavConnection(config: IntegrationsConfig, connId: string): Promise<{ deleted: boolean }> {
  return json(config, `/webdav/connections/${encodeURIComponent(connId)}`, { method: 'DELETE' });
}

export function listWebDavFiles(config: IntegrationsConfig, connId: string, dir: string, signal?: AbortSignal):
  Promise<{ connection_id: string; dir: string; items: ExternalDriveItem[] }> {
  return json(config, `/webdav/${encodeURIComponent(connId)}/files?${new URLSearchParams({ dir })}`, { signal });
}

export function listWebDavTree(config: IntegrationsConfig, connId: string, path: string,
  { maxDepth = 8, maxItems = 500, signal }: ExternalDriveTreeOptions = {}): Promise<ExternalDriveTreeResponse> {
  const query = new URLSearchParams({ path, max_depth: String(maxDepth), max_items: String(maxItems) });
  return json(config, `/webdav/${encodeURIComponent(connId)}/tree?${query}`, { signal });
}

export function getWebDavDirectLink(config: IntegrationsConfig, connId: string, path: string, signal?: AbortSignal):
  Promise<WebDavDirectLink> {
  return json(config, `/webdav/${encodeURIComponent(connId)}/direct-link`, postJson({ path }, signal));
}

export function createWebDavStreamTicket(config: IntegrationsConfig, connId: string, path: string, signal?: AbortSignal): Promise<ExternalStreamTicket> {
  return streamTicket(config, `/webdav/${encodeURIComponent(connId)}/stream-ticket`, postJson({ path }, signal));
}

export async function downloadWebDavFile(config: IntegrationsConfig, connId: string, path: string, filename: string, options?: DownloadOptions): Promise<File> {
  if (isDesktop()) {
    const link = await getWebDavDirectLink(config, connId, path, options?.signal);
    if (!link.url) throw new ExternalDriveError(0, 'DESKTOP_DIRECT_LINK', 'WebDAV direct download link is unavailable');
    return downloadDirectLink(link, link.url, filename, options);
  }
  const query = new URLSearchParams({ path, download: '1' });
  return downloadFile(config, `/webdav/${encodeURIComponent(connId)}/stream?${query}`, filename, options);
}
