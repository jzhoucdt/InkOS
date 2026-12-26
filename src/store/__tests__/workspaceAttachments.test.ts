import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { makeWorkspacePackage, readInkOSPackage } from '../../export/backupFormat';
import { uploadBlobSmart } from '../../sync/smartBlobUpload';
import { createSyncOperation, type SyncOperation } from '../../sync/syncClient';
import { documentBlobHashes, isBlobUploadBlocked } from '../../sync/workspaceBlobReferences';
import { prepareOwnerRoomOperation, pushPendingOpsForShare } from '../../sync/workspaceSync';
import type { InkDocument, WorkspaceMode, WorkspaceResource } from '../../types/ink';
import { findGroup, isDockNode, listAllTabs } from '../dockLayout';
import { addBoard, addResourceToWorkspace, flushLibrary, focusOrOpenDockResource,
  mountExternalWorkspaceFolder, openVirtualDriveVideo, removeWorkspaceResource, restoreWorkspacePackage, switchWorkspaceVideo,
  unmountExternalWorkspaceFolder, workspaceTransfer } from '../library';
import { captureResourceAnchor } from '../resourceAnchors';
import { useInkStore } from '../useInkStore';
import { resolveStudyWorkspace, workspaceTargetFilter } from '../workspaceModel';

const web: WorkspaceResource = { id: 'site', label: 'Course', url: 'https://example.org/lesson', kind: 'web', createdAt: 1 };
const externalVideo: WorkspaceResource = {
  id: 'remote-video', label: 'Cloud lesson', kind: 'video', createdAt: 1,
  externalSource: { provider: 'webdav', connectionId: 'nas', path: '/Courses/Lesson.mp4', size: 1024, label: 'NAS' },
};
const state = useInkStore.getState;

describe('D34 workspace attachments', () => {
  beforeEach(async () => {
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await state().flushPersistence();
    await flushLibrary();
    await inkDb.delete();
  });

  it('keeps all three attachment kinds inside the parent workspace on disk, in dock tabs and on the sync wire', async () => {
    expectTypeOf<WorkspaceMode>().toEqualTypeOf<'board' | 'pdf' | 'docx'>();
    expectTypeOf<InkDocument['kind']>().toEqualTypeOf<WorkspaceMode>();
    const root = await addBoard();
    const video = await addResourceToWorkspace(root.id, { kind: 'video', title: 'Lesson.mp4', blob: new Blob(['lecture']) });
    const image = await addResourceToWorkspace(root.id, { kind: 'image', title: 'Map.png', blob: new Blob(['map']) });
    await addResourceToWorkspace(root.id, web);
    for (const item of [video, image, web]) await focusOrOpenDockResource(root.id, item.id);
    await flushLibrary();
    const [doc] = await inkDb.documents.toArray();
    expect(await inkDb.documents.count()).toBe(1);
    expect(doc).toMatchObject({ id: root.id, kind: 'board', sourceSha256: null });
    expect(await inkDb.blobs.count()).toBe(2);
    const config = resolveStudyWorkspace(doc, [doc]);
    expect(isDockNode(config.dockRoot)).toBe(true);
    expect(listAllTabs(config.dockRoot).filter((tab) => tab.resourceId).map((tab) => tab.resourceId))
      .toEqual([video.id, image.id, web.id]);
    const check = vi.fn(async (url: string, request: RequestInit) => {
      expect(new URL(url).pathname).toBe('/api/blobs/check');
      expect(JSON.parse(String(request.body))).toEqual({ hashes: [video.blobId, image.blobId] });
      return Response.json({ present: [video.blobId, image.blobId], missing: [] });
    });
    vi.stubGlobal('fetch', check);
    const outgoing = await prepareOwnerRoomOperation({ serverUrl: 'https://sync.example.org' },
      createSyncOperation('documents', doc.id, doc.id, doc));
    expect(check).toHaveBeenCalledOnce();
    expect(outgoing.value).toMatchObject({ kind: 'board', workspace: { resources: expect.arrayContaining([video, image, web]) } });
  });

  it('deduplicates a virtual mount and unmounts only the pointer while preserving materialized docs', async () => {
    const root = await addBoard();
    const mount = { provider: 'webdav' as const, connectionId: 'nas', remotePath: '/Courses/Unit 1/', label: 'NAS' };
    const folder = await mountExternalWorkspaceFolder(root.id, mount, 'Unit 1');
    const duplicate = await mountExternalWorkspaceFolder(root.id, { ...mount, remotePath: '//Courses//Unit 1' }, 'Duplicate');
    expect(duplicate?.id).toBe(folder?.id);

    const resource = await addResourceToWorkspace(root.id, {
      kind: 'pdf', title: 'Notes.pdf', blob: new Blob(['saved source']), groupId: folder!.id,
      externalOrigin: { provider: 'webdav', connectionId: 'nas', remotePath: '/Courses/Unit 1/Notes.pdf', fileName: 'Notes.pdf' },
    });
    const childBefore = await inkDb.documents.get(resource.docId!);
    expect(childBefore?.externalOrigin).toEqual(resource.externalOrigin);

    await unmountExternalWorkspaceFolder(root.id, folder!.id);
    await flushLibrary();
    const saved = await inkDb.documents.get(root.id);
    const group = saved?.workspace?.groups?.find(({ id }) => id === folder!.id);
    const preserved = saved?.workspace?.resources.find(({ id }) => id === resource.id);
    const childAfter = await inkDb.documents.get(resource.docId!);
    expect(group).toMatchObject({ id: folder!.id, name: 'Unit 1' });
    expect(group).not.toHaveProperty('externalMount');
    expect(preserved).toMatchObject({ id: resource.id, groupId: folder!.id, externalOrigin: resource.externalOrigin });
    expect(childAfter).toMatchObject({ id: resource.docId, parentWorkspaceId: root.id, externalOrigin: resource.externalOrigin });
    expect(await inkDb.blobs.count()).toBe(1);
  });

  it('replaces the active video tab for a virtual episode, reuses an open local episode, and ignores stale switches', async () => {
    const root = await addBoard();
    const first = await addResourceToWorkspace(root.id, { kind: 'video', title: '01.mp4', blob: new Blob(['episode1']) });
    const previous = await addResourceToWorkspace(root.id, { kind: 'video', title: '00.mp4', blob: new Blob(['episode0']) });
    const mount = { provider: 'baidu' as const, remotePath: '/Courses' };
    const folder = await mountExternalWorkspaceFolder(root.id, mount, 'Courses');
    const virtual = { groupId: folder!.id, mount,
      item: { id: 'fsId', name: '02.mp4', path: '/Courses/02.mp4', is_dir: false, size: 42, mtime: 0, supported_kind: 'video' as const } };
    await focusOrOpenDockResource(root.id, previous.id);
    await focusOrOpenDockResource(root.id, first.id);
    function layout() {
      const { documents } = state();
      const config = resolveStudyWorkspace(documents.find(({ id }) => id === root.id)!, documents);
      const group = findGroup(config.dockRoot, config.activeGroupId)!;
      return { config, group, active: group.tabs.find(({ id }) => id === group.activeTabId)! };
    }

    const { group, active } = layout();
    const select = vi.fn();
    await switchWorkspaceVideo(root.id, group.id, active, { key: 'cloud', label: virtual.item.name, virtual }, select);
    const switched = layout();
    expect(switched.group.tabs).toHaveLength(group.tabs.length);
    expect(switched.active).toMatchObject({ id: active.id, title: virtual.item.name, kind: 'video' });
    const remoteId = switched.active.resourceId;
    expect(switched.config.resources.find(({ id }) => id === remoteId)?.externalSource).toMatchObject({ provider: 'baidu', fsId: 'fsId' });
    expect(select).toHaveBeenCalledExactlyOnceWith(switched.active);
    expect(await inkDb.blobs.count()).toBe(2);

    const previousEntry = { key: previous.id, label: previous.label, resource: previous };
    await switchWorkspaceVideo(root.id, group.id, switched.active, previousEntry, select);
    expect(layout().active.id).toBe(previous.id);
    expect(layout().group.tabs).toHaveLength(group.tabs.length);
    await switchWorkspaceVideo(root.id, group.id, switched.active, previousEntry, select);
    expect(select).toHaveBeenCalledTimes(2);

    await openVirtualDriveVideo(root.id, virtual);
    expect(layout().active.resourceId).toBe(remoteId);
    expect(layout().group.tabs).toHaveLength(group.tabs.length);
    await focusOrOpenDockResource(root.id, first.id);
    expect(layout().active.resourceId).toBe(first.id);
    expect(layout().active.id).not.toBe(active.id);
  });

  it('round-trips attachments and their link targets through workspace packages and hides removed resources', async () => {
    const root = await addBoard();
    const blob = new Blob(['lecture'], { type: 'video/mp4' });
    const video = await addResourceToWorkspace(root.id, { kind: 'video', title: 'Lesson.mp4', blob });
    await addResourceToWorkspace(root.id, web);
    await captureResourceAnchor(root.id, video, { kind: 'video-timestamp', timestampSec: 92.75 });
    await captureResourceAnchor(root.id, web, { kind: 'web-anchor', url: web.url!, scrollY: 725 });
    const transfer = await workspaceTransfer(root.id);
    expect(transfer.sources.size).toBe(1);
    const archive = await makeWorkspacePackage(transfer, new Map([[video.blobId!, new Uint8Array(await blob.arrayBuffer())]]));
    const backup = await readInkOSPackage(archive);
    await inkDb.blobs.clear();
    const copy = await restoreWorkspacePackage(backup);
    expect(copy.kind).toBe('board');
    expect(await (await inkDb.blobs.get(video.blobId!))!.blob.text()).toBe('lecture');
    const links = await inkDb.spatialLinks.where('workspaceId').equals(copy.id).toArray();
    expect(links.map(({ to }) => to)).toEqual(expect.arrayContaining([
      expect.objectContaining({ targetId: 'doc:' + copy.id, resourceId: video.id, timestampSec: 92.75 }),
      expect.objectContaining({ targetId: 'doc:' + copy.id, resourceId: web.id, scrollY: 725 }),
    ]));
    await removeWorkspaceResource(copy.id, video.id);
    const visible = workspaceTargetFilter(state().documents.find(({ id }) => id === copy.id)!.workspace!);
    expect(links.filter(({ to }) => visible(to)).map(({ to }) => to.resourceId)).toEqual([web.id]);
  });

  it('syncs external video metadata without storing, checking, or uploading a blob', async () => {
    const root = await addBoard();
    const hash = 'a'.repeat(64);
    await addResourceToWorkspace(root.id, externalVideo);
    expect(await inkDb.blobs.count()).toBe(0);
    const persisted = await inkDb.documents.get(root.id);
    expect(persisted?.workspace?.resources).toContainEqual(externalVideo);

    const stale = { ...externalVideo, blobId: hash, originalSourceSha256: 'b'.repeat(64) };
    const workspace = persisted!.workspace!;
    // A queued document may have outlived its local copy. Its source policy still comes from the operation.
    const queued = { ...persisted!, id: 'queued', workspace: { ...workspace, resources: [stale] } };
    expect(documentBlobHashes(queued)).toEqual([]);
    const owner = { workspaceId: root.id, resourceId: externalVideo.id };
    expect(await isBlobUploadBlocked(owner)).toBe(true);

    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const config = { serverUrl: 'https://sync.example.org' };
    await expect(uploadBlobSmart(config, { ...owner, sha256: hash, blob: new Blob(['unused']) }))
      .resolves.toMatchObject({ skipped: true });
    const operation = createSyncOperation('documents', queued.id, queued.id, queued);
    const outgoing = await prepareOwnerRoomOperation(config, operation);
    const synced = JSON.parse(JSON.stringify(outgoing.value)) as InkDocument;
    expect(synced.kind).toBe('board');
    expect(synced.workspace?.resources).toEqual([externalVideo]);
    expect(fetch).not.toHaveBeenCalled();

    const pushed: SyncOperation[] = [];
    fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      expect(new URL(url).pathname).toBe('/api/sync/ops');
      expect(init?.method).toBe('POST');
      const { operations } = JSON.parse(String(init?.body)) as { operations: SyncOperation[] };
      return Response.json({ cursors: operations.map((entry) => pushed.push(entry)) });
    });
    await pushPendingOpsForShare(config, root.id, new AbortController().signal);
    expect(fetch).toHaveBeenCalledOnce();
    expect(pushed).toContainEqual(expect.objectContaining({ collection: 'documents', entityId: root.id,
      value: expect.objectContaining({ workspace: expect.objectContaining({ resources: expect.arrayContaining([externalVideo]) }) }),
    }));
  });

  it('exports and restores an external video without requiring a source blob', async () => {
    const root = await addBoard();
    await addResourceToWorkspace(root.id, externalVideo);
    const transfer = await workspaceTransfer(root.id);
    expect(transfer.sources.size).toBe(0);

    const archive = await makeWorkspacePackage(transfer, new Map());
    const backup = await readInkOSPackage(archive);
    const restored = await restoreWorkspacePackage(backup);
    expect(backup.sources?.size).toBe(0);
    expect(restored.workspace?.resources).toContainEqual(expect.objectContaining(externalVideo));
    expect(await inkDb.blobs.count()).toBe(0);
  });
});
