// Capability names in English, by capability key split at the dot into resource and action.
// The one label map for every app: Console V2 reads it as `capabilities.labels` and the shared
// Next.js formatter through findCapabilityLabel (#2319). Keys without a hand-written name use the key words.

const capabilityLabelsEn = {
  access_policy: {
    approve: "access approval",
    read: "access policy",
  },
  addresses: {
    read: "addresses read",
  },
  agreements: {
    write: "service level management",
  },
  alerts: {
    read: "alerts read",
    write: "alert update",
  },
  api_gateway: {
    read: "API gateway",
    write: "API gateway update",
  },
  audit_log: {
    read: "audit activity",
  },
  automation_marketplace: {
    install: "automation install",
    manage_connections: "automation connection management",
    publish: "automation publishing",
    read: "automation marketplace",
    review: "automation review",
    upgrade: "automation upgrade",
  },
  baskets: {
    read: "baskets read",
    write: "baskets write",
  },
  billing: {
    read: "billing read",
    write: "billing update",
  },
  branches: {
    read: "branches read",
    write: "branch update",
  },
  client_invoices: {
    read: "client's own invoices",
  },
  client_statements: {
    read: "client's own payouts and collected cash",
  },
  client_api_keys: {
    manage: "own API keys",
  },
  client_team: {
    manage: "own team",
  },
  client_updates: {
    manage: "status updates to the client system",
  },
  clients: {
    read: "client access",
    write: "client update",
  },
  cod: {
    read: "COD",
  },
  comms: {
    write: "comms write",
  },
  console_metadata: {
    read: "console metadata read",
  },
  customer_shipment_changes: {
    request: "requesting shipment changes",
  },
  devices: {
    write: "device management",
  },
  disputes: {
    read: "disputes read",
    write: "dispute update",
  },
  feature_flags: {
    read: "feature flag",
    write: "feature flag update",
  },
  finance: {
    read: "finance access",
    write: "finance update",
  },
  fleet: {
    read: "fleet read",
    write: "fleet update",
  },
  imports: {
    read: "import access",
    write: "import update",
  },
  insights: {
    read: "insights read",
  },
  integration_plugins: {
    activate: "integration plugin activation",
    approve: "integration plugin approval",
    read: "integration plugin",
    test: "integration plugin test",
    write: "integration plugin update",
  },
  integrations: {
    read: "integrations read",
    write: "integration update",
  },
  invoices: {
    refund: "invoice refund",
    send: "invoice send",
  },
  label_design: {
    read: "label design read",
    write: "label design write",
  },
  labels: {
    download: "labels download",
    read: "labels read",
    reprint: "labels reprint",
    write: "labels write",
  },
  lookups: {
    read: "lookup access",
    write: "lookup update",
  },
  manual_review: {
    resolve: "manual review resolve",
  },
  mappings: {
    read: "mappings read",
    write: "mappings write",
  },
  marketplace: {
    read: "marketplace read",
    write: "marketplace write",
  },
  marketplace_requests: {
    read: "marketplace requests read",
    write: "marketplace requests write",
  },
  marketplace_offers: {
    read: "marketplace offers read",
    write: "marketplace offers write",
  },
  marketplace_awards: {
    read: "marketplace awards read",
    write: "marketplace awards write",
  },
  marketplace_contracts: {
    read: "marketplace contracts read",
    write: "marketplace contracts write",
  },
  marketplace_work_packages: {
    read: "marketplace work read",
    write: "marketplace work write",
  },
  marketplace_participants: {
    read: "marketplace partners read",
    write: "marketplace partners write",
  },
  marketplace_disputes: {
    read: "marketplace disputes read",
    write: "marketplace disputes write",
  },
  marketplace_participant_requests: {
    read: "partner application",
    review: "partner application review",
  },
  network: {
    read: "network read",
  },
  observability: {
    read: "observability read",
  },
  organizations: {
    read: "organizations read",
    write: "organizations write",
  },
  pickups: {
    read: "pickups read",
    request: "requesting pickups",
  },
  platform_exports: {
    create: "cross-tenant export creation",
  },
  provider_auth: {
    read: "provider auth read",
  },
  recipients: {
    read: "recipient access",
    write: "recipient update",
  },
  route_plans: {
    read: "route plan",
    write: "route plan update",
  },
  routes: {
    read: "routes read",
    write: "route update",
  },
  saas_billing: {
    read: "plan and billing",
    write: "plan and billing changes",
  },
  saas_plans: {
    read: "MasarX plans",
    write: "MasarX plan changes",
  },
  senders: {
    read: "sender access",
    write: "sender update",
  },
  service_offerings: {
    read: "service offering",
    write: "service offering update",
  },
  settings: {
    read: "settings access",
    request: "settings change request",
    write: "settings write",
  },
  settlements: {
    read: "settlement",
    write: "settlement update",
  },
  shipments: {
    create: "shipment creation",
    read: "shipment access",
    write: "shipment update",
  },
  support: {
    read: "support read",
    write: "support update",
  },
  system: {
    write: "system write",
  },
  tasks: {
    complete: "task completion",
    read: "tasks read",
    write: "task update",
  },
  requests: {
    read: "request history",
    write: "cancel and retry requests",
  },
  tenant_signup_requests: {
    read: "tenant signup",
    review: "tenant signup review",
  },
  token_rotation: {
    approve: "token change approval",
    read: "token change history",
    request: "token change request",
  },
  user_devices: {
    read: "device access",
    write: "device revocation",
  },
  users: {
    manage: "user management",
    read: "user access",
  },
  warehouse: {
    read: "warehouse read",
    scan: "warehouse scan",
    write: "warehouse write",
  },
  webhooks: {
    read: "webhooks read",
    write: "webhook update",
  },
  workflows: {
    read: "workflows read",
    write: "workflow update",
  },
  zones: {
    read: "zones read",
    write: "zones write",
  },
};

export default capabilityLabelsEn;
