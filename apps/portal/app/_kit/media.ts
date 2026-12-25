"use client";

import * as React from "react";

function useMedia(query: string, onServer: boolean) {
  const subscribe = React.useCallback(
    (notify: () => void) => {
      const media = window.matchMedia?.(query);
      media?.addEventListener("change", notify);
      return () => media?.removeEventListener("change", notify);
    },
    [query]
  );
  return React.useSyncExternalStore(
    subscribe,
    () => window.matchMedia?.(query)?.matches ?? onServer,
    () => onServer
  );
}

export const useIsPhone = () => useMedia("(max-width: 767px)", false);
/** Room for a side panel next to a list. */
export const useIsWide = () => useMedia("(min-width: 1200px)", true);
