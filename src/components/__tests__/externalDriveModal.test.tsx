// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { addBoard, addResourceToWorkspace, createWorkspaceGroup, flushLibrary } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { ExternalDriveItem, IntegrationsStatus, WebDavConnectionSummary } from '../../sync/externalDriveClient';
import type { WorkspaceResource } from '../../types/ink';
import { ExternalDriveModal, ExternalDriveSettingsSection } from '../ExternalDriveModal';
import modalStyles from '../externalDriveModal.css?raw';

const server = 'https://sync.example.test';
const api = '/api/integrations';
const request = vi.fn<typeof fetch>();
const inactive: IntegrationsStatus = { baidu: { configured: true, allowed_for_user: false, connected: false, account: null }, webdav: [] };
const connectedBaidu: IntegrationsStatus = { ...inactive, baidu: { ...inactive.baidu, allowed_for_user: true,
  connected: true, web_video_proxy_allowed: true } };
const video = { id: '431', name: 'Lesson.mp4', path: '/Courses/Lesson.mp4', is_dir: false, size: 2_500_000, mtime: 0, supported_kind: 'video' } satisfies ExternalDriveItem;
const pdf = { id: '732', name: 'Notes.pdf', path: '/Courses/Notes.pdf', is_dir: false, size: 4, mtime: 0, supported_kind: 'pdf' } satisfies ExternalDriveItem;
const folder = { id: '313', name: 'Courses', path: '/Courses', is_dir: true, size: 0, mtime: 0, supported_kind: null } satisfies ExternalDriveItem;
const connection: WebDavConnectionSummary = { id: 'nas', label: '家庭 NAS', base_url: 'https://nas.example.test/dav', username: 'student', created_at: 1 };

beforeEach(async () => {
  useInkStore.setState(useInkStore.getInitialState(), true);
  useInkStore.getState().setWorkspaceSettings({ serverUrl: server, syncEnabled: true, authToken: 'test-token' });
  await inkDb.open();
  request.mockReset();
  vi.stubGlobal('fetch', request);
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: function (this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value: function (this: HTMLDialogElement) { this.open = false; } });
});

afterEach(async () => {
  cleanup();
  await useInkStore.getState().flushPersistence();
  await flushLibrary();
  await inkDb.delete();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('omits the Baidu tab and opens the WebDAV form when the user has no Baidu access', async () => {
  request.mockResolvedValue(Response.json(inactive));
  render(<ExternalDriveModal onClose={vi.fn()} />);

  const webdav = await screen.findByRole('radio', { name: 'WebDAV / OpenList' });
  expect(webdav.getAttribute('aria-checked')).toBe('true');
  expect(screen.queryByRole('radio', { name: '百度网盘' })).toBeNull();
  expect(screen.getByRole('button', { name: '测试并保存' })).toBeTruthy();
  expect(request.mock.calls[0][0]).toBe(`${server}${api}/status`);
  expect(request.mock.calls[0][1]?.credentials).toBe('include');
  expect(new Headers(request.mock.calls[0][1]?.headers).get('Authorization')).toBe('Bearer test-token');
});

it('does not probe integration status in local-only mode', async () => {
  useInkStore.getState().setWorkspaceSettings({ serverUrl: '', syncEnabled: false, authToken: '' });
  render(<ExternalDriveModal onClose={vi.fn()} />);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(request).not.toHaveBeenCalled();
});

it('opens Baidu authorization safely, mounts a video without blob storage, and imports the selected PDF', async () => {
  const workspace = await addBoard();
  const group = await createWorkspaceGroup(workspace.id, '课程');
  const onMounted = vi.fn();
  const onClose = vi.fn();
  const imported: WorkspaceResource = { id: 'imported', kind: 'pdf', label: 'Notes', createdAt: 1 };
  const onAttachFiles = vi.fn(async (_files: File[], _groupId?: string | null) => [imported]);
  const authUrl = 'https://openapi.baidu.com/oauth/2.0/authorize?state=test-state';
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  let connected = false;
  request.mockImplementation(async (input) => {
    const url = new URL(String(input));
    switch (url.pathname) {
      case `${api}/status`:
        return Response.json({ ...inactive, baidu: { ...inactive.baidu, allowed_for_user: true, connected, web_video_proxy_allowed: true,
          account: connected ? { nickname: '学习者', vip_type: 2, avatar_url: null } : null } });
      case `${api}/baidu/auth-url`: return Response.json({ auth_url: authUrl });
      case `${api}/baidu/files`: {
        const dir = url.searchParams.get('dir');
        return Response.json({ dir, page: 1, limit: 100, items: dir === '/' ? [folder] : [video, pdf] });
      }
      case `${api}/baidu/download/${pdf.id}`: return new Response('%PDF', { headers: { 'Content-Type': 'application/pdf', 'Content-Length': '4' } });
      default: throw new Error(`Unexpected request ${url.pathname}`);
    }
  });
  render(<ExternalDriveModal workspaceId={workspace.id} targetGroupId={group?.id} onClose={onClose}
    onAttachFiles={onAttachFiles} onMounted={onMounted} />);
  fireEvent.click(await screen.findByRole('button', { name: '前往百度网盘授权' }));
  const reopen = await screen.findByRole('button', { name: '在新窗口打开授权' });
  expect(open).toHaveBeenCalledWith(authUrl, '_blank', 'noopener,noreferrer');
  fireEvent.click(reopen);
  expect(open).toHaveBeenCalledTimes(2);
  connected = true;
  act(() => { window.dispatchEvent(new MessageEvent('message', { origin: 'https://unrelated.example.test', data: { type: 'inkos:baidu-connected' } })); });
  expect(request.mock.calls.filter(([url]) => String(url).endsWith('/status'))).toHaveLength(1);
  act(() => { window.dispatchEvent(new MessageEvent('message', { origin: server, data: { type: 'inkos:baidu-connected' } })); });

  fireEvent.click(await screen.findByRole('button', { name: 'Courses' }));
  expect(screen.getByText('SVIP')).toBeTruthy();
  fireEvent.click(await screen.findByRole('checkbox', { name: `选择 ${video.name}` }));
  fireEvent.click(screen.getByRole('checkbox', { name: `选择 ${pdf.name}` }));
  fireEvent.click(screen.getByRole('button', { name: '流式挂载 (1)' }));
  await waitFor(() => expect(onMounted).toHaveBeenCalledOnce());
  expect(onClose).not.toHaveBeenCalled();
  const mounted = useInkStore.getState().documents.find(({ id }) => id === workspace.id)?.workspace?.resources.find(({ kind }) => kind === 'video');
  expect(mounted).toMatchObject({ label: video.name, groupId: group?.id,
    externalSource: { provider: 'baidu', fsId: video.id, path: video.path, size: video.size, label: '学习者' } });
  expect(mounted?.blobId).toBeUndefined();
  expect(await inkDb.blobs.count()).toBe(0);
  expect(onMounted).toHaveBeenCalledWith(mounted);

  fireEvent.click(screen.getByRole('button', { name: '按需导入' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  const [[files, groupId]] = onAttachFiles.mock.calls;
  expect(files).toEqual([expect.objectContaining({ name: pdf.name, type: 'application/pdf', size: 4 })]);
  expect(groupId).toBe(group?.id);
  expect(onMounted).toHaveBeenLastCalledWith(imported);
  expect(request.mock.calls.some(([url]) => String(url).includes('/api/blobs'))).toBe(false);
});

it('tests and saves a WebDAV connection, loads its file list, and mounts the selected video', async () => {
  const workspace = await addBoard();
  const onMounted = vi.fn();
  const onClose = vi.fn();
  request.mockImplementation(async (input, init) => {
    const { pathname, searchParams } = new URL(String(input));
    if (pathname === `${api}/status`) return Response.json(inactive);
    if (pathname === `${api}/webdav/connections` && init?.method === 'POST') {
      expect(JSON.parse(String(init.body))).toEqual({ label: connection.label, base_url: connection.base_url, username: 'student', password: 'pass' });
      return Response.json(connection, { status: 201 });
    }
    if (pathname === `${api}/webdav/${connection.id}/files`) {
      expect(searchParams.get('dir')).toBe('/');
      return Response.json({ connection_id: connection.id, dir: '/', items: [{ ...video, id: video.path }] });
    }
    throw new Error(`Unexpected request ${pathname}`);
  });
  render(<ExternalDriveModal workspaceId={workspace.id} onClose={onClose} onMounted={onMounted} />);
  fireEvent.change(await screen.findByLabelText('名称'), { target: { value: connection.label } });
  fireEvent.change(screen.getByLabelText('服务器地址'), { target: { value: connection.base_url } });
  fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'student' } });
  fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'pass' } });
  fireEvent.click(screen.getByRole('button', { name: '测试并保存' }));

  fireEvent.click(await screen.findByRole('checkbox', { name: `选择 ${video.name}` }));
  expect(screen.getByRole('button', { name: connection.label }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: '流式挂载（零占用）' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(onMounted).toHaveBeenCalledWith(expect.objectContaining({ kind: 'video', label: video.name,
    externalSource: { provider: 'webdav', connectionId: connection.id, path: video.path, size: video.size, label: connection.label } }));
  expect(await inkDb.blobs.count()).toBe(0);
});

it('shows existing connections in settings and allows browsing without an active workspace', async () => {
  request.mockImplementation(async (input) => {
    const { pathname } = new URL(String(input));
    if (pathname === `${api}/status`) return Response.json({ ...inactive, webdav: [connection] });
    if (pathname === `${api}/webdav/${connection.id}/files`) return Response.json({ connection_id: connection.id, dir: '/', items: [video] });
    throw new Error(`Unexpected request ${pathname}`);
  });
  render(<ExternalDriveSettingsSection />);
  expect(await screen.findByText('WebDAV / OpenList · 1 个连接')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '管理 / 添加云盘' }));
  expect(await screen.findByText(video.name)).toBeTruthy();
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.queryByRole('button', { name: /挂载此文件夹/ })).toBeNull();
  expect(screen.getByText('可浏览云盘文件。打开工作区后即可挂载视频或导入资料。')).toBeTruthy();
});

it('mounts a Baidu folder pointer immediately without crawling or downloading files', async () => {
  const workspace = await addBoard();
  const onClose = vi.fn();
  const onToast = vi.fn();
  request.mockImplementation(async (input) => {
    const { pathname } = new URL(String(input));
    if (pathname === `${api}/status`) return Response.json(connectedBaidu);
    if (pathname === `${api}/baidu/files`) return Response.json({ items: [folder] });
    throw new Error(`Unexpected request ${pathname}`);
  });
  render(<ExternalDriveModal workspaceId={workspace.id} onClose={onClose} onToast={onToast} />);
  fireEvent.click(await screen.findByRole('button', { name: '挂载此文件夹：Courses' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());

  const saved = useInkStore.getState().documents.find(({ id }) => id === workspace.id)?.workspace;
  expect(saved?.groups).toEqual([expect.objectContaining({ name: 'Courses', externalMount: {
    provider: 'baidu', remotePath: '/Courses', label: '百度网盘', mountedAt: expect.any(Number),
  } })]);
  expect(saved?.resources.some(({ externalSource }) => Boolean(externalSource))).toBe(false);
  expect(saved?.resources).toHaveLength(1);
  expect(request.mock.calls.some(([url]) => String(url).includes('/tree'))).toBe(false);
  expect(request.mock.calls.some(([url]) => String(url).includes('/download'))).toBe(false);
  expect(await inkDb.blobs.count()).toBe(0);
  expect(onToast).toHaveBeenCalledWith('已挂载云盘目录：Courses · 展开时按需加载');
});

it('mounts the current WebDAV directory immediately without requesting its tree', async () => {
  const workspace = await addBoard();
  const onClose = vi.fn();
  request.mockImplementation(async (input) => {
    const { pathname, searchParams } = new URL(String(input));
    if (pathname === `${api}/status`) return Response.json({ ...inactive, webdav: [connection] });
    if (pathname === `${api}/webdav/${connection.id}/files`) return Response.json({ items: searchParams.get('dir') === '/' ? [folder] : [] });
    throw new Error(`Unexpected request ${pathname}`);
  });
  render(<ExternalDriveModal workspaceId={workspace.id} onClose={onClose} />);
  fireEvent.click(await screen.findByRole('button', { name: folder.name }));
  fireEvent.click(screen.getByRole('button', { name: '挂载此文件夹' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());

  const saved = useInkStore.getState().documents.find(({ id }) => id === workspace.id)?.workspace;
  expect(saved?.groups).toEqual([expect.objectContaining({ externalMount: {
    provider: 'webdav', connectionId: connection.id, remotePath: '/Courses', label: connection.label, mountedAt: expect.any(Number),
  } })]);
  expect(saved?.resources.some(({ externalSource }) => Boolean(externalSource))).toBe(false);
  expect(saved?.resources).toHaveLength(1);
  expect(request.mock.calls.some(([url]) => String(url).includes('/tree'))).toBe(false);
  expect(request.mock.calls.some(([url]) => String(url).includes('/download'))).toBe(false);
  expect(await inkDb.blobs.count()).toBe(0);
});
it('keeps a deep breadcrumb on one line and jumps to every collapsed ancestor via its glass popover', async () => {
  const names = ['资源库', '课程资源', '27 张宇', '26 数学', '02. 基础班', '01. 基础 30 讲', '03. 极长的线性代数学习资料目录'];
  const paths = names.map((_, index) => `/${names.slice(0, index + 1).join('/')}`);
  request.mockImplementation(async (input) => {
    const { pathname, searchParams } = new URL(String(input));
    if (pathname === `${api}/status`) return Response.json({ ...inactive, webdav: [connection] });
    if (pathname !== `${api}/webdav/${connection.id}/files`) throw new Error(`Unexpected request ${pathname}`);
    const next = paths.indexOf(searchParams.get('dir') ?? '/') + 1;
    return Response.json({ items: names[next] ? [{ ...folder, id: String(next), name: names[next], path: paths[next] }] : [] });
  });
  render(<><style>{modalStyles}</style><ExternalDriveModal onClose={vi.fn()} /></>);
  for (const name of names) fireEvent.click(await screen.findByRole('button', { name }));

  const breadcrumbs = within(screen.getByRole('navigation', { name: '云盘目录' }));
  expect(getComputedStyle(breadcrumbs.getByRole('button', { name: '根目录' }).parentElement!).flexWrap).toBe('nowrap');
  expect(getComputedStyle(breadcrumbs.getByRole('button', { name: '根目录' }).parentElement!).overflow).toBe('hidden');
  const current = breadcrumbs.getByRole('button', { name: names[6] });
  expect(current.getAttribute('aria-current')).toBe('location');
  expect(current.getAttribute('title')).toBe(paths[6]);
  expect(getComputedStyle(current).maxWidth).toBe('130px');
  expect(getComputedStyle(within(current).getByText(names[6])).textOverflow).toBe('ellipsis');
  expect(breadcrumbs.getAllByRole('button').map((button) => button.textContent)).toEqual(['根目录', '…', names[5], names[6]]);

  fireEvent.click(breadcrumbs.getByRole('button', { name: '展开上级文件夹' }));
  const panel = screen.getByRole('group', { name: '上级文件夹' });
  expect(panel.classList.contains('lg-popover-glass')).toBe(true);
  const ancestors = within(panel).getAllByRole('button');
  expect(ancestors.map((button) => button.getAttribute('title'))).toEqual(paths.slice(0, 5));
  fireEvent.click(ancestors[1]);
  expect(screen.queryByRole('group', { name: '上级文件夹' })).toBeNull();
  expect(breadcrumbs.getByRole('button', { name: names[1] }).getAttribute('aria-current')).toBe('location');
  await waitFor(() => expect(request.mock.calls.at(-1)?.[0]).toContain(new URLSearchParams({ dir: paths[1] }).toString()));
});
