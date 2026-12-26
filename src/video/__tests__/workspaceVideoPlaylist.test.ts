import { describe, expect, it } from 'vitest';
import type { ExternalDriveItem } from '../../sync/externalDriveClient';
import type { ExternalFolderMount, WorkspaceResource, WorkspaceResourceGroup } from '../../types/ink';
import { buildWorkspaceVideoPlaylist, resolveAdjacentVideo } from '../workspaceVideoPlaylist';

function folder(id: string, name: string, order: number, parentId?: string): WorkspaceResourceGroup {
  return { id, name, order, parentId };
}

function video(id: string, label: string, groupId?: string): WorkspaceResource {
  return { id, label, groupId, createdAt: 0, kind: 'video' };
}

function remote(path: string, id: string, is_dir = false): ExternalDriveItem {
  return { id, name: path.slice(path.lastIndexOf('/') + 1), path, is_dir, size: 0, mtime: 0, supported_kind: null };
}

describe('workspace video playlist', () => {
  it('sorts local episodes and nested folders naturally, skips empty folders and returns null at both ends', () => {
    const groups = [folder('ten', '10. 第 10 讲', 0), folder('two', '02. 第 2 讲', 1),
      folder('one', '01. 第 1 讲', 2), folder('nested', '番外', 3, 'two'), folder('empty', '03. 讲义', 4)];
    const resources = [video('two-10', '10.webm', 'two'), video('two-1', '01.avi', 'two'), video('two-2', '02.mp4', 'two'),
      video('ten-1', '01.ogv', 'ten'), video('bonus', '01.mov', 'nested'), video('one-1', '01.mkv', 'one'),
      { ...video('handout', '01.pdf', 'empty'), kind: 'pdf' as const }];
    const playlist = buildWorkspaceVideoPlaylist({ groups, resources });
    expect(resolveAdjacentVideo(playlist, 'one-1', 'previous').video).toBeNull();
    expect(resolveAdjacentVideo(playlist, 'one-1', 'next').video?.key).toBe('two-1');
    expect(resolveAdjacentVideo(playlist, 'two-1', 'next').video?.key).toBe('two-2');
    expect(resolveAdjacentVideo(playlist, 'two-2', 'next').video?.key).toBe('two-10');
    expect(resolveAdjacentVideo(playlist, 'two-10', 'next').video?.key).toBe('bonus');
    expect(resolveAdjacentVideo(playlist, 'bonus', 'next').video?.key).toBe('ten-1');
    expect(resolveAdjacentVideo(playlist, 'ten-1', 'previous').video?.key).toBe('bonus');
    expect(resolveAdjacentVideo(playlist, 'ten-1', 'next').video).toBeNull();
    expect(resolveAdjacentVideo(playlist, 'missing', 'next').video).toBeNull();
  });

  it('reuses materialized Baidu episodes and resolves across cached and unopened remote folders', () => {
    const mount: ExternalFolderMount = { provider: 'baidu', remotePath: '/课程' };
    const groups = [folder('first', '01. 导学', 0), { ...folder('mount', '02. 网课', 1), externalMount: mount }];
    const openingPath = '/课程/02. 第1讲';
    const nextPath = '/课程/03. 第2讲';
    const lastPath = '/课程/10. 第3讲';
    const current = { ...video('current', '11.mp4', 'mount'), externalSource: {
      provider: 'baidu' as const, path: `${openingPath}/11.mp4`, fsId: 'current-fs',
    } };
    const resources = [video('intro', '01.mp4', 'first'), current];
    const entries = new Map([
      [mount.remotePath, [remote(lastPath, 'folder-10', true), remote(nextPath, 'folder-3', true), remote(openingPath, 'folder-2', true)]],
      [openingPath, [remote(`${openingPath}/11.mp4`, 'current-fs'), remote(`${openingPath}/02.m4v`, 'early')]],
      [lastPath, [remote(`${lastPath}/01.webm`, 'last')]],
    ]);
    const build = () => buildWorkspaceVideoPlaylist({ groups, resources }, (_, path) => entries.get(path));
    expect(resolveAdjacentVideo(build(), current.id, 'previous').video?.label).toBe('02.m4v');
    expect(resolveAdjacentVideo(build(), current.id, 'next')).toEqual({ video: null, pending: expect.objectContaining({ path: nextPath }) });
    entries.set(nextPath, [remote(`${nextPath}/10.mp4`, 'next-10'), remote(`${nextPath}/01.ogv`, 'next-1')]);
    const next = resolveAdjacentVideo(build(), current.id, 'next').video;
    expect(next).toMatchObject({ label: '01.ogv', virtual: { item: { id: 'next-1' }, groupId: 'mount' } });
    expect(resolveAdjacentVideo(build(), next!.key, 'previous').video).toMatchObject({ resource: current });
    expect(resolveAdjacentVideo(build(), next!.key, 'next').video?.label).toBe('10.mp4');
  });
});
