import { invoke } from '@tauri-apps/api/core';
import { version } from '../../package.json';
import { runtimeAdapter } from './adapter';
import { suiteConfig } from '../config/suiteConfig';
import { getRegistrableRootDomain } from '../sync/safeExternalActionUrl';

export const APP_VERSION = version;

export interface DesktopUpdateInfo {
  version: string;
  notes?: string | null;
  pubDate?: string | null;
  url: string;
  signature?: string | null;
  sha256?: string | null;
  minServerVersion?: string | null;
}

export interface DesktopUpdaterConfig {
  configured: boolean;
  hasPubkey: boolean;
  endpoints: string[];
  currentVersion: string;
}

export interface DesktopUpdateCheckResult {
  status: 'unconfigured' | 'up-to-date' | 'available';
  currentVersion: string;
  update: DesktopUpdateInfo | null;
  message?: string | null;
}

export interface UpdateInstallProgress {
  phase: 'downloading' | 'installing' | 'restarting';
  downloaded: number;
  total: number | null;
  percent: number;
}

export interface UpdaterPrefs {
  autoCheck: boolean;
  customEndpoint: string;
}

export interface SelfHostedCompatibility {
  blocked: boolean;
  requiredServerVersion: string | null;
  remoteServerVersion: string | null;
  reason: 'server-too-old' | 'server-version-unknown' | null;
}

const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i;
const prefsKey = 'inkos-updater-prefs';
const dismissedKey = 'inkos-updater-dismissed';
const defaultPrefs: UpdaterPrefs = { autoCheck: false, customEndpoint: '' };

function normalizeVersion(value: string): string {
  return value.trim().replace(/^v/i, '');
}

function parseVersion(value: string) {
  const match = versionPattern.exec(normalizeVersion(value));
  if (!match) return null;
  const preRelease = match[4]?.split('.') ?? [];
  if (preRelease.some((id) => /^0\d+$/.test(id))) return null;
  return { core: [match[1], match[2], match[3]], preRelease };
}

function compareNumbers(left: string, right: string): number {
  if (left.length !== right.length) return Math.sign(left.length - right.length);
  return left === right ? 0 : left < right ? -1 : 1;
}

export function compareSemver(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) throw new Error('无效的语义版本号。');

  for (const [index, part] of left.core.entries()) {
    const comparison = compareNumbers(part, right.core[index]);
    if (comparison !== 0) return comparison;
  }

  if (left.preRelease.length === 0) return right.preRelease.length === 0 ? 0 : 1;
  if (right.preRelease.length === 0) return -1;

  for (const [index, part] of left.preRelease.entries()) {
    const other = right.preRelease[index];
    if (other === undefined) return 1;
    if (part === other) continue;
    const partIsNumber = /^\d+$/.test(part);
    const otherIsNumber = /^\d+$/.test(other);
    if (partIsNumber && otherIsNumber) return compareNumbers(part, other);
    if (partIsNumber !== otherIsNumber) return partIsNumber ? -1 : 1;
    return part < other ? -1 : 1;
  }
  return Math.sign(left.preRelease.length - right.preRelease.length);
}

export function normalizeUpdateEndpoint(raw: string): string | null {
  const endpoint = raw.trim();
  if (!/^https:\/\/[^/?#]+/i.test(endpoint) || /[\s\\]/.test(endpoint)) return null;
  try {
    const url = new URL(endpoint);
    return url.hostname && !url.username && !url.password ? endpoint : null;
  } catch {
    return null;
  }
}

export function isTrustedReleaseUrl(raw: string, officialServerUrl?: string): boolean {
  if (typeof raw !== 'string' || !raw || /[\u0000-\u0020\u007f\\]/.test(raw)) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const pathAllowed = (prefixes: string[]) => prefixes.some((prefix) => url.pathname.startsWith(prefix));
  if (host === 'dl.folven.cn' && pathAllowed(['/folven-canvas/', '/inkos/'])) return true;
  if (host === 'github.com' && pathAllowed(['/jzhoucdt/folven-canvas/releases/', '/jzhoucdt/InkOS/releases/'])) return true;
  if (host === 'releases.inkos.app') return true;
  const configuredServer = officialServerUrl ?? suiteConfig.cloud?.defaultServerUrl;
  if (!configuredServer) return false;
  try {
    const server = new URL(configuredServer);
    const root = getRegistrableRootDomain(server.hostname);
    return Boolean(root && host === `dl.${root}` && pathAllowed(['/inkos/', '/folven-canvas/']));
  } catch {
    return false;
  }
}

function record(raw: unknown): Record<string, unknown> | null {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
}

function optionalString(raw: unknown): string | null {
  return typeof raw === 'string' ? raw : null;
}

export function parseReleaseManifest(raw: unknown): DesktopUpdateInfo | null {
  const manifest = record(raw);
  if (!manifest || typeof manifest.version !== 'string' || !parseVersion(manifest.version)) return null;

  const platforms = record(manifest.platforms);
  const candidates = [record(platforms?.['windows-x86_64-nsis']), record(platforms?.['windows-x86_64']), manifest];
  for (const candidate of candidates) {
    if (typeof candidate?.url !== 'string' || !candidate.url.trim()) continue;
    const url = normalizeUpdateEndpoint(candidate.url);
    if (!url) return null;
    return {
      version: normalizeVersion(manifest.version),
      notes: optionalString(manifest.notes),
      pubDate: optionalString(manifest.pub_date),
      url,
      signature: optionalString(candidate.signature),
      sha256: optionalString(candidate.sha256) ?? optionalString(manifest.sha256),
      minServerVersion: (() => {
        const rawMinimum = manifest.min_server_version ?? manifest.minServerVersion;
        return typeof rawMinimum === 'string' && parseVersion(rawMinimum) ? normalizeVersion(rawMinimum) : null;
      })(),
    };
  }
  return null;
}

export function isDesktopUpdaterAvailable(): boolean {
  return runtimeAdapter.platform === 'tauri';
}

export function loadUpdaterPrefs(): UpdaterPrefs {
  try {
    const saved = record(JSON.parse(globalThis.localStorage?.getItem(prefsKey) ?? 'null'));
    return {
      autoCheck: typeof saved?.autoCheck === 'boolean' ? saved.autoCheck : defaultPrefs.autoCheck,
      customEndpoint: typeof saved?.customEndpoint === 'string' ? saved.customEndpoint : defaultPrefs.customEndpoint,
    };
  } catch {
    return { ...defaultPrefs };
  }
}

export function saveUpdaterPrefs(prefs: UpdaterPrefs): void {
  try {
    globalThis.localStorage?.setItem(prefsKey, JSON.stringify(prefs));
  } catch { /* Storage can be unavailable in browsers with restricted persistence. */ }
}

export function isUpdateDismissed(version: string): boolean {
  try {
    return globalThis.localStorage?.getItem(`${dismissedKey}:${normalizeVersion(version).split('+')[0]}`) === 'true';
  } catch {
    return false;
  }
}

export function dismissUpdate(version: string): void {
  try {
    globalThis.localStorage?.setItem(`${dismissedKey}:${normalizeVersion(version).split('+')[0]}`, 'true');
  } catch { /* Storage can be unavailable in browsers with restricted persistence. */ }
}

function resolveOverride(customEndpoint?: string): string | undefined {
  if (!customEndpoint?.trim()) return undefined;
  const endpoint = normalizeUpdateEndpoint(customEndpoint);
  if (!endpoint) throw new Error('自定义更新源必须是有效的 HTTPS URL。');
  return endpoint;
}

export function getDesktopUpdaterConfig(): Promise<DesktopUpdaterConfig> {
  return invoke('get_updater_config');
}

export async function checkDesktopUpdate(customEndpoint?: string): Promise<DesktopUpdateCheckResult> {
  return invoke('check_for_update', { endpoint: resolveOverride(customEndpoint) });
}

export async function installDesktopUpdate(
  _update: DesktopUpdateInfo,
  options?: { customEndpoint?: string; onProgress?: (progress: UpdateInstallProgress) => void },
): Promise<'restarting' | 'installer-started' | 'up-to-date'> {
  const endpoint = resolveOverride(options?.customEndpoint);
  const { listen } = await import('@tauri-apps/api/event');
  const unlisten = await listen<UpdateInstallProgress>('folven-canvas://updater-progress', ({ payload }) => options?.onProgress?.(payload));
  try {
    const result = await invoke<'up-to-date' | 'restarting' | null>('install_update', { endpoint, version: _update.version });
    return result ?? 'restarting';
  } finally {
    unlisten();
  }
}

/** Legacy self-hosted servers without server_version block a gated update until re-detected. */
export function evaluateSelfHostedCompatibility({ syncMode, minServerVersion, remoteServerVersion }: {
  syncMode?: 'local' | 'cloud' | 'self-hosted';
  minServerVersion?: string | null;
  remoteServerVersion?: string | null;
}): SelfHostedCompatibility {
  const minimum = minServerVersion?.trim();
  const requiredServerVersion = minimum && parseVersion(minimum) ? normalizeVersion(minimum) : null;
  const remote = remoteServerVersion?.trim();
  const normalizedRemote = remote && parseVersion(remote) ? normalizeVersion(remote) : null;
  if (syncMode !== 'self-hosted' || !requiredServerVersion) {
    return { blocked: false, requiredServerVersion, remoteServerVersion: normalizedRemote, reason: null };
  }
  if (!normalizedRemote) {
    return { blocked: true, requiredServerVersion, remoteServerVersion: null, reason: 'server-version-unknown' };
  }
  if (compareSemver(normalizedRemote, requiredServerVersion) < 0) {
    return { blocked: true, requiredServerVersion, remoteServerVersion: normalizedRemote, reason: 'server-too-old' };
  }
  return { blocked: false, requiredServerVersion, remoteServerVersion: normalizedRemote, reason: null };
}

export async function fetchRemoteServerVersion(serverUrl: string): Promise<{ serverVersion: string | null; apiVersion?: string | null; canonicalOrigin?: string }> {
  const base = serverUrl.trim().replace(/\/+$/, '');
  if (!base) return { serverVersion: null, apiVersion: null };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(`${base}/health`, { signal: controller.signal, headers: { Accept: 'application/json' } });
    if (!response.ok) return { serverVersion: null, apiVersion: null };
    const payload = record(await response.json());
    const result: { serverVersion: string | null; apiVersion?: string | null; canonicalOrigin?: string } = {
      serverVersion: typeof payload?.server_version === 'string' ? payload.server_version : null,
      apiVersion: typeof payload?.api_version === 'string' ? payload.api_version : null,
    };
    if (typeof payload?.canonical_origin === 'string') result.canonicalOrigin = payload.canonical_origin;
    return result;
  } catch {
    return { serverVersion: null, apiVersion: null };
  } finally {
    clearTimeout(timer);
  }
}

async function withUpdaterProgress<T>(options: { customEndpoint?: string; onProgress?: (progress: UpdateInstallProgress) => void }, action: (endpoint?: string) => Promise<T>): Promise<T> {
  const endpoint = resolveOverride(options.customEndpoint);
  const { listen } = await import('@tauri-apps/api/event');
  const unlisten = await listen<UpdateInstallProgress>('folven-canvas://updater-progress', ({ payload }) => options.onProgress?.(payload));
  try {
    return await action(endpoint);
  } finally {
    unlisten();
  }
}

export function downloadDesktopUpdate(update: DesktopUpdateInfo, options: { customEndpoint?: string; onProgress?: (progress: UpdateInstallProgress) => void } = {}) {
  void update;
  return withUpdaterProgress(options, (endpoint) => invoke<{ status: 'ready' | 'up-to-date'; version?: string | null }>('download_update', { endpoint }));
}

export function applyDownloadedDesktopUpdate(update: DesktopUpdateInfo, options: { customEndpoint?: string; onProgress?: (progress: UpdateInstallProgress) => void } = {}) {
  return withUpdaterProgress(options, async (endpoint) => {
    const result = await invoke<'up-to-date' | 'restarting' | null>('apply_downloaded_update', { endpoint, version: update.version });
    return result ?? 'restarting';
  });
}
