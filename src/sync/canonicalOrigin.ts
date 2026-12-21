import { suiteConfig } from '../config/suiteConfig';
import type { WorkspaceSettings } from '../types/ink';
import { getRegistrableRootDomain } from './safeExternalActionUrl';
import { getSyncStoreAdapter } from './syncStoreAdapter';

function parsedHttpsOrigin(raw: unknown): URL | null {
  if (typeof raw !== 'string' || !raw || /[\u0000-\u0020\u007f]/.test(raw)) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password ||
      (parsed.pathname !== '' && parsed.pathname !== '/') || parsed.search || parsed.hash) return null;
  return parsed;
}

function isIpAddress(hostname: string): boolean {
  return hostname.startsWith('[') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname);
}

export function validateCanonicalOrigin(raw: unknown, currentServerUrl?: string | null): string | null {
  const parsed = parsedHttpsOrigin(raw);
  if (!parsed) return null;
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (isIpAddress(hostname) || hostname === 'localhost') return null;
  const folvenHost = hostname === 'folven.cn' || hostname.endsWith('.folven.cn');
  let sameRoot = false;
  if (currentServerUrl) {
    const current = parsedHttpsOrigin(currentServerUrl);
    if (current) {
      const root = getRegistrableRootDomain(current.hostname);
      sameRoot = Boolean(root && getRegistrableRootDomain(hostname) === root);
    }
  }
  return folvenHost || sameRoot ? parsed.origin : null;
}

export function isHostedCloudMode(
  settings: { syncMode?: WorkspaceSettings['syncMode']; serverUrl?: string },
  officialServerUrl?: string,
): boolean {
  if (settings.syncMode === 'self-hosted' || settings.syncMode === 'local') return false;
  if (settings.syncMode === 'cloud') return true;
  if (!officialServerUrl || !settings.serverUrl) return false;
  if (settings.serverUrl.replace(/\/$/, '') === officialServerUrl.replace(/\/$/, '')) return true;
  const server = parsedHttpsOrigin(settings.serverUrl);
  if (!server) return false;
  const hostname = server.hostname.toLowerCase().replace(/\.$/, '');
  return hostname === 'folven.cn' || hostname.endsWith('.folven.cn');
}

export function applyCanonicalOriginMigration(
  canonicalOrigin: unknown,
  options: { syncMode?: WorkspaceSettings['syncMode']; currentServerUrl?: string; officialServerUrl?: string } = {},
): string | null {
  const currentServerUrl = options.currentServerUrl;
  if (!isHostedCloudMode({ syncMode: options.syncMode, serverUrl: currentServerUrl }, options.officialServerUrl)) return null;
  const nextOrigin = validateCanonicalOrigin(canonicalOrigin, currentServerUrl ?? options.officialServerUrl);
  if (!nextOrigin || nextOrigin === currentServerUrl?.trim().replace(/\/+$/, '')) return null;
  getSyncStoreAdapter().setWorkspaceSettings({ serverUrl: nextOrigin });
  if (suiteConfig.cloud) suiteConfig.cloud.defaultServerUrl = nextOrigin;
  void getSyncStoreAdapter().flushPersistence().catch(() => undefined);
  return nextOrigin;
}

export async function probeCanonicalOrigin(serverUrl: string, signal?: AbortSignal): Promise<string | null> {
  const base = serverUrl.trim().replace(/\/+$/, '');
  if (!base) return null;
  const options: RequestInit = {
    headers: { Accept: 'application/json' },
    credentials: 'omit',
    cache: 'no-store',
    signal,
  };
  let response = await fetch(`${base}/api/health`, options);
  if ([404, 405, 501].includes(response.status)) response = await fetch(`${base}/health`, options);
  if (!response.ok) return null;
  try {
    const payload: unknown = await response.json();
    return payload && typeof payload === 'object' && !Array.isArray(payload) &&
      typeof (payload as Record<string, unknown>).canonical_origin === 'string'
      ? (payload as Record<string, string>).canonical_origin
      : null;
  } catch {
    return null;
  }
}
