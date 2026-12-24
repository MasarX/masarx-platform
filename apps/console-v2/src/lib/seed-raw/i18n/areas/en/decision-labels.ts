// Decision labels: a `decision_log` row's category and resource type, as the status bar
// and the dashboard decision feed show them (#2465, #2466). Keys are the stored values,
// dots as underscores; `lib/decision-labels.ts` reads them, and an unknown value never
// prints raw in Arabic.

const messages = {
  decisionLabel: {
    category: {
      geocoding: 'Geocoding',
      transformation: 'Transformation',
      settings_resolution: 'Settings resolution',
      rate_limiting: 'Rate limiting',
      campaign_enrollment: 'Campaign enrollment',
      circuit_breaker: 'Circuit breaker',
      comms_scheduling: 'Message scheduling',
      retry_logic: 'Retry',
      provider_selection: 'Provider selection',
      provider_budget: 'Provider budget',
      webhook_routing: 'Webhook routing',
      api_response_handled: 'API response handled',
      workflow_trigger: 'Workflow trigger',
      route_assignment: 'Route assignment',
      ndr_resolution: 'Failed delivery resolution',
      cod_collection: 'Cash on delivery collection',
      integration_plugin_set_binding: 'Plugin binding changed',
    },
    resource: {
      address: 'Address',
      category: 'Category',
      comms_attempt: 'Message attempt',
      integration_plugin: 'Integration plugin',
      provider: 'Provider',
      recipient: 'Recipient',
      route_plan: 'Route plan',
      route_run: 'Route run',
      route_stop: 'Route stop',
      sender: 'Sender',
      settlement_batch: 'Settlement batch',
      shipment: 'Shipment',
      support_case: 'Support case',
      task: 'Task',
      webhook_inbox: 'Webhook intake',
      workflow_run: 'Workflow run',
      workflow_template: 'Workflow template',
      other: 'Record',
    },
  },
};

export default messages;
