// Marketplace partners: who is approved, whether their papers are in order, and how well they work.
import { Button } from '@/components/Button';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { KvGrid, type KvRow } from '@/components/KvGrid';
import { StateView } from '@/components/StateView';
import { useDrawer } from '@/hooks/useOverlay';
import { CAP } from '@/lib/capabilities';
import { useI18n } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import { usePartners, type Partner } from '@/lib/marketplace-queries';
import { DATE_ONLY, NetworkChip, useNetworkLabel } from '../_network-labels';
import { QueryState, stack, StatusChip, useMarketWords } from './parts';
import { str, toneOf } from './records';

interface Row extends Partner {
  type: string;
  listing: string;
  score: number | null;
  jobs: number;
}

export function PartnersTab({
  organizationId,
  onRequest,
}: {
  organizationId: string | undefined;
  onRequest: (organizationId: string) => void;
}) {
  const { t, fmtNumber, fmtDateTime, tCount } = useI18n();
  const words = useMarketWords();
  const label = useNetworkLabel();
  const drawer = useDrawer();
  const canRead = useCapability(CAP.MARKETPLACE_PARTICIPANTS_READ);
  const query = usePartners(canRead);
  if (!canRead) return <StateView kind="denied" capability={CAP.MARKETPLACE_PARTICIPANTS_READ} />;
  if (!query.isSuccess) {
    return (
      <QueryState
        query={query}
        capability={CAP.MARKETPLACE_PARTICIPANTS_READ}
        failed={t('marketplaceRequests.partner.failed')}
      />
    );
  }
  if (query.data.length === 0)
    return <StateView kind="empty" hint={t('marketplaceRequests.partner.empty')} />;

  const day = (value: unknown) => (str(value) ? fmtDateTime(str(value), DATE_ONLY) : '—');
  const jobs = (partner: Partner) => Number(partner.rating_count) || 0;
  // A new partner starts with a stored score; without finished work behind it, it says nothing.
  const score = (partner: Partner) =>
    jobs(partner) > 0 && partner.rating_overall !== null ? Number(partner.rating_overall) : null;
  const compliance = (partner: Partner) => (
    <NetworkChip
      category="marketplace_participant_compliance_state"
      value={str(partner.compliance_state)}
      tone={toneOf(partner.compliance_state)}
    />
  );
  const rows: Row[] = query.data.map((partner) => ({
    ...partner,
    name: partner.name || t('marketplaceRequests.partner.unnamed'),
    type: words.partnerType(partner.participant_type_key),
    listing: label('partner_listing_status', str(partner.listing_status)),
    score: score(partner),
    jobs: jobs(partner),
  }));
  const text = (key: string, heading: string): DataTableColumn<Row> => ({
    key,
    label: heading,
    sortable: true,
    filterable: true,
    render: (raw) => <bdi>{str(raw) || '—'}</bdi>,
  });
  const columns: Array<DataTableColumn<Row>> = [
    text('name', t('marketplaceRequests.columns.partner')),
    text('type', t('marketplaceRequests.columns.type')),
    {
      key: 'status',
      label: t('marketplaceRequests.columns.status'),
      sortable: true,
      filterable: true,
      searchText: (row) => words.status('partner', row.status),
      render: (raw) => <StatusChip group="partner" status={raw} />,
    },
    {
      key: 'compliance_state',
      label: t('marketplaceRequests.columns.compliance'),
      sortable: true,
      filterable: true,
      searchText: (row) => label('marketplace_participant_compliance_state', str(row.compliance_state)),
      render: (_raw, row) => compliance(row),
    },
    {
      key: 'score',
      label: t('marketplaceRequests.columns.score'),
      type: 'number',
      align: 'right',
      sortable: true,
      render: (raw) => <bdi>{raw === null || raw === undefined ? '—' : fmtNumber(Number(raw))}</bdi>,
    },
    {
      key: 'jobs',
      label: t('marketplaceRequests.columns.jobs'),
      type: 'number',
      align: 'right',
      sortable: true,
      render: (raw) => <bdi>{fmtNumber(Number(raw ?? 0))}</bdi>,
    },
    text('listing', t('marketplaceRequests.columns.listing')),
    {
      key: 'last_verified_at',
      label: t('marketplaceRequests.columns.verified'),
      sortable: true,
      render: (raw) => day(raw),
    },
  ];
  function open(partner: Row) {
    const facts: KvRow[] = [
      {
        key: 'status',
        label: t('marketplaceRequests.columns.status'),
        value: <StatusChip group="partner" status={partner.status} />,
      },
      { key: 'compliance', label: t('marketplaceRequests.columns.compliance'), value: compliance(partner) },
      {
        key: 'verified',
        label: t('marketplaceRequests.columns.verified'),
        value: day(partner.last_verified_at),
      },
      {
        key: 'score',
        label: t('marketplaceRequests.columns.score'),
        value:
          partner.score === null
            ? t('marketplaceRequests.partner.noScore')
            : `${fmtNumber(partner.score)} · ${tCount('marketplaceRequests.partner.jobs', partner.jobs)}`,
      },
      { key: 'type', label: t('marketplaceRequests.columns.type'), value: partner.type },
      { key: 'listing', label: t('marketplaceRequests.columns.listing'), value: partner.listing },
      ...(str(partner.legal_name)
        ? [
            {
              key: 'legal',
              label: t('marketplaceRequests.partner.legalName'),
              value: <bdi>{str(partner.legal_name)}</bdi>,
            },
          ]
        : []),
      ...(str(partner.contact_email)
        ? [
            {
              key: 'email',
              label: t('marketplaceRequests.partner.email'),
              value: <bdi>{str(partner.contact_email)}</bdi>,
            },
          ]
        : []),
      ...(str(partner.suspended_at)
        ? [
            {
              key: 'suspended',
              label: t('marketplaceRequests.partner.suspendedOn'),
              value: day(partner.suspended_at),
            },
          ]
        : []),
    ];
    const canAsk =
      partner.status === 'approved' && partner.organization_id && partner.organization_id !== organizationId;
    drawer.open({
      title: partner.name,
      deepLink: `/network/partners?focus=${encodeURIComponent(partner.id)}`,
      body: (
        <div style={{ ...stack, padding: 'var(--s-3)' }}>
          <KvGrid rows={facts} />
          {canAsk ? (
            <div>
              <Button
                label={t('marketplaceRequests.partner.ask')}
                iconName="plus"
                kind="primary"
                capability={CAP.MARKETPLACE_REQUESTS_WRITE}
                onClick={() => {
                  drawer.close();
                  onRequest(partner.organization_id);
                }}
              />
            </div>
          ) : null}
        </div>
      ),
    });
  }
  return (
    <>
      <DataTable<Row>
        columns={columns}
        rows={rows}
        viewKey="marketplace_partners"
        entityKind="marketplace_participant"
        onRowClick={open}
      />
      {drawer.node}
    </>
  );
}
