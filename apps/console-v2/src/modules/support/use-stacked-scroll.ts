import { useCallback, useRef } from 'react';

/** Scrolls a pane into view when it wraps below the pane before it, as on a phone. */
export function useStackedScroll() {
  const paneRef = useRef<HTMLDivElement>(null);
  const scrollIfStacked = useCallback(() => {
    const pane = paneRef.current;
    const previous = pane?.previousElementSibling as HTMLElement | null | undefined;
    if (pane && previous && pane.offsetTop > previous.offsetTop) pane.scrollIntoView({ block: 'start' });
  }, []);
  return { paneRef, scrollIfStacked };
}
