export type LibraryRouteFilter =
  | { kind: 'all' | 'trash' | 'starred' | 'recent' | 'shared' }
  | { kind: 'folder'; folderId: string };

export type AppRoute =
  | { kind: 'library'; filter: LibraryRouteFilter }
  | { kind: 'workspace'; workspaceId: string }
  | { kind: 'share'; token: string };

function decodeSegment(value: string): string | null {
  try { return decodeURIComponent(value) || null; } catch { return null; }
}

export function parsePathname(pathname: string): AppRoute {
  const path = pathname.replace(/\/$/, '') || '/';
  const match = /^\/(folder|w|s)\/([^/]+)$/.exec(path);
  if (match) {
    const id = decodeSegment(match[2]);
    if (id) {
      if (match[1] === 'w') return { kind: 'workspace', workspaceId: id };
      if (match[1] === 's') return { kind: 'share', token: id };
      return { kind: 'library', filter: { kind: 'folder', folderId: id } };
    }
  }
  if (['/trash', '/starred', '/recent', '/shared'].includes(path)) {
    return { kind: 'library', filter: { kind: path.slice(1) as 'trash' | 'starred' | 'recent' | 'shared' } };
  }
  return { kind: 'library', filter: { kind: 'all' } };
}

export function routeToPathname(route: AppRoute): string {
  if (route.kind === 'workspace') return `/w/${encodeURIComponent(route.workspaceId)}`;
  if (route.kind === 'share') return `/s/${encodeURIComponent(route.token)}`;
  if (route.filter.kind === 'folder') return `/folder/${encodeURIComponent(route.filter.folderId)}`;
  return route.filter.kind === 'all' ? '/' : `/${route.filter.kind}`;
}

export function isExplicitDeepRoute(pathname: string): boolean {
  return routeToPathname(parsePathname(pathname)) !== '/';
}

export function resolveInitialStartupRoute({ pathname, startupBehavior = 'restore_last', lastWorkspaceId, validWorkspaceIds }: {
  pathname: string;
  startupBehavior?: 'restore_last' | 'always_bookshelf';
  lastWorkspaceId?: string | null;
  validWorkspaceIds: Iterable<string>;
}): AppRoute & { shouldReplaceUrl: boolean } {
  if (isExplicitDeepRoute(pathname)) return { ...parsePathname(pathname), shouldReplaceUrl: false };
  if (pathname === '/' && startupBehavior === 'restore_last' && lastWorkspaceId && new Set(validWorkspaceIds).has(lastWorkspaceId)) {
    return { kind: 'workspace', workspaceId: lastWorkspaceId, shouldReplaceUrl: true };
  }
  return { kind: 'library', filter: { kind: 'all' }, shouldReplaceUrl: false };
}

export function writeRouteHistory(route: AppRoute, replace = false): void {
  const pathname = routeToPathname(route);
  if (window.location.pathname === pathname) return;
  if (replace) window.history.replaceState(null, '', pathname);
  else window.history.pushState(null, '', pathname);
}
