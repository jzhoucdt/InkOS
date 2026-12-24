import { normalizeSyncUrl } from './syncConfig';

export function accountOwnerScope(serverUrl?: string, accountId?: string): string | undefined {
  const id = accountId?.trim();
  if (!id) return;
  return serverUrl?.trim() ? JSON.stringify([normalizeSyncUrl(serverUrl), id]) : id;
}

function parseAccountOwnerScope(owner: string): [string, string] | undefined {
  if (!owner.startsWith('[')) return;
  try {
    const tuple: unknown = JSON.parse(owner);
    if (Array.isArray(tuple) && tuple.length === 2 &&
        typeof tuple[0] === 'string' && tuple[0].trim() && typeof tuple[1] === 'string' && tuple[1].trim()) {
      return [tuple[0], tuple[1]];
    }
  } catch { /* Legacy IDs are strings and can contain punctuation. */ }
}

export function isLegacyBareAccountId(owner: string): boolean {
  return Boolean(owner.trim() && !parseAccountOwnerScope(owner.trim()));
}

// Only a stored bare owner can fall back to the ID in a scoped active session.
export function matchesAccountOwner(storedOwner?: string | null, activeOwner?: string | null): boolean {
  if (!storedOwner || !activeOwner) return false;
  return storedOwner === activeOwner ||
    (isLegacyBareAccountId(storedOwner) && storedOwner.trim() === (parseAccountOwnerScope(activeOwner)?.[1] ?? activeOwner));
}

export function authenticatedAccountId(session: { authToken?: string; accountId?: string; serverUrl?: string }): string | undefined {
  if (!session.authToken?.trim()) return;
  try { return accountOwnerScope(session.serverUrl, session.accountId); } catch { return undefined; }
}

export function syncOperationOwner(operation: { ownerAccountId?: string | null; value?: unknown }): string | null | undefined {
  return operation.ownerAccountId || (operation.value as { ownerAccountId?: string | null } | undefined)?.ownerAccountId;
}
