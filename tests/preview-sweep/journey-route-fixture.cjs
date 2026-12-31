'use strict';

const { createServer } = require('node:http');
const { createHmac, randomBytes, randomUUID } = require('node:crypto');
const sweepRoles = require('../../config/dev/sweep-roles.json');
const { appOrigins, loopback, ports } = require('../../scripts/ci-hosted/preview-sweep-fixture.cjs');

// Local screenshot-fixture roles for capabilities absent from the DEV sweep accounts.
// These exist only in the runner-local synthetic loopback server and grant no access on DEV.
const SYNTHETIC_CAPTURE_ROLES = Object.freeze({
  pickup_reader: Object.freeze({
    scope: 'tenant',
    required: Object.freeze(['console_metadata.read', 'pickups.read']),
    optional: Object.freeze([]),
  }),
  access_reader: Object.freeze({
    scope: 'tenant',
    required: Object.freeze(['console_metadata.read', 'access_policy.read']),
    optional: Object.freeze([]),
  }),
  manual_review_reader: Object.freeze({
    scope: 'tenant',
    required: Object.freeze(['console_metadata.read', 'manual_review.read']),
    optional: Object.freeze([]),
  }),
});

const emptyList = Object.freeze({
  items: [],
  total: 0,
  total_strategy: 'exact',
  total_is_estimate: false,
});

const captureRegistry = Object.freeze({
  resources: [
    {
      key: 'shipments',
      relation: 'shipments',
      capability_read: 'shipments.read',
      label: 'Shipments',
      label_ar: 'الشحنات',
      id_column: 'id',
      columns: [{ key: 'id', label: 'Reference', label_ar: 'المرجع' }],
    },
    {
      key: 'manual_review_tasks',
      relation: 'manual_review_tasks',
      capability_read: 'manual_review.read',
      label: 'Manual review tasks',
      label_ar: 'مهام المراجعة اليدوية',
      id_column: 'id',
      columns: [{ key: 'id', label: 'Reference', label_ar: 'المرجع' }],
    },
    {
      key: 'route_runs',
      relation: 'route_runs',
      capability_read: 'routes.read',
      label: 'Route runs',
      label_ar: 'مسارات التوزيع',
      id_column: 'id',
      columns: [{ key: 'id', label: 'Reference', label_ar: 'المرجع' }],
    },
    {
      key: 'route_plans',
      relation: 'route_plans',
      capability_read: 'route_plans.read',
      label: 'Route plans',
      label_ar: 'خطط المسار',
      id_column: 'id',
      columns: [{ key: 'id', label: 'Reference', label_ar: 'المرجع' }],
    },
  ],
});

const navigationSections = Object.freeze([
  {
    id: 'operate',
    label: 'Operate',
    label_ar: 'التشغيل',
    items: [
      { id: 'shipments', label: 'Shipments', label_ar: 'الشحنات', href: '/resources/shipments' },
      { id: 'workflow-queue', label: 'Review queue', label_ar: 'قائمة المراجعة', href: '/workflows/queue' },
      { id: 'workflow-tasks', label: 'My tasks', label_ar: 'مهامي', href: '/workflows/tasks' },
    ],
  },
]);

const captureSettings = Object.freeze({
  map_policy: {
    clustering: { enabled: true, grid_px: 32, min_count: 5, show_legend: true },
    default_viewport: { minLat: 24.62, maxLat: 24.81, minLng: 46.55, maxLng: 46.8 },
    zoom_padding: { lat: 0.01, lng: 0.01 },
  },
  route_plan_thresholds: { fail_count_warn: 2 },
});

const VALID_MODES = new Set(['empty', 'denied', 'list-error', 'policy-error', 'metadata-error']);

function resolveRoleSpec(role) {
  const spec = SYNTHETIC_CAPTURE_ROLES[role] ?? sweepRoles[role];
  if (!spec) throw new Error(`Unknown journey capture role: ${String(role)}`);
  return spec;
}

async function readJsonBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function createJourneyRouteFixture() {
  const sessions = new Map();
  const signingKey = randomBytes(32);
  const tenantId = randomUUID();
  const policySettingsId = randomUUID();
  const policyVersionId = randomUUID();

  async function handle(request, response) {
    const reply = (status, data) => {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify(data));
    };
    if (appOrigins.includes(request.headers?.origin)) {
      response.setHeader('access-control-allow-origin', request.headers.origin);
      response.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
      response.setHeader('access-control-allow-headers', request.headers['access-control-request-headers'] || 'authorization');
    }
    if (request.method === 'OPTIONS') return reply(204, {});

    const entry = sessions.get(request.headers?.authorization);
    if (!entry) return reply(401, { message: 'Synthetic session required' });
    if (request.url === '/auth/v1/user' && request.method === 'GET') return reply(200, entry.session.user);

    const rpc = /^\/rest\/v1\/rpc\/([a-z0-9_]+)$/.exec(request.url ?? '')?.[1];
    if (request.method !== 'POST' || !rpc) return reply(404, { message: 'Unknown fixture route' });

    const { identity, mode } = entry;
    const hasCap = (cap) => identity.capabilities.includes(cap);

    if (entry.rpcs && Object.hasOwn(entry.rpcs, rpc)) {
      return reply(200, entry.rpcs[rpc](await readJsonBody(request), identity));
    }

    switch (rpc) {
      case 'ui_me_v1':
        return reply(200, identity);
      case 'ui_navigation_v1':
        return reply(200, { sections: navigationSections });
      case 'ui_read_registry_v1':
        if (mode === 'metadata-error') {
          return reply(400, { code: 'P0001', message: 'Synthetic read failure' });
        }
        return reply(200, captureRegistry);
      case 'ui_command_registry_v1':
        return reply(200, { commands: [] });
      case 'ui_resource_metrics_v1':
        return reply(200, { total: 0, columns: {} });
      case 'list_lookup_values_catalog_json_v1':
      case 'ui_filter_operators_v1':
      case 'ui_settings_preview_v1':
      case 'ui_table_views_v1':
        return reply(200, {});
      case 'list_lookup_values_v1':
        return reply(200, []);
      case 'resolve_console_settings_v1': {
        const { p_category: category } = await readJsonBody(request);
        if (!Object.hasOwn(captureSettings, category)) break;
        return reply(200, [{
          value: captureSettings[category],
          scope_type: 'global',
          scope_id: null,
          scope_path: [{ scope_type: 'global', scope_id: null }],
          version: 1,
          settings_resolution_id: randomUUID(),
        }]);
      }
      case 'pickup_requests_list_v1':
      case 'pickup_waves_list_v1':
      case 'pickup_failures_list_v1':
        if (!hasCap('pickups.read')) {
          return reply(403, { code: '42501', message: 'Missing required capability: pickups.read' });
        }
        return reply(200, []);
      case 'resolve_access_control_policy_v2':
        if (!hasCap('access_policy.read')) {
          return reply(403, { code: '42501', message: 'Missing required capability: access_policy.read' });
        }
        if (mode === 'policy-error') {
          return reply(400, { code: 'P0001', message: 'Synthetic access policy failure' });
        }
        return reply(200, {
          ok: true,
          policy: { capabilities: [], roles: [], denies: [], resource_map: {} },
          settings_id: policySettingsId,
          settings_version_id: policyVersionId,
          scope_type: 'global',
          scope_id: null,
          scope_path: [{ scope_type: 'global', scope_id: null }],
          settings_resolution_id: randomUUID(),
        });
      case 'ui_list_resource_v1': {
        const { p_resource: resource } = await readJsonBody(request);
        const definition = captureRegistry.resources.find((item) => item.key === resource);
        const required = definition?.capability_read ?? null;
        if (required && !hasCap(required)) {
          return reply(403, { code: '42501', message: `Missing required capability: ${required}` });
        }
        // Fail only the list the screen under test displays so Console V2 boot/shell lists stay healthy.
        if (mode === 'list-error' && resource === entry.listErrorResource) {
          return reply(400, { code: 'P0001', message: 'Synthetic read failure' });
        }
        return reply(200, emptyList);
      }
    }

    return reply(404, { code: 'PGRST202', message: 'Synthetic RPC unavailable' });
  }

  function assertListErrorResource(resource) {
    if (typeof resource !== 'string' || !resource.trim()) {
      throw new Error('Journey fixture list-error mode requires a non-empty listErrorResource');
    }
    return resource.trim();
  }

  function session(role, mode, email = `${randomUUID()}@example.invalid`, options = {}) {
    if (!VALID_MODES.has(mode)) {
      throw new Error(`Invalid journey fixture mode: ${String(mode)}`);
    }
    const listErrorResource = mode === 'list-error'
      ? assertListErrorResource(options?.listErrorResource)
      : null;
    const { required, optional, scope } = resolveRoleSpec(role);
    const user = {
      id: randomUUID(),
      aud: 'authenticated',
      role: 'authenticated',
      app_metadata: {},
      user_metadata: {},
      ...(email && { email }),
    };
    const expiresAt = Math.floor(Date.now() / 1000) + 1800;
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const jwtBody = [
      encode({ alg: 'HS256', typ: 'JWT' }),
      encode({ sub: user.id, aud: user.aud, role: user.role, exp: expiresAt }),
    ].join('.');
    const authSession = {
      access_token: jwtBody + '.' + createHmac('sha256', signingKey).update(jwtBody).digest('base64url'),
      refresh_token: randomBytes(24).toString('hex'),
      expires_at: expiresAt,
      expires_in: 1800,
      token_type: 'bearer',
      user,
    };
    const identity = {
      user: { id: user.id, ...(email && { email }), user_type: role, status: 'active' },
      org: { id: tenantId, name: 'Preview Organization' },
      access_scope: { scope_type: scope, scope_id: null },
      capabilities: [...required, ...optional],
    };
    const authorization = 'Bearer ' + authSession.access_token;
    sessions.set(authorization, { session: authSession, identity, mode, listErrorResource, rpcs: options.rpcs });
    return {
      session: authSession,
      dispose: () => sessions.delete(authorization),
    };
  }

  return { handle, session };
}

async function startJourneyRouteFixture() {
  const { handle, session } = createJourneyRouteFixture();
  const server = createServer((request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  await /** @type {Promise<void>} */ (new Promise((ready, reject) =>
    server.once('error', reject).listen(ports.fixture, loopback, ready)));
  return {
    session,
    /** @returns {Promise<void>} */
    close: () => {
      server.closeAllConnections();
      return new Promise((done, reject) => server.close((error) => (error ? reject(error) : done())));
    },
  };
}

module.exports = {
  SYNTHETIC_CAPTURE_ROLES,
  VALID_MODES,
  createJourneyRouteFixture,
  startJourneyRouteFixture,
};
