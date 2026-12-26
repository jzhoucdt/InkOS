export type InkOsLink =
  | { kind: 'share'; token: string; serverUrl?: string }
  | { kind: 'workspace'; workspaceId: string; serverUrl?: string; resourceId?: string };

/** Parse only InkOS workspace and share routes, including protocol wrappers. */
export function parseInkOsLink(input: string): InkOsLink | null {
  let value = input.trim();
  for (let depth = 0; depth < 5; depth += 1) {
    try {
      const relative = value.startsWith('/') && !value.startsWith('//');
      const url = new URL(value, relative ? 'https://inkos.invalid' : undefined);
      if (url.username || url.password) return null;
      if (url.protocol === 'inkos:' && url.hostname === 'open') {
        const target = url.searchParams.get('url');
        if (!target) return null;
        value = target;
        continue;
      }
      const native = url.protocol === 'inkos:';
      if (!native && url.protocol !== 'https:' && url.protocol !== 'http:') return null;
      const path = native ? `/${url.hostname}${url.pathname}` : url.pathname;
      const match = /^\/(s|w)\/([^/]+)\/?$/.exec(path);
      if (!match) return null;
      const id = decodeURIComponent(match[2]);
      if (!id.trim() || /[\u0000-\u001f\u007f]/.test(id)) return null;
      const server = !native && !relative ? { serverUrl: url.origin } : {};
      const resource = match[1] === 'w'
        ? url.searchParams.get('resourceId') ?? url.searchParams.get('resource') ?? url.searchParams.get('docId')
        : null;
      if (resource !== null && (!resource.trim() || /[\u0000-\u001f\u007f]/.test(resource))) return null;
      return match[1] === 's' ? { kind: 'share', token: id, ...server }
        : { kind: 'workspace', workspaceId: id, ...server, ...(resource ? { resourceId: resource } : {}) };
    } catch {
      return null;
    }
  }
  return null;
}

export const DESKTOP_DOWNLOAD_URL = 'https://github.com/jzhoucdt/folven-canvas/releases';
export const DEEP_LINK_FALLBACK_TIMEOUT_MS = 1500;

export function buildDesktopDeepLinkUrl(targetUrl: string): string {
  return `inkos://open?url=${encodeURIComponent(targetUrl)}`;
}

export interface DesktopDeepLinkFallbackInfo {
  deepLinkUrl: string;
  targetUrl: string;
  downloadUrl: string;
}

export interface LaunchDesktopDeepLinkOptions {
  targetUrl: string;
  timeoutMs?: number;
  navigate?: (deepLinkUrl: string) => void;
  onFallback?: (info: DesktopDeepLinkFallbackInfo) => void;
}

/**
 * Launches the desktop app via `inkos://open?url=...` and triggers `onFallback`
 * if the browser window does not blur or hide within `timeoutMs`.
 */
export function launchDesktopDeepLink({
  targetUrl,
  timeoutMs = DEEP_LINK_FALLBACK_TIMEOUT_MS,
  navigate = (url) => { window.location.href = url; },
  onFallback,
}: LaunchDesktopDeepLinkOptions): () => void {
  const deepLinkUrl = buildDesktopDeepLinkUrl(targetUrl);
  let settled = false;

  const cleanup = () => {
    window.clearTimeout(timer);
    window.removeEventListener('blur', handleAppSwitch);
    window.removeEventListener('pagehide', handleAppSwitch);
    document.removeEventListener('visibilitychange', handleVisibilityChange);
  };

  const handleAppSwitch = () => {
    if (settled) return;
    settled = true;
    cleanup();
  };

  const handleVisibilityChange = () => {
    if (document.hidden) handleAppSwitch();
  };

  const timer = window.setTimeout(() => {
    if (settled) return;
    settled = true;
    cleanup();
    onFallback?.({ deepLinkUrl, targetUrl, downloadUrl: DESKTOP_DOWNLOAD_URL });
  }, timeoutMs);

  window.addEventListener('blur', handleAppSwitch);
  window.addEventListener('pagehide', handleAppSwitch);
  document.addEventListener('visibilitychange', handleVisibilityChange);

  navigate(deepLinkUrl);

  return () => {
    settled = true;
    cleanup();
  };
}
