"use client";

import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createUiClient } from "@masarx/api";

type Shipment = Record<string, unknown>;

let waiting: { id: string; done: (row: Shipment | null) => void; fail: (error: unknown) => void }[] = [];

/** Labels carry only a shipment id. Rows drawn together ask together: one read for the whole page. */
function loadShipment(id: string) {
  return new Promise<Shipment | null>((done, fail) => {
    waiting.push({ id, done, fail });
    if (waiting.length > 1) return;
    window.setTimeout(async () => {
      const batch = waiting;
      waiting = [];
      const ids = [...new Set(batch.map((entry) => entry.id))];
      try {
        const answer = await createUiClient().listResource(
          "shipment_directory",
          { type: "group", op: "and", rules: [{ type: "rule", key: "id", op: "eq", value: ids.length === 1 ? ids[0] : ids }] },
          ids.length
        );
        const rows = new Map((answer.items ?? []).map((row) => [String(row.id), row as Shipment]));
        batch.forEach((entry) => entry.done(rows.get(entry.id) ?? null));
      } catch (error) {
        batch.forEach((entry) => entry.fail(error));
      }
    }, 10);
  });
}

const keyOf = (id: string) => ["portal-label-shipment", id];

export function useShipment(id: string) {
  return useQuery({ queryKey: keyOf(id), enabled: Boolean(id), staleTime: 60_000, queryFn: () => loadShipment(id) }).data ?? null;
}

/** For titles and export, which read plain values. The list draws again when the names arrive. */
export function useLoadedShipment() {
  const client = useQueryClient();
  const [, redraw] = React.useReducer((count: number) => count + 1, 0);
  React.useEffect(
    () =>
      client.getQueryCache().subscribe((event) => {
        if (event.type === "updated" && event.action.type === "success" && event.query.queryKey[0] === keyOf("")[0]) redraw();
      }),
    [client]
  );
  return (id: string) => client.getQueryData<Shipment | null>(keyOf(id)) ?? null;
}
