// Private pools: which partners each request was shared with.
import { useMemo, useState } from 'react';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { StateView } from '@/components/StateView';
import { CAP } from '@/lib/capabilities';
import { useI18n } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import { usePrivatePools } from '@/lib/marketplace-queries';
import { AudienceDialog } from './audience';
import { QueryState, StatusChip, useMarketWords } from './parts';
import { OPEN, recs, str, type Rec } from './records';

interface PoolRow extends Rec {
  id: string;
  title: string;
  requester_organization_id: string;
  partners: string;
  partner_count: number;
  status: string;
}

export function PoolsTab({
  organizationId,
  onOpenRequest,
}: {
  organizationId: string | undefined;
  onOpenRequest: (requestId: string, title: string) => void;
}) {
  const { t, fmtDateTime, fmtNumber, fmtList } = useI18n();
  const words = useMarketWords();
  const canRead = useCapability(CAP.MARKETPLACE_REQUESTS_READ);
  const query = usePrivatePools(canRead);
  const [editing, setEditing] = useState<{ request: Rec; names: Rec } | null>(null);
  const unnamed = t('marketplaceRequests.partner.unnamed');

  // The server sends one row for each partner; people think in requests.
  const pools = useMemo(() => {
    const byRequest = new Map<string, { request: Rec; members: string[]; names: Rec }>();
    for (const row of recs(query.data?.private_pools)) {
      const id = str(row.request_id);
      const entry = byRequest.get(id) ?? { request: row, members: [], names: {} };
      const member = str(row.supplier_organization_id);
      if (member) {
        entry.members.push(member);
        entry.names[member] = row.supplier_organization_name;
      }
      byRequest.set(id, entry);
    }
    return byRequest;
  }, [query.data]);

  if (!canRead) return <StateView kind="denied" capability={CAP.MARKETPLACE_REQUESTS_READ} />;
  if (!query.isSuccess) {
    return (
      <QueryState
        query={query}
        capability={CAP.MARKETPLACE_REQUESTS_READ}
        failed={t('marketplaceRequests.pools.failed')}
      />
    );
  }
  if (pools.size === 0) return <StateView kind="empty" hint={t('marketplaceRequests.pools.empty')} />;

  const rows: PoolRow[] = [...pools].map(([id, { request, members, names }]) => ({
    id,
    title: str(request.request_title) || words.kind(request.request_kind_key),
    kind: words.kind(request.request_kind_key),
    requester_organization_id: str(request.requester_organization_id),
    requester: str(request.requester_organization_name) || unnamed,
    partners: fmtList(members.map((member) => str(names[member]) || unnamed)),
    partner_count: members.length,
    status: str(request.status),
    audience: words.audience(request.release_state),
    updated_at: request.updated_at,
  }));
  const text = (key: string, label: string): DataTableColumn<PoolRow> => ({
    key,
    label,
    sortable: true,
    filterable: true,
    render: (raw) => <bdi>{String(raw ?? '—')}</bdi>,
  });
  const columns: Array<DataTableColumn<PoolRow>> = [
    text('title', t('marketplaceRequests.columns.request')),
    text('kind', t('marketplaceRequests.columns.kind')),
    text('partners', t('marketplaceRequests.columns.partners')),
    {
      key: 'partner_count',
      label: t('marketplaceRequests.columns.partnerCount'),
      type: 'number',
      align: 'right',
      sortable: true,
      render: (raw) => <bdi>{fmtNumber(Number(raw ?? 0))}</bdi>,
    },
    { ...text('requester', t('marketplaceRequests.request.requester')), hidden: true },
    text('audience', t('marketplaceRequests.audience.label')),
    {
      key: 'status',
      label: t('marketplaceRequests.columns.status'),
      sortable: true,
      filterable: true,
      searchText: (row) => words.status('request', row.status),
      render: (raw) => <StatusChip group="request" status={raw} />,
    },
    {
      key: 'updated_at',
      label: t('marketplaceRequests.columns.changed'),
      sortable: true,
      render: (raw) => (str(raw) ? fmtDateTime(str(raw)) : '—'),
    },
  ];
  return (
    <>
      <DataTable<PoolRow>
        columns={columns}
        rows={rows}
        viewKey="marketplace_private_pools"
        entityKind="marketplace_private_pool"
        onRowClick={(row) => onOpenRequest(row.id, row.title)}
        rowActions={[
          {
            label: t('marketplaceRequests.pools.edit'),
            icon: 'edit',
            capability: CAP.MARKETPLACE_REQUESTS_WRITE,
            hidden: (row) => row.requester_organization_id !== organizationId || !OPEN.includes(row.status),
            onClick: (row) => {
              const pool = pools.get(row.id);
              if (!pool) return;
              const { request, members, names } = pool;
              setEditing({
                request: { ...request, id: row.id, title: row.title, private_pool: members },
                names,
              });
            },
          },
        ]}
      />
      {editing ? (
        <AudienceDialog
          mode="change"
          request={editing.request}
          names={editing.names}
          organizationId={organizationId}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </>
  );
}
