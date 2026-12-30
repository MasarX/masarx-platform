const messages = {
  integrationsWebhookCatalog: {
    title: 'Webhook destination catalog',
    summary: 'Manage tenant and client endpoints, subscriptions, and recovery probes from one place.',
    eventSchemas: 'Versioned event schemas',
    testEvent: 'Send a test event',
    circuit: {
      closed: 'Healthy',
      disabled: 'Auto-disabled',
      half_open: 'Recovery probe',
    },
    state: 'Circuit state',
  },
};

export default messages;
