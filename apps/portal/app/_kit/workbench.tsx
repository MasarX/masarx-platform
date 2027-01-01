"use client";

import * as React from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useTranslations } from "next-intl";
import { createUiClient, type UiSort } from "@masarx/api";
import {
  cn,
  Dropdown,
  DropdownContent,
  DropdownItem,
  DropdownTrigger,
  formatUiError,
  Modal,
  ModalContent,
  ModalTitle,
  reportUiEvent,
  useBrowserExport,
} from "@masarx/ui/client";
import { ActionButton, Blank, buttonClasses, Chip, fieldClasses, LoadingRows, type Tone } from "./parts";
import { Icon, type IconName } from "./icons";
import { listPrefsKey } from "./list-prefs-key";
import { useIsPhone, useIsWide } from "./media";
import { usePortal } from "./portal-context";
import {
  buildListFilters,
  EMPTY_LIST_STATE,
  parsePrefs,
  readUrlState,
  selectClientRows,
  toCsv,
  writeUrlState,
  type ListPrefs,
  type ListRule,
  type ListState,
  type SavedView,
} from "./workbench-state";
import { SavedViewMenu, useSavedViews, type StoredView } from "./saved-views";

export type Row = Record<string, unknown>;

export type WorkbenchColumn<R> = {
  key: string;
  label: string;
  /** Plain value used for sorting, grouping, search and export. Defaults to row[key]. */
  value?: (row: R) => string | number | null | undefined;
  /** What the cell shows. Defaults to the plain value. */
  cell?: (row: R) => React.ReactNode;
  sortable?: boolean;
  /** Lists already in memory: what to order by when the shown value does not sort well, such as a date. */
  order?: (row: R) => string | number;
  /** IDs, times, amounts and counts. */
  mono?: boolean;
  align?: "end";
  width?: string;
  hidden?: boolean;
};

export type WorkbenchView<R> = {
  key: string;
  label: string;
  /** Server lists: exact filters for ui_list_resource_v1. */
  filters?: Record<string, string | string[]>;
  /** Server lists: ready-made filter conditions, such as is_null. */
  rules?: ListRule[];
  /** Order used while this view is open and nothing else is picked. */
  sort?: UiSort;
  /** Lists already in memory. */
  match?: (row: R) => boolean;
  /** How many rows the view holds, when known. Null keeps its place while it loads. */
  count?: number | null;
};

export type WorkbenchFilter = {
  key: string;
  label: string;
  /** Leave out to offer the values on the rows now shown. */
  options?: { value: string; label: string }[];
};

type ResourceSource = {
  resource: string;
  filters?: Record<string, string | string[]>;
  rules?: ListRule[];
  /** Columns the search box looks in; each must be a filter of the resource, or the server ignores it. */
  searchKeys?: string[];
  /** What to type in the search box, such as "Tracking number or name". */
  searchLabel?: string;
  /** For resources the server cannot search: the box looks through the rows on this page and carries this name. */
  pageSearch?: string;
  sort?: UiSort;
  pageSize?: number;
};

type RowsSource<R> = { rows: R[]; loading?: boolean; error?: unknown; onRetry?: () => void };

export type WorkbenchProps<R extends Row> = {
  /** Stable key: the person's columns, density, grouping and saved views are kept under it. */
  id: string;
  label: string;
  source: ResourceSource | RowsSource<R>;
  columns: WorkbenchColumn<R>[];
  rowId: (row: R) => string;
  title: (row: R) => string;
  status?: (row: R) => { label: string; tone: Tone };
  /** Second line on a phone. */
  sub?: (row: R) => React.ReactNode;
  subEnd?: (row: R) => React.ReactNode;
  /** Red edge for failed or overdue rows. */
  alert?: (row: R) => boolean;
  views?: WorkbenchView<R>[];
  /** View to open when the address names none; the first one otherwise. */
  defaultView?: string;
  filters?: WorkbenchFilter[];
  groups?: string[];
  /** Side panel body. The panel already shows the title, status and close button. */
  panel?: (row: R) => React.ReactNode;
  /** Where a row goes when there is no panel, and always on a phone. */
  href?: (row: R) => string;
  /** Actions on ticked rows. Pass an empty list to allow ticking for export only. */
  bulk?: { /** The registry action this button does, when it does one. */ actionKey?: string; label: string; icon: IconName; run: (rows: R[]) => void }[];
  empty?: React.ReactNode;
  emptyAction?: React.ReactNode;
  /** Server lists: told about each page that arrives, to look up names or counts for just those rows. */
  onRows?: (rows: R[]) => void;
  testId?: string;
};

const DENSITY = { compact: "h-8", comfortable: "h-11", roomy: "h-14" } as const;
const VIRTUALIZATION_MIN_ROWS = 100;
const VIRTUALIZATION_OVERSCAN = 8;
const ROW_HEIGHT = { compact: 32, comfortable: 44, roomy: 56 } as const;
const GROUP_ROW_HEIGHT = 36;
const focusInset =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ui-accent";

function isResource<R>(source: ResourceSource | RowsSource<R>): source is ResourceSource {
  return "resource" in source;
}

const sameFilters = (a: ListState["filters"], b: ListState["filters"]) =>
  Object.keys(a).length === Object.keys(b).length &&
  Object.entries(a).every(([key, values]) => String([...values].sort()) === String([...(b[key] ?? [])].sort()));

const PREFS_CHANGED = "masarx:list-prefs";
/** Used when the browser blocks storage, so a choice still lasts for the visit. */
const unsavedPrefs = new Map<string, string>();

function readStoredPrefs(key: string | null): string | null {
  if (!key) return null;
  const unsaved = unsavedPrefs.get(key);
  if (unsaved !== undefined) return unsaved;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function subscribeToPrefs(notify: () => void) {
  window.addEventListener("storage", notify);
  window.addEventListener(PREFS_CHANGED, notify);
  return () => {
    window.removeEventListener("storage", notify);
    window.removeEventListener(PREFS_CHANGED, notify);
  };
}

function usePrefs(id: string): [ListPrefs, (patch: Partial<ListPrefs>) => void] {
  const { userId, organization } = usePortal();
  const storageKey = listPrefsKey(userId, organization?.id ?? null, id);
  const raw = React.useSyncExternalStore(
    subscribeToPrefs,
    () => readStoredPrefs(storageKey),
    () => null
  );
  const prefs = React.useMemo(() => parsePrefs(raw), [raw]);
  const update = (patch: Partial<ListPrefs>) => {
    if (!storageKey) return;
    const next = JSON.stringify({ ...prefs, ...patch });
    try {
      window.localStorage.setItem(storageKey, next);
      unsavedPrefs.delete(storageKey);
    } catch {
      unsavedPrefs.set(storageKey, next);
    }
    window.dispatchEvent(new Event(PREFS_CHANGED));
  };
  return [prefs, update];
}

function plain<R extends Row>(column: WorkbenchColumn<R>, row: R): string | number {
  const value = column.value ? column.value(row) : row[column.key];
  if (typeof value === "number") return value;
  return value === null || value === undefined ? "" : String(value);
}

/**
 * The list every Portal page uses: views, search, filter, sort, group, columns, row height, selection and a side panel.
 * View, search, filters, sort, page and the open row live in the address, so a list can be shared and reloaded.
 */
export function Workbench<R extends Row>(props: WorkbenchProps<R>) {
  const {
    id, label, source, columns, rowId, title, status, sub, subEnd, alert,
    filters: givenFilters = [], groups = [], panel, href, bulk = [], empty, emptyAction,
    testId = `portal-list-${id}`,
  } = props;
  const t = useTranslations("portal.kit.list");
  const phone = useIsPhone();
  const wide = useIsWide();
  const [prefs, setPrefs] = usePrefs(id);
  const [state, setState] = React.useState<ListState>(EMPTY_LIST_STATE);
  const [ready, setReady] = React.useState(false);
  const [selected, setSelected] = React.useState<string[]>([]);
  const [naming, setNaming] = React.useState<string | null>(null);
  const [search, setSearch] = React.useState("");
  const selectable = props.bulk !== undefined;
  const server = isResource(source) ? source : null;
  const memory = isResource(source) ? null : source;
  const pageSize = server?.pageSize ?? 50;

  React.useEffect(() => {
    const read = () => {
      const next = readUrlState(window.location.search);
      setState(next);
      setSearch(next.q);
    };
    read();
    setReady(true);
    window.addEventListener("popstate", read);
    return () => window.removeEventListener("popstate", read);
  }, []);

  /** Same list events the Console sends. Names are column keys, never what a person typed. */
  const report = (type: string, name?: string) =>
    reportUiEvent({ type: `ui.table.${type}`, timestamp: new Date().toISOString(), context: id, name });

  const change = React.useCallback((patch: Partial<ListState>) => {
    const next: ListState = {
      ...readUrlState(window.location.search),
      ...("page" in patch || "open" in patch ? {} : { page: 1 }),
      ...patch,
    };
    const query = writeUrlState(window.location.search, next);
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${query}${window.location.hash}`
    );
    setState(next);
    if ("q" in patch) setSearch(next.q);
    if (!("open" in patch)) setSelected([]);
  }, []);

  React.useEffect(() => {
    if (search === state.q) return;
    const timer = window.setTimeout(() => change({ q: search }), 300);
    return () => window.clearTimeout(timer);
  }, [change, search, state.q]);

  const builtIn = props.views ?? [];
  const firstView = builtIn.find((entry) => entry.key === props.defaultView) ?? builtIn[0] ?? null;
  const view = builtIn.find((entry) => entry.key === state.view) ?? firstView;
  const sortBy = state.sort;
  const serverFilters = server
    ? buildListFilters({
        base: server.filters,
        view: view?.filters,
        picked: state.filters,
        q: state.q,
        searchKeys: server.searchKeys,
        extra: [...(server.rules ?? []), ...(view?.rules ?? [])],
      })
    : null;
  const serverSort = sortBy ?? view?.sort ?? server?.sort ?? null;

  const query = useQuery({
    queryKey: ["portal-list", server?.resource, serverFilters, serverSort, state.page, pageSize],
    enabled: Boolean(server) && ready,
    placeholderData: (previous) => previous,
    queryFn: () =>
      createUiClient().listResource(
        server!.resource,
        serverFilters!,
        pageSize,
        (state.page - 1) * pageSize,
        serverSort
      ),
  });

  const onRows = React.useRef(props.onRows);
  React.useEffect(() => {
    onRows.current = props.onRows;
  });
  const arrived = query.data?.items;
  React.useEffect(() => {
    if (arrived) onRows.current?.(arrived as R[]);
  }, [arrived]);

  const byKey = new Map(columns.map((column) => [column.key, column]));
  const rows: R[] = memory
    ? selectClientRows(memory.rows, {
        state,
        match: view?.match,
        text: (row) => columns.map((column) => plain(column, row)).join(" "),
        value: (row, key) => {
          const column = byKey.get(key);
          return column?.order ? column.order(row) : column ? plain(column, row) : String(row[key] ?? "");
        },
      })
    : ((query.data?.items ?? []) as R[]).filter(
        (row) =>
          !server?.pageSearch ||
          !state.q.trim() ||
          columns.some((column) => String(plain(column, row)).toLocaleLowerCase().includes(state.q.trim().toLocaleLowerCase()))
      );

  const total = memory ? rows.length : (query.data?.total ?? rows.length);
  const loading = memory ? Boolean(memory.loading) : !ready || query.isPending;
  /** The rows on screen still belong to the view, page or search before this one. */
  const outdated = !memory && query.isPlaceholderData && query.isFetching;
  const error = memory ? memory.error : query.error;
  const retry = memory ? memory.onRetry : () => void query.refetch();

  const filters = givenFilters.map((filter) => {
    if (filter.options) return { ...filter, options: filter.options };
    const column = byKey.get(filter.key);
    const options = new Map((state.filters[filter.key] ?? []).map((value) => [value, value]));
    for (const row of rows) {
      const value = row[filter.key];
      if (value === null || value === undefined || value === "" || typeof value === "object") continue;
      options.set(String(value), String(column ? plain(column, row) : value));
    }
    return {
      ...filter,
      options: [...options].map(([value, text]) => ({ value, label: text })).sort((a, b) => a.label.localeCompare(b.label)),
    };
  }).filter((filter) => filter.options.length > 0);

  const hidden = prefs.hidden ?? columns.filter((column) => column.hidden).map((column) => column.key);
  const visible = columns.filter((column, index) => index === 0 || !hidden.includes(column.key));
  const density = prefs.density ?? "comfortable";
  const group = prefs.group && groups.includes(prefs.group) ? (byKey.get(prefs.group) ?? null) : null;
  const sections = React.useMemo(() => {
    const next: { key: string; rows: R[] }[] = [];
    const bySection = new Map<string, { key: string; rows: R[] }>();
    for (const row of rows) {
      const key = group ? String(plain(group, row)) : "";
      const section = bySection.get(key);
      if (section) section.rows.push(row);
      else {
        const created = { key, rows: [row] };
        bySection.set(key, created);
        next.push(created);
      }
    }
    return next;
  }, [group, rows]);

  const open = state.open ? (rows.find((row) => rowId(row) === state.open) ?? null) : null;
  const picked = rows.filter((row) => selected.includes(rowId(row)));
  const allPicked = rows.length > 0 && picked.length === rows.length;
  const chips = filters.flatMap((filter) =>
    (state.filters[filter.key] ?? []).map((value) => ({
      filter,
      value,
      label: filter.options.find((option) => option.value === value)?.label ?? value,
    }))
  );
  const narrowed = Boolean(state.q || chips.length || (view && view.key !== firstView?.key));
  const stored = useSavedViews(id);
  // Views kept in this browser stay in the list until they are saved again.
  const saved: (SavedView & Partial<StoredView>)[] = [
    ...stored.views,
    ...(prefs.views ?? []).filter((entry) => !stored.views.some((other) => other.name === entry.name)),
  ];
  const activeSaved =
    saved.find(
      (entry) =>
        entry.view === state.view &&
        entry.q === state.q &&
        sameFilters(entry.filters, state.filters) &&
        JSON.stringify(entry.sort) === JSON.stringify(state.sort)
    ) ?? null;

  const toggleFilter = (key: string, value: string) => {
    const current = state.filters[key] ?? [];
    const next = current.includes(value) ? current.filter((entry) => entry !== value) : [...current, value];
    const rest = Object.fromEntries(Object.entries(state.filters).filter(([entry]) => entry !== key));
    change({ filters: next.length ? { ...rest, [key]: next } : rest });
    report(next.length > current.length ? "filter.apply" : "filter.clear", key);
  };
  const sortByColumn = (sort: ListState["sort"]) => {
    change({ sort });
    report(sort ? "sort.add" : "sort.clear", sort?.key);
  };
  const reset = () => change(EMPTY_LIST_STATE);
  const openRow = (row: R) => change({ open: state.open === rowId(row) ? null : rowId(row) });
  const local = prefs.views ?? [];
  const now = (name: string): SavedView => ({ name, view: state.view, q: state.q, filters: state.filters, sort: state.sort });
  const layout = { hidden, density, group: group?.key ?? null };
  const saveView = async (name: string) => {
    if (stored.ready) {
      const own = stored.views.find((entry) => entry.isOwn && entry.name === name);
      const { view: open, q, filters: picks, sort } = now(name);
      const kept = await stored.save({
        ...(own ? { view_id: own.id } : { name }),
        config: { view: open, q, filters: picks, sort, ...layout },
      });
      if (!kept) return;
      if (local.some((entry) => entry.name === name)) setPrefs({ views: local.filter((entry) => entry.name !== name) });
    } else {
      setPrefs({ views: [...local.filter((entry) => entry.name !== name), now(name)] });
    }
    setNaming(null);
    report("view.save");
  };
  const openSaved = (entry: SavedView & Partial<StoredView>) => {
    change({ view: entry.view, filters: entry.filters, q: entry.q, sort: entry.sort });
    if (entry.layout) setPrefs(entry.layout);
  };

  // The view a person chose opens first, unless the address already says what to show.
  const opened = React.useRef(false);
  const first = stored.views.find((entry) => entry.isDefault);
  React.useEffect(() => {
    if (!ready || !stored.ready || opened.current) return;
    opened.current = true;
    if (first && writeUrlState("", { ...readUrlState(window.location.search), page: 1 }) === "") openSaved(first);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once, when the views have arrived
  }, [ready, stored.ready]);
  const requestExport = useBrowserExport();
  const exportRows = async () => {
    if (!(await requestExport(picked.length ? "table_selected_csv" : "table_visible_csv"))) return;
    const list = picked.length ? picked : rows;
    const csv = toCsv([
      visible.map((column) => column.label),
      ...list.map((row) => visible.map((column) => plain(column, row))),
    ]);
    const url = URL.createObjectURL(new Blob(["\ufeff", csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `${id}.csv`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const option = (key: string, text: React.ReactNode, on: boolean, pick: () => void, role: "menuitemcheckbox" | "menuitemradio" = "menuitemradio") => (
    <DropdownItem
      key={key}
      role={role}
      aria-checked={on}
      className="min-h-[44px] gap-2 md:min-h-[34px]"
      onSelect={(event) => {
        event.preventDefault();
        pick();
      }}
    >
      {role === "menuitemradio" ? (
        <Icon name="check" className={on ? "text-ui-accent" : "invisible"} />
      ) : (
        <span className={cn("inline-flex h-4 w-4 shrink-0 items-center justify-center rounded border", on ? "border-ui-accent bg-ui-accent text-ui-accent-ink" : "border-ui-border-field")}>
          {on ? <Icon name="check" size={12} /> : null}
        </span>
      )}
      <span className="min-w-0 truncate">{text}</span>
    </DropdownItem>
  );
  const menu = (icon: IconName, name: string, count: number, children: React.ReactNode, compact = false) => (
    <Dropdown>
      <DropdownTrigger asChild>
        <button
          type="button"
          title={compact ? name : undefined}
          className={cn(
            buttonClasses("quiet", "sm"),
            "font-medium",
            count > 0 && "bg-ui-accent-soft text-ui-accent-soft-ink"
          )}
        >
          <Icon name={icon} size={15} />
          <span className={compact ? "max-2xl:sr-only" : undefined}>{name}</span>
          {count > 0 ? <span className="font-mono text-xs">{count}</span> : null}
        </button>
      </DropdownTrigger>
      <DropdownContent align="start" className="max-h-80 overflow-y-auto">
        {children}
      </DropdownContent>
    </Dropdown>
  );

  const sortable = columns.filter((column) => column.sortable);
  const groupable = groups.flatMap((key) => byKey.get(key) ?? []);
  const tools = (
    <>
      {filters.length
        ? menu(
            "filter",
            t("filter"),
            chips.length,
            filters.map((filter) => (
              <React.Fragment key={filter.key}>
                {filters.length > 1 ? (
                  <div className="px-3 pb-1 pt-2 text-xs font-medium text-ui-subtle">{filter.label}</div>
                ) : null}
                {filter.options.map((entry) =>
                  option(
                    `${filter.key}:${entry.value}`,
                    entry.label,
                    (state.filters[filter.key] ?? []).includes(entry.value),
                    () => toggleFilter(filter.key, entry.value),
                    "menuitemcheckbox"
                  )
                )}
              </React.Fragment>
            ))
          )
        : null}
      {sortable.length
        ? menu(
            "sort",
            t("sort"),
            sortBy ? 1 : 0,
            <>
              {option("none", t("newest"), !sortBy, () => sortByColumn(null))}
              {sortable.flatMap((column) =>
                (["asc", "desc"] as const).map((direction) =>
                  option(
                    `${column.key}:${direction}`,
                    `${column.label}: ${t(direction === "asc" ? "ascending" : "descending")}`,
                    sortBy?.key === column.key && sortBy.direction === direction,
                    () => sortByColumn({ key: column.key, direction })
                  )
                )
              )}
            </>
          )
        : null}
      {groupable.length
        ? menu(
            "layers",
            t("group"),
            group ? 1 : 0,
            <>
              {option("none", t("noGroup"), !group, () => setPrefs({ group: null }))}
              {groupable.map((column) =>
                option(column.key, column.label, group?.key === column.key, () => {
                  setPrefs({ group: column.key });
                  report("group.add", column.key);
                })
              )}
            </>
          )
        : null}
      {phone
        ? null
        : menu(
            "columns",
            t("columns"),
            0,
            columns.slice(1).map((column) =>
              option(column.key, column.label, !hidden.includes(column.key), () =>
                setPrefs({
                  hidden: hidden.includes(column.key)
                    ? hidden.filter((key) => key !== column.key)
                    : [...hidden, column.key],
                }),
                "menuitemcheckbox"
              )
            ),
            true
          )}
      {phone
        ? null
        : menu(
            "rows",
            t("density"),
            0,
            (Object.keys(DENSITY) as (keyof typeof DENSITY)[]).map((key) =>
              option(key, t(key), density === key, () => setPrefs({ density: key }))
            ),
            true
          )}
    </>
  );

  // The open view stays in sight when the row of views is wider than the screen.
  const openTab = React.useCallback((node: HTMLElement | null) => {
    const row = node?.parentElement;
    if (!node || !row || row.scrollWidth <= row.clientWidth) return;
    const box = node.getBoundingClientRect();
    const around = row.getBoundingClientRect();
    if (box.left < around.left) row.scrollLeft -= around.left - box.left + 16;
    else if (box.right > around.right) row.scrollLeft += box.right - around.right + 16;
  }, []);
  const tab = (key: string, text: React.ReactNode, on: boolean, pick: () => void, extra?: React.ReactNode) => (
    <span
      key={key}
      ref={on ? openTab : undefined}
      className={cn(
        "flex shrink-0 items-center border-b-2",
        on ? "border-ui-accent text-ui-ink" : "border-transparent text-ui-muted"
      )}
    >
      <button
        type="button"
        aria-pressed={on}
        onClick={pick}
        className={cn("min-h-[44px] whitespace-nowrap rounded-md px-2.5 font-medium hover:text-ui-ink md:min-h-[40px]", focusInset)}
      >
        {text}
      </button>
      {extra}
    </span>
  );
  const canSave = Boolean(state.q || chips.length || sortBy) && !activeSaved;
  const tabs =
    builtIn.length > 1 || saved.length > 0 || canSave ? (
      <div role="group" aria-label={t("views")} className="flex overflow-x-auto border-b border-ui-border px-2">
        {builtIn.map((entry) =>
          tab(
            entry.key,
            entry.count === undefined ? (
              entry.label
            ) : (
              <>
                {entry.label} <bdi className="ms-1 inline-block min-w-[2ch] text-start font-mono text-xs font-normal text-ui-subtle">{entry.count}</bdi>
              </>
            ),
            !activeSaved && entry.key === view?.key,
            () => change({ view: entry.key, filters: {}, q: "", sort: null })
          )
        )}
        {saved.map((entry) =>
          tab(
            `saved:${entry.id ?? entry.name}`,
            <bdi>{entry.name}</bdi>,
            entry === activeSaved,
            () => openSaved(entry),
            entry === activeSaved && entry.id ? (
              <SavedViewMenu
                views={stored}
                view={entry as StoredView}
                onUpdate={() => void saveView(entry.name)}
              />
            ) : entry === activeSaved ? (
              <button
                type="button"
                aria-label={t("removeView", { name: entry.name })}
                onClick={() => setPrefs({ views: local.filter((other) => other.name !== entry.name) })}
                className={cn("inline-flex h-11 w-8 items-center justify-center rounded-md hover:bg-ui-highlight md:h-7 md:w-7", focusInset)}
              >
                <Icon name="x" size={13} />
              </button>
            ) : null
          )
        )}
        {canSave && naming === null ? (
          <button
            type="button"
            onClick={() => setNaming("")}
            className={cn("inline-flex min-h-[44px] shrink-0 items-center gap-1.5 px-2.5 text-ui-subtle hover:text-ui-ink md:min-h-[40px]", focusInset)}
          >
            <Icon name="plus" size={13} />
            {t("saveView")}
          </button>
        ) : null}
        {naming !== null ? (
          <form
            className="flex shrink-0 items-center gap-1.5 px-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (naming.trim()) void saveView(naming.trim());
            }}
          >
            <input
              autoFocus
              aria-label={t("viewName")}
              placeholder={t("viewName")}
              maxLength={40}
              value={naming}
              onChange={(event) => setNaming(event.target.value)}
              className={cn(fieldClasses, "h-9 min-h-0 w-36")}
            />
            <ActionButton size="sm" type="submit">{t("save")}</ActionButton>
            <ActionButton kind="quiet" size="sm" onClick={() => setNaming(null)}>{t("cancel")}</ActionButton>
          </form>
        ) : null}
        {stored.problem ? <p role="alert" className="self-center px-2 text-[13px] text-ui-danger">{t(`viewFailed.${stored.problem}`)}</p> : null}
      </div>
    ) : null;

  const groupHead = (section: { key: string; rows: R[] }) => (
    <>
      <bdi>{section.key || t("empty")}</bdi>
      <span className="ms-1.5 font-mono text-xs font-normal text-ui-subtle">{section.rows.length}</span>
    </>
  );

  const phoneRow = (row: R) => {
    const chip = status?.(row);
    const inner = (
      <>
        <span className="flex items-center gap-2">
          <b className="min-w-0 flex-1 truncate text-[15px] font-semibold"><bdi data-evidence-mask="record-id">{title(row)}</bdi></b>
          {chip ? <Chip tone={chip.tone}>{chip.label}</Chip> : null}
        </span>
        {sub || subEnd ? (
          <span className="mt-1 flex items-center gap-2 text-[13px] text-ui-subtle">
            <span className="min-w-0 flex-1 truncate">{sub?.(row)}</span>
            <span className="whitespace-nowrap">{subEnd?.(row)}</span>
          </span>
        ) : null}
      </>
    );
    const rowClass = cn(
      "block min-h-[56px] w-full px-4 py-3 text-start text-ui-ink no-underline",
      focusInset,
      alert?.(row) && "border-s-[3px] border-ui-danger"
    );
    if (href) return <Link href={href(row)} className={rowClass}>{inner}</Link>;
    if (panel) return <button type="button" className={rowClass} onClick={() => openRow(row)}>{inner}</button>;
    return <div className={rowClass}>{inner}</div>;
  };

  const firstCell = (row: R, content: React.ReactNode) => {
    const linkClass = "inline-flex min-h-[28px] min-w-[24px] items-center rounded text-start font-medium text-ui-ink hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent";
    if (panel) {
      return (
        <button type="button" aria-expanded={state.open === rowId(row)} onClick={() => openRow(row)} className={linkClass}>
          <bdi data-evidence-mask="record-id">{content}</bdi>
        </button>
      );
    }
    if (href) return <Link href={href(row)} className={linkClass}><bdi data-evidence-mask="record-id">{content}</bdi></Link>;
    return <bdi data-evidence-mask="record-id">{content}</bdi>;
  };

  const span = visible.length + (selectable ? 1 : 0);
  const tableContainerRef = React.useRef<HTMLDivElement | null>(null);
  const virtualized = Boolean(memory && rows.length >= VIRTUALIZATION_MIN_ROWS);
  const virtualRows = React.useMemo(
    () => sections.flatMap((section) => [
      ...(group ? [{ type: "group" as const, key: `group:${section.key}`, section }] : []),
      ...section.rows.map((row) => ({ type: "row" as const, key: rowId(row), row })),
    ]),
    [group, rowId, sections],
  );
  const estimatedRowHeight = phone ? 56 : ROW_HEIGHT[density];
  const rowVirtualizer = useVirtualizer({
    count: virtualized ? virtualRows.length : 0,
    getScrollElement: () => tableContainerRef.current,
    estimateSize: (index) => virtualRows[index]?.type === "group"
      ? GROUP_ROW_HEIGHT
      : estimatedRowHeight,
    overscan: VIRTUALIZATION_OVERSCAN,
    initialRect: { width: 0, height: 640 },
  });
  const renderedVirtualRows = virtualized ? rowVirtualizer.getVirtualItems() : [];
  const fallbackCount = virtualized ? Math.min(virtualRows.length, 40) : virtualRows.length;
  const rowsToRender = virtualized && renderedVirtualRows.length
    ? renderedVirtualRows
    : virtualRows.slice(0, fallbackCount).map((_row, index) => ({ index, start: 0, end: 0, size: 0, key: index }));
  const paddingTop = renderedVirtualRows.length ? renderedVirtualRows[0]!.start : 0;
  const lastVirtualRow = renderedVirtualRows[renderedVirtualRows.length - 1];
  const paddingBottom = lastVirtualRow
    ? Math.max(0, rowVirtualizer.getTotalSize() - lastVirtualRow.end)
    : virtualized
      ? Math.max(0, rowVirtualizer.getTotalSize() - fallbackCount * estimatedRowHeight)
      : 0;
  const tableRow = (row: R) => {
    const key = rowId(row);
    const edge = alert?.(row) && "border-s-[3px] border-ui-danger";
    return (
      <tr
        key={key}
        className={cn(
          "border-b border-ui-border/70",
          state.open === key || selected.includes(key) ? "bg-ui-accent-soft/60" : "hover:bg-ui-highlight/50"
        )}
      >
        {selectable ? (
          <td className={cn("ps-2", edge)}>
            <label className="inline-flex min-h-[32px] min-w-[32px] cursor-pointer items-center justify-center rounded-md has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ui-accent has-[:focus-visible]:ring-offset-2 has-[:focus-visible]:ring-offset-ui-paper">
              <input
                type="checkbox"
                aria-label={t("selectRow", { name: title(row) })}
                checked={selected.includes(key)}
                onChange={() =>
                  setSelected(selected.includes(key) ? selected.filter((entry) => entry !== key) : [...selected, key])
                }
                className="block h-4 w-4 cursor-pointer accent-[rgb(var(--ui-accent))] focus:outline-none"
              />
            </label>
          </td>
        ) : null}
        {visible.map((column, index) => {
          const content = column.cell ? column.cell(row) : plain(column, row);
          return (
            <td
              key={column.key}
              className={cn(
                "px-3 first:ps-4",
                DENSITY[density],
                column.mono && "whitespace-nowrap font-mono text-[13px] tabular-nums",
                column.align === "end" && "text-end",
                index === 0 && !selectable && edge
              )}
            >
              {index === 0 ? (
                firstCell(row, content)
              ) : column.cell ? (
                <bdi>{content}</bdi>
              ) : (
                <bdi className="block max-w-[20rem] truncate" title={String(content).length > 32 ? String(content) : undefined}>
                  {content}
                </bdi>
              )}
            </td>
          );
        })}
      </tr>
    );
  };
  const table = (
    <div ref={tableContainerRef} className="max-h-[calc(100vh-14rem)] overflow-auto" tabIndex={0} role="region" aria-label={label}>
      <table className="w-full border-collapse text-start">
        <thead className="sticky top-0 z-10 bg-ui-surface">
          <tr className="border-b border-ui-border bg-ui-highlight/60 text-xs text-ui-subtle">
            {selectable ? (
              <th scope="col" className="w-10 ps-2 text-start">
                <label className="inline-flex min-h-[32px] min-w-[32px] cursor-pointer items-center justify-center rounded-md has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ui-accent has-[:focus-visible]:ring-offset-2 has-[:focus-visible]:ring-offset-ui-paper">
                  <input
                    type="checkbox"
                    aria-label={t("selectAll")}
                    checked={allPicked}
                    onChange={() => setSelected(allPicked ? [] : rows.map(rowId))}
                    className="block h-4 w-4 cursor-pointer accent-[rgb(var(--ui-accent))] focus:outline-none"
                  />
                </label>
              </th>
            ) : null}
            {visible.map((column) => {
              const sorted = sortBy?.key === column.key ? sortBy.direction : null;
              return (
                <th
                  key={column.key}
                  scope="col"
                  style={{ width: column.width }}
                  aria-sort={sorted ? (sorted === "asc" ? "ascending" : "descending") : undefined}
                  className={cn("h-9 whitespace-nowrap px-3 font-medium first:ps-4", column.align === "end" ? "text-end" : "text-start")}
                >
                  {column.sortable ? (
                    <button
                      type="button"
                      className="inline-flex min-h-[24px] min-w-[24px] items-center gap-1 rounded hover:text-ui-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent"
                      onClick={() =>
                        sortByColumn(
                          sorted === "desc" ? null : { key: column.key, direction: sorted ? "desc" : "asc" }
                        )
                      }
                    >
                      {column.label}
                      {sorted ? (
                        <Icon name="chevronDown" size={12} className={sorted === "asc" ? "rotate-180" : undefined} />
                      ) : null}
                    </button>
                  ) : (
                    column.label
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {paddingTop > 0 ? <tr aria-hidden="true"><td colSpan={span} style={{ height: paddingTop }} /></tr> : null}
          {rowsToRender.map((virtualRow) => {
            const item = virtualRows[virtualRow.index];
            if (!item) return null;
            if (item.type === "group") {
              return (
                <tr key={item.key}>
                  <th scope="colgroup" colSpan={span} className="h-9 border-b border-ui-border bg-ui-highlight/40 px-4 text-start font-semibold">
                    {groupHead(item.section)}
                  </th>
                </tr>
              );
            }
            return tableRow(item.row);
          })}
          {paddingBottom > 0 ? <tr aria-hidden="true"><td colSpan={span} style={{ height: paddingBottom }} /></tr> : null}
        </tbody>
      </table>
    </div>
  );

  const phase = error && !rows.length ? "error" : loading ? "loading" : rows.length ? "ready" : "empty";
  let body: React.ReactNode;
  if (phase === "error") {
    body = (
      <Blank action={retry ? <ActionButton icon="refresh" onClick={retry}>{t("retry")}</ActionButton> : null}>
        <p role="alert">{formatUiError(error, t("failed"))}</p>
      </Blank>
    );
  } else if (phase === "loading") {
    body = (
      <div role="status" aria-label={t("loading")}>
        <LoadingRows />
      </div>
    );
  } else if (phase === "empty") {
    body = (
      <div role="status" data-state="empty" aria-busy={outdated || undefined}>
        {narrowed ? (
          <Blank action={<ActionButton onClick={reset}>{t("showAll")}</ActionButton>}>{t("noMatch")}</Blank>
        ) : (
          <Blank action={emptyAction}>{empty ?? t("none")}</Blank>
        )}
      </div>
    );
  } else if (phone && virtualized) {
    body = (
      <div ref={tableContainerRef} className="max-h-[calc(100vh-14rem)] overflow-auto" role="region" aria-label={label}>
        <ul className="divide-y divide-ui-border/70">
          {paddingTop > 0 ? <li aria-hidden="true" style={{ height: paddingTop }} /> : null}
          {rowsToRender.map((virtualRow) => {
            const item = virtualRows[virtualRow.index];
            if (!item) return null;
            if (item.type === "group") {
              return <li key={item.key} role="presentation"><h2 className="border-b border-ui-border bg-ui-highlight/60 px-4 py-2 font-semibold">{groupHead(item.section)}</h2></li>;
            }
            return <li key={item.key}>{phoneRow(item.row)}</li>;
          })}
          {paddingBottom > 0 ? <li aria-hidden="true" style={{ height: paddingBottom }} /> : null}
        </ul>
      </div>
    );
  } else if (phone) {
    body = sections.map((section) => (
      <React.Fragment key={section.key}>
        {group ? <h2 className="border-b border-ui-border bg-ui-highlight/60 px-4 py-2 font-semibold">{groupHead(section)}</h2> : null}
        <ul className="divide-y divide-ui-border/70">
          {section.rows.map((row) => <li key={rowId(row)}>{phoneRow(row)}</li>)}
        </ul>
      </React.Fragment>
    ));
  } else {
    body = table;
  }

  const openStatus = open ? status?.(open) : null;
  const panelBody =
    open && panel ? (
      <div className="flex flex-col gap-3">
        {openStatus ? <div><Chip tone={openStatus.tone}>{openStatus.label}</Chip></div> : null}
        {panel(open)}
      </div>
    ) : null;
  const closeButton = (
    <button type="button" aria-label={t("close")} onClick={() => change({ open: null })} className={cn(buttonClasses("quiet", "sm"), "w-11 px-0 md:w-9")}>
      <Icon name="x" />
    </button>
  );
  const pages = server ? Math.max(1, Math.ceil(total / pageSize)) : 1;
  const searchable = Boolean(memory || server?.searchKeys?.length || server?.pageSearch);
  const searchName = server?.pageSearch ?? server?.searchLabel ?? t("search");

  return (
    <section
      data-testid={testId}
      data-state={phase}
      aria-label={phone || !rows.length ? label : undefined}
      aria-busy={loading || outdated || undefined}
      className="overflow-hidden rounded-2xl border border-ui-border bg-ui-surface text-sm text-ui-ink"
    >
      {tabs}
      <div className="flex flex-wrap items-center gap-1 border-b border-ui-border px-3 py-2">
        {searchable ? (
          <label className={cn("relative block max-md:w-full", searchName.length > 24 ? "md:w-80" : "md:w-60")}>
            <span className="sr-only">{searchName}</span>
            <Icon name="search" size={15} className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 text-ui-subtle" />
            <input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={searchName}
              className={cn(fieldClasses, "ps-9 md:min-h-[34px]")}
            />
          </label>
        ) : null}
        <div className="flex min-w-0 items-center gap-0.5 max-md:w-full max-md:overflow-x-auto">{tools}</div>
        <div className="ms-auto flex items-center gap-2 max-md:hidden">
          <button type="button" className={cn(buttonClasses("quiet", "sm"), "font-medium")} onClick={exportRows} disabled={!rows.length}>
            <Icon name="download" size={15} />
            {t("export")}
          </button>
          {loading ? null : <span role="status" className="whitespace-nowrap text-[13px] tabular-nums text-ui-subtle">{t("total", { count: total })}</span>}
        </div>
      </div>
      {chips.length ? (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-ui-border px-3 py-2">
          {chips.map(({ filter, value, label: text }) => (
            <span key={`${filter.key}:${value}`} className="inline-flex min-h-[28px] items-center gap-1 rounded-full bg-ui-accent-soft ps-3 text-xs font-medium text-ui-accent-soft-ink">
              {text}
              <button
                type="button"
                aria-label={t("removeFilter", { name: text })}
                onClick={() => toggleFilter(filter.key, value)}
                className={cn("inline-flex h-11 w-11 items-center justify-center rounded-full md:h-7 md:w-7", focusInset)}
              >
                <Icon name="x" size={12} />
              </button>
            </span>
          ))}
          <button type="button" onClick={reset} className={cn(buttonClasses("quiet", "sm"), "font-medium")}>{t("clearAll")}</button>
        </div>
      ) : null}
      {picked.length ? (
        <div data-testid={`${testId}-selection-bar`} className="flex flex-wrap items-center gap-1 bg-ui-accent px-3 py-1.5 text-ui-accent-ink">
          <b role="status" className="me-auto font-semibold">{t("selected", { count: picked.length })}</b>
          {bulk.map((action) => (
            <button key={action.label} type="button" data-action-key={action.actionKey} onClick={() => action.run(picked)} className="inline-flex min-h-[44px] items-center gap-2 rounded-lg px-3 font-medium hover:underline md:min-h-[34px]">
              <Icon name={action.icon} size={15} />
              {action.label}
            </button>
          ))}
          <button type="button" onClick={exportRows} className="inline-flex min-h-[44px] items-center gap-2 rounded-lg px-3 font-medium hover:underline md:min-h-[34px]">
            <Icon name="download" size={15} />
            {t("export")}
          </button>
          <button type="button" onClick={() => { setSelected([]); report("selection.clear"); }} className="min-h-[44px] rounded-lg border border-current px-3 font-medium md:min-h-[34px]">
            {t("clearSelection")}
          </button>
        </div>
      ) : null}
      <div className="flex items-stretch">
        <div className={cn("min-w-0 flex-1", outdated && "opacity-60 transition-opacity delay-150")}>
          {body}
          {!loading && pages > 1 ? (
            <div className="flex items-center justify-end gap-1 border-t border-ui-border px-3 py-1.5 text-ui-subtle">
              <span className="me-2">
                {t("range", { from: (state.page - 1) * pageSize + 1, to: Math.min(total, state.page * pageSize), total })}
              </span>
              <button type="button" aria-label={t("previous")} disabled={state.page <= 1} onClick={() => change({ page: state.page - 1 })} className={cn(buttonClasses("quiet", "sm"), "w-11 px-0 md:w-9")}>
                <Icon name="back" />
              </button>
              <button type="button" aria-label={t("next")} disabled={state.page >= pages} onClick={() => change({ page: state.page + 1 })} className={cn(buttonClasses("quiet", "sm"), "w-11 px-0 md:w-9")}>
                <Icon name="chevronEnd" />
              </button>
            </div>
          ) : null}
        </div>
        {panelBody && open && wide ? (
          <aside aria-label={title(open)} data-testid={`${testId}-panel`} className="w-[348px] shrink-0 border-s border-ui-border-strong p-4">
            <div className="mb-2 flex items-start gap-2">
              <h2 className="min-w-0 flex-1 break-words text-base font-semibold"><bdi>{title(open)}</bdi></h2>
              {closeButton}
            </div>
            {panelBody}
          </aside>
        ) : null}
      </div>
      {panelBody && open && !wide ? (
        <Modal open onOpenChange={(next: boolean) => (next ? undefined : change({ open: null }))}>
          <ModalContent aria-describedby={undefined} data-testid={`${testId}-panel`} className="text-sm text-ui-ink">
            <div className="mb-3 flex items-start gap-2">
              <div className="min-w-0 flex-1"><ModalTitle><bdi>{title(open)}</bdi></ModalTitle></div>
              {closeButton}
            </div>
            {panelBody}
          </ModalContent>
        </Modal>
      ) : null}
    </section>
  );
}
