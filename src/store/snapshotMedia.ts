import Dexie from 'dexie';
import { inkDb } from '../db/inkDb';
import type { CanvasImage, PdfClipCard, WorkspaceSnapshot, WorkspaceSnapshotPayload } from '../types/ink';
import { normalizePageFrame } from './pageFrames';

type SnapshotImage = PdfClipCard | CanvasImage;
const mediaPrefix = 'snapshot-media:';

function sha256Fallback(input: Uint8Array): string {
  const constants = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  const bitLength = input.length * 8;
  const paddedLength = Math.ceil((input.length + 9) / 64) * 64;
  const bytes = new Uint8Array(paddedLength);
  bytes.set(input);
  bytes[input.length] = 0x80;
  const view = new DataView(bytes.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000));
  view.setUint32(paddedLength - 4, bitLength >>> 0);
  const hash = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const words = new Uint32Array(64);
  const rotate = (value: number, count: number) => (value >>> count) | (value << (32 - count));
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index++) words[index] = view.getUint32(offset + index * 4);
    for (let index = 16; index < 64; index++) {
      const a = words[index - 15];
      const b = words[index - 2];
      const s0 = rotate(a, 7) ^ rotate(a, 18) ^ (a >>> 3);
      const s1 = rotate(b, 17) ^ rotate(b, 19) ^ (b >>> 10);
      words[index] = (words[index - 16] + s0 + words[index - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = hash;
    for (let index = 0; index < 64; index++) {
      const sum1 = rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25);
      const choice = (e & f) ^ (~e & g);
      const temp1 = (h + sum1 + choice + constants[index] + words[index]) >>> 0;
      const sum0 = rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (sum0 + majority) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    [a, b, c, d, e, f, g, h].forEach((value, index) => { hash[index] = (hash[index] + value) >>> 0; });
  }
  return hash.map((value) => value.toString(16).padStart(8, '0')).join('');
}

async function sha256(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  if (globalThis.crypto?.subtle) {
    try {
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    } catch {
      return sha256Fallback(bytes);
    }
  }
  return sha256Fallback(bytes);
}

async function mediaHashes(items: readonly SnapshotImage[], cache: boolean): Promise<Map<string, string>> {
  const inline = [...new Set(items.map(({ imageDataUrl }) => imageDataUrl).filter((url) => url.startsWith('data:image/')))];
  if (!inline.length) return new Map();
  const hashing = Promise.all(inline.map(async (url) => [url, await sha256(url)] as const));
  const hashes = await (Dexie.currentTransaction ? Dexie.waitFor(hashing) : hashing);
  if (cache) {
    const write = async () => {
      await Promise.all(hashes.map(async ([value, hash]) => {
        const key = mediaPrefix + hash;
        if (!(await inkDb.kv.where('key').equals(key).count())) await inkDb.kv.add({ key, value });
      }));
    };
    if (Dexie.currentTransaction) await write();
    else await inkDb.transaction('rw', inkDb.kv, write);
  }
  return new Map(hashes);
}

function stripMedia<T extends SnapshotImage>(items: readonly T[], hashes: ReadonlyMap<string, string>): T[] {
  return items.map((item) => {
    const hash = hashes.get(item.imageDataUrl);
    return hash ? { ...item, imageBlobHash: hash, imageDataUrl: '' } : item;
  });
}

export async function dehydrateSnapshotMedia<T extends SnapshotImage>(items: readonly T[], cache = true): Promise<T[]> {
  return stripMedia(items, await mediaHashes(items, cache));
}

function snapshotPageFrameReferences(payload: WorkspaceSnapshotPayload): Pick<WorkspaceSnapshotPayload, 'pageFramesByTarget'> {
  const groups = payload.pageFramesByTarget;
  return groups ? { pageFramesByTarget: Object.fromEntries(
    Object.entries(groups).map(([targetId, items]) => [targetId, items.map(normalizePageFrame)]),
  ) } : {};
}

export async function dehydrateSnapshotPayload(payload: WorkspaceSnapshotPayload): Promise<WorkspaceSnapshotPayload> {
  const hashes = await mediaHashes([...Object.values(payload.clipsByTarget).flat(), ...Object.values(payload.imagesByTarget).flat()], true);
  const stripGroup = <T extends SnapshotImage>(groups: Record<string, T[]>) => Object.fromEntries(
    Object.entries(groups).map(([targetId, items]) => [targetId, stripMedia(items, hashes)]),
  );
  return { ...payload, ...snapshotPageFrameReferences(payload),
    clipsByTarget: stripGroup(payload.clipsByTarget), imagesByTarget: stripGroup(payload.imagesByTarget) };
}

export async function rehydrateSnapshotMedia<T extends SnapshotImage>(items: readonly T[], table: 'clips' | 'images'): Promise<T[]> {
  return Promise.all(items.map(async (item) => {
    if (item.imageDataUrl) return item;
    const live = await inkDb[table].get(item.id);
    if (!item.imageBlobHash) return live?.imageDataUrl ? { ...item, imageDataUrl: live.imageDataUrl } : item;
    const cached = await inkDb.kv.get(mediaPrefix + item.imageBlobHash);
    // A live row can retain its ID after its pixels change. Prefer the captured bytes when available.
    const imageDataUrl = typeof cached?.value === 'string' && cached.value !== live?.imageDataUrl
      ? cached.value : live?.imageDataUrl ?? '';
    return { ...item, imageDataUrl };
  }));
}

export async function rehydrateSnapshotPayload(payload: WorkspaceSnapshotPayload): Promise<WorkspaceSnapshotPayload> {
  const [clipsByTarget, imagesByTarget] = await Promise.all([
    Promise.all(Object.entries(payload.clipsByTarget).map(async ([targetId, items]) => [targetId, await rehydrateSnapshotMedia(items, 'clips')] as const)),
    Promise.all(Object.entries(payload.imagesByTarget).map(async ([targetId, items]) => [targetId, await rehydrateSnapshotMedia(items, 'images')] as const)),
  ]);
  return { ...payload, ...snapshotPageFrameReferences(payload),
    clipsByTarget: Object.fromEntries(clipsByTarget), imagesByTarget: Object.fromEntries(imagesByTarget) };
}

export async function rehydrateWorkspaceSnapshot(snapshot: WorkspaceSnapshot): Promise<WorkspaceSnapshot> {
  return { ...snapshot, payload: await rehydrateSnapshotPayload(snapshot.payload) };
}

export async function collectSnapshotMediaGarbage(): Promise<void> {
  const keys = await inkDb.kv.where('key').startsWith(mediaPrefix).primaryKeys();
  if (!keys.length) return;
  const referenced = new Set<string>();
  const snapshotIds = await inkDb.workspaceSnapshots.toCollection().primaryKeys();
  for (const id of snapshotIds as string[]) {
    const snapshot = await inkDb.workspaceSnapshots.get(id);
    if (!snapshot || snapshot.cloudOnly) continue;
    for (const groups of [snapshot.payload.clipsByTarget, snapshot.payload.imagesByTarget]) {
      for (const items of Object.values(groups)) {
        for (const item of items) if (item.imageBlobHash) referenced.add(item.imageBlobHash);
      }
    }
  }
  const orphaned: string[] = [];
  for (const key of keys) {
    if (!referenced.has(key.slice(mediaPrefix.length))) orphaned.push(key);
  }
  if (orphaned.length) await inkDb.kv.bulkDelete(orphaned);
}
