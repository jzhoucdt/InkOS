import type { ExternalDriveItem } from './externalDriveClient';
import type { ExternalFolderMount, WorkspaceResource } from '../types/ink';
import { mediaFileKind } from '../utils/mediaFiles';

const supportedFileExtensions = new Set([
  '.pdf', '.docx', '.pptx', '.ppt', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif',
]);
const naturalOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function compareWorkspaceFileNames(left: string, right: string): number {
  return naturalOrder.compare(left, right);
}

export function isVirtualDriveVideo(item: Pick<ExternalDriveItem, 'is_dir' | 'name'> & Partial<Pick<ExternalDriveItem, 'supported_kind'>>): boolean {
  return !item.is_dir && (item.supported_kind === 'video' || mediaFileKind({ type: '', name: item.name }) === 'video');
}

export function isSupportedVirtualDriveEntry(item: Pick<ExternalDriveItem, 'is_dir' | 'name'> & Partial<Pick<ExternalDriveItem, 'supported_kind'>>): boolean {
  if (item.is_dir || isVirtualDriveVideo(item)) return true;
  const dot = item.name.lastIndexOf('.');
  return dot >= 0 && supportedFileExtensions.has(item.name.slice(dot).toLowerCase());
}

export function sortVirtualDriveEntries<T extends Pick<ExternalDriveItem, 'is_dir' | 'name'> & Partial<Pick<ExternalDriveItem, 'supported_kind'>>>(items: T[]): T[] {
  return [...items].filter(isSupportedVirtualDriveEntry).sort((left, right) => Number(right.is_dir) - Number(left.is_dir)
    || compareWorkspaceFileNames(left.name, right.name));
}

export function normalizeExternalRemotePath(path: string): string {
  const normalized = `/${path.split('/').filter(Boolean).join('/')}`;
  return normalized === '/' ? normalized : normalized.replace(/\/$/, '');
}

export function isWithinExternalDirectory(path: string, ancestor: string): boolean {
  const normalizedPath = normalizeExternalRemotePath(path);
  const normalizedAncestor = normalizeExternalRemotePath(ancestor);
  return normalizedPath === normalizedAncestor || normalizedPath.startsWith(`${normalizedAncestor === '/' ? '' : normalizedAncestor}/`);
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

export function resourceMatchesExternalItem(resource: WorkspaceResource, mount: ExternalFolderMount,
  item: Pick<ExternalDriveItem, 'id' | 'path'>,
): boolean {
  const source = resource.externalSource;
  return externalOriginMatches(resource.externalOrigin, mount, item)
    || Boolean(source && externalOriginMatches({ ...source, remotePath: source.path }, mount, item));
}
