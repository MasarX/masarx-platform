"use client";

import * as React from "react";
import { createUiClient } from "@masarx/api";
import { usePortal } from "../../_kit/client";
import { record, text, type NameKind } from "./resource-spec";

/** Stands where a name will be, for the moment it takes to read it. */
export const LOADING_NAME = "…";

type Loaded = Record<string, string>;
type Loader = { needs: string; load: (ids: string[], organizationId: string | null) => Promise<Loaded> };

const DIRECTORY = 200;

/** Most lists cannot be asked for by id, so small directories are read once and the rest one record at a time. */
const byId = (kind: NameKind, resource: string, needs: string, label: (row: Record<string, unknown>) => string, how: "ids" | "directory" | "records"): Loader => ({
  needs,
  load: async (ids) => {
    const ui = createUiClient();
    const named = (rows: Record<string, unknown>[]) => Object.fromEntries(rows.map((row) => [`${kind}:${String(row.id)}`, label(row)]));
    const names =
      how === "ids" ? named((await ui.listResource(resource, { id: ids }, ids.length, 0, null)).items)
        : how === "directory" ? named((await ui.listResource(resource, {}, DIRECTORY, 0, null)).items)
          : {};
    const missing = how === "ids" ? [] : ids.filter((id) => !(`${kind}:${id}` in names));
    const found = await Promise.all(missing.map((id) => ui.getResource(resource, id).catch(() => null)));
    return { ...names, ...named(found.filter((row) => row !== null) as Record<string, unknown>[]) };
  },
});

// Route people and branches come from one call that every person who may see routes can make.
const run: Loader = {
  needs: "routes.read",
  load: async (ids) => {
    const labels = await createUiClient().rpc<Record<string, Record<string, unknown>>>("pickup_relationship_labels_v1", {
      p_shipment_ids: [],
      p_route_run_ids: ids,
    });
    return Object.fromEntries(
      Object.entries(labels ?? {}).flatMap(([key, value]) => {
        const id = key.replace(/^route:/, "");
        return [
          [`run_driver:${id}`, text(value.driver_label)],
          [`run_vehicle:${id}`, text(value.vehicle_label)],
          [`run_branch:${id}`, text(value.branch_label)],
        ];
      })
    );
  },
};

const LOADERS: Record<NameKind, Loader> = {
  branch: byId("branch", "branches", "branches.read", (row) => text(row.name) || text(row.code), "directory"),
  user: byId("user", "users", "users.read", (row) => text(row.full_name) || text(row.email), "directory"),
  client: byId("client", "clients", "clients.read", (row) => text(row.name), "directory"),
  sender: byId("sender", "senders", "senders.read", (row) => text(row.brand_name) || text(row.name), "directory"),
  zone: byId("zone", "zones", "zones.read", (row) => text(row.name), "directory"),
  shipment: byId("shipment", "shipment_directory", "shipments.read", (row) => text(row.tracking_number), "ids"),
  route: byId("route", "routes", "routes.read", (row) => text(record(row.metadata).name), "records"),
  transfer: byId("transfer", "warehouse_transfers", "warehouse_transfers.read", (row) => text(row.transfer_code), "records"),
  recipient: byId("recipient", "recipients", "recipients.read", (row) => text(row.name), "records"),
  unit: byId("unit", "handling_units", "handling_units.read", (row) => text(row.code), "records"),
  vehicle: {
    needs: "fleet.write",
    load: async (_ids, organizationId) => {
      if (!organizationId) return {};
      const options = await createUiClient().rpc<{ vehicles?: { value: string; label: string }[] }>("pickup_assignment_options_v1", {
        p_organization_id: organizationId,
        p_limit: 250,
      });
      return Object.fromEntries((options?.vehicles ?? []).map((vehicle) => [`vehicle:${vehicle.value}`, vehicle.label]));
    },
  },
  run_driver: run,
  run_vehicle: run,
  run_branch: run,
};

const BATCH = 100;
const nameless = (keys: string[]): Loaded => Object.fromEntries(keys.map((key) => [key, ""]));

/**
 * Names for the ids on the page: `name("branch", id)` gives the name, `LOADING_NAME` while it is read, and "" when it
 * cannot be known, so a page never shows a made-up number first and the name after it.
 * Ids asked for together are read together, and only when the person may read that list.
 */
export function useNames() {
  const { can, organization } = usePortal();
  const [known, setKnown] = React.useState<Loaded>({});
  const asked = React.useRef(new Set<string>());
  const waiting = React.useRef(new Map<Loader, Set<string>>());
  const timer = React.useRef<number | null>(null);
  const alive = React.useRef(true);
  React.useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const flush = React.useCallback(() => {
    timer.current = null;
    const work = [...waiting.current];
    waiting.current = new Map();
    for (const [loader, wanted] of work) {
      const all = [...new Set([...wanted].map((key) => key.slice(key.indexOf(":") + 1)))];
      for (let index = 0; index < all.length; index += BATCH) {
        const ids = all.slice(index, index + BATCH);
        const keys = [...wanted].filter((key) => ids.includes(key.slice(key.indexOf(":") + 1)));
        loader.load(ids, organization?.id ?? null).then(
          (names) => alive.current && setKnown((current) => ({ ...current, ...nameless(keys), ...names })),
          () => alive.current && setKnown((current) => ({ ...current, ...nameless(keys) }))
        );
      }
    }
  }, [organization?.id]);

  return React.useCallback(
    (kind: NameKind, id: unknown): string => {
      const value = text(id);
      if (!value) return "";
      const key = `${kind}:${value}`;
      if (key in known) return known[key]!;
      const loader = LOADERS[kind];
      if (!can(loader.needs)) return "";
      if (typeof window !== "undefined" && !asked.current.has(key)) {
        asked.current.add(key);
        waiting.current.set(loader, (waiting.current.get(loader) ?? new Set()).add(key));
        timer.current ??= window.setTimeout(flush, 20);
      }
      return LOADING_NAME;
    },
    [can, flush, known]
  );
}

export type NameOf = ReturnType<typeof useNames>;
