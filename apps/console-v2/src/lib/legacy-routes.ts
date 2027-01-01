import type { FileRouteTypes } from '../routeTree.gen';
import { trimTrailingSlashes } from './trim-trailing-slashes.ts';

export type LegacyRedirectPath = FileRouteTypes['to'];

type RecordFocus = 'native' | 'related' | 'drawer';
type ResourceDestination = { to: LegacyRedirectPath; focus: RecordFocus; table?: string };
type LegacyResourceRedirect = LegacyRedirectPath | ResourceDestination;

function record(to: LegacyRedirectPath, focus: RecordFocus = 'drawer', table?: string): ResourceDestination {
  return { to, focus, table };
}

export const LEGACY_RESOURCE_REDIRECTS = {
  addresses: record('/network/geocoding'),
  api_call_log: record('/insights/api-gateway'),
  api_route_packs: record('/insights/api-gateway'),
  api_routes: record('/insights/api-gateway'),
  shipments: record('/operate/shipments', 'native'),
  shipment_actions: record('/operate/shipments', 'related'),
  shipment_boxes: record('/operate/shipments', 'related'),
  shipment_reference_numbers: record('/operate/shipments', 'related'),
  baskets: record('/operate/baskets', 'native'),
  basket_items: record('/operate/baskets', 'related'),
  basket_transitions: record('/operate/baskets', 'related'),
  dispatch: '/operate/dispatch',
  'route-plans': record('/operate/route-plans', 'drawer', 'route_plans'),
  route_plans: record('/operate/route-plans'),
  route_stops: record('/operate/dispatch'),
  route_runs: record('/operate/dispatch'),
  routes: record('/operate/dispatch'),
  'amend-cancel': '/operate/amend-cancel',
  exceptions: '/operate/exceptions',
  pickups: '/operate/pickups',
  return_to_branch_shipments: record('/operate/returned-to-branch'),
  scan_events: record('/operate/shipments', 'related'),
  drivers: record('/operate/fleet/drivers', 'native', 'driver_directory'),
  vehicles: record('/operate/fleet/vehicles', 'native', 'vehicle_directory'),
  'driver-applications': '/operate/fleet/driver-applications',
  branches: record('/network/branches', 'native'),
  hubs: record('/network/branches'),
  zones: record('/network/zones', 'native'),
  zone_districts: record('/network/zones'),
  partners: record('/network/partners'),
  marketplace: '/network/marketplace',
  clients: record('/customers/clients', 'native'),
  senders: record('/customers/senders', 'native'),
  recipients: record('/customers/recipients', 'native'),
  lookup_definitions: record('/catalog/lookups'),
  lookup_values: record('/catalog/lookups'),
  service_offerings: record('/catalog/service-offerings', 'native', 'service_offering_directory'),
  service_offering_directory: record('/catalog/service-offerings', 'native'),
  service_levels: record('/catalog/service-offerings'),
  operation_templates: record('/workflows/templates'),
  providers: record('/integrations/catalog'),
  settlements: record('/finance/settlements'),
  cod: '/finance/cod',
  ledger: record('/finance/ledger', 'drawer', 'finance_events_ledger'),
  'bank-recon': '/finance/bank-recon',
  disputes: '/finance/disputes',
  billing: '/finance/billing',
  templates: record('/workflows/templates', 'drawer', 'workflow_templates'),
  workflow_templates: record('/workflows/templates'),
  workflow_template_steps: record('/workflows/templates'),
  requests: record('/workflows/requests'),
  runs: record('/workflows/runs', 'drawer', 'workflow_runs'),
  workflow_runs: record('/workflows/runs'),
  workflow_run_steps: record('/workflows/runs'),
  bindings: record('/workflows/bindings', 'drawer', 'workflow_bindings'),
  'review-queue': '/workflows/review-queue',
  manual_review_tasks: record('/workflows/review-queue'),
  integrations: '/integrations/catalog',
  mapping: record('/integrations/mapping', 'drawer', 'mapping_configs'),
  mapping_configs: record('/integrations/mapping'),
  field_mappings: record('/integrations/mapping'),
  intake: '/integrations/intake',
  webhook_inbox: record('/integrations/intake'),
  webhook_log: record('/integrations/intake'),
  webhook_response_events: record('/integrations/intake'),
  webhook_response_history: record('/integrations/intake'),
  webhook_sources: record('/integrations/sources'),
  reporting: '/insights/reporting',
  decisions: record('/insights/decisions', 'drawer', 'decision_log'),
  decision_log: record('/insights/decisions'),
  traces: '/insights/traces',
  audit: '/insights/audit',
  config: '/platform/config',
  settings_category_registry: record('/platform/config'),
  settings_resolution_log: record('/insights/resolutions'),
  organizations: record('/platform/organizations'),
  'tenant-signup-requests': record('/platform/organizations', 'drawer', 'tenant_signup_requests'),
  tenant_signup_requests: record('/platform/organizations'),
  users: record('/platform/users', 'native'),
  user_devices: record('/platform/mobile-policy'),
  imports: record('/platform/imports', 'drawer', 'tabular_import_runs'),
  labels: record('/platform/labels', 'related'),
  label_design_tokens: record('/platform/labels'),
  label_jobs: record('/platform/labels', 'related'),
  label_sections: record('/platform/labels'),
  label_template_validation: record('/platform/labels'),
  warehouse: '/platform/warehouse',
  handling_units: record('/platform/warehouse'),
  warehouse_transfer_items: record('/platform/warehouse'),
  warehouse_transfers: record('/platform/warehouse'),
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
  '/automation/marketplace': '/integrations/automation',
  '/automation/marketplace/:listing_id': '/integrations/automation',
  '/automation/marketplace/connections': '/integrations/automation',
  '/automation/marketplace/connections/manage': '/integrations/automation',
  '/automation/marketplace/install': '/integrations/automation',
  '/automation/marketplace/installs': '/integrations/automation',
  '/automation/marketplace/installs/manage': '/integrations/automation',
  '/automation/marketplace/publish': '/integrations/automation',
  '/automation/marketplace/reviews': '/integrations/automation',
  '/automation/marketplace/reviews/decide': '/integrations/automation',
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
  '/operate/amend-cancel': '/operate/amend-cancel',
  '/operate/exceptions': '/operate/exceptions',
  '/operate/tracking-map': '/operate/tracking-map',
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
  '/platform/labels': '/platform/labels',
  '/platform/organization-settings': '/platform/organization-settings',
  // These platform surfaces are served by Console V2. Keep the legacy host
  // as a temporary, explicit adapter so bookmarks retain the same capability
  // checks and locale/RTL shell on the V2 destination.
  '/platform/tenants': '/platform/tenants',
  '/platform/feature-flags': '/platform/feature-flags',
  '/platform/releases': '/platform/releases',
  '/platform/plans': '/platform/plans',
  '/platform/subscription': '/platform/subscription',
  '/platform/support-access': '/platform/tenants',
  '/reporting': '/insights/reporting',
  '/insights/reporting': '/insights/reporting',
  '/insights/traces': '/insights/traces',
  '/insights/ui-events': '/insights/ui-events',
  '/security/audit-logs': '/insights/audit',
  '/security/token-rotation': '/platform/access',
  '/settings/request': '/platform/config',
  '/platform/records': '/platform/records',
  '/signin': '/login',
  '/workflows/bindings': '/workflows/bindings',
  '/workflows/overlaps': '/workflows/overlaps',
  '/workflows/queue': '/workflows/review-queue',
  '/workflows/queue/:task_id': '/workflows/review-queue',
  '/workflows/requests': '/workflows/requests',
  '/workflows/runs': '/workflows/runs',
  '/workflows/runs/:run_id': '/workflows/runs',
  '/workflows/tasks': '/workflows/review-queue',
  '/workflows/templates': '/workflows/templates',
  '/workflows/templates/:template_id': '/workflows/templates',
  '/workflows/templates/new': '/workflows/templates',
} as const satisfies Record<string, LegacyRedirectPath>;

type PageSearch = readonly (readonly [key: string, value: string])[];

/** What an old page's address still says once it opens on the new page. A `:name` is the last part of the old path. */
const LEGACY_PAGE_SEARCH: Partial<Record<keyof typeof LEGACY_CONSOLE_PAGE_REDIRECTS, PageSearch>> = {
  '/marketplace/contracts': [['tab', 'contracts']],
  '/marketplace/contracts/:id': [['tab', 'contracts'], ['focus', ':id']],
  '/marketplace/settlements': [['tab', 'settlements']],
  '/observability/workflow-runs/:run_id': [['focus', ':run_id']],
  '/operations/customer-shipment-changes': [['view', 'changes']],
  '/operations/exceptions/:resource': [['queue', ':resource']],
  '/operations/public-tracking-requests': [['view', 'changes']],
  '/security/token-rotation': [['tab', 'token-changes']],
  '/platform/support-access': [['tab', 'support']],
  '/workflows/runs/:run_id': [['focus', ':run_id']],
};

// The V2 view for each old marketplace page, and the query keys that named its record there.
const AUTOMATION_PAGES: Record<string, { view: string; record?: string[]; target?: 'version' }> = {
  '/automation/marketplace': { view: 'browse', record: ['id'] },
  '/automation/marketplace/:listing_id': { view: 'browse', record: ['id'] },
  '/automation/marketplace/connections': { view: 'connections', record: ['id'] },
  '/automation/marketplace/connections/manage': { view: 'connections', record: ['connection_id', 'id'] },
  '/automation/marketplace/install': { view: 'browse', record: ['listing_version_id'], target: 'version' },
  '/automation/marketplace/installs': { view: 'installed', record: ['id'] },
  '/automation/marketplace/installs/manage': { view: 'installed', record: ['install_id', 'id'] },
  '/automation/marketplace/publish': { view: 'browse', record: ['listing_id'] },
  '/automation/marketplace/reviews': { view: 'reviews', record: ['id'] },
  '/automation/marketplace/reviews/decide': { view: 'reviews', record: ['review_id', 'id'] },
};

type LegacyPageRedirect = {
  to: LegacyRedirectPath;
  resource?: LegacyConsoleResource;
  search?: PageSearch;
  automationPage?: string;
};

const exactPageRedirects = new Map<string, LegacyPageRedirect>();
const parameterizedRedirects: [string, LegacyPageRedirect][] = [];
for (const resource of Object.keys(LEGACY_RESOURCE_REDIRECTS) as LegacyConsoleResource[]) {
  const entry = LEGACY_RESOURCE_REDIRECTS[resource];
  const redirect = { to: typeof entry === 'string' ? entry : entry.to, resource };
  exactPageRedirects.set(RESOURCE_PAGE_PATTERN.replace(':resource', resource), redirect);
  parameterizedRedirects.push([RESOURCE_SUBPAGE_PATTERN.replace(':resource', resource), redirect]);
  for (const [source, to] of Object.entries(LEGACY_CONSOLE_PAGE_REDIRECTS)) {
    if (to === redirect.to && source.endsWith('/:resource')) {
      exactPageRedirects.set(source.replace(':resource', resource), redirect);
    }
  }
}

for (const [source, to] of Object.entries(LEGACY_CONSOLE_PAGE_REDIRECTS)) {
  const redirect = {
    to,
    search: LEGACY_PAGE_SEARCH[source as keyof typeof LEGACY_CONSOLE_PAGE_REDIRECTS],
    automationPage: Object.hasOwn(AUTOMATION_PAGES, source) ? source : undefined,
  };
  if (source.includes('/:')) parameterizedRedirects.push([source, redirect]);
  else exactPageRedirects.set(source, redirect);
}

const routePatterns = parameterizedRedirects.map(([source, redirect]) => [source.split('/'), redirect] as const);

export function resolveLegacyConsoleResourceRoute(resource: string): LegacyRedirectPath | null {
  const key = resource.trim().toLowerCase() as LegacyConsoleResource;
  if (!Object.hasOwn(LEGACY_RESOURCE_REDIRECTS, key)) return null;
  const entry = LEGACY_RESOURCE_REDIRECTS[key];
  return typeof entry === 'string' ? entry : entry.to;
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

export function resolveLegacyConsoleRoute(path: string): LegacyRedirectPath | null {
  return matchLegacyConsoleRoute(path)?.to ?? null;
}

function lastPathPart(path: string): string {
  const part = trimTrailingSlashes(path.trim()).split('/').pop() ?? '';
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

function automationSearch(page: string, path: string, search: string): string {
  const { view, record = [], target = 'focus' } = AUTOMATION_PAGES[page]!;
  const old = new URLSearchParams(search);
  const params = new URLSearchParams({ view });
  const inPath = page.endsWith('/:listing_id') ? lastPathPart(path) : undefined;
  const id = inPath || record.map((key) => old.get(key)?.trim()).find(Boolean);
  if (id) params.set(target, id);
  else if (page.endsWith('/publish')) params.set('action', 'new');
  return `?${params}`;
}

export function resolveLegacyConsoleLocation(path: string, search: string) {
  const redirect = matchLegacyConsoleRoute(path);
  if (!redirect) return null;
  const { to, resource, automationPage } = redirect;
  if (automationPage) return { to, search: automationSearch(automationPage, path, search) };
  if (!resource && redirect.search) {
    const params = new URLSearchParams(search);
    // Matching lowercases the path, so read the last part from the original.
    for (const [key, value] of redirect.search) params.set(key, value.startsWith(':') ? lastPathPart(path) : value);
    return { to, search: `?${params}` };
  }
  if (!resource) return { to, search };

  const params = new URLSearchParams(search);
  if (!params.has('focus') && !params.has('id')) return { to, search };

  const focus = params.get('focus')?.trim()
    || (params.get('detail_open') !== '0' ? params.get('id')?.trim() : undefined);
  params.delete('id');
  params.delete('detail_open');
  params.delete('detail_layout');
  params.delete('legacy_resource');
  params.delete('legacy_focus');

  const entry = LEGACY_RESOURCE_REDIRECTS[resource];
  if (focus && typeof entry !== 'string' && entry.focus === 'native') {
    params.set('focus', focus);
  } else {
    params.delete('focus');
    if (focus && typeof entry !== 'string') {
      params.set('legacy_resource', resource);
      params.set('legacy_focus', focus);
    }
  }
  return { to, search: params.size ? `?${params}` : '' };
}

function readResourceTarget(params: URLSearchParams | null, to: string) {
  const resource = params?.get('legacy_resource') as LegacyConsoleResource | null | undefined;
  if (!resource || !Object.hasOwn(LEGACY_RESOURCE_REDIRECTS, resource)) return null;
  const entry = LEGACY_RESOURCE_REDIRECTS[resource];
  if (typeof entry === 'string' || entry.to !== to) return null;

  const id = (params?.get('legacy_focus') ?? params?.get('focus'))?.trim() || undefined;
  return { resource, entry, id };
}

export function readLegacyResourceFocus(params: URLSearchParams | null, to: LegacyRedirectPath) {
  const target = readResourceTarget(params, to);
  if (target?.entry.focus !== 'related') return null;
  return { resource: target.resource, id: target.id };
}

export function readLegacyRecord(params: URLSearchParams, to: string) {
  const target = readResourceTarget(params, to);
  if (target?.entry.focus !== 'drawer' || !target.id) return null;
  return { table: target.entry.table ?? target.resource, id: target.id };
}

export function buildLegacyConsoleHostRedirects(configuredOrigin = '') {
  const origin = URL.parse(configuredOrigin);
  if (origin?.protocol !== 'https:' || origin.origin !== configuredOrigin || origin.port) {
    throw new Error('CONSOLE_V2_ORIGIN must be an HTTPS origin for legacy console redirects.');
  }
  return [...exactPageRedirects, ...parameterizedRedirects].map(([source, redirect]) => {
    // Next forwards the original query to the V2 route that interprets record IDs.
    const target = redirect.resource
      ? `/console${RESOURCE_PAGE_PATTERN.replace(':resource', redirect.resource)}`
      : redirect.automationPage
        ? `/console${redirect.automationPage}`
        : `${redirect.to}${redirect.search ? `?${redirect.search.map((pair) => pair.join('=')).join('&')}` : ''}`;

    return {
      source,
      destination: `${origin.origin}${target}`,
      permanent: false as const,
      basePath: false as const,
    };
  });
}
