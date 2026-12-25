// A driver's own route views (filters, sort and grouping), kept on the phone.
// Signing out clears the store that holds them.

import * as React from "react";
import type { KeyValueStore } from "@masarx/mobile-core";

import {
  MOBILE_V2_ROUTE_DEFAULT_VIEWS,
  MOBILE_V2_ROUTE_GROUP_OPTIONS,
  MOBILE_V2_ROUTE_SORT_OPTIONS,
  type MobileV2RouteListView,
} from "./mobile-v2-tasks-views";

const STORE_KEY = "mobile.v2.route_views";
const ID_PREFIX = "custom-";
const STATUSES: ReadonlyArray<string> = ["done", "current", "pending", "sla", "failed", "partial"];

export type MobileV2RouteViewSettings = Pick<
  MobileV2RouteListView,
  "statusFilter" | "codOnly" | "fragileOnly" | "reattemptOnly" | "sort" | "group"
>;

export function isMobileV2CustomRouteView(view: Pick<MobileV2RouteListView, "id">): boolean {
  return view.id.startsWith(ID_PREFIX);
}

/** Reads stored views and drops anything this version cannot apply. */
export function parseMobileV2RouteSavedViews(raw: unknown): ReadonlyArray<MobileV2RouteListView> {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry: unknown): MobileV2RouteListView[] => {
    if (entry === null || typeof entry !== "object") return [];
    const row = entry as Record<string, unknown>;
    const sort = MOBILE_V2_ROUTE_SORT_OPTIONS.find((o) => o.key === row.sort)?.key;
    const group = MOBILE_V2_ROUTE_GROUP_OPTIONS.find((o) => o.key === row.group)?.key;
    const name = typeof row.name === "string" ? row.name.trim() : "";
    if (typeof row.id !== "string" || !row.id.startsWith(ID_PREFIX) || name === "" || sort === undefined || group === undefined) {
      return [];
    }
    return [{
      id: row.id,
      name,
      emoji: "⭐",
      builtin: false,
      statusFilter: (Array.isArray(row.statusFilter) ? row.statusFilter : [])
        .filter((s): s is MobileV2RouteListView["statusFilter"][number] => STATUSES.includes(s as string)),
      codOnly: row.codOnly === true,
      fragileOnly: row.fragileOnly === true,
      reattemptOnly: row.reattemptOnly === true,
      sort,
      group,
    }];
  });
}

export function mobileV2RouteViewDiffers(view: MobileV2RouteViewSettings, current: MobileV2RouteViewSettings): boolean {
  const statuses = (value: MobileV2RouteViewSettings): string => [...value.statusFilter].sort().join();
  return (
    statuses(view) !== statuses(current)
    || view.codOnly !== current.codOnly
    || view.fragileOnly !== current.fragileOnly
    || view.reattemptOnly !== current.reattemptOnly
    || view.sort !== current.sort
    || view.group !== current.group
  );
}

export interface MobileV2RouteSavedViews {
  readonly views: ReadonlyArray<MobileV2RouteListView>;
  /** Resolves with the stored view; rejects when the phone could not store it. */
  readonly save: (name: string, settings: MobileV2RouteViewSettings) => Promise<MobileV2RouteListView>;
  readonly remove: (id: string) => Promise<void>;
}

/** Built-in views plus the driver's own. With no store, own views last until the app closes. */
export function useMobileV2RouteSavedViews(store: KeyValueStore | null): MobileV2RouteSavedViews {
  const [custom, setCustom] = React.useState<ReadonlyArray<MobileV2RouteListView>>([]);
  React.useEffect(() => {
    if (store === null) return undefined;
    let active = true;
    void store.get(STORE_KEY).then(
      (raw) => { if (active) setCustom(parseMobileV2RouteSavedViews(raw)); },
      () => undefined,
    );
    return () => { active = false; };
  }, [store]);
  const write = React.useCallback(
    async (change: (current: ReadonlyArray<MobileV2RouteListView>) => ReadonlyArray<MobileV2RouteListView>) => {
      const next = change(store === null ? custom : parseMobileV2RouteSavedViews(await store.get(STORE_KEY)));
      if (store !== null) await store.set(STORE_KEY, next);
      setCustom(next);
    },
    [custom, store],
  );
  const save = React.useCallback<MobileV2RouteSavedViews["save"]>(async (name, settings) => {
    const view: MobileV2RouteListView = {
      id: `${ID_PREFIX}${Date.now()}`,
      name: name.trim(),
      emoji: "⭐",
      builtin: false,
      statusFilter: [...settings.statusFilter],
      codOnly: settings.codOnly,
      fragileOnly: settings.fragileOnly,
      reattemptOnly: settings.reattemptOnly,
      sort: settings.sort,
      group: settings.group,
    };
    await write((current) => [...current, view]);
    return view;
  }, [write]);
  const remove = React.useCallback(
    (id: string) => write((current) => current.filter((view) => view.id !== id)),
    [write],
  );
  const views = React.useMemo(() => [...MOBILE_V2_ROUTE_DEFAULT_VIEWS, ...custom], [custom]);
  return { views, save, remove };
}
