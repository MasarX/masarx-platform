// _audit-filters.ts: the audit trail's filters. They live in the address, so a link opens the same list.
import { useCallback, useMemo, useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { useScopedSearch } from '@/hooks/useScopedSearch';
import type { AuditEventFilters } from '@/lib/api';

const DAY = 24 * 60 * 60 * 1000;
/** Entries are kept for 90 days. */
const RANGE_DAYS: Record<string, number> = { '24h': 1, '7d': 7, '30d': 30, '90d': 90 };

const EMPTY = {
  range: '7d',
  from: '',
  to: '',
  category: '',
  action: '',
  who: '',
  outcome: '',
  authorization: '',
  represented: '',
  rtype: '',
  rid: '',
  q: '',
};
export type ActivityFilters = typeof EMPTY;
const KEYS = Object.keys(EMPTY) as Array<keyof ActivityFilters>;

function read(search: Record<string, unknown>): ActivityFilters {
  const filters = { ...EMPTY };
  for (const key of KEYS) {
    const value = search[key];
    if (typeof value === 'string' || typeof value === 'number') filters[key] = String(value);
  }
  if (filters.range !== 'custom' && !(filters.range in RANGE_DAYS)) filters.range = EMPTY.range;
  return filters;
}

/** The start of a day in the reader's time zone, `after` days later. */
function dayStart(date: string, after = 0): string | undefined {
  const [year, month, day] = date.split('-').map(Number);
  if (!year || !month || !day) return undefined;
  return new Date(year, month - 1, day + after).toISOString();
}

export function useActivityFilters() {
  const navigate = useNavigate();
  const search = useScopedSearch();
  const address = JSON.stringify(read(search));
  const [state, setState] = useState(() => ({ address, filters: read(search), now: Date.now() }));
  // Keep the same time boundary when the URL reflects a filter change, so it reuses the query.
  if (state.address !== address) setState({ address, filters: read(search), now: state.now });
  const { filters, now } = state;

  const update = useCallback(
    (patch: Partial<ActivityFilters>) => {
      const next = { ...filters, ...patch };
      const changedAt = Date.now();
      setState((current) => ({ ...current, filters: next, now: changedAt }));
      void navigate({
        to: '.',
        replace: true,
        search: (previous: Record<string, unknown> | undefined) => {
          const result: Record<string, unknown> = { ...previous };
          for (const key of KEYS) {
            if (next[key] === EMPTY[key]) delete result[key];
            else result[key] = next[key];
          }
          return result;
        },
      });
    },
    [filters, navigate],
  );

  const query = useMemo<AuditEventFilters>(() => {
    const custom = filters.range === 'custom';
    const all: AuditEventFilters = {
      from: custom ? dayStart(filters.from) : new Date(now - RANGE_DAYS[filters.range]! * DAY).toISOString(),
      to: custom ? dayStart(filters.to, 1) : undefined,
      category: filters.category,
      action: filters.action,
      actor_user_id: filters.who,
      outcome: filters.outcome,
      authorization_mode: filters.authorization,
      on_behalf_of_user_id: filters.represented,
      resource_type: filters.rtype,
      resource_id: filters.rid,
      q: filters.q.trim(),
    };
    return Object.fromEntries(Object.entries(all).filter(([, value]) => value));
  }, [filters, now]);

  return { filters, update, query };
}
