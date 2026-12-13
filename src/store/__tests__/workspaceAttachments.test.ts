import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { makeWorkspacePackage, readInkOSPackage } from '../../export/backupFormat';
import { createSyncOperation } from '../../sync/syncClient';
import { prepareOwnerRoomOperation } from '../../sync/workspaceSync';
import type { InkDocument, WorkspaceMode, WorkspaceResource } from '../../types/ink';
import { isDockNode, listAllTabs } from '../dockLayout';
import { addBoard, addResourceToWorkspace, flushLibrary, focusOrOpenDockResource,
  removeWorkspaceResource, restoreWorkspacePackage, workspaceTransfer } from '../library';
import { captureResourceAnchor } from '../resourceAnchors';
import { useInkStore } from '../useInkStore';
import { resolveStudyWorkspace, workspaceTargetFilter } from '../workspaceModel';

const web: WorkspaceResource = { id: 'site', label: 'Course', url: 'https://example.org/lesson', kind: 'web', createdAt: 1 };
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
});
