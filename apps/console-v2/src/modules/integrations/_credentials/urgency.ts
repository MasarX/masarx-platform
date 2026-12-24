// urgency.ts: which credentials need attention first, and the tabs that group them.

export type CredentialTab = 'all' | 'expired' | 'expiring' | 'active' | 'revoked';

interface UrgencyRow {
  status: string;
  expires_at?: string;
  days_until_expiry?: number | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Days until expiry: the directory's figure, else worked out from the expiry date. Null when revoked or without an expiry. */
export function credentialDaysLeft(row: UrgencyRow, nowMs: number = Date.now()): number | null {
  if (row.status === 'revoked') return null;
  const expires = Date.parse(row.expires_at ?? '');
  const listed = Number(row.days_until_expiry ?? Number.NaN);
  // An expired row listed at 0 days still shows how long ago it lapsed.
  const lapsed = row.status === 'expired' && listed >= 0 && Number.isFinite(expires);
  if (Number.isFinite(listed) && !lapsed) return listed;
  return Number.isFinite(expires) ? Math.floor((expires - nowMs) / DAY_MS) : null;
}

/** Fewest days left first, then credentials without an expiry, then revoked ones. */
export function sortByUrgency<T extends UrgencyRow>(rows: T[]): T[] {
  const rank = (row: T) =>
    row.status === 'revoked'
      ? Number.POSITIVE_INFINITY
      : (credentialDaysLeft(row) ?? Number.MAX_SAFE_INTEGER);
  return [...rows].sort((a, b) => (rank(a) === rank(b) ? 0 : rank(a) - rank(b)));
}

export function countByTab(rows: UrgencyRow[]): Record<CredentialTab, number> {
  const count = (status: string) => rows.filter((row) => row.status === status).length;
  return {
    all: rows.length,
    expired: count('expired'),
    expiring: count('expiring'),
    active: count('active'),
    revoked: count('revoked'),
  };
}
