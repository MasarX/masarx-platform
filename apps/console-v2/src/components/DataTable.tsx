// DataTable.tsx — TypeScript/React port of the Notion-class table from
// demo-v2/assets/js/components.js (lines ~474–1126: `dataTable(opts)` plus
// helpers `loadStash`, `saveStash`, `chipFromLookup`, `openDecisionTrail`,
// `exportSelectionCsv`).
//
// Behavior parity targets (what makes this Notion-class):
//   1. Single-row toolbar: saved views as tabs with counts + search + icon actions
//      (filter / sort / group / columns / density / export / save) +
//      filtered-count.
//   2. Multi-view stash in localStorage (one key per person, organization and `viewKey`),
//      identical schema to the demo: { activeViewId, views: { [id]: { … } } }.
//   3. Inline cell editing on dbl-click for text/number/date/boolean and
//      via reference picker for `lookup` / `reference` columns.
//   4. Per-column filters with operators eq/neq/in/contains/gte/lte/gt/lt/
//      empty/not_empty.
//   5. Single-column sort, click header toggles direction.
//   6. Group-by with sticky group header showing collapse arrow + checkbox +
//      count + sum/avg/count cycle pill + group ⋯ menu.
//   7. Selection with sticky bulk action bar (≥1 selected). Bulk +
//      universal-default actions ("Export selected", "Copy references").
//   8. Padding-row windowing when ≥100 rows (ROW_H = 30).
//   9. Universal default row actions: Open / Open in new tab /
//      Copy reference / Decision trail.
//  10. CSV export (visible cols, processed rows).
//  11. Built-in search across `searchKeys` (or all non-lookup string cols),
//      also matching each column's `searchText` (the label it renders).
//  12. Lookup chips when `col.lookup` is set, tones from data/lookups.
//
// Imperative overlays from the demo (`openDrawer`, `openModal`, `openPalette`,
// `openReferencePicker`) are replaced by React-native overlay hooks
// (useDrawer / useModal / usePalette). Each table instance owns its overlays
// and renders the overlay nodes inside its wrapper.

import {
  isValidElement,
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { toCsvRow } from '@masarx/ui/csv';
import * as api from '@/lib/api';
import { fill, useI18n, useT } from '@/lib/i18n';
import { useUnmountTimeouts } from '@/hooks/useUnmountTimeouts';
import { usePhone } from '@/lib/usePhone';
import { Icon } from '@/components/Icon';
import { Chip } from '@/components/Chip';
import { StateView } from '@/components/StateView';
import { buildDecisionTrailDrawerSpec, DecisionTrailDrawer } from '@/components/decisionTrail';
import { normalizeConsoleHref } from '@/lib/legacy-hash-navigation';
import { normalizeSafeSameOriginHref } from '@/lib/safe-url';
import { formatCapabilityTitle } from '@/lib/capabilities';
import { localizedLookupLabel, resolveKnownLookupFallback, resolveLookupTone } from '@/lib/lookup-label';

// ---------- Optional collaborator imports ----------
// These collaborators are owned by sibling tasks. We import permissively so
// the table degrades gracefully if a primitive isn't ready: missing modules
// fall back to inline implementations.
//
// `useDrawer / useModal / usePalette` come from a single overlay hook bundle.
// `pushToast` writes to a global toast store.
// `ScopePill / StateView` are visual primitives.

import {
  useDrawer as useDrawerImpl,
  usePalette as usePaletteImpl,
} from '@/hooks/useOverlay';
import { useIdentity, useSavedViewKey } from '@/lib/identity';
import type { PaletteItem as CanonicalPaletteItem } from '@/components/Palette';
import { pushToast } from '@/components/toastStore';
import { reportSavedView, savedViewItems, savedViewNote } from '@/components/savedViewMenu';
import { useSavedViews, type SavedViews } from '@/lib/saved-views-queries';
import { getVirtualTableWindow } from './DataTable.virtualization';

// ---------- Types ----------

export type DataTableColumnType =
  | 'text'
  | 'number'
  | 'date'
  | 'datetime'
  | 'currency'
  | 'select'
  | 'reference'
  | 'boolean'
  | 'tags';

export type DataTableColumnFormat = 'currency' | 'percent' | 'datetime' | 'date' | 'ms';

export interface DataTableReference<TItem = Record<string, unknown>> {
  items: TItem[];
  display: (r: TItem) => string;
  value: (r: TItem) => unknown;
  sub?: (r: TItem) => string;
  section?: string;
}

/** Where a column goes in the two-line phone row: see `phoneSlots`. `row` means the column draws the whole row itself. */
export type PhoneSlot = 'name' | 'status' | 'detail' | 'more' | 'row';

export interface DataTableColumn<T = Record<string, unknown>> {
  key: string;
  label: string;
  type?: DataTableColumnType;
  lookup?: string;
  reference?: DataTableReference;
  filterable?: boolean;
  sortable?: boolean;
  editable?: boolean;
  mono?: boolean;
  align?: 'left' | 'right' | 'center';
  format?: DataTableColumnFormat;
  width?: string;
  hidden?: boolean;
  // Overrides the place `phoneSlots` picks for this column on a phone.
  phone?: PhoneSlot;
  // Optional renderer override per column. The built-in formatters /
  // formatters[col.key] precedence match the demo behavior.
  render?: (raw: unknown, row: T) => ReactNode;
  // Plain text the column shows in the active language when `render` shows
  // something other than the raw value (#2315). The search box and the
  // column's "contains" filter match it as well as the raw value. Sorting,
  // "eq" filters, saved views and anything sent to the server keep the raw value.
  searchText?: (row: T) => string;
}

export interface DataTableAction<T = Record<string, unknown>> {
  label: string;
  icon?: string;
  capability?: string;
  capabilities?: string[];
  kind?: 'primary' | 'danger' | 'ghost';
  meta?: string;
  hidden?: boolean | ((row: T) => boolean);
  disabled?: boolean | ((row: T) => boolean);
  disabledReason?: string | ((row: T) => string | undefined);
  onClick: (row: T) => void;
}

export interface DataTableBulkAction<T = Record<string, unknown>> {
  label: string;
  icon?: string;
  capability?: string;
  capabilities?: string[];
  kind?: 'primary' | 'danger' | 'ghost';
  disabled?: boolean | ((rows: T[]) => boolean);
  disabledReason?: string | ((rows: T[]) => string | undefined);
  onClick: (rows: T[]) => void;
}

export interface DataTableGroupAction<T = Record<string, unknown>> {
  label: string;
  icon?: string;
  meta?: string;
  onClick: (rowsInGroup: T[], groupKey: unknown) => void;
}

export interface DataTableProps<T extends Record<string, unknown> = Record<string, unknown>> {
  columns: Array<DataTableColumn<T>>;
  rows: T[];
  formatters?: Record<string, (raw: unknown, row: T) => ReactNode>;
  onRowClick?: (row: T) => void;
  getRowClass?: (row: T) => string | undefined;
  onCellEdit?: (
    row: T,
    key: string,
    newValue: unknown,
    dryRun: boolean
  ) => Promise<{ ok: boolean; diff?: unknown; error?: string }>;
  bulkActions?: Array<DataTableBulkAction<T>>;
  rowActions?: Array<DataTableAction<T>>;
  groupActions?: Array<DataTableGroupAction<T>>;
  allowSelection?: boolean;
  emptyText?: string;
  viewKey?: string;
  legacyColumnKeyMap?: Record<string, string>;
  /** The view the table opens with until this browser stores one under `viewKey`. */
  defaultView?: ViewSnapshot;
  virtualize?: boolean;
  searchKeys?: string[];
  entityKind?: string;
  rowDeepLink?: (row: T) => string;
  /**
   * For a list the server filters, sorts and pages: the search box searches there, and the
   * filter, sort and export buttons, which only see the loaded rows, are left out.
   */
  serverSearch?: {
    value: string;
    onChange: (next: string) => void;
    label?: string;
    maxLength?: number;
    state?: ReactNode;
  };
}

// ---------- View stash shape (mirrors the demo localStorage schema) ----------

interface ViewSnapshot {
  name?: string;
  sort?: string | null;
  sortDir?: 'asc' | 'desc';
  filters?: Record<string, FilterValue>;
  groupBy?: string | null;
  density?: DensityMode | null;
  groupAggMode?: GroupAggMode;
  cols?: Record<string, { hidden?: boolean }>;
}

interface ViewStash {
  activeViewId?: string;
  views?: Record<string, ViewSnapshot>;
}

type FilterOp = 'eq' | 'neq' | 'in' | 'contains' | 'gte' | 'lte' | 'gt' | 'lt' | 'empty' | 'not_empty';
interface FilterValue {
  op?: FilterOp;
  value: unknown;
}

type DensityMode = 'compact' | 'comfortable' | 'cozy';
type GroupAggMode = 'count' | 'sum' | 'avg';

// ---------- LocalStorage stash helpers (port of loadStash/saveStash) ----------

export function migrateViewStashColumnKeys(
  stash: ViewStash,
  legacyColumnKeyMap?: Record<string, string>
): { stash: ViewStash; changed: boolean } {
  if (!legacyColumnKeyMap || !stash.views) {
    return { stash, changed: false };
  }
  const remapKey = (key: string): string =>
    Object.prototype.hasOwnProperty.call(legacyColumnKeyMap, key) ? legacyColumnKeyMap[key]! : key;

  let changed = false;
  const nextViews: Record<string, ViewSnapshot> = {};

  for (const [viewId, view] of Object.entries(stash.views)) {
    let viewChanged = false;
    const nextView: ViewSnapshot = { ...view };

    if (typeof view.sort === 'string') {
      const mapped = remapKey(view.sort);
      if (mapped !== view.sort) {
        nextView.sort = mapped;
        viewChanged = true;
      }
    }

    if (typeof view.groupBy === 'string') {
      const mapped = remapKey(view.groupBy);
      if (mapped !== view.groupBy) {
        nextView.groupBy = mapped;
        viewChanged = true;
      }
    }

    if (view.filters && typeof view.filters === 'object') {
      const nextFilters: Record<string, FilterValue> = {};
      let filtersChanged = false;
      for (const [key, val] of Object.entries(view.filters)) {
        const mapped = remapKey(key);
        if (mapped !== key) {
          filtersChanged = true;
          if (!Object.prototype.hasOwnProperty.call(view.filters, mapped)) {
            nextFilters[mapped] = val;
          }
        } else {
          nextFilters[key] = val;
        }
      }
      if (filtersChanged) {
        nextView.filters = nextFilters;
        viewChanged = true;
      }
    }

    if (view.cols && typeof view.cols === 'object') {
      const nextCols: Record<string, { hidden?: boolean }> = {};
      let colsChanged = false;
      for (const [key, val] of Object.entries(view.cols)) {
        const mapped = remapKey(key);
        if (mapped !== key) {
          colsChanged = true;
          if (!Object.prototype.hasOwnProperty.call(view.cols, mapped)) {
            nextCols[mapped] = val;
          }
        } else {
          nextCols[key] = val;
        }
      }
      if (colsChanged) {
        nextView.cols = nextCols;
        viewChanged = true;
      }
    }

    if (viewChanged) changed = true;
    nextViews[viewId] = viewChanged ? nextView : view;
  }

  return changed ? { stash: { ...stash, views: nextViews }, changed: true } : { stash, changed: false };
}

// `defaultView` seeds the default view only while nothing is stored; a stored view always wins.
function loadStash(
  key: string | null,
  legacyColumnKeyMap?: Record<string, string>,
  defaultView?: ViewSnapshot
): ViewStash {
  const initial: ViewStash = { views: { default: { name: 'Default', ...defaultView } }, activeViewId: 'default' };
  if (!key) return initial;
  try {
    const raw = JSON.parse(localStorage.getItem(key) || 'null');
    if (raw?.views) {
      const { stash, changed } = migrateViewStashColumnKeys(raw as ViewStash, legacyColumnKeyMap);
      if (changed) saveStash(key, stash);
      return stash;
    }
    // Migrate single-view legacy shape (sort/filters/cols at root)
    if (raw && (raw.sort || raw.filters || raw.cols || raw.groupBy)) {
      const upgraded: ViewStash = {
        activeViewId: 'default',
        views: { default: { name: 'Default', ...(raw as ViewSnapshot) } },
      };
      const { stash } = migrateViewStashColumnKeys(upgraded, legacyColumnKeyMap);
      saveStash(key, stash);
      return stash;
    }
  } catch {
    /* ignore */
  }
  return initial;
}

function saveStash(key: string | null, value: ViewStash): void {
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* ignore */
  }
}

// Saved views come from the server; the ids of their tabs carry where a view is from.
const SAVED = 's_';
const SETTINGS = 't_';
const isServerView = (id: string) => id.startsWith(SAVED) || id.startsWith(SETTINGS);

/** Keeps the parts of a stored view that have the shape this table writes. */
function readSnapshot(name: string, config: Record<string, unknown>): ViewSnapshot {
  const record = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const text = (value: unknown) => (typeof value === 'string' && value ? value : null);
  return {
    name,
    sort: text(config.sort),
    sortDir: config.sortDir === 'desc' ? 'desc' : 'asc',
    filters: Object.fromEntries(
      Object.entries(record(config.filters)).filter(([, filter]) => 'value' in record(filter))
    ) as Record<string, FilterValue>,
    groupBy: text(config.groupBy),
    density: (['compact', 'comfortable', 'cozy'] as const).find((mode) => mode === config.density) ?? null,
    groupAggMode: (['count', 'sum', 'avg'] as const).find((mode) => mode === config.groupAggMode) ?? 'count',
    cols: Object.fromEntries(
      Object.entries(record(config.cols)).map(([key, col]) => [key, { hidden: record(col).hidden === true }])
    ),
  };
}

/** A view from settings names its columns, sort and filters the way ui_table_views_v1 does. */
function readSettingsView(id: string, value: unknown, columnKeys: Set<string>): ViewSnapshot {
  const view = (value && typeof value === 'object' ? value : {}) as Record<string, Record<string, unknown> | undefined>;
  const hidden = Array.isArray(view.columns?.hidden) ? view.columns.hidden.map(String) : [];
  return readSnapshot(String(view.label || id), {
    sort: columnKeys.has(String(view.sort?.key)) ? view.sort?.key : null,
    sortDir: view.sort?.direction,
    filters: Object.fromEntries(
      Object.entries(view.filters ?? {})
        .filter(([key, filter]) => columnKeys.has(key) && (filter === null || typeof filter !== 'object'))
        .map(([key, filter]) => [key, { op: 'eq', value: filter }])
    ),
    cols: Object.fromEntries(hidden.map((key) => [key, { hidden: true }])),
  });
}

function serverSnapshots(data: SavedViews['data'], columnKeys: Set<string>): Record<string, ViewSnapshot> {
  if (!data) return {};
  return Object.fromEntries([
    ...data.views.map((view) => [SAVED + view.id, readSnapshot(view.name, view.config ?? {})]),
    ...Object.entries(data.settings_views).map(([id, view]) => [SETTINGS + id, readSettingsView(id, view, columnKeys)]),
  ]) as Record<string, ViewSnapshot>;
}

function reconcileColumnDefinitions<T>(
  current: Array<DataTableColumn<T>>,
  next: Array<DataTableColumn<T>>
): Array<DataTableColumn<T>> {
  const nextByKey = new Map(next.map((column) => [column.key, column]));
  const currentByKey = new Map(current.map((column) => [column.key, column]));
  const reconciled: Array<DataTableColumn<T>> = current
    .filter((column) => nextByKey.has(column.key))
    .map((column) => {
      const latest = nextByKey.get(column.key)!;
      return { ...latest, hidden: column.hidden ?? latest.hidden };
    });

  for (const column of next) {
    if (!currentByKey.has(column.key)) {
      reconciled.push({ ...column });
    }
  }

  return reconciled;
}

// ---------- Lookup helpers (strict; mirror data/lookups.js#lookupRow) -----
//
// AGENTS.md §2 (ZERO HARDCODING) + §4 (SSOT): tone/label come ONLY from
// the canonical lookup_values row. A missing (category, value) pair is
// surfaced as a danger-toned chip so the gap is visible rather than
// silently neutralized — fallbacks would mask the seed/category bug.

interface LookupEntry {
  value: unknown;
  label: string;
  tone?: string;
  rank?: number;
  metadata?: Record<string, unknown> | null;
}

function getLookupRow(category: string, value: unknown): LookupEntry | null {
  try {
    const list = (api.getLookups(category) as LookupEntry[]) || [];
    return list.find((r) => r.value === value) ?? null;
  } catch {
    return null;
  }
}

// Keys that hold a name people use, in order; the first one a row fills names it.
const ROW_NAME_KEYS = [
  'tracking_number',
  'tracking',
  'awb',
  'client_reference_number',
  'reference_number',
  'reference',
  'display_name',
  'provider_name',
  'name',
  'title',
  'email',
];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function firstFilled(row: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return null;
}

// The words in rendered cell content; a Chip and similar components carry theirs in `label`.
function nodeText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join('');
  if (!isValidElement<{ children?: ReactNode; label?: ReactNode }>(node)) return '';
  return nodeText(node.props.children ?? node.props.label);
}

function isInteractiveRowTarget(target: HTMLElement): boolean {
  if (target.closest('input,button,a,select,textarea,.dt-row-actions')) return true;

  const cell = target.closest('td');
  if (!cell) return false;

  return !!cell.querySelector('input,button,a,select,textarea,[role="button"],[role="link"]');
}

// Convert a snake_case / dotted lookup value into an operator-friendly Title
// Case label so a missing canonical row still renders something readable
// (e.g. `task_status/completed` -> `Completed`, `workflow_run_status/failed`
// -> `Failed`). Engineers debugging the gap still see the full canonical
// `<category>/<value>` path in the chip's title attribute.
function humanizeLookupValue(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw) return '—';
  return raw
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (m) => m.toUpperCase());
}

function ChipFromLookup({ category, value }: { category: string; value: unknown }): ReactNode {
  const { t, locale } = useI18n();
  if (value == null) return <span className="mono">—</span>;
  const row = getLookupRow(category, value);
  if (!row) {
    const fallback = resolveKnownLookupFallback(category, value, locale);
    if (fallback) {
      return <Chip label={fallback.label} kind={fallback.tone} size="xs" />;
    }
    // Loud-on-missing: render a danger-toned chip with an operator-friendly
    // humanized label, and put the canonical `<category>/<value>` in the
    // title attribute so engineers debugging the gap can still see the
    // exact missing lookup row.
    return (
      <Chip
        label={humanizeLookupValue(value)}
        kind="danger"
        size="xs"
        title={fill(t('shell.table.lookupMissing'), { ref: `${category}/${String(value)}` })}
      />
    );
  }
  const tone = resolveLookupTone(category, value, row);
  return <Chip label={localizedLookupLabel(category, row, locale)} kind={tone} size="xs" />;
}

// ---------- CSV export helpers (port of exportSelectionCsv + table exportCsv) ----------

export function downloadCsv(filename: string, csv: string): void {
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function exportSelectionCsv<T extends Record<string, unknown>>(
  rows: T[],
  cols: Array<DataTableColumn<T>>,
  tCount: (path: string, count: number) => string
): void {
  if (!rows.length) return;
  const visible = cols.filter((c) => !c.hidden);
  const head = toCsvRow(visible.map((c) => c.label));
  const lines = rows.map((r) => toCsvRow(visible.map((c) => r[c.key])));
  const csv = [head, ...lines].join('\n');
  downloadCsv(`selection-${Date.now()}.csv`, csv);
  pushToast(tCount('shell.table.exported', rows.length), 'good');
}

// ---------- Palette item shape (re-uses canonical Palette type so any
// extra fields like `value` / `disabled` flow through unchanged). ----------

type PaletteItem = CanonicalPaletteItem;

// ---------- Component ----------

const ROW_H = 30;
const PHONE_ROW_H = 58;
const VIRTUALIZE_THRESHOLD = 100;

/**
 * A phone row has two lines. The first column is the name, the first status or state column sits
 * beside it, and the next three columns that read without a heading make the second line. The rest
 * is in the panel the row opens. A column's `phone` wins over this order.
 */
export function phoneSlots(
  cols: ReadonlyArray<Pick<DataTableColumn, 'key' | 'type' | 'align' | 'format' | 'phone'>>
): Map<string, PhoneSlot> {
  const slots = new Map<string, PhoneSlot>();
  for (const c of cols) if (c.phone) slots.set(c.key, c.phone);
  const taken = (slot: PhoneSlot) => [...slots.values()].filter((s) => s === slot).length;
  for (const c of cols) {
    if (slots.has(c.key)) continue;
    const bareNumber = (c.type === 'number' || c.align === 'right') && c.format !== 'currency';
    if (!taken('name')) slots.set(c.key, 'name');
    else if (!taken('status') && /(^|[._])(status|state)$/.test(c.key)) slots.set(c.key, 'status');
    else if (taken('detail') < 3 && !bareNumber) slots.set(c.key, 'detail');
    else slots.set(c.key, 'more');
  }
  return slots;
}

const DOUBLE_CLICK_MS = 250;
// Rows kept ready above the view, and how many rows a scroll passes before the next ones are drawn.
const OVERSCAN = 8;
const SCROLL_STEP = 4;

/** Draws a row again only when one of `inputs` changes. `inputs` lists all that `render` reads. */
const TableRow = memo(
  function TableRow({ render }: { inputs: readonly unknown[]; render: () => ReactNode }) {
    return render();
  },
  (prev, next) => prev.inputs.every((input, i) => Object.is(input, next.inputs[i])),
);

export function DataTable<T extends Record<string, unknown> = Record<string, unknown>>(
  props: DataTableProps<T>
) {
  // A new owner starts a new table, so one person's filters are never stored under another's key.
  const owner = useSavedViewKey('owner');
  return <OwnedDataTable key={owner} {...props} />;
}

function OwnedDataTable<T extends Record<string, unknown>>(props: DataTableProps<T>) {
  const {
    columns: cols0,
    rows: rows0,
    formatters = {},
    onRowClick,
    getRowClass,
    onCellEdit,
    bulkActions: bulkActions0 = [],
    rowActions: rowActions0 = [],
    groupActions = [],
    allowSelection = true,
    emptyText,
    viewKey,
    legacyColumnKeyMap,
    defaultView,
    virtualize = true,
    searchKeys,
    serverSearch,
    entityKind,
    rowDeepLink,
  } = props;

  const i18n = useI18n();
  const { dir: textDirection, locale, fmtCurrency, fmtDateTime, fmtNumber, t, tCount } = i18n;
  // The default view keeps its stored English seed name; show it in the active language.
  const viewName = (id: string, v: { name?: string }) => (id === 'default' ? t('shell.table.defaultView') : v.name || id);
  const { hasCapability } = useIdentity();
  const storageKey = useSavedViewKey(viewKey);
  // Only a table whose rows open a panel gets phone rows, so nothing they leave out is out of reach.
  const phone = usePhone() && typeof onRowClick === 'function';
  const rowHeight = phone ? PHONE_ROW_H : ROW_H;

  function requiredCapabilities(action: { capability?: string; capabilities?: string[] }): string[] {
    return Array.from(new Set([action.capability, ...(action.capabilities ?? [])].filter(Boolean) as string[]));
  }

  function missingPermissionLabel(missing: string[]): string | undefined {
    if (!missing.length) return undefined;
    return missing.map((capability) => formatCapabilityTitle(capability, t)).join(t('shell.table.and'));
  }

  // ---------- Per-instance overlays ----------
  const drawer = useDrawerImpl();
  const palette = usePaletteImpl();

  // ---------- State init from stash (one-time) ----------
  // Callers pass `defaultView` inline, so keep the first one: a new object each render must not reload the stash.
  const [firstDefaultView] = useState(defaultView);
  const initialStash = useMemo<ViewStash>(
    () => loadStash(storageKey, legacyColumnKeyMap, firstDefaultView),
    [storageKey, legacyColumnKeyMap, firstDefaultView]
  );
  const initialActiveViewId = initialStash.activeViewId || 'default';
  const initialView: ViewSnapshot =
    initialStash.views?.[initialActiveViewId] ?? firstDefaultView ?? {};

  const [stashedAtStart] = useState(() => {
    try {
      return Boolean(storageKey && localStorage.getItem(storageKey));
    } catch {
      return false;
    }
  });
  const [activeViewId, setActiveViewId] = useState<string>(initialActiveViewId);
  const [columns, setColumns] = useState<Array<DataTableColumn<T>>>(() =>
    cols0.map((c) => ({ ...c, hidden: initialView.cols?.[c.key]?.hidden ?? c.hidden }))
  );
  const columnSchemaKey = useMemo(() => cols0.map((c) => c.key).join('\u001f'), [cols0]);
  const latestColumnByKey = useMemo(() => new Map(cols0.map((c) => [c.key, c])), [cols0]);
  const resolveColumn = useCallback(
    (column: DataTableColumn<T>): DataTableColumn<T> => {
      const latest = latestColumnByKey.get(column.key);
      if (!latest) return column;
      return { ...latest, hidden: column.hidden };
    },
    [latestColumnByKey],
  );
  const [rows, setRows] = useState<T[]>(rows0);
  const [sort, setSort] = useState<string | null>(initialView.sort ?? null);
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>(initialView.sortDir ?? 'asc');
  const [filters, setFilters] = useState<Record<string, FilterValue>>(initialView.filters || {});
  const [groupBy, setGroupBy] = useState<string | null>(initialView.groupBy ?? null);
  const [density, setDensity] = useState<DensityMode | null>(initialView.density ?? null);
  const [groupAggMode, setGroupAggMode] = useState<GroupAggMode>(
    initialView.groupAggMode ?? 'count'
  );
  const [searchQuery, setSearchQuery] = useState<string>('');
  // The box follows every key at once; the rows follow when the browser has time.
  const deferredQuery = useDeferredValue(searchQuery);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());
  const [windowStart, setWindowStart] = useState<number>(0);

  // Inline-edit state. `editing` keys the cell currently in input mode.
  const [editing, setEditing] = useState<{ rowKey: string; colKey: string } | null>(null);
  // Standalone fallback drawer for decision-trail when useDrawer hook isn't wired.
  const [dtRow, setDtRow] = useState<T | null>(null);

  // Keep `rows` in sync when caller-supplied rows change identity.
  useEffect(() => {
    setRows(rows0);
  }, [rows0]);

  const lastColumnSchemaKeyRef = useRef(columnSchemaKey);
  const latestColsRef = useRef(cols0);
  useLayoutEffect(() => {
    latestColsRef.current = cols0;
  });

  useEffect(() => {
    // Reconcile only when column identity changes: renderers/labels resolve
    // through latestColumnByKey, while visibility/order live in table state.
    if (lastColumnSchemaKeyRef.current === columnSchemaKey) return;
    lastColumnSchemaKeyRef.current = columnSchemaKey;
    setColumns((prev) => reconcileColumnDefinitions(prev, latestColsRef.current));
  }, [columnSchemaKey]);

  // ---------- Refs ----------
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const tableHostRef = useRef<HTMLDivElement | null>(null);

  // ---------- Saved views from the server ----------
  const saved = useSavedViews(viewKey);
  const serverViews = useMemo(
    () => serverSnapshots(saved.data, new Set(columnSchemaKey.split('\u001f'))),
    [saved.data, columnSchemaKey]
  );
  const activeSavedView = saved.data?.views.find((view) => SAVED + view.id === activeViewId);

  // ---------- Persist current state to active view ----------
  const currentSnapshot = useCallback(
    (): ViewSnapshot => ({
      sort,
      sortDir,
      filters,
      groupBy,
      density,
      groupAggMode,
      cols: Object.fromEntries(columns.map((c) => [c.key, { hidden: !!c.hidden }])),
    }),
    [sort, sortDir, filters, groupBy, density, groupAggMode, columns]
  );
  const persist = useCallback(() => {
    if (!storageKey) return;
    const cur = loadStash(storageKey, legacyColumnKeyMap);
    cur.activeViewId = activeViewId;
    cur.views = cur.views || { default: { name: 'Default' } };
    // Changes made while a server view is open stay here until the person saves them.
    for (const id of Object.keys(cur.views)) if (isServerView(id) && id !== activeViewId) delete cur.views[id];
    cur.views[activeViewId] = { ...(cur.views[activeViewId] || { name: 'Default' }), ...currentSnapshot() };
    saveStash(storageKey, cur);
  }, [storageKey, legacyColumnKeyMap, activeViewId, currentSnapshot]);

  // Auto-persist on any tracked piece of state changing.
  useEffect(() => {
    persist();
  }, [persist]);

  // ---------- View management helpers ----------
  const getViews = useCallback((): Record<string, ViewSnapshot> => {
    const local = loadStash(storageKey, legacyColumnKeyMap, firstDefaultView).views || { default: { name: 'Default' } };
    return { ...Object.fromEntries(Object.entries(local).filter(([id]) => !isServerView(id))), ...serverViews };
  }, [storageKey, legacyColumnKeyMap, firstDefaultView, serverViews]);

  const getActiveView = useCallback((): ViewSnapshot => {
    return getViews()[activeViewId] || { name: 'Default' };
  }, [getViews, activeViewId]);

  const applyView = useCallback(
    (viewId: string) => {
      const v = getViews()[viewId];
      if (!v) return;
      setActiveViewId(viewId);
      setSort(v.sort ?? null);
      setSortDir(v.sortDir ?? 'asc');
      setFilters(v.filters || {});
      setGroupBy(v.groupBy ?? null);
      setDensity(v.density ?? null);
      setGroupAggMode(v.groupAggMode ?? 'count');
      setColumns(cols0.map((c) => ({ ...c, hidden: v.cols?.[c.key]?.hidden ?? c.hidden })));
    },
    [cols0, getViews]
  );

  // Opens the list with the chosen view, once, unless the person already changed something.
  const [untouchedFilters] = useState(filters);
  const [hasOpened, setHasOpened] = useState(false);
  if (saved.data && isServerView(activeViewId) && !serverViews[activeViewId]) {
    applyView('default');
  } else if (saved.data && !hasOpened) {
    setHasOpened(true);
    const { default_view_id: own, settings_default_view_id: published } = saved.data;
    const first = own ? SAVED + own : published && !stashedAtStart ? SETTINGS + published : null;
    const isUntouched = activeViewId === initialActiveViewId && filters === untouchedFilters;
    if (first && serverViews[first] && isUntouched && first !== activeViewId) applyView(first);
  }

  const createView = useCallback(
    async (name: string, replaces?: string) => {
      if (saved.data) {
        const config = currentSnapshot() as Record<string, unknown>;
        const made = await reportSavedView(t, saved.save({ name, config }), fill(t('savedViews.created'), { name }));
        if (!made) return;
        if (replaces) {
          const stash = loadStash(storageKey, legacyColumnKeyMap);
          delete stash.views?.[replaces];
          saveStash(storageKey, stash);
        }
        setActiveViewId(SAVED + made.id);
        return;
      }
      const id = 'v_' + Date.now();
      const cur = loadStash(storageKey, legacyColumnKeyMap);
      cur.views = cur.views || { default: { name: 'Default' } };
      cur.views[id] = { name, ...currentSnapshot() };
      cur.activeViewId = id;
      saveStash(storageKey, cur);
      setActiveViewId(id);
    },
    [storageKey, legacyColumnKeyMap, currentSnapshot, saved, t]
  );

  const renameView = useCallback(
    (viewId: string, name: string) => {
      const cur = loadStash(storageKey, legacyColumnKeyMap);
      if (cur.views?.[viewId]) {
        cur.views[viewId].name = name;
        saveStash(storageKey, cur);
        // Force re-render: bump active id assignment to itself triggers persistence cycle.
        setActiveViewId((prev) => prev);
      }
    },
    [storageKey, legacyColumnKeyMap]
  );

  const deleteView = useCallback(
    (viewId: string) => {
      if (viewId === 'default') return;
      const cur = loadStash(storageKey, legacyColumnKeyMap);
      if (!cur.views) return;
      delete cur.views[viewId];
      if (activeViewId === viewId) {
        cur.activeViewId = 'default';
        saveStash(storageKey, cur);
        applyView('default');
      } else {
        saveStash(storageKey, cur);
        // Force re-render of view chip / tab strip.
        setActiveViewId((prev) => prev);
      }
    },
    [storageKey, legacyColumnKeyMap, activeViewId, applyView]
  );

  // ---------- Derived data ----------

  const visibleColumns = useMemo<Array<DataTableColumn<T>>>(
    () => columns.filter((c) => !c.hidden).map(resolveColumn),
    [columns, resolveColumn],
  );
  const phoneRows = phone && !visibleColumns.some((c) => c.phone === 'row');
  const slots = useMemo(() => (phoneRows ? phoneSlots(visibleColumns) : null), [phoneRows, visibleColumns]);
  // The phone layout changes `display`, which can drop the table's meaning for screen readers.
  const role = (name: string) => (phoneRows ? name : undefined);

  const rowKeyOf = useCallback((r: T, i: number): string => {
    const id = (r as { id?: unknown }).id ?? (r as { _key?: unknown })._key;
    return id != null ? String(id) : `_idx_${i}`;
  }, []);

  // Only tables with a `searchText` column re-filter when their column
  // definitions change (a new locale changes the label); others keep the memo.
  const searchTextColumns = cols0.some((c) => c.searchText) ? latestColumnByKey : null;

  const applyFilters = useCallback(
    (input: T[], active: Record<string, FilterValue>, query: string): T[] => {
      // Lower-cased substring match on the raw cell, or on the column's shown
      // label (`searchText`, read from the latest column so it follows the locale).
      const cellMatches = (row: T, key: string, needle: string): boolean => {
        if (String((row as Record<string, unknown>)[key] ?? '').toLowerCase().includes(needle)) return true;
        const shown = searchTextColumns?.get(key)?.searchText?.(row);
        return Boolean(shown) && String(shown).toLowerCase().includes(needle);
      };
      let out = input;
      for (const [k, f] of Object.entries(active)) {
        if (!f || f.value == null || f.value === '') continue;
        const v = f.value;
        out = out.filter((r) => {
          const cell = (r as Record<string, unknown>)[k];
          if (f.op === 'eq' || !f.op) return String(cell ?? '') === String(v);
          if (f.op === 'neq') return String(cell ?? '') !== String(v);
          if (f.op === 'in')
            return Array.isArray(v)
              ? (v as unknown[]).includes(cell)
              : String(cell ?? '').includes(String(v));
          if (f.op === 'contains') return cellMatches(r, k, String(v).toLowerCase());
          if (f.op === 'gte') return Number(cell) >= Number(v);
          if (f.op === 'lte') return Number(cell) <= Number(v);
          if (f.op === 'gt') return Number(cell) > Number(v);
          if (f.op === 'lt') return Number(cell) < Number(v);
          if (f.op === 'empty') return cell == null || cell === '';
          if (f.op === 'not_empty') return cell != null && cell !== '';
          return true;
        });
      }
      if (query) {
        const q = query.toLowerCase();
        const keys =
          searchKeys ||
          columns.filter((c) => !c.lookup).map((c) => c.key);
        out = out.filter((r) => keys.some((k) => cellMatches(r, k, q)));
      }
      return out;
    },
    [searchKeys, columns, searchTextColumns]
  );

  const applySort = useCallback(
    (input: T[]): T[] => {
      if (!sort) return input;
      const k = sort;
      const dir = sortDir === 'asc' ? 1 : -1;
      const out = [...input];
      out.sort((a, b) => {
        const av = (a as Record<string, unknown>)[k];
        const bv = (b as Record<string, unknown>)[k];
        if (av === bv) return 0;
        if (av == null) return 1;
        if (bv == null) return -1;
        return ((av as number | string) < (bv as number | string) ? -1 : 1) * dir;
      });
      return out;
    },
    [sort, sortDir]
  );

  // Old saved filters and column sorts cannot be applied to one page of a server result.
  const remote = !!serverSearch;
  const processed = useMemo<T[]>(
    () => remote ? rows : applySort(applyFilters(rows, filters, deferredQuery)),
    [remote, applySort, applyFilters, rows, filters, deferredQuery]
  );
  // Grouping looks up every row's place; searching the list for each one is slow on long lists.
  const placeOf = useMemo(() => new Map(processed.map((r, i) => [r, i])), [processed]);
  const keyOf = (r: T) => rowKeyOf(r, placeOf.get(r) ?? -1);

  // Rows each saved view shows before search. Memoized: the toolbar renders again on every scroll.
  const viewCounts = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(getViews()).map(([id, v]) => [
          id,
          remote ? rows.length : applyFilters(rows, id === activeViewId ? filters : v.filters ?? {}, '').length,
        ])
      ),
    [remote, getViews, applyFilters, rows, activeViewId, filters]
  );

  const displayReferenceForRow = useCallback(
    (row: T): string | null =>
      firstFilled(row, [...ROW_NAME_KEYS, 'slug', 'code', 'key', 'label', 'provider_id', 'operation_name']),
    []
  );

  // ---------- Universal default actions (must be appended after caller's) ----------

  const universalRowActions = useMemo<Array<DataTableAction<T>>>(() => {
    const acts: Array<DataTableAction<T>> = [];
    if (onRowClick) {
      acts.push({ label: t('shell.table.open'), icon: 'right', onClick: (r) => onRowClick(r) });
    }
    if (rowDeepLink) {
      acts.push({
        label: t('shell.table.openNewTab'),
        icon: 'external',
        onClick: (r) => {
          const safeHref = normalizeSafeSameOriginHref(normalizeConsoleHref(rowDeepLink(r)));
          if (safeHref) window.open(safeHref, '_blank', 'noopener,noreferrer');
        },
      });
    }
    acts.push({
      label: t('shell.table.copyReference'),
      icon: 'copy',
      onClick: (r) => {
        const reference = displayReferenceForRow(r);
        if (!reference) {
          pushToast(t('shell.table.noReference'), 'warn');
          return;
        }
        navigator.clipboard?.writeText(reference);
        pushToast(t('shell.table.referenceCopied'), 'good');
      },
    });
    acts.push({
      label: t('shell.table.decisionTrail'),
      icon: 'audit',
      onClick: (r) => {
        // Prefer the wired-up drawer hook; fall back to a standalone drawer.
        if (drawer && typeof drawer.open === 'function') {
          drawer.open(buildDecisionTrailDrawerSpec(r as Record<string, unknown>, entityKind, undefined, t));
        } else {
          setDtRow(r);
        }
      },
    });
    return acts;
  }, [onRowClick, rowDeepLink, drawer, entityKind, displayReferenceForRow, t]);

  const allRowActions = useMemo<Array<DataTableAction<T>>>(
    () => [...rowActions0, ...universalRowActions],
    [rowActions0, universalRowActions]
  );

  const universalBulkActions = useMemo<Array<DataTableBulkAction<T>>>(
    () => [
      {
        label: t('shell.table.exportSelected'),
        icon: 'download',
        kind: 'ghost',
        onClick: (rs) => exportSelectionCsv(rs, columns, tCount),
      },
      {
        label: t('shell.table.copyReferences'),
        icon: 'copy',
        kind: 'ghost',
        onClick: (rs) => {
          const references = rs.map((r) => displayReferenceForRow(r)).filter(Boolean);
          if (!references.length) {
            pushToast(t('shell.table.noReferences'), 'warn');
            return;
          }
          navigator.clipboard?.writeText(references.join('\n'));
          pushToast(tCount('shell.table.referencesCopied', references.length), 'good');
        },
      },
    ],
    [columns, displayReferenceForRow, t, tCount]
  );

  const allBulkActions = useMemo<Array<DataTableBulkAction<T>>>(
    () => [...bulkActions0, ...universalBulkActions],
    [bulkActions0, universalBulkActions]
  );

  // ---------- Palette helpers ----------

  function openPaletteSafe(items: PaletteItem[], placeholder?: string) {
    if (palette && typeof palette.open === 'function') {
      palette.open({
        items,
        placeholder,
        onPick: (it: PaletteItem) => it.onPick?.(),
      });
    } else {
      // Fallback: linear prompt picker. Acceptable since the palette hook is
      // expected to ship in this same milestone.
      const labels = items.map((it, i) => `${i + 1}. ${it.label}`).join('\n');
      const choice = window.prompt(
        `${placeholder || t('shell.table.pick')}\n${labels}\n\n${t('shell.table.enterNumber')}`
      );
      const idx = Number(choice) - 1;
      if (Number.isFinite(idx) && items[idx]) items[idx]!.onPick?.();
    }
  }

  // ---------- Toolbar menus ----------

  function noteFor(id: string): string {
    if (id === 'default') return '';
    if (id.startsWith(SETTINGS)) return t('savedViews.organization');
    const view = saved.data?.views.find((entry) => SAVED + entry.id === id);
    return view ? savedViewNote(t, view, saved.data?.default_view_id === view.id) : t('savedViews.thisBrowser');
  }

  function askViewName(): string | undefined {
    return window
      .prompt(t('shell.table.nameView'), fill(t('shell.table.newViewName'), { n: Object.keys(getViews()).length + 1 }))
      ?.trim();
  }

  function openViewMenu() {
    const views = getViews();
    const items: PaletteItem[] = [
      ...Object.entries(views).map(([id, v]) => ({
        label: `${id === activeViewId ? '✓ ' : '  '}${viewName(id, v)}`,
        key: id,
        section: t('shell.table.section.views'),
        meta: noteFor(id),
        onPick: () => applyView(id),
      })),
      {
        label: t('shell.table.createView'),
        key: '__new__',
        section: t('shell.table.section.manage'),
        onPick: () => {
          const name = askViewName();
          if (name) void createView(name);
        },
      },
    ];
    items.push(...savedViewItems(t, saved, activeSavedView, () => applyView('default')));
    if (activeViewId !== 'default' && !isServerView(activeViewId)) {
      items.push({
        label: t('shell.table.renameView'),
        key: '__rename__',
        section: t('shell.table.section.manage'),
        onPick: () => {
          const name = window.prompt(t('shell.table.newName'), getActiveView().name || '');
          if (name) renameView(activeViewId, name);
        },
      });
      items.push({
        label: t('shell.table.deleteView'),
        key: '__delete__',
        section: t('shell.table.section.manage'),
        onPick: () => {
          if (window.confirm(fill(t('shell.table.deleteConfirm'), { name: getActiveView().name ?? '' }))) deleteView(activeViewId);
        },
      });
    }
    items.push({
      label: t('shell.table.resetAll'),
      key: '__reset__',
      section: t('shell.table.section.reset'),
      onPick: () => {
        setFilters({});
        setSort(null);
        setGroupBy(null);
        setColumns((prev) => prev.map((c) => ({ ...c, hidden: false })));
      },
    });
    openPaletteSafe(items, t('shell.table.viewsMenu'));
  }

  function openFilterMenu() {
    const filterable = columns.filter((c) => c.filterable !== false);
    const items: PaletteItem[] = filterable.map((c) => ({
      label: fill(t('shell.table.filterBy'), { label: c.label }),
      key: c.key,
      section: t('shell.table.section.columns'),
      onPick: () => promptFilter(c),
    }));
    openPaletteSafe(items, t('shell.table.filterMenu'));
  }

  function promptFilter(col: DataTableColumn<T>) {
    const current = filters[col.key]?.value ?? '';
    if (col.lookup) {
      pickReference(col.label, { kind: 'lookup', category: col.lookup }, true, (val) => {
        if (val == null) {
          setFilters((prev) => {
            const next = { ...prev };
            delete next[col.key];
            return next;
          });
        } else {
          setFilters((prev) => ({ ...prev, [col.key]: { op: 'eq', value: val } }));
        }
      });
      return;
    }
    if (col.reference) {
      pickReference(col.label, { kind: 'reference', ...col.reference }, true, (val) => {
        if (val == null) {
          setFilters((prev) => {
            const next = { ...prev };
            delete next[col.key];
            return next;
          });
        } else {
          setFilters((prev) => ({ ...prev, [col.key]: { op: 'eq', value: val } }));
        }
      });
      return;
    }
    const v = window.prompt(fill(t('shell.table.filterPrompt'), { label: col.label }), String(current ?? ''));
    if (v == null) return;
    if (!v) {
      setFilters((prev) => {
        const next = { ...prev };
        delete next[col.key];
        return next;
      });
    } else {
      setFilters((prev) => ({ ...prev, [col.key]: { op: 'contains', value: v } }));
    }
  }

  function openSortMenu() {
    const sortable = columns.filter((c) => c.sortable !== false);
    const items: PaletteItem[] = [
      ...sortable.map((c) => ({
        label: `${c.label} ↑`,
        key: `${c.key}:asc`,
        section: t('shell.table.section.ascending'),
        onPick: () => {
          setSort(c.key);
          setSortDir('asc');
        },
      })),
      ...sortable.map((c) => ({
        label: `${c.label} ↓`,
        key: `${c.key}:desc`,
        section: t('shell.table.section.descending'),
        onPick: () => {
          setSort(c.key);
          setSortDir('desc');
        },
      })),
      {
        label: t('shell.table.clearSort'),
        key: 'clear',
        section: t('shell.table.section.reset'),
        onPick: () => setSort(null),
      },
    ];
    openPaletteSafe(items, t('shell.table.sortMenu'));
  }

  function openGroupMenu() {
    const items: PaletteItem[] = [
      {
        label: t('shell.table.noGrouping'),
        key: 'none',
        section: t('shell.table.section.reset'),
        onPick: () => setGroupBy(null),
      },
      ...columns
        .filter((c) => c.lookup || c.type === 'select')
        .map((c) => ({
          label: fill(t('shell.table.groupBy'), { label: c.label }),
          key: c.key,
          section: t('shell.table.section.columns'),
          onPick: () => setGroupBy(c.key),
        })),
    ];
    openPaletteSafe(items, t('shell.table.groupMenu'));
  }

  function openColumnsMenu() {
    const items: PaletteItem[] = columns.map((c) => ({
      label: `${c.hidden ? '☐' : '☑'} ${c.label}`,
      key: c.key,
      section: t('shell.table.section.toggleVisibility'),
      onPick: () =>
        setColumns((prev) => prev.map((p) => (p.key === c.key ? { ...p, hidden: !p.hidden } : p))),
    }));
    openPaletteSafe(items, t('shell.table.columnsMenu'));
  }

  function openDensityMenu() {
    const items: PaletteItem[] = [
      {
        label: t('shell.density.compactLabel'),
        key: 'compact',
        section: t('shell.table.section.density'),
        onPick: () => setDensity('compact'),
      },
      {
        label: t('shell.density.comfortableLabel'),
        key: 'comfortable',
        section: t('shell.table.section.density'),
        onPick: () => setDensity('comfortable'),
      },
      { label: t('shell.density.cozyLabel'), key: 'cozy', section: t('shell.table.section.density'), onPick: () => setDensity('cozy') },
      {
        label: t('shell.density.inherit'),
        key: 'inherit',
        section: t('shell.table.section.reset'),
        onPick: () => setDensity(null),
      },
    ];
    openPaletteSafe(items, t('shell.table.densityMenu'));
  }

  function openRowContext(row: T) {
    const visibleRowActions = allRowActions.filter((a) =>
      !(typeof a.hidden === 'function' ? a.hidden(row) : Boolean(a.hidden))
    );
    const items: PaletteItem[] = visibleRowActions.map((a) => {
      const missing = requiredCapabilities(a).filter((capability) => !hasCapability(capability));
      const allowed = missing.length === 0;
      const actionDisabled =
        typeof a.disabled === 'function' ? a.disabled(row) : Boolean(a.disabled);
      const disabledReason =
        typeof a.disabledReason === 'function' ? a.disabledReason(row) : a.disabledReason;
      return {
        label: a.label,
        key: a.label,
        section: a.kind === 'danger' ? t('shell.table.section.danger') : t('shell.table.section.actions'),
        meta: !allowed ? missingPermissionLabel(missing) : actionDisabled ? disabledReason ?? a.meta : a.meta,
        disabled: !allowed || actionDisabled,
        onPick: () => {
          if (!allowed || actionDisabled) return;
          a.onClick?.(row);
        },
      };
    });
    openPaletteSafe(items, t('shell.table.rowActionsMenu'));
  }

  function openGroupActionsMenu(key: unknown, group: T[]) {
    const items: PaletteItem[] = [
      {
        label: fill(t('shell.table.selectGroupCount'), { n: group.length }),
        key: 'sel-all',
        section: t('shell.table.section.selection'),
        onPick: () => {
          setSelected((prev) => {
            const next = new Set(prev);
            group.forEach((r) => next.add(keyOf(r)));
            return next;
          });
        },
      },
      {
        label: t('shell.table.clearGroupSelection'),
        key: 'sel-none',
        section: t('shell.table.section.selection'),
        onPick: () => {
          setSelected((prev) => {
            const next = new Set(prev);
            group.forEach((r) => next.delete(keyOf(r)));
            return next;
          });
        },
      },
      {
        label: t('shell.table.collapseOthers'),
        key: 'collapse-others',
        section: t('shell.table.section.view'),
        onPick: () => {
          if (!groupBy) return;
          const allKeys = Array.from(groupRows(processed, groupBy).keys());
          setCollapsedGroups(
            new Set(allKeys.filter((k) => String(k) !== String(key)).map(String))
          );
        },
      },
      {
        label: t('shell.table.expandAll'),
        key: 'expand-all',
        section: t('shell.table.section.view'),
        onPick: () => setCollapsedGroups(new Set()),
      },
      ...groupActions.map((a) => ({
        label: a.label,
        key: `ga-${a.label}`,
        section: t('shell.table.section.groupActions'),
        meta: a.meta,
        onPick: () => a.onClick?.(group, key),
      })),
    ];
    openPaletteSafe(items, t('shell.table.groupActionsMenu'));
  }

  function pickReference(
    title: string,
    source:
      | { kind: 'lookup'; category: string }
      | ({ kind: 'reference' } & DataTableReference),
    allowClear: boolean,
    onPick: (val: unknown) => void
  ) {
    let items: PaletteItem[] = [];
    if (source.kind === 'lookup') {
      const list = (api.getLookups(source.category) as LookupEntry[]) || [];
      items = list.map((r) => ({
        label: r.label,
        key: r.value as string,
        meta: String(r.tone || r.rank || ''),
        section: source.category,
      }));
    } else {
      items = (source.items || []).map((r) => ({
        label: source.display(r),
        key: String(source.value(r) ?? ''),
        meta: source.sub?.(r),
        section: source.section || t('shell.table.section.items'),
      }));
    }
    if (allowClear) {
      items.unshift({ label: t('shell.table.clearChoice'), key: null, section: t('shell.table.section.action') });
    }
    // Wrap onPick into a single closure so the palette can fire it with the chosen key.
    const wrapped: PaletteItem[] = items.map((it) => ({
      ...it,
      onPick: () => onPick(it.key),
    }));
    openPaletteSafe(wrapped, fill(t('shell.table.pickValue'), { title: title || t('shell.table.value') }));
  }

  // ---------- Inline editor commit ----------

  async function commitEdit(row: T, col: DataTableColumn<T>, newValue: unknown) {
    try {
      const res = await onCellEdit?.(row, col.key, newValue, false);
      if (res?.ok === false) {
        pushToast(t('shell.table.editFailed'), 'danger');
        setEditing(null);
        return;
      }
      // Mutate local rows (caller is also expected to refresh via res.diff / rows).
      setRows((prev) => prev.map((r) => (r === row ? { ...r, [col.key]: newValue } : r)));
      pushToast(fill(t('shell.table.saved'), { label: col.label }), 'good');
    } catch {
      pushToast(t('shell.table.editFailed'), 'danger');
    } finally {
      setEditing(null);
    }
  }

  // The latest row click; a waiting row opens only while its own click is still the latest.
  const latestRowClick = useRef(0);
  const scheduleTimeout = useUnmountTimeouts();

  function startInlineEdit(col: DataTableColumn<T>, row: T) {
    if (!col.editable || !onCellEdit) return;
    if (col.lookup) {
      pickReference(col.label, { kind: 'lookup', category: col.lookup }, false, (val) =>
        commitEdit(row, col, val)
      );
      return;
    }
    if (col.reference) {
      pickReference(col.label, { kind: 'reference', ...col.reference }, false, (val) =>
        commitEdit(row, col, val)
      );
      return;
    }
    if (col.type === 'boolean') {
      commitEdit(row, col, !(row as Record<string, unknown>)[col.key]);
      return;
    }
    setEditing({ rowKey: keyOf(row), colKey: col.key });
  }

  // ---------- Cell rendering ----------

  function renderCellContent(c: DataTableColumn<T>, r: T): ReactNode {
    const raw = (r as Record<string, unknown>)[c.key];
    if (c.format === 'currency') {
      // AGENTS.md §2 (W30/G1): no ISO-code fallback. Per-row currency
      // sources strictly from the row's `cod_currency` / `currency`
      // field; missing ⇒ bare number (caller wraps the cell in
      // module-scoped tenant_currency context).
      const currency =
        ((r as Record<string, unknown>).cod_currency as string) ||
        ((r as Record<string, unknown>).currency as string) ||
        '';
      return fmtCurrency(Number(raw) || 0, currency);
    }
    if (c.format === 'percent') {
      return raw == null ? '—' : `${(Number(raw) * 100).toFixed(1)}%`;
    }
    if (c.format === 'datetime') {
      return raw == null || raw === '' || raw === 0 ? '—' : fmtDateTime(raw as string | number | Date);
    }
    if (c.format === 'date') {
      return raw ? fmtDateTime(raw as string | number | Date, { month: 'short', day: 'numeric' }) : '—';
    }
    if (c.format === 'ms') {
      return raw == null ? '—' : `${fmtNumber(Number(raw))}ms`;
    }
    if (c.render) return c.render(raw, r);
    if (formatters[c.key]) return formatters[c.key]!(raw, r);
    if (c.lookup) return <ChipFromLookup category={c.lookup} value={raw} />;
    if (c.type === 'boolean') return raw ? '✓' : '—';
    if (c.type === 'tags' && Array.isArray(raw)) {
      return (
        <span>
          {(raw as string[]).map((tt, i) => (
            <Chip key={`${tt}-${i}`} label={tt} kind="neutral" size="xs" />
          ))}
        </span>
      );
    }
    return raw == null ? '—' : String(raw);
  }

  function renderCell(c: DataTableColumn<T>, r: T, ri: number, slot?: PhoneSlot): ReactNode {
    const isEditableCell = !!(c.editable && onCellEdit);
    const isEditing =
      editing && editing.rowKey === rowKeyOf(r, ri) && editing.colKey === c.key;
    const cls = [
      c.align === 'right' ? 'cell-num' : '',
      c.mono ? 'mono' : '',
      c.format === 'datetime' || c.format === 'date' ? 'cell-date' : '',
      isEditableCell ? 'is-editable' : '',
    ]
      .filter(Boolean)
      .join(' ');

    if (isEditing && c.type !== 'boolean' && !c.lookup && !c.reference) {
      return (
        <td
          key={c.key}
          role={role('cell')}
          data-phone={slot}
          className={cls || undefined}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <InlineInput
            type={c.type}
            initial={(r as Record<string, unknown>)[c.key]}
            onCommit={(value) => commitEdit(r, c, value)}
            onCancel={() => setEditing(null)}
          />
        </td>
      );
    }

    const content = renderCellContent(c, r);
    const isolate =
      textDirection === 'rtl' && c.mono && (typeof content === 'string' || typeof content === 'number');
    return (
      <td
        key={c.key}
        role={role('cell')}
        data-phone={slot}
        className={cls || undefined}
        title={isEditableCell ? t('shell.table.doubleClickEdit') : undefined}
        onDoubleClick={
          isEditableCell
            ? (e) => {
                e.stopPropagation();
                latestRowClick.current += 1;
                startInlineEdit(c, r);
              }
            : undefined
        }
      >
        {isolate ? <bdi>{content}</bdi> : content}
      </td>
    );
  }

  // ---------- Group-by helpers ----------

  function groupRows(input: T[], key: string): Map<unknown, T[]> {
    const m = new Map<unknown, T[]>();
    input.forEach((r) => {
      const k = (r as Record<string, unknown>)[key] ?? '—';
      if (!m.has(k)) m.set(k, []);
      m.get(k)!.push(r);
    });
    return m;
  }

  // The caller's current label, so chips and group headers follow a language switch.
  function columnLabel(key: string): string {
    return latestColumnByKey.get(key)?.label || humanizeLookupValue(key);
  }

  // The text the grouped cells show, from any row in the group.
  function formatGroupKey(colKey: string, key: unknown, sample: T): string {
    const col = latestColumnByKey.get(colKey);
    const shown = col?.searchText?.(sample);
    if (shown) return shown;
    if (!col?.lookup) return String(key);
    const row = getLookupRow(col.lookup, key);
    return row ? localizedLookupLabel(col.lookup, row, locale) : humanizeLookupValue(key);
  }

  function formatAgg(v: number, col: DataTableColumn<T>): string {
    // AGENTS.md §2 (W30/G1): no ISO-code fallback. Module-scoped
    // tenant_currency context wraps the table; aggregations render
    // bare numbers when no row-level currency is available.
    if (col.format === 'currency') return fmtCurrency(v, '');
    if (col.format === 'ms') return `${fmtNumber(Math.round(v))}ms`;
    return fmtNumber(typeof v === 'number' ? +v.toFixed(2) : v);
  }

  // ---------- CSV (full table) ----------

  function exportCsv() {
    const cols = visibleColumns;
    const head = toCsvRow(cols.map((c) => c.label));
    const lines = processed.map((r) =>
      toCsvRow(cols.map((c) => (r as Record<string, unknown>)[c.key]))
    );
    const csv = [head, ...lines].join('\n');
    downloadCsv(`${viewKey || 'table'}-${Date.now()}.csv`, csv);
    pushToast(tCount('shell.table.exported', processed.length), 'good');
  }

  function saveCurrentToView() {
    if (saved.data && activeViewId !== 'default') {
      const name = getActiveView().name ?? '';
      if (activeSavedView?.is_own) {
        const config = currentSnapshot() as Record<string, unknown>;
        const change = saved.save({ view_id: activeSavedView.id, config });
        void reportSavedView(t, change, fill(t('shell.table.savedToView'), { name }));
      } else if (isServerView(activeViewId)) {
        // Somebody else's view stays as it is; the changes become a view of this person.
        const own = askViewName();
        if (own) void createView(own);
      } else {
        // A view this browser kept moves to the person's account.
        void createView(name, activeViewId);
      }
      return;
    }
    persist();
    pushToast(fill(t('shell.table.savedToView'), { name: viewName(activeViewId, getActiveView()) }), 'good');
  }

  // ---------- Scroll listener for virtualization ----------

  useEffect(() => {
    if (!virtualize || rows.length < VIRTUALIZE_THRESHOLD) return;
    const host = tableHostRef.current;
    if (!host) return;
    let ticking = false;
    const onScroll = () => {
      if (!ticking) {
        ticking = true;
        requestAnimationFrame(() => {
          const top = Math.floor(host.scrollTop / rowHeight / SCROLL_STEP) * SCROLL_STEP;
          setWindowStart(Math.max(0, top - OVERSCAN));
          ticking = false;
        });
      }
    };
    host.addEventListener('scroll', onScroll);
    return () => host.removeEventListener('scroll', onScroll);
  }, [virtualize, rows.length, rowHeight]);

  // ---------- Render: toolbar ----------

  const filterCount = Object.keys(filters).length;
  const views = getViews();
  // The first four views, plus the active one when it comes later in the list.
  const viewTabs = Object.entries(views).filter(([id], i) => i < 4 || id === activeViewId);


  function renderToolbar(): ReactNode {
    const ibtn = (
      iconName: string,
      title: string,
      active: boolean,
      onClick: () => void,
      name: string,
      badge?: number | string | null
    ) => (
      <button
        type="button"
        className={`dt-tb-icon ${active ? 'is-active' : ''}`}
        title={title}
        aria-label={title}
        onClick={onClick}
      >
        <span>
          <Icon name={iconName} size={14} />
        </span>
        {/* Shown when the toolbar is wide; the full name is always the accessible name. */}
        <span className="dt-tb-icon__name" aria-hidden="true">{name}</span>
        {badge ? <span className="dt-tb-icon__badge mono">{String(badge)}</span> : null}
      </button>
    );

    return (
      <div className="dt-toolbar">
        {viewTabs.map(([id, v]) => {
          const active = id === activeViewId;
          return (
            <button
              key={id}
              type="button"
              className={`dt-tb-view-tab ${active ? 'is-active' : ''}`.trim()}
              aria-pressed={active}
              onClick={active ? undefined : () => applyView(id)}
              title={active ? undefined : fill(t('shell.table.switchTo'), { name: viewName(id, v) })}
            >
              {viewName(id, v)} <span className="dt-tb-view__count">{viewCounts[id] ?? ''}</span>
            </button>
          );
        })}
        <button
          type="button"
          className="dt-tb-icon dt-tb-views"
          onClick={openViewMenu}
          title={t('shell.table.switchViews')}
          aria-label={t('shell.table.switchViews')}
        >
          <Icon name="chevD" size={14} />
        </button>
        <div className="dt-tb-search">
          <span>
            <Icon name="search" size={12} />
          </span>
          <input
            type="text"
            aria-label={serverSearch?.label}
            maxLength={serverSearch?.maxLength}
            placeholder={serverSearch?.label ?? t('shell.table.search')}
            value={serverSearch ? serverSearch.value : searchQuery}
            onChange={(e) => (serverSearch ? serverSearch.onChange : setSearchQuery)(e.target.value)}
          />
        </div>
        <div className="dt-tb-spacer" />
        {serverSearch ? null : (
          <>
            {ibtn(
              'filter',
              filterCount ? tCount('shell.table.filters', filterCount) : t('shell.table.filter'),
              filterCount > 0,
              openFilterMenu,
              t('shell.table.filter'),
              filterCount || null
            )}
            {ibtn(
              'sort',
              sort ? fill(t('shell.table.sortActive'), { key: columnLabel(sort), dir: sortDir === 'asc' ? '↑' : '↓' }) : t('shell.table.sort'),
              !!sort,
              openSortMenu,
              t('shell.table.sort')
            )}
          </>
        )}
        {ibtn(
          'layers',
          groupBy ? fill(t('shell.table.groupBy'), { label: columnLabel(groupBy) }) : t('shell.table.group'),
          !!groupBy,
          openGroupMenu,
          t('shell.table.group')
        )}
        {ibtn(
          'columns',
          fill(t('shell.table.columnsCount'), { shown: visibleColumns.length, total: columns.length }),
          false,
          openColumnsMenu,
          t('shell.table.columns')
        )}
        {ibtn(
          'density',
          fill(t('shell.table.densityActive'), { density: density ? t(`shell.density.${density}`, density) : t('shell.density.inheritShort') }),
          !!density,
          openDensityMenu,
          t('shell.table.density')
        )}
        <span className="dt-tb-divider" />
        {serverSearch ? null : ibtn('download', t('shell.table.exportCsv'), false, exportCsv, t('shell.table.export'))}
        {ibtn('save', t('shell.table.saveView'), false, saveCurrentToView, t('shell.table.save'))}
        <span className="dt-tb-count mono">
          {processed.length}/{rows.length}
        </span>
      </div>
    );
  }

  // ---------- Render: filter chip row ----------

  function renderFilterRow(): ReactNode {
    const filterEntries = remote ? [] : Object.entries(filters);
    const hasAny = filterEntries.length || (!remote && sort) || groupBy;
    if (!hasAny) return null;
    return (
      <div className="dt-filters" style={{ display: 'flex' }}>
        {filterEntries.map(([k, f]) => {
          return (
            <span key={k} className="chip chip--info">
              <span>{`${columnLabel(k)}: `}</span>
              <span className="mono">{String(f.value)}</span>
              <button
                type="button"
                className="chip-clear"
                aria-label={t('shell.table.clearFilter')}
                onClick={() =>
                  setFilters((prev) => {
                    const next = { ...prev };
                    delete next[k];
                    return next;
                  })
                }
              >
                ×
              </button>
            </span>
          );
        })}
        {!remote && sort ? (
          <span className="chip">
            <span>{fill(t('shell.table.sortChip'), { key: columnLabel(sort), dir: sortDir === 'asc' ? '↑' : '↓' })}</span>
            <button
              type="button"
              className="chip-clear"
              aria-label={t('shell.table.clearSort')}
              onClick={() => setSort(null)}
            >
              ×
            </button>
          </span>
        ) : null}
        {groupBy ? (
          <span className="chip">
            <span>{fill(t('shell.table.groupChip'), { key: columnLabel(groupBy) })}</span>
            <button
              type="button"
              className="chip-clear"
              aria-label={t('shell.table.clearGroup')}
              onClick={() => setGroupBy(null)}
            >
              ×
            </button>
          </span>
        ) : null}
      </div>
    );
  }

  // ---------- Render: bulk action bar ----------

  function renderBulkBar(): ReactNode {
    const count = selected.size;
    if (!count) return null;
    const sel = processed.filter((r, idx) => selected.has(rowKeyOf(r, idx)));
    return (
      <div className="dt-bulkbar">
        <span className="mono" style={{ fontWeight: 600 }}>{fill(t('shell.table.selected'), { n: count })}</span>
        <div style={{ flex: 1 }} />
        {allBulkActions.map((a, i) => {
          const missing = requiredCapabilities(a).filter((capability) => !hasCapability(capability));
          const disabledByAction = typeof a.disabled === 'function' ? a.disabled(sel) : Boolean(a.disabled);
          const actionDisabledReason = typeof a.disabledReason === 'function' ? a.disabledReason(sel) : a.disabledReason;
          const allowed = missing.length === 0;
          const disabled = !allowed || disabledByAction;
          const title = missingPermissionLabel(missing) || actionDisabledReason;
          return (
            <button
              key={`${a.label}-${i}`}
              type="button"
              className={`btn btn--sm ${
                a.kind === 'primary'
                  ? 'btn--primary'
                  : a.kind === 'danger'
                  ? 'btn--danger'
                  : 'btn--ghost'
              }`}
              disabled={disabled}
              aria-disabled={disabled || undefined}
              title={title}
              onClick={() => {
                if (disabled) return;
                a.onClick?.(sel);
              }}
            >
              {a.icon ? (
                <span>
                  <Icon name={a.icon} size={12} />
                </span>
              ) : null}
              <span>{a.label}</span>
            </button>
          );
        })}
        <button
          type="button"
          className="btn btn--sm btn--ghost"
          onClick={() => setSelected(new Set())}
        >
          {t('shell.table.clear')}
        </button>
      </div>
    );
  }

  // ---------- Render: header ----------

  function renderHeader(): ReactNode {
    const cols = visibleColumns;
    const allChecked = selected.size > 0 && selected.size === processed.length;
    return (
      <thead role={role('rowgroup')}>
        <tr role={role('row')} className={phoneRows ? 'dt-prow' : undefined}>
          {allowSelection ? (
            <th role={role('columnheader')} className="dt-checkbox">
              <input
                type="checkbox"
                aria-label={t('shell.table.selectAll')}
                checked={allChecked}
                onChange={(e) => {
                  if (e.target.checked) {
                    const next = new Set<string>();
                    processed.forEach((r, i) => next.add(rowKeyOf(r, i)));
                    setSelected(next);
                  } else {
                    setSelected(new Set());
                  }
                }}
              />
            </th>
          ) : null}
          {cols.map((c) => (
            <th
              key={c.key}
              role={role('columnheader')}
              data-phone={slots?.get(c.key)}
              className={c.align === 'right' ? 'cell-num' : undefined}
              style={c.width ? { width: c.width } : undefined}
              title={c.editable ? fill(t('shell.table.editableColumn'), { label: c.label }) : c.label}
              onClick={
                !remote && c.sortable !== false
                  ? () => {
                      if (sort === c.key) {
                        setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
                      } else {
                        setSort(c.key);
                        setSortDir('asc');
                      }
                    }
                  : undefined
              }
            >
              <span>{c.label}</span>
              {c.editable ? (
                <span className="dt-th-mark" title={t('shell.table.editable')}>
                  {' ✎'}
                </span>
              ) : null}
              {!remote && sort === c.key ? (
                <span className="sort-mark">{sortDir === 'asc' ? '▲' : '▼'}</span>
              ) : null}
            </th>
          ))}
          {allRowActions.length ? (
            <th role={role('columnheader')} className="dt-th-actions">
              <span className="sr-only">{t('shell.table.rowActions')}</span>
            </th>
          ) : null}
        </tr>
      </thead>
    );
  }

  // ---------- Render: a single row ----------

  // The row's own name, else the first text it shows, for screen readers; never an internal id it does not show.
  function rowName(r: T, cols: Array<DataTableColumn<T>>): string | null {
    const own = firstFilled(r, ROW_NAME_KEYS);
    if (own) return own;
    for (const c of cols) {
      const row = c.lookup && !c.render && !formatters[c.key] ? getLookupRow(c.lookup, r[c.key]) : null;
      const shown = row
        ? localizedLookupLabel(c.lookup!, row, locale)
        : c.searchText?.(r) || nodeText(renderCellContent(c, r));
      const text = shown.replace(/\s+/g, ' ').trim();
      if (/[\p{L}\p{N}]/u.test(text) && !UUID.test(text)) return text;
    }
    return null;
  }

  function openRowLabel(r: T, cols: Array<DataTableColumn<T>>): string {
    const name = rowName(r, cols) ?? t('shell.table.record');
    const kind = entityKind ? t(`shell.table.entity.${entityKind}`, '') : '';
    return kind ? fill(t('shell.table.openRow'), { kind, id: name }) : fill(t('shell.table.openNamed'), { name });
  }

  function renderRow(r: T, i: number, cols: Array<DataTableColumn<T>>): ReactNode {
    const k = rowKeyOf(r, i);
    // `props` is a new object whenever the caller renders, so renderers that read anything outside
    // the row stay current. Selecting, searching, sorting and scrolling keep the same `props`.
    const inputs = [
      props, r, k, cols, phoneRows, selected.has(k), editing?.rowKey === k ? editing.colKey : null, i18n, hasCapability,
    ];
    return <TableRow key={k} inputs={inputs} render={() => drawRow(r, i, k, cols)} />;
  }

  function drawRow(r: T, i: number, k: string, cols: Array<DataTableColumn<T>>): ReactNode {
    const trClass = [phoneRows ? 'dt-prow' : '', getRowClass?.(r) || '', selected.has(k) ? 'is-selected' : '']
      .filter(Boolean)
      .join(' ');
    const canOpenRow = typeof onRowClick === 'function';
    return (
      <tr
        role={role('row')}
        className={trClass || undefined}
        tabIndex={canOpenRow ? 0 : undefined}
        aria-label={canOpenRow ? openRowLabel(r, cols) : undefined}
        onClick={(e) => {
          // Mirror the demo guard: don't trigger row-click on form/action interactions.
          const target = e.target as HTMLElement;
          if (isInteractiveRowTarget(target)) return;
          latestRowClick.current += 1;
          // A double-click edits these cells, so wait for it before the row opens over the table.
          if (!phoneRows && target.closest('td.is-editable')) {
            const click = latestRowClick.current;
            if (e.detail < 2) {
              scheduleTimeout(() => {
                if (latestRowClick.current === click) onRowClick?.(r);
              }, DOUBLE_CLICK_MS);
            }
            return;
          }
          onRowClick?.(r);
        }}
        onKeyDown={
          canOpenRow
            ? (e) => {
                const target = e.target as HTMLElement;
                if (isInteractiveRowTarget(target)) return;
                if (e.key !== 'Enter' && e.key !== ' ') return;
                e.preventDefault();
                onRowClick?.(r);
              }
            : undefined
        }
        onContextMenu={
          allRowActions.length
            ? (e) => {
                e.preventDefault();
                openRowContext(r);
              }
            : undefined
        }
      >
        {allowSelection ? (
          <td role={role('cell')} className="dt-checkbox">
            <input
              type="checkbox"
              aria-label={t('shell.table.selectRow')}
              checked={selected.has(k)}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => {
                setSelected((prev) => {
                  const next = new Set(prev);
                  if (e.target.checked) next.add(k);
                  else next.delete(k);
                  return next;
                });
              }}
            />
          </td>
        ) : null}
        {cols.map((c) => renderCell(c, r, i, slots?.get(c.key)))}
        {allRowActions.length ? (
          <td role={role('cell')} className="dt-row-actions">
            <button
              type="button"
              className="icon-btn"
              aria-label={t('shell.table.rowActions')}
              onClick={(e) => {
                e.stopPropagation();
                openRowContext(r);
              }}
            >
              ⋯
            </button>
          </td>
        ) : null}
      </tr>
    );
  }

  // ---------- Render: body (with grouping + virtualization) ----------

  function renderBody(): ReactNode {
    const cols = visibleColumns;
    const colCount = cols.length + (allowSelection ? 1 : 0) + (allRowActions.length ? 1 : 0);

    // The empty state renders beside the table, not in a cell (see the top-level render).
    if (!processed.length) return null;

    if (groupBy) {
      const groups = groupRows(processed, groupBy);
      const numericCols = cols.filter(
        (c) => c.type === 'number' || c.format === 'currency' || c.format === 'ms'
      );
      const tbodyChildren: ReactNode[] = [];
      for (const [key, group] of groups) {
        const collapsed = collapsedGroups.has(String(key));
        const allSelectedInGroup = group.every((r) => selected.has(keyOf(r)));
        let aggLabel = `${group.length}`;
        if (groupAggMode !== 'count' && numericCols.length) {
          const c = numericCols[0]!;
          if (groupAggMode === 'sum') {
            const s = group.reduce(
              (acc, r) => acc + (Number((r as Record<string, unknown>)[c.key]) || 0),
              0
            );
            aggLabel = `Σ ${c.label} ${formatAgg(s, c)}`;
          } else if (groupAggMode === 'avg') {
            const a =
              group.reduce(
                (acc, r) => acc + (Number((r as Record<string, unknown>)[c.key]) || 0),
                0
              ) / Math.max(1, group.length);
            aggLabel = `μ ${c.label} ${formatAgg(a, c)}`;
          }
        }

        tbodyChildren.push(
          <tr
            key={`group-${String(key)}`}
            role={role('row')}
            className="dt-group-row"
            data-group-key={String(key)}
          >
            <td role={role('cell')} colSpan={colCount}>
              <div className="dt-group-cell">
                <button
                  type="button"
                  className="dt-group-toggle"
                  aria-label={collapsed ? t('shell.table.expandGroup') : t('shell.table.collapseGroup')}
                  onClick={(e) => {
                    e.stopPropagation();
                    setCollapsedGroups((prev) => {
                      const next = new Set(prev);
                      if (collapsed) next.delete(String(key));
                      else next.add(String(key));
                      return next;
                    });
                  }}
                >
                  {collapsed ? '▸' : '▾'}
                </button>
                {allowSelection ? (
                  <input
                    type="checkbox"
                    aria-label={t('shell.table.selectGroup')}
                    className="dt-group-check"
                    checked={allSelectedInGroup}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => {
                      setSelected((prev) => {
                        const next = new Set(prev);
                        if (e.target.checked) {
                          group.forEach((r) => next.add(keyOf(r)));
                        } else {
                          group.forEach((r) => next.delete(keyOf(r)));
                        }
                        return next;
                      });
                    }}
                  />
                ) : null}
                <span className="dt-group-name">
                  <span
                    style={{
                      color: 'var(--ink-3)',
                      fontSize: '11px',
                      marginInlineEnd: '6px',
                    }}
                  >
                    {columnLabel(groupBy)}
                  </span>
                  <span className="mono" style={{ fontWeight: 600 }}>
                    {formatGroupKey(groupBy, key, group[0]!)}
                  </span>
                </span>
                <button
                  type="button"
                  className="dt-group-agg mono"
                  title={t('shell.table.cycleAgg')}
                  onClick={(e) => {
                    e.stopPropagation();
                    setGroupAggMode((m) =>
                      m === 'count' ? 'sum' : m === 'sum' ? 'avg' : 'count'
                    );
                  }}
                >
                  {aggLabel}
                </button>
                <div style={{ flex: 1 }} />
                {groupActions.length ? (
                  <button
                    type="button"
                    className="dt-group-menu"
                    title={t('shell.table.groupActions')}
                    onClick={(e) => {
                      e.stopPropagation();
                      openGroupActionsMenu(key, group);
                    }}
                  >
                    ⋯
                  </button>
                ) : null}
              </div>
            </td>
          </tr>
        );
        if (!collapsed) {
          group.forEach((r) => tbodyChildren.push(renderRow(r, placeOf.get(r) ?? -1, cols)));
        }
      }
      return <tbody role={role('rowgroup')}>{tbodyChildren}</tbody>;
    }

    // Virtualized window
    if (virtualize && processed.length >= VIRTUALIZE_THRESHOLD) {
      const viewportH = tableHostRef.current?.clientHeight || 600;
      const window = getVirtualTableWindow(processed.length, windowStart, viewportH, rowHeight);
      const win = processed.slice(window.start, window.end);
      return (
        <tbody role={role('rowgroup')}>
          {window.padTop > 0 ? (
            <tr aria-hidden="true">
              <td
                colSpan={colCount}
                style={{ padding: 0, height: `${window.padTop}px`, border: 'none' }}
              />
            </tr>
          ) : null}
          {win.map((r, i) => renderRow(r, i + window.start, cols))}
          {window.padBottom > 0 ? (
            <tr aria-hidden="true">
              <td
                colSpan={colCount}
                style={{ padding: 0, height: `${window.padBottom}px`, border: 'none' }}
              />
            </tr>
          ) : null}
        </tbody>
      );
    }

    return <tbody role={role('rowgroup')}>{processed.map((r, i) => renderRow(r, i, cols))}</tbody>;
  }

  // ---------- Top-level render ----------

  const wrapStyle: CSSProperties | undefined = density
    ? ({ ['--dt-density' as const]: density } as CSSProperties)
    : undefined;

  return (
    <div
      ref={wrapRef}
      className="dt-wrap"
      data-density={density || undefined}
      style={wrapStyle}
    >
      {renderToolbar()}
      {renderFilterRow()}
      {renderBulkBar()}
      <div ref={tableHostRef} className={phoneRows ? 'dt dt--rows' : 'dt'} tabIndex={0}>
        <table role={role('table')} className="dt__table">
          {renderHeader()}
          {renderBody()}
        </table>
        {/* Beside the table: a cell spanning every column is as wide as the columns, wider than a phone. */}
        {processed.length ? null : serverSearch?.state ?? <StateView kind="empty" hint={emptyText} />}
      </div>
      {/* Per-instance overlay nodes — render them so the hooks have a portal anchor. */}
      {drawer?.node ?? null}
      {palette?.node ?? null}
      {/* Standalone fallback for decision-trail when no useDrawer is wired. */}
      {dtRow ? (
        <DecisionTrailDrawer
          row={dtRow as Record<string, unknown>}
          entityKind={entityKind}
          onClose={() => setDtRow(null)}
        />
      ) : null}
    </div>
  );
}

// ---------- Inline input (used for text/number/date/datetime inline edits) ----------

interface InlineInputProps {
  type?: DataTableColumnType;
  initial: unknown;
  onCommit: (value: unknown) => void;
  onCancel: () => void;
}

function InlineInput({ type, initial, onCommit, onCancel }: InlineInputProps) {
  const [value, setValue] = useState<string>(initial == null ? '' : String(initial));
  const ref = useRef<HTMLInputElement | null>(null);
  const committedRef = useRef<boolean>(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const inputType =
    type === 'number'
      ? 'number'
      : type === 'date'
      ? 'date'
      : type === 'datetime'
      ? 'datetime-local'
      : 'text';
  function done(commit: boolean) {
    if (committedRef.current) return;
    committedRef.current = true;
    if (commit) {
      onCommit(type === 'number' ? Number(value) : value);
    } else {
      onCancel();
    }
  }
  return (
    <input
      ref={ref}
      type={inputType}
      className="dt-inline-input"
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => done(true)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          done(true);
          e.preventDefault();
        } else if (e.key === 'Escape') {
          done(false);
          e.preventDefault();
        }
      }}
    />
  );
}

export default DataTable;
