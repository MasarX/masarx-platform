// Settlements of marketplace work: one row for each work package that is done, settled or reversed.
import { useCallback, useMemo, useState } from 'react';
import { useQueries } from '@tanstack/react-query';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { StateView } from '@/components/StateView';
import { useDrawer } from '@/hooks/useOverlay';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n } from '@/lib/i18n';
import { useCapability, useIdentity } from '@/lib/identity';
import {
  contractRoomQuery,
  useContractRoom,
  useOrganizationNames,
  type Json,
} from '@/lib/marketplace-contracts-queries';
import { useCompleteResourceList } from '@/lib/queries';
import { DATE_ONLY, ViewTabs, useOpenFocusedRow } from '../_network-labels';
import {
  isReversedBatch,
  isolate,
  paymentState,
  record,
  records,
  text,
  workAmount,
  type PaymentState,
} from './model';
import { PaymentChip, settlementHref, useMarketplaceTenantCurrency } from './parts';
import { SettlementDetail } from './settlement-detail';

interface SettlementRow extends Record<string, unknown> {
  id: string;
  contract_id: string;
  title: string;
  customer: string;
  partner: string;
  /** To pay, to receive, or empty when the reader's company is neither side. */
  type: string;
  amount: number | null;
  currency: string;
  state: PaymentState;
  status: string;
  at: string;
}

const VIEWS = {
  all: () => true,
  ready: (row: SettlementRow) => !['paid', 'reversed'].includes(row.state),
  settled: (row: SettlementRow) => row.state === 'paid',
  reversed: (row: SettlementRow) => row.state === 'reversed',
} as const satisfies Record<string, (row: SettlementRow) => boolean>;
type View = keyof typeof VIEWS;

/** Lists hold no amounts, so each row on screen reads its contract; the table then shows and exports the result. */
function AmountCell({ row }: { row: SettlementRow }) {
  const { t, fmtCurrency } = useI18n();
  const room = useContractRoom(row.contract_id);
  if (row.amount != null) return <bdi>{fmtCurrency(row.amount, row.currency)}</bdi>;
  if (room.isPending) return <span aria-busy="true">…</span>;
  return <span>{room.isError ? '—' : t('marketplaceContracts.noAmount')}</span>;
}

export function SettlementsTab() {
  const { t, fmtDateTime } = useI18n();
  const tenantCurrency = useMarketplaceTenantCurrency();
  const { scope, currentTenantId } = useIdentity();
  const canReadContracts = useCapability(CAP.MARKETPLACE_CONTRACTS_READ);
  const canReadWork = useCapability(CAP.MARKETPLACE_WORK_PACKAGES_READ);
  const canRead = canReadContracts && canReadWork;
  const ownOrgId = scope.tenant?.id ?? currentTenantId();
  const drawer = useDrawer();
  const [view, setView] = useState<View>('all');

  const workQuery = useCompleteResourceList<Json>('marketplace_work_packages', undefined, {
    enabled: canRead,
  });
  const batchQuery = useCompleteResourceList<Json>('marketplace_settlement_batches', undefined, {
    enabled: canRead,
  });
  const requestQuery = useCompleteResourceList<Json>('marketplace_requests', undefined, { enabled: canRead });
  const work = useMemo(
    () => (workQuery.data?.rows ?? []).filter((row) => ['completed', 'settled'].includes(text(row.status))),
    [workQuery.data],
  );
  const names = useOrganizationNames(
    work.flatMap((row) => [text(row.requester_organization_id), text(row.supplier_organization_id)]),
  );
  const contractIds = [...new Set(work.map((row) => text(row.contract_id)))];
  const rooms = useQueries({
    // Watches what the visible rows loaded; it never starts a read of its own.
    queries: contractIds.map((id) => ({ ...contractRoomQuery(id), enabled: false })),
    combine: (results) => results.map((result) => result.data),
  });

  const rows = useMemo<SettlementRow[]>(() => {
    const batches = new Map<string, Json[]>();
    for (const batch of batchQuery.data?.rows ?? []) {
      const id = text(record(batch.metadata).marketplace_work_package_id);
      batches.set(id, [...(batches.get(id) ?? []), batch]);
    }
    const roomById = new Map(rooms.map((room) => [text(record(room?.contract).id), room]));
    const requests = new Map((requestQuery.data?.rows ?? []).map((row) => [text(row.id), row]));
    return work.map((entry) => {
      const id = text(entry.id);
      const contractId = text(entry.contract_id);
      const room = roomById.get(contractId);
      const loaded = room && records(room.work_packages).find((candidate) => candidate.id === id);
      const recorded = batches.get(id) ?? [];
      const state: PaymentState = loaded
        ? paymentState(loaded, record(room.contract), records(room.disputes))
        : text(entry.status) === 'settled'
          ? 'paid'
          : text(entry.settlement_reversed_at) || recorded.some(isReversedBatch)
            ? 'reversed'
            : 'done';
      const amount = loaded ? workAmount(loaded, room, tenantCurrency) : null;
      const latest = recorded
        .map((batch) => text(batch.created_at))
        .sort()
        .at(-1);
      const at =
        latest || text(entry.settlement_reversed_at) || text(entry.completed_at) || text(entry.created_at);
      const title =
        text(record(loaded?.summary).title) ||
        text(requests.get(text(entry.request_id))?.title) ||
        fill(t('marketplaceContracts.untitled'), { date: fmtDateTime(text(entry.created_at), DATE_ONLY) });
      return {
        id,
        contract_id: contractId,
        title,
        customer: names.data?.[text(entry.requester_organization_id)] ?? '',
        partner: names.data?.[text(entry.supplier_organization_id)] ?? '',
        type:
          entry.requester_organization_id === ownOrgId
            ? t('marketplaceContracts.settlements.pay')
            : entry.supplier_organization_id === ownOrgId
              ? t('marketplaceContracts.settlements.receive')
              : '',
        amount: amount?.amount ?? null,
        currency: amount?.currency ?? '',
        state,
        status: t(`marketplaceContracts.payment.${state}`),
        at,
      };
    });
  }, [batchQuery.data, fmtDateTime, names.data, ownOrgId, requestQuery.data, rooms, t, tenantCurrency, work]);

  const open = useCallback(
    (row: SettlementRow) => {
      drawer.open({
        title: fill(t('marketplaceContracts.settlements.drawer'), { title: isolate(row.title) }),
        size: 'lg',
        deepLink: settlementHref(row.id),
        body: <SettlementDetail contractId={row.contract_id} workPackageId={row.id} />,
      });
    },
    [drawer, t],
  );
  const loading = workQuery.isLoading || batchQuery.isLoading || requestQuery.isLoading;
  useOpenFocusedRow(rows, open, !loading);

  if (!canRead) {
    return (
      <StateView
        kind="denied"
        capability={canReadContracts ? CAP.MARKETPLACE_WORK_PACKAGES_READ : CAP.MARKETPLACE_CONTRACTS_READ}
      />
    );
  }
  if (loading) return <StateView kind="loading" />;
  // Titles and the settlement date come from the other two lists; the work list alone decides what is here.
  if (workQuery.isError) {
    return (
      <StateView
        kind="error"
        hint={t('marketplaceContracts.loadError')}
        onRetry={() => void workQuery.refetch()}
      />
    );
  }

  const words = (raw: unknown) => <bdi>{text(raw) || '—'}</bdi>;
  const columns: Array<DataTableColumn<SettlementRow>> = [
    {
      key: 'title',
      label: t('marketplaceContracts.work'),
      sortable: true,
      filterable: true,
      phone: 'name',
      render: words,
    },
    {
      key: 'type',
      label: t('marketplaceContracts.settlements.type'),
      sortable: true,
      filterable: true,
      render: words,
    },
    {
      key: 'customer',
      label: t('marketplaceContracts.customer'),
      sortable: true,
      filterable: true,
      render: words,
    },
    {
      key: 'partner',
      label: t('marketplaceContracts.partner'),
      sortable: true,
      filterable: true,
      render: words,
    },
    {
      key: 'amount',
      label: t('marketplaceContracts.amount'),
      align: 'right',
      sortable: true,
      phone: 'detail',
      render: (_raw, row) => <AmountCell row={row} />,
    },
    {
      key: 'status',
      label: t('marketplaceContracts.status'),
      sortable: true,
      filterable: true,
      phone: 'status',
      render: (_raw, row) => <PaymentChip state={row.state} />,
    },
    {
      key: 'at',
      label: t('marketplaceContracts.settlements.date'),
      sortable: true,
      render: (raw) => (raw ? <bdi>{fmtDateTime(text(raw), DATE_ONLY)}</bdi> : '—'),
    },
  ];

  return (
    <>
      <ViewTabs
        tabs={(Object.keys(VIEWS) as View[]).map((key) => ({
          key,
          label: t(`marketplaceContracts.settlements.views.${key}`),
          count: rows.filter(VIEWS[key]).length,
        }))}
        active={view}
        onChange={setView}
        ariaLabel={t('marketplaceContracts.settlements.views.aria')}
      />
      <DataTable<SettlementRow>
        columns={columns}
        rows={rows.filter(VIEWS[view])}
        viewKey="marketplace_settlements"
        entityKind="marketplace_work_package"
        emptyText={t('marketplaceContracts.settlements.empty')}
        onRowClick={open}
        rowDeepLink={(row) => settlementHref(row.id)}
      />
      {drawer.node}
    </>
  );
}
