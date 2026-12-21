import { afterEach, describe, expect, it, vi } from 'vitest';
import { useInkStore } from '../../store/useInkStore';
import { applyCanonicalOriginMigration, isHostedCloudMode, probeCanonicalOrigin, validateCanonicalOrigin } from '../canonicalOrigin';

describe('canonical origin migration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useInkStore.setState(useInkStore.getInitialState(), true);
  });

  it.each([
    'https://canvas.folven.cn',
    'https://ink.folven.cn',
    'https://folven.cn',
  ])('accepts hosted origin %s', (origin) => {
    expect(validateCanonicalOrigin(origin)).toBe(origin);
  });

  it('accepts a subdomain under the currently configured registrable root', () => {
    expect(validateCanonicalOrigin('https://sync.example.zj.cn', 'https://canvas.example.zj.cn')).toBe('https://sync.example.zj.cn');
  });

  it.each([
    'http://canvas.folven.cn',
    'https://evil.com',
    'https://evil.zj.cn',
    'https://evilfolven.cn',
    'https://folven.cn.evil.com',
    'https://canvas.folven.cn/api',
    'https://canvas.folven.cn?q=1',
    'https://canvas.folven.cn#h',
    'https://user:pass@canvas.folven.cn',
    'https://localhost',
    'https://127.0.0.1',
  ])('rejects unsafe origin %s', (origin) => {
    expect(validateCanonicalOrigin(origin)).toBeNull();
  });

  it('recognizes cloud mode and leaves local and self-hosted modes alone', () => {
    expect(isHostedCloudMode({ syncMode: 'cloud', serverUrl: 'https://custom.example.com' })).toBe(true);
    expect(isHostedCloudMode({ syncMode: 'self-hosted', serverUrl: 'https://canvas.folven.cn' }, 'https://canvas.folven.cn')).toBe(false);
    expect(isHostedCloudMode({ syncMode: 'local', serverUrl: 'https://canvas.folven.cn' }, 'https://canvas.folven.cn')).toBe(false);
    expect(isHostedCloudMode({ serverUrl: 'https://canvas.example.zj.cn' }, 'https://canvas.example.zj.cn')).toBe(true);
    expect(isHostedCloudMode({ serverUrl: 'https://canvas.folven.cn' }, 'https://cloud.example.com')).toBe(true);
  });

  it('persists cloud migration and returns null for an identical origin', () => {
    const setSettings = vi.spyOn(useInkStore.getState(), 'setWorkspaceSettings');
    useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings, serverUrl: 'https://canvas.folven.cn/' } });
    expect(applyCanonicalOriginMigration('https://sync.folven.cn/', {
      syncMode: 'cloud', currentServerUrl: 'https://canvas.folven.cn/',
    })).toBe('https://sync.folven.cn');
    expect(useInkStore.getState().workspaceSettings.serverUrl).toBe('https://sync.folven.cn');
    expect(setSettings).toHaveBeenCalledWith({ serverUrl: 'https://sync.folven.cn' });
    expect(applyCanonicalOriginMigration('https://sync.folven.cn', {
      syncMode: 'cloud', currentServerUrl: 'https://sync.folven.cn',
    })).toBeNull();
  });

  it.each(['self-hosted', 'local'] as const)('ignores migration in %s mode', (syncMode) => {
    useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings, serverUrl: 'https://custom.example.com' } });
    expect(applyCanonicalOriginMigration('https://canvas.folven.cn', { syncMode, currentServerUrl: 'https://custom.example.com' })).toBeNull();
    expect(useInkStore.getState().workspaceSettings.serverUrl).toBe('https://custom.example.com');
  });

  it('probes /api/health and falls back to /health on a missing route', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({ status: 404, ok: false } as Response)
      .mockResolvedValueOnce({ status: 200, ok: true, json: async () => ({ canonical_origin: 'https://sync.folven.cn' }) } as Response);
    await expect(probeCanonicalOrigin('https://canvas.folven.cn/')).resolves.toBe('https://sync.folven.cn');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://canvas.folven.cn/api/health', 'https://canvas.folven.cn/health',
    ]);
  });
});
