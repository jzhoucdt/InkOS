// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dismissUpdate, loadUpdaterPrefs, saveUpdaterPrefs, type UpdateInstallProgress } from '../../runtime/appUpdater';
import { useDesktopUpdater, type DesktopUpdaterController } from '../../runtime/useDesktopUpdater';
import { AboutModal } from '../AboutModal';
import { SettingsModal } from '../SettingsModal';
import { VersionUpdateBanner } from '../VersionUpdateBanner';
import pkg from '../../../package.json';

function nextPatch(version: string): string {
  const parts = version.split('.');
  parts[parts.length - 1] = String(Number(parts[parts.length - 1]) + 1);
  return parts.join('.');
}

const runtime = vi.hoisted(() => ({ platform: 'tauri', version: '0.0.0' }));
vi.mock('../../runtime/adapter', () => ({ runtimeAdapter: {
  get platform() { return runtime.platform; },
  pdfEngine: 'pdfjs',
  storageEngine: 'indexeddb',
  async getRuntimeInfo() { return { platform: runtime.platform, version: runtime.version }; },
} }));
vi.mock('@tauri-apps/api/core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tauri-apps/api/core')>(), invoke: vi.fn(),
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));
vi.mock('../Dialog', () => ({ Dialog: ({ children }: { children: ReactNode }) => <div>{children}</div> }));

const currentVersion = pkg.version;
const update = { version: nextPatch(pkg.version), notes: '改进稳定性', url: 'https://example.com/InkOS.exe' };

function controller(overrides: Partial<DesktopUpdaterController> = {}): DesktopUpdaterController {
  return {
    available: true,
    currentVersion,
    prefs: { autoCheck: true, customEndpoint: '' },
    savePrefs: vi.fn(),
    status: 'available',
    update,
    message: null,
    installing: false,
    installerStarted: false,
    installError: null,
    showBanner: true,
    progress: null,
    check: vi.fn(async () => undefined),
    install: vi.fn(async () => undefined),
    restartToApply: vi.fn(async () => undefined),
    selfHostedBlocked: null,
    readyToRestart: false,
    compatibilityChecking: false,
    dismissBanner: vi.fn(),
    ...overrides,
  };
}

let mount: HTMLDivElement;
let root: Root;

const render = (element: ReactNode) => act(() => root.render(element));
const button = (label: string) => Array.from(mount.querySelectorAll<HTMLButtonElement>('button'))
  .find((element) => element.textContent?.trim() === label)!;
const panel = () => mount.querySelector<HTMLElement>('.ink-desktop-updater')!;
const click = (label: string) => act(() => button(label).click());

async function selectPanel(modal: 'Settings' | 'About') {
  if (modal === 'Settings') {
    await render(<SettingsModal onClose={vi.fn()} />);
    await click('关于与许可证');
  } else {
    await render(<AboutModal onClose={vi.fn()} />);
  }
}

it('shows the same Beta badge beside the brand in About and the Settings footer', async () => {
  await render(<AboutModal onClose={vi.fn()} />);
  expect(mount.querySelector('h3 .folven-beta-badge')?.textContent).toBe('Beta');
  await render(<SettingsModal onClose={vi.fn()} />);
  expect(mount.querySelector('footer.settings-rail-version .folven-beta-badge')?.textContent).toBe('Beta');
});

function progress(phase: UpdateInstallProgress['phase'], percent: number): UpdateInstallProgress {
  return { phase, downloaded: percent, total: 100, percent };
}

function StartupBanner() {
  const updater = useDesktopUpdater({ startup: true });
  return updater.showBanner ? <VersionUpdateBanner updater={updater} onDismiss={updater.dismissBanner} /> : null;
}

async function enterUrl(value: string) {
  const input = panel().querySelector<HTMLInputElement>('input[type="url"]')!;
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return input;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  runtime.platform = 'tauri';
  runtime.version = currentVersion;
  localStorage.clear();
  mount = document.createElement('div');
  document.body.append(mount);
  root = createRoot(mount);
});

afterEach(async () => {
  await act(() => root.unmount());
  mount.remove();
  vi.resetAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('VersionUpdateBanner', () => {
  it('renders version and notes and calls both update and dismissal actions', async () => {
    const onDismiss = vi.fn();
    const updater = controller();
    await render(<VersionUpdateBanner updater={updater} onDismiss={onDismiss} />);
    expect(mount.textContent).toContain(`v${currentVersion} → v${update.version}`);
    expect(mount.textContent).toContain('改进稳定性');
    await click('立即更新并重启');
    expect(updater.install).toHaveBeenCalledOnce();
    await click('稍后提醒');
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it('shows 0–100% progress and describes download, installation and restart', async () => {
    const onDismiss = vi.fn();
    for (const [phase, percent, status] of [
      ['downloading', 0, '正在下载更新…'],
      ['downloading', 42, '正在下载更新…'],
      ['installing', 100, '正在安装更新…'],
      ['restarting', 100, '正在重启 素幅…'],
    ] as const) {
      const updater = controller({ installing: true, progress: progress(phase, percent) });
      await render(<VersionUpdateBanner updater={updater} onDismiss={onDismiss} />);
      expect(mount.querySelector('progress')?.value).toBe(percent);
      expect(mount.querySelector('progress')?.max).toBe(100);
      expect(mount.textContent).toContain(`${percent}%`);
      expect(mount.textContent).toContain(status);
      expect(button('稍后提醒')).toBeUndefined();
    }
  });

  it('announces installation errors and offers a retry', async () => {
    const updater = controller({ installError: '无法下载更新' });
    await render(<VersionUpdateBanner updater={updater} onDismiss={vi.fn()} />);
    expect(mount.querySelector('[role="alert"]')?.textContent).toBe('无法下载更新');
    await click('重试更新');
    expect(updater.install).toHaveBeenCalledOnce();
  });
});

describe('desktop startup update check', () => {
  it('does not check for updates on cold boot until the user opts in', async () => {
    vi.useFakeTimers();
    await render(<StartupBanner />);
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(invoke).not.toHaveBeenCalled();
  });

  it('checks the saved HTTPS source after three seconds and remembers dismissal', async () => {
    vi.useFakeTimers();
    const endpoint = 'https://example.com/releases/latest.json';
    saveUpdaterPrefs({ autoCheck: true, customEndpoint: endpoint });
    vi.mocked(invoke).mockResolvedValue({ status: 'available', currentVersion, update });
    await render(<StartupBanner />);
    await act(() => vi.advanceTimersByTimeAsync(2999));
    expect(invoke).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(invoke).toHaveBeenCalledWith('check_for_update', { endpoint });
    expect(mount.textContent).toContain(`v${currentVersion} → v${update.version}`);
    await click('稍后提醒');
    expect(mount.querySelector('aside')).toBeNull();
    await render(null);
    await render(<StartupBanner />);
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(invoke).toHaveBeenCalledTimes(4);
    expect(mount.querySelector('aside')).toBeNull();
  });

  it.each([
    ['web', true],
    ['tauri', false],
  ] as const)('skips startup checks on %s when auto-check is %s', async (platform, autoCheck) => {
    vi.useFakeTimers();
    runtime.platform = platform;
    saveUpdaterPrefs({ autoCheck, customEndpoint: '' });
    await render(<StartupBanner />);
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(invoke).not.toHaveBeenCalled();
  });

  it('keeps previously dismissed releases and check errors out of the startup banner', async () => {
    vi.useFakeTimers();
    saveUpdaterPrefs({ autoCheck: true, customEndpoint: '' });
    dismissUpdate(update.version);
    vi.mocked(invoke)
      .mockResolvedValueOnce({ status: 'available', currentVersion, update })
      .mockRejectedValueOnce(new Error('无法连接更新源'));
    await render(<StartupBanner />);
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(mount.textContent).toBe('');
    await render(null);
    await render(<StartupBanner />);
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(mount.textContent).toBe('');
  });
});

describe('desktop updater panels', () => {
  it.each(['Settings', 'About'] as const)('%s shows the version, validates the update source and persists preferences', async (modal) => {
    vi.mocked(invoke).mockResolvedValue({ status: 'up-to-date', currentVersion, update: null });
    await selectPanel(modal);
    expect(panel().textContent).toContain('桌面端更新');
    expect(panel().textContent).toContain(`v${currentVersion}`);

    const input = await enterUrl('http://example.com/releases/latest.json');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(panel().querySelector('[role="alert"]')?.textContent).toContain('HTTPS');
    expect(button('检查更新').disabled).toBe(true);
    expect(loadUpdaterPrefs().customEndpoint).toBe('');

    const endpoint = 'https://example.com/releases/latest.json';
    await enterUrl(endpoint);
    expect(input.getAttribute('aria-invalid')).toBe('false');
    await click('检查更新');
    expect(invoke).toHaveBeenCalledWith('check_for_update', { endpoint });
    expect(panel().textContent).toContain(`当前已是最新版本 v${currentVersion}`);

    const toggle = panel().querySelector<HTMLInputElement>('[role="switch"]')!;
    expect(toggle.checked).toBe(false);
    await act(() => toggle.click());
    expect(toggle.checked).toBe(true);
    expect(loadUpdaterPrefs()).toEqual({ autoCheck: true, customEndpoint: endpoint });
  });

  it('keeps the installer progress inline and allows a failed installation to retry', async () => {
    let rejectInstall!: (reason: Error) => void;
    let emitProgress!: (payload: UpdateInstallProgress) => void;
    vi.mocked(listen).mockImplementation(async (_event, handler) => {
      emitProgress = (payload) => handler({ event: 'folven-canvas://updater-progress', id: 1, payload });
      return () => undefined;
    });
    vi.mocked(invoke)
      .mockResolvedValueOnce({ status: 'available', currentVersion, update })
      .mockResolvedValueOnce({ status: 'ready', version: update.version })
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectInstall = reject; }))
      .mockResolvedValueOnce('up-to-date');
    await selectPanel('About');
    await click('检查更新');
    expect(panel().textContent).toContain(`发现新版本 v${update.version}`);
    await vi.waitFor(() => expect(panel().querySelector('.ink-update-ready')).not.toBeNull());
    await act(() => panel().querySelector<HTMLButtonElement>('.ink-update-ready')!.click());
    expect(panel().querySelector('progress')?.value).toBe(0);
    await act(() => emitProgress(progress('downloading', 50)));
    expect(panel().querySelector('progress')?.value).toBe(50);
    await act(() => rejectInstall(new Error('下载失败')));
    expect(panel().querySelector('[role="alert"]')?.textContent).toContain('下载失败');
    await act(() => panel().querySelector<HTMLButtonElement>(".ink-update-ready")!.click());
    expect(invoke).toHaveBeenNthCalledWith(4, 'apply_downloaded_update', { endpoint: undefined, version: update.version });
  });

  it('blocks self-hosted auto-download when the server is below the required version', async () => {
    vi.useFakeTimers();
    saveUpdaterPrefs({ autoCheck: true, customEndpoint: '' });
    const gatedUpdate = { ...update, minServerVersion: '0.9.0' };
    vi.mocked(invoke).mockResolvedValueOnce({ status: 'available', currentVersion, update: gatedUpdate });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ status: 'ok', server_version: '0.8.3' }) }) as typeof fetch;
    function SelfHostedBanner() {
      const updater = useDesktopUpdater({ startup: true, syncMode: 'self-hosted', serverUrl: 'https://self-hosted.example' });
      return updater.showBanner ? <VersionUpdateBanner updater={updater} onDismiss={updater.dismissBanner} /> : null;
    }
    try {
      await render(<SelfHostedBanner />);
      await act(() => vi.advanceTimersByTimeAsync(3000));
      expect(mount.textContent).toContain('此桌面版本需要自托管服务器 ≥ v0.9.0');
      expect(mount.textContent).toContain('检测到当前服务器 v0.8.3');
      expect(mount.textContent).toContain('重新检测服务器');
      expect(invoke).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('shows a desktop-only badge and disables desktop actions on the Web', async () => {
    runtime.platform = 'web';
    await selectPanel('About');
    expect(panel().textContent).toContain('桌面端专属');
    expect(button('检查更新').disabled).toBe(true);
    expect(panel().querySelector<HTMLInputElement>('[role="switch"]')?.disabled).toBe(true);
    expect(panel().querySelector<HTMLInputElement>('input[type="url"]')?.disabled).toBe(true);
    expect(invoke).not.toHaveBeenCalled();
  });
});
