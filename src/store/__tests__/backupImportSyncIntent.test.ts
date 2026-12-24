import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { newDocument, restoreWorkspacePackage } from '../library';
import { defaultWorkspaceSettings } from '../libraryState';
import { useInkStore } from '../useInkStore';
import { accountOwnerScope } from '../../sync/accountOwnerScope';
import type { InkOSBackup } from '../../export/backupFormat';

const session = {
  ...defaultWorkspaceSettings,
  syncMode: 'cloud' as const,
  defaultSyncMode: 'local' as const,
  syncEnabled: true,
  serverUrl: 'https://cloud.a.test',
  authToken: 'tok-1',
  accountId: 'user-1',
};

function makeBackup(title: string): InkOSBackup {
  const doc = newDocument('board', title, 'backup-doc');
  return {
    version: 2,
    exportedAt: 1,
    document: doc,
    childDocs: [],
    spatialLinks: [],
    content: { strokes: [], notes: [], images: [], clips: [], docRefs: [], pageFrames: [] },
    sources: [],
  } as unknown as InkOSBackup;
}

beforeEach(async () => {
  await inkDb.open();
  useInkStore.setState(useInkStore.getInitialState(), true);
  useInkStore.setState({ workspaceSettings: { ...session }, hydrated: true });
});

afterEach(async () => {
  await useInkStore.getState().flushPersistence();
  await inkDb.delete();
});

it('defaults .inkos import to syncing under the active scoped account even when defaultSyncMode is local', async () => {
  const expectedOwner = accountOwnerScope(session.serverUrl, session.accountId);
  const restored = await restoreWorkspacePackage(makeBackup('Imported Cloud'));
  const stored = await inkDb.documents.get(restored.id);
  expect(stored?.syncState).not.toBe('local-only');
  expect(stored?.ownerAccountId).toBe(expectedOwner);
  const ops = await inkDb.syncOps.where('documentId').equals(restored.id).toArray();
  expect(ops.length).toBeGreaterThan(0);
  expect(ops.every((op) => op.ownerAccountId === expectedOwner)).toBe(true);
});

it('keeps .inkos import local-only when syncIntent is explicitly local', async () => {
  const restored = await restoreWorkspacePackage(makeBackup('Imported Local'), { syncIntent: 'local' });
  const stored = await inkDb.documents.get(restored.id);
  expect(stored?.syncState).toBe('local-only');
  expect(stored?.ownerAccountId).toBeUndefined();
});
