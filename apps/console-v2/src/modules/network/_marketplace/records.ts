// What a marketplace request, its offers and its work mean on screen. Same rules as the Portal
// (apps/portal/app/marketplace/_parts/records.ts and _partner/records.ts), so both apps agree.
import type { ChipKind } from '@/components/Chip';
import { rec, recs, str, type Rec } from '@/lib/data-source/marketplace-requests';

export { rec, recs, str, type Rec };

/** Partners can still offer, and the request can still be awarded, shared or closed. */
export const OPEN = ['published', 'negotiation'];
export const ENDED = ['cancelled', 'expired'];
export const LIVE_OFFER = ['submitted', 'countered'];
/** The server finishes a work package only from one of these. */
export const FINISHABLE_WORK = ['ready', 'materialized', 'executing', 'in_execution'];

export type Visibility = 'private_pool' | 'curated_network' | 'public';

/** Same defaults as the server: all partners unless turned off, public only when turned on. */
export function allowedVisibility(policy: Rec | undefined): Visibility[] {
  return [
    'private_pool',
    ...(policy?.allow_curated_network_release === false ? [] : (['curated_network'] as const)),
    ...(policy?.allow_public_release === true ? (['public'] as const) : []),
  ];
}

export function amountOf(pricing: unknown): number | null {
  const { amount, price } = rec(pricing);
  const value = amount ?? price;
  if (value === null || value === undefined || value === '') return null;
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

/** Offers priced in one currency and for one unit can be ranked; anything else cannot. */
export function lowestOfferId(offers: Rec[]): string | null {
  const live = offers.filter((offer) => LIVE_OFFER.includes(str(offer.status)));
  if (live.length < 2) return null;
  const units = new Set(
    live.map(({ pricing }) => `${str(rec(pricing).currency)}|${str(rec(pricing).rate_basis)}`),
  );
  const amounts = live.map((offer) => amountOf(offer.pricing));
  if (units.size !== 1 || amounts.some((amount) => amount === null)) return null;
  const low = Math.min(...(amounts as number[]));
  return amounts.filter((amount) => amount === low).length === 1 ? str(live[amounts.indexOf(low)]!.id) : null;
}

export interface HistoryEntry {
  at: string;
  event: string;
  partner?: string;
  note?: string;
}

/** What happened, newest first, from the times kept on the request and its offers, awards, work and disputes. */
export function historyOf(workspace: Rec): HistoryEntry[] {
  const request = rec(workspace.request);
  const entries: HistoryEntry[] = [];
  const add = (at: unknown, event: string, partner?: unknown, note?: unknown) => {
    if (str(at)) {
      entries.push({ at: str(at), event, partner: str(partner) || undefined, note: str(note) || undefined });
    }
  };
  add(request.created_at, 'created');
  add(request.published_at, 'posted');
  for (const offer of recs(workspace.offers)) {
    const countered = offer.status === 'countered';
    add(offer.submitted_at, 'offered', offer.supplier_organization_id, countered ? '' : offer.message);
    if (countered) add(offer.responded_at, 'countered', offer.supplier_organization_id, offer.message);
    add(offer.withdrawn_at, 'withdrawn', offer.supplier_organization_id);
  }
  for (const award of recs(workspace.awards)) {
    add(award.created_at, 'awarded', award.supplier_organization_id, award.award_reason);
    add(award.accepted_at, 'accepted', award.supplier_organization_id);
    add(award.rejected_at, 'rejected', award.supplier_organization_id);
    if (award.status === 'revoked') {
      const { withdrawn_at: at, withdraw_reason: reason } = rec(award.metadata);
      add(at, 'awardWithdrawn', award.supplier_organization_id, reason);
    }
  }
  for (const work of recs(workspace.work_packages)) {
    add(work.materialized_at, 'workStarted', work.supplier_organization_id);
    add(work.completed_at, 'workDone', work.supplier_organization_id);
    add(work.cancelled_at, 'workCancelled', work.supplier_organization_id);
  }
  for (const dispute of recs(workspace.disputes)) {
    add(dispute.created_at, 'disputeOpened', dispute.opened_by_organization_id, dispute.title);
    add(dispute.resolved_at, 'disputeClosed', undefined, dispute.resolution);
  }
  if (ENDED.includes(str(request.status))) {
    const reason = rec(request.decision_metadata).cancel_reason;
    add(request.closed_at, request.status === 'expired' ? 'expired' : 'closed', undefined, reason);
  }
  // Steps saved together share one time; the later step still comes first.
  return entries.reverse().sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

export const splitList = (value: string) => [
  ...new Set(
    value
      .split(/[,،\n]/)
      .map((entry) => entry.trim())
      .filter(Boolean),
  ),
];

/** Arabic-Indic digits and separators typed on an Arabic keyboard count as numbers. */
export function parseNumber(value: string): number | null {
  const plain = value
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x660))
    .replace(/٫/g, '.')
    .replace(/[٬,\s]/g, '');
  return plain && Number.isFinite(Number(plain)) ? Number(plain) : null;
}

/** Requests a partner can still answer. Anything past its closing time is refused by the server. */
export function canStillOffer(request: Rec, organizationId: string | undefined, now: number): boolean {
  if (!OPEN.includes(str(request.status)) || request.requester_organization_id === organizationId)
    return false;
  const closes = str(request.expires_at);
  return !closes || Date.parse(closes) > now;
}

/** Terms a person can read and change here. Anything else on the offer is kept as it is. */
const STANDARD_TERMS = ['service_level', 'proof_requirements', 'notes'];
const editable = (value: unknown) =>
  ['string', 'number'].includes(typeof value) ||
  (Array.isArray(value) && value.every((entry) => typeof entry === 'string'));

export function termKeys(terms: Rec): string[] {
  const extra = Object.keys(terms).filter((key) => !STANDARD_TERMS.includes(key) && key !== 'currency');
  return [...STANDARD_TERMS, ...extra].filter((key) => terms[key] === undefined || editable(terms[key]));
}

export function termText(value: unknown, label: (code: string) => string = String): string {
  if (Array.isArray(value)) return value.map((entry) => label(String(entry))).join(', ');
  return value === undefined || value === null ? '' : String(value);
}

/** Typed text back into the shape the offer already uses. Emptied terms are dropped, untouched ones stay as they were. */
export function writeTerms(
  terms: Rec,
  typed: Record<string, string>,
  label: (code: string) => string = String,
): Rec {
  const next = { ...terms };
  for (const [key, text] of Object.entries(typed)) {
    const before = terms[key];
    if (text === termText(before, label)) continue;
    const value = text.trim();
    if (!value) delete next[key];
    else if (Array.isArray(before) || key === 'proof_requirements') {
      const codes = Array.isArray(before) ? before.map(String) : [];
      next[key] = splitList(value).map((entry) => codes.find((code) => label(code) === entry) ?? entry);
    } else next[key] = typeof before === 'number' ? (parseNumber(value) ?? value) : value;
  }
  return next;
}

/** Grey not started or closed, blue moving, green done, amber needs an answer, red in trouble. */
const TONES: Record<string, ChipKind> = {
  published: 'info',
  negotiation: 'info',
  awarded: 'good',
  award_pending_acceptance: 'warn',
  pending_acceptance: 'warn',
  provider_accepted: 'good',
  ready: 'info',
  materialized: 'info',
  executing: 'info',
  in_execution: 'info',
  active: 'good',
  completed: 'good',
  settled: 'good',
  accepted: 'good',
  approved: 'good',
  available: 'good',
  submitted: 'info',
  countered: 'warn',
  pending: 'warn',
  reserved: 'info',
  disputed: 'danger',
  suspended: 'danger',
  rejected: 'danger',
};
export const toneOf = (status: unknown): ChipKind => TONES[str(status)] ?? 'neutral';
