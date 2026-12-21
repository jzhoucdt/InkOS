// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  APP_VERSION,
  checkDesktopUpdate,
  compareSemver,
  evaluateSelfHostedCompatibility,
  fetchRemoteServerVersion,
  isTrustedReleaseUrl,
  dismissUpdate,
  getDesktopUpdaterConfig,
  installDesktopUpdate,
  isDesktopUpdaterAvailable,
  isUpdateDismissed,
  loadUpdaterPrefs,
  normalizeUpdateEndpoint,
  parseReleaseManifest,
  saveUpdaterPrefs,
  type UpdateInstallProgress,
} from '../appUpdater';

import pkg from '../../../package.json';

const { invoke, listen, unlisten, runtime } = vi.hoisted(() => ({
  invoke: vi.fn(), listen: vi.fn(), unlisten: vi.fn(), runtime: { platform: 'web' },
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen }));
vi.mock('../adapter', () => ({ runtimeAdapter: runtime }));

const endpoint = 'https://example.com/releases/latest.json';
const installerUrl = 'https://example.com/releases/InkOS_0.2.1_x64.exe';
const digest = 'a1'.repeat(32);

beforeEach(() => {
  localStorage.clear();
  invoke.mockReset();
  listen.mockReset().mockResolvedValue(unlisten);
  unlisten.mockReset();
  runtime.platform = 'web';
});

describe('version ordering', () => {
  it('reads the current app version from package metadata', () => {
    expect(APP_VERSION).toBe(pkg.version);
  });

  it.each([
    ['0.2.0', '0.2.1', -1],
    ['0.2.0', ' v0.3.0 ', -1],
    ['0.10.0', '0.9.0', 1],
    ['0.2.0', '0.2.0', 0],
    ['V0.2.0+desktop', '0.2.0+web', 0],
    ['0.2.0-rc.1', '0.2.0', -1],
    ['0.2.0-rc.10', '0.2.0-rc.2', 1],
    ['0.2.0-rc.1', '0.2.0-rc.1.1', -1],
    ['0.2.0-1', '0.2.0-alpha', -1],
  ])('compares %s with %s', (left, right, expected) => {
    expect(compareSemver(left, right)).toBe(expected);
  });
});

describe('release sources', () => {
  it('trims HTTPS endpoints and preserves Tauri placeholders', () => {
    const template = 'https://example.com/{{target}}/{{arch}}/latest.json';
    expect(normalizeUpdateEndpoint(`  ${endpoint}  `)).toBe(endpoint);
    expect(normalizeUpdateEndpoint(template)).toBe(template);
  });

  it.each(['', ' ', 'http://example.com/releases.json', '/latest.json', 'https://',
    'https:///latest.json', 'https://bad host/latest.json', 'https://user@example.com/latest.json'])('rejects invalid endpoint %j', (url) => {
    expect(normalizeUpdateEndpoint(url)).toBeNull();
  });

  it.each(['windows-x86_64', 'windows-x86_64-nsis'])('normalizes a %s platform manifest', (target) => {
    const release = {
      version: 'v0.2.1', notes: '改进手写体验', pub_date: '2026-12-08T00:00:00Z',
      platforms: { [target]: { url: installerUrl, signature: 'example-signature', sha256: digest } },
    };
    expect(parseReleaseManifest(release)).toEqual({
      version: '0.2.1', notes: release.notes, pubDate: release.pub_date,
      url: installerUrl, signature: 'example-signature', sha256: digest, minServerVersion: null,
    });
  });

  it('normalizes a flat manifest and accepts an unsigned release with a digest', () => {
    expect(parseReleaseManifest({ version: '0.2.1', url: installerUrl, sha256: digest })).toEqual({
      version: '0.2.1', url: installerUrl, notes: null, pubDate: null, signature: null, sha256: digest, minServerVersion: null,
    });
  });

  it('parses a trimmed minimum server version from either manifest field', () => {
    expect(parseReleaseManifest({ version: '0.2.1', url: installerUrl, sha256: digest, min_server_version: ' v0.9.0 ' }))
      .toMatchObject({ minServerVersion: '0.9.0' });
    expect(parseReleaseManifest({ version: '0.2.1', url: installerUrl, sha256: digest, minServerVersion: 'latest' }))
      .toMatchObject({ minServerVersion: null });
  });

  it('prefers a valid NSIS URL to the generic platform and uses the root digest when necessary', () => {
    expect(parseReleaseManifest({
      version: '0.2.1', sha256: digest, signature: 'flat-signature', platforms: {
        'windows-x86_64': { url: 'https://example.com/releases/generic.exe' },
        'windows-x86_64-nsis': { url: installerUrl },
      },
    })).toMatchObject({ url: installerUrl, sha256: digest, signature: null });
  });

  it.each([
    null,
    { version: 'latest', url: installerUrl },
    { version: '0.2.1' },
    { version: '0.2.1', url: 'http://example.com/releases/setup.exe' },
    { version: '0.2.1', platforms: { 'linux-x86_64': { url: installerUrl } } },
    { version: '0.2.1', url: installerUrl, platforms: { 'windows-x86_64-nsis': { url: 'http://example.com/setup.exe' } } },
  ])('rejects malformed or unsupported manifests', (manifest) => {
    expect(parseReleaseManifest(manifest)).toBeNull();
  });
});

describe('self-hosted server compatibility', () => {
  it.each([
    ['local', '0.9.0', null, false, null],
    ['cloud', '0.9.0', null, false, null],
    ['self-hosted', '0.9.0', '0.9.1', false, null],
    ['self-hosted', '0.9.0', '0.8.3', true, 'server-too-old'],
    ['self-hosted', '0.9.0', null, true, 'server-version-unknown'],
  ] as const)('%s mode with remote server %s', (syncMode, minimum, remote, blocked, reason) => {
    expect(evaluateSelfHostedCompatibility({ syncMode, minServerVersion: minimum, remoteServerVersion: remote }))
      .toMatchObject({ blocked, reason });
  });

  it('reads the health versions and treats a legacy response as unknown', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ status: 'ok', server_version: '0.9.1', api_version: '1' }) }) as typeof fetch;
    await expect(fetchRemoteServerVersion('https://server.example/')).resolves.toEqual({ serverVersion: '0.9.1', apiVersion: '1' });
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ status: 'ok' }) }) as typeof fetch;
    await expect(fetchRemoteServerVersion('https://old.example')).resolves.toEqual({ serverVersion: null, apiVersion: null });
    globalThis.fetch = originalFetch;
  });
});

describe('updater preferences', () => {
  it('keeps startup checks opt-in and persists a custom endpoint and toggle', () => {
    expect(loadUpdaterPrefs()).toEqual({ autoCheck: false, customEndpoint: '' });
    const preferences = { autoCheck: false, customEndpoint: endpoint };
    saveUpdaterPrefs(preferences);
    expect(loadUpdaterPrefs()).toEqual(preferences);
  });

  it('loads defaults when storage is unavailable', () => {
    const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('storage unavailable'); });
    try {
      expect(loadUpdaterPrefs()).toEqual({ autoCheck: false, customEndpoint: '' });
      expect(isUpdateDismissed('0.2.1')).toBe(false);
    } finally {
      read.mockRestore();
    }
  });

  it('dismisses releases by version and recognizes the leading v convention', () => {
    expect(isUpdateDismissed('0.2.1')).toBe(false);
    dismissUpdate('v0.2.1');
    expect(isUpdateDismissed('0.2.1')).toBe(true);
    expect(isUpdateDismissed('0.2.2')).toBe(false);
    dismissUpdate('0.2.2');
    expect(isUpdateDismissed('0.2.1')).toBe(true);
  });
});

describe('trusted updater release URLs', () => {
  it.each([
    'https://dl.folven.cn/folven-canvas/latest.json',
    'https://dl.folven.cn/inkos/latest.json',
    'https://github.com/jzhoucdt/folven-canvas/releases/latest/download/latest.json',
    'https://github.com/jzhoucdt/InkOS/releases/latest/download/latest.json',
  ])('trusts release URL %s', (url) => {
    expect(isTrustedReleaseUrl(url)).toBe(true);
  });

  it('trusts updater CDN under the configured cloud registrable root', () => {
    expect(isTrustedReleaseUrl('https://dl.example.zj.cn/inkos/latest.json', 'https://canvas.example.zj.cn')).toBe(true);
    expect(isTrustedReleaseUrl('https://dl.example.zj.cn/folven-canvas/latest.json', 'https://canvas.example.zj.cn')).toBe(true);
  });

  it.each([
    'https://dl.folven.cn/other/latest.json',
    'https://github.com/jzhoucdt/folven-canvas/raw/main/latest.json',
    'https://evil.example/inkos/latest.json',
    'http://dl.folven.cn/inkos/latest.json',
    'https://user:pass@dl.folven.cn/inkos/latest.json',
    'https://dl.example.zj.cn/inkos/latest.json',
  ])('rejects untrusted release URL %s', (url) => {
    expect(isTrustedReleaseUrl(url)).toBe(false);
  });
});

describe('native updater bridge', () => {
  const update = { version: '0.2.1', url: installerUrl, sha256: digest };

  it('detects Tauri through the runtime adapter', () => {
    expect(isDesktopUpdaterAvailable()).toBe(false);
    runtime.platform = 'tauri';
    expect(isDesktopUpdaterAvailable()).toBe(true);
  });

  it('loads the config and checks using the trimmed override or the native default', async () => {
    const config = { configured: false, hasPubkey: false, endpoints: [], currentVersion: APP_VERSION };
    const result = { status: 'unconfigured', currentVersion: APP_VERSION, update: null };
    invoke.mockResolvedValueOnce(config).mockResolvedValue(result);

    await expect(getDesktopUpdaterConfig()).resolves.toEqual(config);
    await expect(checkDesktopUpdate(` ${endpoint} `)).resolves.toEqual(result);
    await expect(checkDesktopUpdate()).resolves.toEqual(result);
    expect(invoke.mock.calls).toEqual([
      ['get_updater_config'], ['check_for_update', { endpoint }], ['check_for_update', { endpoint: undefined }],
    ]);
  });

  it('rejects an invalid override before calling Tauri', async () => {
    await expect(checkDesktopUpdate('http://example.com')).rejects.toThrow('HTTPS');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('forwards progress and removes its event listener after a successful signed update', async () => {
    const onProgress = vi.fn();
    const progress: UpdateInstallProgress = { phase: 'downloading', downloaded: 25, total: 100, percent: 25 };
    invoke.mockImplementation(async () => { listen.mock.calls[0][1]({ payload: progress }); });

    await expect(installDesktopUpdate(update, { customEndpoint: endpoint, onProgress })).resolves.toBe('restarting');

    expect(listen).toHaveBeenCalledWith('folven-canvas://updater-progress', expect.any(Function));
    expect(invoke).toHaveBeenCalledExactlyOnceWith('install_update', { endpoint, version: update.version });
    expect(onProgress).toHaveBeenCalledExactlyOnceWith(progress);
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it('propagates a signed update failure without running a manifest-provided installer', async () => {
    const error = new Error('签名更新不可用');
    invoke.mockRejectedValueOnce(error);

    await expect(installDesktopUpdate({
      version: update.version, url: 'https://other.example.test/setup.msi', sha256: digest,
    }, { customEndpoint: endpoint })).rejects.toBe(error);

    expect(invoke).toHaveBeenCalledExactlyOnceWith('install_update', { endpoint, version: update.version });
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it('does not launch an installer when the signed endpoint is already up to date', async () => {
    invoke.mockResolvedValueOnce('up-to-date');

    await expect(installDesktopUpdate(update)).resolves.toBe('up-to-date');
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(unlisten).toHaveBeenCalledTimes(1);
  });
});
