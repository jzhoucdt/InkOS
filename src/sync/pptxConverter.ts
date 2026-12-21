import { normalizeSyncUrl } from './syncClient';
import { readConverterHeader } from './headers';

export type PptxConvertResult =
  | { ok: true; blob: Blob; converter?: string }
  | { ok: false; code: 'OFFLINE' | 'NOT_IMPLEMENTED' | 'ERROR'; message: string };

interface PptxConvertConfig {
  serverUrl?: string;
  authToken?: string;
  onProgress?: (percent: number) => void;
}

const conversionBackends = ['upstream', 'powerpoint', 'libreoffice', 'wps', 'none'] as const;
const pptMime = 'application/vnd.ms-powerpoint';
const pptxMime = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const rawPresentationTypes = new Set([pptMime, pptxMime, 'application/octet-stream']);

export interface ConvertCapabilities {
  pptx: boolean;
  backend: typeof conversionBackends[number];
}

const offlineMessage = '无法连接到课件转换服务，请检查网络，或先将课件导出为 PDF 后导入。';

function conversionBaseUrl(serverUrl?: string): string | undefined {
  if (serverUrl !== undefined) return normalizeSyncUrl(serverUrl);
  const origin = globalThis.location?.origin;
  return origin && /^https?:\/\//i.test(origin) ? origin : undefined;
}

function conversionHeaders(config: PptxConvertConfig, init?: HeadersInit): Headers {
  const headers = new Headers(init);
  const token = config.authToken?.trim();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  return headers;
}

export async function fetchConvertCapabilities(config: PptxConvertConfig): Promise<ConvertCapabilities> {
  try {
    const base = conversionBaseUrl(config.serverUrl);
    if (base) {
      const response = await fetch(`${base}/api/convert/capabilities`, {
        method: 'GET', headers: conversionHeaders(config), credentials: 'omit', redirect: 'error', cache: 'no-store',
      });
      if (response.ok) {
        const { pptx, backend } = await response.json() as Partial<ConvertCapabilities>;
        if (typeof pptx === 'boolean' && backend && conversionBackends.includes(backend)) return { pptx, backend };
      }
    }
  } catch {
    // The import flow can still offer a local PDF when discovery fails.
  }
  return { pptx: false, backend: 'none' };
}

export async function convertPptxToPdf(file: File, config: PptxConvertConfig): Promise<PptxConvertResult> {
  let base: string | undefined;
  try {
    base = conversionBaseUrl(config.serverUrl);
  } catch {
    return { ok: false, code: 'ERROR', message: '课件转换服务地址无效，请检查同步服务器设置。' };
  }
  if (!base) return { ok: false, code: 'OFFLINE', message: offlineMessage };

  const filename = encodeURIComponent(file.name);
  const contentType = rawPresentationTypes.has(file.type) ? file.type
    : file.name.toLowerCase().endsWith('.ppt') ? pptMime : pptxMime;
  const headers = conversionHeaders(config, { 'Content-Type': contentType, 'X-Filename': filename });
  function reportProgress(percent: number) {
    try { config.onProgress?.(percent); } catch { /* Progress observers cannot interrupt conversion. */ }
  }

  try {
    reportProgress(0);
    const response = await fetch(`${base}/api/convert/pptx?filename=${filename}`, {
      method: 'POST', headers, body: file, credentials: 'omit', redirect: 'error', cache: 'no-store',
    });
    if (response.status === 200 && /^application\/pdf(?:\s*;|$)/i.test(response.headers.get('Content-Type') ?? '')) {
      const blob = await response.blob();
      reportProgress(100);
      return { ok: true, blob, converter: readConverterHeader(response.headers) ?? undefined };
    }
    if ([404, 405, 501].includes(response.status)) {
      return { ok: false, code: 'NOT_IMPLEMENTED', message: '当前服务端未启用 PPTX 转换引擎，请先将课件导出为 PDF 后导入。' };
    }
    if (response.status === 413) {
      return { ok: false, code: 'ERROR', message: '课件超过转换服务的大小限制，请压缩文件或将课件导出为 PDF 后导入。' };
    }
    if (response.status === 422) {
      return { ok: false, code: 'ERROR', message: '无法转换此课件，请检查文件是否完整，或将课件导出为 PDF 后导入。' };
    }
    return { ok: false, code: 'ERROR', message: `课件转换失败（${response.status}），请重试或将课件导出为 PDF 后导入。` };
  } catch {
    return { ok: false, code: 'OFFLINE', message: offlineMessage };
  }
}
