// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useInkStore } from '../../store/useInkStore';
import { useCollabStore } from '../../store/collabStore';
import { buildDesktopDeepLinkUrl, parseInkOsLink } from '../deepLink';
import { useAppNavigation } from '../useAppNavigation';
import type { InkDocument } from '../../types/ink';
import type { AccountPreferences } from '../../sync/syncClient';

const mocks = vi.hoisted(() => ({
  openTab: vi.fn(), showLibrary: vi.fn(), flushLibrary: vi.fn(async () => undefined),
  focusResource: vi.fn(async () => undefined), hydrateWorkspace: vi.fn(async () => undefined),
  flushPersistence: vi.fn(async () => undefined), leave: vi.fn(async (): Promise<void> => undefined),
  preferences: vi.fn(async (): Promise<AccountPreferences> => ({})),
}));

vi.mock('../../store/library', () => ({
  openTab: mocks.openTab, showLibrary: mocks.showLibrary, flushLibrary: mocks.flushLibrary,
  focusOrOpenDockResource: mocks.focusResource,
  refreshLibrary: vi.fn(async () => undefined),
}));
vi.mock('../../sync/collabBridge', () => ({ leaveActiveGuestRoom: mocks.leave }));
vi.mock('../../sync/syncClient', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../sync/syncClient')>(),
  createSyncClient: () => ({ getPreferences: mocks.preferences }),
}));
vi.mock('../adapter', () => ({ runtimeAdapter: { platform: 'web' } }));

const document = (id: string) => ({ id, title: id, kind: 'board', trashedAt: null } as InkDocument);

describe('app navigation integration', () => {
  let mount: HTMLDivElement;
  let root: Root;
  let navigation: ReturnType<typeof useAppNavigation>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    window.history.replaceState(null, '', '/');
    useInkStore.setState({ ...useInkStore.getInitialState(), libraryReady: true,
      documents: [document('last'), document('deep')], openTabIds: ['last'], activeTabId: null,
      flushPersistence: mocks.flushPersistence, hydrateWorkspace: mocks.hydrateWorkspace }, true);
    useCollabStore.setState({ mode: 'idle' });
    mocks.openTab.mockImplementation((id: string) => useInkStore.setState({ activeTabId: id }));
    mocks.showLibrary.mockImplementation(() => useInkStore.setState({ activeTabId: null }));
    mocks.leave.mockResolvedValue(undefined);
    mocks.preferences.mockResolvedValue({});
    mount = window.document.body.appendChild(window.document.createElement('div'));
    root = createRoot(mount);
  });

  afterEach(() => {
    act(() => root.unmount());
    mount.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '/');
  });

  async function render(pathname = '/') {
    window.history.replaceState(null, '', pathname);
    function Probe() {
      navigation = useAppNavigation(pathname);
      return <div data-filter={navigation.filter.kind} data-share={navigation.activeShare?.token} />;
    }
    await act(async () => root.render(<Probe />));
  }

  it('restores the last workspace with replaceState and preserves the existing session', async () => {
    useInkStore.setState({ activeTabId: 'last' });
    const replace = vi.spyOn(window.history, 'replaceState');
    const push = vi.spyOn(window.history, 'pushState');
    await render();
    expect(location.pathname).toBe('/w/last');
    expect(replace).toHaveBeenCalledWith(null, '', '/w/last');
    expect(push).not.toHaveBeenCalled();
    expect(mocks.openTab).not.toHaveBeenCalled();
    expect(mocks.showLibrary).not.toHaveBeenCalled();
  });

  it('keeps an already active bookshelf free of local session writes', async () => {
    await render();
    expect(mocks.openTab).not.toHaveBeenCalled();
    expect(mocks.showLibrary).not.toHaveBeenCalled();
    expect(location.pathname).toBe('/');
  });

  it('honors always_bookshelf when a previous workspace is active', async () => {
    useInkStore.setState({ activeTabId: 'last', workspaceSettings: {
      ...useInkStore.getState().workspaceSettings, startupBehavior: 'always_bookshelf',
    } });
    await render();
    expect(mocks.showLibrary).toHaveBeenCalledOnce();
    expect(useInkStore.getState().activeTabId).toBeNull();
    expect(location.pathname).toBe('/');
  });

  it.each(['/trash', '/shared', '/folder/folder'])('gives explicit %s priority over restore_last', async (pathname) => {
    useInkStore.setState({ activeTabId: 'last' });
    await render(pathname);
    expect(mocks.openTab).not.toHaveBeenCalled();
    expect(useInkStore.getState().activeTabId).toBeNull();
    expect(location.pathname).toBe(pathname);
    expect(navigation.filter.kind).toBe(pathname.split('/')[1]);
  });

  it('opens an explicit workspace instead of the last workspace', async () => {
    useInkStore.setState({ activeTabId: 'last' });
    await render('/w/deep');
    expect(mocks.openTab).toHaveBeenCalledExactlyOnceWith('deep');
    expect(location.pathname).toBe('/w/deep');
  });

  it('opens the exact resource carried by an inkos handoff URL', async () => {
    useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings,
      serverUrl: 'https://example.org', syncEnabled: true } });
    await render();
    const target = parseInkOsLink('inkos://open?url=https%3A%2F%2Fexample.org%2Fw%2Fdeep%3FresourceId%3Dvideo-123');
    if (!target) throw new Error('Expected a workspace resource link');

    await act(async () => { await navigation.join(target); });

    expect(mocks.openTab).toHaveBeenCalledExactlyOnceWith('deep');
    expect(mocks.hydrateWorkspace).toHaveBeenCalledExactlyOnceWith('deep');
    expect(mocks.focusResource).toHaveBeenCalledExactlyOnceWith('deep', 'video-123');
  });

  it('switches from another workspace before opening the resource carried by a desktop handoff', async () => {
    useInkStore.setState({ activeTabId: 'last', workspaceSettings: { ...useInkStore.getState().workspaceSettings,
      serverUrl: 'https://example.org', syncEnabled: true } });
    await render('/w/last');
    const target = parseInkOsLink(buildDesktopDeepLinkUrl('https://example.org/w/deep?resource=video-123'));
    if (!target) throw new Error('Expected a workspace resource link');

    await act(async () => { await navigation.join(target); });

    expect(mocks.openTab).toHaveBeenCalledExactlyOnceWith('deep');
    expect(mocks.hydrateWorkspace).toHaveBeenCalledExactlyOnceWith('deep');
    expect(mocks.focusResource).toHaveBeenCalledExactlyOnceWith('deep', 'video-123');
    expect(useInkStore.getState().activeTabId).toBe('deep');
  });

  it('applies the account startup preference before resolving the root route', async () => {
    useInkStore.setState({ activeTabId: 'last', workspaceSettings: {
      ...useInkStore.getState().workspaceSettings, syncEnabled: true,
      serverUrl: 'https://example.org', authToken: 'test-token',
    } });
    mocks.preferences.mockResolvedValue({ inkos_startup_behavior: 'always_bookshelf' });
    await render();
    expect(useInkStore.getState().activeTabId).toBeNull();
    expect(location.pathname).toBe('/');
  });

  it('applies browser popstate without pushing a new history entry', async () => {
    await render();
    await act(async () => { await navigation.navigate({ kind: 'workspace', workspaceId: 'deep' }); });
    const push = vi.spyOn(window.history, 'pushState');
    await act(async () => {
      window.history.replaceState(null, '', '/trash');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(navigation.filter).toEqual({ kind: 'trash' });
    expect(useInkStore.getState().activeTabId).toBeNull();
    expect(push).not.toHaveBeenCalled();
    await act(async () => {
      window.history.replaceState(null, '', '/w/deep');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(useInkStore.getState().activeTabId).toBe('deep');
    expect(push).not.toHaveBeenCalled();
  });

  it('preserves tag filtering while using the canonical bookshelf URL', async () => {
    await render('/trash');
    await act(async () => { navigation.navigateLibrary({ kind: 'tag', value: 'research' }); });
    expect(navigation.filter).toEqual({ kind: 'tag', value: 'research' });
    expect(location.pathname).toBe('/');
  });

  it('waits for guest restoration before opening a personal workspace', async () => {
    await render('/s/first');
    expect(navigation.activeShare?.token).toBe('first');
    let restore!: () => void;
    mocks.leave.mockImplementationOnce(() => new Promise<void>((resolve) => { restore = resolve; }));
    let pending!: Promise<void>;
    await act(async () => { pending = navigation.navigate({ kind: 'workspace', workspaceId: 'deep' }); });
    expect(mocks.leave).toHaveBeenCalledOnce();
    expect(navigation.activeShare).toBeNull();
    expect(navigation.switching).toBe(true);
    expect(mocks.openTab).not.toHaveBeenCalled();
    await act(async () => { restore(); await pending; });
    expect(mocks.openTab).toHaveBeenCalledExactlyOnceWith('deep');
    expect(navigation.switching).toBe(false);
    expect(location.pathname).toBe('/w/deep');
  });

  it('waits for guest restoration before mounting another collaboration tab', async () => {
    await render('/s/first');
    let restore!: () => void;
    mocks.leave.mockImplementationOnce(() => new Promise<void>((resolve) => { restore = resolve; }));
    let pending!: Promise<void>;
    await act(async () => { pending = navigation.join({ kind: 'share', token: 'second', serverUrl: 'https://example.org' }); });
    expect(navigation.activeShare).toBeNull();
    expect(navigation.tabs.map(({ token }) => token)).toEqual(['first']);
    await act(async () => { restore(); await pending; });
    expect(navigation.activeShare).toEqual({ id: 'https://example.org/s/second', token: 'second', serverUrl: 'https://example.org' });
    expect(navigation.tabs.map(({ token }) => token)).toEqual(['first', 'second']);
    expect(location.pathname).toBe('/s/second');
  });

  it('keeps an external inkos share in guest navigation without altering its account settings', async () => {
    const workspaceSettings = { ...useInkStore.getState().workspaceSettings, syncEnabled: true,
      serverUrl: 'https://trusted.example.test', authToken: 'test-credential' };
    useInkStore.setState({ workspaceSettings });
    await render();
    const before = useInkStore.getState().workspaceSettings;
    mocks.preferences.mockClear();
    const target = parseInkOsLink('inkos://open?url=https%3A%2F%2Fother.example.test%2Fs%2Fdemo');
    if (!target) throw new Error('Expected a share link');

    await act(async () => { await navigation.join(target); });

    expect(navigation.activeShare).toEqual({ id: 'https://other.example.test/s/demo', token: 'demo',
      serverUrl: 'https://other.example.test' });
    expect(useInkStore.getState().workspaceSettings).toBe(before);
    expect(mocks.preferences).not.toHaveBeenCalled();
    expect(mocks.flushPersistence).not.toHaveBeenCalled();
    expect(mocks.flushLibrary).not.toHaveBeenCalled();
  });

  it('rejects an external workspace link even when that id exists locally', async () => {
    useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings,
      serverUrl: 'https://trusted.example.test' } });
    await render();
    const target = parseInkOsLink('inkos://open?url=https%3A%2F%2Fother.example.test%2Fw%2Fdeep');
    if (!target) throw new Error('Expected a workspace link');

    await act(async () => { await navigation.join(target); });

    expect(navigation.issue).toBe('请先在云同步设置中连接此链接所在的服务器。');
    expect(mocks.openTab).not.toHaveBeenCalled();
    expect(location.pathname).toBe('/');
  });

  it('rejects unsanitized share server URLs before mounting a guest workspace', async () => {
    await render();
    await act(async () => { await navigation.navigate({ kind: 'share', token: 'demo' },
      { serverUrl: 'https://user@other.example.test' }); });

    expect(navigation.issue).toBeTruthy();
    expect(navigation.activeShare).toBeNull();
    expect(location.pathname).toBe('/');
  });
});
