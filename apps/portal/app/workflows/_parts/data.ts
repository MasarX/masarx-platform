"use client";

import { useQuery } from "@tanstack/react-query";
import { createUiClient } from "@masarx/api";
import { usePortal } from "../../_kit/client";
import { listAllResources } from "../../../../../packages/ui/src/resource-list-utils";

export type Rec = Record<string, unknown>;

export const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** Everything here sits under "resource", the key the shared workflow panels refresh after a change. */
export const workflowsKey = ["resource", "workflow_templates", "portal-all"] as const;

/** Workflow names are not on a run or a trigger, so the lists read all workflows once and look names up. */
export function useWorkflows() {
  const { can } = usePortal();
  return useQuery({
    queryKey: workflowsKey,
    enabled: can("workflow_runs.read"),
    queryFn: async () =>
      (await listAllResources(createUiClient(), "workflow_templates", {}, 200, { key: "created_at", direction: "desc" })).items ?? [],
  });
}

type Batch = { ids: Set<string>; result: Promise<Map<string, Rec>> };
const batches = new Map<string, Batch>();

/** Rows drawn together ask for their related record in one request. */
function loadTogether(resource: string, id: string): Promise<Rec | null> {
  let batch = batches.get(resource);
  if (!batch) {
    const ids = new Set<string>();
    batch = {
      ids,
      result: new Promise<void>((resolve) => setTimeout(resolve, 20)).then(async () => {
        batches.delete(resource);
        const list = await createUiClient().listResource(resource, { id: [...ids] }, ids.size, 0);
        return new Map((list.items ?? []).map((row) => [String(row.id), row]));
      }),
    };
    batches.set(resource, batch);
  }
  batch.ids.add(id);
  return batch.result.then((rows) => rows.get(id) ?? null);
}

/** A related record by id. Null when it is missing or this person may not read it. */
export function useRelated(resource: string, id: unknown): Rec | null {
  const key = text(id);
  const { data } = useQuery({
    queryKey: ["portal-related", resource, key],
    enabled: Boolean(key),
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: () => loadTogether(resource, key),
  });
  return data ?? null;
}
