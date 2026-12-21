import { invoke, isTauri } from '@tauri-apps/api/core';

export async function openExternalUrl(url: string): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('??????????? HTTPS ??');
  }
  const localHttp = parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
  if (!/^https?:\/\//i.test(url) || (parsed.protocol !== 'https:' && !localHttp) || !parsed.hostname || parsed.username || parsed.password || /[\u0000-\u0020\u007f]/.test(url)) {
    throw new Error('??????????? HTTPS ??');
  }

  if (isTauri()) {
    await invoke('open_external_url', { url });
    return;
  }

  window.open(url, '_blank', 'noopener,noreferrer');
}
