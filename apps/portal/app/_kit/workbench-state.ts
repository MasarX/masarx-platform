export type ListSort = { key: string; direction: "asc" | "desc" };

export type ListState = {
  view: string;
  q: string;
  filters: Record<string, string[]>;
  sort: ListSort | null;
  page: number;
  open: string | null;
};

export type SavedView = Pick<ListState, "view" | "q" | "filters" | "sort"> & { name: string };

export type ListPrefs = {
  hidden?: string[];
  density?: "compact" | "comfortable" | "roomy";
  group?: string | null;
  views?: SavedView[];
};

export const EMPTY_LIST_STATE: ListState = { view: "", q: "", filters: {}, sort: null, page: 1, open: null };

const FILTER_PREFIX = "f.";
const OWN_KEYS = new Set(["view", "q", "sort", "page", "open"]);

export function readUrlState(search: string): ListState {
  const params = new URLSearchParams(search);
  const filters: Record<string, string[]> = {};
  for (const [key, value] of params) {
    if (key.startsWith(FILTER_PREFIX) && value) filters[key.slice(FILTER_PREFIX.length)] = value.split(",");
  }
  const [sortKey, direction] = (params.get("sort") ?? "").split(":");
  const page = Number.parseInt(params.get("page") ?? "", 10);
  return {
    view: params.get("view") ?? "",
    q: params.get("q") ?? "",
    filters,
    sort: sortKey ? { key: sortKey, direction: direction === "desc" ? "desc" : "asc" } : null,
    page: page > 0 ? page : 1,
    open: params.get("open"),
  };
}

/** Keeps address parameters that are not the list's own. */
export function writeUrlState(search: string, state: ListState): string {
  const params = new URLSearchParams(search);
  for (const key of [...params.keys()]) {
    if (OWN_KEYS.has(key) || key.startsWith(FILTER_PREFIX)) params.delete(key);
  }
  if (state.view) params.set("view", state.view);
  if (state.q) params.set("q", state.q);
  for (const [key, values] of Object.entries(state.filters)) {
    if (values.length) params.set(`${FILTER_PREFIX}${key}`, values.join(","));
  }
  if (state.sort) params.set("sort", `${state.sort.key}:${state.sort.direction}`);
  if (state.page > 1) params.set("page", String(state.page));
  if (state.open) params.set("open", state.open);
  const query = params.toString();
  return query ? `?${query}` : "";
}

/** Unknown or damaged stored settings are dropped, never thrown. */
export function parsePrefs(raw: string | null): ListPrefs {
  if (!raw) return {};
  let value: ListPrefs;
  try {
    value = JSON.parse(raw) as ListPrefs;
  } catch {
    return {};
  }
  if (!value || typeof value !== "object") return {};
  const density = value.density;
  return {
    hidden: Array.isArray(value.hidden) ? value.hidden.filter((key) => typeof key === "string") : undefined,
    density: density === "compact" || density === "comfortable" || density === "roomy" ? density : undefined,
    group: typeof value.group === "string" ? value.group : null,
    views: Array.isArray(value.views)
      ? value.views.filter((view) => typeof view?.name === "string" && view.filters && typeof view.filters === "object")
      : undefined,
  };
}

type FilterValue = string | string[];
type Rule = { type: "rule"; key: string; op: "eq" | "ilike"; value: FilterValue };
type Group = { type: "group"; op: "and" | "or"; rules: (Rule | Group)[] };

/** A ready-made part of the filter tree, for conditions other than "equals", such as is_null. */
export type ListRule = { type: string; [key: string]: unknown };

const escapeLike = (value: string) => value.replace(/[\\%_]/g, "\\$&");

/** The filter tree ui_list_resource_v1 reads. Page, view and picked filters all apply together. */
export function buildListFilters({
  base,
  view,
  picked,
  q,
  searchKeys,
  extra,
}: {
  base?: Record<string, FilterValue>;
  view?: Record<string, FilterValue>;
  picked: Record<string, string[]>;
  q: string;
  searchKeys?: string[];
  extra?: ListRule[];
}): Record<string, unknown> {
  const rules: (Rule | Group | ListRule)[] = [...(extra ?? [])];
  for (const source of [base, view, picked]) {
    for (const [key, value] of Object.entries(source ?? {})) {
      const single = Array.isArray(value) && value.length === 1 ? value[0]! : value;
      if (single.length) rules.push({ type: "rule", key, op: "eq", value: single });
    }
  }
  const text = q.trim();
  if (text && searchKeys?.length) {
    const value = `%${escapeLike(text)}%`;
    rules.push({
      type: "group",
      op: "or",
      rules: searchKeys.map((key) => ({ type: "rule", key, op: "ilike", value })),
    });
  }
  return rules.length ? { type: "group", op: "and", rules } : {};
}

export function selectClientRows<R extends Record<string, unknown>>(
  rows: R[],
  {
    state,
    match,
    text,
    value,
  }: {
    state: ListState;
    match?: (row: R) => boolean;
    text: (row: R) => string;
    value: (row: R, key: string) => string | number;
  }
): R[] {
  const q = state.q.trim().toLocaleLowerCase();
  const filters = Object.entries(state.filters);
  const kept = rows.filter(
    (row) =>
      (!match || match(row)) &&
      (!q || text(row).toLocaleLowerCase().includes(q)) &&
      filters.every(([key, values]) => values.includes(String(row[key] ?? "")))
  );
  const { sort } = state;
  if (!sort) return kept;
  const sign = sort.direction === "asc" ? 1 : -1;
  return [...kept].sort((a, b) => {
    const left = value(a, sort.key);
    const right = value(b, sort.key);
    if (typeof left === "number" && typeof right === "number") return sign * (left - right);
    return sign * String(left).localeCompare(String(right), undefined, { numeric: true });
  });
}

/** Cells that a spreadsheet would run as a formula are written as text. */
export function toCsv(rows: (string | number)[][]): string {
  const cell = (value: string | number) => {
    const text = typeof value === "string" && /^[=+\-@\t\r]/.test(value) ? `'${value}` : String(value);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return rows.map((row) => row.map(cell).join(",")).join("\r\n");
}
