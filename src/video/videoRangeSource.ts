import { isTauri } from '@tauri-apps/api/core';
import { inkDb } from '../db/inkDb';
import {
  createBaiduStreamTicket, createWebDavStreamTicket, ExternalDriveError, getBaiduStatus, resolveIntegrationsConfig,
  type IntegrationsConfig,
} from '../sync/externalDriveClient';
import { createSyncClient, type SyncConfig } from '../sync/syncClient';
import { assertWorkspaceSyncAccount } from '../sync/workspaceSync';
import type { ExternalDriveSource } from '../types/ink';
import { sha256Bytes } from '../utils/folderDropImport';
import { randomUuid } from '../utils/randomUuid';
import { createDesktopDirectStream } from './desktopDirectStream';

const KEEP_ALIVE_MS = 8_000;
const BAIDU_STATUS_MAX_AGE_MS = 30_000;

interface StreamUrl {
  url: string;
  expiresAt?: number;
  renew?: () => Promise<StreamUrl>;
  forceRenew?: () => Promise<StreamUrl>;
}

interface StreamResolver {
  open(): Promise<StreamUrl>;
  forceRenew?(): Promise<StreamUrl>;
  dispose?(): void;
  checkDesktopRequired?(url: string): Promise<boolean>;
}

type ResolverFactory = (signal: AbortSignal) => StreamResolver;
type CacheScope = readonly (string | boolean | undefined)[];

function sameScope(a: CacheScope, b: CacheScope) {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function desktopRequiredError() {
  return new ExternalDriveError(403, 'DESKTOP_REQUIRED', '请在 素幅桌面端播放此百度网盘视频');
}

function isDesktopRequired(error: unknown): error is ExternalDriveError {
  return error instanceof ExternalDriveError && error.status === 403 && error.code === 'DESKTOP_REQUIRED';
}

function createStreamEntry(makeResolver: ResolverFactory, external: boolean, removeFromCache: () => void) {
  const controller = new AbortController();
  const { signal } = controller;
  const resolver = makeResolver(signal);
  const subscribers = new Set<{
    onUrl(url: string): void;
    onRenewalError?: (error: unknown) => void;
  }>();
  let stream: StreamUrl | undefined;
  let pending: Promise<void> | undefined;
  let forcedRenewal: Promise<void> | undefined;
  let renewalAt: number | undefined;
  let renewalTimer: ReturnType<typeof setTimeout> | undefined;
  let disposeTimer: ReturnType<typeof setTimeout> | undefined;
  let blocked: ExternalDriveError | undefined;
  let renewalFailureCount = 0;

  function detachNetworkListeners() {
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibilityChange);
    globalThis.removeEventListener?.('online', onOnline);
  }

  function renewIfDue() {
    if (subscribers.size && renewalAt !== undefined && Date.now() >= renewalAt) void renew();
  }

  function onVisibilityChange() {
    if (document.visibilityState === 'visible') renewIfDue();
  }

  function onOnline() { renewIfDue(); }

  function scheduleRenewal() {
    clearTimeout(renewalTimer);
    if (!subscribers.size || renewalAt === undefined) return;
    renewalTimer = setTimeout(renew, Math.max(100, renewalAt - Date.now()));
  }

  function begin(open: StreamResolver['open']) {
    const task = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return open();
    }).then((next) => {
      signal.throwIfAborted();
      if (blocked) throw blocked;
      stream = next;
      renewalFailureCount = 0;
      const now = Date.now();
      const ttl = (next.expiresAt ?? now) - now;
      renewalAt = next.renew && next.expiresAt !== undefined
        ? now + Math.max(100, ttl - Math.min(external ? Infinity : 300_000, ttl / 5)) : undefined;
      scheduleRenewal();
      for (const subscriber of subscribers) subscriber.onUrl(next.url);
    });
    pending = task;
    const finished = () => { if (pending === task) pending = undefined; };
    void task.then(finished, finished);
    return task;
  }

  function blockPlayback(error: ExternalDriveError) {
    if (blocked) return;
    blocked = error;
    stream = undefined;
    renewalAt = undefined;
    scheduleRenewal();
    for (const subscriber of subscribers) subscriber.onRenewalError?.(error);
  }

  async function renew() {
    if (!stream?.renew || pending) return;
    try {
      await begin(stream.renew);
    } catch (error) {
      if (signal.aborted || blocked) return;
      if (isDesktopRequired(error)) {
        blockPlayback(error);
        return;
      }
      const accessLost = error instanceof ExternalDriveError && [401, 403, 404].includes(error.status);
      if (external && accessLost) {
        renewalAt = undefined;
        for (const subscriber of subscribers) subscriber.onRenewalError?.(error);
        return;
      }
      // Keep the active decoder on its existing source while signing recovers.
      const delays = [2_000, 5_000, 15_000, 30_000];
      renewalAt = Date.now() + delays[Math.min(renewalFailureCount, delays.length - 1)];
      renewalFailureCount += 1;
      scheduleRenewal();
    }
  }

  function destroy() {
    clearTimeout(disposeTimer);
    clearTimeout(renewalTimer);
    detachNetworkListeners();
    removeFromCache();
    controller.abort();
    resolver.dispose?.();
  }

  return {
    attach(onUrl: (url: string) => void, onRenewalError: ((error: unknown) => void) | undefined, keepAlive: boolean) {
      clearTimeout(disposeTimer);
      let lastUrl: string | undefined;
      const subscriber = { onRenewalError, onUrl(url: string) {
        if (url === lastUrl) return;
        lastUrl = url;
        onUrl(url);
      } };
      subscribers.add(subscriber);
      if (subscribers.size === 1) {
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibilityChange);
        globalThis.addEventListener?.('online', onOnline);
      }
      let ready: Promise<void>;
      if (blocked) {
        ready = Promise.reject(blocked);
      } else if (stream && (stream.expiresAt === undefined || stream.expiresAt > Date.now())) {
        subscriber.onUrl(stream.url);
        if (!pending) scheduleRenewal();
        ready = Promise.resolve();
      } else {
        ready = pending ?? begin(stream?.renew ?? resolver.open);
      }
      return {
        ready,
        get expiresAt() { return stream?.expiresAt; },
        async forceRenew() {
          if (blocked) throw blocked;
          if (forcedRenewal) return forcedRenewal;
          const task = (async () => {
            if (pending) await pending;
            if (blocked) throw blocked;
            const current = stream;
            const force = current?.forceRenew ?? resolver.forceRenew ?? current?.renew ?? resolver.open;
            await begin(force);
          })();
          forcedRenewal = task;
          const clear = () => { if (forcedRenewal === task) forcedRenewal = undefined; };
          void task.then(clear, clear);
          return task;
        },
        async checkDesktopRequired(url: string) {
          if (blocked) return true;
          if (!subscribers.has(subscriber) || !await resolver.checkDesktopRequired?.(url)) return false;
          if (!subscribers.has(subscriber)) return false;
          blockPlayback(desktopRequiredError());
          return true;
        },
        dispose(immediate = false) {
          if (!subscribers.delete(subscriber) || subscribers.size) return;
          clearTimeout(renewalTimer);
          detachNetworkListeners();
          if (immediate || !keepAlive) destroy();
          else disposeTimer = setTimeout(destroy, KEEP_ALIVE_MS);
        },
      };
    },
  };
}

const streamCache = new Map<string, { scope: CacheScope; entry: ReturnType<typeof createStreamEntry> }>();

function cachedStream(key: string | undefined, scope: CacheScope, makeResolver: ResolverFactory, external: boolean) {
  if (!key) return createStreamEntry(makeResolver, external, () => undefined);
  const cached = streamCache.get(key);
  if (cached && sameScope(cached.scope, scope)) return cached.entry;
  const entry = createStreamEntry(makeResolver, external, () => {
    if (streamCache.get(key)?.entry === entry) streamCache.delete(key);
  });
  streamCache.set(key, { scope, entry });
  return entry;
}

/** The media element handles byte ranges. Playback URLs stay out of workspace state. */
export function createVideoRangeSource(
  sha256: string, sync: SyncConfig | undefined, onUrl: (url: string) => void, mimeType?: string, workspaceId?: string,
) {
  const key = workspaceId && sha256 ? `blob:${workspaceId}:${sha256}` : undefined;
  const scope = [sync?.serverUrl, sync?.authToken, sync?.accountId, sync?.shareHeaders?.['X-InkOS-Share-Token'],
    sync?.shareHeaders?.['X-InkOS-Share-Session'], mimeType];
  const entry = cachedStream(key, scope, (signal) => {
    let objectUrl: string | undefined;

    function useBlob(blob: Blob) {
      signal.throwIfAborted();
      const media = mimeType?.startsWith('video/') && !blob.type.startsWith('video/')
        ? blob.slice(0, blob.size, mimeType) : blob;
      objectUrl = URL.createObjectURL(media);
      return { url: objectUrl };
    }

    async function open() {
      if (!sha256) throw new Error('缺少视频文件');
      const workspace = workspaceId && !sync?.shareHeaders ? await inkDb.documents.get(workspaceId) : undefined;
      const cloudOnly = workspace?.syncState === 'cloud-only';
      const local = sync?.shareHeaders ? undefined : await inkDb.blobs.get(sha256);
      signal.throwIfAborted();
      if (local) {
        if (cloudOnly && workspaceId) {
          const { recordOnDemandCacheAccess } = await import('../sync/onDemandCache');
          await recordOnDemandCacheAccess(workspaceId, sha256, local.blob.size, 'video');
        }
        return useBlob(local.blob);
      }
      if (!sync) throw new Error('视频未缓存，请连接同步服务');
      if (!sync.shareHeaders) await assertWorkspaceSyncAccount(sync);
      signal.throwIfAborted();
      const client = createSyncClient(sync);
      if (cloudOnly && workspaceId) {
        const blob = await client.downloadBlob(sha256, undefined, { signal });
        if (await sha256Bytes(await blob.arrayBuffer()) !== sha256) throw new Error('视频 SHA-256 校验失败，请重新下载');
        signal.throwIfAborted();
        await inkDb.blobs.put({ sha256, blob });
        const { recordOnDemandCacheAccess, evictOnDemandCacheLru } = await import('../sync/onDemandCache');
        const { useInkStore } = await import('../store/useInkStore');
        await recordOnDemandCacheAccess(workspaceId, sha256, blob.size, 'video');
        const settings = useInkStore.getState().workspaceSettings;
        void evictOnDemandCacheLru({ maxBytes: settings.onDemandCacheMaxBytes, ttlDays: settings.onDemandCacheTtlDays,
          activeWorkspaceId: workspaceId }).catch(() => undefined);
        return useBlob(blob);
      }

      async function resolve(): Promise<StreamUrl | undefined> {
        const plan = await client.getBlobUrl(sha256, 'export', signal);
        signal.throwIfAborted();
        if (!plan?.supports_range) return;
        const url = new URL(plan.url);
        if (!['http:', 'https:'].includes(url.protocol)) throw new Error('视频地址无效');
        return { url: plan.url, expiresAt: plan.expires_at * 1000, renew };
      }

      async function renew() {
        const refreshed = await resolve();
        if (!refreshed) throw new Error('无法刷新视频地址');
        return refreshed;
      }

      // Older sync backends serve only authenticated, whole-blob downloads.
      return await resolve() ?? useBlob(await client.downloadBlob(sha256, undefined, { signal }));
    }

    return {
      open,
      dispose() { if (objectUrl) URL.revokeObjectURL(objectUrl); },
    };
  }, false);
  return entry.attach(onUrl, undefined, Boolean(key));
}

function integrationScope(config: IntegrationsConfig): CacheScope {
  return [config.serverUrl, config.authToken, config.accountId];
}

function freshIntegrationConfig(fallback: IntegrationsConfig): IntegrationsConfig {
  const live = resolveIntegrationsConfig();
  if (!live.serverUrl?.trim() && !live.authToken?.trim()) return fallback;
  return { ...fallback, ...live,
    serverUrl: live.serverUrl?.trim() ? live.serverUrl : fallback.serverUrl,
    authToken: live.authToken?.trim() ? live.authToken : undefined,
    accountId: live.accountId ?? fallback.accountId };
}

let baiduStatus: { scope: CacheScope; allowed: boolean; expiresAt: number } | undefined;

function rememberBaiduStatus(scope: CacheScope, allowed: boolean) {
  baiduStatus = { scope, allowed, expiresAt: Date.now() + BAIDU_STATUS_MAX_AGE_MS };
}

async function checkBaiduStatus(config: IntegrationsConfig, scope: CacheScope, signal: AbortSignal) {
  if (baiduStatus && baiduStatus.expiresAt > Date.now() && sameScope(baiduStatus.scope, scope)) {
    if (!baiduStatus.allowed) throw desktopRequiredError();
    return;
  }
  const status = await getBaiduStatus(freshIntegrationConfig(config), AbortSignal.any([signal, AbortSignal.timeout(5000)])).catch((error: unknown) => {
    signal.throwIfAborted();
    if (isDesktopRequired(error)) throw error;
    // Older servers may not have a separate Baidu status endpoint.
    return undefined;
  });
  signal.throwIfAborted();
  const allowed = status?.web_video_proxy_allowed;
  if (typeof allowed === 'boolean') rememberBaiduStatus(scope, allowed);
  if (allowed === false) throw desktopRequiredError();
}

async function probeBaiduPlayback(url: string, signal: AbortSignal) {
  try {
    // A media error hides the HTTP response. Inspect a single-byte range without reading successful bodies.
    const response = await fetch(url, {
      headers: { Range: 'bytes=0-0' },
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
    });
    if (response.status !== 403) {
      await response.body?.cancel();
      return false;
    }
    const data = await response.json() as { code?: string; detail?: { code?: string } } | null;
    return (data?.code ?? data?.detail?.code) === 'DESKTOP_REQUIRED';
  } catch {
    return false;
  }
}

export function createExternalVideoRangeSource(
  source: ExternalDriveSource, onUrl: (url: string) => void, onRenewalError?: (error: unknown) => void, docId?: string,
) {
  const config = resolveIntegrationsConfig();
  const desktop = isTauri();
  const baidu = source.provider === 'baidu';
  const account = integrationScope(config);
  const key = baidu ? `baidu:${source.fsId ?? ''}` : `webdav:${source.connectionId ?? ''}:${source.path}`;
  const entry = cachedStream(key, [...account, desktop], (signal) => {
    // A registration's identity survives renewals, and cannot collide with an older lease still closing in Rust.
    const direct = desktop ? createDesktopDirectStream(config, source, `${docId ?? key}:${randomUuid()}`, signal) : undefined;

    async function openTicket(): Promise<StreamUrl> {
      const fresh = freshIntegrationConfig(config);
      const freshScope = integrationScope(fresh);
      if (baidu && !desktop) await checkBaiduStatus(fresh, freshScope, signal);
      const requestedAt = Date.now();
      const ticket = await (baidu
        ? createBaiduStreamTicket(fresh, source.fsId!, signal)
        : createWebDavStreamTicket(fresh, source.connectionId!, source.path, signal)
      ).catch((error: unknown) => {
        if (baidu && !desktop && isDesktopRequired(error)) rememberBaiduStatus(freshScope, false);
        throw error;
      });
      signal.throwIfAborted();
      const url = new URL(ticket.stream_url);
      if (!['http:', 'https:'].includes(url.protocol) || !(ticket.expires_in > 0) || !Number.isFinite(ticket.expires_in)) {
        throw new Error('云盘视频票据无效');
      }
      return { url: ticket.stream_url, expiresAt: requestedAt + ticket.expires_in * 1000,
        renew: openTicket, forceRenew: openTicket };
    }

    return {
      async open() {
        if (baidu && !source.fsId) throw new Error('缺少百度网盘文件编号');
        if (!baidu && !source.connectionId) throw new Error('缺少 WebDAV 连接编号');
        if (direct) {
          try {
            return await direct.open();
          } catch (error) {
            if (baidu || signal.aborted) throw error;
          }
        }
        return openTicket();
      },
      dispose: direct?.dispose,
      async checkDesktopRequired(url) {
        if (desktop || !baidu || !await probeBaiduPlayback(url, signal)) return false;
        rememberBaiduStatus(account, false);
        return true;
      },
    };
  }, true);
  return entry.attach(onUrl, onRenewalError, true);
}
