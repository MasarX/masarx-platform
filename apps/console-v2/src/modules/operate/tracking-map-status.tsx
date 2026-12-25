// tracking-map-status.tsx: how a shipment status reads on the tracking map.
// Pins, the legend and the list all resolve through `statusGroupOf`, so one
// status can never look different in two places. Each group has its own shape
// as well as a colour, so the map still reads without colour.
import { lookupRow } from '@/lib/api';
import type { ChipKind } from '@/components/Chip';

export type StatusGroup = 'failed' | 'attention' | 'moving' | 'waiting' | 'delivered' | 'closed';

/** Most urgent first: also the order of the legend, the list and a cluster's ring. */
export const STATUS_GROUPS: readonly StatusGroup[] = [
  'failed',
  'attention',
  'moving',
  'waiting',
  'delivered',
  'closed',
];

export const STATUS_GROUP_CHIP: Record<StatusGroup, ChipKind> = {
  failed: 'danger',
  attention: 'warn',
  moving: 'info',
  waiting: 'neutral',
  delivered: 'good',
  closed: 'neutral',
};

const GROUP_BY_STATUS: Record<string, StatusGroup> = {
  pending: 'waiting',
  created: 'waiting',
  awaiting_pickup: 'waiting',
  pickup_requested: 'waiting',
  pickup_scheduled: 'waiting',
  pending_dispatch: 'waiting',
  picked_up: 'moving',
  in_transit: 'moving',
  out_for_delivery: 'moving',
  failed: 'failed',
  failed_attempt: 'failed',
  delivery_failed: 'failed',
  pickup_failed: 'failed',
  returned_to_branch: 'attention',
  rto_in_progress: 'attention',
  return_to_origin: 'attention',
  delivered: 'delivered',
  rto_completed: 'closed',
  cancelled: 'closed',
};

const GROUP_BY_TONE: Record<string, StatusGroup> = {
  danger: 'failed',
  warn: 'attention',
  good: 'delivered',
  neutral: 'closed',
};

/** A status the map does not know falls back to the tone its lookup row carries, else to waiting. */
export function statusGroupOf(status: string | null | undefined): StatusGroup {
  const value = String(status ?? '');
  const tone = (lookupRow('shipment_status', value) as { tone?: string } | null)?.tone ?? '';
  return GROUP_BY_STATUS[value] ?? GROUP_BY_TONE[tone] ?? 'waiting';
}

export function statusLabel(status: string | null | undefined): string {
  const value = String(status ?? '').trim();
  const label = (lookupRow('shipment_status', value) as { label?: string } | null)?.label;
  if (label) return label;
  const words = value.replace(/[_-]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The pin shape centred on 0,0. Colour comes from the `tracking-map-mark--*` class. */
export function StatusShape({ group }: { group: StatusGroup }) {
  const className = `tracking-map-mark tracking-map-mark--${group}`;
  switch (group) {
    case 'failed':
      return <path className={className} d="M0-8.5 8.5 0 0 8.5-8.5 0Z" />;
    case 'attention':
      return <path className={className} d="M0-8 8.5 6.5h-17Z" />;
    case 'delivered':
      return <rect className={className} x={-6} y={-6} width={12} height={12} rx={2} />;
    case 'closed':
      return <path className={className} d="M-5-5 5 5M5-5-5 5" />;
    default:
      return <circle className={className} r={group === 'waiting' ? 6 : 7} />;
  }
}

export function StatusMark({ group }: { group: StatusGroup }) {
  return (
    <svg className="tracking-map-legend__mark" viewBox="-11 -11 22 22" aria-hidden="true" focusable="false">
      <StatusShape group={group} />
    </svg>
  );
}
