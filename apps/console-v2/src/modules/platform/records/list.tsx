// list.tsx: `/platform/records/$resource`, one list for any resource in the read registry. The server
// filters, sorts and pages; this page only asks and shows.
import { downloadBrowserExport } from '@/lib/browser-export';
import { useDeferredValue, useEffect, useId, useMemo, useState } from 'react';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { toCsvRow } from '@masarx/ui/csv';
import { phoneSlots } from '@/components/DataTable';
import { Icon } from '@/components/Icon';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { reportSavedView, savedViewItems, savedViewNote } from '@/components/savedViewMenu';
import { pushToast } from '@/components/toastStore';
import { usePalette } from '@/hooks/useOverlay';
import { getReadRegistry } from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { objectRecord } from '@/lib/data-source';
import { fill, useI18n } from '@/lib/i18n';
import { useIdentity } from '@/lib/identity';
import { redactJsonForOperator } from '@/lib/operator-redaction';
import {
  exportRecords,
  useRecords,
  useSharedViews,
  type RecordFilter,
  type RecordSort,
  type SharedView,
} from '@/lib/records-queries';
import { useSavedViews, type SavedListView } from '@/lib/saved-views-queries';
import { pushUrlParam, readUrlParam, useUrlSource } from '@/lib/url-params';
import { usePhone } from '@/lib/usePhone';
import { FilterForm, canFilter, filterText } from './filter-bar';
import { useFieldText } from './field-text';
import {
  canRead,
  defaultHidden,
  isStatusField,
  readResource,
  type RecordField,
  type RecordResource,
} from './model';
import { likeText } from './record-edit';
import { RecordLink } from './record-link';
import { RecordPanel } from './record-panel';

type Row = Record<string, unknown>;
type Density = 'compact' | 'comfortable' | 'cozy';
const DENSITIES: Density[] = ['compact', 'comfortable', 'cozy'];
const PAGE = 50;
const NO_ROWS: Row[] = [];

export function RecordsListModule({ resourceKey }: { resourceKey: string }) {
  const { t, locale } = useI18n();
  const { user, hasCapability } = useIdentity();
  const registry = getReadRegistry();
  const resource = useMemo(
    () => readResource(registry, resourceKey, locale),
    [registry, resourceKey, locale],
  );

  if (!resource) {
    return (
      <div className="page">
        <PageHeader eyebrow={t('platformRecords.title')} titleAccent={t('platformRecords.unknown')} />
        <StateView
          kind="empty"
          title={t('platformRecords.unknown')}
          hint={t('platformRecords.unknownHint')}
          action={
            <RecordLink className="btn btn--primary" href="/platform/records">
              {t('platformRecords.showAll')}
            </RecordLink>
          }
        />
      </div>
    );
  }
  if (!canRead(resource, { scopeType: user.access_scope_type, hasCapability })) {
    return (
      <div className="page">
        <PageHeader eyebrow={t('platformRecords.title')} titleAccent={resource.label} />
        <StateView
          kind="denied"
          capability={hasCapability(resource.capabilityRead) ? undefined : resource.capabilityRead}
        />
      </div>
    );
  }
  return <RecordsList key={resource.key} resource={resource} />;
}

/** Filters travel in the address so a link opens the same list. Anything unreadable is ignored. */
function readFilters(stored: string | null): RecordFilter[] {
  if (!stored) return [];
  try {
    return onlyFilters(JSON.parse(stored));
  } catch {
    return [];
  }
}

function onlyFilters(value: unknown): RecordFilter[] {
  return (Array.isArray(value) ? value : []).filter((entry): entry is RecordFilter => {
    const filter = objectRecord(entry);
    return Array.isArray(filter.rules) || (typeof filter.key === 'string' && typeof filter.op === 'string');
  });
}

/** A saved view in the shape the list already uses for the views from settings. */
function toListView(saved: SavedListView): SharedView {
  const config = objectRecord(saved.config);
  const sort = objectRecord(config.sort);
  const list = (value: unknown) => (Array.isArray(value) ? value.map(String) : []);
  return {
    id: saved.id,
    label: saved.name,
    filters: onlyFilters(config.filters),
    sort: typeof sort.key === 'string' ? { key: sort.key, dir: sort.dir === 'desc' ? 'desc' : 'asc' } : null,
    hidden: list(config.hidden),
    order: list(config.order),
  };
}

const preferencesKey = (resource: string) => `console-v2.records.${resource}`;

function readPreferences(resource: RecordResource): { hidden: string[]; density: Density | null } {
  try {
    const stored = objectRecord(JSON.parse(localStorage.getItem(preferencesKey(resource.key)) ?? 'null'));
    return {
      hidden: Array.isArray(stored.hidden) ? stored.hidden.map(String) : defaultHidden(resource),
      density: DENSITIES.find((density) => density === stored.density) ?? null,
    };
  } catch {
    return { hidden: defaultHidden(resource), density: null };
  }
}

function RecordsList({ resource }: { resource: RecordResource }) {
  const { t, fmtNumber } = useI18n();
  const { user, scope, hasCapability } = useIdentity();
  const palette = usePalette();
  const phone = usePhone();
  const searchId = useId();
  const url = useUrlSource();
  const focus = readUrlParam('focus', url);
  const storedFilters = readUrlParam('f', url);
  const filters = useMemo(() => readFilters(storedFilters), [storedFilters]);

  const [preferences, setPreferences] = useState(() => readPreferences(resource));
  const [view, setView] = useState<SharedView | null>(null);
  const [sort, setSort] = useState<RecordSort | null>(resource.sort);
  const [search, setSearch] = useState('');
  const query = useDeferredValue(search.trim());
  const [page, setPage] = useState(0);
  const [isFiltering, setIsFiltering] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const views = useSharedViews(resource.key, hasCapability(CAP.SETTINGS_READ));
  const saved = useSavedViews(`records.${resource.key}`);
  const savedViews = saved.data?.views ?? [];
  const activeSaved = savedViews.find((entry) => entry.id === view?.id);

  // Opens the list with the view this person chose, once, unless a link already narrows it.
  const [hasOpened, setHasOpened] = useState(false);
  if (saved.data && !hasOpened) {
    setHasOpened(true);
    const first = savedViews.find((entry) => entry.id === saved.data?.default_view_id);
    if (first && !storedFilters && !view) pickView(toListView(first));
  }

  useEffect(() => {
    try {
      localStorage.setItem(preferencesKey(resource.key), JSON.stringify(preferences));
    } catch {
      // Storage may be off; the choice then lasts until the page closes.
    }
  }, [resource.key, preferences]);

  const hidden = view?.hidden.length ? view.hidden : preferences.hidden;
  const order = view?.order ?? [];
  const position = (field: RecordField) =>
    order.includes(field.key) ? order.indexOf(field.key) : order.length;
  const columns = resource.fields
    .filter((field) => !hidden.includes(field.key))
    .sort((a, b) => position(a) - position(b));

  const searchFields = resource.fields.filter((field) => field.searchable);
  const tenant = user.access_scope_type === 'platform' ? scope.tenant : undefined;
  const applied: RecordFilter[] = [
    ...(tenant?.id && resource.tenantField
      ? [{ key: resource.tenantField, op: 'eq', value: tenant.id }]
      : []),
    ...(view?.filters ?? []),
    ...filters,
    ...(query && searchFields.length
      ? [
          {
            op: 'or' as const,
            rules: searchFields.map((field) => ({
              key: field.filterKey ?? field.key,
              op: 'ilike',
              value: likeText(query),
            })),
          },
        ]
      : []),
  ];
  const list = useRecords(resource.key, { filters: applied, sort, limit: PAGE, offset: page * PAGE });
  const rows = useMemo(
    () => list.data?.rows.map((row) => objectRecord(redactJsonForOperator(row))) ?? NO_ROWS,
    [list.data],
  );
  const total = list.data?.total ?? 0;
  const fieldText = useFieldText(columns, rows);

  function setFilters(next: RecordFilter[]) {
    setPage(0);
    pushUrlParam('f', next.length ? JSON.stringify(next) : null);
  }

  function pickView(next: SharedView | null) {
    setView(next);
    setSort(next?.sort ?? resource.sort);
    setPage(0);
  }

  function toggleSort(field: RecordField) {
    setSort((current) => ({
      key: field.key,
      dir: current?.key === field.key && current.dir === 'asc' ? 'desc' : 'asc',
    }));
    setPage(0);
  }

  function setHidden(next: string[]) {
    // A hand-picked set of columns replaces the shared view's own.
    setView((current) => (current ? { ...current, hidden: [] } : current));
    setPreferences((current) => ({ ...current, hidden: next }));
  }

  function openColumns() {
    palette.open({
      placeholder: t('platformRecords.columns'),
      items: resource.fields.map((field) => {
        const isShown = !hidden.includes(field.key);
        return {
          key: field.key,
          label: field.label,
          meta: isShown ? t('platformRecords.shown') : t('platformRecords.hidden'),
          onPick: () =>
            setHidden(isShown ? [...hidden, field.key] : hidden.filter((key) => key !== field.key)),
        };
      }),
    });
  }

  /** The list as it is now. The filters of the open view and the ones added since become one set. */
  function currentConfig(): Record<string, unknown> {
    return { filters: [...(view?.filters ?? []), ...filters], sort, hidden, order };
  }

  async function saveView(own: SavedListView | undefined) {
    const name =
      own?.name ??
      window
        .prompt(t('shell.table.nameView'), fill(t('shell.table.newViewName'), { n: savedViews.length + 1 }))
        ?.trim();
    if (!name) return;
    const result = await reportSavedView(
      t,
      saved.save(own ? { view_id: own.id, config: currentConfig() } : { name, config: currentConfig() }),
      fill(t(own ? 'shell.table.savedToView' : 'savedViews.created'), { name }),
    );
    if (!result) return;
    setView(toListView(result));
    if (filters.length) setFilters([]);
  }

  function openViews() {
    palette.open({
      placeholder: t('shell.table.viewsMenu'),
      items: [
        ...savedViews.map((entry) => ({
          key: entry.id,
          label: entry.name,
          meta: savedViewNote(t, entry, saved.data?.default_view_id === entry.id),
          section: t('shell.table.section.views'),
          onPick: () => pickView(toListView(entry)),
        })),
        {
          key: '__new__',
          label: t('shell.table.createView'),
          meta: '',
          section: t('shell.table.section.manage'),
          onPick: () => void saveView(undefined),
        },
        ...savedViewItems(t, saved, activeSaved, () => pickView(null)),
      ],
    });
  }

  function openSort() {
    palette.open({
      placeholder: t('shell.table.sort'),
      items: columns
        .filter((field) => field.type !== 'json')
        .flatMap((field) =>
          (['asc', 'desc'] as const).map((direction) => ({
            key: `${field.key}-${direction}`,
            label: `${field.label} ${direction === 'asc' ? '▲' : '▼'}`,
            onPick: () => {
              setSort({ key: field.key, dir: direction });
              setPage(0);
            },
          })),
        ),
    });
  }

  function nextDensity() {
    setPreferences((current) => ({
      ...current,
      density: DENSITIES[(DENSITIES.indexOf(current.density ?? 'comfortable') + 1) % DENSITIES.length]!,
    }));
  }

  async function exportCsv() {
    setIsExporting(true);
    try {
      const result = await exportRecords(resource.key, { filters: applied, sort });
      const lines = result.rows.map((row) => {
        const safe = objectRecord(redactJsonForOperator(row));
        return toCsvRow(columns.map((field) => csvValue(safe[field.key])));
      });
      const saved = await downloadBrowserExport(
        t,
        'records_csv',
        `${resource.key}.csv`,
        [toCsvRow(columns.map((field) => field.label)), ...lines].join('\n'),
      );
      if (!saved) return;
      const count = fmtNumber(result.rows.length);
      pushToast(
        fill(t(result.isCut ? 'platformRecords.exportCut' : 'platformRecords.exported'), { count }),
        result.isCut ? 'warn' : 'good',
      );
    } catch {
      pushToast(t('platformRecords.exportFailed'), 'danger');
    } finally {
      setIsExporting(false);
    }
  }

  const slots = phone
    ? phoneSlots(
        columns.map((field) => ({
          key: field.key,
          phone:
            isStatusField(field) && field === columns.find(isStatusField) ? ('status' as const) : undefined,
        })),
      )
    : null;
  const role = (name: string) => (phone ? name : undefined);
  const isNarrowed = filters.length > 0 || Boolean(query) || Boolean(view);
  const first = total ? page * PAGE + 1 : 0;
  const isLastPage =
    (page * PAGE + rows.length >= total && rows.length < PAGE) ||
    ((page + 1) * PAGE >= total && !list.data?.isEstimate);
  const tool = (
    iconName: string,
    label: string,
    onClick: () => void,
    state: { active?: boolean; disabled?: boolean } = {},
  ) => (
    <button
      type="button"
      className={`dt-tb-icon${state.active ? ' is-active' : ''}`}
      title={label}
      aria-label={label}
      aria-pressed={state.active}
      disabled={state.disabled}
      onClick={onClick}
    >
      <Icon name={iconName} size={14} />
      <span className="dt-tb-icon__name" aria-hidden="true">
        {label}
      </span>
    </button>
  );

  return (
    <div className="page">
      <PageHeader
        eyebrow={<RecordLink href="/platform/records">{t('platformRecords.title')}</RecordLink>}
        titleAccent={resource.label}
        pills={[
          ...(tenant?.id && !resource.tenantField
            ? [<Chip key="tenant" size="xs" kind="info" label={t('platformRecords.allOrganizations')} />]
            : []),
        ]}
        actions={
          resource.ownScreen
            ? [
                <RecordLink
                  key="own"
                  className="btn btn--ghost btn--sm"
                  href={resource.ownScreen}
                  testId="records-own-screen"
                >
                  {t('platformRecords.openOwnScreen')}
                </RecordLink>,
              ]
            : []
        }
      />
      <div className="dt-wrap" data-density={preferences.density ?? undefined}>
        <div className="dt-toolbar">
          {[null, ...(views.data ?? []), ...savedViews.map(toListView)].map((entry) => (
            <button
              key={entry?.id ?? ''}
              type="button"
              aria-pressed={view?.id === entry?.id}
              className={`dt-tb-view-tab${view?.id === entry?.id ? ' is-active' : ''}`}
              onClick={() => pickView(entry)}
            >
              {entry ? <bdi>{entry.label}</bdi> : t('common.all')}
            </button>
          ))}
          {saved.data ? (
            <button
              type="button"
              className="dt-tb-icon dt-tb-views"
              title={t('shell.table.switchViews')}
              aria-label={t('shell.table.switchViews')}
              onClick={openViews}
            >
              <Icon name="chevD" size={14} />
            </button>
          ) : null}
          {searchFields.length ? (
            <div className="dt-tb-search">
              <Icon name="search" size={12} />
              <input
                id={searchId}
                type="search"
                value={search}
                placeholder={t('platformRecords.search')}
                aria-label={t('platformRecords.search')}
                onChange={(event) => {
                  setSearch(event.target.value);
                  setPage(0);
                }}
              />
            </div>
          ) : null}
          <div className="dt-tb-spacer" />
          {resource.fields.some(canFilter)
            ? tool('filter', t('shell.table.filter'), () => setIsFiltering((open) => !open), {
                active: isFiltering || filters.length > 0,
              })
            : null}
          {tool('sort', t('shell.table.sort'), openSort)}
          {tool('columns', t('shell.table.columns'), openColumns)}
          {tool('density', t('shell.table.density'), nextDensity)}
          {tool('download', t('shell.table.export'), () => void exportCsv(), {
            disabled: isExporting || !total,
          })}
          {saved.data
            ? tool(
                'save',
                t('shell.table.save'),
                () => void saveView(activeSaved?.is_own ? activeSaved : undefined),
              )
            : null}
        </div>
        {isFiltering ? (
          <FilterForm
            resource={resource.key}
            fields={resource.fields}
            onAdd={(rule) => setFilters([...filters, rule])}
          />
        ) : null}
        {filters.length ? (
          <div className="dt-filters" style={{ display: 'flex' }}>
            {filters.map((filter, index) => {
              const label = filterText(filter, resource.fields, fieldText, t);
              return (
                <span key={`${index}-${label}`} className="chip chip--info">
                  <bdi>{label}</bdi>
                  <button
                    type="button"
                    className="chip-clear"
                    aria-label={fill(t('platformRecords.removeFilter'), { filter: label })}
                    onClick={() => setFilters(filters.filter((_, at) => at !== index))}
                  >
                    ×
                  </button>
                </span>
              );
            })}
          </div>
        ) : null}
        <div
          className={phone ? 'dt dt--rows' : 'dt'}
          tabIndex={0}
          aria-busy={list.isFetching}
          role="region"
          aria-label={resource.label}
        >
          {list.isPending ? <StateView kind="loading" /> : null}
          {list.isError ? <StateView kind="error" onRetry={() => void list.refetch()} /> : null}
          {list.isSuccess && !rows.length ? (
            <StateView
              kind="empty"
              title={isNarrowed ? t('platformRecords.noMatch') : t('platformRecords.noneYet')}
              hint=""
              action={
                isNarrowed ? (
                  <Button
                    label={t('platformRecords.clearFilters')}
                    onClick={() => {
                      setSearch('');
                      pickView(null);
                      setFilters([]);
                    }}
                  />
                ) : undefined
              }
            />
          ) : null}
          {list.isSuccess && rows.length ? (
            <table role={role('table')} className="dt__table">
              <thead role={role('rowgroup')}>
                <tr role={role('row')} className={phone ? 'dt-prow' : undefined}>
                  {columns.map((field) => {
                    const direction = sort?.key === field.key ? sort.dir : null;
                    return (
                      <th
                        key={field.key}
                        scope="col"
                        role={role('columnheader')}
                        data-phone={slots?.get(field.key)}
                        className={field.type === 'number' ? 'cell-num' : undefined}
                        aria-sort={direction ? (direction === 'asc' ? 'ascending' : 'descending') : undefined}
                      >
                        {field.type === 'json' ? (
                          field.label
                        ) : (
                          <button
                            type="button"
                            onClick={() => toggleSort(field)}
                            style={{ all: 'unset', cursor: 'pointer', minHeight: 24 }}
                            className="records-sort"
                          >
                            {field.label}
                            {direction ? (
                              <span className="sort-mark" aria-hidden="true">
                                {direction === 'asc' ? '▲' : '▼'}
                              </span>
                            ) : null}
                          </button>
                        )}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody role={role('rowgroup')}>
                {rows.map((row, index) => {
                  const id = String(row[resource.idKey] ?? '');
                  const open = () => pushUrlParam('focus', id);
                  return (
                    <tr
                      key={id || index}
                      role={role('row')}
                      className={phone ? 'dt-prow' : undefined}
                      tabIndex={id ? 0 : undefined}
                      data-testid="record-row"
                      aria-label={
                        id && columns[0]
                          ? fill(t('shell.table.openNamed'), { name: fieldText.text(columns[0], row) })
                          : undefined
                      }
                      onClick={id ? open : undefined}
                      onKeyDown={
                        id
                          ? (event) => {
                              if (event.key !== 'Enter' && event.key !== ' ') return;
                              event.preventDefault();
                              open();
                            }
                          : undefined
                      }
                    >
                      {columns.map((field) => (
                        <td
                          key={field.key}
                          role={role('cell')}
                          data-phone={slots?.get(field.key)}
                          className={
                            field.type === 'number'
                              ? 'cell-num'
                              : field.type === 'datetime' || field.type === 'date'
                                ? 'cell-date'
                                : undefined
                          }
                        >
                          {fieldText.node(field, row)}
                        </td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : null}
        </div>
        {list.isSuccess && (rows.length || page) ? (
          <nav
            aria-label={t('platformRecords.pages')}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              padding: '6px 10px',
              borderTop: '1px solid var(--line)',
            }}
          >
            <span role="status" className="muted" style={{ flex: 1 }}>
              {fill(t(list.data.isEstimate ? 'platformRecords.rangeAbout' : 'platformRecords.range'), {
                from: fmtNumber(first),
                to: fmtNumber(page * PAGE + rows.length),
                total: fmtNumber(Math.max(total, page * PAGE + rows.length)),
              })}
            </span>
            <button
              type="button"
              className="icon-btn"
              aria-label={t('platformRecords.previousPage')}
              disabled={!page}
              onClick={() => setPage(page - 1)}
            >
              <Icon name="chevL" size={14} />
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label={t('platformRecords.nextPage')}
              disabled={isLastPage}
              onClick={() => setPage(page + 1)}
            >
              <Icon name="chevR" size={14} />
            </button>
          </nav>
        ) : null}
      </div>
      {palette.node}
      {focus ? (
        <RecordPanel key={focus} resource={resource} id={focus} onClose={() => pushUrlParam('focus', null)} />
      ) : null}
    </div>
  );
}

/** Raw values, so a sheet can sort and sum them. Text a sheet would run as a formula is quoted. */
function csvValue(value: unknown): unknown {
  if (value !== null && typeof value === 'object') return JSON.stringify(value);
  return typeof value === 'string' && /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}
