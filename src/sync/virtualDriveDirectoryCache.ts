import type { ExternalFolderMount } from '../types/ink';
import { listBaiduFiles, listWebDavFiles, resolveIntegrationsConfig, type ExternalDriveItem } from './externalDriveClient';
import { isWithinExternalDirectory, sortVirtualDriveEntries, virtualDriveDirectoryKey } from './virtualDriveFiles';

type Directory = { items?: ExternalDriveItem[]; request?: Promise<ExternalDriveItem[]> };
const directories = new Map<string, Directory>();
const listeners = new Set<() => void>();
let version = 0;

function accountScope() {
  const { serverUrl, authToken, accountId } = resolveIntegrationsConfig();
  return JSON.stringify([serverUrl, authToken, accountId]);
}

function cacheKey(mount: ExternalFolderMount, remotePath: string) {
  return accountScope() + virtualDriveDirectoryKey(mount.provider, mount.connectionId, remotePath);
}

function notifyDirectoryChange() {
  version++;
  for (const listener of listeners) listener();
}

export function subscribeVirtualDriveDirectories(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function virtualDriveDirectoryVersion() { return version; }

export function readVirtualDriveDirectory(mount: ExternalFolderMount, remotePath: string): readonly ExternalDriveItem[] | undefined {
  return directories.get(cacheKey(mount, remotePath))?.items;
}

export function invalidateVirtualDriveDirectoryCache(mount: ExternalFolderMount, remotePath: string): void {
  const prefix = `${accountScope()}${mount.provider}:${mount.connectionId ?? ''}:`;
  let changed = false;
  for (const key of directories.keys()) {
    if (key.startsWith(prefix) && isWithinExternalDirectory(key.slice(prefix.length), remotePath)) {
      directories.delete(key);
      changed = true;
    }
  }
  if (changed) notifyDirectoryChange();
}

async function listDirectory(mount: ExternalFolderMount, remotePath: string) {
  const config = resolveIntegrationsConfig();
  if (mount.provider === 'webdav') return (await listWebDavFiles(config, mount.connectionId ?? '', remotePath)).items;
  const items = new Map<string, ExternalDriveItem>();
  for (let page = 1; ; page++) {
    const result = await listBaiduFiles(config, { dir: remotePath, page });
    const previousSize = items.size;
    for (const item of result.items) items.set(item.id, item);
    if (result.items.length < (result.limit || 100) || items.size === previousSize) break;
  }
  return [...items.values()];
}

export function loadVirtualDriveDirectory(mount: ExternalFolderMount, remotePath: string): Promise<ExternalDriveItem[]> {
  const key = cacheKey(mount, remotePath);
  const existing = directories.get(key);
  if (existing?.items) return Promise.resolve(existing.items);
  if (existing?.request) return existing.request;
  const entry: Directory = {};
  entry.request = listDirectory(mount, remotePath).then((items) => {
    entry.items = sortVirtualDriveEntries(items);
    if (directories.get(key) === entry) notifyDirectoryChange();
    return entry.items;
  }).catch((error: unknown) => {
    if (directories.get(key) === entry) directories.delete(key);
    throw error;
  });
  directories.set(key, entry);
  return entry.request;
}
