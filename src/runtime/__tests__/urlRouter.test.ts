// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isExplicitDeepRoute, parsePathname, resolveInitialStartupRoute, routeToPathname, writeRouteHistory } from '../urlRouter';

afterEach(() => { vi.restoreAllMocks(); window.history.replaceState(null, '', '/'); });

describe('URL routing', () => {
  it.each(['/', '/folder/a%20b', '/trash', '/starred', '/recent', '/shared', '/w/a%20b', '/s/token'])('round trips %s', (path) => {
    expect(routeToPathname(parsePathname(path))).toBe(path);
    expect(isExplicitDeepRoute(path)).toBe(path !== '/');
  });
  it('decodes typed identifiers and handles invalid paths safely', () => {
    expect(parsePathname('/folder/a%20b')).toEqual({ kind: 'library', filter: { kind: 'folder', folderId: 'a b' } });
    expect(parsePathname('/w/%broken')).toEqual({ kind: 'library', filter: { kind: 'all' } });
    expect(isExplicitDeepRoute('/unknown')).toBe(false);
  });
  it.each(['/w/deep', '/s/deep', '/folder/deep', '/trash', '/starred', '/recent', '/shared'])('gives %s priority over the last workspace', (pathname) => {
    expect(resolveInitialStartupRoute({ pathname, lastWorkspaceId: 'last', validWorkspaceIds: ['last'] }))
      .toEqual({ ...parsePathname(pathname), shouldReplaceUrl: false });
  });
  it('restores a valid last workspace by replacing the root entry', () => {
    const replace = vi.spyOn(window.history, 'replaceState');
    const push = vi.spyOn(window.history, 'pushState');
    const route = resolveInitialStartupRoute({ pathname: '/', lastWorkspaceId: 'last', validWorkspaceIds: ['last'] });
    writeRouteHistory(route, route.shouldReplaceUrl);
    expect(route).toEqual({ kind: 'workspace', workspaceId: 'last', shouldReplaceUrl: true });
    expect(replace).toHaveBeenCalledWith(null, '', '/w/last');
    expect(push).not.toHaveBeenCalled();
  });
  it('opens the bookshelf for the explicit preference and unavailable last workspaces', () => {
    for (const options of [{ startupBehavior: 'always_bookshelf' as const, validWorkspaceIds: ['last'] }, { validWorkspaceIds: [] }]) {
      expect(resolveInitialStartupRoute({ pathname: '/', lastWorkspaceId: 'last', ...options }))
        .toEqual({ kind: 'library', filter: { kind: 'all' }, shouldReplaceUrl: false });
    }
  });
  it('skips redundant pushes and applies popstate routes without pushing again', () => {
    const push = vi.spyOn(window.history, 'pushState');
    writeRouteHistory({ kind: 'workspace', workspaceId: 'first' });
    writeRouteHistory({ kind: 'workspace', workspaceId: 'first' });
    expect(push).toHaveBeenCalledTimes(1);
    let received = parsePathname(location.pathname);
    const pop = () => { received = parsePathname(location.pathname); };
    window.addEventListener('popstate', pop);
    window.history.replaceState(null, '', '/trash');
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(received).toEqual({ kind: 'library', filter: { kind: 'trash' } });
    expect(push).toHaveBeenCalledTimes(1);
    window.removeEventListener('popstate', pop);
  });
});
