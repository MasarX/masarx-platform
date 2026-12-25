// service-offerings-list.tsx: services side by side in a table, with the share of each service level above it.
import { Chip, type ChipKind } from '@/components/Chip';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { CAP } from '@/lib/capabilities';
import { useI18n } from '@/lib/i18n';
import type { ServiceOfferingRow } from './service-offerings.types';

export interface OfferingListRow extends Record<string, unknown> {
  id: string;
  name: string;
  branch: string;
  level: string;
  levelTone: ChipKind;
  levelTitle: string;
  price: number | null;
  priceText: string;
  promise: number | null;
  promiseText: string;
  maxKg: number | null;
  clients: number;
  status: string;
  /** Lifecycle is active: the service can be archived. */
  active: boolean;
  /** The availability switch. A draft can be on or off. */
  on: boolean;
  offering: ServiceOfferingRow;
}

interface OfferingsListProps {
  rows: OfferingListRow[];
  /** False when subscriptions could not be read, so the count is unknown and not zero. */
  clientsKnown: boolean;
  emptyText: string;
  onOpen: (offering: ServiceOfferingRow) => void;
  onEditPrice: (offering: ServiceOfferingRow) => void;
  onToggle: (offerings: ServiceOfferingRow[]) => void;
  onArchive: (offerings: ServiceOfferingRow[]) => void;
}

const offeringsOf = (rows: OfferingListRow[]) => rows.map((row) => row.offering);

export function OfferingsList({
  rows,
  clientsKnown,
  emptyText,
  onOpen,
  onEditPrice,
  onToggle,
  onArchive,
}: OfferingsListProps) {
  const { t, fmtNumber } = useI18n();
  const vt = (key: string) => t(`catalogViews.offerings.${key}`);
  const columns: Array<DataTableColumn<OfferingListRow>> = [
    {
      key: 'name',
      label: vt('service'),
      sortable: true,
      searchText: (row) => `${row.name} ${row.branch}`,
      render: (_raw, row) => (
        <span style={{ display: 'grid' }}>
          <strong>{row.name}</strong>
          <span style={{ fontSize: '12px', color: 'var(--ink-3)' }}>{row.branch}</span>
        </span>
      ),
    },
    {
      key: 'level',
      label: vt('level'),
      sortable: true,
      render: (_raw, row) => <Chip label={row.level} kind={row.levelTone} size="xs" title={row.levelTitle} />,
    },
    {
      key: 'price',
      label: vt('price'),
      align: 'right',
      sortable: true,
      filterable: false,
      render: (_raw, row) => <bdi className="mono">{row.priceText}</bdi>,
    },
    {
      key: 'promise',
      label: vt('promise'),
      align: 'right',
      sortable: true,
      filterable: false,
      render: (_raw, row) => <bdi>{row.promiseText}</bdi>,
    },
    {
      key: 'maxKg',
      label: vt('maxKg'),
      align: 'right',
      sortable: true,
      filterable: false,
      render: (_raw, row) => <bdi>{row.maxKg == null ? '—' : fmtNumber(row.maxKg)}</bdi>,
    },
    {
      key: 'clients',
      label: vt('subscriptions'),
      align: 'right',
      sortable: true,
      filterable: false,
      render: (_raw, row) => <bdi>{clientsKnown ? fmtNumber(row.clients) : '—'}</bdi>,
    },
    {
      key: 'status',
      label: vt('status'),
      sortable: true,
      lookup: 'service_offering_status',
      editable: false,
    },
  ];
  const capability = CAP.SERVICE_OFFERINGS_WRITE;

  return (
    <DataTable<OfferingListRow>
      columns={columns}
      rows={rows}
      viewKey="service-offerings"
      entityKind="service_offering"
      emptyText={emptyText}
      onRowClick={(row) => onOpen(row.offering)}
      rowDeepLink={(row) => `/catalog/service-offerings?focus=${encodeURIComponent(row.id)}`}
      rowActions={[
        { label: vt('editPrice'), icon: 'edit', capability, onClick: (row) => onEditPrice(row.offering) },
        {
          label: vt('turnOn'),
          capability,
          hidden: (row) => row.on,
          onClick: (row) => onToggle([row.offering]),
        },
        {
          label: vt('turnOff'),
          capability,
          hidden: (row) => !row.on,
          onClick: (row) => onToggle([row.offering]),
        },
        {
          label: vt('archive'),
          icon: 'trash',
          capability,
          hidden: (row) => !row.active,
          onClick: (row) => onArchive([row.offering]),
        },
      ]}
      bulkActions={[
        {
          label: vt('turnOn'),
          capability,
          disabled: (picked) => picked.every((row) => row.on),
          onClick: (picked) => onToggle(offeringsOf(picked.filter((row) => !row.on))),
        },
        {
          label: vt('turnOff'),
          capability,
          disabled: (picked) => !picked.some((row) => row.on),
          onClick: (picked) => onToggle(offeringsOf(picked.filter((row) => row.on))),
        },
        {
          label: vt('archive'),
          icon: 'trash',
          capability,
          disabled: (picked) => !picked.some((row) => row.active),
          onClick: (picked) => onArchive(offeringsOf(picked)),
        },
      ]}
    />
  );
}

const TONE_COLOR: Record<ChipKind, string> = {
  good: 'var(--good)',
  warn: 'var(--warn)',
  danger: 'var(--danger)',
  info: 'var(--info)',
  neutral: 'var(--ink-3)',
  ink: 'var(--ink)',
};

export interface LevelSegment {
  id: string;
  label: string;
  tone: ChipKind;
  count: number;
  title: string;
}

/** The bar is decoration: the chips under it carry the same numbers as text. */
export function LevelBar({
  title,
  emptyText,
  segments,
}: {
  title: string;
  emptyText: string;
  segments: LevelSegment[];
}) {
  const { fmtNumber } = useI18n();
  return (
    <div className="section" data-testid="offerings-distribution" style={{ padding: '0 16px 10px' }}>
      <div className="section-eyebrow" style={{ paddingInline: 0 }}>
        {title}
      </div>
      {segments.length === 0 ? (
        <span className="state__hint" style={{ fontSize: '12px' }}>
          {emptyText}
        </span>
      ) : (
        <>
          <div aria-hidden="true" style={{ display: 'flex', gap: '2px', height: '8px', margin: '6px 0' }}>
            {segments.map((segment) => (
              <span
                key={segment.id}
                style={{ flex: segment.count, background: TONE_COLOR[segment.tone], borderRadius: '2px' }}
              />
            ))}
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
            {segments.map((segment) => (
              <Chip
                key={segment.id}
                label={
                  <>
                    {segment.label} <bdi className="mono">{fmtNumber(segment.count)}</bdi>
                  </>
                }
                kind={segment.tone}
                size="xs"
                title={segment.title}
              />
            ))}
          </div>
        </>
      )}
    </div>
  );
}
