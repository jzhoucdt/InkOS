import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchAuthenticatedAvatarBlob, probeLifeosIdConfig, resolveLifeosAccountHref } from '../authService';

describe('authService network helpers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('probes /api/id/config with omit credentials and no-store cache', async () => {
    const controller = new AbortController();
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({ ok: true, status: 200 } as Response)
      .mockResolvedValueOnce({ ok: false, status: 404 } as Response)
      .mockRejectedValueOnce(new Error('network error'));

    await expect(probeLifeosIdConfig('https://sync.example.com/', controller.signal))
      .resolves.toEqual({ available: true, missing: false });
    expect(fetchSpy).toHaveBeenNthCalledWith(1, 'https://sync.example.com/api/id/config', {
      credentials: 'omit',
      cache: 'no-store',
      signal: controller.signal,
    });

    await expect(probeLifeosIdConfig('https://sync.example.com', controller.signal))
      .resolves.toEqual({ available: false, missing: true });
    await expect(probeLifeosIdConfig('https://sync.example.com', controller.signal))
      .resolves.toEqual({ available: false, missing: false });
  });

  it('resolves Folven ID account link when /api/id/config is available', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({ ok: true, status: 200 } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ account_url: '/account', signup_mode: 'open', captcha_enabled: false }),
      } as Response);

    const href = await resolveLifeosAccountHref('https://sync.example.com/');
    expect(href).toBe('https://sync.example.com/account');
    expect(fetchSpy).toHaveBeenNthCalledWith(1, 'https://sync.example.com/api/id/config', {
      credentials: 'omit',
      cache: 'no-store',
      signal: undefined,
    });
  });

  it('throws when /api/id/config is unavailable in resolveLifeosAccountHref', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({ ok: false, status: 404 } as Response);
    await expect(resolveLifeosAccountHref('https://sync.example.com')).rejects.toThrow('Folven ID config unavailable');
  });

  it('fetches authenticated avatar blob with bearer header and strict security options', async () => {
    const controller = new AbortController();
    const avatarBlob = new Blob(['png-bytes'], { type: 'image/png' });
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({ ok: true, blob: async () => avatarBlob } as Response)
      .mockResolvedValueOnce({ ok: false, status: 401 } as Response);

    await expect(fetchAuthenticatedAvatarBlob('https://sync.example.com/avatars/1.png', 'tok-123', controller.signal))
      .resolves.toBe(avatarBlob);
    expect(fetchSpy).toHaveBeenNthCalledWith(1, 'https://sync.example.com/avatars/1.png', {
      headers: { Authorization: 'Bearer tok-123' },
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
    });

    await expect(fetchAuthenticatedAvatarBlob('https://sync.example.com/avatars/1.png', 'tok-123', controller.signal))
      .rejects.toThrow('Could not load authenticated avatar');
  });
});
