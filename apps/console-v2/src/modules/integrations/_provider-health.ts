// _provider-health.ts: joins each provider's latest health read with the safety
// switches (circuit breakers) that protect it. Pure helpers, no React.

export interface ProviderHealthRow extends Record<string, unknown> {
  provider_id: string;
  provider_name?: string | null;
  status: string;
  error_message?: string | null;
  decision_log_id?: string | null;
  correlation_id?: string | null;
  metadata?: Record<string, unknown> | null;
  success_rate_24h?: number | null;
  avg_latency_ms?: number | null;
  error_rate_24h?: number | null;
  created_at: string;
}

export interface CircuitBreakerRow extends Record<string, unknown> {
  provider_id: string;
  provider_name?: string | null;
  operation_name: string;
  state: string;
  failure_rate?: number | null;
  updated_at: string;
  half_open_test_at?: string | null;
  opened_at?: string | null;
  last_failure_at?: string | null;
  last_success_at?: string | null;
  last_health_status?: string | null;
  last_health_error?: string | null;
  last_health_at?: string | null;
  reopen_count?: number | null;
  manual_intervention_required?: boolean | null;
}

/** `none` means that the reads list no switch for the provider. */
export type SwitchState = 'open' | 'half_open' | 'closed' | 'other' | 'none';

export interface ProviderRow extends Record<string, unknown> {
  id: string;
  provider_id: string;
  provider_name: string;
  /** Null when a switch exists but no health check has been read for the provider. */
  health: ProviderHealthRow | null;
  switches: CircuitBreakerRow[];
  status: string | null;
  success_rate_24h: number | null;
  avg_latency_ms: number | null;
  error_rate_24h: number | null;
  error_message: string | null;
  created_at: string | null;
  switch_state: SwitchState;
  next_try_at: string | null;
  needs_person: boolean;
}

export function switchState(row: CircuitBreakerRow): SwitchState {
  const state = String(row.state ?? '').toLowerCase();
  return state === 'open' || state === 'half_open' || state === 'closed' ? state : 'other';
}

/** Worst first. An unknown state ranks above `closed`, so it is never hidden. */
const SWITCH_RANK: Record<SwitchState, number> = { open: 0, half_open: 1, other: 2, closed: 3, none: 4 };

/** The next automatic try only means something while the switch is not closed. */
export function nextTryAt(row: CircuitBreakerRow): string | null {
  return switchState(row) === 'closed' ? null : row.half_open_test_at || null;
}

function finiteOrNull(value: unknown): number | null {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function compareProviders(a: ProviderRow, b: ProviderRow): number {
  return (
    Number(b.needs_person) - Number(a.needs_person) ||
    SWITCH_RANK[a.switch_state] - SWITCH_RANK[b.switch_state] ||
    (a.success_rate_24h ?? Infinity) - (b.success_rate_24h ?? Infinity) ||
    a.provider_name.localeCompare(b.provider_name)
  );
}

/** One row for each provider, worst first. A switch without a health read still gets a row. */
export function joinProviderRows(health: ProviderHealthRow[], breakers: CircuitBreakerRow[]): ProviderRow[] {
  const healthById = new Map(health.map((row) => [row.provider_id, row]));
  const switchesById = new Map<string, CircuitBreakerRow[]>();
  for (const row of breakers) {
    switchesById.set(row.provider_id, [...(switchesById.get(row.provider_id) ?? []), row]);
  }
  return [...new Set([...healthById.keys(), ...switchesById.keys()])]
    .map((id): ProviderRow => {
      const latest = healthById.get(id) ?? null;
      const switches = [...(switchesById.get(id) ?? [])].sort(
        (a, b) => SWITCH_RANK[switchState(a)] - SWITCH_RANK[switchState(b)],
      );
      const nextTries = switches
        .map(nextTryAt)
        .filter((value): value is string => Boolean(value))
        .sort((a, b) => Date.parse(a) - Date.parse(b));
      return {
        id,
        provider_id: id,
        provider_name:
          latest?.provider_name || switches.find((row) => row.provider_name)?.provider_name || id,
        health: latest,
        switches,
        status: latest?.status ?? null,
        success_rate_24h: finiteOrNull(latest?.success_rate_24h),
        avg_latency_ms: finiteOrNull(latest?.avg_latency_ms),
        error_rate_24h: finiteOrNull(latest?.error_rate_24h),
        error_message: latest?.error_message || null,
        created_at: latest?.created_at ?? null,
        switch_state: switches[0] ? switchState(switches[0]) : 'none',
        next_try_at: nextTries[0] ?? null,
        needs_person: switches.some((row) => Boolean(row.manual_intervention_required)),
      };
    })
    .sort(compareProviders);
}
