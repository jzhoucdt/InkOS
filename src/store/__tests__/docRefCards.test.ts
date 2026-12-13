import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { emptySelection, transformSelection, translate } from '../../canvas/geometry';
import { validateSelection } from '../../canvas/clipboard';
import { inkDb } from '../../db/inkDb';
import { readDocumentContent } from '../../db/workspaceContent';
import { DOC_REF_SIZES, docRefPreviewHeight } from '../docRefCards';
import { newDocument } from '../library';
import { docRefLinkId } from '../spatialLinks';
import { useInkStore } from '../useInkStore';

const targetId = 'board:notes';
const state = useInkStore.getState;

function createCard() {
  useInkStore.setState({ documents: [newDocument('board', 'Notes', 'notes'), newDocument('pdf', 'Reference', 'source')] });
  expect(state().createDocRefCard(targetId, 'source', { x: 120, y: 80 })).toBe(true);
  return state().docRefsByTarget[targetId][0];
}

beforeEach(async () => { await inkDb.open(); });

afterEach(async () => {
  await state().flushPersistence();
  await inkDb.delete();
  useInkStore.setState(useInkStore.getInitialState(), true);
});

it('creates a layered document reference with a title snapshot and default crop preview', () => {
  const card = createCard();
  expect(card).toMatchObject({ targetId, docId: 'source', titleSnapshot: 'Reference', layerId: 'tool:images',
    x: 120, y: 80, ...DOC_REF_SIZES.M, preset: 'M', previewMode: 'crop' });
  expect(card.createdAt).toBe(card.updatedAt);
  expect(docRefPreviewHeight(card)).toBe(card.height - 28);
  expect(state().createDocRefCard(targetId, 'missing')).toBe(false);
  expect(state().createDocRefCard('doc:notes', 'source')).toBe(false);
});

it('applies size presets and clamps manual size and preview overrides', () => {
  const { id } = createCard();
  for (const preset of ['S', 'L', 'M'] as const) {
    expect(state().updateDocRefCard(targetId, id, { preset })).toBe(true);
    expect(state().docRefsByTarget[targetId][0]).toMatchObject({ ...DOC_REF_SIZES[preset], preset });
  }
  state().updateDocRefCard(targetId, id, { width: 24, height: 10, previewMode: 'fit', previewHeight: 1, rotation: 0.5 });
  const card = state().docRefsByTarget[targetId][0];
  expect(card).toMatchObject({ width: 160, height: 96, previewMode: 'fit', previewHeight: 8, rotation: 0.5 });
  expect(card.preset).toBeUndefined();
  expect(docRefPreviewHeight({ height: 96, previewHeight: 200 })).toBe(68);
  expect(validateSelection({ ...emptySelection, docRefs: [card] })?.docRefs).toEqual([card]);
});

it.each([
  [52, 52],
  [1, 8],
  [500, DOC_REF_SIZES.M.height - 28],
])('sets a requested preview height of %i to %i and preserves card geometry', (requestedHeight, expectedHeight) => {
  const { id } = createCard();
  expect(state().updateDocRefCard(targetId, id, { rotation: 0.5 })).toBe(true);
  const card = state().docRefsByTarget[targetId][0];

  expect(state().updateDocRefCard(targetId, id, { previewHeight: requestedHeight })).toBe(true);

  const updatedCard = state().docRefsByTarget[targetId][0];
  expect(updatedCard).toEqual({ ...card, previewHeight: expectedHeight, updatedAt: updatedCard.updatedAt });
  expect(docRefPreviewHeight({ ...card, previewHeight: requestedHeight })).toBe(updatedCard.previewHeight);
  expect(docRefPreviewHeight(updatedCard)).toBe(expectedHeight);
});

it('reconciles the document link on transform, duplicate, delete and undo', async () => {
  const card = createCard();
  const moved = transformSelection({ ...emptySelection, docRefs: [card] }, translate(40, 36));
  state().transformSelection(targetId, moved);
  expect(state().spatialLinks).toMatchObject([{
    id: docRefLinkId(card.id), from: { elementIds: [card.id], bbox: { minX: 160, minY: 116, maxX: 400, maxY: 260 } },
    to: { kind: 'document', docId: 'source', targetId: 'doc:source' },
  }]);
  const [duplicate] = state().duplicateSelection(targetId, moved);
  expect(state().spatialLinks).toHaveLength(2);
  state().deleteSelection(targetId, [card.id]);
  expect(state().spatialLinks.map(({ id }) => id)).toEqual([docRefLinkId(duplicate)]);
  state().undo(targetId);
  expect(state().docRefsByTarget[targetId].map(({ id }) => id)).toEqual([card.id, duplicate]);
  await state().flushPersistence();
  expect(await inkDb.docRefs.where('docId').equals('source').count()).toBe(2);
  expect(await inkDb.spatialLinks.get(docRefLinkId(card.id))).toMatchObject({ to: { targetId: 'doc:source' } });
  expect((await readDocumentContent('notes')).docRefs).toHaveLength(2);
  expect((await inkDb.syncOps.toArray()).some(({ collection, entityId }) => collection === 'docRefs' && entityId === card.id)).toBe(true);
  useInkStore.setState({ docRefsByTarget: {}, spatialLinks: [] });
  await state().hydrateWorkspace('notes', { force: true });
  expect(state().docRefsByTarget[targetId]).toHaveLength(2);
  expect(state().spatialLinks).toHaveLength(2);
});
