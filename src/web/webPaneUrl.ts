// URL normalizes alternate numeric IPv4 spellings before this check. Native
// navigation also validates redirects and links followed inside the webview.
function publicHost(host: string): boolean {
  if (host.startsWith('[')) {
    // Only globally routed IPv6 unicast. In particular, reject mapped IPv4.
    return /^\[[23][\da-f]{3}:/i.test(host) && !host.startsWith('[2001:db8:');
  }
  if (!host.includes('.') || /\.(?:localhost|local|internal|home\.arpa)$/.test(host)) return false;
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return true;
  const [a, b, c] = host.split('.').map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113));
}

export function parseWebPaneUrl(input: string): URL | null {
  const value = input.trim();
  if (!value || /[\\\u0000-\u001f]/.test(value)) return null;
  try {
    const url = new URL(/^[\w+.-]+:/.test(value) ? value : `https://${value}`);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
      !publicHost(url.hostname.replace(/\.+$/, ''))) return null;
    return url;
  } catch {
    return null;
  }
}

function startSeconds(value: string | null): number | undefined {
  if (!value) return;
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(\d+)?s?$/.exec(value);
  if (!match) return;
  const seconds = Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : undefined;
}

/** Build an official player URL solely from a public page identifier. */
export function webPaneEmbedUrl(input: string, timestampSec?: number): string | null {
  const url = parseWebPaneUrl(input);
  if (!url) return null;
  const { hostname, pathname, searchParams } = url;
  const path = pathname.split('/').filter(Boolean);
  const seconds = timestampSec !== undefined ? Math.floor(timestampSec) :
    startSeconds(searchParams.get('t') ?? searchParams.get('start'));
  if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'].includes(hostname)) {
    const id = hostname === 'youtu.be' ? path[0] : path[0] === 'watch' ? searchParams.get('v') :
      ['embed', 'shorts', 'live'].includes(path[0]) ? path[1] : null;
    if (!id || !/^[\w-]{11}$/.test(id)) return null;
    const player = new URL(`https://www.youtube.com/embed/${id}`);
    if (seconds && seconds > 0) player.searchParams.set('start', String(seconds));
    return player.href;
  }
  if (hostname === 'b23.tv' || hostname === 'bilibili.com' || hostname.endsWith('.bilibili.com')) {
    const id = path[0] === 'video' ? path[1] : path[0];
    const player = new URL('https://player.bilibili.com/player.html');
    if (/^BV[\da-z]{10}$/i.test(id)) player.searchParams.set('bvid', id);
    else if (/^av\d+$/i.test(id)) player.searchParams.set('aid', id.slice(2));
    else return null;
    const page = searchParams.get('p');
    if (page && /^[1-9]\d*$/.test(page)) player.searchParams.set('page', page);
    if (seconds && seconds > 0) player.searchParams.set('t', String(seconds));
    player.searchParams.set('autoplay', '0');
    return player.href;
  }
  return null;
}
