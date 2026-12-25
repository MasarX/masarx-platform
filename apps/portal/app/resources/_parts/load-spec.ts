import "server-only";
import { createUiServerClient } from "@masarx/api/server";
import {
  normalizeUiScope,
  resolveImportCapability,
  resolveImportEnabled,
  type UiCommandDefinition,
  type UiReadRegistry,
  type UiReadResource,
} from "@masarx/api";
import { canCreateResource, hasCapability, isResourceReadScopeAllowed, resolveCapabilitySet } from "../../../../../packages/ui/src/capabilities";
import { fetchCommandRegistry } from "../../../../../packages/ui/src/command-registry";
import { resolveCommandHref } from "../../../../../packages/ui/src/command-utils";
import { resolveRowDisplayText } from "../../../../../packages/ui/src/i18n";
import { matchesResourceCategory } from "../../../../../packages/ui/src/resource-actions-core";
import { resolveColumns, suggestResourceKeys, type ResourceColumn } from "../../../../../packages/ui/src/resource-page-utils";
import {
  buildFilterTreeFromFlat,
  decodeFilterTree,
  flattenSearchParams,
  normalizeFilterNode,
  resolveFilterKeys,
} from "../../../../../packages/ui/src/resource-query";
import { extractLookupLabelMaps } from "../../../../../packages/ui/src/resource-utils";
import { buildHref } from "../../../../../packages/ui/src/url";
import type { AppViewContextWithConfig } from "../../../../shared/app-layout";
import type { ListRule } from "../../_kit/workbench-state";
import type { RelatedList, ResourceSpec, SearchParams } from "./resource-spec";

/** Address words that are the page's own, never list filters. */
const RESERVED = new Set(["id", "detail_open", "detail_layout", "limit", "offset", "page", "paging_mode", "sort", "direction", "view", "filters", "q", "open", "list", "lane"]);

/** Replaced by the assign form, a duplicate of another action, or missing the input it always needs. */
const NOT_OFFERED = new Set([
  "routes.assign", "routes.reassign", "route_runs.assign", "route_runs.confirm_departure", "route_stops.reassign", "route_plans.rebalance",
]);

/** Lists that belong to a record but that the registry does not connect. */
const ALSO_RELATED: Record<string, Record<string, unknown>[]> = {
  route_plans: [{ resource: "routes", filter_key: "route_plan_id", from: "id" }],
};

export type SpecResult =
  | { state: "ready"; spec: ResourceSpec; related: (record: Record<string, unknown>) => Promise<RelatedList[]> }
  | { state: "unknown"; suggestions: { key: string; label: string }[] }
  | { state: "denied" };

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

function isUsable(command: UiCommandDefinition, basePath: string) {
  if (NOT_OFFERED.has(command.key)) return false;
  return Boolean(
    command.execution?.rpc || command.execution?.binding_key || command.binding_key || command.workflow_key || resolveCommandHref(command, basePath, "portal")
  );
}

const filterKeys = (resource: UiReadResource) =>
  (resource.filters ?? []).flatMap((filter) => (filter.key ? [{ key: filter.key, op: String(filter.op ?? "eq") }] : []));

async function withLookupLabels(ui: ReturnType<typeof createUiServerClient>, columns: ResourceColumn[]) {
  const category = (column: ResourceColumn) => {
    const value = column.formatOptions?.lookup_category;
    return typeof value === "string" && value && !column.formatOptions?.lookup_labels ? value : null;
  };
  const categories = [...new Set(columns.flatMap((column) => category(column) ?? []))];
  const maps = new Map(
    await Promise.all(
      categories.map(async (key) => [key, extractLookupLabelMaps((await ui.listLookupValues(key).catch(() => [])) ?? [])] as const)
    )
  );
  return columns.map((column) => {
    const found = maps.get(category(column) ?? "");
    return found
      ? { ...column, formatOptions: { ...column.formatOptions, lookup_labels: found.lookupLabels, lookup_labels_ar: found.lookupLabelsAr } }
      : column;
  });
}

function addressRules(params: SearchParams, resource: UiReadResource): ListRule[] {
  const tree = decodeFilterTree(first(params.filters));
  if (tree) return [tree as unknown as ListRule];
  const allowed = resolveFilterKeys(resource.filters);
  const flat = Object.fromEntries(
    flattenSearchParams(params).filter(([key, value]) => !RESERVED.has(key) && allowed.has(key) && value.trim()).map(([key, value]) => [key, value.trim()])
  );
  const built = Object.keys(flat).length ? buildFilterTreeFromFlat(flat, resource.filters) : null;
  return built ? [built as unknown as ListRule] : [];
}

/** Reads the registry, the actions and the shared views of one resource. A failed registry read throws to the page's retry screen. */
export async function loadSpec(context: AppViewContextWithConfig, key: string, params: SearchParams, listPath: string): Promise<SpecResult> {
  const { me, locale } = context;
  const basePath = context.safeBasePath ?? "";
  const ui = createUiServerClient();
  const registry: UiReadRegistry = await ui.readRegistry();
  const resources = registry?.resources ?? [];
  const labelOf = (entry: UiReadResource) => resolveRowDisplayText(entry.label?.trim() || entry.key.replace(/_/g, " "), entry.label_ar, locale);
  const resource = resources.find((entry) => entry.key === key);
  if (!resource) {
    return {
      state: "unknown",
      suggestions: suggestResourceKeys(key, resources).flatMap((suggestion) => {
        const match = resources.find((entry) => entry.key === suggestion);
        return match ? [{ key: suggestion, label: labelOf(match) }] : [];
      }),
    };
  }
  const capabilities = resolveCapabilitySet(me?.capabilities ?? []);
  const scope = normalizeUiScope({ scopeType: me?.access_scope?.scope_type ?? null, scopeId: me?.access_scope?.scope_id ?? null });
  if (
    !isResourceReadScopeAllowed(resource, me?.access_scope?.scope_type, me?.access_scope?.scope_id, me?.org?.id) ||
    !hasCapability(capabilities, resource.capability_read)
  ) {
    return { state: "denied" };
  }

  const [registryCommands, shared, columns] = await Promise.all([
    fetchCommandRegistry(ui),
    ui.tableViews(key, scope.scopeType, scope.scopeId).catch(() => null),
    withLookupLabels(ui, resolveColumns(resource, null, locale)),
  ]);
  const usable = registryCommands.commands.filter((command) => isUsable(command, basePath));
  const importCapability = resolveImportCapability(resource);
  const canImport =
    resolveImportEnabled(resource) &&
    hasCapability(capabilities, importCapability) &&
    canCreateResource(capabilities, me?.org?.id, key === "recipients" ? "recipients.write" : resource.capability_write);

  // Every readable field, so nothing the record holds is hidden; configured ones come first.
  const known = new Set(columns.map((column) => column.key));
  const rest = (resource.select ?? []).filter((field) => !known.has(field));
  const all = rest.length
    ? [...columns, ...resolveColumns({ ...resource, columns: undefined, select: rest }, null, locale)]
    : columns;

  const spec: ResourceSpec = {
    key,
    label: labelOf(resource),
    resource,
    idKey: resource.id_column ?? "id",
    columns: all,
    filterKeys: filterKeys(resource),
    sort: resource.default_sort?.column
      ? { key: resource.default_sort.column, direction: resource.default_sort.direction === "asc" ? "asc" : "desc" }
      : null,
    commands: usable.filter((command) => matchesResourceCategory(command.schema_category ?? null, key)),
    commandsFailed: Boolean(registryCommands.error),
    claim: key.startsWith("dispatch_exception_review") || key === "sla_deadline_alerts"
      ? (usable.find((command) => command.key === "unassigned_exceptions.claim") ?? null)
      : null,
    views: Object.entries(shared?.views ?? {}).map(([id, view]) => {
      const tree = normalizeFilterNode(view.filters ?? null);
      return { key: view.id || id, label: view.label || id, rules: tree ? [tree as unknown as ListRule] : [], sort: view.sort ?? null };
    }),
    addressRules: addressRules(params, resource),
    importHref: canImport ? buildHref(`${basePath}/imports/new`, { resource: key, return_to: listPath }) : null,
  };

  const related = async (record: Record<string, unknown>): Promise<RelatedList[]> => {
    const configured = Array.isArray(resource.related) ? resource.related : [];
    const entries = (configured.length ? configured : await ui.relatedResources(key, 12).catch(() => [])) as unknown as Record<string, unknown>[];
    const list = (value: unknown) => (Array.isArray(value) ? value : [value]).map((entry) => String(entry ?? "").trim()).filter(Boolean);
    const seen = new Set<string>();
    return [...(Array.isArray(entries) ? entries : []).slice(0, 12), ...(ALSO_RELATED[key] ?? [])].flatMap((entry) => {
      const target = resources.find((candidate) => candidate.key === entry.resource);
      const filters = list(entry.filter_key);
      const from = list(entry.from);
      if (!target || seen.has(target.key) || !filters.length || filters.length !== from.length) return [];
      if (from.some((field) => record[field] === null || record[field] === undefined || record[field] === "")) return [];
      if (!hasCapability(capabilities, target.capability_read)) return [];
      // The server ignores a filter the registry does not list and would answer with every row.
      const allowed = new Set(filterKeys(target).map((filter) => filter.key));
      if (!filters.every((filter) => allowed.has(filter))) return [];
      if (key === "routes" && target.key === "route_stops") return [];
      seen.add(target.key);
      const label = typeof entry.label === "string" && entry.label.trim() ? entry.label.trim() : null;
      return [{
        resource: target.key,
        label: label ? resolveRowDisplayText(label, entry.label_ar ?? target.label_ar, locale) : labelOf(target),
        keys: filters.map((filter, index) => ({ filter, from: from[index]! })),
        columns: resolveColumns(target, null, locale),
        filterKeys: filterKeys(target),
        idKey: target.id_column ?? "id",
        reorder: target.reorder ?? null,
        capabilityWrite: target.capability_write ?? target.capability_read ?? null,
      }];
      // What the record is made of reads before its scan log.
    }).sort((a, b) => Number(a.resource === "scan_events") - Number(b.resource === "scan_events"));
  };
  return { state: "ready", spec, related };
}
