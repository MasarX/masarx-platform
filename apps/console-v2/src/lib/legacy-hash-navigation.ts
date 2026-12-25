import { resolveLegacyConsoleLocation, type LegacyRedirectPath } from './legacy-routes';
import { ROUTE_TITLES, type RoutePath } from './route-meta';
import { consoleSearchOptions, type ConsoleSearch } from './url-params';

/** One records list per registry resource: the only console path with a name in it. */
const RECORDS_PATH = /^\/platform\/records\/[a-z0-9_-]+$/i;

export interface ConsoleNavigationTarget {
  to: RoutePath | LegacyRedirectPath;
  search: ConsoleSearch;
  hash?: string;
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

  const fragment = withoutHash.indexOf('#');
  const anchor = fragment === -1 ? '' : withoutHash.slice(fragment + 1);
  const { path, search } = splitPathAndSearch(fragment === -1 ? withoutHash : withoutHash.slice(0, fragment));
  const target =
    Object.hasOwn(ROUTE_TITLES, path) || RECORDS_PATH.test(path)
      ? { to: path as RoutePath, search }
      : resolveLegacyConsoleLocation(path, search);
  if (!target) return null;
  return {
    to: target.to,
    search: consoleSearchOptions.parseSearch(target.search),
    ...(anchor && { hash: anchor }),
  };
}

export function consoleTargetHref({ to, search, hash }: ConsoleNavigationTarget): string {
  return `${to}${consoleSearchOptions.stringifySearch(search)}${hash ? `#${hash}` : ''}`;
}

export function normalizeConsoleHref(href: string): string {
  const target = resolveLegacyHashNavigation(href);
  return target ? consoleTargetHref(target) : href;
}
