// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { openExternalUrl } from '../externalUrl';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), isTauri: vi.fn() }));

const httpsUrl = 'https://example.com/authorize?flow=desktop';

beforeEach(() => {
  vi.mocked(invoke).mockReset();
  vi.mocked(isTauri).mockReset().mockReturnValue(false);
  vi.spyOn(window, 'open').mockReturnValue(null);
});

afterEach(() => vi.restoreAllMocks());

describe('openExternalUrl', () => {
  it('delegates to the Tauri system browser command', async () => {
    vi.mocked(isTauri).mockReturnValue(true);

    await openExternalUrl(httpsUrl);

    expect(invoke).toHaveBeenCalledWith('open_external_url', { url: httpsUrl });
    expect(window.open).not.toHaveBeenCalled();
  });

  it('opens the web link with no opener or referrer', async () => {
    await openExternalUrl(httpsUrl);

    expect(window.open).toHaveBeenCalledWith(httpsUrl, '_blank', 'noopener,noreferrer');
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each(['http://localhost:3000/pay', 'http://127.0.0.1:8080/pay'])('allows local development URL %s', async (url) => {
    await openExternalUrl(url);
    expect(window.open).toHaveBeenCalledWith(url, '_blank', 'noopener,noreferrer');
  });

  it.each(['http://example.com', 'http://folven.cn', 'javascript:void(0)', 'inkos://open', '//example.com', 'https://', 'https:example.com', 'https://['])
    ('rejects the invalid external address %s before opening it', async (url) => {
      await expect(openExternalUrl(url)).rejects.toThrow('HTTPS');
      expect(invoke).not.toHaveBeenCalled();
      expect(window.open).not.toHaveBeenCalled();
    });
});
