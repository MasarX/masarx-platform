// records.ts: registry-driven reads and writes for the All records pages. Every call goes through a
// `ui_*` RPC that checks the registry, the permission and the scope on the server; the in-memory
// branch answers the same questions from the synthetic seed.
import {
  getReadRegistry,
  hasCapability,
  liveBackendUnavailableError,
  liveRpc,
  objectRecord,
  RESOURCE_DATA,
  sleep,
} from '../data-source';
import { SEED_MODE_ENABLED } from '../seed-loader';
import { updateResource } from './resource-update';
import type { ResourceRow } from './shared';

export interface RecordRule {
  key: string;
  op: string;
  value?: string | string[];
}
export interface RecordRuleGroup {
  op: 'and' | 'or';
  rules: Array<RecordRule | RecordRuleGroup>;
}
export type RecordFilter = RecordRule | RecordRuleGroup;
export interface RecordSort {
  key: string;
  dir: 'asc' | 'desc';
}
export interface RecordPage {
  rows: ResourceRow[];
  total: number;
  isEstimate: boolean;
}
export interface RecordQuery {
  filters?: RecordFilter[];
  sort?: RecordSort | null;
  limit?: number;
  offset?: number;
}
export interface RecordOperator {
  key: string;
  label: string;
}
export interface SharedView {
  id: string;
  label: string;
  filters: RecordFilter[];
  sort: RecordSort | null;
  hidden: string[];
  order: string[];
}
export interface RelatedResource {
  resource: string;
  label?: string;
  label_ar?: string;
  /** Filter on the related list, and the field of this record that fills it. */
  keys: Array<{ filter: string; from: string }>;
}

const EXPORT_PAGE = 200;
export const EXPORT_LIMIT = 5000;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const isGroup = (filter: RecordFilter): filter is RecordRuleGroup => 'rules' in filter;
const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
const registryEntry = (resource: string) => objectRecord(objectRecord(getReadRegistry())[resource]);
const idColumn = (resource: string) => text(registryEntry(resource).id_column) || 'id';

function filterTree(filters: RecordFilter[] = []): RecordRuleGroup | Record<string, never> {
  return filters.length ? { op: 'and', rules: filters } : {};
}

// ---------- In-memory answers ----------

/** Changes made while no server is connected, so a projected row still reads back as saved. */
const seedChanges = new Map<string, ResourceRow>();

function seedRows(resource: string): ResourceRow[] {
  if (!SEED_MODE_ENABLED) throw liveBackendUnavailableError(`Records ${resource}`);
  const required = text(registryEntry(resource).capability_read);
  if (required && !hasCapability(required)) throw new Error(`Capability denied: ${required}`);
  const id = idColumn(resource);
  return (RESOURCE_DATA()[resource] ?? []).map((row) => {
    const changes = seedChanges.get(`${resource}:${String(row[id])}`);
    return changes ? { ...row, ...changes } : row;
  });
}

function seedMatches(row: ResourceRow, filter: RecordFilter): boolean {
  if (isGroup(filter)) {
    return filter.op === 'or'
      ? filter.rules.some((rule) => seedMatches(row, rule))
      : filter.rules.every((rule) => seedMatches(row, rule));
  }
  const raw = row[filter.key];
  if (filter.op === 'is_null') return raw == null;
  if (filter.op === 'not_null') return raw != null;
  if (raw == null) return false;
  const values = Array.isArray(filter.value) ? filter.value : [filter.value ?? ''];
  const compare = (value: string) => {
    const numeric = typeof raw === 'number' ? raw - Number(value) : NaN;
    return Number.isNaN(numeric) ? String(raw).localeCompare(value) : numeric;
  };
  switch (filter.op) {
    case 'eq':
      return values.some((value) => String(raw) === value);
    case 'ne':
      return values.every((value) => String(raw) !== value);
    case 'ilike':
      return values.some((value) =>
        String(raw)
          .toLowerCase()
          .includes(
            value
              .replace(/^%|%$/g, '')
              .replace(/\\([%_\\])/g, '$1')
              .toLowerCase(),
          ),
      );
    case 'gt':
      return compare(values[0]!) > 0;
    case 'gte':
      return compare(values[0]!) >= 0;
    case 'lt':
      return compare(values[0]!) < 0;
    case 'lte':
      return compare(values[0]!) <= 0;
    default:
      throw new Error(`Unsupported filter ${filter.op}`);
  }
}

// ---------- Reads ----------

export async function listRecords(resource: string, query: RecordQuery = {}): Promise<RecordPage> {
  const { filters = [], sort = null, limit = 50, offset = 0 } = query;
  const live = await liveRpc('ui_list_resource_v1', {
    p_resource: resource,
    p_filters: filterTree(filters),
    p_limit: limit,
    p_offset: offset,
    p_sort: sort ? { key: sort.key, direction: sort.dir } : null,
  });
  if (live) {
    const page = objectRecord(live.data);
    if (!Array.isArray(page.items)) throw new Error('ui_list_resource_v1 returned no list');
    return {
      rows: page.items as ResourceRow[],
      total: Number(page.total ?? page.items.length),
      isEstimate: page.total_is_estimate === true,
    };
  }
  await sleep(20);
  const rows = seedRows(resource).filter((row) => filters.every((filter) => seedMatches(row, filter)));
  if (sort) {
    const direction = sort.dir === 'asc' ? 1 : -1;
    rows.sort((a, b) => {
      const [left, right] = [a[sort.key], b[sort.key]];
      if (left == null || right == null) return left == null ? (right == null ? 0 : 1) : -1;
      const order =
        typeof left === 'number' && typeof right === 'number'
          ? left - right
          : String(left).localeCompare(String(right));
      return order * direction;
    });
  }
  return { rows: rows.slice(offset, offset + limit), total: rows.length, isEstimate: false };
}

export async function getRecord(resource: string, id: string): Promise<ResourceRow | null> {
  if (UUID.test(id)) {
    const live = await liveRpc<ResourceRow | null>('ui_get_resource_v1', { p_resource: resource, p_id: id });
    if (live) return live.data && Object.keys(live.data).length ? live.data : null;
  }
  // `ui_get_resource_v1` takes a UUID only; other ids are read with an exact filter on the id column.
  const page = await listRecords(resource, {
    filters: [{ key: idColumn(resource), op: 'eq', value: id }],
    limit: 1,
  });
  return page.rows[0] ?? null;
}

/** Every row the filters match, page by page, up to `EXPORT_LIMIT`. */
export async function exportRecords(
  resource: string,
  query: RecordQuery,
): Promise<{ rows: ResourceRow[]; isCut: boolean }> {
  const rows: ResourceRow[] = [];
  while (rows.length < EXPORT_LIMIT) {
    const page = await listRecords(resource, { ...query, limit: EXPORT_PAGE, offset: rows.length });
    rows.push(...page.rows);
    if (!page.rows.length || (!page.isEstimate && rows.length >= page.total)) return { rows, isCut: false };
  }
  return { rows: rows.slice(0, EXPORT_LIMIT), isCut: true };
}

const SEED_OPERATORS: RecordOperator[] = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'ilike'].map((key) => ({
  key,
  label: key,
}));

export async function listFilterOperators(): Promise<RecordOperator[]> {
  const live = await liveRpc('ui_filter_operators_v1');
  if (!live) return SEED_OPERATORS;
  const operators = objectRecord(live.data).operators;
  return (Array.isArray(operators) ? operators : [])
    .map(objectRecord)
    .flatMap((operator) =>
      text(operator.key)
        ? [{ key: text(operator.key), label: text(operator.label) || text(operator.key) }]
        : [],
    );
}

export async function listFilterValues(
  resource: string,
  filterKey: string,
  query: string,
): Promise<string[]> {
  const live = await liveRpc<unknown[]>('ui_filter_distinct_values_v1', {
    p_resource: resource,
    p_filter_key: filterKey,
    p_query: query.trim() || null,
    p_limit: 25,
  });
  if (live) return Array.isArray(live.data) ? live.data.map(String) : [];
  const needle = query.trim().toLowerCase();
  const values = seedRows(resource)
    .map((row) => row[filterKey])
    .filter((value) => value != null && value !== '')
    .map(String);
  return [...new Set(values)].filter((value) => value.toLowerCase().includes(needle)).slice(0, 25);
}

/** A stored view keeps its filters either as a rule tree or as a flat field-to-value map. */
function viewFilters(resource: string, stored: unknown): RecordFilter[] {
  const filters = objectRecord(stored);
  if (Array.isArray(filters.rules))
    return filters.rules.length ? [filters as unknown as RecordRuleGroup] : [];
  const definitions = registryEntry(resource).filters;
  return Object.entries(filters).flatMap(([key, value]) => {
    const wanted = Array.isArray(value) ? value.map(String) : String(value ?? '');
    if (!wanted.length) return [];
    const definition = (Array.isArray(definitions) ? definitions : [])
      .map(objectRecord)
      .find((entry) => entry.key === key);
    return [{ key, op: text(definition?.op) || 'eq', value: wanted }];
  });
}

export async function listSharedViews(resource: string): Promise<SharedView[]> {
  const live = await liveRpc('ui_table_views_v1', {
    p_resource: resource,
    p_scope_type: null,
    p_scope_id: null,
  });
  if (!live) return [];
  const list = (value: unknown) => (Array.isArray(value) ? value.map(String) : []);
  return Object.entries(objectRecord(objectRecord(live.data).views)).map(([id, value]) => {
    const view = objectRecord(value);
    const sort = objectRecord(view.sort);
    const columns = objectRecord(view.columns);
    return {
      id,
      label: text(view.label) || id,
      filters: viewFilters(resource, view.filters),
      sort: text(sort.key) ? { key: text(sort.key), dir: sort.direction === 'desc' ? 'desc' : 'asc' } : null,
      hidden: list(columns.hidden),
      order: list(columns.order),
    };
  });
}

function toRelated(entry: unknown): RelatedResource[] {
  const related = objectRecord(entry);
  const list = (value: unknown) => (Array.isArray(value) ? value : [value]).map(text).filter(Boolean);
  const [filters, from] = [list(related.filter_key), list(related.from)];
  if (!text(related.resource) || !filters.length || filters.length !== from.length) return [];
  return [
    {
      resource: text(related.resource),
      label: text(related.label) || undefined,
      label_ar: text(related.label_ar) || undefined,
      keys: filters.map((filter, index) => ({ filter, from: from[index]! })),
    },
  ];
}

/** The registry's own related lists when it has them, else the ones the server finds from the foreign keys. */
export async function listRelatedResources(resource: string): Promise<RelatedResource[]> {
  const configured = registryEntry(resource).related;
  if (Array.isArray(configured) && configured.length) return configured.flatMap(toRelated);
  const live = await liveRpc<unknown[]>('ui_related_resources_v1', { p_resource: resource, p_limit: 12 });
  if (live) return (Array.isArray(live.data) ? live.data : []).flatMap(toRelated);
  const reference = `${resource.replace(/ies$/, 'y').replace(/s$/, '')}_id`;
  const data = RESOURCE_DATA();
  return Object.keys(objectRecord(getReadRegistry()))
    .filter((key) => key !== resource && data[key]?.some((row) => row[reference] != null))
    .slice(0, 12)
    .map((key) => ({ resource: key, keys: [{ filter: reference, from: idColumn(resource) }] }));
}

// ---------- Writes ----------

export async function saveRecord(resource: string, id: string, patch: ResourceRow): Promise<ResourceRow> {
  const saved = await updateResource(resource, id, patch);
  if (SEED_MODE_ENABLED) {
    const key = `${resource}:${id}`;
    seedChanges.set(key, { ...seedChanges.get(key), ...patch });
  }
  return saved;
}

/** `ids` is the whole group in its new order; the server refuses a partial one. */
export async function reorderRecords(resource: string, ids: string[]): Promise<void> {
  const live = await liveRpc('ui_reorder_resource_v1', { p_resource: resource, p_ids: ids });
  if (live) return;
  const column = text(objectRecord(registryEntry(resource).reorder).order_column);
  if (!column) throw new Error('ui_reorder_resource_v1 reorder config missing');
  ids.forEach((id, index) => {
    const key = `${resource}:${id}`;
    seedChanges.set(key, { ...seedChanges.get(key), [column]: index + 1 });
  });
}
