import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildLegacyConsoleHostRedirects,
  LEGACY_RESOURCE_REDIRECTS,
  readLegacyRecord,
  readLegacyResourceFocus,
  resolveLegacyConsoleLocation,
  resolveLegacyConsoleResourceRoute,
  resolveLegacyConsoleRoute,
  type LegacyConsoleResource,
} from './legacy-routes';

describe('resolveLegacyConsoleResourceRoute', () => {
  it('maps legacy Console resource URLs to Console V2 modules', () => {
    expect(resolveLegacyConsoleResourceRoute('shipments')).toBe('/operate/shipments');
    expect(resolveLegacyConsoleResourceRoute('SHIPMENTS')).toBe('/operate/shipments');
    expect(resolveLegacyConsoleResourceRoute('drivers')).toBe('/operate/fleet/drivers');
    expect(resolveLegacyConsoleResourceRoute('users')).toBe('/platform/users');
    expect(resolveLegacyConsoleResourceRoute('organizations')).toBe('/platform/organizations');
    expect(resolveLegacyConsoleResourceRoute('tenant-signup-requests')).toBe('/platform/organizations');
    expect(resolveLegacyConsoleResourceRoute('tenant_signup_requests')).toBe('/platform/organizations');
    expect(resolveLegacyConsoleResourceRoute('basket_items')).toBe('/operate/baskets');
    expect(resolveLegacyConsoleResourceRoute('basket_transitions')).toBe('/operate/baskets');
    expect(resolveLegacyConsoleResourceRoute('service_offerings')).toBe('/catalog/service-offerings');
    expect(resolveLegacyConsoleResourceRoute('service_offering_directory')).toBe('/catalog/service-offerings');
  });

  it('maps raw live-navigation resource keys to domain modules', () => {
    const liveResourceKeys = [
      'addresses',
      'api_call_log',
      'api_route_packs',
      'api_routes',
      'basket_items',
      'basket_transitions',
      'baskets',
      'clients',
      'decision_log',
      'field_mappings',
      'handling_units',
      'label_design_tokens',
      'label_jobs',
      'label_sections',
      'label_template_validation',
      'labels',
      'lookup_definitions',
      'lookup_values',
      'manual_review_tasks',
      'mapping_configs',
      'operation_templates',
      'organizations',
      'providers',
      'recipients',
      'return_to_branch_shipments',
      'route_plans',
      'route_stops',
      'routes',
      'scan_events',
      'senders',
      'service_offering_directory',
      'service_offerings',
      'service_levels',
      'settings_category_registry',
      'settings_resolution_log',
      'tenant_signup_requests',
      'shipment_actions',
      'shipment_boxes',
      'shipment_reference_numbers',
      'shipments',
      'user_devices',
      'users',
      'warehouse_transfer_items',
      'warehouse_transfers',
      'webhook_inbox',
      'webhook_log',
      'webhook_response_events',
      'webhook_response_history',
      'webhook_sources',
      'workflow_run_steps',
      'workflow_runs',
      'workflow_template_steps',
      'workflow_templates',
      'zone_districts',
      'zones',
    ];

    expect(resolveLegacyConsoleResourceRoute('webhook_rules')).toBeNull();
    for (const key of liveResourceKeys) {
      expect(resolveLegacyConsoleResourceRoute(key), key).toMatch(/^\/(operate|network|customers|catalog|finance|workflows|integrations|insights|platform)/);
    }
  });

  it('fails closed for unknown legacy resources', () => {
    expect(resolveLegacyConsoleResourceRoute('not-a-module')).toBeNull();
  });
});

describe('resolveLegacyConsoleRoute', () => {
  it('maps live Console legacy routes to Console V2 workbenches', () => {
    expect(resolveLegacyConsoleRoute('/console')).toBe('/');
    expect(resolveLegacyConsoleRoute('/dashboard')).toBe('/');
    expect(resolveLegacyConsoleRoute('/overview')).toBe('/');
    expect(resolveLegacyConsoleRoute('/console/dashboard')).toBe('/');
    expect(resolveLegacyConsoleRoute('/organizations/requests')).toBe('/platform/organizations');
    expect(resolveLegacyConsoleRoute('/onboarding/readiness')).toBe('/platform/onboarding-readiness');
    expect(resolveLegacyConsoleRoute('/console/workflows/queue')).toBe('/workflows/review-queue');
    expect(resolveLegacyConsoleRoute('/console/workflows/templates')).toBe('/workflows/templates');
    expect(resolveLegacyConsoleRoute('/console/onboarding/readiness')).toBe('/platform/onboarding-readiness');
    for (const prefix of ['', '/console']) {
      expect(resolveLegacyConsoleRoute(`${prefix}/operations/customer-shipment-changes`)).toBe('/support/cases');
      expect(resolveLegacyConsoleRoute(`${prefix}/operations/public-tracking-requests`)).toBe('/support/cases');
    }
    expect(resolveLegacyConsoleRoute('/console/operations/exceptions/unassigned_exceptions')).toBe('/operate/exceptions');
    expect(resolveLegacyConsoleRoute('/console/integrations/provider-auth')).toBe('/integrations/credentials');
    expect(resolveLegacyConsoleRoute('/console/security/audit-logs')).toBe('/insights/audit');
    expect(resolveLegacyConsoleRoute('/labels/designer')).toBe('/platform/labels');
    expect(resolveLegacyConsoleRoute('/console/labels/designer')).toBe('/platform/labels');
  });

  it('opens the queue or view that the old page showed, and keeps the rest of the query', () => {
    expect(resolveLegacyConsoleLocation('/console/operations/exceptions/mis_sort_exceptions', '?page=2')).toEqual({
      to: '/operate/exceptions',
      search: '?page=2&queue=mis_sort_exceptions',
    });
    for (const page of ['customer-shipment-changes', 'public-tracking-requests']) {
      expect(resolveLegacyConsoleLocation(`/operations/${page}/`, '?request_outcome=applied')).toEqual({
        to: '/support/cases',
        search: '?request_outcome=applied&view=changes',
      });
    }
    expect(hostRedirects.find(({ source }) => source === '/operations/exceptions/:resource')?.destination).toBe(
      `${legacyOrigin}/operate/exceptions?queue=:resource`,
    );
    expect(hostRedirects.find(({ source }) => source === '/operations/public-tracking-requests')?.destination).toBe(
      `${legacyOrigin}/support/cases?view=changes`,
    );
  });

  it('fails closed for unknown legacy Console routes', () => {
    expect(resolveLegacyConsoleRoute('/console/unknown/route')).toBeNull();
  });
});

const here = dirname(fileURLToPath(import.meta.url));
const legacyFiles = readdirSync(join(here, '../../../console/app'), { encoding: 'utf8', recursive: true }).map(
  (file) => file.split(sep).join('/'),
);
const legacyOrigin = 'https://console-v2.example';
const hostRedirects = buildLegacyConsoleHostRedirects(legacyOrigin);
const resourceKeys = Object.keys(LEGACY_RESOURCE_REDIRECTS) as LegacyConsoleResource[];
const nativeTables = new Map<LegacyConsoleResource, string>([
  ['baskets', 'baskets'],
  ['branches', 'branches'],
  ['clients', 'clients'],
  ['drivers', 'driver_directory'],
  ['recipients', 'recipients'],
  ['senders', 'senders'],
  ['service_offerings', 'service_offering_directory'],
  ['service_offering_directory', 'service_offering_directory'],
  ['shipments', 'shipments'],
  ['users', 'users'],
  ['vehicles', 'vehicle_directory'],
  ['zones', 'zones'],
]);
const tableAliases = new Map<LegacyConsoleResource, string>([
  ['bindings', 'workflow_bindings'],
  ['decisions', 'decision_log'],
  ['imports', 'tabular_import_runs'],
  ['ledger', 'finance_events_ledger'],
  ['mapping', 'mapping_configs'],
  ['route-plans', 'route_plans'],
  ['runs', 'workflow_runs'],
  ['templates', 'workflow_templates'],
  ['tenant-signup-requests', 'tenant_signup_requests'],
]);
const listOnlyResources = new Set<LegacyConsoleResource>([
  'alerts', 'amend-cancel', 'audit', 'bank-recon', 'billing', 'cod', 'config', 'dispatch',
  'disputes', 'driver-applications', 'exceptions', 'feature-flags', 'intake', 'integrations',
  'marketplace', 'pickups', 'reporting', 'review-queue', 'traces', 'warehouse',
]);
const childFocusResources = new Set([
  'basket_items',
  'basket_transitions',
  'label_jobs',
  'labels',
  'scan_events',
  'shipment_actions',
  'shipment_boxes',
  'shipment_reference_numbers',
]);

function findHostRedirect(path: string) {
  const segments = path.split('/');
  return hostRedirects.find(({ source }) => {
    const parts = source.split('/');
    return parts.length === segments.length && parts.every((part, index) =>
      part.startsWith(':') ? Boolean(segments[index]) : part === segments[index],
    );
  });
}

function legacySource(file: string) {
  return '/' + file.replace(/(?:^|\/)(?:page\.tsx|route\.ts)$/, '').replace(/\[([^\]]+)\]/g, ':$1');
}

function v2RouteFile(target: string) {
  const routePath = target === '/' ? 'index.tsx' : target.slice(1);
  const direct = join(here, '../routes', target === '/' ? routePath : `${routePath}.tsx`);
  const index = join(here, '../routes', routePath, 'index.tsx');
  return existsSync(direct) ? direct : index;
}

describe('Next.js Console route inventory', () => {
  const pages = legacyFiles.filter((file) => /(?:^|\/)page\.tsx$/.test(file));
  const handlers = legacyFiles.filter((file) => /(?:^|\/)route\.ts$/.test(file));
  const exclusions: Record<string, string> = {
    '/api/automation-marketplace/oauth/callback': 'Completes the OAuth exchange on the issuing host.',
    '/api/automation-marketplace/oauth/refresh': 'Refreshes the existing OAuth connection.',
    '/api/automation-marketplace/oauth/start': 'Starts the OAuth exchange on the issuing host.',
    '/api/automation-marketplace/oauth-stub/authorize': 'Handles authorization for the OAuth test flow.',
    '/api/automation-marketplace/oauth-stub/token': 'Handles the token exchange for the OAuth test flow.',
    '/api/resource-download': 'Returns a resource download.',
    '/api/resource-import': 'Handles the existing import request.',
    '/api/tenant-user-invite': 'Handles the existing invite request.',
    '/api/ui-event': 'Accepts console event requests.',
    '/auth/callback': 'Exchanges the code for the Next.js Console session.',
    '/auth/invite-confirm': 'Confirms invites against the Next.js Console session.',
    '/auth/sign-out': 'Clears the Next.js Console session.',
    '/healthz': 'Serves the Next.js Console readiness probe directly on the issuing host.',
  };

  it.each(pages)('maps %s to an existing V2 route on both hosts', (file) => {
    const source = legacySource(file);
    const path = source === '/resources/:resource'
      ? '/resources/shipments'
      : source.replace(/:[^/]+/g, 'sample-id');
    const rule = findHostRedirect(path);
    expect(rule, `No host redirect for ${source}`).toBeDefined();

    const hostPath = new URL(rule!.destination).pathname;
    const target = resolveLegacyConsoleRoute(hostPath) ?? hostPath;
    const [, section, resource] = path.split('/');
    const resourceTarget = section === 'resources' ? resolveLegacyConsoleResourceRoute(resource) : null;
    if (resourceTarget) expect(target).toBe(resourceTarget);
    expect(resolveLegacyConsoleRoute(path) ?? path).toBe(target);
    expect(existsSync(v2RouteFile(target)), `No V2 route file for ${target}`).toBe(true);
  });

  it.each(resourceKeys)('opens %s from both record query forms on all three entry paths', (resource) => {
    const resourcePage = `/resources/${resource}`;
    const prefixedPage = `/console${resourcePage}`;
    const target = resolveLegacyConsoleResourceRoute(resource)!;
    const nativeTable = nativeTables.get(resource);
    const hasRecord = !listOnlyResources.has(resource);
    const isChild = childFocusResources.has(resource);
    const entry = LEGACY_RESOURCE_REDIRECTS[resource];
    const actualTable = typeof entry === 'string' ? null : entry.table ?? resource;
    const expectedTable = hasRecord ? nativeTable ?? tableAliases.get(resource) ?? resource : null;
    expect(actualTable).toBe(expectedTable);

    for (const suffix of ['', '/sample-subpage']) {
      const path = resourcePage + suffix;
      const hostPath = new URL(findHostRedirect(path)!.destination).pathname;
      expect(hostPath).toBe(prefixedPage);
      expect(resolveLegacyConsoleRoute(path)).toBe(target);

      for (const query of [
        '?focus=Record%2B1&q=first&q=second',
        '?id=Record%2B1&detail_open=1&q=first&q=second',
      ]) {
        for (const from of [path, prefixedPage + suffix, hostPath]) {
          const resolved = resolveLegacyConsoleLocation(from, query);
          expect(resolved?.to).toBe(target);
          const params = new URLSearchParams(resolved?.search);
          expect(params.getAll('q')).toEqual(['first', 'second']);
          expect(params.has('id') || params.has('detail_open')).toBe(false);
          expect(params.get('focus')).toBe(nativeTable ? 'Record+1' : null);
          expect(readLegacyResourceFocus(params, target)).toEqual(isChild ? { resource, id: 'Record+1' } : null);
          expect(readLegacyRecord(params, target)).toEqual(
            hasRecord && !nativeTable && !isChild ? { table: expectedTable, id: 'Record+1' } : null,
          );
        }
      }
    }
  });

  it('retains the route run when a bookmark uses the old operations workspace', () => {
    const path = '/operations/routes/route_runs';
    const rule = findHostRedirect(path)!;
    expect(new URL(rule.destination).pathname).toBe('/console/resources/route_runs');
    const resolved = resolveLegacyConsoleLocation(path, '?id=run-1&detail_open=1')!;
    expect(resolved.to).toBe('/operate/dispatch');
    expect(readLegacyRecord(new URLSearchParams(resolved.search), resolved.to)).toEqual({
      table: 'route_runs', id: 'run-1',
    });
  });

  it('respects a closed legacy detail and prefers explicit focus when both IDs exist', () => {
    const path = '/resources/zone_districts';
    expect(resolveLegacyConsoleLocation(path, '?id=hidden&detail_open=0&q=kept')).toEqual({
      to: '/network/zones', search: '?q=kept',
    });
    const opened = resolveLegacyConsoleLocation(path, '?id=older&focus=selected')!;
    const params = new URLSearchParams(opened.search);
    expect(readLegacyRecord(params, opened.to)).toEqual({ table: 'zone_districts', id: 'selected' });
    expect(readLegacyRecord(params, '/network/branches')).toBeNull();
  });

  it('keeps the query as supplied when a child resource link has no focus', () => {
    const path = '/resources/basket_items';
    const query = '?q=a%20b&q=c';
    expect(resolveLegacyConsoleLocation(path, query)).toEqual({ to: '/operate/baskets', search: query });
  });

  it('documents every server handler exclusion and keeps the FieldOps mount out of the map', () => {
    expect(handlers.map(legacySource).sort()).toEqual(Object.keys(exclusions).sort());
    for (const path of [...handlers.map(legacySource), '/fieldops', '/fieldops/index.html']) {
      expect(findHostRedirect(path), path).toBeUndefined();
      expect(resolveLegacyConsoleRoute(path), path).toBeNull();
    }
  });

  it.each([
    ['/dashboard', '/'],
    ['/overview', '/'],
    ['/integrations/plugins/new', '/integrations/plugin-studio'],
    ['/integrations/plugins/example/versions/v1', '/integrations/catalog'],
    ['/signin', '/login'],
  ])('resolves %s before dynamic fallbacks when paths overlap', (source, target) => {
    expect(resolveLegacyConsoleRoute(source)).toBe(target);
    expect(findHostRedirect(source)?.destination).toBe(legacyOrigin + target);
  });

  it.each([
    '/insights/reporting',
    '/insights/traces',
    '/insights/ui-events',
    '/operate/amend-cancel',
    '/operate/exceptions',
    '/operate/tracking-map',
    '/platform/labels',
    '/platform/organization-settings',
    '/platform/tenants',
    '/platform/feature-flags',
    '/platform/releases',
    '/platform/plans',
    '/platform/records',
    '/platform/subscription',
  ])('redirects the V2-only legacy Console alias %s to the V2 host', (path) => {
    expect(findHostRedirect(path)?.destination).toBe(`${legacyOrigin}${path}`);
  });

  it('redirects support access to the shared tenants surface with its tab preserved', () => {
    expect(findHostRedirect('/platform/support-access')?.destination).toBe(
      `${legacyOrigin}/platform/tenants?tab=support`,
    );
    expect(resolveLegacyConsoleLocation('/platform/support-access', '?q=active')).toEqual({
      to: '/platform/tenants',
      search: '?q=active&tab=support',
    });
    expect(existsSync(v2RouteFile('/platform/tenants'))).toBe(true);
  });

  it.each([
    ['/platform/tenants', '/platform/tenants'],
    ['/platform/feature-flags', '/platform/feature-flags'],
    ['/platform/releases', '/platform/releases'],
    ['/platform/plans', '/platform/plans'],
    ['/platform/subscription', '/platform/subscription'],
  ])('keeps the platform parity route %s backed by V2 %s', (legacyPath, v2Path) => {
    expect(findHostRedirect(legacyPath)?.destination).toBe(`${legacyOrigin}${v2Path}`);
    expect(existsSync(v2RouteFile(v2Path))).toBe(true);
  });

  it.each([
    '/resources/unknown-resource',
    '/resources/unknown-resource/sample-subpage',
    '/console/resources/unknown-resource',
  ])('leaves %s unmapped', (path) => {
    expect(findHostRedirect(path)).toBeUndefined();
    expect(resolveLegacyConsoleRoute(path)).toBeNull();
  });

  it('opens the marketplace tab and contract an old address names', () => {
    const base = `${legacyOrigin}/network/marketplace`;
    for (const prefix of ['', '/console']) {
      expect(resolveLegacyConsoleLocation(`${prefix}/marketplace/contracts/Abc-1`, '?q=kept')).toEqual({
        to: '/network/marketplace', search: '?q=kept&tab=contracts&focus=Abc-1',
      });
      expect(resolveLegacyConsoleLocation(`${prefix}/marketplace/contracts`, '')?.search).toBe('?tab=contracts');
      expect(resolveLegacyConsoleLocation(`${prefix}/marketplace/settlements`, '')?.search).toBe('?tab=settlements');
      expect(resolveLegacyConsoleLocation(`${prefix}/marketplace/disputes`, '?id=d-1')).toEqual({
        to: '/finance/disputes', search: '?id=d-1',
      });
    }
    expect(findHostRedirect('/marketplace/contracts/Abc-1')?.destination).toBe(`${base}?tab=contracts&focus=:id`);
    expect(findHostRedirect('/marketplace/settlements')?.destination).toBe(`${base}?tab=settlements`);
    expect(findHostRedirect('/marketplace/disputes')?.destination).toBe(`${legacyOrigin}/finance/disputes`);
  });

  it('only builds temporary redirects with an HTTPS origin', () => {
    expect(hostRedirects.every((rule) => !rule.permanent && !rule.basePath)).toBe(true);
    for (const rule of hostRedirects) {
      const path = new URL(rule.destination).pathname;
      const routeFile = resolveLegacyConsoleRoute(path)
        ? join(here, '../routes/console/resources/$resource.tsx')
        : v2RouteFile(path);
      expect(existsSync(routeFile), rule.source).toBe(true);
    }
    for (const invalid of ['', 'http://console-v2.example', 'https://console-v2.example/login']) {
      expect(() => buildLegacyConsoleHostRedirects(invalid)).toThrow('CONSOLE_V2_ORIGIN');
    }
  });
});

describe('old pages whose address names what to open', () => {
  it('opens the run an old run page showed, keeping its id as written', () => {
    expect(resolveLegacyConsoleLocation('/console/workflows/runs/Run-7A/', '')).toEqual({
      to: '/workflows/runs',
      search: '?focus=Run-7A',
    });
    expect(resolveLegacyConsoleLocation('/observability/workflow-runs/run-8', '?from=trace')).toEqual({
      to: '/workflows/runs',
      search: '?from=trace&focus=run-8',
    });
    expect(resolveLegacyConsoleLocation('/security/token-rotation', '')).toEqual({
      to: '/platform/access',
      search: '?tab=token-changes',
    });
  });

  it('sends the same pages from the old host', () => {
    const destination = (source: string) =>
      hostRedirects.find((redirect) => redirect.source === source)?.destination.replace(legacyOrigin, '');
    expect(destination('/workflows/runs/:run_id')).toBe('/workflows/runs?focus=:run_id');
    expect(destination('/observability/workflow-runs/:run_id')).toBe('/workflows/runs?focus=:run_id');
    expect(destination('/security/token-rotation')).toBe('/platform/access?tab=token-changes');
  });
});

describe('automation marketplace pages', () => {
  it.each([
    ['/automation/marketplace', '', '?view=browse'],
    ['/automation/marketplace', '?id=listing-1&detail_open=1', '?view=browse&focus=listing-1'],
    ['/automation/marketplace/listing-1', '', '?view=browse&focus=listing-1'],
    ['/console/automation/marketplace/listing-1', '', '?view=browse&focus=listing-1'],
    ['/automation/marketplace/connections', '', '?view=connections'],
    ['/automation/marketplace/connections/manage', '?connection_id=connection-1&oauth_status=connected', '?view=connections&focus=connection-1'],
    ['/automation/marketplace/install', '?listing_version_id=version-1&target_scope_type=tenant', '?view=browse&version=version-1'],
    ['/automation/marketplace/installs', '', '?view=installed'],
    ['/automation/marketplace/installs/manage', '?install_id=install-1', '?view=installed&focus=install-1'],
    ['/automation/marketplace/publish', '', '?view=browse&action=new'],
    ['/automation/marketplace/publish', '?listing_id=listing-1', '?view=browse&focus=listing-1'],
    ['/automation/marketplace/reviews', '?id=review-1&detail_open=1', '?view=reviews&focus=review-1'],
    ['/automation/marketplace/reviews/decide', '?review_id=review-1', '?view=reviews&focus=review-1'],
  ])('opens %s%s on its view and record', (path, search, expected) => {
    expect(resolveLegacyConsoleLocation(path, search)).toEqual({ to: '/integrations/automation', search: expected });
  });

  it('sends the older host to the V2 page that reads the record from the address', () => {
    const redirects = buildLegacyConsoleHostRedirects('https://console.example.test');
    const destination = (source: string) => redirects.find((entry) => entry.source === source)?.destination;
    expect(destination('/automation/marketplace/:listing_id')).toBe('https://console.example.test/console/automation/marketplace/:listing_id');
    expect(destination('/automation/marketplace/installs/manage')).toBe('https://console.example.test/console/automation/marketplace/installs/manage');
  });
});
