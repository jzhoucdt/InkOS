import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { inkDb } from '../../db/inkDb';
import type { DocRefCard } from '../../types/ink';
import { findGroup } from '../dockLayout';
import { flushLibrary, newDocument } from '../library';
import { openDocumentReference, readDocRefBacklinks } from '../spatialLinkNavigation';
import { useInkStore } from '../useInkStore';
import { resolveStudyWorkspace } from '../workspaceModel';

const source = newDocument('board', 'Notes', 'notes');
const destination = newDocument('board', 'Reading workspace', 'reading');
const pdf = { ...newDocument('pdf', 'Referenced.pdf', 'referenced'), parentWorkspaceId: destination.id };
const trashed = { ...newDocument('board', 'Trashed', 'trashed'), trashedAt: 10 };
const docs = [source, destination, pdf, trashed];

beforeEach(async () => {
  useInkStore.setState({ ...useInkStore.getInitialState(), documents: docs, activeTabId: source.id, openTabIds: [source.id] }, true);
  await inkDb.open();
  await inkDb.documents.bulkPut(docs);
});

afterEach(async () => {
  await flushLibrary();
  await useInkStore.getState().flushPersistence();
  await inkDb.delete();
  useInkStore.setState(useInkStore.getInitialState(), true);
});

it('finds backlinks to a document in persisted cards from an unopened workspace', async () => {
  const card: DocRefCard = {
    id: 'ref', docId: pdf.id, targetId: `board:${destination.id}`, titleSnapshot: pdf.title,
    x: 0, y: 0, width: 160, height: 96, createdAt: 1, updatedAt: 1,
  };
  await inkDb.docRefs.bulkPut([card, { ...card, id: 'trashed-ref', targetId: `board:${trashed.id}` }]);

  expect(await readDocRefBacklinks(pdf.id)).toEqual([expect.objectContaining({
    link: expect.objectContaining({ workspaceId: destination.id }),
    localAnchor: expect.objectContaining({ kind: 'document', targetId: `doc:${pdf.id}` }),
    remoteAnchor: expect.objectContaining({ targetId: card.targetId, elementIds: [card.id] }),
  })]);
  expect(await readDocRefBacklinks(source.id)).toEqual([]);
});

it('opens a referenced child document inside its workspace and keeps its reading position', async () => {
  expect(await openDocumentReference(pdf.id, source.id)).toBe(true);
  const state = useInkStore.getState();
  expect(state.activeTabId).toBe(destination.id);
  const workspace = state.documents.find(({ id }) => id === destination.id)!;
  const config = resolveStudyWorkspace(workspace, state.documents);
  const group = findGroup(config.dockRoot, config.activeGroupId);
  expect(group?.tabs.find(({ id }) => id === group.activeTabId)).toMatchObject({ docId: pdf.id, kind: 'pdf' });
  expect(state.documents.find(({ id }) => id === pdf.id)?.readingState).toEqual(pdf.readingState);
  expect(await openDocumentReference(trashed.id, destination.id)).toBe(false);
});
