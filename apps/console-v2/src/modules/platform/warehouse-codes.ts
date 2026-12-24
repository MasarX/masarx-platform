// warehouse-codes.ts: groups and plain names for stored warehouse transfer codes.
import { lookupRow } from '@/lib/api';
import { catalogLabel } from '@/lib/decision-labels';
import { humanizeToken } from '@/lib/display-text';
import type { Translate } from '@/lib/i18n';

/** The fields the list, board and count check read from a transfer. */
export interface TransferView {
  id: string;
  transfer_code?: string;
  from_branch_id?: string;
  to_branch_id?: string;
  item_count: number;
  received_count: number;
  variance_count?: number;
  variance_flag?: boolean;
  hold_reason?: string;
  status: string;
}

export type TransferTab = 'all' | 'open' | 'hold' | 'done';

const CLOSED_STATUSES = ['reconciled', 'completed', 'cancelled'];
const COUNTED_STATUSES = ['received', 'reconciled', 'on_hold', 'completed'];

export function transferTab(transfer: TransferView): Exclude<TransferTab, 'all'> {
  if (transfer.status === 'on_hold') return 'hold';
  return CLOSED_STATUSES.includes(transfer.status) ? 'done' : 'open';
}

export function isCounted(transfer: TransferView): boolean {
  return Boolean(transfer.variance_flag) || COUNTED_STATUSES.includes(transfer.status);
}

/** Share of the expected items that are missing, to one decimal place. */
export function missingPercent(transfer: TransferView): number {
  if (transfer.item_count <= 0) return 0;
  return Math.round(((transfer.variance_count ?? 0) / transfer.item_count) * 1000) / 10;
}

export type TransferCodeKind =
  | 'status'
  | 'itemStatus'
  | 'taskStatus'
  | 'taskType'
  | 'checkpoint'
  | 'scanType'
  | 'hold'
  | 'action'
  | 'result';

const CODE_LOOKUPS: Partial<Record<TransferCodeKind, string>> = {
  status: 'warehouse_transfer_status',
  taskStatus: 'task_status',
  taskType: 'task_type',
};

/** Plain name for a stored code, in the active language when the catalog has one. */
export function transferCodeLabel(kind: TransferCodeKind, value: unknown, t: Translate): string {
  const code = String(value ?? '');
  const lookup = CODE_LOOKUPS[kind];
  return (
    catalogLabel(t, `platformWarehouse.codes.${kind}`, code) ??
    (lookup ? lookupRow(lookup, code)?.label : undefined) ??
    humanizeToken(value, '—')
  );
}
