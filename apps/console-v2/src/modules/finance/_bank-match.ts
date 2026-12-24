// _bank-match.ts: the bank statement lines, the records they can match, and the one check both match screens use.
import type { useI18n } from '@/lib/i18n';
import { matchBankStatementLines, type FinanceEventLine, type MatchOutcome } from './_matcher';

/** `public.bank_accounts` columns the page reads; totals come from `useBankAccountBalance(id)`. */
export interface BankAccountRow extends Record<string, unknown> {
  id: string;
  organization_id: string;
  key: string;
  name: string;
  bank_name?: string;
  currency: string;
  iban_last4?: string | null;
  account_last4?: string | null;
  is_active: boolean;
}

export interface BankStatementLine extends FinanceEventLine {
  description?: string | null;
}

export interface BankReconMatchRow extends Record<string, unknown> {
  id: string;
  bank_statement_event_id: string;
  resource_type: string;
  resource_id: string;
  matched_amount: number;
  currency: string;
  status: string;
}

export type BankReconMatchPolicy = {
  window_days_before: number;
  window_days_after: number;
  amount_tolerance: number;
  require_unique: boolean;
};

export type BankReconMatchTarget = {
  key: string;
  id: string;
  resourceType: 'settlement_batch' | 'billing_invoice';
  label: string;
  status: string;
  expectedAmount: number;
  currency?: string | null;
};

/** Checks one statement line against one record with the resolved policy. */
export function checkStatementMatch(
  line: BankStatementLine,
  target: BankReconMatchTarget,
  bankAccountId: string,
  policy: BankReconMatchPolicy,
): MatchOutcome {
  return matchBankStatementLines({
    anchor_at: line.occurred_at,
    expected_amount: Number(target.expectedAmount),
    expected_currency: target.currency ?? line.currency,
    direction: line.direction,
    bank_account_id: bankAccountId,
    candidates: [line],
    policy,
  });
}

/** One row of the match table. */
export interface BankLineView extends Record<string, unknown> {
  id: string;
  line: BankStatementLine;
  occurred_at: string;
  text: string;
  bank_amount: number;
  state: 'matched' | 'open';
  match: BankReconMatchRow | null;
  record: string | null;
  our_amount: number | null;
  possible: BankReconMatchTarget[];
}

/** Money out reads as a negative amount; the stored amount is always positive. */
export function signedAmount(line: BankStatementLine, amount: number): number {
  return line.direction === 'out' ? -amount : amount;
}

export function buildLineViews({
  lines,
  accountId,
  activeMatches,
  targets,
  policy,
  recordLabel,
  t,
}: {
  lines: BankStatementLine[];
  accountId: string;
  activeMatches: BankReconMatchRow[];
  targets: BankReconMatchTarget[];
  policy: BankReconMatchPolicy;
  recordLabel: (match: BankReconMatchRow) => string;
  t: ReturnType<typeof useI18n>['t'];
}): BankLineView[] {
  const matchByLine = new Map(activeMatches.map((match) => [match.bank_statement_event_id, match]));
  return lines
    .filter((line) => line.account_id === accountId)
    .map((line) => {
      const match = matchByLine.get(line.id) ?? null;
      const matched = match !== null || line.attached === true;
      return {
        id: line.id,
        line,
        occurred_at: line.occurred_at,
        text:
          line.description?.trim() ||
          t(line.direction === 'out' ? 'financeUi.bank.moneyOut' : 'financeUi.bank.moneyIn'),
        bank_amount: signedAmount(line, line.amount),
        state: matched ? 'matched' : 'open',
        match,
        record: match ? recordLabel(match) : matched ? t('financeUi.bank.attached') : null,
        our_amount: match ? signedAmount(line, match.matched_amount) : null,
        possible: matched
          ? []
          : targets.filter(
              (target) => checkStatementMatch(line, target, accountId, policy).status === 'matched',
            ),
      } satisfies BankLineView;
    })
    .sort((a, b) => Date.parse(b.occurred_at) - Date.parse(a.occurred_at));
}
