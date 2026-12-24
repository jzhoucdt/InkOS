import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb, openGuestInkDb } from '../../db/inkDb';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import * as hashing from '../../utils/sha256';
import { createOfflineDetachSafetySnapshot, ensurePreCloudMergeSafetySnapshot, getLocalSafetySnapshot,
  listLocalSafetySnapshots, restoreLocalSafetySnapshot, verifyPreCloudMergeSafetySnapshot } from '../localSafetySnapshot';

const config = { serverUrl: 'https://sync.example.test', accountId: 'safety-test-account' };
const indexKey = 'local-safety-snapshots:index';
const snapshotPrefix = 'local-safety-snapshots:record:';

describe('pre-cloud local safety snapshots', () => {
  beforeEach(async () => { await inkDb.open(); });
  afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); await inkDb.delete(); });

  it('persists, reads back, verifies and restores a self-contained local workspace checkpoint', async () => {
    const doc = newDocument('board', 'Local work', 'local-workspace');
    const blob = new Blob(['offline source'], { type: 'application/pdf' });
    await inkDb.documents.put(doc);
    await inkDb.blobs.put({ sha256: 'a'.repeat(64), blob });

    const checkpoint = await ensurePreCloudMergeSafetySnapshot(config);
    expect(checkpoint).toMatchObject({ workspaceCount: 1, records: { documents: [doc] } });
    expect((checkpoint?.records.blobs?.[0] as { blob: Blob } | undefined)?.blob.size).toBe(blob.size);
    expect(await getLocalSafetySnapshot(checkpoint!.id)).toMatchObject({ id: checkpoint!.id, checksum: checkpoint!.checksum });
    expect(await listLocalSafetySnapshots()).toHaveLength(1);

    await inkDb.documents.clear();
    await inkDb.blobs.clear();
    await restoreLocalSafetySnapshot(checkpoint!.id);
    expect(await inkDb.documents.get(doc.id)).toEqual(doc);
    expect((await inkDb.blobs.get('a'.repeat(64)))?.blob.size).toBe(blob.size);
  });

  it('is idempotent for an account/server transition and refuses a checkpoint that cannot be read back', async () => {
    const doc = newDocument('board', 'Local work', 'local-workspace');
    await inkDb.documents.put(doc);
    const first = await ensurePreCloudMergeSafetySnapshot(config);
    const second = await ensurePreCloudMergeSafetySnapshot(config);
    expect(second?.id).toBe(first?.id);
    expect(await listLocalSafetySnapshots()).toHaveLength(1);

    await inkDb.kv.delete(`${snapshotPrefix}${first!.id}`);
    await expect(ensurePreCloudMergeSafetySnapshot(config)).rejects.toThrow(/failed verification/);
  });

  it('allows an empty in-memory boot without IndexedDB and fails closed if local work is present', async () => {
    vi.stubGlobal('indexedDB', undefined);
    useInkStore.setState({ documents: [] });
    await expect(ensurePreCloudMergeSafetySnapshot(config)).resolves.toBeUndefined();
    useInkStore.setState({ documents: [newDocument('board', 'Uncheckpointed', 'uncheckpointed')] });
    await expect(ensurePreCloudMergeSafetySnapshot(config)).rejects.toThrow(/IndexedDB is unavailable/);
  });

  it('reads only the index and skips the records checksum after verifying a transition', async () => {
    await inkDb.documents.put(newDocument('board', 'Local work', 'local-workspace'));
    const get = vi.spyOn(inkDb.kv, 'get');
    const hash = vi.spyOn(hashing, 'sha256Text');
    await expect(verifyPreCloudMergeSafetySnapshot(config)).resolves.toBeUndefined();
    expect(get).toHaveBeenCalledWith(expect.stringMatching(/^local-safety-snapshots:record:/));
    expect(hash.mock.calls.filter(([input]) => input.startsWith('1\n'))).toHaveLength(2);

    get.mockClear();
    hash.mockClear();
    await verifyPreCloudMergeSafetySnapshot(config);
    await verifyPreCloudMergeSafetySnapshot(config);
    expect(get.mock.calls).toEqual([[indexKey], [indexKey]]);
    expect(hash.mock.calls).toEqual([
      [`${config.serverUrl}\n${config.accountId}`],
      [`${config.serverUrl}\n${config.accountId}`],
    ]);
  });

  it('fully re-verifies replacements that change the indexed id or timestamp', async () => {
    await inkDb.documents.put(newDocument('board', 'Local work', 'local-workspace'));
    const checkpoint = (await ensurePreCloudMergeSafetySnapshot(config))!;
    const get = vi.spyOn(inkDb.kv, 'get');
    const hash = vi.spyOn(hashing, 'sha256Text');
    for (const [id, createdAt] of [
      [checkpoint.id, checkpoint.createdAt + 1],
      [crypto.randomUUID(), checkpoint.createdAt + 1],
    ] as const) {
      const replacement = { ...checkpoint, id, createdAt };
      const snapshotKey = `${snapshotPrefix}${id}`;
      await inkDb.kv.put({ key: snapshotKey, value: replacement });
      await inkDb.kv.put({ key: indexKey, value: [{ id, createdAt, transitionKey: checkpoint.transitionKey }] });
      get.mockClear();
      hash.mockClear();
      await verifyPreCloudMergeSafetySnapshot(config);
      expect(get.mock.calls).toEqual([[indexKey], [snapshotKey]]);
      expect(hash.mock.calls.filter(([input]) => input.startsWith('1\n'))).toHaveLength(1);

      get.mockClear();
      await verifyPreCloudMergeSafetySnapshot(config);
      expect(get.mock.calls).toEqual([[indexKey]]);
    }
  });

  it('re-verifies the checkpoint after restoring and after reopening IndexedDB', async () => {
    await inkDb.documents.put(newDocument('board', 'Local work', 'local-workspace'));
    const checkpoint = (await ensurePreCloudMergeSafetySnapshot(config))!;
    const snapshotKey = `${snapshotPrefix}${checkpoint.id}`;
    await restoreLocalSafetySnapshot(checkpoint.id);
    const get = vi.spyOn(inkDb.kv, 'get');
    await verifyPreCloudMergeSafetySnapshot(config);
    expect(get.mock.calls).toEqual([[indexKey], [snapshotKey]]);

    inkDb.close();
    await inkDb.open();
    await inkDb.kv.put({ key: snapshotKey, value: { ...checkpoint, checksum: 'invalid' } });
    await expect(verifyPreCloudMergeSafetySnapshot(config)).rejects.toThrow(/failed verification/);
  });

  it('does not reuse verified entries when switching database instances', async () => {
    await inkDb.documents.put(newDocument('board', 'Local work', 'local-workspace'));
    await ensurePreCloudMergeSafetySnapshot(config);
    const index = (await inkDb.kv.get(indexKey))!;
    const guest = openGuestInkDb();
    try {
      guest.activate();
      await inkDb.kv.put(index);
      await expect(verifyPreCloudMergeSafetySnapshot(config)).rejects.toThrow(/failed verification/);
    } finally {
      await guest.dispose();
    }
  });

  it('creates fresh verified detach snapshots and replaces a pruned transition checkpoint', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    await inkDb.documents.put(newDocument('board', 'Local work', 'local-workspace'));
    const original = (await ensurePreCloudMergeSafetySnapshot(config))!;
    const hash = vi.spyOn(hashing, 'sha256Text');
    const detachments = new Set<string>();
    for (let index = 0; index < 3; index++) {
      now++;
      const doc = newDocument('board', `Detach ${index}`, `detach-${index}`);
      await inkDb.documents.put(doc);
      hash.mockClear();
      const snapshot = (await createOfflineDetachSafetySnapshot(config))!;
      expect(snapshot.transitionKey).toMatch(/^offline-detach:/);
      expect(snapshot.records.documents).toContainEqual(doc);
      expect(hash).toHaveBeenCalledTimes(2);
      detachments.add(snapshot.id);
    }
    expect(detachments.size).toBe(3);
    expect(await getLocalSafetySnapshot(original.id)).toBeUndefined();
    expect(await listLocalSafetySnapshots()).toHaveLength(3);

    now++;
    const get = vi.spyOn(inkDb.kv, 'get');
    await verifyPreCloudMergeSafetySnapshot(config);
    const replacement = (await listLocalSafetySnapshots()).find((snapshot) => snapshot.transitionKey === original.transitionKey);
    expect(replacement?.id).toBeDefined();
    expect(replacement?.id).not.toBe(original.id);
    get.mockClear();
    await verifyPreCloudMergeSafetySnapshot(config);
    expect(get.mock.calls).toEqual([[indexKey]]);
  });

});
