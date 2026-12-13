import { inkDb } from '../db/inkDb';
import { createSyncClient, type SyncConfig } from '../sync/syncClient';
import { assertWorkspaceSyncAccount } from '../sync/workspaceSync';

/**
 * The media element makes its own byte-range requests. Keep account credentials on
 * the signing endpoint and never put temporary playback URLs in workspace state.
 */
export function createVideoRangeSource(
  sha256: string, sync: SyncConfig | undefined, onUrl: (url: string) => void, mimeType?: string,
) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let objectUrl: string | undefined;
  let currentUrl: string | undefined;
  let expiresAt: number | undefined;

  function useBlob(blob: Blob) {
    signal.throwIfAborted();
    const media = mimeType?.startsWith('video/') && !blob.type.startsWith('video/')
      ? blob.slice(0, blob.size, mimeType) : blob;
    objectUrl = URL.createObjectURL(media);
    onUrl(objectUrl);
  }

  async function open() {
    if (!sha256) throw new Error('缺少视频文件');
    const local = sync?.shareHeaders ? undefined : await inkDb.blobs.get(sha256);
    signal.throwIfAborted();
    if (local) return useBlob(local.blob);
    if (!sync) throw new Error('视频未缓存，请连接同步服务');
    if (!sync.shareHeaders) await assertWorkspaceSyncAccount(sync);
    signal.throwIfAborted();
    const client = createSyncClient(sync);

    async function resolve() {
      const plan = await client.getBlobUrl(sha256, 'export', signal);
      signal.throwIfAborted();
      if (!plan?.supports_range) return false;
      const url = new URL(plan.url);
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('视频地址无效');
      expiresAt = plan.expires_at * 1000;
      const ttl = expiresAt - Date.now();
      timer = setTimeout(renew, Math.max(100, ttl - Math.min(300_000, ttl / 5)));
      if (currentUrl !== plan.url) {
        currentUrl = plan.url;
        onUrl(plan.url);
      }
      return true;
    }

    async function renew() {
      // A transient signing failure must leave the currently playing source intact.
      const refreshed = await resolve().catch(() => false);
      if (refreshed || signal.aborted) return;
      const remaining = (expiresAt ?? 0) - Date.now();
      timer = setTimeout(renew, remaining > 0 ? Math.max(1000, Math.min(30_000, remaining / 2)) : 30_000);
    }

    if (!await resolve()) {
      // Older sync backends serve only authenticated, whole-blob downloads.
      useBlob(await client.downloadBlob(sha256, undefined, { signal }));
    }
  }

  return {
    ready: open(),
    get expiresAt() { return expiresAt; },
    dispose() {
      controller.abort();
      clearTimeout(timer);
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = undefined;
    },
  };
}
