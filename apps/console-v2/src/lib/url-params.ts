import { useSyncExternalStore } from 'react';
import { useRouter } from '@tanstack/react-router';

export type ConsoleSearch = Record<string, string | string[]>;

// Console links carry URLSearchParams strings, including IDs that look like JSON.
// Keep that contract in both directions so router updates and bookmarks agree.
export const consoleSearchOptions = {
  parseSearch(search: string): ConsoleSearch {
    const result: ConsoleSearch = Object.create(null);
    for (const [key, value] of new URLSearchParams(search)) {
      const previous = result[key];
      if (previous === undefined) result[key] = value;
      else if (Array.isArray(previous)) previous.push(value);
      else result[key] = [previous, value];
    }
    return result;
  },
  stringifySearch(search: ConsoleSearch): string {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(search)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const item of value) params.append(key, item);
      } else {
        params.set(key, value);
      }
    }
    return params.size ? `?${params}` : '';
  },
};

export type UrlParamSource = {
  search?: string;
  hash?: string;
};

function currentUrlSource(): UrlParamSource {
  if (typeof window === 'undefined') return { search: '', hash: '' };
  return { search: window.location.search, hash: window.location.hash };
}

function hashQuery(hash: string | undefined): string {
  if (!hash?.includes('?')) return '';
  return hash.slice(hash.indexOf('?') + 1);
}

function subscribeToBrowserHistory(onChange: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener('popstate', onChange);
  return () => window.removeEventListener('popstate', onChange);
}

function browserUrlKey(): string {
  const { search, hash } = currentUrlSource();
  return `${search ?? ''}${hash ?? ''}`;
}

/**
 * The current URL's search and hash, re-rendering on every router navigation.
 * The router memoises route components, so a search-only navigation does not
 * re-render them; reading `window.location` during render misses it. Outside a
 * router it reads the browser URL and re-renders on `popstate`.
 */
export function useUrlSource(): UrlParamSource {
  const history = useRouter({ warn: false })?.history;
  const location = useSyncExternalStore(
    history?.subscribe ?? subscribeToBrowserHistory,
    () => history?.location ?? browserUrlKey(),
    () => history?.location ?? '',
  );
  return typeof location === 'object' ? { search: location.search, hash: location.hash } : currentUrlSource();
}

/**
 * Sets (or, with null, removes) one search param as a new history entry. Router
 * history and `useUrlSource` both follow the dispatched `popstate`.
 */
export function pushUrlParam(name: string, value: string | null): void {
  if (typeof window === 'undefined') return;
  const params = new URLSearchParams(window.location.search);
  if (value) params.set(name, value);
  else params.delete(name);
  const query = params.toString();
  const nextUrl = `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`;
  window.history.pushState(null, '', nextUrl);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

/** The record an address points at: `?focus=`, or `?id=` in links made by the old Console. */
export function readFocusParam(source?: UrlParamSource): string | null {
  return readUrlParam('focus', source) ?? readUrlParam('id', source);
}

export function readUrlParam(name: string, source: UrlParamSource = currentUrlSource()): string | null {
  const fromSearch = new URLSearchParams(source.search ?? '').get(name)?.trim();
  if (fromSearch) return fromSearch;

  const fromHash = new URLSearchParams(hashQuery(source.hash)).get(name)?.trim();
  return fromHash || null;
}
