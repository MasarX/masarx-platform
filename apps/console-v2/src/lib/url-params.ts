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

const noSubscribe = () => () => {};

/**
 * The current URL's search and hash, re-rendering on every router navigation.
 * The router memoises route components, so a search-only navigation does not
 * re-render them; reading `window.location` during render misses it. Outside a
 * router it reads the browser URL on each render.
 */
export function useUrlSource(): UrlParamSource {
  const history = useRouter({ warn: false })?.history;
  const location = useSyncExternalStore(
    history?.subscribe ?? noSubscribe,
    () => history?.location,
    () => history?.location,
  );
  return location ? { search: location.search, hash: location.hash } : currentUrlSource();
}

export function readUrlParam(name: string, source: UrlParamSource = currentUrlSource()): string | null {
  const fromSearch = new URLSearchParams(source.search ?? '').get(name)?.trim();
  if (fromSearch) return fromSearch;

  const fromHash = new URLSearchParams(hashQuery(source.hash)).get(name)?.trim();
  return fromHash || null;
}
