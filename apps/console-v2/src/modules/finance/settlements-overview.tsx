// settlements-overview.tsx: totals, stage board and list over the settlement batches the page already loads.
import type { ReactNode } from 'react';
import { Chip } from '@/components/Chip';
import {
  DataTable,
  type DataTableBulkAction,
  type DataTableColumn,
  type DataTableAction,
} from '@/components/DataTable';
import { KPICard } from '@/components/KPICard';
import { StateView } from '@/components/StateView';
import { fill, useI18n } from '@/lib/i18n';
import type { AgingTone, VarianceResult } from './_matcher';
import { financeLabel } from './_labels';

const POSTED_WINDOW_MS = 7 * 24 * 3_600_000;
const RAW_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Formats a settlement batch identifier for cards/tables without dumping a raw 36-char UUID. */
export function formatSettlementBatchRef(batch: {
  id: string;
  reference?: string | null;
  batch_number?: string | null;
  code?: string | null;
}): string {
  const named = [batch.reference, batch.batch_number, batch.code].find(
    (value): value is string => typeof value === 'string' && value.trim().length > 0,
  );
  if (named) return named.trim();
  const id = String(batch.id ?? '').trim();
  if (RAW_UUID_PATTERN.test(id)) return `#${id.slice(0, 8).toUpperCase()}`;
  return id;
}

/** One batch with its summary amounts, ready to show, sort and compare. */
export interface BatchView extends Record<string, unknown> {
  id: string;
  reference?: string | null;
  batch_number?: string | null;
  code?: string | null;
  organization_id?: string | null;
  kind: string;
  scope_type: string;
  status: string;
  currency?: string;
  expected_amount: number;
  collected_amount: number;
  difference: number;
  posted_at: string | null;
  updated_at?: string;
  variance: VarianceResult;
  needsReview: boolean;
  waiting: { label: string; tone: AgingTone; title: string } | null;
}

export interface StageView {
  id: string;
  label: string;
}

/** The one currency of these rows; undefined shows a bare amount, null means they cannot be added up. */
function sharedCurrency(rows: BatchView[]): string | undefined | null {
  const codes = new Set(rows.map((row) => row.currency));
  return codes.size > 1 ? null : [...codes][0];
}

function useTotal() {
  const { fmtCurrency } = useI18n();
  return (rows: BatchView[], pick: (row: BatchView) => number): string => {
    const currency = sharedCurrency(rows);
    return currency === null
      ? '—'
      : fmtCurrency(
          rows.reduce((sum, row) => sum + pick(row), 0),
          currency,
        );
  };
}

export function SettlementTotals({ rows, now }: { rows: BatchView[]; now: Date }) {
  const { t, tCount } = useI18n();
  const total = useTotal();
  const open = rows.filter((row) => row.status === 'open');
  const locked = rows.filter((row) => row.status === 'locked');
  const review = rows.filter(
    (row) => row.needsReview && row.status !== 'posted' && row.status !== 'canceled',
  );
  const posted = rows.filter((row) => {
    const at = row.status === 'posted' && row.posted_at ? Date.parse(row.posted_at) : NaN;
    return now.getTime() - at < POSTED_WINDOW_MS;
  });
  const tiles = [
    { key: 'open', rows: open, value: total(open, (row) => row.expected_amount), tone: 'neutral' },
    {
      key: 'waiting',
      rows: locked,
      value: total(locked, (row) => row.expected_amount),
      tone: locked.length ? 'warn' : 'neutral',
    },
    {
      key: 'difference',
      rows: review,
      value: total(review, (row) => row.difference),
      tone: review.length ? 'danger' : 'good',
    },
    { key: 'posted', rows: posted, value: total(posted, (row) => row.expected_amount), tone: 'good' },
  ] as const;
  return (
    <div className="kpi-strip kpi-strip--compact">
      {tiles.map((tile) => (
        <KPICard
          key={tile.key}
          label={t(`financeUi.settlements.kpi.${tile.key}`)}
          value={tile.value}
          tone={tile.tone}
          delta={tCount('financeUi.settlements.batches', tile.rows.length)}
        />
      ))}
    </div>
  );
}

function VarianceChip({ row }: { row: BatchView }) {
  const { t, fmtCurrency } = useI18n();
  if (!row.needsReview) return null;
  return (
    <Chip
      label={fill(t('settlements.card.variance'), { amount: fmtCurrency(row.difference, row.currency) })}
      kind={row.variance.tone}
      size="xs"
      title={t('settlements.card.varianceTitle')}
    />
  );
}

export function SettlementBoard({
  stages,
  rows,
  onOpen,
}: {
  stages: ReadonlyArray<StageView>;
  rows: BatchView[];
  onOpen: (id: string) => void;
}) {
  const { t, fmtCurrency, fmtNumber, fmtList } = useI18n();
  const total = useTotal();
  if (rows.length === 0) {
    return (
      <StateView
        kind="empty"
        title={t('financeUi.settlements.empty')}
        hint={t('financeUi.settlements.emptyHint')}
      />
    );
  }
  const columns = stages.map((stage) => ({ stage, items: rows.filter((row) => row.status === stage.id) }));
  const empty = columns.filter((column) => column.items.length === 0);
  return (
    <>
      <div className="kanban" style={{ flex: '0 1 auto' }}>
        {columns
          .filter((column) => column.items.length > 0)
          .map(({ stage, items }) => (
            <section key={stage.id} className="kanban__col" aria-label={stage.label}>
              <div className="kanban__col-head">
                <span className="kanban__col-title">{stage.label}</span>
                <span className="kanban__col-count">{`· ${fmtNumber(items.length)}`}</span>
                <bdi className="kanban__col-count" style={{ marginInlineStart: 'auto' }}>
                  {total(items, (row) => row.expected_amount)}
                </bdi>
              </div>
              <div className="kanban__col-body">
                {items.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="kanban__card"
                    style={{ textAlign: 'start', cursor: 'pointer' }}
                    onClick={() => onOpen(item.id)}
                  >
                    <span className="kanban__card-head">
                      <bdi className="kanban__card-id mono">{formatSettlementBatchRef(item)}</bdi>
                    </span>
                    <span style={{ display: 'block' }}>
                      {`${financeLabel(t, 'settlementKind', item.kind)} · ${financeLabel(t, 'scopeType', item.scope_type)}`}
                    </span>
                    <span style={{ display: 'block', fontWeight: 600, marginTop: '4px' }}>
                      <bdi>{fmtCurrency(item.expected_amount, item.currency)}</bdi>
                    </span>
                    <span style={{ display: 'flex', gap: '6px', marginTop: '6px', flexWrap: 'wrap' }}>
                      <VarianceChip row={item} />
                      {item.waiting ? (
                        <Chip
                          label={fill(t('financeUi.settlements.waiting'), { time: item.waiting.label })}
                          kind={item.waiting.tone}
                          size="xs"
                          title={item.waiting.title}
                        />
                      ) : null}
                    </span>
                  </button>
                ))}
              </div>
            </section>
          ))}
      </div>
      {empty.length > 0 ? (
        <p className="state__hint" style={{ padding: '8px 16px' }}>
          {`${t('financeUi.settlements.emptyStages')} ${fmtList(empty.map((column) => column.stage.label))}`}
        </p>
      ) : null}
    </>
  );
}

export function SettlementList({
  rows,
  onOpen,
  rowActions,
  bulkActions,
}: {
  rows: BatchView[];
  onOpen: (id: string) => void;
  rowActions: Array<DataTableAction<BatchView>>;
  bulkActions: Array<DataTableBulkAction<BatchView>>;
}) {
  const { t, fmtCurrency } = useI18n();
  const label = (key: string) => t(`financeUi.settlements.columns.${key}`);
  const amount = (value: number, row: BatchView): ReactNode => <bdi>{fmtCurrency(value, row.currency)}</bdi>;
  const columns: Array<DataTableColumn<BatchView>> = [
    {
      key: 'id',
      label: label('batch'),
      mono: true,
      sortable: true,
      render: (_raw, row) => <bdi className="mono">{formatSettlementBatchRef(row)}</bdi>,
      searchText: (row) => `${formatSettlementBatchRef(row)} ${row.id}`,
    },
    {
      key: 'kind',
      label: label('kind'),
      lookup: 'settlement_kind',
      filterable: true,
      render: (_raw, row) => financeLabel(t, 'settlementKind', row.kind),
      searchText: (row) => financeLabel(t, 'settlementKind', row.kind),
    },
    {
      key: 'scope_type',
      label: label('scope'),
      lookup: 'settlement_scope_type',
      filterable: true,
      render: (_raw, row) => financeLabel(t, 'scopeType', row.scope_type),
      searchText: (row) => financeLabel(t, 'scopeType', row.scope_type),
    },
    {
      key: 'expected_amount',
      label: label('expected'),
      align: 'right',
      sortable: true,
      render: (_raw, row) => amount(row.expected_amount, row),
    },
    {
      key: 'collected_amount',
      label: label('collected'),
      align: 'right',
      sortable: true,
      render: (_raw, row) => amount(row.collected_amount, row),
    },
    {
      key: 'difference',
      label: label('difference'),
      align: 'right',
      sortable: true,
      render: (_raw, row) =>
        row.difference === 0 ? (
          '—'
        ) : row.needsReview ? (
          <VarianceChip row={row} />
        ) : (
          amount(row.difference, row)
        ),
    },
    {
      key: 'waiting',
      label: label('waiting'),
      sortable: false,
      render: (_raw, row) =>
        row.waiting ? (
          <Chip label={row.waiting.label} kind={row.waiting.tone} size="xs" title={row.waiting.title} />
        ) : (
          '—'
        ),
    },
    {
      key: 'status',
      label: label('stage'),
      sortable: true,
      filterable: true,
      lookup: 'settlement_status',
      render: (_raw, row) => financeLabel(t, 'settlementStatus', row.status),
      searchText: (row) => financeLabel(t, 'settlementStatus', row.status),
    },
    { key: 'updated_at', label: label('updated'), format: 'datetime', sortable: true },
  ];
  return (
    <DataTable<BatchView>
      columns={columns}
      rows={rows}
      viewKey="settlement_batches"
      entityKind="settlement_batch"
      getRowClass={(row) => (row.needsReview ? 'is-risk' : '')}
      onRowClick={(row) => onOpen(row.id)}
      rowActions={rowActions}
      bulkActions={bulkActions}
    />
  );
}
