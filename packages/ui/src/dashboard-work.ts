import type { SupabaseClient } from "@supabase/supabase-js";
import { getUiDefaults } from "@masarx/config";
import { MAX_WORK_COUNT_TILES } from "./work-count-tiles";

// A navigation row can name a workbench without naming the list it reads.
// Never pass the workbench name or a URL parameter to a resource RPC.
const queues = [
  {
    key: "unassigned",
    resource: "route_plans",
    paths: ["/operate/route-plans", "/resources/route-plans"],
    filters: {},
  },
  {
    key: "exceptions",
    resource: "dispatch_exception_review",
    paths: [
      "/operations/exceptions/dispatch_exception_review",
      "/operate/exceptions",
      "/operations/exceptions",
      "/resources/exceptions",
    ],
    filters: {},
  },
  {
    key: "settlements",
    resource: "settlement_batches",
    paths: ["/finance/settlements", "/resources/settlements"],
    filters: { status: "locked" },
  },
  {
    key: "cod",
    resource: "cod_entries",
    paths: ["/finance/cod", "/resources/cod", "/marketplace/cod-reconciliation"],
    filters: { needs_reconciliation: true },
  },
] as const;

type Queue = (typeof queues)[number];
type Client = SupabaseClient<any, any, any>;
type Row = Record<string, unknown> & { metadata?: { tracking?: unknown } };
type WorkScope = {
  type: string;
  id?: string | null;
  tenant?: string | null;
  timeZone?: string | null;
};
type WorkPage = { path: string; resourceKey?: string | null };
type RegistryEntry = { filters?: unknown };

export function visibleWorkQueues(
  pages: WorkPage[],
  readable: (key: string) => RegistryEntry | null,
  scope: WorkScope,
) {
  if (!["platform", "tenant", "client", "sender"].includes(scope.type)) return [];
  if (scope.type === "platform" && !scope.tenant) return [];
  if (["client", "sender"].includes(scope.type) && !scope.id) return [];
  return queues
    .filter(({ key, resource, paths, filters }) => {
      if (key === "unassigned" && !["tenant", "platform"].includes(scope.type)) return false;
      const entry = readable(resource);
      if (!entry) return false;
      const required = Object.keys(filters);
      // The COD shortcut has no tenant parameter. A platform lens must use
      // the registry filter for both metrics and rows, or omit this queue.
      if (scope.type === "platform" && key !== "unassigned") {
        required.push("organization_id");
      }
      if (
        !required.every(
          (name) =>
            Array.isArray(entry.filters) && entry.filters.some((f) => f?.key === name && f.op === "eq"),
        )
      )
        return false;
      return pages.some(({ path, resourceKey }) => {
        const pathname = (path.split(/[?#]/, 1)[0] ?? "").replace(/^\/(console|portal)\//, "/");
        return resourceKey === resource || paths.some((p) => p === pathname);
      });
    })
    .slice(0, MAX_WORK_COUNT_TILES);
}

const limit = getUiDefaults().pagination.defaultPageSize;

function workRows(data: unknown): Row[] {
  if (!Array.isArray(data) || data.some((row) => !row || typeof row !== "object" || Array.isArray(row))) {
    throw new Error("Invalid work list");
  }
  return data;
}

async function readQueue(client: Client, queue: Queue, scope: WorkScope, at: string, offset?: number) {
  const { key, resource, filters } = queue;
  const lens = scope.type === "platform" ? scope.tenant : null;
  const head = offset === undefined;
  if (key !== "unassigned") {
    const args = {
      p_resource: resource,
      p_filters: lens ? { ...filters, organization_id: lens } : filters,
    };
    if (!head) {
      const { data, error } = await client.rpc("ui_list_resource_v1", {
        ...args,
        p_limit: limit,
        p_offset: offset,
        p_sort: null,
      });
      if (error) throw new Error("Work list unavailable");
      return { count: data.total, items: workRows(data.items) };
    }
    const shortcut = key === "cod" && !lens;
    const { data, error } = shortcut
      ? await client.rpc("ui_cod_to_reconcile_count_v1")
      : await client.rpc("ui_resource_metrics_v1", {
          ...args,
          p_columns: [null],
        });
    return { count: error ? null : shortcut ? data : data?.total, items: [] };
  }

  // This RPC is VOLATILE. Send the JSON object by POST even for a
  // count, requesting just one ordinal and the exact Content-Range.
  if (!scope.timeZone) throw new Error("Work day unavailable");
  const planned_date = new Intl.DateTimeFormat("sv-SE", {
    timeZone: scope.timeZone,
    dateStyle: "short",
  }).format(new Date(at));
  const p_input = {
    planned_date,
    inputs: { wave_selection: {} },
    ...(lens ? { organization_id: lens } : {}),
  };
  const request = client
    .rpc("ui_route_plan_delivery_wave_candidates_v1", { p_input }, { count: "exact" })
    .select(head ? "sequence_order" : "shipment_id,tracking_number,promised_window_start_at")
    .order("sequence_order");
  const { data, count, error } = await (head ? request.limit(1) : request.range(offset, offset + limit - 1));
  if (error) throw new Error("Work read unavailable");
  return { count, items: head ? [] : workRows(data) };
}

export async function loadDashboardWork(
  client: Client,
  selected: Queue[],
  scope: WorkScope,
  search: Record<string, unknown>,
  now = new Date(),
) {
  const active = selected.find((queue) => queue.key === search.work);
  const stamp =
    typeof search.at === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(search.at)
      ? Date.parse(search.at)
      : NaN;
  const at =
    active?.key === "unassigned" && Number.isFinite(stamp) && stamp <= now.getTime()
      ? new Date(stamp).toISOString()
      : now.toISOString();
  const offset =
    typeof search.offset === "string" || typeof search.offset === "number" ? Number(search.offset) : 0;
  const start = Number.isSafeInteger(offset) && offset > 0 && offset <= 2147483647 ? offset : 0;
  const href = (key: string, position = 0) =>
    `?work=${key}${key === "unassigned" ? "&at=" + encodeURIComponent(at) : ""}&offset=${position}`;
  const reads = await Promise.allSettled(
    selected.map((queue) => readQueue(client, queue, scope, at, queue === active ? start : undefined)),
  );
  const counts = selected.map(({ key }, index) => {
    const result = reads[index];
    return {
      key,
      href: href(key),
      count: result?.status === "fulfilled" ? result.value.count : null,
    };
  });
  const result = active && reads[selected.indexOf(active)];
  const page = result?.status === "fulfilled" ? result.value : null;
  return {
    counts,
    list: active
      ? {
          key: active.key,
          items: page?.items ?? null,
          previous: start > 0 ? href(active.key, Math.max(0, start - limit)) : null,
          next:
            page && page.items.length && start + page.items.length < page.count
              ? href(active.key, start + page.items.length)
              : null,
        }
      : null,
    unavailable: counts.some(({ count }) => !Number.isSafeInteger(count) || count < 0),
  };
}
