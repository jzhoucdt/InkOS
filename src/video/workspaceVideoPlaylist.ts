import type { ExternalDriveItem } from '../sync/externalDriveClient';
import {
  compareWorkspaceFileNames, isVirtualDriveVideo, isWithinExternalDirectory, normalizeExternalRemotePath, resourceMatchesExternalItem,
  virtualDriveDirectoryKey,
} from '../sync/virtualDriveFiles';
import type { ExternalFolderMount, StudyWorkspaceConfig, WorkspaceResource, WorkspaceResourceGroup } from '../types/ink';

export type VideoDirection = 'previous' | 'next';
export type VirtualVideoTarget = { mount: ExternalFolderMount; item: ExternalDriveItem; groupId: string };
export type WorkspaceVideoEntry = { key: string; label: string } & ({ resource: WorkspaceResource } | { virtual: VirtualVideoTarget });
export type PlaylistDirectory = { key: string; mount: ExternalFolderMount; path: string };
type VideoFolder = { videos: WorkspaceVideoEntry[]; pending?: readonly PlaylistDirectory[] };
type ReadDirectory = (mount: ExternalFolderMount, path: string) => readonly ExternalDriveItem[] | undefined;

function externalPath(resource: WorkspaceResource, mount: ExternalFolderMount) {
  const source = resource.externalSource;
  const origin = source ?? resource.externalOrigin;
  const path = source?.path ?? resource.externalOrigin?.remotePath;
  return origin?.provider === mount.provider && (origin.connectionId ?? '') === (mount.connectionId ?? '') && path
    && isWithinExternalDirectory(path, mount.remotePath) ? normalizeExternalRemotePath(path) : undefined;
}

function directoryName(path: string) { return path.slice(path.lastIndexOf('/') + 1); }
function parentDirectory(path: string) { return path.slice(0, path.lastIndexOf('/')) || '/'; }

function resourceEntry(resource: WorkspaceResource): WorkspaceVideoEntry {
  return { key: resource.id, label: resource.label, resource };
}

function byLabel(left: WorkspaceVideoEntry, right: WorkspaceVideoEntry) {
  return compareWorkspaceFileNames(left.label, right.label);
}

/** Preorder traversal keeps the episodes in each directory together before visiting its children. */
export function buildWorkspaceVideoPlaylist(config: Pick<StudyWorkspaceConfig, 'groups' | 'resources'>,
  readDirectory?: ReadDirectory,
): VideoFolder[] {
  const groups = config.groups ?? [];
  const groupIds = new Set(groups.map(({ id }) => id));
  const groupsByParent = new Map<string | null, WorkspaceResourceGroup[]>();
  for (const group of groups) {
    const parent = group.parentId && groupIds.has(group.parentId) ? group.parentId : null;
    const siblings = groupsByParent.get(parent) ?? [];
    siblings.push(group);
    groupsByParent.set(parent, siblings);
  }

  const resources = config.resources.filter(({ kind }) => kind === 'video');
  const resourcesByGroup = new Map<string | null, WorkspaceResource[]>();
  for (const resource of resources) {
    const group = resource.groupId && groupIds.has(resource.groupId) ? resource.groupId : null;
    const members = resourcesByGroup.get(group) ?? [];
    members.push(resource);
    resourcesByGroup.set(group, members);
  }

  const playlist: VideoFolder[] = [];
  const visitedGroups = new Set<string>();
  const visitedRemoteVideos = new Set<string>();

  function visitMount(groupId: string, mount: ExternalFolderMount, mountedVideos: readonly WorkspaceResource[]) {
    const root = normalizeExternalRemotePath(mount.remotePath);
    const videosByPath = new Map<string, WorkspaceResource[]>();
    const knownChildren = new Map<string, Set<string>>();
    for (const resource of mountedVideos) {
      const filePath = externalPath(resource, mount);
      if (!filePath) continue;
      const directory = parentDirectory(filePath);
      const members = videosByPath.get(directory) ?? [];
      members.push(resource);
      videosByPath.set(directory, members);
      for (let path = directory; path !== root && path !== '/'; path = parentDirectory(path)) {
        const parent = parentDirectory(path);
        const children = knownChildren.get(parent) ?? new Set();
        children.add(path);
        knownChildren.set(parent, children);
      }
    }

    const visited = new Set<string>();
    function visitDirectory(path: string, ancestors: readonly PlaylistDirectory[] = []) {
      if (visited.has(path)) return;
      visited.add(path);
      const rows = readDirectory?.(mount, path);
      const videos = (videosByPath.get(path) ?? []).map(resourceEntry);
      const children = new Set(knownChildren.get(path));
      for (const item of rows ?? []) {
        const itemPath = normalizeExternalRemotePath(item.path);
        if (parentDirectory(itemPath) !== path || itemPath === path) continue;
        if (item.is_dir) children.add(itemPath);
        if (!isVirtualDriveVideo(item) || resources.some((resource) => resourceMatchesExternalItem(resource, mount, item))) continue;
        const key = virtualDriveDirectoryKey(mount.provider, mount.connectionId, mount.provider === 'baidu' ? item.id : item.path);
        if (visitedRemoteVideos.has(key)) continue;
        visitedRemoteVideos.add(key);
        videos.push({ key, label: item.name, virtual: { mount, groupId, item } });
      }
      const pending = readDirectory && rows === undefined
        ? [...ancestors, { key: virtualDriveDirectoryKey(mount.provider, mount.connectionId, path), mount, path }] : ancestors;
      playlist.push({ videos: videos.sort(byLabel), pending });
      [...children].sort((a, b) => compareWorkspaceFileNames(directoryName(a), directoryName(b)))
        .forEach((child) => { visitDirectory(child, pending); });
    }
    visitDirectory(root);
  }

  function visitGroup(id: string | null, mount?: ExternalFolderMount) {
    if (id !== null) {
      if (visitedGroups.has(id)) return;
      visitedGroups.add(id);
    }
    const members = resourcesByGroup.get(id) ?? [];
    const mounted = mount ? members.filter((resource) => externalPath(resource, mount)) : [];
    const local = members.filter((resource) => !mounted.includes(resource));
    playlist.push({ videos: local.map(resourceEntry).sort(byLabel) });
    if (mount && id !== null) visitMount(id, mount, mounted);
    (groupsByParent.get(id) ?? []).sort((a, b) => compareWorkspaceFileNames(a.name, b.name) || a.order - b.order)
      .forEach((group) => { visitGroup(group.id, group.externalMount); });
  }
  visitGroup(null);
  return playlist;
}

export function resolveAdjacentVideo(playlist: readonly VideoFolder[], resourceId: string, direction: VideoDirection,
  unavailableDirectories: ReadonlySet<string> = new Set(),
): { video: WorkspaceVideoEntry | null; pending?: PlaylistDirectory } {
  const folderIndex = playlist.findIndex(({ videos }) => videos.some(({ key }) => key === resourceId));
  if (folderIndex === -1) return { video: null };
  const step = direction === 'previous' ? -1 : 1;
  for (let index = folderIndex; index >= 0 && index < playlist.length; index += step) {
    const { videos, pending } = playlist[index];
    const directory = pending?.find(({ key }) => !unavailableDirectories.has(key));
    if (directory) return { video: null, pending: directory };
    const video = index === folderIndex ? videos[videos.findIndex(({ key }) => key === resourceId) + step]
      : direction === 'previous' ? videos.at(-1) : videos[0];
    if (video) return { video };
  }
  return { video: null };
}
