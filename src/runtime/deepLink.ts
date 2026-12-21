export type InkOsLink =
  | { kind: 'share'; token: string; serverUrl?: string }
  | { kind: 'workspace'; workspaceId: string; serverUrl?: string; resourceId?: string };

const NATIVE_DEEP_LINK_PROTOCOLS = new Set(['folven-canvas:', 'inkos:']);

/** Parse only Folven Canvas (and legacy InkOS) workspace and share routes, including protocol wrappers. */
export function parseInkOsLink(input: string): InkOsLink | null {
  let value = input.trim();
  for (let depth = 0; depth < 5; depth += 1) {
    try {
      const relative = value.startsWith('/') && !value.startsWith('//');
      const url = new URL(value, relative ? 'https://inkos.invalid' : undefined);
      if (url.username || url.password) return null;
      if (NATIVE_DEEP_LINK_PROTOCOLS.has(url.protocol) && url.hostname === 'open') {
        const target = url.searchParams.get('url');
        if (!target) return null;
        value = target;
        continue;
      }
      const native = NATIVE_DEEP_LINK_PROTOCOLS.has(url.protocol);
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

export function buildDesktopDeepLinkUrl(targetUrl: string): string {
  return `inkos://open?url=${encodeURIComponent(targetUrl)}`;
}
