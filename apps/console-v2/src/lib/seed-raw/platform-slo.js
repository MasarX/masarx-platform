// Seed windows have full coverage and no failures outside the latest twelve slots.
import config from '../../../../../config/ops/service-slos.json' with { type: 'json' };

export function dashboardSamples(now = Date.now()) {
  return config.services.flatMap(({ id, uptime_check_interval_s: interval }) => {
    const step = interval * 1000;
    const end = Math.floor(now / step) * step;
    return Array.from({ length: 12 }, (_, index) => {
      const success = (id !== 'supabase-auth' || index >= 4) && !(id === 'api-ingress' && index === 1);
      return {
        id: `${id}_${index}`,
        service_id: id,
        sampled_at: new Date(end - index * step).toISOString(),
        success,
        status_code: success ? 200 : 503,
        latency_ms: success ? 120 + index : 5000,
        failure_code: success ? null : 'http_503',
      };
    });
  });
}

export function dashboardWindows(services) {
  const rows = dashboardSamples();
  return services.map(({ id, step, spans }) => {
    const samples = rows.filter((row) => row.service_id === id);
    const failures = Object.fromEntries(
      spans.map((span) => [span, samples.slice(0, span / step).filter((row) => !row.success).length]),
    );
    return { service_id: id, samples, failures };
  });
}

export function dashboardEvents(now = Date.now()) {
  return [
    { service_id: 'supabase-auth', event_type: 'fire', state: 'firing' },
    { service_id: 'edge-api-gateway', event_type: 'recovery', state: 'ok' },
  ].map((event) => ({
    ...event,
    id: `${event.service_id}_${event.event_type}`,
    alert_kind: 'fast_page',
    occurred_at: new Date(now - 60_000).toISOString(),
  }));
}
