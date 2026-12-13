import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { emptySelection, transformSelection, translate } from '../../canvas/geometry';
import { inkDb } from '../../db/inkDb';
import { readDocumentContent } from '../../db/workspaceContent';
import type { CanvasPageFrame } from '../../types/ink';
import { newDocument } from '../library';
import { normalizePageFrame } from '../pageFrames';
import { useInkStore } from '../useInkStore';

const targetId = 'board:notes';
const state = useInkStore.getState;
const pageFrame: CanvasPageFrame = {
  id: 'page-frame', targetId, layerId: 'tool:images', docId: 'source', page: 3,
  x: 10, y: 20, w: 300, h: 400, rotation: 0.5, z: 4, createdAt: 1,
};

beforeEach(async () => {
  await inkDb.open();
  useInkStore.setState({ documents: [newDocument('board', 'Notes', 'notes'), newDocument('pdf', 'Source', 'source')] });
});

afterEach(async () => {
  await state().flushPersistence();
  await inkDb.delete();
  useInkStore.setState(useInkStore.getInitialState(), true);
});

it('normalizes invalid geometry and source page numbers to finite defaults', () => {
  const invalid = { ...pageFrame, x: Infinity, y: NaN, w: 0, h: Infinity, rotation: NaN, z: -Infinity, page: 1.25 };
  expect(normalizePageFrame(invalid)).toEqual({ ...pageFrame, x: 0, y: 0, w: 612, h: 792, rotation: 0, z: 0, page: 1 });
  expect(normalizePageFrame(pageFrame)).toEqual(pageFrame);
});

it('duplicates a translated selection and round-trips mutations through undo and redo', () => {
  expect(state().addPageFrame(pageFrame)).toBe(true);
  const moved = { ...pageFrame, x: 30, w: 600, rotation: 0.75 };
  state().transformSelection(targetId, { ...emptySelection, pageFrames: [{ ...moved, z: 99 }] });
  expect(state().pageFramesByTarget[targetId]).toEqual([moved]);
  state().undo(targetId);
  expect(state().pageFramesByTarget[targetId]).toEqual([pageFrame]);
  state().redo(targetId);
  expect(state().pageFramesByTarget[targetId]).toEqual([moved]);

  const selection = transformSelection({ ...emptySelection, pageFrames: [moved] }, translate(18, 18));
  const [duplicateId] = state().duplicateSelection(targetId, selection);
  expect(duplicateId).toBeTruthy();
  expect(duplicateId).not.toBe(moved.id);
  const duplicate = { ...moved, x: 48, y: 38, id: duplicateId, createdAt: expect.any(Number) };
  expect(state().pageFramesByTarget[targetId]).toEqual([moved, duplicate]);

  state().deleteSelection(targetId, [moved.id]);
  expect(state().pageFramesByTarget[targetId]).toEqual([duplicate]);
  state().undo(targetId);
  expect(state().pageFramesByTarget[targetId]).toEqual([moved, duplicate]);
  state().redo(targetId);
  expect(state().pageFramesByTarget[targetId]).toEqual([duplicate]);
  expect(state().spatialLinks).toEqual([]);
});

it('persists the PDF reference, queues sync and hydrates it with the canvas target', async () => {
  const withPixels = { ...pageFrame, imageDataUrl: 'data:image/png;base64,AA==' };
  expect(state().addPageFrame(withPixels)).toBe(true);
  await state().flushPersistence();
  expect((await readDocumentContent('notes')).pageFrames).toEqual([pageFrame]);
  expect(await inkDb.pageFrames.get(pageFrame.id)).toEqual(pageFrame);
  const operations = await inkDb.syncOps.where('[collection+entityId]').equals(['pageFrames', pageFrame.id]).toArray();
  expect(operations).toMatchObject([{ action: 'put', documentId: 'notes', value: pageFrame }]);
  expect(operations[0].value).toEqual(pageFrame);
  useInkStore.setState({ pageFramesByTarget: {} });
  await state().hydrateWorkspace('notes', { force: true });
  expect(state().pageFramesByTarget).toEqual({ [targetId]: [pageFrame] });
});

it('imports multiple page frames in one undo and redo batch and queues their PDF references for sync', async () => {
  expect(state().addPageFrame(pageFrame)).toBe(true);
  const first = { ...pageFrame, id: 'import-1', page: 1, x: 0, createdAt: 2 };
  const second = { ...pageFrame, id: 'import-2', page: 2, createdAt: 3 };
  const withPixels = { ...first, x: NaN, imageDataUrl: 'data:image/png;base64,AA==' };

  expect(state().addPageFramesBatch(targetId, [withPixels, second])).toBe(true);
  expect(state().pageFramesByTarget[targetId]).toEqual([pageFrame, first, second]);
  expect(state().undoByTarget[targetId]).toHaveLength(2);
  expect(state().undoByTarget[targetId].at(-1)).toEqual([{
    collection: 'pageFramesByTarget', removed: [], inserted: [{ entity: first, index: 1 }, { entity: second, index: 2 }],
  }]);
  await state().flushPersistence();
  expect(await inkDb.pageFrames.bulkGet([first.id, second.id])).toEqual([first, second]);

  state().undo(targetId);
  expect(state().pageFramesByTarget[targetId]).toEqual([pageFrame]);
  await state().flushPersistence();
  expect(await inkDb.pageFrames.bulkGet([first.id, second.id])).toEqual([undefined, undefined]);

  state().redo(targetId);
  expect(state().pageFramesByTarget[targetId]).toEqual([pageFrame, first, second]);
  await state().flushPersistence();
  expect(await inkDb.pageFrames.bulkGet([first.id, second.id])).toEqual([first, second]);
  for (const frame of [first, second]) {
    const operations = await inkDb.syncOps.where('[collection+entityId]').equals(['pageFrames', frame.id]).toArray();
    expect(operations).toMatchObject([{ action: 'put', documentId: 'notes' }]);
    expect(operations[0].value).toEqual(frame);
  }
});

it('leaves page frames and history intact when a batch repeats an ID or includes a locked layer', () => {
  expect(state().addPageFrame(pageFrame)).toBe(true);
  const first = { ...pageFrame, id: 'import-1' };
  const locked = { ...pageFrame, id: 'import-2', layerId: 'base' } as const;
  expect(state().addPageFramesBatch(targetId, [first, pageFrame])).toBe(false);
  expect(state().addPageFramesBatch(targetId, [first, first])).toBe(false);
  expect(state().addPageFramesBatch(targetId, [first, locked])).toBe(false);
  expect(state().pageFramesByTarget[targetId]).toEqual([pageFrame]);
  expect(state().undoByTarget[targetId]).toHaveLength(1);
});
