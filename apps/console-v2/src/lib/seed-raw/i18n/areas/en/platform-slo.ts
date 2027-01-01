const messages = {
  platformSlo: {
    page: {
      eyebrow: 'System Owner',
      titleAccent: 'SLO',
      titlePlain: 'error budget',
      denied: 'Only System Owners with observability access can view service objectives.',
      loading: 'Loading service objectives',
      error: 'The SLO telemetry could not load.',
    },
    actions: { refresh: 'Refresh telemetry' },
    kpi: {
      services: 'Services',
      outages: 'Outages',
      recovering: 'Recovering',
      budgetRemaining: 'Average budget left',
    },
    burnRate: {
      label: 'Burn-rate window',
      fast_page: 'Fast burn · 1h / 5m',
      slow_ticket: 'Slow burn · 3d / 6h',
    },
    state: { healthy: 'Healthy', outage: 'Outage', recovering: 'Recovering', unavailable: 'Unavailable' },
    service: {
      burnRate: 'Burn rate',
      budget: 'Budget left',
      noProbe: 'No probe history',
      history: 'Probe history',
      openDetails: 'Open details for {service}',
    },
    history: {
      time: 'Time',
      result: 'Result',
      latency: 'Latency',
      latencyValue: '{value} ms',
      failure: 'Failure code',
    },
  },
};

export default messages;
