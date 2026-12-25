// PluginCatalogViews.tsx: the plugin catalog as one list (worst health first) or as cards.
import { Chip, type ChipKind } from '@/components/Chip';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { lookupRow } from '@/lib/api';
import { humanizeToken } from '@/lib/display-text';
import { fill, useI18n } from '@/lib/i18n';
import { useCatalogWord } from './_catalog-words';

export interface CatalogItem extends Record<string, unknown> {
  id: string;
  name: string;
  vendor: string | null;
  kind: string;
  version: string | null;
  /** The named flow that the active version is bound to. */
  usedFor: string | null;
  bindingLabel: string;
  versionCount: number;
  bindingCount: number;
  activeBindingCount: number;
  health: number | null;
  status: string;
  pendingReview: boolean;
}

interface ViewProps {
  items: CatalogItem[];
  focusedId: string | null;
  onOpen: (id: string) => void;
}

export function PluginStatusChip({ value }: { value: string }) {
  const word = useCatalogWord();
  const row = lookupRow('plugin_status', value);
  return (
    <Chip
      label={word(value, row?.label ?? humanizeToken(value))}
      kind={(row?.tone as ChipKind) ?? 'neutral'}
      size="xs"
    />
  );
}

/** Shows a version status only where its lookup row asks for a badge (`metadata.is_chip_visible`). */
export function PluginVersionRowChip({ value }: { value: string }) {
  const row = lookupRow('plugin_status', value);
  return row && row.metadata?.is_chip_visible !== true ? null : <PluginStatusChip value={value} />;
}

function HealthText({ health }: { health: number | null }) {
  const { fmtNumber } = useI18n();
  return health == null ? (
    '—'
  ) : (
    <bdi>{fmtNumber(health, { style: 'percent', maximumFractionDigits: 1 })}</bdi>
  );
}

export function PluginCatalogList({ items, focusedId, onOpen }: ViewProps) {
  const { t, fmtNumber } = useI18n();
  const word = useCatalogWord();
  const text = (raw: unknown) => (raw ? <bdi>{String(raw)}</bdi> : '—');
  const columns: Array<DataTableColumn<CatalogItem>> = [
    {
      key: 'name',
      label: t('integrationsCatalog.list.integration'),
      sortable: true,
      filterable: true,
      render: text,
    },
    {
      key: 'kind',
      label: t('integrationsCatalog.list.kind'),
      sortable: true,
      filterable: true,
      render: text,
    },
    {
      key: 'usedFor',
      label: t('integrationsCatalog.list.usedFor'),
      sortable: true,
      filterable: true,
      render: text,
    },
    { key: 'version', label: t('integrationsCatalog.list.version'), mono: true, render: text },
    {
      key: 'health',
      label: t('integrationsCatalog.list.working'),
      align: 'right',
      sortable: true,
      render: (_raw, row) => <HealthText health={row.health} />,
    },
    {
      key: 'status',
      label: t('integrationsCatalog.list.status'),
      sortable: true,
      filterable: true,
      searchText: (row) =>
        word(row.status, lookupRow('plugin_status', row.status)?.label ?? humanizeToken(row.status)),
      render: (_raw, row) => (
        <span style={{ display: 'inline-flex', gap: 4, flexWrap: 'wrap' }}>
          <PluginStatusChip value={row.status} />
          {row.pendingReview ? <PluginVersionRowChip value="pending_review" /> : null}
        </span>
      ),
    },
    {
      key: 'activeBindingCount',
      label: t('integrationsCatalog.list.bindings'),
      hidden: true,
      render: (_raw, row) =>
        row.bindingCount > 0 ? (
          <bdi>{`${fmtNumber(row.activeBindingCount)}/${fmtNumber(row.bindingCount)}`}</bdi>
        ) : (
          '—'
        ),
    },
    {
      key: 'versionCount',
      label: t('integrationsCatalog.list.versions'),
      align: 'right',
      sortable: true,
      hidden: true,
      render: (raw) => (raw ? fmtNumber(Number(raw)) : '—'),
    },
    {
      key: 'vendor',
      label: t('integrationsCatalog.list.vendor'),
      sortable: true,
      filterable: true,
      hidden: true,
      render: text,
    },
  ];
  return (
    <DataTable<CatalogItem>
      columns={columns}
      rows={items}
      viewKey="integration_plugins"
      entityKind={t('integrationsCatalog.list.rowKind')}
      getRowClass={(row) => (row.id === focusedId ? 'is-active' : undefined)}
      rowDeepLink={(row) => `/integrations/catalog?focus=${encodeURIComponent(row.id)}`}
      onRowClick={(row) => onOpen(row.id)}
    />
  );
}

export function PluginCatalogCards({ items, focusedId, onOpen }: ViewProps) {
  const { t, fmtNumber } = useI18n();
  const facts = (item: CatalogItem) => [
    {
      id: 'versions',
      label: t('integrationsCatalog.list.versions'),
      value: item.versionCount > 0 ? fmtNumber(item.versionCount) : '—',
    },
    {
      id: 'bindings',
      label: t('integrationsCatalog.list.bindings'),
      value:
        item.bindingCount > 0 ? (
          <bdi>{`${fmtNumber(item.activeBindingCount)}/${fmtNumber(item.bindingCount)}`}</bdi>
        ) : (
          '—'
        ),
    },
    {
      id: 'working',
      label: t('integrationsCatalog.list.working'),
      value: <HealthText health={item.health} />,
    },
  ];
  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fill, minmax(min(320px, 100%), 1fr))',
        alignContent: 'start',
        gap: 12,
        padding: 16,
        overflow: 'auto',
        flex: 1,
      }}
    >
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          className="card"
          aria-current={focusedId === item.id ? 'true' : undefined}
          data-testid={`integration-plugin-card-${item.id}`}
          style={{ textAlign: 'start', cursor: 'pointer', display: 'grid', gap: 8 }}
          onClick={() => onOpen(item.id)}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <strong>
              <bdi>{item.name}</bdi>
            </strong>
            {item.version ? <bdi className="mono">{item.version}</bdi> : null}
            <span style={{ flex: 1 }} />
            {item.pendingReview ? <PluginVersionRowChip value="pending_review" /> : null}
            <PluginStatusChip value={item.status} />
          </span>
          <span style={{ color: 'var(--ink-2)' }}>
            {item.vendor ? (
              <>
                <bdi>{item.vendor}</bdi> ·{' '}
              </>
            ) : null}
            <bdi>{item.kind}</bdi>
          </span>
          <span style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
            {facts(item).map((fact) => (
              <span key={fact.id}>
                <span className="eyebrow">{fact.label}</span> <span className="mono">{fact.value}</span>
              </span>
            ))}
          </span>
          <span>
            {fill(t('integrationsCatalog.catalogModule.binding'), { bindingLabel: item.bindingLabel })}
          </span>
        </button>
      ))}
    </div>
  );
}
