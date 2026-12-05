import { resolveLegacyConsoleLocation, type LegacyRedirectPath } from './legacy-routes';
import { ROUTE_TITLES, type RoutePath } from './route-meta';

export interface ConsoleNavigationTarget {
  to: RoutePath | LegacyRedirectPath;
  search: Record<string, string>;
}

function splitPathAndSearch(value: string): { path: string; search: string } {
  const queryIndex = value.indexOf('?');
  if (queryIndex === -1) return { path: value, search: '' };
  return {
    path: value.slice(0, queryIndex),
    search: value.slice(queryIndex + 1),
  };
}

export function resolveLegacyHashNavigation(hash: string): ConsoleNavigationTarget | null {
  if (!hash) return null;
  const withoutHash = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!withoutHash.startsWith('/')) return null;

  const { path, search } = splitPathAndSearch(withoutHash);
  const target = Object.hasOwn(ROUTE_TITLES, path)
    ? { to: path as RoutePath, search }
    : resolveLegacyConsoleLocation(path, search);
  if (!target) return null;
  return { to: target.to, search: Object.fromEntries(new URLSearchParams(target.search)) };
}

export function normalizeConsoleHref(href: string): string {
  const target = resolveLegacyHashNavigation(href);
  if (!target) return href;

  const params = new URLSearchParams(target.search);
  const query = params.toString();
  return query ? `${target.to}?${query}` : target.to;
}
