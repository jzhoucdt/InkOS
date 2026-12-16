import type { InkOSDB } from '../db/inkDb';
import { useCollabStore, type BlobSource } from '../store/collabStore';
import type { CollabRoomClient } from './collabClient';

interface RoomCacheOptions {
  db: InkOSDB;
  workspaceId: string;
  listAllowedBlobHashes: () => Promise<Set<string>>;
}

interface RoomCache extends RoomCacheOptions {
  signal: AbortSignal;
  serverHashes: Set<string>;
  stop: () => void;
}

let activeRoom: RoomCache | undefined;

export function bindRoomBlobCache(client: CollabRoomClient, options: RoomCacheOptions): () => void {
  activeRoom?.stop();
  const lifetime = new AbortController();
  const unsubscribe = client.on('welcome', ({ blobHashes }) => {
    room.serverHashes = new Set(blobHashes);
  });
  const room: RoomCache = {
    ...options, signal: lifetime.signal, serverHashes: new Set(),
    stop() {
      if (activeRoom !== room) return;
      activeRoom = undefined;
      lifetime.abort();
      unsubscribe();
    },
  };
  activeRoom = room;
  return room.stop;
}

export function confirmRoomBlobHashes(workspaceId: string, hashes: Iterable<string>): void {
  if (activeRoom?.workspaceId !== workspaceId) return;
  for (const hash of hashes) activeRoom.serverHashes.add(hash);
}

export async function getRoomBlobCache(sha256: string, documentId: string, workspaceId?: string) {
  const room = activeRoom;
  if (!room || !/^[a-f0-9]{64}$/.test(sha256)) return;
  if (workspaceId && room.workspaceId !== workspaceId) return;
  const { db, signal } = room;
  const allowed = async () => !signal.aborted && (room.serverHashes.has(sha256) || (await room.listAllowedBlobHashes()).has(sha256));
  if (!workspaceId && room.workspaceId !== documentId && !await allowed()) return;
  return {
    db, signal,
    async read() {
      if (!await allowed() || signal.aborted) return;
      const source = await db.blobs.get(sha256);
      return signal.aborted ? undefined : source?.blob;
    },
    async write(blob: Blob) {
      if (!await allowed() || signal.aborted) return;
      await db.blobs.put({ sha256, blob });
    },
    markSource(channel: BlobSource['channel'], name: string) {
      if (!signal.aborted) useCollabStore.getState().setLastBlobSource({ channel, name, sha256 });
    },
  };
}
