import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { ensurePreCloudMergeSafetySnapshot, getLocalSafetySnapshot, listLocalSafetySnapshots,
  restoreLocalSafetySnapshot } from '../localSafetySnapshot';

const config = { serverUrl: 'https://sync.example.test', accountId: 'safety-test-account' };

describe('pre-cloud local safety snapshots', () => {
  beforeEach(async () => { await inkDb.open(); });
  afterEach(async () => { vi.unstubAllGlobals(); await inkDb.delete(); });

  it('persists, reads back, verifies and restores a self-contained local workspace checkpoint', async () => {
    const doc = newDocument('board', 'Local work', 'local-workspace');
    const blob = new Blob(['offline source'], { type: 'application/pdf' });
    await inkDb.documents.put(doc);
    await inkDb.blobs.put({ sha256: 'a'.repeat(64), blob });

    const checkpoint = await ensurePreCloudMergeSafetySnapshot(config);
    expect(checkpoint).toMatchObject({ workspaceCount: 1, records: { documents: [doc] } });
    expect((checkpoint?.records.blobs?.[0] as { blob: Blob }).blob.size).toBe(blob.size);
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

    await inkDb.kv.delete(`local-safety-snapshots:record:${first!.id}`);
    await expect(ensurePreCloudMergeSafetySnapshot(config)).rejects.toThrow(/failed verification/);
  });

  it('allows an empty in-memory boot without IndexedDB and fails closed if local work is present', async () => {
    vi.stubGlobal('indexedDB', undefined);
    useInkStore.setState({ documents: [] });
    await expect(ensurePreCloudMergeSafetySnapshot(config)).resolves.toBeUndefined();
    useInkStore.setState({ documents: [newDocument('board', 'Uncheckpointed', 'uncheckpointed')] });
    await expect(ensurePreCloudMergeSafetySnapshot(config)).rejects.toThrow(/IndexedDB is unavailable/);
  });

});
