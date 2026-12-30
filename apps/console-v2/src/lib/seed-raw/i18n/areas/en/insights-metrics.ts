const messages = {
  modules: { metricHealth: { eyebrow: 'Insights', accent: 'Metric', plain: 'health' } },
  insightsMetrics: {
    eyebrow: 'Insights',
    titleAccent: 'Metric',
    titlePlain: 'health',
    window: 'Last hour',
    tableLabel: 'Metric health rollups',
    healthy: 'Healthy',
    columns: { metric: 'Metric', samples: 'Samples', p95: 'P95', errorRate: 'Error rate', status: 'Status' },
    alert: { warning: 'Watch', critical: 'Critical' },
    drawer: {
      title: 'Metric details — {metric}',
      close: 'Close',
      percentiles: 'P50 / P95 / P99',
      window: 'Window ended',
      scope: 'Tenant scope',
      global: 'Platform',
    },
    states: {
      denied: 'You do not have permission to view metric health.',
      error: 'Metric health is temporarily unavailable.',
      loading: 'Loading metric health…',
      empty: 'No metric rollups are available for this time range.',
    },
  },
};
export default messages;
