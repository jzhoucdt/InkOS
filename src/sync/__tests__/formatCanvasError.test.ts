import { describe, expect, it } from 'vitest';
import { formatCanvasError } from '../formatCanvasError';
import { LocalSafetySnapshotError } from '../localSafetySnapshot';
import { CloudQuotaError, SyncAbortError, SyncHttpError, SyncStallError } from '../syncClient';

describe('formatCanvasError', () => {
  it.each([
    [401, '登录状态已失效'],
    [403, '没有权限'],
    [404, '未找到'],
    [409, '版本冲突'],
    [429, '请求过于频繁'],
    [502, '云端服务暂时不可用'],
    [503, '云端服务暂时不可用'],
  ])('maps SyncHttpError %i without exposing raw HTTP status codes or English details', (status, expectedFragment) => {
    const error = new SyncHttpError(status, 'Bad Gateway <html>502</html>');
    const message = formatCanvasError(error);
    expect(message).toContain(expectedFragment);
    expect(message).not.toMatch(/\b\d{3}\b/);
    expect(message).not.toMatch(/Bad Gateway|<html>/i);
    expect(error.message).not.toMatch(/\b\d{3}\b/);
    expect(error.status).toBe(status);
    expect(error.detail).toBe('Bad Gateway <html>502</html>');
  });

  it('maps CloudQuotaError, SyncStallError, and SyncAbortError cleanly', () => {
    const quota = new CloudQuotaError({ code: 'QUOTA_EXCEEDED', detail: 'quota full' });
    expect(formatCanvasError(quota)).toContain('云端存储空间已满');
    expect(formatCanvasError(quota)).not.toContain('413');

    const tooLarge = new CloudQuotaError({ code: 'FILE_TOO_LARGE', detail: 'too large' });
    expect(formatCanvasError(tooLarge)).toContain('单个文件超出云端上传大小限制');

    expect(formatCanvasError(new SyncStallError('push', 45_000, 'req-1'))).toContain('同步连接超时');
    expect(formatCanvasError(new SyncAbortError('pull'))).toBe('同步已取消');
  });

  it('maps LocalSafetySnapshotError and raw English IndexedDB errors to plain Chinese', () => {
    const unavailable = new LocalSafetySnapshotError(
      'storage_unavailable',
      'Cannot create a durable pre-cloud safety checkpoint because IndexedDB is unavailable.',
    );
    const unavailableMsg = formatCanvasError(unavailable);
    expect(unavailableMsg).toContain('无法写入本地安全备份');
    expect(unavailableMsg).not.toMatch(/IndexedDB/i);

    const verifyFailed = new LocalSafetySnapshotError(
      'checkpoint_verification_failed',
      'The saved pre-cloud safety checkpoint failed verification. Cloud sync was not enabled.',
    );
    const verifyMsg = formatCanvasError(verifyFailed);
    expect(verifyMsg).toContain('本地安全备份校验未通过');
    expect(verifyMsg).not.toMatch(/checkpoint|verification/i);

    const rawIdb = new Error('Cannot create a durable pre-cloud safety checkpoint because IndexedDB is unavailable.');
    expect(formatCanvasError(rawIdb)).not.toMatch(/IndexedDB/i);
    expect(formatCanvasError(rawIdb)).toContain('无法写入本地安全备份');

    const genericIdb = new Error('IndexedDB transaction aborted');
    expect(formatCanvasError(genericIdb)).toContain('本地存储暂时不可用');
    expect(formatCanvasError(genericIdb)).not.toMatch(/IndexedDB/i);
  });

  it('maps raw HTTP status strings, HTML payloads, and network TypeErrors while preserving plain Chinese errors', () => {
    expect(formatCanvasError(new Error('同步请求失败 502 (Bad Gateway)'))).toBe('云端服务暂时不可用，请稍后重试');
    expect(formatCanvasError(new Error('<html><body>503 Service Unavailable</body></html>'))).toBe('云端服务暂时不可用，请稍后重试');
    expect(formatCanvasError(new TypeError('Failed to fetch'))).toContain('无法连接到服务器');
    expect(formatCanvasError(new Error('密码至少需要 8 位'))).toBe('密码至少需要 8 位');
  });
});
