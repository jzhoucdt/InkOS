import { validateExternalActionUrl as validateAuthExternalActionUrl } from '@folven/auth';

const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  'ac.cn', 'com.cn', 'edu.cn', 'gov.cn', 'mil.cn', 'net.cn', 'org.cn',
  'ah.cn', 'bj.cn', 'cq.cn', 'fj.cn', 'gd.cn', 'gs.cn', 'gx.cn', 'gz.cn', 'ha.cn', 'hb.cn', 'he.cn', 'hi.cn', 'hl.cn', 'hn.cn', 'jl.cn', 'js.cn', 'jx.cn', 'ln.cn', 'nm.cn', 'nx.cn', 'qh.cn', 'sc.cn', 'sd.cn', 'sh.cn', 'sn.cn', 'sx.cn', 'tj.cn', 'xj.cn', 'xz.cn', 'yn.cn', 'zj.cn',
  'co.uk', 'org.uk', 'ac.uk', 'co.jp', 'or.jp', 'ne.jp', 'com.au', 'com.hk', 'com.tw', 'com.sg', 'com.br', 'co.kr', 'co.nz',
]);

function isIpAddress(hostname: string): boolean {
  return hostname.startsWith('[') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname);
}

export function getRegistrableRootDomain(hostname: string): string | null {
  const normalized = hostname.toLowerCase().replace(/\.$/, '');
  if (!normalized || normalized === 'localhost' || isIpAddress(normalized)) return null;
  const labels = normalized.split('.');
  if (labels.some((label) => !label)) return null;
  const lastTwo = labels.slice(-2).join('.');
  const suffixLength = MULTI_PART_PUBLIC_SUFFIXES.has(lastTwo) ? 2 : 1;
  if (labels.length <= suffixLength) return null;
  return labels.slice(-(suffixLength + 1)).join('.');
}

function isLocalHttpHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1';
}

function isSameServerDomain(hostname: string, serverUrl?: string | null): boolean {
  if (!serverUrl) return false;
  let server: URL;
  try {
    server = new URL(serverUrl);
  } catch {
    return false;
  }
  if (server.protocol !== 'https:' && server.protocol !== 'http:') return false;
  const serverHost = server.hostname.toLowerCase().replace(/\.$/, '');
  const candidateHost = hostname.toLowerCase().replace(/\.$/, '');
  if (isIpAddress(serverHost) || isIpAddress(candidateHost) || serverHost === 'localhost' || candidateHost === 'localhost') {
    return serverHost === candidateHost;
  }
  const serverRoot = getRegistrableRootDomain(serverHost);
  return Boolean(serverRoot && getRegistrableRootDomain(candidateHost) === serverRoot);
}

export function validateExternalActionUrl(rawUrl: string | null | undefined, serverUrl?: string | null): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > 4096 || /[\u0000-\u0020\u007f]/.test(rawUrl)) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
  const localHttp = parsed.protocol === 'http:' && isLocalHttpHost(hostname);
  if (parsed.protocol !== 'https:' && !localHttp) return null;
  if (!hostname || parsed.username || parsed.password) return null;

  const folvenHost = hostname === 'folven.cn' || hostname.endsWith('.folven.cn');
  const githubRepo = hostname === 'github.com' && /^\/jzhoucdt\/folven-canvas(?:\/|$)/.test(parsed.pathname);
  const trusted = isSameServerDomain(hostname, serverUrl) || (parsed.protocol === 'https:' && (folvenHost || githubRepo));
  if (!trusted) return null;
  return validateAuthExternalActionUrl(parsed.toString(), {
    allowedOrigins: [parsed.origin],
    allowHttpLocalhost: localHttp,
  });
}
