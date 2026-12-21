import type { ExternalDriveItem } from './externalDriveClient';

const supportedFileExtensions = new Set([
  '.mp4', '.mkv', '.mov', '.webm', '.m4v',
  '.pdf', '.docx', '.pptx', '.ppt', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif',
]);

export function isSupportedVirtualDriveEntry(item: Pick<ExternalDriveItem, 'is_dir' | 'name'>): boolean {
  if (item.is_dir) return true;
  const dot = item.name.lastIndexOf('.');
  return dot >= 0 && supportedFileExtensions.has(item.name.slice(dot).toLowerCase());
}

export function sortVirtualDriveEntries<T extends Pick<ExternalDriveItem, 'is_dir' | 'name'>>(items: T[]): T[] {
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  return [...items].filter(isSupportedVirtualDriveEntry).sort((left, right) => Number(right.is_dir) - Number(left.is_dir)
    || collator.compare(left.name, right.name));
}

export function normalizeExternalRemotePath(path: string): string {
  const normalized = `/${path.split('/').filter(Boolean).join('/')}`;
  return normalized === '/' ? normalized : normalized.replace(/\/$/, '');
}

export function virtualDriveDirectoryKey(provider: 'baidu' | 'webdav', connectionId: string | undefined, remotePath: string): string {
  return `${provider}:${connectionId ?? ''}:${normalizeExternalRemotePath(remotePath)}`;
}

export function externalOriginMatches(
  origin: { provider: 'baidu' | 'webdav'; connectionId?: string; remotePath: string; fsId?: string | number } | undefined,
  mount: { provider: 'baidu' | 'webdav'; connectionId?: string }, item: Pick<ExternalDriveItem, 'id' | 'path'>,
): boolean {
  if (!origin || origin.provider !== mount.provider || (origin.connectionId ?? '') !== (mount.connectionId ?? '')) return false;
  if (mount.provider === 'baidu' && origin.fsId !== undefined && String(origin.fsId) === item.id) return true;
  return normalizeExternalRemotePath(origin.remotePath) === normalizeExternalRemotePath(item.path);
}
