import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { suiteConfig } from '../../config/suiteConfig';
import { inkDb } from '../../db/inkDb';
import { useInkStore } from '../../store/useInkStore';
import { fetchSuiteProfile } from '../ssoClient';

const serverUrl = 'https://sync.example.com';

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete suiteConfig.cloud;
  suiteConfig.enabled = false;
  delete suiteConfig.sso;
  useInkStore.setState(useInkStore.getInitialState(), true);
  await inkDb.delete();
});

describe('Tauri server URL recovery', () => {
  it('heals persisted Tauri localhost settings to the configured cloud server', async () => {
    suiteConfig.cloud = { enabled: true, defaultServerUrl: serverUrl, authMode: 'password' };
    await inkDb.open();
    await inkDb.kv.put({ key: 'settings', value: { workspaceSettings: {
      syncEnabled: true, serverUrl: 'http://tauri.localhost', authToken: 'cloud-token',
    } } });
    await useInkStore.getState().hydrateFromDb();

    expect(useInkStore.getState().workspaceSettings).toMatchObject({ serverUrl, authToken: 'cloud-token' });
    await useInkStore.getState().flushPersistence();
    await expect(inkDb.kv.get('settings')).resolves.toMatchObject({
      value: { workspaceSettings: { serverUrl, authToken: 'cloud-token' } },
    });
  });

  it('uses the generic cloud server for Tauri SSO and skips a webview-local request', async () => {
    suiteConfig.cloud = { enabled: true, defaultServerUrl: serverUrl, authMode: 'password' };
    vi.stubGlobal('isTauri', true);
    vi.stubGlobal('window', { location: new URL('http://tauri.localhost') });
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ accountId: 'account' }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchSuiteProfile({ enabled: true, apps: [], cloud: suiteConfig.cloud,
      sso: { endpoint: '', profilePath: '/api/sso/profile', themeSyncEnabled: false } })).resolves.toMatchObject({ accountId: 'account' });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(new URL(`${serverUrl}/api/sso/profile`), expect.anything());

    fetchMock.mockClear();
    suiteConfig.cloud = undefined;
    await expect(fetchSuiteProfile({ enabled: true, apps: [],
      sso: { endpoint: '', profilePath: '/api/sso/profile', themeSyncEnabled: false } })).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
