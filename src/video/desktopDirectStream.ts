import { invoke } from '@tauri-apps/api/core';
import {
  ExternalDriveError, getBaiduDirectLink, getWebDavDirectLink, resolveIntegrationsConfig,
  type BaiduDirectLink, type IntegrationsConfig, type WebDavDirectLink,
} from '../sync/externalDriveClient';
import type { ExternalDriveSource } from '../types/ink';

interface RegisteredDirectStream {
  streamId: string;
  localUrl: string;
  expiresAt?: number;
}

function unregister(streamId: string) {
  void invoke('unregister_direct_stream', { streamId }).catch(() => undefined);
}

export function createDesktopDirectStream(
  config: IntegrationsConfig, source: ExternalDriveSource, docId: string, signal: AbortSignal,
) {
  const isBaidu = source.provider === 'baidu';
  const drive = isBaidu ? '百度网盘' : 'WebDAV';
  let streamId: string | undefined;

  async function fetchLink(forceRefresh = false) {
    const live = resolveIntegrationsConfig();
    const fresh = live.serverUrl?.trim() || live.authToken?.trim() ? {
      ...config, ...live,
      serverUrl: live.serverUrl?.trim() ? live.serverUrl : config.serverUrl,
      authToken: live.authToken?.trim() ? live.authToken : undefined,
      accountId: live.accountId ?? config.accountId,
    } : config;
    if (isBaidu && source.fsId) return getBaiduDirectLink(fresh, source.fsId, signal, { forceRefresh });
    if (!isBaidu && source.connectionId) return getWebDavDirectLink(fresh, source.connectionId, source.path, signal);
    throw new Error('缺少云盘视频编号');
  }

  async function open(options?: { forceRefresh?: boolean }) {
    const linkError = () => new ExternalDriveError(0, 'DESKTOP_DIRECT_LINK', `无法获取${drive}直连地址，请检查网盘授权和网络`);
    const registrationError = () => new ExternalDriveError(0, 'DESKTOP_DIRECT_STREAM', `桌面端无法启动${drive}直连，请更新素幅 后重试`);
    let link: BaiduDirectLink | WebDavDirectLink;
    try {
      link = await fetchLink(options?.forceRefresh);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ExternalDriveError) throw error;
      throw linkError();
    }
    signal.throwIfAborted();
    if (!link?.headers || !link.filename) throw linkError();
    const url = 'dlink' in link ? link.access_token_url || link.dlink : link.url;
    if (!url) throw linkError();
    const registered = await invoke<RegisteredDirectStream>('register_direct_stream', {
      request: {
        docId,
        url,
        headers: link.headers,
        filename: link.filename,
        size: link.size,
        contentType: link.content_type,
        expiresAt: link.expires_at,
      },
    }).catch(() => { signal.throwIfAborted(); throw registrationError(); });
    if (!registered?.streamId || !registered.localUrl) {
      if (registered?.streamId) unregister(registered.streamId);
      throw registrationError();
    }
    if (signal.aborted) {
      unregister(registered.streamId);
      signal.throwIfAborted();
    }
    streamId = registered.streamId;
    const expiresAt = Number(registered.expiresAt ?? link.expires_at);
    return {
      url: registered.localUrl,
      expiresAt: expiresAt > 0 && Number.isFinite(expiresAt) ? expiresAt * 1000 : undefined,
      renew: () => open(),
      forceRenew: () => open({ forceRefresh: true }),
    };
  }

  return {
    open,
    dispose() {
      if (streamId) unregister(streamId);
      streamId = undefined;
    },
  };
}
