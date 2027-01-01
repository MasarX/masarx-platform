const bytes = new TextEncoder();
const releasePath = /^\/(?:functions\/v1\/)?([a-z0-9-]+)(\/.*)?$/;
const guardedEgress = [
  'API_CALLER_GUARDED_EGRESS_PROXY_URL',
  'API_CALLER_GUARDED_EGRESS_PROXY_USERNAME',
  'API_CALLER_GUARDED_EGRESS_PROXY_PASSWORD',
];
const common = [
  'SUPABASE_URL', 'EDGE_SUPABASE_URL', 'EDGE_PUBLIC_SUPABASE_URL',
  'SUPABASE_ANON_KEY', 'EDGE_ENVIRONMENT', 'EDGE_REQUIRE_DB_JWT', 'EDGE_ALLOW_SERVICE_ROLE_FALLBACK',
];
// Workers never receive collector credentials. Only existing service workers may persist metrics.
const telemetryKeys = ['OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_TIMEOUT', 'OTEL_TRACES_SAMPLER_ARG', 'OTEL_SDK_DISABLED'];
const serviceRole = 'SUPABASE_SERVICE_ROLE_KEY';
const localIngressCors = 'PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS';
const settingFallbacks = {
  CONSOLE_V2_ORIGIN: 'CONSOLE_WEBHOOK_TESTER_ORIGIN',
  UI_RESOURCE_DOWNLOAD_ALLOWED_ORIGINS: 'UI_TRUSTED_EXTERNAL_DATA_ORIGINS',
  DRIVER_SIGNUP_CORS_ALLOW_ORIGINS: 'MARKETING_CORS_ALLOW_ORIGINS',
  DRIVER_SIGNUP_IP_HASH_SALT: 'MARKETING_IP_HASH_SALT',
  DRIVER_SIGNUP_TURNSTILE_SECRET_KEY: 'MARKETING_TURNSTILE_SECRET_KEY',
  PUBLIC_TRACKING_CORS_ALLOW_ORIGINS: 'MARKETING_CORS_ALLOW_ORIGINS',
  PUBLIC_TRACKING_IP_HASH_SALT: 'MARKETING_IP_HASH_SALT',
  PUBLIC_TRACKING_TURNSTILE_SECRET_KEY: 'MARKETING_TURNSTILE_SECRET_KEY',
  TENANT_SIGNUP_CORS_ALLOW_ORIGINS: 'MARKETING_CORS_ALLOW_ORIGINS',
  TENANT_SIGNUP_IP_HASH_SALT: 'MARKETING_IP_HASH_SALT',
  TENANT_SIGNUP_TURNSTILE_SECRET_KEY: 'MARKETING_TURNSTILE_SECRET_KEY',
};
const workerKeys = {
  'api-caller': ['API_CALLER_DB_JWT', 'EDGE_INTERNAL_CALLER_ROLES', 'LABEL_RENDERER_SIGNING_KEY',
    'LABEL_RENDERER_GATEWAY_JWT', ...guardedEgress],
  'api-gateway': ['API_GATEWAY_DB_JWT', 'API_GATEWAY_CORS_ALLOW_ORIGINS', localIngressCors],
  'contactless-pod-intake': [serviceRole, 'CONTACTLESS_POD_DB_JWT', 'CONTACTLESS_POD_SIGNING_ORIGIN'],
  'driver-application-documents': [serviceRole, 'DRIVER_SIGNUP_CORS_ALLOW_ORIGINS', 'DRIVER_SIGNUP_IP_HASH_SALT'],
  'driver-application-status': [serviceRole, 'DRIVER_SIGNUP_CORS_ALLOW_ORIGINS', 'DRIVER_SIGNUP_IP_HASH_SALT'],
  'driver-signup-intake': [serviceRole, 'DRIVER_SIGNUP_CORS_ALLOW_ORIGINS', 'DRIVER_SIGNUP_IP_HASH_SALT',
    'DRIVER_SIGNUP_TURNSTILE_SECRET_KEY'],
  'fieldops-android-integrity-submit': [serviceRole],
  'fieldops-android-integrity-verify': [serviceRole, 'FIELDOPS_PLAY_INTEGRITY_CREDENTIALS'],
  'fieldops-reassignment-request': [serviceRole, 'API_GATEWAY_CORS_ALLOW_ORIGINS', localIngressCors],
  'integration-connection-oauth': [serviceRole, 'API_GATEWAY_CORS_ALLOW_ORIGINS', localIngressCors, ...guardedEgress],
  'integration-plugin-studio': [serviceRole, 'API_GATEWAY_CORS_ALLOW_ORIGINS', localIngressCors],
  'label-designer-assets': [serviceRole, 'API_GATEWAY_CORS_ALLOW_ORIGINS', localIngressCors],
  'label-renderer': [serviceRole, 'LABEL_RENDERER_CORS_ALLOW_ORIGINS', localIngressCors, 'LABEL_RENDERER_DB_JWT',
    'LABEL_RENDERER_SIGNING_KEY', 'LABEL_RENDERER_GATEWAY_JWT'],
  'marketing-lead-intake': ['MARKETING_DB_JWT', 'MARKETING_CORS_ALLOW_ORIGINS', 'MARKETING_IP_HASH_SALT',
    'MARKETING_TURNSTILE_SECRET_KEY'],
  'marketplace-participant-review': [serviceRole],
  'metrics-echo-test': ['METRICS_ECHO_TEST_ENABLED'],
  'organization-profile': [serviceRole, 'API_GATEWAY_CORS_ALLOW_ORIGINS', localIngressCors],
  'outbound-probe-ack': [],
  'outbound-wake': ['API_CALLER_DB_JWT'],
  'public-shipment-tracking': [serviceRole, 'PUBLIC_TRACKING_CORS_ALLOW_ORIGINS',
    'PUBLIC_TRACKING_IP_HASH_SALT', 'PUBLIC_TRACKING_TURNSTILE_SECRET_KEY'],
  'resource-import-studio': [serviceRole, 'API_GATEWAY_CORS_ALLOW_ORIGINS', localIngressCors],
  'support-case-files': [serviceRole, 'API_GATEWAY_CORS_ALLOW_ORIGINS', localIngressCors],
  'tenant-signup-console-request': ['API_GATEWAY_CORS_ALLOW_ORIGINS', localIngressCors],
  'tenant-signup-intake': [serviceRole, 'TENANT_SIGNUP_CORS_ALLOW_ORIGINS', 'TENANT_SIGNUP_IP_HASH_SALT',
    'TENANT_SIGNUP_TURNSTILE_SECRET_KEY'],
  'tenant-signup-review': [serviceRole, 'API_GATEWAY_CORS_ALLOW_ORIGINS', localIngressCors],
  'tenant-user-invite': [serviceRole, 'API_GATEWAY_CORS_ALLOW_ORIGINS', localIngressCors, 'CONSOLE_V2_ORIGIN', 'CONSOLE_V2_ALLOWED_ORIGINS', 'PORTAL_ORIGIN', 'PORTAL_ALLOWED_ORIGINS'],
  'ui-resource-download': [serviceRole, 'API_GATEWAY_CORS_ALLOW_ORIGINS', localIngressCors, 'UI_RESOURCE_DOWNLOAD_ALLOWED_ORIGINS'],
  'user-password-reset': [serviceRole, 'API_GATEWAY_CORS_ALLOW_ORIGINS', localIngressCors, 'CONSOLE_V2_ORIGIN', 'CONSOLE_V2_ALLOWED_ORIGINS', 'PORTAL_ORIGIN', 'PORTAL_ALLOWED_ORIGINS'],
  'webhook-receiver': ['WEBHOOK_DB_JWT', 'CONSOLE_WEBHOOK_TESTER_ORIGIN', localIngressCors],
};

function reply(status, body, headers = {}) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

function decodePart(value) {
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0));
}

async function bearerClaims(request, signingKey, now) {
  const token = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]{43})$/i.exec(request.headers.get('Authorization') ?? '');
  if (!token || token[0].length > 4096) return null;
  try {
    const [, header, payload, signature] = token;
    if (JSON.parse(new TextDecoder().decode(decodePart(header))).alg !== 'HS256') return null;
    if (!await crypto.subtle.verify('HMAC', signingKey, decodePart(signature), bytes.encode(header + '.' + payload))) {
      return null;
    }
    const claims = JSON.parse(new TextDecoder().decode(decodePart(payload)));
    if (!claims || !Number.isSafeInteger(claims.exp) || claims.exp <= now
      || (claims.nbf !== undefined && (!Number.isSafeInteger(claims.nbf) || claims.nbf > now))) return null;
    return claims;
  } catch {
    return null;
  }
}

function workerEnv(name, env) {
  const persistMetrics = env.EDGE_INVOCATION_METRICS_ENABLED === '1' && workerKeys[name].includes(serviceRole);
  const telemetry = env.OTEL_EXPORTER_OTLP_ENDPOINT || persistMetrics;
  const settings = [...common, ...workerKeys[name], ...(telemetry ? telemetryKeys : [])]
    .map(key => {
      const explicit = env[key];
      const fallback = settingFallbacks[key];
      return [key, fallback && !explicit?.trim() ? env[fallback] : explicit];
    })
    .filter(([, value]) => value !== undefined);
  if (telemetry) settings.push(['EDGE_SERVICE_NAME', name]);
  if (persistMetrics) settings.push(['EDGE_INVOCATION_METRICS_ENABLED', '1']);
  return settings;
}

export async function createDispatcher({ rawRegistry, release, env, start, now = () => Math.floor(Date.now() / 1000) }) {
  const actual = new Uint8Array(await crypto.subtle.digest('SHA-256', rawRegistry));
  const digest = 'sha256:' + Array.from(actual, byte => byte.toString(16).padStart(2, '0')).join('');
  if (!/^[a-f0-9]{40}$/.test(release.commit) || release.commit !== env.MASARX_RELEASE_SHA
    || digest !== release.inventory || digest !== env.MASARX_EDGE_FUNCTIONS_SHA256
    || env.EDGE_ENVIRONMENT !== 'dev' || env.EDGE_REQUIRE_DB_JWT !== '1'
    || env.EDGE_ALLOW_SERVICE_ROLE_FALLBACK !== '0' || !env.JWT_SECRET || env.JWT_SECRET.length < 32) {
    throw new Error('Edge release binding refused');
  }
  const functions = new Map();
  for (const row of JSON.parse(new TextDecoder().decode(rawRegistry)).functions) {
    if (!row.enabled || (row.environments && !row.environments.includes('dev'))) continue;
    if (!Object.hasOwn(workerKeys, row.name) || functions.has(row.name)
      || !['supabase_jwt', 'public_no_jwt'].includes(row.auth_mode)) throw new Error('Edge route inventory refused');
    functions.set(row.name, row.auth_mode);
  }
  if (functions.get('api-caller') !== 'supabase_jwt') throw new Error('API caller binding refused');
  const signingKey = await crypto.subtle.importKey('raw', bytes.encode(env.JWT_SECRET),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const workers = new Map(Array.from(functions.keys(), name => [name, workerEnv(name, env)]));
  const apiCallerConfig = Object.fromEntries(workers.get('api-caller'));

  return async request => {
    const pathname = new URL(request.url).pathname;
    if (pathname === '/_edge_health') return reply(200, { ok: true });
    const route = releasePath.exec(pathname);
    const name = route?.[1];
    if (name === 'release-info' && !route[2]) {
      if (request.method !== 'GET') return reply(405, { error: 'Method not allowed' }, { Allow: 'GET' });
      const claims = await bearerClaims(request, signingKey, now());
      if (!claims) return reply(401, { error: 'Invalid JWT' });
      if (claims.role !== 'edge_api_caller_role' || claims.aud !== 'authenticated'
        || claims.sub !== 'edge-function' || claims.iss !== 'supabase') {
        return reply(403, { error: 'Unauthorized role' });
      }
      if (apiCallerConfig.EDGE_ENVIRONMENT !== 'dev' || guardedEgress.some(key => key in apiCallerConfig)) {
        return reply(503, { error: 'API caller DEV egress is not active' });
      }
      return reply(200, { commit: release.commit, api_caller_egress_mode: 'dev_direct' });
    }
    if (!functions.has(name)) return reply(404, { error: 'Function not found' });
    if (functions.get(name) === 'supabase_jwt' && request.method !== 'OPTIONS'
      && !await bearerClaims(request, signingKey, now())) return reply(401, { error: 'Invalid JWT' });
    try {
      return await start(name, workers.get(name), request);
    } catch {
      return reply(502, { error: 'Function unavailable' });
    }
  };
}
