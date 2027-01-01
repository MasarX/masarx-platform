import sloConfig from '../../../../../config/ops/service-slos.json';
import type { SloSummary } from '@/lib/api';

export interface SloAlertEvent {
  service_id: string;
  alert_kind: string;
  event_type: 'fire' | 'recovery';
  state: 'firing' | 'ok';
  occurred_at: string;
}

export type AlertKind = 'fast_page' | 'slow_ticket';
export const SERVICES = sloConfig.services;
export const cadence = Math.min(...SERVICES.map((s) => s.uptime_check_interval_s)) * 1000;
type Service = (typeof SERVICES)[number];
const budgetSeconds = (service: Service) => service.error_budget_window_days * 86400;

export const windows = SERVICES.map((service) => ({
  id: service.id,
  step: service.uptime_check_interval_s,
  spans: [
    budgetSeconds(service),
    ...Object.values(service.burn_rate_alerts).flatMap((rule) => [
      rule.long_window_minutes * 60,
      rule.short_window_minutes * 60,
    ]),
  ],
}));

export function buildSloServiceState(
  service: Service,
  summary: SloSummary | undefined,
  events: SloAlertEvent[],
  alertKind: AlertKind,
  now: number,
) {
  const policy = service.burn_rate_alerts[alertKind];
  const step = service.uptime_check_interval_s;
  const end = Math.floor(now / (step * 1000)) * step * 1000;
  const samples = summary?.samples ?? [];
  const latest = samples[0];
  const rate = (seconds: number) => {
    const failures = summary?.failures[seconds];
    if (
      !latest ||
      Date.parse(latest.sampled_at) !== end ||
      failures == null ||
      !Number.isInteger(failures) ||
      failures < 0 ||
      failures * step > seconds
    )
      return null;
    return (failures * step) / (seconds * (1 - service.availability_slo_pct / 100));
  };
  const burnRate = rate(policy.long_window_minutes * 60);
  const shortBurnRate = rate(policy.short_window_minutes * 60);
  const spent = rate(budgetSeconds(service));
  const errorBudgetRemaining = spent == null ? null : Math.max(0, 1 - spent);
  const event = events.find(
    (e) => e.service_id === service.id && e.alert_kind === alertKind && Date.parse(e.occurred_at) <= end,
  );
  const state =
    burnRate == null || shortBurnRate == null
      ? 'unavailable'
      : !latest.success || event?.state === 'firing'
        ? 'outage'
        : event?.event_type === 'recovery' &&
            Date.parse(event.occurred_at) > end - policy.long_window_minutes * 60_000
          ? 'recovering'
          : 'healthy';
  return { service, samples, burnRate, shortBurnRate, errorBudgetRemaining, state } as const;
}
