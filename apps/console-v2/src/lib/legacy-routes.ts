import type { RoutePath } from './route-meta';
import { trimTrailingSlashes } from './trim-trailing-slashes.ts';

type LegacyResourceRedirect = RoutePath | { withResourceFocus: RoutePath };

export const LEGACY_RESOURCE_REDIRECTS = {
  addresses: '/network/geocoding',
  api_call_log: '/insights/api-gateway',
  api_route_packs: '/insights/api-gateway',
  api_routes: '/insights/api-gateway',
  shipments: '/operate/shipments',
  shipment_actions: { withResourceFocus: '/operate/shipments' },
  shipment_boxes: { withResourceFocus: '/operate/shipments' },
  shipment_reference_numbers: { withResourceFocus: '/operate/shipments' },
  baskets: '/operate/baskets',
  basket_items: { withResourceFocus: '/operate/baskets' },
  basket_transitions: { withResourceFocus: '/operate/baskets' },
  dispatch: '/operate/dispatch',
  'route-plans': '/operate/route-plans',
  route_plans: '/operate/route-plans',
  route_stops: '/operate/dispatch',
  route_runs: '/operate/dispatch',
  routes: '/operate/dispatch',
  'amend-cancel': '/operate/amend-cancel',
  exceptions: '/operate/exceptions',
  pickups: '/operate/pickups',
  return_to_branch_shipments: '/operate/returned-to-branch',
  scan_events: { withResourceFocus: '/operate/shipments' },
  drivers: '/operate/fleet/drivers',
  vehicles: '/operate/fleet/vehicles',
  'driver-applications': '/operate/fleet/driver-applications',
  branches: '/network/branches',
  hubs: '/network/branches',
  zones: '/network/zones',
  zone_districts: '/network/zones',
  partners: '/network/partners',
  marketplace: '/network/marketplace',
  clients: '/customers/clients',
  senders: '/customers/senders',
  recipients: '/customers/recipients',
  lookup_definitions: '/catalog/lookups',
  lookup_values: '/catalog/lookups',
  service_offerings: '/catalog/service-offerings',
  service_offering_directory: '/catalog/service-offerings',
  service_levels: '/catalog/service-offerings',
  operation_templates: '/workflows/templates',
  providers: '/integrations/catalog',
  settlements: '/finance/settlements',
  cod: '/finance/cod',
  ledger: '/finance/ledger',
  'bank-recon': '/finance/bank-recon',
  disputes: '/finance/disputes',
  billing: '/finance/billing',
  templates: '/workflows/templates',
  workflow_templates: '/workflows/templates',
  workflow_template_steps: '/workflows/templates',
  runs: '/workflows/runs',
  workflow_runs: '/workflows/runs',
  workflow_run_steps: '/workflows/runs',
  bindings: '/workflows/bindings',
  'review-queue': '/workflows/review-queue',
  manual_review_tasks: '/workflows/review-queue',
  integrations: '/integrations/catalog',
  mapping: '/integrations/mapping',
  mapping_configs: '/integrations/mapping',
  field_mappings: '/integrations/mapping',
  intake: '/integrations/intake',
  webhook_inbox: '/integrations/intake',
  webhook_log: '/integrations/intake',
  webhook_response_events: '/integrations/intake',
  webhook_response_history: '/integrations/intake',
  webhook_sources: '/integrations/sources',
  reporting: '/insights/reporting',
  decisions: '/insights/decisions',
  decision_log: '/insights/decisions',
  traces: '/insights/traces',
  audit: '/insights/audit',
  config: '/platform/config',
  settings_category_registry: '/platform/config',
  settings_resolution_log: '/insights/resolutions',
  organizations: '/platform/organizations',
  'tenant-signup-requests': '/platform/organizations',
  tenant_signup_requests: '/platform/organizations',
  users: '/platform/users',
  user_devices: '/platform/mobile-policy',
  imports: '/platform/imports',
  labels: { withResourceFocus: '/platform/labels' },
  label_design_tokens: '/platform/labels',
  label_jobs: { withResourceFocus: '/platform/labels' },
  label_sections: '/platform/labels',
  label_template_validation: '/platform/labels',
  warehouse: '/platform/warehouse',
  handling_units: '/platform/warehouse',
  warehouse_transfer_items: '/platform/warehouse',
  warehouse_transfers: '/platform/warehouse',
  alerts: '/platform/alerts',
  'feature-flags': '/platform/feature-flags',
} as const satisfies Record<string, LegacyResourceRedirect>;

export type LegacyConsoleResource = keyof typeof LEGACY_RESOURCE_REDIRECTS;

const RESOURCE_PAGE_PATTERN = '/resources/:resource';
const RESOURCE_SUBPAGE_PATTERN = '/resources/:resource/:subpage';

// Sources use Next.js redirect syntax. Exact paths take precedence over parameterized pages.
export const LEGACY_CONSOLE_PAGE_REDIRECTS = {
  '/': '/',
  '/access': '/platform/access',
  '/access-policy': '/platform/access',
  '/access-policy/request': '/platform/access',
  '/automation/marketplace': '/integrations/catalog',
  '/automation/marketplace/:listing_id': '/integrations/catalog',
  '/automation/marketplace/connections': '/integrations/credentials',
  '/automation/marketplace/connections/manage': '/integrations/credentials',
  '/automation/marketplace/install': '/integrations/catalog',
  '/automation/marketplace/installs': '/integrations/catalog',
  '/automation/marketplace/installs/manage': '/integrations/catalog',
  '/automation/marketplace/publish': '/integrations/catalog',
  '/automation/marketplace/reviews': '/integrations/catalog',
  '/automation/marketplace/reviews/decide': '/integrations/catalog',
  '/catalog/service-offerings': '/catalog/service-offerings',
  '/commands': '/platform/commands',
  '/commands/shipments.create': '/operate/shipments',
  '/dashboard': '/',
  '/fleet/vehicles/new': '/operate/fleet/vehicles',
  '/imports/new': '/platform/imports',
  '/integrations/health': '/integrations/health',
  '/integrations/mappings/new': '/integrations/mapping',
  '/integrations/plugins': '/integrations/catalog',
  '/integrations/plugins/:plugin_id': '/integrations/catalog',
  '/integrations/plugins/:plugin_id/versions/:version': '/integrations/catalog',
  '/integrations/plugins/new': '/integrations/plugin-studio',
  '/integrations/provider-auth': '/integrations/credentials',
  '/integrations/webhook-tester': '/integrations/webhook-tester',
  '/labels/designer': '/platform/labels',
  '/marketplace/cod-reconciliation': '/finance/cod',
  '/marketplace/contracts': '/network/marketplace',
  '/marketplace/contracts/:id': '/network/marketplace',
  '/marketplace/disputes': '/finance/disputes',
  '/marketplace/participants': '/network/marketplace',
  '/marketplace/requests': '/network/marketplace',
  '/marketplace/requests/:id': '/network/marketplace',
  '/marketplace/requests/new': '/network/marketplace',
  '/marketplace/reviews': '/network/participant-applications',
  '/marketplace/settlements': '/network/marketplace',
  '/observability/domain-events': '/insights/domain-events',
  '/observability/domain-events/:event_id': '/insights/domain-events',
  '/observability/trace/:correlation_id': '/insights/traces',
  '/observability/workflow-runs': '/workflows/runs',
  '/observability/workflow-runs/:run_id': '/workflows/runs',
  '/onboarding/readiness': '/platform/onboarding-readiness',
  '/operate/shipments': '/operate/shipments',
  '/operations/customer-shipment-changes': '/support/cases',
  '/operations/exceptions': '/operate/exceptions',
  '/operations/exceptions/:resource': '/operate/exceptions',
  '/operations/pickups/failures': '/operate/pickups',
  '/operations/pickups/requests': '/operate/pickups',
  '/operations/pickups/waves': '/operate/pickups',
  '/operations/public-tracking-requests': '/support/cases',
  '/operations/routes': '/operate/dispatch',
  '/operations/routes/:resource': '/operate/dispatch',
  '/operations/shipment-amend-cancel': '/operate/amend-cancel',
  '/operations/tracking-map': '/operate/tracking-map',
  '/organizations/readiness': '/platform/onboarding-readiness',
  '/organizations/requests': '/platform/organizations',
  '/overview': '/',
  '/reporting': '/insights/reporting',
  [RESOURCE_PAGE_PATTERN]: '/',
  '/security/audit-logs': '/insights/audit',
  '/security/token-rotation': '/platform/access',
  '/settings/request': '/platform/config',
  '/signin': '/login',
  '/workflows/bindings': '/workflows/bindings',
  '/workflows/overlaps': '/workflows/templates',
  '/workflows/queue': '/workflows/review-queue',
  '/workflows/queue/:task_id': '/workflows/review-queue',
  '/workflows/requests': '/workflows/review-queue',
  '/workflows/runs': '/workflows/runs',
  '/workflows/runs/:run_id': '/workflows/runs',
  '/workflows/tasks': '/workflows/review-queue',
  '/workflows/templates': '/workflows/templates',
  '/workflows/templates/:template_id': '/workflows/templates',
  '/workflows/templates/new': '/workflows/templates',
} as const satisfies Record<string, RoutePath>;

type LegacyPageRedirect = { to: RoutePath; focusResource?: string };

const exactPageRedirects = new Map<string, LegacyPageRedirect>();
const parameterizedRedirects: [string, LegacyPageRedirect][] = [];
for (const [resource, entry] of Object.entries(LEGACY_RESOURCE_REDIRECTS)) {
  const redirect = typeof entry === 'string' ? { to: entry } : { to: entry.withResourceFocus, focusResource: resource };
  exactPageRedirects.set(RESOURCE_PAGE_PATTERN.replace(':resource', resource), redirect);
  parameterizedRedirects.push([RESOURCE_SUBPAGE_PATTERN.replace(':resource', resource), redirect]);
}

for (const [source, to] of Object.entries(LEGACY_CONSOLE_PAGE_REDIRECTS)) {
  if (source.includes('/:')) parameterizedRedirects.push([source, { to }]);
  else exactPageRedirects.set(source, { to });
}

const routePatterns = parameterizedRedirects.map(([source, redirect]) => [source.split('/'), redirect] as const);

export function resolveLegacyConsoleResourceRoute(resource: string): RoutePath | null {
  const key = resource.trim().toLowerCase() as LegacyConsoleResource;
  if (!Object.hasOwn(LEGACY_RESOURCE_REDIRECTS, key)) return null;
  const entry = LEGACY_RESOURCE_REDIRECTS[key];
  return typeof entry === 'string' ? entry : entry.withResourceFocus;
}

function matchLegacyConsoleRoute(path: string): LegacyPageRedirect | null {
  const pathname = trimTrailingSlashes(path.trim().toLowerCase()) || '/';
  const key = pathname.replace(/^\/console(?=\/|$)/, '') || '/';

  const segments = key.split('/');
  const redirect = exactPageRedirects.get(key) ?? routePatterns.find(([parts]) =>
    parts.length === segments.length && parts.every((part, index) =>
      part.startsWith(':') ? Boolean(segments[index]) : part === segments[index],
    ),
  )?.[1];
  return redirect && redirect.to !== pathname ? redirect : null;
}

export function resolveLegacyConsoleRoute(path: string): RoutePath | null {
  return matchLegacyConsoleRoute(path)?.to ?? null;
}

export function resolveLegacyConsoleLocation(path: string, search: string) {
  const redirect = matchLegacyConsoleRoute(path);
  if (!redirect) return null;
  const { to, focusResource } = redirect;
  if (!focusResource) return { to, search };

  const params = new URLSearchParams(search);
  const focus = params.get('focus')?.trim();
  if (!focus) return { to, search };

  params.delete('focus');
  params.set('legacy_resource', focusResource);
  params.set('legacy_focus', focus);
  return { to, search: `?${params}` };
}

export function readLegacyResourceFocus(params: URLSearchParams | null, to: RoutePath) {
  const resource = params?.get('legacy_resource') as LegacyConsoleResource | null | undefined;
  if (!resource || !Object.hasOwn(LEGACY_RESOURCE_REDIRECTS, resource)) return null;
  const entry = LEGACY_RESOURCE_REDIRECTS[resource];
  if (typeof entry === 'string' || entry.withResourceFocus !== to) return null;

  const id = (params?.get('legacy_focus') ?? params?.get('focus'))?.trim() || undefined;
  return { resource, id };
}

export function buildLegacyConsoleHostRedirects(configuredOrigin = '') {
  const origin = URL.parse(configuredOrigin);
  if (origin?.protocol !== 'https:' || origin.origin !== configuredOrigin || origin.port) {
    throw new Error('CONSOLE_V2_ORIGIN must be an HTTPS origin for legacy console redirects.');
  }
  return [...exactPageRedirects, ...parameterizedRedirects].map(([source, redirect]) => {
    // Use the V2 resource route to interpret a child ID with its resource context.
    const target = redirect.focusResource
      ? `/console${RESOURCE_PAGE_PATTERN.replace(':resource', redirect.focusResource)}`
      : redirect.to;

    return {
      source,
      destination: `${origin.origin}${target}`,
      permanent: false as const,
      basePath: false as const,
    };
  });
}
