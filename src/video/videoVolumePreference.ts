const storageKey = 'inkos:video-volume';
let fallback: number | undefined;

export function readVideoVolumePreference(defaultValue = 1): number {
  try {
    const stored = window.localStorage.getItem(storageKey);
    if (stored === null) return defaultValue;
    const value = Number(stored);
    return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : defaultValue;
  } catch {
    return fallback ?? defaultValue;
  }
}

export function writeVideoVolumePreference(value: number): void {
  if (!Number.isFinite(value)) return;
  const normalized = Math.min(1, Math.max(0, Math.round(value * 100) / 100));
  fallback = normalized;
  try { window.localStorage.setItem(storageKey, String(normalized)); }
  catch { /* Keep the preference for other players in this session. */ }
}
