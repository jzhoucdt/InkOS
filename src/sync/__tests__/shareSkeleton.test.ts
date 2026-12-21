import { afterEach, describe, expect, it, vi } from 'vitest';
import { newDocument } from '../../store/library';
import type { ShareBootstrap, ShareSkeleton } from '../collabClient';
import { encodeStrokeForWire } from '../strokeCompactCodec';
import type { Stroke } from '../../types/ink';
import type { RemoteOperation } from '../syncClient';
import { fetchShareSkeletonBundle } from '../shareBundle';

const serverUrl = 'https://sync.example.test';
const token = 'skeleton-token';
const workspace = newDocument('board', 'Shared workspace', 'skeleton-workspace');
const bootstrap: ShareBootstrap = {
  share: { id: 'share-skeleton', workspaceId: workspace.id, permission: 'view', allowMathOcr: false,
    hasPassword: false, expiresAt: null, activeCount: 0 },
  cursor: 20, workspace, documents: [workspace], strokes: [], notes: [], clips: [], images: [],
  spatialLinks: [], blobHashes: [], participants: [],
};

async function chunk(text: string) {
  const bytes = new TextEncoder().encode(text);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.buffer as ArrayBuffer));
  const hash = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return { hash, bytes: bytes.buffer as ArrayBuffer, length: bytes.byteLength };
}

async function targetChunk(targetId: string, strokes: unknown[] = []) {
  return chunk(JSON.stringify({ targetId, strokes, notes: [], clips: [], images: [], docRefs: [], pageFrames: [] }));
}

function makeSkeleton(targets: Array<{ targetId: string; chunks: string[]; bytes: number; entityCount: number }>,
  meta: Awaited<ReturnType<typeof chunk>>, opChunks: string[] = [], opBytes = 0): ShareSkeleton {
  return {
    share: bootstrap.share, cursor: 10, workspace, documents: [workspace], participants: [], blobHashes: [],
    allowedResourceIds: null, initialTargetId: 'page-a', totalEntities: 0,
    bundle: { shareId: bootstrap.share.id, workspaceId: workspace.id, cursor: 20, encoding: 'identity', chunkBytes: 64 * 1024,
      targets, metaChunks: [meta.hash], metaBytes: meta.length, opChunks, opBytes, createdAt: 1 },
  };
}

describe('fetchShareSkeletonBundle', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('enters on the lightweight skeleton and hydrates the initial plus live-priority targets first', async () => {
    const meta = await chunk('{}');
    const sourceStroke = { id: 'ink-a', targetId: 'page-a', points: [{ x: 10.25, y: -2.5, pressure: 0.7,
      tiltX: 0, tiltY: 0, timestamp: 1 }] } as unknown as Stroke;
    const pages = await Promise.all(['page-a', 'page-b', 'page-c'].map((targetId) =>
      targetChunk(targetId, targetId === 'page-a' ? [encodeStrokeForWire(sourceStroke)] : [])));
    const patch: RemoteOperation = { action: 'patch', collection: 'strokes', cursor: 11, documentId: workspace.id,
      entityId: 'ink-a', opId: 'ocr-patch', timestamp: 30,
      value: { id: 'ink-a', targetId: 'page-a', updatedAt: 30, transcription: { text: 'ink' } } };
    const tail = await chunk(`${JSON.stringify(patch)}\n`);
    const skeleton = makeSkeleton(['page-b', 'page-a', 'page-c'].map((targetId) => {
      const part = pages[['page-a', 'page-b', 'page-c'].indexOf(targetId)];
      return { targetId, chunks: [part.hash], bytes: part.length, entityCount: targetId === 'page-a' ? 1 : 0 };
    }), meta, [tail.hash], tail.length);
    const content = new Map([[meta.hash, meta.bytes], [tail.hash, tail.bytes], ...pages.map((part) => [part.hash, part.bytes] as const)]);
    let releaseActive!: () => void;
    const activeGate = new Promise<void>((resolve) => { releaseActive = resolve; });
    const targetRequests: string[] = [];
    const snapshotLoaded = vi.fn();
    const receivedTargets: string[] = [];
    const receivedOperations: RemoteOperation[][] = [];
    const progress: number[] = [];
    let priority = 'page-c';
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname.endsWith('/skeleton')) return Response.json(skeleton);
      const hash = url.pathname.split('/').at(-1)!;
      const targetId = skeleton.bundle.targets.find((target) => target.chunks.includes(hash))?.targetId;
      if (targetId) {
        targetRequests.push(targetId);
        if (targetId === 'page-a') await activeGate;
      }
      const bytes = content.get(hash);
      if (!bytes) throw new Error(`Unknown chunk ${hash}`);
      return new Response(bytes);
    }));
    const loading = fetchShareSkeletonBundle(serverUrl, token, undefined, undefined, {
      onSnapshot: async () => { snapshotLoaded(); },
      onSkeleton: async () => undefined,
      onStage2Progress: ({ percent }) => progress.push(percent),
      onTarget: async ({ targetId, strokes }) => {
        receivedTargets.push(targetId);
        if (targetId === 'page-a') {
          expect(strokes[0]).toHaveProperty('points');
          expect(strokes[0]).not.toHaveProperty('compactPoints');
          expect((strokes[0].points as Array<{ x: number }>)[0].x).toBe(10.25);
        }
        if (targetId === 'page-a') priority = 'page-c';
      },
      onMeta: async () => undefined,
      onIncremental: async (operations) => { receivedOperations.push(operations); },
      getPriorityTarget: () => priority,
    });

    await vi.waitFor(() => expect(targetRequests).toContain('page-a'));
    expect(snapshotLoaded).toHaveBeenCalledOnce();
    expect(receivedTargets).toEqual([]);
    releaseActive();
    await expect(loading).resolves.toMatchObject({ cursor: 20, skeleton: true });
    expect(targetRequests).toEqual(['page-a', 'page-c', 'page-b']);
    expect(receivedTargets).toEqual(['page-a', 'page-c', 'page-b']);
    expect(receivedOperations).toEqual([[patch]]);
    expect(progress.at(-1)).toBe(100);
  });

  it('falls back to the existing bundle/bootstrap flow when the skeleton route is unavailable', async () => {
    const paths: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const path = new URL(input).pathname;
      paths.push(path);
      if (path.endsWith('/skeleton') || path.endsWith('/bundle')) return new Response(null, { status: 404 });
      if (path.endsWith('/bootstrap')) return Response.json(bootstrap);
      throw new Error(`Unexpected route ${path}`);
    }));
    const onSnapshot = vi.fn();
    await expect(fetchShareSkeletonBundle(serverUrl, token, undefined, undefined, {
      onSnapshot, onIncremental: vi.fn(),
    })).resolves.toMatchObject({ cursor: bootstrap.cursor, source: 'bootstrap', skeleton: false });
    expect(paths).toEqual([
      '/api/share/skeleton-token/skeleton', '/api/share/skeleton-token/bundle', '/api/share/skeleton-token/bootstrap',
    ]);
    expect(onSnapshot).toHaveBeenCalledOnce();
  });
});
