// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  APP_VERSION,
  checkDesktopUpdate,
  compareSemver,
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
      url: installerUrl, signature: 'example-signature', sha256: digest,
    });
  });

  it('normalizes a flat manifest and accepts an unsigned release with a digest', () => {
    expect(parseReleaseManifest({ version: '0.2.1', url: installerUrl, sha256: digest })).toEqual({
      version: '0.2.1', url: installerUrl, notes: null, pubDate: null, signature: null, sha256: digest,
    });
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

describe('updater preferences', () => {
  it('defaults to startup checks and persists a custom endpoint and toggle', () => {
    expect(loadUpdaterPrefs()).toEqual({ autoCheck: true, customEndpoint: '' });
    const preferences = { autoCheck: false, customEndpoint: endpoint };
    saveUpdaterPrefs(preferences);
    expect(loadUpdaterPrefs()).toEqual(preferences);
  });

  it('loads defaults when storage is unavailable', () => {
    const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('storage unavailable'); });
    try {
      expect(loadUpdaterPrefs()).toEqual({ autoCheck: true, customEndpoint: '' });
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

    expect(listen).toHaveBeenCalledWith('inkos://updater-progress', expect.any(Function));
    expect(invoke).toHaveBeenCalledExactlyOnceWith('install_update', { endpoint });
    expect(onProgress).toHaveBeenCalledExactlyOnceWith(progress);
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it('passes the release SHA-256 to the native fallback after a signed update failure', async () => {
    invoke.mockRejectedValueOnce('签名更新不可用').mockResolvedValueOnce('installer.exe');

    await expect(installDesktopUpdate(update)).resolves.toBe('installer-started');

    expect(invoke.mock.calls).toEqual([
      ['install_update', { endpoint: undefined }],
      ['download_and_run_installer', { url: installerUrl, filename: 'InkOS_0.2.1_x64.exe', expectedSha256: digest }],
    ]);
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it.each(['InkOS%20Setup.msi', 'COM0.release.msi', `${'a'.repeat(125)}.msi`])('derives a safe installer filename from %s', async (basename) => {
    const url = `https://example.com/releases/${basename}?release=0.2.1`;
    invoke.mockRejectedValueOnce('签名更新不可用').mockResolvedValueOnce('InkOS-setup.msi');

    await installDesktopUpdate({ ...update, url });

    expect(invoke).toHaveBeenLastCalledWith('download_and_run_installer', {
      url, filename: 'InkOS-setup.msi', expectedSha256: digest,
    });
  });

  it.each([undefined, null, 'invalid-digest'])('requires a valid digest for fallback', async (sha256) => {
    const error = new Error('签名更新不可用');
    invoke.mockRejectedValueOnce(error);

    await expect(installDesktopUpdate({ ...update, sha256 })).rejects.toBe(error);

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it('propagates a fallback error and releases the listener', async () => {
    invoke.mockRejectedValueOnce('签名更新不可用').mockRejectedValueOnce('SHA-256 校验失败');

    await expect(installDesktopUpdate(update)).rejects.toBe('SHA-256 校验失败');
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it('does not launch an installer when the signed endpoint is already up to date', async () => {
    invoke.mockResolvedValueOnce('up-to-date');

    await expect(installDesktopUpdate(update)).resolves.toBe('up-to-date');
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(unlisten).toHaveBeenCalledTimes(1);
  });
});
