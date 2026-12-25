'use strict';

const { createServer } = require('node:http');
const { createHmac, randomBytes, randomUUID } = require('node:crypto');
const { writeFile } = require('node:fs/promises');
const roles = require('../../config/dev/sweep-roles.json');

const loopback = [127, 0, 0, 1].join('.');
const ports = { console: 3001, portal: 3002, 'console-v2': 5175, fixture: 54321, proxy: 3334 };
const origin = port => 'http://' + loopback + ':' + port;
const appOrigins = ['console', 'console-v2', 'portal'].map(app => origin(ports[app]));
const readCapability = 'shipments.read';
// The Portal reads its shipment list from the directory, which has the names a person reads.
const shipmentLists = ['shipments', 'shipment_directory'];
const senderAccounts = ['sender_user', 'sender_user_other', 'sender_user_empty'];
// This account exists only in the local screenshot fixture. It grants no access on DEV.
const operatorRole = {
  scope: 'tenant', required: [readCapability, 'shipments.write', 'console_metadata.read'], optional: [],
};
const registry = {
  resources: [{
    key: 'shipments', relation: 'shipments', capability_read: readCapability,
    label: 'Shipments', label_ar: 'الشحنات', id_column: 'id',
    columns: [{ key: 'id', label: 'Reference', label_ar: 'المرجع' }],
  }],
};
const senderRegistry = {
  resources: [{
    ...registry.resources[0],
    read_scope_types: ['sender'], scope_columns: { sender: 'sender_id' }, strict_columns: true,
    columns: [{ key: 'tracking_number', label: 'Tracking number' }],
  }],
};
const operatorRegistry = {
  resources: [{
    ...registry.resources[0],
    capability_write: 'shipments.write',
    columns: [{ key: 'tracking_number', label: 'Tracking number', label_ar: 'رقم التتبع' }],
  }],
};
const emptyList = { items: [], total: 0, total_strategy: 'exact', total_is_estimate: false };
const shipmentsNavigation = {
  id: 'operate', label: 'Operate', label_ar: 'التشغيل',
  items: [{ id: 'shipments', label: 'Shipments', label_ar: 'الشحنات', href: '/resources/shipments' }],
};
// Core screens beyond Shipments and the home dashboard. Each sweep role reaches one state per screen, and
// `region` names the visible element that shows it (`phone` where the phone layout differs). `pickups.read`
// and `access_policy.read` belong to no sweep role, so Console V2 Pickups and Access show the permission-denied
// state. The finance viewer has neither `shipments.read` nor `route_plans.read`, so it captures the denied
// Amend/cancel and Route plans screens beside the dispatcher's empty ones.
const coreScreens = {
  console: [
    { screen: 'dispatch', path: '/operations/routes', role: 'dispatcher', region: '[data-testid="console-route-operations-ready"]' },
    { screen: 'queue', path: '/workflows/queue', role: 'dispatcher', region: '[data-testid="console-manual-review-queue-blocked"]' },
    { screen: 'tasks', path: '/workflows/tasks', role: 'dispatcher', region: '[data-testid="console-manual-review-tasks-blocked"]' },
    { screen: 'pickup-failures-empty', path: '/operations/pickups/failures', role: 'dispatcher',
      region: '[data-testid="console-pickup-failures-ready"]', marker: '[role="status"][data-state="empty"]' },
    { screen: 'inbox-empty', path: '/operations/exceptions', role: 'finance_viewer',
      region: '[data-testid="console-exception-inbox-ready"]', marker: '[data-testid="console-exception-inbox-empty"] > p:first-child' },
  ],
  'console-v2': [
    { screen: 'home', path: '/', role: 'dispatcher', region: '.state--empty' },
    { screen: 'dispatch', path: '/operate/dispatch', role: 'dispatcher', region: '.state--empty',
      phone: '[data-testid="dispatch-phone-panel-runs"]' },
    { screen: 'pickups', path: '/operate/pickups', role: 'dispatcher', region: '.state--denied' },
    { screen: 'exceptions', path: '/operate/exceptions', role: 'dispatcher', region: '.state--empty' },
    { screen: 'tracking', path: '/operate/tracking-map', role: 'dispatcher', region: '.tracking-map-layout' },
    { screen: 'amend', path: '/operate/amend-cancel', role: 'dispatcher', region: '.state--empty' },
    { screen: 'plans', path: '/operate/route-plans', role: 'dispatcher', region: '.state--empty' },
    { screen: 'access', path: '/platform/access', role: 'dispatcher', region: '.state--denied' },
    { screen: 'review-queue-denied', path: '/workflows/review-queue', role: 'dispatcher',
      scope: '.page.wf-rq', region: '.state--denied' },
    { screen: 'runs-denied', path: '/workflows/runs', role: 'dispatcher',
      scope: '.page:has(> .state--denied)', region: '.state--denied' },
    { screen: 'templates-denied', path: '/workflows/templates', role: 'dispatcher',
      scope: '.page.wf-studio', region: '.state--denied' },
    { screen: 'cod', path: '/finance/cod', role: 'finance_viewer', region: '.state--empty' },
    { screen: 'amend-denied', path: '/operate/amend-cancel', role: 'finance_viewer', region: '.state--denied' },
    { screen: 'plans-denied', path: '/operate/route-plans', role: 'finance_viewer', region: '.state--denied' },
  ],
  portal: [
    { screen: 'create', path: '/resources/shipments/new', role: 'sender_user', region: '[data-testid="portal-shipment-manual-create-ready"]' },
  ],
};
const screenStates = new Set(Object.values(coreScreens).flat().map(({ screen }) => screen));
// Settings the core screens resolve before they render. The map policy names no tile provider,
// so the tracking map requests no external tiles.
const screenSettings = {
  map_policy: {
    clustering: { enabled: true, grid_px: 32, min_count: 5, show_legend: true },
    default_viewport: { minLat: 24.62, maxLat: 24.81, minLng: 46.55, maxLng: 46.8 },
    zoom_padding: { lat: 0.01, lng: 0.01 },
  },
  cod_policy: { handover_sla_hours: 48, variance_tolerance_sar: 0, handover: { window_hours: 48, variance_threshold_sar: 0 } },
  route_plan_thresholds: { fail_count_warn: 2 },
};
// The Next.js Console workflow queue and task screens read manual review tasks, which the dispatcher cannot read.
const screenRegistry = {
  resources: [...registry.resources, {
    key: 'manual_review_tasks', relation: 'manual_review_tasks', capability_read: 'manual_review.read',
    label: 'Manual review tasks', label_ar: 'مهام المراجعة اليدوية', id_column: 'id',
    columns: [{ key: 'id', label: 'Reference', label_ar: 'المرجع' }],
  }],
};
const journeyRegistry = {
  resources: [{
    key: 'route_plans', relation: 'route_plans', label: 'Route plans',
    capability_read: 'route_plans.read', id_column: 'id', columns: [],
  }],
};
const journeyNavigation = [
  { id: 'operations', label: 'Operations', items: [
    { id: 'route-plans', label: 'Route plans', href: '/resources/route_plans', resource: 'route_plans', capability: 'route_plans.read' },
  ] },
  { id: 'finance', label: 'Finance', items: [
    { id: 'finance-settlements', label: 'Settlements', href: '/finance/settlements', capability: 'settlements.read' },
  ] },
];

function createFixture(credentials = {}) {
  const sessions = new Map();
  const signingKey = randomBytes(32);
  const tenantId = randomUUID();
  const senderId = randomUUID();
  const serviceOffering = {
    id: randomUUID(), display_name: 'Synthetic Standard Delivery', service_level_key: 'standard',
  };

  async function handle(request, response) {
    const reply = (status, data) => {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify(data));
    };
    if (appOrigins.includes(request.headers.origin)) {
      response.setHeader('access-control-allow-origin', request.headers.origin);
      response.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
      response.setHeader('access-control-allow-headers', request.headers['access-control-request-headers'] || 'authorization');
    }
    if (request.method === 'OPTIONS') return reply(204);
    if (request.method === 'POST' && request.url === '/auth/v1/token?grant_type=password') {
      const { email, password } = await readBody(request);
      const accountKey = Object.keys(credentials).find(key =>
        credentials[key].email === email && credentials[key].password === password);
      if (!accountKey) return reply(400, { message: 'Synthetic credentials required' });
      const role = senderAccounts.includes(accountKey) ? 'sender_user' : accountKey;
      const scopeLabel = accountKey === 'sender_user_other' ? 'Preview Sender B' : undefined;
      const account = session(role, 'journey', email, credentials[accountKey].scopeId, scopeLabel);
      account.release();
      return reply(200, account.session);
    }
    const entry = sessions.get(request.headers.authorization);
    if (!entry) return reply(401, { message: 'Synthetic session required' });
    if (request.url === '/auth/v1/user' && request.method === 'GET') return reply(200, entry.session.user);
    const rpc = /^\/rest\/v1\/rpc\/([a-z0-9_]+)$/.exec(request.url)?.[1];
    if (request.method !== 'POST' || !rpc) return reply(404, { message: 'Unknown fixture route' });
    const { identity, state, pending, shipment } = entry;
    const senderJourney = state === 'journey' && identity.user.user_type === 'sender_user';
    const operatorJourney = state === 'journey' && identity.user.user_type === 'ops_admin';
    const activeRegistry = senderJourney ? senderRegistry : operatorJourney ? operatorRegistry
      : state === 'journey' ? journeyRegistry : screenStates.has(state) ? screenRegistry : registry;
    switch (rpc) {
      case 'ui_me_v1': return reply(200, identity);
      case 'ui_navigation_v1':
        // The only preview lane is Shipments. A viewer without that read has no configured inbox lanes.
        if (state === 'inbox-empty' && !identity.capabilities.includes(readCapability)) return reply(200, { sections: [] });
        return reply(200, { sections: state === 'journey' && !senderJourney && !operatorJourney
          ? journeyNavigation : [shipmentsNavigation] });
      case 'ui_read_registry_v1':
        if (state === 'error') return reply(400, { code: 'P0001', message: 'Synthetic read failure' });
        return reply(200, activeRegistry);
      case 'ui_command_registry_v1': return reply(200, { commands: [] });
      case 'ui_resource_metrics_v1': return reply(200, { total: 0, columns: {} });
      case 'list_lookup_values_catalog_json_v1':
      case 'ui_filter_operators_v1':
      case 'ui_settings_preview_v1':
      case 'ui_table_views_v1': return reply(200, {});
      case 'list_lookup_values_v1': return reply(200, []);
      case 'resolve_console_settings_v1': {
        const { p_category: category } = await readBody(request);
        if (!screenStates.has(state) || !Object.hasOwn(screenSettings, category)) break;
        return reply(200, [{ value: screenSettings[category], scope_type: 'global', scope_id: null,
          scope_path: [{ scope_type: 'global', scope_id: null }], version: 1, settings_resolution_id: randomUUID() }]);
      }
      case 'compute_cod_payment_collection_summary_v1':
        if (!screenStates.has(state)) break;
        return reply(200, { expected_amount: 0, collected_amount: 0, remitted_amount: 0, variance_amount: 0 });
      case 'ui_dashboard_config_v1':
        if (state === 'journey' || state === 'dashboard') return reply(200, {});
        break;
      case 'ui_dashboard_metrics_v1':
        if (state === 'journey') return reply(200, { metrics: [{ resource: 'route_plans', total: 0 }] });
        // The signed-in preview sweep captures the loaded dashboard with zero shipment counts.
        if (state === 'dashboard') return reply(200, { metrics: [{ resource: 'shipments', total: 0 }] });
        break;
      case 'pickup_failures_list_v1':
        // The scoped failures RPC returns an array. Only populated results need relationship labels.
        if (screenStates.has(state) && identity.user.user_type === 'dispatcher') return reply(200, []);
        break;
      case 'pickup_requests_list_v1':
      case 'pickup_waves_list_v1':
        if (state === 'journey' && identity.user.user_type === 'dispatcher') return reply(200, []);
        break;
      case 'ui_tracking_registry_v1':
        if (operatorJourney) return reply(200, {
          resource_key: 'shipments',
          operator_handoff: { route_targets: { console: { path: '/operate/shipments' } } },
        });
        break;
      case 'ui_get_resource_v1': {
        const { p_resource: resource, p_id: id } = await readBody(request);
        if (operatorJourney && resource === 'shipments' && id === shipment.id) return reply(200, shipment);
        break;
      }
      case 'ui_get_shipment_timeline_v1':
      case 'ui_list_shipment_pod_assets_v1':
      case 'shipment_amend_cancel_options_v1': {
        const { p_shipment_id: id } = await readBody(request);
        if (!operatorJourney || id !== shipment.id) break;
        if (rpc === 'ui_get_shipment_timeline_v1') return reply(200, { timeline_events: [] });
        if (rpc === 'ui_list_shipment_pod_assets_v1') return reply(200, []);
        return reply(200, {
          current_values: shipment,
          policy: { modify_allowed_fields: ['special_instructions'] },
          operations: { modify: { allowed: true }, cancel: { allowed: true } },
        });
      }
      case 'ui_list_resource_v1': {
        const { p_resource: resource, p_filters: filters } = await readBody(request);
        const definition = activeRegistry.resources.find(({ key }) => key === resource);
        const required = definition?.capability_read ?? (resource === 'shipments' ? readCapability : null);
        if (required && !identity.capabilities.includes(required)) {
          return reply(403, { code: '42501', message: `Missing required capability: ${required}` });
        }
        if (operatorJourney && resource === 'service_offering_directory') {
          return reply(200, { ...emptyList, items: [serviceOffering], total: 1 });
        }
        if (!shipmentLists.includes(resource)) return reply(200, emptyList);
        if (state === 'error') return reply(400, { code: 'P0001', message: 'Synthetic read failure' });
        if (operatorJourney) {
          const focus = filters?.tracking_number;
          return reply(200, !focus || focus === shipment.tracking_number
            ? { ...emptyList, items: [shipment], total: 1 } : emptyList);
        }
        if (senderJourney) {
          const { scope_type: scopeType, scope_id: scopeId } = identity.access_scope;
          const sender = senderAccounts.map(key => credentials[key]).find(account =>
            account?.scopeId === scopeId);
          // This checks request scope in the synthetic fixture. Database RLS requires a separate hosted check.
          if (scopeType !== 'sender' || !sender || !filters || typeof filters !== 'object' ||
              Array.isArray(filters) || Object.keys(filters).length !== 0) {
            return reply(403, { code: '42501', message: 'Synthetic sender scope required' });
          }
          return reply(200, sender.shipment
            ? { ...emptyList, items: [sender.shipment], total: 1 }
            : emptyList);
        }
        await pending.promise;
        return reply(200, emptyList);
      }
    }
    return reply(404, { code: 'PGRST202', message: 'Synthetic RPC unavailable' });
  }

  // A generated example email unless the caller passes one, or null for an account with no email.
  function session(role, state, email = `${randomUUID()}@example.invalid`, accountScopeId = senderId, scopeLabel) {
    const { required, optional, scope } = role === 'ops_admin' ? operatorRole : roles[role];
    const user = { id: randomUUID(), aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {},
      ...(email && { email }) };
    const expiresAt = Math.floor(Date.now() / 1000) + 1800;
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const jwtBody = [
      encode({ alg: 'HS256', typ: 'JWT' }),
      encode({ sub: user.id, aud: user.aud, role: user.role, exp: expiresAt }),
    ].join('.');
    const session = {
      access_token: jwtBody + '.' + createHmac('sha256', signingKey).update(jwtBody).digest('base64url'),
      refresh_token: randomBytes(24).toString('hex'),
      expires_at: expiresAt, expires_in: 1800, token_type: 'bearer', user,
    };
    const identity = {
      user: { id: user.id, ...(email && { email }), user_type: role, status: 'active' },
      org: { id: tenantId, name: 'Preview Organization' },
      access_scope: {
        scope_type: scope,
        scope_id: scope === 'sender' ? accountScopeId : null,
        ...(scopeLabel && { scope_label: scopeLabel }),
      },
      capabilities: [...required, ...optional],
    };
    const pending = Promise.withResolvers();
    const authorization = 'Bearer ' + session.access_token;
    const shipment = role === 'ops_admin'
      ? Object.values(credentials).find(account => account.email === email)?.shipment
      : undefined;
    sessions.set(authorization, { session, identity, state, pending, shipment });
    return { session, release: pending.resolve, dispose: () => {
      pending.resolve();
      sessions.delete(authorization);
    } };
  }

  return { handle, session };
}

async function startFixture(credentials) {
  const { handle, session } = createFixture(credentials);
  const server = createServer((request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  await new Promise((ready, reject) => server.once('error', reject).listen(ports.fixture, loopback, ready));

  return {
    session,
    close: () => {
      server.closeAllConnections();
      return new Promise((done, reject) => server.close(error => error ? reject(error) : done()));
    },
  };
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString());
}

if (require.main === module) {
  const accounts = new Set([...Object.keys(roles), ...senderAccounts]);
  if (process.env.SWEEP_CONSOLE_ROTATION === '1') accounts.add('ops_admin');
  const credentials = Object.fromEntries([...accounts].map(account => [account, {
    email: `${randomUUID()}@example.invalid`, password: randomBytes(24).toString('hex'),
  }]));
  for (const key of senderAccounts) {
    const account = credentials[key];
    account.scopeId = randomUUID();
    if (key !== 'sender_user_empty') {
      const prefix = key === 'sender_user' ? 'SWP-A' : 'SWP-B';
      account.shipment = { id: randomUUID(), tracking_number: prefix + randomBytes(4).toString('hex').toUpperCase() };
    }
  }
  if (credentials.ops_admin) {
    credentials.ops_admin.shipment = {
      id: randomUUID(),
      tracking_number: 'SWP-OPS-' + randomBytes(4).toString('hex').toUpperCase(),
      status: 'pending',
      service_type: 'delivery',
      service_level: 'standard',
    };
  }
  writeFile(process.env.E2E_SWEEP_CREDENTIALS_FILE, JSON.stringify(credentials), { mode: 0o600, flag: 'wx' })
    .then(() => startFixture(credentials))
    .catch(() => { console.error('Signed-in journey fixture setup failed'); process.exitCode = 1; });
}

module.exports = { loopback, ports, origin, appOrigins, coreScreens, createFixture, startFixture };
