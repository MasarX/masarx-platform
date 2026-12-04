import { useSyncExternalStore } from 'react';
import { useRouter } from '@tanstack/react-router';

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
