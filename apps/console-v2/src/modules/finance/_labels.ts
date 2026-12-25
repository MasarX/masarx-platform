// _labels.ts: names finance codes in words, so no screen prints a stored code.
import { lookupRow } from '@/lib/api';
import { catalogLabel } from '@/lib/decision-labels';
import type { Translate } from '@/lib/i18n';

/** Catalog group under `financeUi` and the lookup category that holds the same codes. */
const LOOKUPS = {
  settlementStatus: 'settlement_status',
  settlementAction: 'settlement_batch_transition_action',
  settlementKind: 'settlement_kind',
  scopeType: 'settlement_scope_type',
  disputeKind: 'dispute_kind',
  disputeStatus: 'dispute_status',
  disputeResolution: 'dispute_resolution',
  eventType: 'finance_event_type',
  direction: 'finance_direction',
  invoiceStatus: 'invoice_status',
} as const;

export type FinanceLabelGroup = keyof typeof LOOKUPS;

/** `under_review` becomes "Under review". */
export function humanizeCode(value: string): string {
  const words = value.replace(/[_.\s-]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The word for a stored code: catalog, then configured lookup label, then the code in plain words. */
export function financeLabel(t: Translate, group: FinanceLabelGroup, value: unknown): string {
  const code = String(value ?? '').trim();
  if (!code) return '—';
  return (
    catalogLabel(t, `financeUi.${group}`, code) ??
    lookupRow(LOOKUPS[group], code)?.label ??
    humanizeCode(code)
  );
}

/** The ledger account in words, or null when the code has no known name (the code then stands alone). */
export function ledgerAccountName(t: Translate, accountId: string): string | null {
  const known = catalogLabel(t, 'financeUi.account', accountId);
  if (known) return known;
  if (/^client_.*_receivable$/.test(accountId)) return t('financeUi.account.clientReceivable');
  if (/^partner_.*_payable$/.test(accountId)) return t('financeUi.account.partnerPayable');
  if (/_receivable$/.test(accountId)) return t('financeUi.account.receivable');
  if (/_payable$/.test(accountId)) return t('financeUi.account.payable');
  return null;
}
