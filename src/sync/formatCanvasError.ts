import { formatNetworkError, isNetworkResilienceError } from './networkGuard';
import { CloudQuotaError, SyncAbortError, SyncHttpError, SyncStallError } from './syncClient';

const DEFAULT_FALLBACK = '操作未能完成，请稍后重试';

const SAFETY_CHECKPOINT_UNAVAILABLE_MESSAGE =
  '当前环境无法写入本地安全备份，为保护本地笔记，暂未开启云同步。请检查浏览器存储权限或退出无痕模式后重试。';
const SAFETY_CHECKPOINT_VERIFY_MESSAGE =
  '本地安全备份校验未通过，为保护你的数据，已暂停当前操作，请重试。';
const LOCAL_STORAGE_UNAVAILABLE_MESSAGE =
  '本地存储暂时不可用，请检查设备存储空间或浏览器权限后重试。';
const NETWORK_UNAVAILABLE_MESSAGE =
  '无法连接到服务器，请检查网络连接和服务器地址后重试';
const SERVER_UNAVAILABLE_MESSAGE =
  '云端服务暂时不可用，请稍后重试';

export function formatSyncHttpStatus(status: number, code?: string): string {
  if (code === 'QUOTA_EXCEEDED') return '云端存储空间已满，请清理空间或升级后再试';
  if (code === 'FILE_TOO_LARGE') return '单个文件超出云端上传大小限制，建议改为仅本地保存';
  if (status === 401) return '登录状态已失效，请检查账号凭据或重新登录';
  if (status === 402) return '当前账号云同步权益受限，请检查订阅状态后重试';
  if (status === 403) return '没有权限执行此操作，请确认账号或访问权限';
  if (status === 404) return '未找到请求的云端内容或服务接口，请检查服务器设置';
  if (status === 408) return '请求超时，请检查网络连接后重试';
  if (status === 409) return '云端数据存在版本冲突，请稍后重新同步';
  if (status === 413) return '内容超出服务器允许的大小限制';
  if (status === 422) return '提交的数据格式无效，请检查后重试';
  if (status === 426) return '当前应用版本过旧，请更新后再试';
  if (status === 429) return '请求过于频繁，请稍后再试';
  if (status >= 500) return SERVER_UNAVAILABLE_MESSAGE;
  if (status >= 400) return '请求未能完成，请检查设置后重试';
  return DEFAULT_FALLBACK;
}

function mapRawErrorMessage(message: string, fallback: string): string {
  const trimmed = message.trim();
  if (!trimmed) return fallback;

  if (/pre-cloud safety checkpoint.*indexeddb|indexeddb is unavailable/i.test(trimmed)) {
    return SAFETY_CHECKPOINT_UNAVAILABLE_MESSAGE;
  }
  if (/safety checkpoint.*(?:failed verification|could not verify|missing)/i.test(trimmed)) {
    return SAFETY_CHECKPOINT_VERIFY_MESSAGE;
  }
  if (/indexeddb|idbdatabase|databaseclosederror|quotaexceedederror|dexie/i.test(trimmed)) {
    return LOCAL_STORAGE_UNAVAILABLE_MESSAGE;
  }
  if (/failed to fetch|networkerror|load failed|err_network|econnrefused|enotfound|fetch failed/i.test(trimmed)) {
    return NETWORK_UNAVAILABLE_MESSAGE;
  }

  // Catch legacy or raw HTTP error strings like "同步请求失败 502 (Bad Gateway)" or "HTTP 503".
  const statusMatch = /(?:同步请求失败|http(?:\s+error)?|status(?:\s+code)?)\s*[:：]?\s*(\d{3})\b/i.exec(trimmed);
  if (statusMatch) {
    return formatSyncHttpStatus(Number(statusMatch[1]));
  }

  // Strip raw HTML payloads returned by upstream proxies.
  if (/<(?:!doctype|html|head|body)\b/i.test(trimmed)) {
    return SERVER_UNAVAILABLE_MESSAGE;
  }

  // If the message contains Chinese characters and no raw English technical leak, preserve it.
  if (/[\u4e00-\u9fff]/.test(trimmed)) {
    return trimmed;
  }

  // Purely English/technical messages should not be surfaced raw in Chinese UI.
  return fallback;
}

export function formatCanvasError(error: unknown, fallback = DEFAULT_FALLBACK): string {
  if (isNetworkResilienceError(error)) return formatNetworkError(error);
  if (error instanceof SyncAbortError) return '同步已取消';
  if (error instanceof SyncStallError) return '同步连接超时，请检查网络后重试';
  if (error instanceof CloudQuotaError) return formatSyncHttpStatus(error.status, error.code);
  if (error instanceof SyncHttpError) return formatSyncHttpStatus(error.status, error.code);

  if (error instanceof Error && error.name === 'LocalSafetySnapshotError') {
    const code = (error as Error & { code?: string }).code;
    if (code === 'storage_unavailable') return SAFETY_CHECKPOINT_UNAVAILABLE_MESSAGE;
    return SAFETY_CHECKPOINT_VERIFY_MESSAGE;
  }

  if (error instanceof DOMException) {
    if (error.name === 'AbortError') return '操作已取消';
    if (error.name === 'QuotaExceededError' || error.name === 'InvalidStateError' || error.name === 'UnknownError') {
      return LOCAL_STORAGE_UNAVAILABLE_MESSAGE;
    }
  }

  if (error instanceof TypeError) {
    return NETWORK_UNAVAILABLE_MESSAGE;
  }

  if (error instanceof Error) {
    if (error.name === 'AbortError') return '操作已取消';
    if (/^(?:DatabaseClosedError|QuotaExceededError|OpenFailedError|VersionError|InvalidStateError)$/.test(error.name)) {
      return LOCAL_STORAGE_UNAVAILABLE_MESSAGE;
    }
    return mapRawErrorMessage(error.message, fallback);
  }

  if (typeof error === 'string') {
    return mapRawErrorMessage(error, fallback);
  }

  return fallback;
}
