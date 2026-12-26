"use client";

import * as React from "react";
import { removeUnownedListPrefs } from "./list-prefs-key";

export type PortalContext = {
  basePath: string;
  /** The organization's zone: typed times, days, cut-offs and periods. */
  timeZone: string;
  /** The zone the person reads times in; the organization's when left out. */
  displayTimeZone?: string;
  userId: string | null;
  organization: { id: string; name: string | null } | null;
  /** platform, client, sender, provider...; null when the whole organization is in view. */
  scopeType: string | null;
  scopeId: string | null;
  capabilities: string[];
};

const Context = React.createContext<PortalContext | null>(null);

export function PortalContextProvider({ value, children }: { value: PortalContext; children: React.ReactNode }) {
  React.useEffect(removeUnownedListPrefs, []);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

/** Who is signed in and where the Portal is mounted. `can` only decides what to show; the server decides access. */
export function usePortal() {
  const context = React.useContext(Context);
  if (!context) throw new Error("usePortal needs a page made with portalPage");
  return React.useMemo(
    () => ({
      ...context,
      displayTimeZone: context.displayTimeZone ?? context.timeZone,
      href: (path: string) => `${context.basePath}${path}` || "/",
      can: (capability: string) => context.capabilities.includes("*") || context.capabilities.includes(capability),
    }),
    [context]
  );
}
