const storageKey = 'inkos:video-autoplay-next';
const eventName = 'inkos:video-autoplay-next-changed';
let fallback = true;

export function readVideoAutoplayPreference(): boolean {
  try { return window.localStorage.getItem(storageKey) !== 'false'; }
  catch { return fallback; }
}

export function subscribeVideoAutoplayPreference(listener: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === storageKey || event.key === null) listener();
  };
  window.addEventListener('storage', onStorage);
  window.addEventListener(eventName, listener);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(eventName, listener);
  };
}

export function writeVideoAutoplayPreference(enabled: boolean) {
  fallback = enabled;
  try { window.localStorage.setItem(storageKey, String(enabled)); }
  catch { /* The in-memory preference still applies in private browsing. */ }
  window.dispatchEvent(new Event(eventName));
}
