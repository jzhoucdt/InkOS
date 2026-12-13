export const REQUEST_TIMEOUT_MS = 15_000;
export const REQUEST_TIMEOUT_MESSAGE = '请求超时，请检查网络连接后重试';
export const UPLOAD_TIMEOUT_MESSAGE = '上传超时，请检查网络连接后重试';

export function getAbortReason(signal?: AbortSignal | null, fallbackMessage = '请求已取消'): Error {
  const reason: unknown = signal?.reason;
  const message = reason instanceof Error || reason instanceof DOMException ? reason.message : reason;
  if (typeof message === 'string' && message.trim() &&
      !/^(?:signal is aborted without reason|(?:the )?operation (?:was )?aborted)\.?$/i.test(message.trim())) {
    if (reason instanceof Error || reason instanceof DOMException) return reason;
    return new Error(message);
  }
  return Object.assign(new Error(fallbackMessage), { name: 'AbortError' });
}

export async function withRequestTimeout<T>(
  callerSignal: AbortSignal | null | undefined,
  request: (signal: AbortSignal) => Promise<T>,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<T> {
  if (callerSignal?.aborted) throw getAbortReason(callerSignal);
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(getAbortReason(callerSignal));
  callerSignal?.addEventListener('abort', forwardAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(Object.assign(new Error(REQUEST_TIMEOUT_MESSAGE), { name: 'TimeoutError' }));
  }, timeoutMs);
  try {
    return await request(controller.signal);
  } catch (error) {
    if (controller.signal.aborted) throw getAbortReason(controller.signal);
    throw error;
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', forwardAbort);
  }
}
