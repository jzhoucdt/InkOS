// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { addBoard, addResourceToWorkspace, flushLibrary, mountExternalWorkspaceFolder } from '../../store/library';
import { resolveStudyWorkspace } from '../../store/workspaceModel';
import { useInkStore } from '../../store/useInkStore';
import type { ExternalDriveItem, IntegrationsStatus } from '../../sync/externalDriveClient';
import type { ExternalFileOrigin, ExternalFolderMount, InkDocument, WorkspaceResource } from '../../types/ink';
import { VirtualDriveContents } from '../VirtualDriveContents';

const server = 'https://sync.example.test';
const api = '/api/integrations';
const request = vi.fn<typeof fetch>();
const connectionStatus: IntegrationsStatus = { baidu: { configured: true, allowed_for_user: true,
  connected: true, web_video_proxy_allowed: true, account: null }, webdav: [] };

function file(id: string, name: string, path: string, kind: ExternalDriveItem['supported_kind'] = null): ExternalDriveItem {
  return { id, name, path, is_dir: false, size: 4, mtime: 1, supported_kind: kind };
}

function folder(id: string, name: string, path: string): ExternalDriveItem {
  return { id, name, path, is_dir: true, size: 0, mtime: 1, supported_kind: null };
}

function fixture(workspace: InkDocument, mount: ExternalFolderMount, groupId: string, documents: InkDocument[], onAttachFiles?:
  (files: File[], groupId: string | null, origins?: ExternalFileOrigin[]) => Promise<WorkspaceResource[]>) {
  const config = resolveStudyWorkspace(workspace, documents);
  return <VirtualDriveContents workspaceId={workspace.id} config={config} documents={documents} groupId={groupId}
    mount={mount} expanded readOnly={false} onAttachFiles={onAttachFiles} />;
}

describe('virtual cloud folder contents', () => {
  beforeEach(async () => {
    useInkStore.setState(useInkStore.getInitialState(), true);
    useInkStore.getState().setWorkspaceSettings({ serverUrl: server, syncEnabled: true, authToken: 'test-token' });
    await inkDb.open();
    request.mockReset();
    vi.stubGlobal('fetch', request);
  });

  afterEach(async () => {
    cleanup();
    await useInkStore.getState().flushPersistence();
    await flushLibrary();
    await inkDb.delete();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('loads nested levels on expansion, filters unsupported entries, refreshes a subtree, and opens videos without blobs', async () => {
    const workspace = await addBoard();
    const mount: ExternalFolderMount = { provider: 'baidu', remotePath: `/Remote-${workspace.id}`, label: '百度网盘' };
    const group = await mountExternalWorkspaceFolder(workspace.id, mount, 'Remote');
    const currentWorkspace = useInkStore.getState().documents.find(({ id }) => id === workspace.id)!;
    const rootPath = mount.remotePath;
    const unitPath = `${rootPath}/Unit 2`;
    const deepPath = `${unitPath}/Deep`;
    const entries = new Map<string, ExternalDriveItem[]>([
      [rootPath, [folder('unit', 'Unit 2', unitPath), file('intro', 'Intro.mov', `${rootPath}/Intro.mov`, 'video'),
        file('junk', 'readme.txt', `${rootPath}/readme.txt`)]],
      [unitPath, [folder('deep', 'Deep', deepPath), file('notes', 'Notes.pdf', `${unitPath}/Notes.pdf`, 'pdf'),
        file('slides', 'Slides.pptx', `${unitPath}/Slides.pptx`, 'pptx'), file('image', 'Map.png', `${unitPath}/Map.png`, 'image'),
        file('zip', 'Archive.zip', `${unitPath}/Archive.zip`), file('exe', 'Installer.exe', `${unitPath}/Installer.exe`),
        file('nfo', 'Details.nfo', `${unitPath}/Details.nfo`)]],
      [deepPath, [file('video', 'Lesson.m4v', `${deepPath}/Lesson.m4v`, 'video'), file('doc', 'Guide.docx', `${deepPath}/Guide.docx`, 'docx'),
        file('srt', 'Captions.srt', `${deepPath}/Captions.srt`)]],
    ]);
    request.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === `${api}/status`) return Response.json(connectionStatus);
      if (url.pathname === `${api}/baidu/files`) return Response.json({ items: entries.get(url.searchParams.get('dir') ?? '/') ?? [] });
      throw new Error(`Unexpected request ${url.pathname}`);
    });
    render(fixture(currentWorkspace, mount, group!.id, [currentWorkspace]));

    const unit = await screen.findByRole('button', { name: 'Unit 2' });
    expect(screen.getByRole('button', { name: 'Intro.mov' })).toBeTruthy();
    expect(screen.queryByText('readme.txt')).toBeNull();
    fireEvent.click(unit);
    expect(await screen.findByRole('button', { name: 'Notes.pdf' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Slides.pptx' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Map.png' })).toBeTruthy();
    for (const unsupported of ['Archive.zip', 'Installer.exe', 'Details.nfo']) expect(screen.queryByText(unsupported)).toBeNull();

    fireEvent.click(await screen.findByRole('button', { name: 'Deep' }));
    const lesson = await screen.findByRole('button', { name: 'Lesson.m4v' });
    expect(screen.getByRole('button', { name: 'Guide.docx' })).toBeTruthy();
    expect(screen.queryByText('Captions.srt')).toBeNull();
    const unitRefresh = screen.getByRole('button', { name: '刷新云盘目录 Unit 2' });
    fireEvent.click(unitRefresh);
    await waitFor(() => expect(request.mock.calls.filter(([url]) => new URL(String(url)).searchParams.get('dir') === unitPath)).toHaveLength(2));

    fireEvent.click(await screen.findByRole('button', { name: 'Lesson.m4v' }));
    await waitFor(() => {
      const saved = useInkStore.getState().documents.find(({ id }) => id === workspace.id)?.workspace;
      const videoResource = saved?.resources.find(({ kind }) => kind === 'video');
      expect(videoResource).toMatchObject({ kind: 'video', externalSource: expect.objectContaining({
        provider: 'baidu', fsId: 'video', path: `${deepPath}/Lesson.m4v`,
      }) });
      expect(videoResource?.blobId).toBeUndefined();
    });
    expect(await inkDb.blobs.count()).toBe(0);
    expect(request.mock.calls.some(([url]) => String(url).includes('/download'))).toBe(false);
  });

  it('downloads a selected document once, binds its origin, then reuses the materialized resource', async () => {
    const workspace = await addBoard();
    const mount: ExternalFolderMount = { provider: 'baidu', remotePath: `/Materials-${workspace.id}`, label: '百度网盘' };
    const group = await mountExternalWorkspaceFolder(workspace.id, mount, 'Materials');
    const currentWorkspace = useInkStore.getState().documents.find(({ id }) => id === workspace.id)!;
    const documentFile = file('pdf-id', 'Handout.pdf', `${mount.remotePath}/Handout.pdf`, 'pdf');
    request.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === `${api}/status`) return Response.json(connectionStatus);
      if (url.pathname === `${api}/baidu/files`) return Response.json({ items: [documentFile] });
      if (url.pathname === `${api}/baidu/download/${documentFile.id}`) {
        return new Response('%PDF', { headers: { 'Content-Length': '4', 'Content-Type': 'application/pdf' } });
      }
      throw new Error(`Unexpected request ${url.pathname}`);
    });
    const attach = vi.fn(async (files: File[], groupId: string | null, origins?: ExternalFileOrigin[]) =>
      [await addResourceToWorkspace(workspace.id, { kind: 'pdf', title: files[0].name, blob: files[0], groupId: groupId ?? undefined,
        externalOrigin: origins?.[0] })]);
    const view = render(fixture(currentWorkspace, mount, group!.id, [currentWorkspace], attach));

    fireEvent.click(await screen.findByRole('button', { name: 'Handout.pdf' }));
    await waitFor(() => expect(attach).toHaveBeenCalledOnce());
    const [files, groupId, origins] = attach.mock.calls[0];
    expect(files[0].name).toBe('Handout.pdf');
    expect(groupId).toBe(group!.id);
    expect(origins?.[0]).toEqual(expect.objectContaining({ provider: 'baidu', fsId: 'pdf-id', remotePath: documentFile.path }));
    const saved = useInkStore.getState().documents.find(({ id }) => id === workspace.id)!;
    const materialized = saved.workspace!.resources.find(({ externalOrigin }) => externalOrigin);
    expect(materialized).toMatchObject({ kind: 'pdf', externalOrigin: { provider: 'baidu', fsId: 'pdf-id', remotePath: documentFile.path } });
    const downloadsBeforeReuse = request.mock.calls.filter(([url]) => String(url).includes('/download/')).length;

    view.rerender(fixture(saved, mount, group!.id, useInkStore.getState().documents, attach));
    fireEvent.click(await screen.findByRole('button', { name: 'Handout.pdf' }));
    await waitFor(() => expect(request.mock.calls.filter(([url]) => String(url).includes('/download/'))).toHaveLength(downloadsBeforeReuse));
    expect(attach).toHaveBeenCalledOnce();
    expect(materialized?.id).toBe(saved.workspace!.resources.find(({ externalOrigin }) => externalOrigin)?.id);
  });

  it('keeps the Baidu desktop handoff available when web file proxying is disabled', async () => {
    const workspace = await addBoard();
    const mount: ExternalFolderMount = { provider: 'baidu', remotePath: `/Desktop-${workspace.id}`, label: '百度网盘' };
    const group = await mountExternalWorkspaceFolder(workspace.id, mount, 'Desktop');
    const currentWorkspace = useInkStore.getState().documents.find(({ id }) => id === workspace.id)!;
    const documentFile = file('protected', 'Handout.pdf', `${mount.remotePath}/Handout.pdf`, 'pdf');
    request.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === `${api}/status`) return Response.json(connectionStatus);
      if (url.pathname === `${api}/baidu/files`) return Response.json({ items: [documentFile] });
      if (url.pathname === `${api}/baidu/download/${documentFile.id}`) {
        return Response.json({ detail: { code: 'DESKTOP_REQUIRED', message: 'Desktop required' } }, { status: 403 });
      }
      throw new Error(`Unexpected request ${url.pathname}`);
    });
    render(fixture(currentWorkspace, mount, group!.id, [currentWorkspace], vi.fn(async () => [])));

    fireEvent.click(await screen.findByRole('button', { name: 'Handout.pdf' }));
    const handoff = await screen.findByRole('note');
    expect(handoff.textContent).toContain('请在 素幅 桌面版导入百度网盘文件');
    expect(within(handoff).getByRole('button', { name: '在 素幅 桌面版打开' })).toBeTruthy();
    expect(within(handoff).getByRole('button', { name: '下载桌面版' })).toBeTruthy();
    expect(await inkDb.blobs.count()).toBe(0);
  });
});
