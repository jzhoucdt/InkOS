import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { makeWorkspacePackage, readInkOSPackage } from '../../export/backupFormat';
import { addBlockDocument, blockWorkspace, changeBlockDocument } from '../../store/blockDocuments';
import { listAllTabs } from '../../store/dockLayout';
import {
  addBoard, flushLibrary, focusOrOpenDockResource, removeWorkspaceResource, restoreWorkspacePackage, workspaceTransfer,
} from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { resolveCanvasTargetId, resolveStudyWorkspace } from '../../store/workspaceModel';
import { prepareOwnerRoomOperation } from '../../sync/workspaceSync';
import { createCanvasEmbedBlock, createQuoteCard, insertBlockAfter, updateBlock, upsertQuoteCard } from '../blockModel';

beforeEach(async () => {
  useInkStore.setState(useInkStore.getInitialState(), true);
  await inkDb.open();
});

afterEach(async () => {
  await useInkStore.getState().flushPersistence();
  await flushLibrary();
  await inkDb.delete();
});

async function linkedWorkspace() {
  const root = await addBoard();
  const source = await addBlockDocument(root.id, '解题笔记');
  const canvas = blockWorkspace(root.id).resources.find(({ kind }) => kind === 'canvas')!;
  const targetId = resolveCanvasTargetId(canvas)!;
  const bounds = { x: -10, y: 0.5, width: 300, height: 160 };
  const blockId = source.blockDoc!.blocks[0].id;
  const card = { ...createQuoteCard(blockId, canvas.id, bounds), targetId };
  const reverse = createCanvasEmbedBlock({ title: canvas.label, resourceId: canvas.id, bounds, targetId });
  await focusOrOpenDockResource(root.id, source.id);
  await changeBlockDocument(root.id, source.id, (data) => insertBlockAfter(upsertQuoteCard(data, card), blockId, reverse));
  await changeBlockDocument(root.id, source.id, (data) => updateBlock(data, blockId, { text: 'x^2', type: 'math' }));
  await flushLibrary();
  return { root, source, card, reverse };
}

it('persists edits, dock tabs and both link directions inside the one parent document on disk and on the sync wire', async () => {
  const { root, source, card, reverse } = await linkedWorkspace();
  const documents = await inkDb.documents.toArray();
  expect(documents).toHaveLength(1);
  expect(documents[0]).toMatchObject({ kind: 'board', id: root.id });
  const config = resolveStudyWorkspace(documents[0], documents);
  expect(listAllTabs(config.dockRoot)).toContainEqual(expect.objectContaining({ kind: 'blockdoc', resourceId: source.id }));
  const resource = config.resources.find(({ id }) => id === source.id)!;
  expect(resource.blockDoc).toEqual({
    blocks: [{ id: card.blockId, type: 'math', text: 'x^2' }, reverse],
    quoteCards: [card],
  });
  const ops = await inkDb.syncOps.where('[collection+entityId]').equals(['documents', root.id]).toArray();
  expect(ops).toHaveLength(1);
  const outgoing = await prepareOwnerRoomOperation({ serverUrl: 'https://sync.example.org' }, ops[0]);
  expect(outgoing.value).toMatchObject({ kind: 'board', workspace: { resources: expect.arrayContaining([resource]) } });
});

it('restores a package with links pointing to the copy and keeps further edits isolated', async () => {
  const { root, source, card } = await linkedWorkspace();
  const archive = await makeWorkspacePackage(await workspaceTransfer(root.id), new Map());
  const copy = await restoreWorkspacePackage(await readInkOSPackage(archive));
  const config = blockWorkspace(copy.id);
  const canvas = config.resources.find(({ kind }) => kind === 'canvas')!;
  const targetId = resolveCanvasTargetId(canvas);
  expect(targetId).not.toBe(card.targetId);
  const resource = config.resources.find(({ kind }) => kind === 'blockdoc')!;
  expect(resource.blockDoc!.quoteCards).toEqual([{ ...card, canvasResourceId: canvas.id, targetId }]);
  expect(resource.blockDoc!.blocks[1].canvasEmbed).toMatchObject({ resourceId: canvas.id, targetId, bounds: card.bounds });
  await changeBlockDocument(copy.id, resource.id, (data) => updateBlock(data, card.blockId, { text: 'x^3' }));
  expect(blockWorkspace(root.id).resources.find(({ id }) => id === source.id)!.blockDoc!.blocks[0].text).toBe('x^2');
  await removeWorkspaceResource(copy.id, resource.id);
  await expect(changeBlockDocument(copy.id, resource.id, (data) => data)).rejects.toThrow('块文档不可用');
});
