const messages = {
  developerHub: {
    eyebrow: 'Developer platform',
    titleAccent: 'Developer',
    titlePlain: 'Hub',
    subtitle: 'One role-aware workspace for API access, webhook delivery and integration health.',
    scope: 'Current organization scope',
    navigation: 'Developer Hub sections',
    available: 'Available',
    restricted: 'Restricted',
    open: 'Open workspace',
    openingTitle: 'Open the linked workspace',
    openingHint: 'This view reuses the canonical, capability-gated screen for this resource.',
    tabs: {
      overview: 'Overview',
      keys: 'API keys',
      webhooks: 'Webhooks',
      reference: 'API reference',
      logs: 'Request logs',
      quotas: 'Quotas',
    },
    sandbox: {
      title: 'Request mode',
      description:
        'Choose the host shown in API examples. Server-side policy still decides which requests are allowed.',
      sandbox: 'Sandbox',
      live: 'Live',
    },
    operation: 'Operation',
    curlLabel: 'Generated cURL request',
    curlCreate: `curl -X POST {endpoint}{path} \\\n  -H 'Authorization: Bearer $MASARX_API_KEY' \\\n  -H 'Content-Type: application/json' \\\n  --data '{"reference":"order_123","recipient":{"name":"Example"}}'`,
    curlRead: `curl -X GET {endpoint}{path} \\\n  -H 'Authorization: Bearer $MASARX_API_KEY'`,
    referenceTitle: 'Interactive API reference',
    referenceHint: 'Select an operation to inspect the method, path and safe example request.',
    referenceSafeHint:
      'Secrets are masked in examples. Use a server-side key and never expose it in browser code.',
    cards: {
      keys: {
        title: 'API keys',
        description: 'Create, inspect, stop and rotate client keys within the active organization.',
      },
      webhooks: {
        title: 'Webhook destinations',
        description: 'Manage destinations, signing tokens and health for outbound delivery.',
      },
      events: {
        title: 'Event catalog',
        description: 'Browse supported events and their integration contracts.',
      },
      delivery: {
        title: 'Delivery inspector',
        description: 'Inspect redacted webhook deliveries and replay through the audited workflow.',
      },
      reference: {
        title: 'Interactive API reference',
        description: 'Explore versioned operations and copy a ready-to-adapt request.',
      },
      logs: {
        title: 'Request logs',
        description: 'Trace API intake, correlation IDs, status and redacted request details.',
      },
      quotas: {
        title: 'Quotas and usage',
        description: 'Inspect rate limits, saturation and the active source policy.',
      },
      integrations: {
        title: 'Integration health',
        description: 'Inspect provider connectivity and tenant-scoped integration status.',
      },
      rotation: {
        title: 'Token rotation',
        description: 'Rotate source tokens through the existing audited workflow.',
      },
    },
    integrationsDenied: 'You do not have integrations.read access for this organization.',
  },
};
export default messages;
