import { invoke, isTauri } from '@tauri-apps/api/core';
import { suiteConfig } from '../config/suiteConfig';
import { healTauriServerUrl, isTauriLocalOrigin } from '../config/tauriOrigin';
import { getGuestShareAuthHeaders, useCollabStore } from '../store/collabStore';
import type { ShareAuthHeaders } from '../sync/syncClient';
import type { BBox, Stroke, WorkspaceSettings } from '../types/ink';
import { guestMathServiceNotice } from './mathNotes';
import { strokePaths } from './spatialIndex';

export type OcrEngine = 'rapidocr' | 'pix2text';
export type OcrMode = 'auto' | 'formula' | 'text';
export type MathEvalStatus = 'ok' | 'unsolvable' | 'timeout' | 'syntax_error' | 'uncomputable' | 'parse_error' | 'exact' | 'numeric' | 'symbolic';

export interface OcrCluster {
  clusterId: string;
  strokes: readonly Stroke[];
}

interface OcrPayload {
  clusterId: string;
  text: string;
  latex?: string;
  evaluated?: Record<string, unknown> | null;
  evalStatus?: MathEvalStatus;
  evalError?: string | null;
}

export interface OcrTranscription extends OcrPayload {
  provider: 'tauri-sidecar' | 'web-backend' | 'heuristic';
}

export interface OcrProvider {
  recognize(cluster: OcrCluster, signal?: AbortSignal): Promise<OcrTranscription>;
}

interface LocalOcrOptions {
  engine: OcrEngine;
  mode?: OcrMode;
  /** Optional self-hosted server base URL or OCR endpoint. */
  backendUrl?: string;
  authToken?: string;
  shareHeaders?: ShareAuthHeaders;
  evaluate?: boolean;
}

interface OcrRequest {
  clusterId: string;
  engine: OcrEngine;
  imageBase64: string;
  mode?: OcrMode;
  evaluate?: boolean;
}

export function ocrStrokeWidth(brushSize: number, height: number): number {
  const minStrokeWidth = Math.max(2.5, height * 0.032);
  const maxStrokeWidth = Math.max(4, height * 0.062);
  return Math.max(minStrokeWidth, Math.min(brushSize, maxStrokeWidth));
}

export function renderCluster(strokes: readonly Stroke[]): string | undefined {
  if (typeof document === 'undefined') return;
  const ink = strokes.filter(({ brush }) => brush.kind !== 'eraser' && brush.kind !== 'highlighter');
  if (!ink.length) return;
  const bounds = ink.reduce<BBox>((box, { bbox }) => ({
    minX: Math.min(box.minX, bbox.minX), minY: Math.min(box.minY, bbox.minY),
    maxX: Math.max(box.maxX, bbox.maxX), maxY: Math.max(box.maxY, bbox.maxY),
  }), { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity });
  if (!Object.values(bounds).every(Number.isFinite)) return;

  const width = Math.max(1, bounds.maxX - bounds.minX);
  const height = Math.max(1, bounds.maxY - bounds.minY);
  const maxSize = 2048;
  const longestSide = Math.max(width, height);
  const paddingRatio = 0.22;
  const scale = Math.min(
    Math.max(3, 96 / height),
    (maxSize - 48) / longestSide,
    (maxSize - 2) / (longestSide + 2 * paddingRatio * height),
  );
  if (!Number.isFinite(scale) || scale <= 0) return;
  const padding = Math.max(24, Math.round(height * scale * paddingRatio));
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(width * scale) + padding * 2;
  canvas.height = Math.ceil(height * scale) + padding * 2;
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.imageSmoothingEnabled = true;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(scale, 0, 0, scale, padding, padding);
    ctx.translate(-bounds.minX, -bounds.minY);
    ctx.fillStyle = '#000000';
    ctx.strokeStyle = '#000000';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    for (const stroke of ink) {
      // A uniform centerline keeps low pressure and tapered tips legible after downscaling.
      const brushSize = ocrStrokeWidth(stroke.brush.size, height);
      ctx.lineWidth = brushSize;
      for (const [first, ...rest] of strokePaths(stroke)) {
        if (!first) continue;
        ctx.beginPath();
        if (!rest.some(({ x, y }) => x !== first.x || y !== first.y)) {
          ctx.arc(first.x, first.y, brushSize / 2, 0, 2 * Math.PI);
          ctx.fill();
          continue;
        }
        ctx.moveTo(first.x, first.y);
        for (const point of rest) ctx.lineTo(point.x, point.y);
        ctx.stroke();
      }
    }
    return canvas.toDataURL('image/png').split(',')[1];
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

function straightSegment(stroke: Stroke) {
  if (stroke.snappedShape && stroke.snappedShape.kind !== 'line') return;
  const points = stroke.snappedShape?.points ?? stroke.points;
  const start = points[0];
  const end = points.at(-1);
  if (!start || !end) return;
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = Math.hypot(dx, dy);
  if (length < 6 || points.some(({ x, y }) => Math.abs((x - start.x) * dy - (y - start.y) * dx) > length ** 2 * 0.09)) return;
  const ratio = Math.max(Math.abs(dx), Math.abs(dy)) / length;
  if (ratio < 0.99) return;
  return { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2, length, horizontal: Math.abs(dx) > Math.abs(dy) };
}

function heuristic({ clusterId, strokes }: OcrCluster): OcrTranscription {
  const [first, second, ...rest] = strokes.filter(({ brush }) => brush.kind !== 'highlighter' && brush.kind !== 'eraser');
  const a = first && straightSegment(first);
  const b = second && straightSegment(second);
  let text = '';
  if (!rest.length && a && b) {
    const width = Math.max(a.length, b.length);
    const lengthRatio = Math.min(a.length, b.length) / width;
    const yDistance = Math.abs(a.y - b.y) / width;
    const centered = Math.abs(a.x - b.x) < width * 0.18;
    if (centered && lengthRatio > 0.65) {
      if (a.horizontal && b.horizontal && yDistance > 0.12 && yDistance < 0.65) text = '=';
      if (a.horizontal !== b.horizontal && yDistance < 0.18) text = '+';
    }
  }
  return { clusterId, provider: 'heuristic', text };
}

function parsePayload(value: unknown, clusterId: string): OcrPayload {
  if (!value || typeof value !== 'object' || !('clusterId' in value) || value.clusterId !== clusterId ||
      !('text' in value) || typeof value.text !== 'string' ||
      ('latex' in value && value.latex != null && typeof value.latex !== 'string')) {
    throw new Error('Invalid OCR response');
  }
  const fields = value as Record<string, unknown>;
  return {
    clusterId,
    text: (fields.text as string).trim(),
    latex: 'latex' in fields && typeof fields.latex === 'string' ? fields.latex.trim() : undefined,
    evaluated: 'evaluated' in fields ? (fields.evaluated as Record<string, unknown> | null) : undefined,
    evalStatus: ('evalStatus' in fields && typeof fields.evalStatus === 'string'
      ? fields.evalStatus
      : 'eval_status' in fields && typeof fields.eval_status === 'string'
        ? fields.eval_status
        : undefined) as MathEvalStatus | undefined,
    evalError: ('evalError' in fields
      ? (fields.evalError as string | null)
      : 'eval_error' in fields
        ? (fields.eval_error as string | null)
        : undefined),
  };
}

const ocrPath = '/api/ocr';
const mathEvalPath = '/api/math/eval';
const loopbackMathEndpoint = `http://127.0.0.1:8765${mathEvalPath}`;
const sidecarRetryDelayMs = 5 * 60_000;
const sidecarRetryAt = new Map<OcrEngine, number>();

export function resetLocalOcrProviderState(): void {
  sidecarRetryAt.clear();
}
const isRootRelative = (url: string) => /^\/(?![\/\\])/.test(url);
const isLocalHostname = (hostname: string) => ['localhost', '127.0.0.1', '[::1]'].includes(hostname);

type WorkspaceOcrSettings = Pick<WorkspaceSettings, 'serverUrl' | 'authToken'> & { ocrBackendUrl?: string };

function localWebBackend(): boolean {
  if (typeof window === 'undefined' || isTauri() || isTauriLocalOrigin(window.location.href)) return false;
  const { hostname, protocol } = window.location;
  return ['http:', 'https:'].includes(protocol) && (import.meta.env.DEV || isLocalHostname(hostname));
}

function configuredOcrUrl(ocrBackendUrl: string | undefined): string | undefined {
  return ocrBackendUrl?.trim() || (import.meta.env.VITE_INKOS_OCR_URL as string | undefined)?.trim();
}

function normalizeBackendUrl(rawUrl: string): string {
  if (isRootRelative(rawUrl) || /^[a-z][a-z\d+.-]*:\/\//i.test(rawUrl)) return rawUrl;
  if (/^[a-z][a-z\d+.-]*:/i.test(rawUrl) && !/^(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|\[::1\]):/i.test(rawUrl)) {
    return rawUrl;
  }
  const scheme = /^(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|\[::1\])(?::\d+)?(?:\/|$)/i.test(rawUrl) ? 'http://' : 'https://';
  return `${scheme}${rawUrl}`;
}

function serviceEndpoint(backendUrl: string | undefined, servicePath: string, base?: string): URL | undefined {
  const raw = backendUrl?.trim();
  if (!raw) return;
  const url = normalizeBackendUrl(raw);
  let endpoint: URL;
  try {
    endpoint = new URL(url, isRootRelative(url)
      ? (base ?? (typeof window !== 'undefined' ? window.location.origin : undefined))
      : undefined);
  } catch {
    return;
  }
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || isTauriLocalOrigin(endpoint)) return;
  let path = endpoint.pathname.replace(/\/+$/, '');
  if (servicePath === mathEvalPath && path.endsWith(ocrPath)) path = path.slice(0, -ocrPath.length);
  endpoint.pathname = path.endsWith(servicePath) ? path : `${path}${servicePath}`;
  endpoint.hash = '';
  return endpoint;
}

function sameOriginToken({ serverUrl, authToken }: WorkspaceOcrSettings, endpoint: URL): string | undefined {
  return serviceEndpoint(serverUrl, ocrPath)?.origin === endpoint.origin ? authToken.trim() || undefined : undefined;
}

export function isGuestMathAvailable(headers?: ShareAuthHeaders): boolean {
  const room = useCollabStore.getState();
  return room.mode === 'guest' && room.allowMathOcr && room.connectionStatus !== 'closed'
    && (!headers || (headers['X-InkOS-Share-Token'] === room.shareToken
      && (headers['X-InkOS-Share-Session'] ?? null) === (room.shareSessionToken ?? null)))
    && (room.mathServiceNotice?.retryAt ?? 0) <= Date.now();
}

export function reportGuestMathServiceResponse(response: Response, shareHeaders: ShareAuthHeaders): void {
  const current = getGuestShareAuthHeaders();
  if (!current || current['X-InkOS-Share-Token'] !== shareHeaders['X-InkOS-Share-Token']
    || current['X-InkOS-Share-Session'] !== shareHeaders['X-InkOS-Share-Session']) return;
  const notice = guestMathServiceNotice(response.status, response.headers.get('Retry-After'));
  if (notice) useCollabStore.setState({ mathServiceNotice: notice });
}

function guestMathEndpoint(path: string) {
  const { serverUrl } = useCollabStore.getState();
  if (!isGuestMathAvailable()) return {};
  const endpoint = serviceEndpoint(serverUrl, path);
  const shareHeaders = getGuestShareAuthHeaders();
  return endpoint && shareHeaders ? { backendUrl: endpoint.href, shareHeaders } : {};
}

export function getWorkspaceOcrBackend(
  settings: WorkspaceOcrSettings,
): Pick<LocalOcrOptions, 'backendUrl' | 'authToken' | 'shareHeaders'> {
  if (useCollabStore.getState().mode === 'guest') return guestMathEndpoint(ocrPath);
  const serverUrl = healTauriServerUrl(settings.serverUrl, suiteConfig.cloud?.defaultServerUrl);
  const endpoint = serviceEndpoint(configuredOcrUrl(settings.ocrBackendUrl), ocrPath) ?? serviceEndpoint(serverUrl, ocrPath);
  if (!endpoint) return localWebBackend() ? { backendUrl: ocrPath } : {};
  return { backendUrl: endpoint.href, authToken: sameOriginToken({ ...settings, serverUrl }, endpoint) };
}

export function getWorkspaceMathEvalEndpoints(settings: WorkspaceOcrSettings): {
  endpoints: string[]; authToken?: string; shareHeaders?: ShareAuthHeaders;
} {
  if (useCollabStore.getState().mode === 'guest') {
    const { backendUrl, shareHeaders } = guestMathEndpoint(mathEvalPath);
    return backendUrl ? { endpoints: [backendUrl], shareHeaders } : { endpoints: [] };
  }
  const noBrowser = typeof window === 'undefined';
  const serverUrl = healTauriServerUrl(settings.serverUrl, suiteConfig.cloud?.defaultServerUrl);
  const proxy = localWebBackend() || (noBrowser && import.meta.env.DEV) ? mathEvalPath : undefined;
  const configured = [configuredOcrUrl(settings.ocrBackendUrl), proxy, serverUrl.trim()]
    .flatMap((url) => {
      const endpoint = serviceEndpoint(url, mathEvalPath, noBrowser ? 'http://localhost' : undefined);
      return url && endpoint ? [{ endpoint, relative: isRootRelative(url) }] : [];
    })[0];
  if (!configured) return { endpoints: isTauri() ? [loopbackMathEndpoint] : [] };
  const { endpoint, relative } = configured;
  const endpoints = [relative ? `${endpoint.pathname}${endpoint.search}` : endpoint.href];
  if ((relative || isLocalHostname(endpoint.hostname)) && endpoint.href !== loopbackMathEndpoint) endpoints.push(loopbackMathEndpoint);
  return { endpoints, authToken: relative && noBrowser ? undefined : sameOriginToken({ ...settings, serverUrl }, endpoint) };
}

function availablePayload(result: unknown, clusterId: string): OcrPayload | undefined {
  if (result && typeof result === 'object' && 'available' in result && result.available === false) return;
  const payload = parsePayload(result, clusterId);
  if (payload.text.trim() || payload.latex?.trim()) return payload;
}

export function createLocalOcrProvider(options: LocalOcrOptions): OcrProvider {
  const { shareHeaders } = options;
  const native = !shareHeaders && useCollabStore.getState().mode !== 'guest' && isTauri();
  return {
    async recognize(cluster, signal) {
      signal?.throwIfAborted();
      try {
        if (shareHeaders ? !isGuestMathAvailable(shareHeaders) : useCollabStore.getState().mode === 'guest') return heuristic(cluster);
        const backendUrl = shareHeaders ? useCollabStore.getState().serverUrl : options.backendUrl;
        const endpoint = serviceEndpoint(backendUrl, ocrPath);
        if (!native && !endpoint) return heuristic(cluster);
        const imageBase64 = renderCluster(cluster.strokes);
        if (!imageBase64) return heuristic(cluster);
        const request: OcrRequest = {
          clusterId: cluster.clusterId, engine: options.engine, imageBase64,
          ...(options.mode ? { mode: options.mode } : {}),
          ...(options.evaluate ? { evaluate: true } : {}),
        };
        if (native && (!endpoint || Date.now() >= (sidecarRetryAt.get(options.engine) ?? 0))) {
          try {
            const result = await invoke('run_local_ocr_cluster', { request });
            signal?.throwIfAborted();
            const payload = availablePayload(result, cluster.clusterId);
            if (payload) {
              sidecarRetryAt.delete(options.engine);
              return { ...payload, provider: 'tauri-sidecar' };
            }
          } catch {
            signal?.throwIfAborted();
          }
          if (endpoint) sidecarRetryAt.set(options.engine, Date.now() + sidecarRetryDelayMs);
        }
        if (endpoint) {
          const headers = new Headers({ ...shareHeaders });
          headers.set('Content-Type', 'application/json');
          if (!shareHeaders && options.authToken) headers.set('Authorization', `Bearer ${options.authToken}`);
          const timeout = AbortSignal.timeout(30_000);
          const response = await fetch(endpoint, {
            method: 'POST', body: JSON.stringify(request), headers, credentials: 'omit', redirect: 'error',
            cache: 'no-store', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            ...(shareHeaders ? { referrerPolicy: 'no-referrer' } : {}),
          });
          if (shareHeaders && !response.ok) reportGuestMathServiceResponse(response, shareHeaders);
          if (!response.ok) throw new Error(`OCR request failed (${response.status})`);
          const result: unknown = await response.json();
          signal?.throwIfAborted();
          const payload = availablePayload(result, cluster.clusterId);
          if (payload) return { ...payload, provider: 'web-backend' };
        }
      } catch {
        signal?.throwIfAborted();
      }
      return heuristic(cluster);
    },
  };
}
