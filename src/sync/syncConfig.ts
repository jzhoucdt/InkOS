export function normalizeSyncUrl(serverUrl: string): string {
  const input = serverUrl.trim();
  const relative = !/^[a-z][a-z\d+.-]*:/i.test(input);
  const error = new Error('同步服务器地址须为同源路径或 HTTP / HTTPS URL');
  if (input.includes('\\') || (relative ? input.startsWith('//') : !/^https?:\/\//i.test(input))) throw error;
  const origin = globalThis.location?.origin;
  let url: URL;
  try { url = new URL(input, relative && origin ? `${origin}/` : undefined); } catch { throw error; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.search || url.hash || (relative && url.origin !== origin)) throw error;
  return url.href.replace(/\/+$/, '');
}
