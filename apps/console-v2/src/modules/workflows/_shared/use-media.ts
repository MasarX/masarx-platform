import { useEffect, useState } from 'react';

/** Below this width the studio and the queue show one pane at a time. */
export const NARROW_QUERY = '(max-width: 900px)';

export function useMedia(query: string): boolean {
  const read = () => (typeof window === 'undefined' ? false : (window.matchMedia?.(query)?.matches ?? false));
  const [matches, setMatches] = useState<boolean>(read);
  useEffect(() => {
    const list = window.matchMedia?.(query);
    if (!list) return undefined;
    const onChange = () => setMatches(list.matches);
    onChange();
    list.addEventListener?.('change', onChange);
    return () => list.removeEventListener?.('change', onChange);
  }, [query]);
  return matches;
}
