import * as externalDriveClient from '../sync/externalDriveClient';
import * as virtualDriveFiles from '../sync/virtualDriveFiles';

export type {
  ExternalDriveItem,
  IntegrationsConfig,
  IntegrationsStatus,
  WebDavConnectionInput,
} from '../sync/externalDriveClient';

export const ExternalDriveError = externalDriveClient.ExternalDriveError;
export type ExternalDriveError = externalDriveClient.ExternalDriveError;

/**
 * Probe a single byte range on a Baidu stream URL to detect whether the server
 * rejects web playback with HTTP 403 `DESKTOP_REQUIRED`.
 */
export async function probeBaiduRangePlayback(url: string, signal: AbortSignal): Promise<boolean> {
  try {
    const response = await fetch(url, {
      headers: { Range: 'bytes=0-0' },
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
    });
    if (response.status !== 403) {
      await response.body?.cancel();
      return false;
    }
    const data = await response.json() as { code?: string; detail?: { code?: string } } | null;
    return (data?.code ?? data?.detail?.code) === 'DESKTOP_REQUIRED';
  } catch {
    return false;
  }
}

export function createBaiduStreamTicket(...args: Parameters<typeof externalDriveClient.createBaiduStreamTicket>) {
  return externalDriveClient.createBaiduStreamTicket(...args);
}

export function createWebDavConnection(...args: Parameters<typeof externalDriveClient.createWebDavConnection>) {
  return externalDriveClient.createWebDavConnection(...args);
}

export function createWebDavStreamTicket(...args: Parameters<typeof externalDriveClient.createWebDavStreamTicket>) {
  return externalDriveClient.createWebDavStreamTicket(...args);
}

export function deleteWebDavConnection(...args: Parameters<typeof externalDriveClient.deleteWebDavConnection>) {
  return externalDriveClient.deleteWebDavConnection(...args);
}

export function disconnectBaidu(...args: Parameters<typeof externalDriveClient.disconnectBaidu>) {
  return externalDriveClient.disconnectBaidu(...args);
}

export function downloadBaiduFile(...args: Parameters<typeof externalDriveClient.downloadBaiduFile>) {
  return externalDriveClient.downloadBaiduFile(...args);
}

export function downloadWebDavFile(...args: Parameters<typeof externalDriveClient.downloadWebDavFile>) {
  return externalDriveClient.downloadWebDavFile(...args);
}

export function getBaiduAuthUrl(...args: Parameters<typeof externalDriveClient.getBaiduAuthUrl>) {
  return externalDriveClient.getBaiduAuthUrl(...args);
}

export function getBaiduDirectLink(...args: Parameters<typeof externalDriveClient.getBaiduDirectLink>) {
  return externalDriveClient.getBaiduDirectLink(...args);
}

export function getBaiduStatus(...args: Parameters<typeof externalDriveClient.getBaiduStatus>) {
  return externalDriveClient.getBaiduStatus(...args);
}

export function getIntegrationsStatus(...args: Parameters<typeof externalDriveClient.getIntegrationsStatus>) {
  return externalDriveClient.getIntegrationsStatus(...args);
}

export function getWebDavDirectLink(...args: Parameters<typeof externalDriveClient.getWebDavDirectLink>) {
  return externalDriveClient.getWebDavDirectLink(...args);
}

export function integrationsServerUrl(...args: Parameters<typeof externalDriveClient.integrationsServerUrl>) {
  return externalDriveClient.integrationsServerUrl(...args);
}

export function listBaiduFiles(...args: Parameters<typeof externalDriveClient.listBaiduFiles>) {
  return externalDriveClient.listBaiduFiles(...args);
}

export function listWebDavFiles(...args: Parameters<typeof externalDriveClient.listWebDavFiles>) {
  return externalDriveClient.listWebDavFiles(...args);
}

export function resolveIntegrationsConfig(...args: Parameters<typeof externalDriveClient.resolveIntegrationsConfig>) {
  return externalDriveClient.resolveIntegrationsConfig(...args);
}

export function externalOriginMatches(...args: Parameters<typeof virtualDriveFiles.externalOriginMatches>) {
  return virtualDriveFiles.externalOriginMatches(...args);
}

export function normalizeExternalRemotePath(...args: Parameters<typeof virtualDriveFiles.normalizeExternalRemotePath>) {
  return virtualDriveFiles.normalizeExternalRemotePath(...args);
}

export const sortVirtualDriveEntries = virtualDriveFiles.sortVirtualDriveEntries;

export function virtualDriveDirectoryKey(...args: Parameters<typeof virtualDriveFiles.virtualDriveDirectoryKey>) {
  return virtualDriveFiles.virtualDriveDirectoryKey(...args);
}
