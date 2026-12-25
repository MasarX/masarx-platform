// The Branches list view: the same branches as the cards, in a table that sorts and compares.
import { useMemo } from 'react';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { useI18n } from '@/lib/i18n';
import { NetworkChip, useNetworkLabel } from './_network-labels';

export interface BranchListItem {
  id: string;
  name: string;
  code: string;
  type: string;
  status: string;
  city: string;
  booked: number;
  /** 0 when no daily capacity is set. */
  capacity: number;
  zones: number;
  vehicles: number;
  routes: number;
}

interface BranchListRow extends BranchListItem, Record<string, unknown> {
  type_label: string;
  status_label: string;
  utilization: number | null;
}

export function BranchesList({
  items,
  onOpen,
}: {
  items: readonly BranchListItem[];
  onOpen: (branchId: string) => void;
}) {
  const { t, fmtNumber } = useI18n();
  const label = useNetworkLabel();
  const rows = useMemo<BranchListRow[]>(
    () =>
      items.map((item) => ({
        ...item,
        type_label: label('branch_type', item.type),
        status_label: label('branch_status', item.status),
        utilization: item.capacity > 0 ? item.booked / item.capacity : null,
      })),
    [items, label],
  );
  const number = (value: unknown) => <bdi className="mono">{fmtNumber(Number(value) || 0)}</bdi>;
  const columns: Array<DataTableColumn<BranchListRow>> = [
    {
      key: 'name',
      label: t('branches.list.branch'),
      sortable: true,
      render: (_raw, row) => (
        <span>
          {row.name}
          {row.code ? (
            <>
              {' '}
              <bdi className="mono" style={{ color: 'var(--ink-3)' }}>
                {row.code}
              </bdi>
            </>
          ) : null}
        </span>
      ),
    },
    { key: 'code', label: t('branches.field.code'), mono: true, sortable: true, hidden: true },
    {
      key: 'type_label',
      label: t('branches.field.type'),
      sortable: true,
      filterable: true,
      render: (_raw, row) => <NetworkChip category="branch_type" value={row.type} />,
    },
    {
      key: 'city',
      label: t('branches.field.city'),
      sortable: true,
      filterable: true,
      render: (_raw, row) => row.city || '—',
    },
    {
      key: 'booked',
      label: t('branches.list.today'),
      type: 'number',
      align: 'right',
      sortable: true,
      render: (_raw, row) => (
        <bdi className="mono">
          {row.capacity > 0 ? `${fmtNumber(row.booked)} / ${fmtNumber(row.capacity)}` : fmtNumber(row.booked)}
        </bdi>
      ),
    },
    {
      key: 'utilization',
      label: t('branches.list.capacityUsed'),
      type: 'number',
      align: 'right',
      sortable: true,
      render: (_raw, row) => (
        <bdi className="mono">
          {row.utilization == null
            ? '—'
            : fmtNumber(row.utilization, { style: 'percent', maximumFractionDigits: 0 })}
        </bdi>
      ),
    },
    {
      key: 'zones',
      label: t('branches.tabs.zones'),
      type: 'number',
      align: 'right',
      sortable: true,
      render: number,
    },
    {
      key: 'vehicles',
      label: t('branches.tabs.vehicles'),
      type: 'number',
      align: 'right',
      sortable: true,
      hidden: true,
      render: number,
    },
    {
      key: 'routes',
      label: t('branches.tabs.routes'),
      type: 'number',
      align: 'right',
      sortable: true,
      hidden: true,
      render: number,
    },
    {
      key: 'status_label',
      label: t('branches.field.status'),
      sortable: true,
      filterable: true,
      render: (_raw, row) => <NetworkChip category="branch_status" value={row.status} />,
    },
  ];
  return (
    <DataTable<BranchListRow>
      columns={columns}
      rows={rows}
      viewKey="branches_list"
      entityKind="branch"
      onRowClick={(row) => onOpen(row.id)}
      rowDeepLink={(row) => `/network/branches?focus=${encodeURIComponent(row.id)}`}
    />
  );
}
