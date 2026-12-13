export function isTauriLocalOrigin(value: string | URL): boolean {
  try {
    const url = typeof value === 'string' ? new URL(value) : value;
    const hostname = url.hostname.replace(/\.$/, '');
    return url.protocol === 'tauri:' || hostname === 'tauri.localhost' || hostname.endsWith('.tauri.localhost');
  } catch {
    return false;
  }
}

export function remoteHttpServerUrl(value?: string): string | undefined {
  if (!value) return;
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !isTauriLocalOrigin(url) && !url.username && !url.password) {
      return value.trim();
    }
  } catch {
    return undefined;
  }
}

export function healTauriServerUrl(serverUrl: string, defaultServerUrl?: string): string {
  return isTauriLocalOrigin(serverUrl) ? remoteHttpServerUrl(defaultServerUrl) ?? serverUrl : serverUrl;
}
