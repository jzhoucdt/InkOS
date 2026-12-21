// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InkOSDB, openGuestInkDb, personalInkDb } from '../../db/inkDb';
import { parseInkOsLink } from '../deepLink';
import {
  consumeOidcRedirect,
  FOLVEN_TAURI_OIDC_REDIRECT_URI,
  isSupportedOidcRedirectUri,
  LEGACY_TAURI_OIDC_REDIRECT_URI,
  startOidcAuthorize,
} from '../../auth/oidcClient';
import {
  FOLVEN_CONVERTER_HEADER,
  FOLVEN_ERROR_CODE_HEADER,
  FOLVEN_SHARE_SESSION_HEADER,
  FOLVEN_SHARE_TOKEN_HEADER,
  LEGACY_CONVERTER_HEADER,
  LEGACY_ERROR_CODE_HEADER,
  LEGACY_SHARE_SESSION_HEADER,
  LEGACY_SHARE_TOKEN_HEADER,
  readConverterHeader,
  readErrorCodeHeader,
  setDualShareSessionHeader,
  setDualShareTokenHeader,
} from '../../sync/headers';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
});

describe('Folven Canvas branding contracts & Expand compatibility', () => {
  it('keeps persistent IndexedDB names InkOSDB and InkOSGuest-* frozen', async () => {
    expect(personalInkDb.name).toBe('InkOSDB');
    const custom = new InkOSDB();
    await custom.open();
    expect(custom.name).toBe('InkOSDB');
    custom.close();

    const guest = openGuestInkDb();
    expect(guest.db.name).toMatch(/^InkOSGuest-/);
    await guest.db.open();
    await guest.dispose();
  });

  it('parses both folven-canvas:// and legacy inkos:// deep links', () => {
    expect(parseInkOsLink('folven-canvas://s/token-1')).toEqual({ kind: 'share', token: 'token-1' });
    expect(parseInkOsLink('folven-canvas://w/ws-1')).toEqual({ kind: 'workspace', workspaceId: 'ws-1' });
    expect(parseInkOsLink('folven-canvas://open?url=https%3A%2F%2Fexample.org%2Fs%2Ftok')).toEqual({
      kind: 'share',
      token: 'tok',
      serverUrl: 'https://example.org',
    });

    expect(parseInkOsLink('inkos://s/token-1')).toEqual({ kind: 'share', token: 'token-1' });
    expect(parseInkOsLink('inkos://w/ws-1')).toEqual({ kind: 'workspace', workspaceId: 'ws-1' });
    expect(parseInkOsLink('inkos://open?url=https%3A%2F%2Fexample.org%2Fs%2Ftok')).toEqual({
      kind: 'share',
      token: 'tok',
      serverUrl: 'https://example.org',
    });
  });

  it('accepts both folven-canvas://auth/callback and inkos://auth/callback on desktop OIDC', async () => {
    expect(isSupportedOidcRedirectUri(FOLVEN_TAURI_OIDC_REDIRECT_URI, 'tauri')).toBe(true);
    expect(isSupportedOidcRedirectUri(LEGACY_TAURI_OIDC_REDIRECT_URI, 'tauri')).toBe(true);
    expect(isSupportedOidcRedirectUri('evil://auth/callback', 'tauri')).toBe(false);

    const server = 'https://sync.example.test';
    const auth = { authorizeUrl: `${server}/sign-in`, state: 'st-1', codeVerifier: 'ver-1' };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(auth)));

    for (const redirectUri of [FOLVEN_TAURI_OIDC_REDIRECT_URI, LEGACY_TAURI_OIDC_REDIRECT_URI]) {
      await startOidcAuthorize(server, redirectUri);
      const consumed = consumeOidcRedirect(new URL(`${redirectUri}?code=abc&state=${auth.state}`), 'tauri');
      expect(consumed.serverUrl).toBe(server);
      expect(consumed.payload.redirectUri).toBe(redirectUri);
      expect(consumed.payload.code).toBe('abc');
    }
  });

  it('reads X-Folven-* headers first and falls back to X-InkOS-* headers', () => {
    const both = new Headers({
      [FOLVEN_ERROR_CODE_HEADER]: 'FOLVEN_ERR',
      [LEGACY_ERROR_CODE_HEADER]: 'INKOS_ERR',
      [FOLVEN_CONVERTER_HEADER]: 'folven-lo',
      [LEGACY_CONVERTER_HEADER]: 'inkos-lo',
    });
    expect(readErrorCodeHeader(both)).toBe('FOLVEN_ERR');
    expect(readConverterHeader(both)).toBe('folven-lo');

    const legacyOnly = new Headers({
      [LEGACY_ERROR_CODE_HEADER]: 'LOGIN_REQUIRED',
      [LEGACY_CONVERTER_HEADER]: 'upstream',
    });
    expect(readErrorCodeHeader(legacyOnly)).toBe('LOGIN_REQUIRED');
    expect(readConverterHeader(legacyOnly)).toBe('upstream');

    const outgoing = new Headers();
    setDualShareTokenHeader(outgoing, 'tok-abc');
    setDualShareSessionHeader(outgoing, 'sess-xyz');
    expect(outgoing.get(FOLVEN_SHARE_TOKEN_HEADER)).toBe('tok-abc');
    expect(outgoing.get(LEGACY_SHARE_TOKEN_HEADER)).toBe('tok-abc');
    expect(outgoing.get(FOLVEN_SHARE_SESSION_HEADER)).toBe('sess-xyz');
    expect(outgoing.get(LEGACY_SHARE_SESSION_HEADER)).toBe('sess-xyz');
  });
});
