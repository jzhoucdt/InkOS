const memoryTokens = new Map<string, string | null>();
const listeners = new Set<() => void>();

function tokenKey(shareId: string): string {
  return `inkos:share-token:${shareId}`;
}

export function readShareToken(shareId: string): string | null {
  if (memoryTokens.has(shareId)) return memoryTokens.get(shareId) ?? null;
  try { return window.sessionStorage.getItem(tokenKey(shareId)); }
  catch { return null; }
}

export function cacheShareToken(shareId: string, token: string | null): void {
  if (readShareToken(shareId) === token) return;
  try {
    if (token === null) window.sessionStorage.removeItem(tokenKey(shareId));
    else window.sessionStorage.setItem(tokenKey(shareId), token);
    memoryTokens.delete(shareId);
  } catch {
    memoryTokens.set(shareId, token);
  }
  for (const listener of listeners) listener();
}

export function invalidateShareToken(shareId: string, previousToken: string | null): void {
  if (previousToken !== null && readShareToken(shareId) === previousToken) cacheShareToken(shareId, null);
}

export function subscribeShareTokenChanges(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
