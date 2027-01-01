const { execFileSync, spawnSync } = require('node:child_process');
const { randomBytes, randomUUID } = require('node:crypto');
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { parse } = require('yaml');
const { buildSecurityHeaders, buildStaticSecurityHeaders } = require('../../../apps/shared/security-headers');
const { dispatcher } = require('../../../config/dev/sweep-roles.json');
const { additionalReadCapabilities } = require('../../../config/dev/console-v2-readout.json');
const { FixtureError } = require('../../../scripts/deploy/dev-synthetic-fixture.cjs');
const { sweepEmail, sweepFixtureKeys } = require('../../../scripts/deploy/dev-journey-accounts.cjs');
const { mainWorkflow: stagingWorkflow, shellLines } = require('./public-ci-workflow.fixture');

const origin = 'https://console.example.test';
const placeholder = 'nonce-placeholder';
let worker;
let jsonRequest;
let verifyDispatcher;
let runDispatcherReadout;
let readDispatcher;
let targetOrigin;
let customDomainFailures;
let checkDomain;
let confirmWorkerDeployment;
let readWranglerDeploymentId;
let checkDispatcherStage;
let verifyServedRoutes;
let assetRouting;
let checkAssetLimits;
let fieldopsPwaFailures;
let env;

beforeAll(async () => {
  ({ default: worker } = await import('../../../tooling/apps/console-v2-worker/index.mjs'));
  ({ jsonRequest, verifyDispatcher, runDispatcherReadout, targetOrigin, customDomainFailures, checkDomain, checkDispatcherStage,
    readDispatcher, verifyServedRoutes, confirmWorkerDeployment, readWranglerDeploymentId,
    assetRouting, checkAssetLimits, fieldopsPwaFailures } =
    await import('../../../scripts/deploy/console-v2-dev.mjs'));
});

beforeEach(() => {
  env = {
    DEV_ORIGIN: origin,
    ASSETS: { fetch: jest.fn() },
    NONCE_PLACEHOLDER: placeholder,
    SUPABASE_URL: 'https://data.example.test',
    TRUSTED_EXTERNAL_DATA_ORIGINS: 'https://images.example.test',
    MAP_TILE_ORIGINS: 'https://tiles.example.test',
    FONT_STYLESHEET_ORIGINS: 'https://styles.example.test',
    FONT_ASSET_ORIGINS: 'https://fonts.example.test',
  };
});

const customDomain = { hostname: 'console.example.test', service: 'console-dev', enabled: true, previews_enabled: false };
const otherDomain = { ...customDomain, hostname: 'other.example.test' };

test('names each failed custom-domain condition without printing the host or Worker name', () => {
  expect(customDomainFailures([customDomain], customDomain.hostname, customDomain.service)).toEqual([]);
  expect(customDomainFailures(null, customDomain.hostname, customDomain.service)).toEqual(['result is not a list']);
  const withoutPreviews = { ...customDomain, service: 'other', enabled: false };
  delete withoutPreviews.previews_enabled;
  expect(customDomainFailures([withoutPreviews], customDomain.hostname, customDomain.service))
    .toEqual(['visible domains=1, matching hostname=1', 'service differs', 'enabled=false', 'previews_enabled=undefined']);
});

test.each([
  ['zero visible domains', [], 'visible domains=0, matching hostname=0'],
  ['one visible domain with a different hostname', [otherDomain], 'visible domains=1, matching hostname=0'],
  ['two matching domains', [customDomain, customDomain], 'visible domains=2, matching hostname=2'],
])('reports the counts for %s', (_, domains, counts) => {
  expect(customDomainFailures(domains, customDomain.hostname, customDomain.service))
    .toEqual([`expected 1 matching domain (${counts})`]);
});

test.each([
  [{ previews_enabled: true }, 'previews_enabled=true'],
  [{ enabled: 'true' }, 'enabled=string'],
])('rejects custom-domain flags %j', (flags, failure) => {
  expect(customDomainFailures([{ ...customDomain, ...flags }], customDomain.hostname, customDomain.service))
    .toEqual(['visible domains=1, matching hostname=1', failure]);
});

test('matches one uppercase hostname among the visible domains', () => {
  const uppercaseDomain = { ...customDomain, hostname: customDomain.hostname.toUpperCase() };
  expect(customDomainFailures([otherDomain, uppercaseDomain], customDomain.hostname, customDomain.service)).toEqual([]);
});

const missingDomainMessage = 'The approved custom domain must route to the DEV Worker with previews disabled. '
  + 'Failed: expected 1 matching domain (visible domains=0, matching hostname=0)';

test('reports account domain count and Worker visibility when the DEV host has no match', async () => {
  const cf = jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([otherDomain]).mockResolvedValueOnce({});
  await expect(checkDomain(cf, customDomain.hostname, customDomain.service))
    .rejects.toThrow(new Error(`${missingDomainMessage}, account domains=1, worker visible=yes.`));
  expect(cf.mock.calls.map(([path]) => path)).toEqual([
    `/domains?service=${customDomain.service}`, '/domains', `/scripts/${customDomain.service}/settings`,
  ]);
});

test('reports unavailable diagnostics with only their HTTP status', async () => {
  const cf = jest.fn().mockResolvedValueOnce([])
    .mockRejectedValueOnce(Object.assign(new Error(otherDomain.hostname), { status: 403 }))
    .mockRejectedValueOnce(Object.assign(new Error(customDomain.service), { status: 401 }));
  await expect(checkDomain(cf, customDomain.hostname, customDomain.service)).rejects.toThrow(new Error(
    `${missingDomainMessage}, account domains=unavailable (HTTP 403), worker visible=unavailable (HTTP 401).`,
  ));
});

test.each([{ status: 404 }, { hasCloudflareError: true }])('reports an invisible Worker for %j', async failure => {
  const cf = jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([])
    .mockRejectedValueOnce(Object.assign(new Error(customDomain.service), failure));
  await expect(checkDomain(cf, customDomain.hostname, customDomain.service))
    .rejects.toThrow(new Error(`${missingDomainMessage}, account domains=0, worker visible=no.`));
});

test('pins the provider subdomain and preview URLs off in the Wrangler config', () => {
  const deployScript = readFileSync(resolve(__dirname, '../../../scripts/deploy/console-v2-dev.mjs'), 'utf8');
  expect(deployScript).toMatch(/^[ \t]+workers_dev: false,\r?\n[ \t]+preview_urls: false,$/m);
});

test.each([
  ['CLOUDFLARE_API_TOKEN', undefined],
  ['CLOUDFLARE_API_TOKEN', ''],
  ['CLOUDFLARE_API_TOKEN', ' \t'],
  ['CLOUDFLARE_ACCOUNT_ID', undefined],
  ['CLOUDFLARE_ACCOUNT_ID', ''],
  ['CLOUDFLARE_ACCOUNT_ID', ' \t'],
])('refuses Console V2 deployment when %s is %j', (key, value) => {
  const credentials = {
    CLOUDFLARE_API_TOKEN: randomBytes(32).toString('base64url'),
    CLOUDFLARE_ACCOUNT_ID: randomBytes(16).toString('hex'),
    GH_TOKEN: randomBytes(32).toString('base64url'),
  };
  const deployEnv = {
    ...credentials,
    DEPLOY_ENV: 'dev',
    GITHUB_REF: 'refs/heads/main',
    CONSOLE_V2_DEV_ORIGIN: origin,
    CORS_ALLOW_ORIGIN: origin,
  };
  if (value === undefined) delete deployEnv[key];
  else deployEnv[key] = value;

  const script = resolve(__dirname, '../../../scripts/deploy/console-v2-dev.mjs');
  const result = spawnSync(process.execPath, [script, 'deploy'], { env: deployEnv, encoding: 'utf8' });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  const output = result.stdout + result.stderr;
  expect(Object.values(credentials).some(credential => output.includes(credential))).toBe(false);
  expect(result.stdout).toBe('');
  expect(result.stderr.trimEnd()).toBe('Console V2 requires the approved deployment ref, account and deploy credentials.');
});

test('checks the subdomain without diagnostics when the custom domain matches', async () => {
  const cf = jest.fn().mockResolvedValueOnce([customDomain]).mockResolvedValueOnce({
    enabled: false,
    previews_enabled: false,
  });
  await expect(checkDomain(cf, customDomain.hostname, customDomain.service)).resolves.toBeUndefined();
  expect(cf.mock.calls.map(([path]) => path)).toEqual([
    `/domains?service=${customDomain.service}`, `/scripts/${customDomain.service}/subdomain`,
  ]);
});

test.each([
  { enabled: true, previews_enabled: false },
  { enabled: false, previews_enabled: true },
  { enabled: false },
  { enabled: 'false', previews_enabled: false },
])('rejects a provider subdomain readback unless both flags are boolean false (%j)', async flags => {
  const cf = jest.fn().mockResolvedValueOnce([customDomain]).mockResolvedValueOnce(flags);
  await expect(checkDomain(cf, customDomain.hostname, customDomain.service))
    .rejects.toThrow('Worker provider subdomain and preview URLs before deploying.');
});

const deploymentId = '10000000-0000-4000-8000-000000000001';
const versionId = '10000000-0000-4000-8000-000000000002';
const workerScript = '/scripts/fixture-console';
const buildTag = 'a'.repeat(40) + '-19-1';
const buildDigest = 'b'.repeat(64);
const rollout = { id: deploymentId, versions: [{ version_id: versionId, percentage: 100 }] };
const deployedVersion = { id: versionId, annotations: { 'workers/tag': buildTag, 'workers/message': buildDigest } };

const workerName = 'fixture-console';
const wranglerReceipt = { type: 'version-deploy', version: 1, worker_name: workerName, deployment_id: deploymentId };

test.each([
  ['valid receipt', [{ type: 'wrangler-session' }, wranglerReceipt], null],
  ['missing receipt file', null, 'receipt could not be read'],
  ['no version-deploy entry', [{ ...wranglerReceipt, type: 'deploy' }], 'for the configured Worker'],
  ['wrong schema version', [{ ...wranglerReceipt, version: 2 }], 'for the configured Worker'],
  ['wrong Worker name', [{ ...wranglerReceipt, worker_name: 'different-worker' }], 'for the configured Worker'],
  ['missing deployment ID', [{ ...wranglerReceipt, deployment_id: undefined }], 'valid Console V2 deployment ID'],
  ['invalid deployment ID', [{ ...wranglerReceipt, deployment_id: 'invalid' }], 'valid Console V2 deployment ID'],
  ['conflicting receipts', [wranglerReceipt, { ...wranglerReceipt, deployment_id: versionId }], 'for the configured Worker'],
])('reads Wrangler deployment evidence: %s', (_case, records, failure) => {
  const directory = mkdtempSync(join(tmpdir(), 'console-v2-deploy-'));
  const output = join(directory, 'deploy.ndjson');
  try {
    if (records) writeFileSync(output, records.map(record => JSON.stringify(record)).join('\n') + '\n');
    const read = () => readWranglerDeploymentId(output, workerName);
    if (failure) expect(read).toThrow(failure);
    else expect(read()).toBe(deploymentId);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('rejects a provider deployment ID that differs from the Wrangler receipt', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'console-v2-deploy-'));
  try {
    const output = join(directory, 'deploy.ndjson');
    writeFileSync(output, JSON.stringify(wranglerReceipt) + '\n');
    const id = readWranglerDeploymentId(output, workerName);
    const cf = jest.fn().mockResolvedValueOnce({ ...rollout, id: versionId });
    await expect(confirmWorkerDeployment(cf, workerScript, id, buildTag, buildDigest)).rejects.toThrow('100% traffic');
    expect(cf).toHaveBeenCalledTimes(1);
    expect(cf.mock.calls[0][0]).toBe(workerScript + '/deployments/' + deploymentId);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('confirms the exact Worker deployment instead of depending on list order', async () => {
  const cf = jest.fn()
    .mockResolvedValueOnce(rollout)
    .mockResolvedValueOnce(deployedVersion);
  await expect(confirmWorkerDeployment(cf, workerScript, deploymentId, buildTag, buildDigest))
    .resolves.toBe(versionId);
  expect(cf.mock.calls.map(([path]) => path)).toEqual([
    workerScript + '/deployments/' + deploymentId, workerScript + '/versions/' + versionId,
  ]);
});

test.each([
  [{ ...rollout, versions: [{ version_id: versionId, percentage: 50 }] }, deployedVersion, '100% traffic'],
  [{ ...rollout, versions: [...rollout.versions, { version_id: deploymentId, percentage: 0 }] },
    deployedVersion, '100% traffic'],
  [{ ...rollout, versions: { 0: rollout.versions[0], length: 1 } }, deployedVersion, '100% traffic'],
  [rollout, { ...deployedVersion, id: deploymentId }, 'checkout and asset digest'],
  [rollout, { ...deployedVersion, annotations: { ...deployedVersion.annotations, 'workers/tag': 'previous' } },
    'checkout and asset digest'],
  [rollout, { ...deployedVersion, annotations: { ...deployedVersion.annotations, 'workers/message': 'different' } },
    'checkout and asset digest'],
])('rejects mismatched Worker deployment evidence (case %#)', async (deployment, version, message) => {
  const cf = jest.fn().mockResolvedValueOnce(deployment).mockResolvedValueOnce(version);
  await expect(confirmWorkerDeployment(cf, workerScript, deploymentId, buildTag, buildDigest)).rejects.toThrow(message);
});

test('rejects an invalid Worker deployment ID before calling the provider', async () => {
  const cf = jest.fn();
  await expect(confirmWorkerDeployment(cf, workerScript, 'invalid', buildTag, buildDigest))
    .rejects.toThrow('valid Console V2 deployment ID');
  expect(cf).not.toHaveBeenCalled();
});

test('rejects requests from a different origin before fetching assets', async () => {
  const response = await worker.fetch(new Request('https://other.example.test/'), env);
  expect(response.status).toBe(404);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  for (const { key, value } of buildStaticSecurityHeaders()) {
    expect(response.headers.get(key)).toBe(value);
  }
  expect(env.ASSETS.fetch).not.toHaveBeenCalled();
});

test('advertises the allowed methods without fetching assets for other methods', async () => {
  const response = await worker.fetch(new Request(origin, { method: 'POST' }), env);
  expect(response.status).toBe(405);
  expect(response.headers.get('Allow')).toBe('GET, HEAD');
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  for (const { key, value } of buildStaticSecurityHeaders()) {
    expect(response.headers.get(key)).toBe(value);
  }
  expect(env.ASSETS.fetch).not.toHaveBeenCalled();
});

test('falls back to the index for a missing document and forwards HEAD', async () => {
  const index = new Response(null, { headers: { 'Content-Type': 'application/octet-stream' } });
  env.ASSETS.fetch.mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValueOnce(index);
  const response = await worker.fetch(new Request(`${origin}/shipments`, {
    method: 'HEAD',
    headers: { Accept: 'text/html' },
  }), env);

  expect(response).toBe(index);
  expect(env.ASSETS.fetch.mock.calls.map(([request]) => [new URL(request.url).pathname, request.method]))
    .toEqual([['/shipments', 'HEAD'], ['/index.html', 'HEAD']]);
});

test.each(['/assets/missing.js', '/__deploy/missing.json'])('preserves the 404 for %s', async (path) => {
  const missing = new Response(null, { status: 404 });
  env.ASSETS.fetch.mockResolvedValueOnce(missing);
  const response = await worker.fetch(new Request(`${origin}${path}`, {
    headers: { Accept: 'text/html' },
  }), env);

  expect(response).toBe(missing);
  expect(env.ASSETS.fetch).toHaveBeenCalledTimes(1);
});

test('returns non-HTML assets unchanged', async () => {
  const asset = new Response('{"ok":true}', { headers: { 'Content-Type': 'application/json' } });
  env.ASSETS.fetch.mockResolvedValueOnce(asset);
  expect(await worker.fetch(new Request(`${origin}/__deploy/marker.json`), env)).toBe(asset);
  expect(await asset.json()).toEqual({ ok: true });
});

test('redirects the exact FieldOps path, including its query, without a static asset request', async () => {
  const response = await worker.fetch(new Request(`${origin}/fieldops?check=1`, { method: 'HEAD' }),
    { ...env, FIELDOPS_BASE_PATH: '/fieldops' });
  expect(response.status).toBe(307);
  expect(response.headers.get('location')).toBe('/fieldops/?check=1');
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  for (const { key, value } of buildStaticSecurityHeaders()) {
    expect(response.headers.get(key)).toBe(value);
  }
  expect(env.ASSETS.fetch).not.toHaveBeenCalled();
});

test.each([['/fieldops/', 'GET'], ['/fieldops/index.html', 'HEAD']])(
  'serves the FieldOps index at %s with %s and scoped headers', async (path, method) => {
    env.ASSETS.fetch.mockResolvedValueOnce(new Response(method === 'GET' ? '<html></html>' : null, { headers: {
      'Content-Type': 'text/html', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    } }));
    const response = await worker.fetch(new Request(`${origin}${path}`, { method }),
      { ...env, FIELDOPS_BASE_PATH: '/fieldops' });
    expect(env.ASSETS.fetch).toHaveBeenCalledTimes(1);
    const [request] = env.ASSETS.fetch.mock.calls[0];
    expect([new URL(request.url).pathname, request.method]).toEqual(['/fieldops/index.html', method]);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(method === 'GET' ? '<html></html>' : '');
    expect(response.headers.get('content-type')).toBe('text/html');
    expect(response.headers.get('permissions-policy')).toBe('camera=(self), microphone=(), geolocation=(self)');
    expect(response.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
    const csp = response.headers.get('content-security-policy');
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("worker-src 'self'");
    expect(csp).toContain('wss://data.example.test');
    expect(csp).not.toMatch(/nonce-|strict-dynamic|unsafe-eval|script-src[^;]*unsafe-inline/);
    expect(response.headers.has('service-worker-allowed')).toBe(false);
  },
);

test.each([
  ['/fieldops/_expo/static/missing.js', '/fieldops/_expo/static/missing.js', 404],
  ['/fieldops-other', '/index.html', 200],
])('keeps the FieldOps boundary exact for %s', async (path, lastAsset, status) => {
  env.ASSETS.fetch.mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response('console'));
  const response = await worker.fetch(new Request(`${origin}${path}`, { headers: { Accept: 'text/html' } }),
    { ...env, FIELDOPS_BASE_PATH: '/fieldops' });
  expect(response.status).toBe(status);
  expect(env.ASSETS.fetch.mock.calls.map(([request]) => new URL(request.url).pathname))
    .toEqual(path === lastAsset ? [path] : [path, lastAsset]);
});

test('scopes asset-first routing and replaces the inherited header values only for FieldOps', () => {
  const consoleRouting = assetRouting();
  const fieldops = assetRouting('/fieldops', { supabaseUrl: 'https://data.example.test' });
  const mapWorker = require('../../../packages/ui/map-worker-asset.json');
  expect(fieldops.runWorkerFirst).toEqual([...consoleRouting.runWorkerFirst, '!/fieldops/_expo/static/*',
    '!/fieldops/assets/*', ...[mapWorker.filename, ...mapWorker.companions].map(file => `!/fieldops/${file}`)]);
  expect(fieldops.headers.startsWith(consoleRouting.headers)).toBe(true);
  expect(fieldops.headers).toContain('/fieldops/*\n  ! Permissions-Policy\n  ! Cache-Control\n');
  expect(fieldops.headers).toContain('\n  Permissions-Policy: camera=(self), microphone=(), geolocation=(self)\n');
});

test('checks the combined asset count and per-file size at the plan limit', () => {
  const limits = { maxFiles: 2, maxFileBytes: 10 };
  expect(() => checkAssetLimits([10, 1], limits)).not.toThrow();
  expect(() => checkAssetLimits([1, 1, 1], limits)).toThrow('asset file count');
  expect(() => checkAssetLimits([11], limits)).toThrow('larger than the free-tier file limit');
});

const entryPath = '/assets/index-current.js';
const entryBytes = Buffer.from('export const version = 2;');

function servedDocument(nonce, path = entryPath) {
  return new Response(`<meta property="csp-nonce" nonce="${nonce}"><script src="${path}" nonce="${nonce}"></script>`, {
    headers: {
      ...Object.fromEntries(buildStaticSecurityHeaders().map(({ key, value }) => [key, value])),
      'Content-Type': 'text/html',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': `script-src 'nonce-${nonce}'; frame-ancestors 'none'`,
    },
  });
}

test('waits for the exact checkout when an older Worker cannot serve the new entry path', async () => {
  let documents = 0;
  const fetch = jest.spyOn(global, 'fetch').mockImplementation(async url => url.pathname === entryPath
    ? new Response(entryBytes) : servedDocument(`nonce${++documents}`));
  fetch.mockResolvedValueOnce(servedDocument('initial')).mockResolvedValueOnce(new Response(null, { status: 404 }));
  const wait = jest.fn();
  try {
    await expect(verifyServedRoutes(origin, entryPath, entryBytes, wait)).resolves.toBeUndefined();
    expect(wait.mock.calls).toEqual([[5000]]);
    expect(fetch.mock.calls.map(([url]) => url.pathname + url.search)).toEqual([
      '/', entryPath, '/', entryPath, '/auth/callback?code=synthetic', entryPath, '/operate/shipments', entryPath,
    ]);
  } finally {
    fetch.mockRestore();
  }
});

test('fails after the readiness budget when HTML still references an older entry', async () => {
  const fetch = jest.spyOn(global, 'fetch').mockImplementation(async () =>
    servedDocument('nonce', '/assets/index-previous.js'));
  const wait = jest.fn();
  try {
    await expect(verifyServedRoutes(origin, entryPath, entryBytes, wait))
      .rejects.toThrow('Console V2 HTML did not reference the exact checkout entry script.');
    expect(wait.mock.calls).toEqual([[5000], [15000]]);
    expect(fetch.mock.calls.map(([url]) => url.pathname)).toEqual(['/', '/', '/']);
  } finally {
    fetch.mockRestore();
  }
});

test('fails immediately when the exact entry path serves different bytes', async () => {
  const fetch = jest.spyOn(global, 'fetch').mockResolvedValueOnce(servedDocument('nonce'))
    .mockResolvedValueOnce(new Response('unexpected bytes'));
  const wait = jest.fn();
  try {
    await expect(verifyServedRoutes(origin, entryPath, entryBytes, wait))
      .rejects.toThrow('The served entry script differs from the exact checkout build.');
    expect(wait).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});

test('names the Console entry probe when the response body times out', async () => {
  const entry = new Response();
  const timeout = new DOMException('https://private.example.test', 'AbortError');
  jest.spyOn(entry, 'arrayBuffer').mockRejectedValueOnce(timeout);
  const fetch = jest.spyOn(global, 'fetch').mockResolvedValueOnce(servedDocument('nonce')).mockResolvedValueOnce(entry);
  try {
    await expect(verifyServedRoutes(origin, entryPath, entryBytes, jest.fn()))
      .rejects.toThrow(new Error('Console V2 entry script for / failed. The probe timed out.'));
  } finally {
    fetch.mockRestore();
  }
});

test('names the exact Console document and HTTP status without logging response data', async () => {
  const fetch = jest.spyOn(global, 'fetch').mockResolvedValueOnce(new Response('private response body', { status: 503 }));
  try {
    await expect(verifyServedRoutes(origin, entryPath, entryBytes, jest.fn()))
      .rejects.toThrow(new Error('Console V2 HTML at / failed. Expected HTTP 200, received HTTP 503.'));
  } finally {
    fetch.mockRestore();
  }
});

test('reports the PWA process deadline and an unrelated process signal distinctly', () => {
  expect(fieldopsPwaFailures({ status: null, signal: 'SIGTERM', error: { code: 'ETIMEDOUT' } }))
    .toEqual(['FieldOps PWA runner timed out after 90 seconds.']);
  expect(fieldopsPwaFailures({ status: null, signal: 'SIGTERM' }))
    .toEqual(['FieldOps PWA runner was stopped by SIGTERM.']);
});

test('logs only known PWA checks and their failure types from the JSON report', () => {
  const spec = (title, status, message) => ({ title, tests: [{ results: [{ status, errors: [{ message }] }] }] });
  const stdout = JSON.stringify({ suites: [{ specs: [
    spec('FieldOps web shell is installable and fits a mobile viewport', 'failed', 'unexpected manifest'),
    spec('FieldOps public shell can reload offline without caching API responses', 'failed', 'Timeout: 15000ms'),
    spec('https://private.example.test', 'failed', 'private error'),
  ] }] });
  expect(fieldopsPwaFailures({ status: 1, stdout })).toEqual([
    'FieldOps web shell is installable and fits a mobile viewport failed.',
    'FieldOps public shell can reload offline without caching API responses timed out.',
  ]);
  expect(fieldopsPwaFailures({ status: 1, stdout: 'private configuration error' }))
    .toEqual(['FieldOps PWA runner failed before reporting a smoke check.']);
});

test('rewrites HTML metadata and replaces only placeholder nonces on each response', async () => {
  const assetHeaders = {
    'Content-Type': 'text/html',
    'Cache-Control': 'public, max-age=3600',
    ETag: '"asset"',
    'Last-Modified': 'Mon, 01 Jan 2024 00:00:00 GMT',
    'Content-Length': '18',
  };
  env.ASSETS.fetch.mockImplementation(async () => new Response('<!doctype html>', { headers: assetHeaders }));

  const on = jest.fn();
  const rewritten = [];
  const original = global.HTMLRewriter;
  global.HTMLRewriter = class {
    on(selector, handler) {
      on(selector, handler);
      this.handler = handler;
      return this;
    }

    transform(response) {
      const match = { getAttribute: () => placeholder, setAttribute: jest.fn() };
      const other = { getAttribute: () => 'other-nonce', setAttribute: jest.fn() };
      this.handler.element(match);
      this.handler.element(other);
      rewritten.push({ match, other });
      return response;
    }
  };
  try {
    const request = new Request(origin);
    const responses = [await worker.fetch(request, env), await worker.fetch(request, env)];
    expect(on).toHaveBeenCalledTimes(2);
    const nonces = responses.map((response, index) => {
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      for (const header of ['ETag', 'Last-Modified', 'Content-Length']) {
        expect(response.headers.has(header)).toBe(false);
      }
      expect(on).toHaveBeenNthCalledWith(index + 1, '[nonce]', { element: expect.any(Function) });
      const { match, other } = rewritten[index];
      const nonce = /'nonce-([^']+)'/.exec(response.headers.get('Content-Security-Policy'))?.[1];
      expect(nonce).toMatch(/^[A-Za-z0-9+/]{24}$/);
      expect(match.setAttribute).toHaveBeenCalledTimes(1);
      expect(match.setAttribute).toHaveBeenCalledWith('nonce', nonce);
      expect(other.setAttribute).not.toHaveBeenCalled();
      for (const { key, value } of buildSecurityHeaders({
        nonce,
        nodeEnv: 'production',
        supabaseUrl: env.SUPABASE_URL,
        trustedExternalDataOrigins: env.TRUSTED_EXTERNAL_DATA_ORIGINS,
        mapTileOrigins: env.MAP_TILE_ORIGINS,
        fontStylesheetOrigins: env.FONT_STYLESHEET_ORIGINS,
        fontAssetOrigins: env.FONT_ASSET_ORIGINS,
        sameOriginWorkers: true,
      })) {
        expect(response.headers.get(key)).toBe(value);
      }
      return nonce;
    });
    expect(nonces[0]).not.toBe(nonces[1]);
  } finally {
    if (original === undefined) delete global.HTMLRewriter;
    else global.HTMLRewriter = original;
  }
});

test.each([
  ['timeout', { name: 'TimeoutError' }, undefined],
  ['HTTP 403', { status: 403 }, undefined],
  ['check failed', { status: '403' }, undefined],
  ['HTTP 401', {}, () => 401],
])('reports the readout stage and %s without forwarding error details', async (reason, details, readStatus) => {
  const privateError = Object.assign(new Error('private origin and request data'), details);
  const check = jest.fn().mockRejectedValue(privateError);

  await expect(checkDispatcherStage(() => 'dispatcher check', check, readStatus)).rejects.toMatchObject({
    message: `The DEV dispatcher did not render a shipment from the live API. Stage: dispatcher check (${reason}).`,
    exitCode: 1,
  });
});

test.each([
  ['HTTP 403', { status: 403 }],
  ['timeout', { name: 'TimeoutError' }],
  ['check failed', { message: 'DEV_DISPATCHER_UNVERIFIED' }],
])('keeps the documented identity code with the readout stage and %s', async (reason, details) => {
  const check = jest.fn().mockRejectedValue(Object.assign(new Error('private origin and request data'), details));

  await expect(checkDispatcherStage('password sign-in request', check, undefined, 'DEV_DISPATCHER_UNVERIFIED')).rejects.toMatchObject({
    message: `The DEV dispatcher did not render a shipment from the live API. Stage: password sign-in request (DEV_DISPATCHER_UNVERIFIED, ${reason}).`,
    exitCode: 1,
  });
});

test('submits the dispatcher login when the sign-in guard appears after document load', async () => {
  jest.doMock('@playwright/test', () => ({
    expect: () => ({ toBeVisible: jest.fn().mockResolvedValue(undefined) }),
  }));
  const { gotoSurface } = require('../../../apps/console-v2/tests/e2e/fixtures');
  const previousLiveMode = process.env.E2E_CONSOLE_LIVE;
  process.env.E2E_CONSOLE_LIVE = '1';
  let signedOut = false;
  const openLogin = jest.fn();
  const signInRequired = { isVisible: () => signedOut, getByRole: () => ({ click: openLogin }) };
  const ready = {
    or: jest.fn().mockReturnThis(),
    first: jest.fn().mockReturnThis(),
    waitFor: jest.fn(async () => {
      signedOut = ready.or.mock.calls.some(([locator]) => locator === signInRequired);
    }),
  };
  const submit = jest.fn();
  const fill = jest.fn();
  const hidden = { isVisible: () => false };
  const page = {
    goto: jest.fn(),
    locator: () => ({ ...hidden, or: () => ready }),
    getByTestId: () => hidden,
    getByRole: (role, { name }) => {
      if (role === 'button') return { click: submit };
      return name === 'Sign in required' ? signInRequired : hidden;
    },
    getByLabel: () => ({ fill }),
    waitForSelector: jest.fn(),
    waitForLoadState: jest.fn(),
    waitForTimeout: jest.fn(),
  };
  const credentials = { email: 'fixture@example.invalid', password: 'synthetic' };

  try {
    await gotoSurface(page, '/operate/shipments', credentials);
    expect(openLogin).toHaveBeenCalledTimes(1);
    expect(fill.mock.calls).toEqual([[credentials.email], [credentials.password]]);
    expect(submit).toHaveBeenCalledTimes(1);
  } finally {
    if (previousLiveMode === undefined) delete process.env.E2E_CONSOLE_LIVE;
    else process.env.E2E_CONSOLE_LIVE = previousLiveMode;
    jest.dontMock('@playwright/test');
  }
});

const sweepSession = {
  access_token: 'synthetic-session',
  user: { role: 'authenticated', app_metadata: { dev_design_sweep: 'dispatcher' } },
};
const dispatcherPolicy = {
  allowed: true,
  scope_type: dispatcher.scope,
  scope_id: 'fixture-tenant',
  role_keys: ['dispatcher'],
  granted_capabilities: [...dispatcher.required, ...additionalReadCapabilities],
};

test('accepts a synthetic dispatcher with only the configured read permissions', async () => {
  const readPolicy = jest.fn().mockResolvedValue({ ok: true, eval: dispatcherPolicy });
  await expect(verifyDispatcher(sweepSession, readPolicy, dispatcherPolicy.scope_id)).resolves.toBeUndefined();
  expect(readPolicy).toHaveBeenCalledWith(sweepSession.access_token);
});

test.each([
  ['another role', { role_keys: ['finance_viewer'] }],
  ['an additional role', { role_keys: ['dispatcher', 'finance_viewer'] }],
  ['a missing role claim', { role_keys: undefined }],
  ['a wider scope', { scope_type: 'global' }],
  ['a wider permission', { granted_capabilities: [...dispatcherPolicy.granted_capabilities, 'shipments.update'] }],
  ['missing shell metadata access', { granted_capabilities: dispatcher.required.filter(key => key !== 'console_metadata.read') }],
])('rejects a dispatcher session with %s', async (_label, overrides) => {
  const readPolicy = jest.fn().mockResolvedValue({ ok: true, eval: { ...dispatcherPolicy, ...overrides } });
  await expect(verifyDispatcher(sweepSession, readPolicy, dispatcherPolicy.scope_id)).rejects.toThrow('DEV_DISPATCHER_UNVERIFIED');
});

test.each([undefined, 'finance_viewer'])('rejects a session with sweep marker %s before reading policy', async marker => {
  const session = { ...sweepSession, user: { ...sweepSession.user, app_metadata: { dev_design_sweep: marker } } };
  const readPolicy = jest.fn();
  await expect(verifyDispatcher(session, readPolicy, dispatcherPolicy.scope_id)).rejects.toThrow('DEV_DISPATCHER_UNVERIFIED');
  expect(readPolicy).not.toHaveBeenCalled();
});

test.each([429, 500, 503])('retries a network failure and HTTP %i with increasing delays and a fresh timeout', async status => {
  const networkError = new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
  const fetch = jest.spyOn(global, 'fetch').mockRejectedValueOnce(networkError)
    .mockResolvedValueOnce(new Response(null, { status })).mockResolvedValueOnce(Response.json({ ok: true }));
  const wait = jest.fn();
  try {
    await expect(jsonRequest(origin, {}, 'Readback', wait)).resolves.toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(wait.mock.calls).toEqual([[5000], [15000]]);
    expect(new Set(fetch.mock.calls.map(([, options]) => options.signal)).size).toBe(3);
  } finally {
    fetch.mockRestore();
  }
});

test.each([[503, 3], [403, 1]])('stops after HTTP %i returns %i time(s)', async (status, attempts) => {
  const fetch = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response(null, { status }));
  const wait = jest.fn();
  try {
    await expect(jsonRequest(origin, {}, 'Readback', wait)).rejects.toThrow(`Readback failed with HTTP ${status}.`);
    expect(fetch).toHaveBeenCalledTimes(attempts);
    expect(wait).toHaveBeenCalledTimes(attempts - 1);
  } finally {
    fetch.mockRestore();
  }
});

test('rejects a dispatcher session outside its fixture tenant', async () => {
  const readPolicy = jest.fn().mockResolvedValue({ ok: true, eval: { ...dispatcherPolicy, scope_id: 'another-tenant' } });
  await expect(verifyDispatcher(sweepSession, readPolicy, 'fixture-tenant')).rejects.toThrow('DEV_DISPATCHER_UNVERIFIED');
});

const projectRef = 'a'.repeat(20);
const readoutEnv = {
  GITHUB_ACTIONS: 'true',
  GITHUB_REPOSITORY: 'MasarX/masarx-platform',
  GITHUB_EVENT_NAME: 'push',
  GITHUB_REF: 'refs/heads/main',
  GITHUB_WORKFLOW_REF: 'MasarX/masarx-platform/.github/workflows/main.yml@refs/heads/main',
  GITHUB_SHA: 'b'.repeat(40),
  RUNNER_ENVIRONMENT: 'github-hosted',
  DEPLOY_ENV: 'dev',
  SUPABASE_PROJECT_REF: projectRef,
  VITE_SUPABASE_URL: `https://${projectRef}.supabase.co`,
  VITE_SUPABASE_ANON_KEY: randomUUID(),
};

function sweepReadout() {
  const password = randomBytes(32).toString('base64url');
  const { suffix, organizationId, shipmentKey } = sweepFixtureKeys(projectRef);
  return {
    env: { ...readoutEnv, DEV_SWEEP_DISPATCHER_PASSWORD: password },
    expected: {
      organizationId,
      tracking: shipmentKey.toUpperCase(),
      projectUrl: readoutEnv.VITE_SUPABASE_URL,
      credentials: { email: sweepEmail('dispatcher', suffix), password },
    },
  };
}

function dispatcherSession(email, tokenSubject) {
  const id = randomUUID();
  const claims = { sub: tokenSubject ?? id, role: 'authenticated' };
  return {
    user: { id, email, role: 'authenticated', app_metadata: { dev_design_sweep: 'dispatcher' } },
    access_token: ['synthetic', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'synthetic'].join('.'),
    refresh_token: randomUUID(),
  };
}

test('consecutive DEV readouts use the same sweep account and shipment without starting the fixture writer', async () => {
  const { env, expected } = sweepReadout();
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  const runFixture = jest.fn();
  const readShipment = jest.fn(async ({ signIn }) => {
    const session = dispatcherSession(expected.credentials.email);
    await expect(signIn(async () => session)).resolves.toBe(session);
  });

  try {
    await runDispatcherReadout(env, readShipment, runFixture);
    await runDispatcherReadout(env, readShipment, runFixture);
    expect(runFixture).not.toHaveBeenCalled();
    expect(readShipment.mock.calls).toEqual(Array.from({ length: 2 }, () =>
      [expect.objectContaining({ ...expected, signIn: expect.any(Function) })]));
    expect(log).toHaveBeenCalledWith(`::add-mask::${expected.credentials.password}`);
  } finally {
    log.mockRestore();
  }
});

test.each(['wrong email', 'wrong token subject'])('the DEV readout rejects a session with %s', async mismatch => {
  const { env, expected } = sweepReadout();
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  const runFixture = jest.fn();
  const email = mismatch === 'wrong email' ? 'other@example.invalid' : expected.credentials.email;
  const subject = mismatch === 'wrong token subject' ? randomUUID() : undefined;
  const readShipment = ({ signIn }) => signIn(async () => dispatcherSession(email, subject));

  try {
    await expect(runDispatcherReadout(env, readShipment, runFixture)).rejects.toMatchObject({
      code: 'DEV_DISPATCHER_UNVERIFIED',
    });
    expect(runFixture).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});

test('missing sweep credentials fail closed before browser use or fixture writes', async () => {
  const runFixture = jest.fn();
  const readShipment = jest.fn();

  await expect(runDispatcherReadout(readoutEnv, readShipment, runFixture)).rejects.toThrow(dispatcherCredentialDiagnostic);
  expect(runFixture).not.toHaveBeenCalled();
  expect(readShipment).not.toHaveBeenCalled();
});

test('the staging readout seeds only the configured dispatcher in the shared fixture', async () => {
  const fixture = { organizationId: 'fixture-tenant', email: 'fixture@example.invalid', tag: 'fixture-tag' };
  const readShipment = jest.fn();
  const db = { query: jest.fn().mockResolvedValueOnce({ rows: [{ settings_id: 'fixture-policy' }] }) };
  const runFixture = jest.fn(async (_, options, use) => {
    expect(options.appMetadata).toEqual({ dev_design_sweep: 'dispatcher' });
    expect(options.marker).toBe('stg_console_v2_probe');
    await options.seedUser(db, fixture, 'fixture-user');
    await use(fixture);
    return { cleanupErrors: [], cleaned: true };
  });

  await expect(runDispatcherReadout(stagingReadoutEnv, readShipment, runFixture)).resolves.toBeUndefined();
  const [policySql, [organizationId, policyPatch, role]] = db.query.mock.calls[0];
  expect(policySql).toContain('upsert_settings_value_v1');
  expect(organizationId).toBe(fixture.organizationId);
  expect(role).toBe('dispatcher');
  expect(JSON.parse(policyPatch)).toEqual([{ key: role, capability_keys: dispatcherPolicy.granted_capabilities }]);
  expect(db.query).toHaveBeenCalledTimes(2);
  expect(db.query).toHaveBeenNthCalledWith(2, expect.stringContaining('INSERT INTO public.users'),
    ['fixture-user', fixture.organizationId, fixture.email, fixture.tag, role, dispatcher.scope]);
  expect(readShipment).toHaveBeenCalledWith(fixture);
});

test('the runtime fixture can only start on an eligible deployment', async () => {
  const runFixture = jest.fn();
  const readShipment = jest.fn();
  await expect(runDispatcherReadout({ ...readoutEnv, GITHUB_EVENT_NAME: 'pull_request' }, readShipment, runFixture))
    .rejects.toThrow('DEV_DISPATCHER_UNVERIFIED');
  await expect(runDispatcherReadout({ ...readoutEnv, VITE_SUPABASE_URL: origin }, readShipment, runFixture))
    .rejects.toThrow('DEV_DISPATCHER_UNVERIFIED');
  await expect(runDispatcherReadout({ ...readoutEnv, GITHUB_REF: 'refs/heads/feature' }, readShipment, runFixture))
    .rejects.toThrow('DEV_DISPATCHER_UNVERIFIED');
  expect(runFixture).not.toHaveBeenCalled();
  expect(readShipment).not.toHaveBeenCalled();
});

test('reports the readout preconditions stage before starting the fixture', async () => {
  const runFixture = jest.fn();

  await expect(runDispatcherReadout({ ...readoutEnv, GITHUB_EVENT_NAME: 'pull_request' }, jest.fn(), runFixture))
    .rejects.toMatchObject({
      message: 'The DEV dispatcher did not render a shipment from the live API. Stage: readout preconditions (DEV_DISPATCHER_UNVERIFIED, check failed).',
      exitCode: 1,
    });
  expect(runFixture).not.toHaveBeenCalled();
});

test.each([
  ['configuration', 'fixture configuration', true],
  ['credentials', 'fixture credentials', true],
  ['database', 'fixture database', false],
  ['databaseClose', 'fixture database close', true],
  ['authCreate', 'fixture auth user creation', false],
  ['fixture', 'fixture seeding', false],
  ['signIn', 'fixture sign-in', false],
])('reports the %s failure at the %s stage', async (key, stage, rejects) => {
  const runFixture = jest.fn(async (_, { exit }) => {
    const error = new FixtureError(exit[key]);
    if (rejects) throw error;
    return { error, cleanupErrors: [], cleaned: true };
  });

  await expect(runDispatcherReadout(stagingReadoutEnv, jest.fn(), runFixture)).rejects.toMatchObject({
    message: `The DEV dispatcher did not render a shipment from the live API. Stage: ${stage} (DEV_DISPATCHER_UNVERIFIED, check failed).`,
    exitCode: 1,
  });
});

test('reports a fixture receipt failure without including a synthetic URL or email', async () => {
  const privateDetails = `https://${randomUUID()}.example.test ${randomUUID()}@example.invalid`;
  const error = Object.assign(new FixtureError(privateDetails), { message: privateDetails });
  const runFixture = jest.fn().mockResolvedValue({ error, cleanupErrors: [], cleaned: false });

  await expect(runDispatcherReadout(stagingReadoutEnv, jest.fn(), runFixture)).rejects.toMatchObject({
    message: 'The DEV dispatcher did not render a shipment from the live API. Stage: fixture receipt (DEV_DISPATCHER_UNVERIFIED, check failed).',
    exitCode: 1,
  });
});

test('readout cleanup failure overrides readout success with a fixed job exit code', async () => {
  const runFixture = jest.fn().mockResolvedValue({ cleanupErrors: ['failure'], cleaned: false });
  await expect(runDispatcherReadout(stagingReadoutEnv, jest.fn(), runFixture))
    .rejects.toMatchObject({ message: 'DEV_DISPATCHER_CLEANUP_FAILED', exitCode: 22 });
});

test('the main-branch DEV workflow scopes deploy and readout secrets to their steps', () => {
  const { on, env: workflowEnv, jobs } = parse(readFileSync(resolve(__dirname, '../../../.github/workflows/main.yml'), 'utf8'));
  const job = jobs['console-v2'];
  const [guard] = job.steps;
  const checkout = job.steps.find(step => step.uses?.startsWith('actions/checkout@'));
  const build = job.steps.find(step => step.name === 'Materialize the verified immutable release surface');
  const deploy = job.steps.find(step => step.id === 'deploy');
  const readout = job.steps.find(step => step.run === 'node scripts/deploy/console-v2-dev.mjs readout');
  expect(on).not.toHaveProperty('pull_request');
  expect(job.if).toContain("needs.admit.outputs.lane == 'train'");
  expect(job.environment).toBe('dev');
  expect(job.env).not.toHaveProperty('CLOUDFLARE_ACCOUNT_ID');
  expect(job.env).not.toHaveProperty('CLOUDFLARE_API_TOKEN');
  expect(job.env.CLOUDFLARE_WORKER_CONSOLE_V2).toBe('${{ vars.CLOUDFLARE_WORKER_CONSOLE_V2 }}');
  expect(guard.name).toBe('Guard Console V2 DEV configuration');
  expect(guard.if).toBeUndefined();
  expect(guard['continue-on-error']).toBeUndefined();
  expect(guard.run).not.toContain('secrets.');
  expect(job.steps.indexOf(guard)).toBeLessThan(job.steps.indexOf(checkout));
  expect(job.steps.indexOf(guard)).toBeLessThan(job.steps.indexOf(build));
  expect(build.run).toContain('release-build.cjs materialize');
  expect(JSON.stringify(job)).not.toContain('console-v2-dev.mjs build');
  expect(guard.env).toEqual({
    CONFIGURED: "${{ vars.CLOUDFLARE_WORKER_CONSOLE_V2 != '' && vars.CONSOLE_V2_DEV_ORIGIN != '' && "
      + "vars.SUPABASE_PROJECT_REF != '' && secrets.CLOUDFLARE_CONSOLE_V2_API_TOKEN != '' && "
      + "secrets.CLOUDFLARE_CONSOLE_V2_ACCOUNT_ID != '' }}",
  });
  const otherSteps = job.steps.filter(step => step !== guard && step !== deploy);
  for (const scope of [workflowEnv, job.env, ...otherSteps]) {
    expect(JSON.stringify(scope)).not.toMatch(/CLOUDFLARE_(?:CONSOLE_V2_)?(?:API_TOKEN|ACCOUNT_ID)/);
  }
  expect(deploy.env.CLOUDFLARE_ACCOUNT_ID).toBe('${{ secrets.CLOUDFLARE_CONSOLE_V2_ACCOUNT_ID }}');
  expect(deploy.env.CLOUDFLARE_API_TOKEN).toBe('${{ secrets.CLOUDFLARE_CONSOLE_V2_API_TOKEN }}');
  expect(JSON.stringify(job)).not.toContain('vars.CLOUDFLARE_ACCOUNT_ID');
  expect(job.env).not.toHaveProperty('SUPABASE_ACCESS_TOKEN');
  expect(job.env).not.toHaveProperty('SUPABASE_DB_PASSWORD');
  const selectCredential = job.steps.find(step => step.id === 'dispatcher-credential');
  expect(job.steps.indexOf(selectCredential)).toBe(job.steps.indexOf(readout) - 1);
  expect(selectCredential).toMatchObject({
    if: readout.if,
    env: {
      DEV_SWEEP_JOURNEY_PASSWORDS: '${{ secrets.DEV_SWEEP_JOURNEY_PASSWORDS }}',
      SUPABASE_PROJECT_REF: '${{ vars.SUPABASE_PROJECT_REF }}',
    },
    run: 'node scripts/deploy/dev-journey-accounts.cjs',
  });
  expect(readout.env).toEqual({
    E2E_CONSOLE_LIVE: '1',
    DEV_SWEEP_DISPATCHER_PASSWORD: '${{ steps.dispatcher-credential.outputs.password }}',
    SUPABASE_PROJECT_REF: '${{ vars.SUPABASE_PROJECT_REF }}',
  });
  const cleanup = job.steps.find(step => step.run === 'node scripts/deploy/console-v2-dev.mjs cleanup-dev-fixtures');
  expect(cleanup.env).toEqual({
    DEV_FIXTURE_TIMEOUT_MINUTES: job['timeout-minutes'],
    SUPABASE_ACCESS_TOKEN: '${{ secrets.SUPABASE_ACCESS_TOKEN }}',
    SUPABASE_DB_PASSWORD: '${{ secrets.SUPABASE_DB_PASSWORD }}',
    SUPABASE_PROJECT_REF: '${{ vars.SUPABASE_PROJECT_REF }}',
  });
  expect(job.steps.indexOf(cleanup)).toBeLessThan(job.steps.indexOf(deploy));
  expect(JSON.stringify({ ...job, steps: job.steps.filter(step => step !== cleanup) }))
    .not.toMatch(/secrets\.SUPABASE_(?:ACCESS_TOKEN|DB_PASSWORD)/);
  expect(job.steps.filter(step => step !== selectCredential).every(step =>
    !JSON.stringify(step).includes('secrets.DEV_SWEEP_JOURNEY_PASSWORDS'))).toBe(true);
});

test.each([
  ['true', 0, ''],
  ['false', 1, '::error::Console V2 deployment requires the main ref, the required DEV variables, '
    + 'and both Cloudflare deployment secrets (CLOUDFLARE_CONSOLE_V2_API_TOKEN and CLOUDFLARE_CONSOLE_V2_ACCOUNT_ID).'],
])('the DEV Console V2 pre-build guard exits with CONFIGURED=%s', (configured, status, message) => {
  const [guard] = stagingWorkflow.jobs['console-v2'].steps;
  const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', guard.run], {
    env: { CONFIGURED: configured, DEPLOY_ENV: 'dev', GITHUB_REF: 'refs/heads/main' },
    encoding: 'utf8',
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(status);
  expect(result.stdout.trimEnd()).toBe(message);
  expect(result.stderr).toBe('');
});

test('the immutable Console build is produced once and deploy jobs only materialize it', () => {
  const { jobs } = parse(readFileSync(resolve(__dirname, '../../../.github/workflows/main.yml'), 'utf8'));
  const bundle = jobs['build-bundle'];
  const bundleBuild = bundle.steps.find(step => step.run?.includes('build_vercel console'));
  expect(bundleBuild.run).toContain('build_vercel portal');
  expect(bundleBuild.run).toContain('node scripts/deploy/console-v2-dev.mjs build');
  for (const id of ['console', 'portal', 'console-v2-stg']) {
    const job = jobs[id];
    expect(job.steps.some(step => step.name === 'Materialize the verified immutable release surface')).toBe(true);
    expect(job.steps.some(step => step.run?.includes('vercel build'))).toBe(false);
  }
});

const dispatcherCredentialDiagnostic =
  'The DEV dispatcher did not render a shipment from the live API. Stage: sweep dispatcher credentials (DEV_DISPATCHER_UNVERIFIED, check failed).';

test.each([
  'all five valid', 'unrelated role missing', 'unrelated role malformed',
  'dispatcher missing', 'dispatcher malformed', 'dispatcher password shared', 'malformed JSON',
])('dispatcher selection and full sweep validate their own inputs when %s', scenario => {
  const dir = mkdtempSync(resolve(tmpdir(), 'dispatcher-credential-'));
  const outputPath = resolve(dir, 'selector-output');
  const fullSweepOutput = resolve(dir, 'sweep-output');
  const passwords = Object.fromEntries(
    ['dispatcher', 'finance_viewer', 'sender_user', 'sender_user_other', 'sender_user_empty']
      .map(key => [key, randomBytes(32).toString('base64url')]),
  );
  if (scenario === 'unrelated role missing') delete passwords.finance_viewer;
  if (scenario === 'unrelated role malformed') passwords.sender_user = {};
  if (scenario === 'dispatcher missing') delete passwords.dispatcher;
  if (scenario === 'dispatcher malformed') passwords.dispatcher = {};
  if (scenario === 'dispatcher password shared') passwords.finance_viewer = passwords.dispatcher;

  const runStep = (command, output) => {
    const [node, ...args] = command.split(' ');
    expect(node).toBe('node');
    return spawnSync(process.execPath, args, {
      cwd: resolve(__dirname, '../../..'),
      env: { ...process.env, ...readoutEnv, RUNNER_TEMP: dir, GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: resolve(dir, 'summary'), DEV_WEB_ORIGINS: '',
        DEV_SWEEP_JOURNEY_PASSWORDS: scenario === 'malformed JSON' ? '{' : JSON.stringify(passwords) },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  };

  try {
    const { jobs } = stagingWorkflow;
    const selection = runStep(jobs['console-v2'].steps.find(step => step.id === 'dispatcher-credential').run, outputPath);
    const fullSweep = runStep(jobs['signed-in-journeys'].steps.find(step => step.id === 'journeys').run, fullSweepOutput);
    expect(selection.error).toBeUndefined();
    expect(fullSweep.error).toBeUndefined();
    if (['all five valid', 'unrelated role missing', 'unrelated role malformed'].includes(scenario)) {
      expect(selection.status).toBe(0);
      expect(selection.stderr).toBe('');
      expect(selection.stdout.trimEnd() === '::add-mask::' + passwords.dispatcher).toBe(true);
      expect(readFileSync(outputPath, 'utf8') === 'password=' + passwords.dispatcher + '\n').toBe(true);
    } else {
      expect(selection.status).toBe(1);
      expect(selection.stdout).toBe('');
      expect(selection.stderr.trimEnd()).toBe(dispatcherCredentialDiagnostic);
      expect(existsSync(outputPath)).toBe(false);
    }

    // Leave the web origins empty so the real entry point cannot reach any deployment.
    expect(fullSweep.status).toBe(1);
    expect(fullSweep.stderr.startsWith('DEV signed-in journeys ')).toBe(true);
    expect(existsSync(fullSweepOutput)).toBe(false);
    const expectedMasks = scenario === 'all five valid'
      ? Object.values(passwords).map(password => '::add-mask::' + password) : [];
    expect(fullSweep.stdout.trimEnd().split('\n').filter(Boolean).sort().join('\n') === expectedMasks.sort().join('\n')).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const stagingReadoutEnv = {
  ...readoutEnv,
  DEPLOY_ENV: 'stg',
  DEPLOY_TARGET_ENV: 'stg',
  GITHUB_EVENT_NAME: 'push',
  GITHUB_REF: 'refs/heads/main',
  STG_RELEASE_REF_PATTERN: stagingWorkflow.jobs['console-v2-stg'].env.STG_RELEASE_REF_PATTERN,
};

test('the immutable Console V2 build requires its own HTTPS runtime marker and matching allowlist', () => {
  const { env: inputs, run } = stagingWorkflow.jobs['build-bundle'].steps.find(step => step.id === 'bundle');
  const command = shellLines(run).find(line => line.endsWith('node scripts/deploy/console-v2-dev.mjs build'));
  const build = { ...inputs, DEPLOY_ENV: command.match(/\bDEPLOY_ENV=(\w+)/)[1] };
  const marker = 'https://console-v2-build.runtime.invalid';
  expect(build.DEPLOY_ENV).toBe('build');
  expect(targetOrigin(build)).toBe(marker);
  expect(build.CORS_ALLOW_ORIGIN).toBe(marker);
  expect(build).not.toHaveProperty('CONSOLE_V2_DEV_ORIGIN');
  expect(command).not.toMatch(/\b(?:CONSOLE_V2_\w+_ORIGIN|CORS_ALLOW_ORIGIN)=/);

  const devOnly = { ...build, CONSOLE_V2_BUILD_ORIGIN: undefined, CONSOLE_V2_DEV_ORIGIN: marker };
  expect(() => targetOrigin(devOnly)).toThrow('Set CONSOLE_V2_BUILD_ORIGIN');
  const insecure = { ...build, CONSOLE_V2_BUILD_ORIGIN: 'http://localhost', CORS_ALLOW_ORIGIN: 'http://localhost' };
  expect(() => targetOrigin(insecure)).toThrow('verified HTTPS origin');
  expect(() => targetOrigin({ ...build, CORS_ALLOW_ORIGIN: origin })).toThrow('allowlist');
});

test('staging uses only the configured staging Console V2 origin and allowlist', () => {
  const staging = {
    DEPLOY_ENV: 'stg',
    CONSOLE_V2_DEV_ORIGIN: origin,
    CORS_ALLOW_ORIGIN: origin,
  };
  const stagingOrigin = 'https://staging-console.example.test';
  expect(() => targetOrigin(staging)).toThrow('CONSOLE_V2_STG_ORIGIN');
  expect(() => targetOrigin({ ...staging, CONSOLE_V2_STG_ORIGIN: stagingOrigin })).toThrow('allowlist');
  expect(targetOrigin({ ...staging, CONSOLE_V2_STG_ORIGIN: stagingOrigin, CORS_ALLOW_ORIGIN: stagingOrigin }))
    .toBe(stagingOrigin);
});

test('production never falls back to the DEV Console V2 origin', () => {
  const production = { DEPLOY_ENV: 'prod', CONSOLE_V2_DEV_ORIGIN: origin, CORS_ALLOW_ORIGIN: origin };
  expect(() => targetOrigin(production)).toThrow('Set CONSOLE_V2_PROD_ORIGIN');
  expect(targetOrigin({ ...production, CONSOLE_V2_PROD_ORIGIN: origin })).toBe(origin);
  expect(() => targetOrigin({ ...production, DEPLOY_ENV: 'production' })).toThrow('DEPLOY_ENV must be dev, stg or prod');
});

test('staging runs the same live read with a staging-scoped synthetic dispatcher', async () => {
  const runFixture = jest.fn().mockResolvedValue({ cleanupErrors: [], cleaned: true });
  const readShipment = jest.fn();
  await expect(runDispatcherReadout(stagingReadoutEnv, readShipment, runFixture)).resolves.toBeUndefined();
  expect(runFixture).toHaveBeenCalledWith(stagingReadoutEnv, expect.objectContaining({
    allowStaging: true,
    marker: 'stg_console_v2_probe',
    appMetadata: { dev_design_sweep: 'dispatcher' },
  }), readShipment);
});

test.each([
  { DEPLOY_TARGET_ENV: '' },
  { DEPLOY_TARGET_ENV: 'dev' },
  { GITHUB_REF: 'refs/tags/v1.2.3' },
  { GITHUB_REF: 'refs/tags/v1.2.3-rc.01' },
  { GITHUB_EVENT_NAME: 'pull_request' },
])('a staging readout with mismatched binding never starts the fixture (%j)', async overrides => {
  const runFixture = jest.fn();
  await expect(runDispatcherReadout({ ...stagingReadoutEnv, ...overrides }, jest.fn(), runFixture))
    .rejects.toThrow('DEV_DISPATCHER_UNVERIFIED');
  expect(runFixture).not.toHaveBeenCalled();
});

test('the staging job runs the verified DEV publishing and readout steps with staging environment bindings', () => {
  const { jobs } = stagingWorkflow;
  const stage = jobs['console-v2-stg'];
  expect(stage.environment).toBe('stg');
  expect(stage.needs).toEqual(['admit', 'stg-admit', 'stg-database']);
  expect(stage.if).toContain("needs.admit.outputs.lane == 'train'");
  expect(stage.if).toContain("needs.stg-database.outputs.edge_deployed == 'true'");
  expect(stage.steps[0].run).toBe(jobs.database.steps[0].run);
  expect(stage.env.DEPLOY_TARGET_ENV).toBe(jobs.database.env.DEPLOY_TARGET_ENV);
  expect(stage.env.CONSOLE_V2_STG_ORIGIN).toBe('${{ vars.CONSOLE_V2_STG_ORIGIN }}');
  expect(stage.env.CLOUDFLARE_WORKER_CONSOLE_V2).toBe('${{ vars.CLOUDFLARE_WORKER_CONSOLE_V2 }}');
  const materialize = stage.steps.find(step => step.name === 'Materialize the verified immutable Console V2 staging build');
  expect(materialize.env.NEXT_PUBLIC_UI_MAP_TILE_ORIGINS).toBe('${{ vars.NEXT_PUBLIC_UI_MAP_TILE_ORIGINS }}');
  expect(materialize.env.NEXT_PUBLIC_UI_TRUSTED_EXTERNAL_DATA_ORIGINS).toBe('${{ vars.NEXT_PUBLIC_UI_TRUSTED_EXTERNAL_DATA_ORIGINS }}');
  expect(stage.env).not.toHaveProperty('CONSOLE_V2_DEV_ORIGIN');
  const devCleanupCommand = 'node scripts/deploy/console-v2-dev.mjs cleanup-dev-fixtures';
  expect(stage.steps.some(step => step.name === 'Download the immutable Console V2 staging build outputs')).toBe(true);
  expect(stage.steps.some(step => step.name === 'Materialize the verified immutable Console V2 staging build')).toBe(true);
  expect(stage.steps.some(step => step.run === 'node scripts/deploy/console-v2-dev.mjs build')).toBe(false);
  expect(stage.steps.some(step => step.run === devCleanupCommand)).toBe(false);
  expect(JSON.stringify(stage)).not.toMatch(/DEV_SWEEP_(?:JOURNEY_PASSWORDS|DISPATCHER_PASSWORD)/);
  const readout = stage.steps.at(-1);
  expect(readout.run).toBe(jobs['console-v2'].steps.at(-1).run);
  expect(readout.if).toBe(jobs['console-v2'].steps.at(-1).if);
  expect(readout.env).toEqual({
    E2E_CONSOLE_LIVE: '1',
    EXPECTED_SHA: '${{ inputs.expected_sha }}',
    SUPABASE_ACCESS_TOKEN: '${{ secrets.SUPABASE_ACCESS_TOKEN }}',
    SUPABASE_DB_PASSWORD: '${{ secrets.SUPABASE_DB_PASSWORD }}',
    SUPABASE_PROJECT_REF: '${{ vars.SUPABASE_PROJECT_REF }}',
  });
  expect(jobs['stg-summary'].needs).toContain('console-v2-stg');
});

test('loads the dispatcher fixture graph with native Node ESM', () => {
  const script = `
    import { gotoSurface, waitForLiveResourceList, waitForLiveRpc }
      from './apps/console-v2/tests/e2e/fixtures.ts';
  `;
  expect(() => execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: resolve(__dirname, '../../..'),
  })).not.toThrow();
});

test.each([false, true])('reports pending dispatcher sign-in on timeout with password URL seen=%s', async (passwordUrlSeen) => {
  const browserWaitsStarted = Promise.withResolvers();
  const route = jest.fn();
  const browser = { newPage: async () => ({ route }), close: jest.fn() };
  jest.resetModules();
  jest.unstable_mockModule('@playwright/test', () => ({ chromium: { launch: async () => browser } }));
  jest.unstable_mockModule('../../../apps/console-v2/tests/e2e/fixtures.ts', () => ({
    waitForLiveRpc: jest.fn(),
    waitForLiveResourceList: jest.fn(),
    gotoSurface: () => {
      if (passwordUrlSeen) {
        const [[matchesPasswordUrl]] = route.mock.calls;
        expect(matchesPasswordUrl(new URL('/auth/v1/token?grant_type=password', origin))).toBe(true);
      }
      browserWaitsStarted.resolve();
    },
  }));
  jest.useFakeTimers();
  try {
    const failure = expect(readDispatcher(origin, { projectUrl: readoutEnv.VITE_SUPABASE_URL })).rejects.toMatchObject({
      message: `The DEV dispatcher did not render a shipment from the live API. Stage: dispatcher sign-in wait with password sign-in request pending, password URL seen=${passwordUrlSeen}, password POST intercepted=false (DEV_DISPATCHER_UNVERIFIED, timeout).`,
      exitCode: 1,
    });
    await Promise.race([browserWaitsStarted.promise, failure]);
    await jest.advanceTimersByTimeAsync(30_000);
    await failure;
    expect(browser.close).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});

test.each(['success', 'wrong page', 'wrong origin', 'wrong identity', 'failed during grant', 'failed read', 'failed list', 'failed logout'])
('enforces the dispatcher browser boundary and session cleanup on %s', async scenario => {
  const { env, expected } = sweepReadout();
  const { credentials, organizationId } = expected;
  const authOrigin = scenario === 'wrong origin' ? origin : expected.projectUrl;
  const authUrl = new URL('/auth/v1/token?grant_type=password', authOrigin);
  const session = dispatcherSession(scenario === 'wrong identity' ? 'different@example.invalid' : credentials.email);
  const grantStarted = Promise.withResolvers();
  const finishGrant = Promise.withResolvers();
  const inFlightFailure = scenario === 'failed during grant';
  const providerResponse = Response.json(session);
  const mainFrame = {};
  let formCredentials;
  const route = {
    request: () => ({ url: () => authUrl.href, method: () => 'POST', frame: () => mainFrame,
      postDataJSON: () => formCredentials }),
    fetch: jest.fn(),
    abort: jest.fn().mockResolvedValue(undefined),
    fulfill: jest.fn().mockResolvedValue(undefined),
    continue: jest.fn().mockResolvedValue(undefined),
  };
  const page = {
    route: jest.fn(),
    url: () => scenario === 'wrong page' ? authUrl.origin : origin,
    mainFrame: () => mainFrame,
    waitForURL: jest.fn(),
    locator: () => ({ getByText: () => ({ waitFor: async () => {
      if (scenario === 'failed read') throw new Error('untrusted locator error');
    } }) }),
  };
  const browser = { newPage: jest.fn().mockResolvedValue(page), close: jest.fn().mockResolvedValue(undefined) };
  const launch = jest.fn().mockResolvedValue(browser);
  const failedListResponse = Promise.withResolvers();
  jest.resetModules();
  jest.unstable_mockModule('@playwright/test', () => ({ chromium: { launch } }));
  jest.unstable_mockModule('../../../apps/console-v2/tests/e2e/fixtures.ts', () => ({
    waitForLiveRpc: jest.fn(),
    waitForLiveResourceList: scenario === 'failed list'
      ? jest.fn(() => failedListResponse.promise)
      : jest.fn().mockResolvedValue({ ok: () => true, status: () => 200 }),
    gotoSurface: async (_page, _path, submitted, beforeSignIn) => {
      beforeSignIn();
      expect(submitted.email).toBe(credentials.email);
      expect(submitted.password).not.toBe(credentials.password);
      formCredentials = submitted;
      const [[matches, handler]] = page.route.mock.calls;
      expect(matches(authUrl)).toBe(true);
      const handling = handler(route);
      if (inFlightFailure) {
        await grantStarted.promise;
        throw new Error('untrusted navigation error');
      }
      await handling;
      if (scenario === 'failed list') failedListResponse.resolve({ ok: () => false, status: () => 504 });
    },
  }));
  jest.replaceProperty(process, 'env', { ...process.env, ...env, CI_EXPECTED_SHA: env.GITHUB_SHA, GITHUB_RUN_ID: '1', GITHUB_RUN_ATTEMPT: '1',
    DEV_SWEEP_JOURNEY_PASSWORDS: randomUUID() });
  const consoleLog = jest.spyOn(console, 'log').mockImplementation(() => {});
  const operations = [];
  jest.spyOn(global, 'fetch').mockImplementation(async (url, options) => {
    const target = new URL(url);
    operations.push(target.pathname);
    if (target.pathname === '/auth/v1/token') {
      expect(target.origin).toBe(expected.projectUrl);
      expect(target.searchParams.get('grant_type')).toBe('password');
      expect(options).toMatchObject({ method: 'POST', redirect: 'manual',
        headers: expect.objectContaining({ apikey: env.VITE_SUPABASE_ANON_KEY }),
      });
      expect(JSON.parse(options.body)).toEqual(credentials);
      grantStarted.resolve();
      return inFlightFailure ? finishGrant.promise : providerResponse;
    }
    if (target.pathname === '/auth/v1/logout') {
      expect(target.origin).toBe(expected.projectUrl);
      expect(target.searchParams.get('scope')).toBe('local');
      expect(options).toMatchObject({
        method: 'POST', redirect: 'manual',
        headers: expect.objectContaining({ authorization: 'Bearer ' + session.access_token }),
      });
      expect(browser.close).toHaveBeenCalledTimes(1);
      return new Response(null, { status: scenario === 'failed logout' ? 500 : 204 });
    }
    if (target.pathname === '/rest/v1/rpc/user_capability_eval_v2') {
      return Response.json({ ok: true, eval: { ...dispatcherPolicy, scope_id: organizationId } });
    }
    return new Response(env.GITHUB_SHA + '\n', { headers: { 'content-type': 'text/plain' } });
  });
  try {
    const { runDispatcherReadout, readDispatcher } = await import('../../../scripts/deploy/console-v2-dev.mjs');
    const read = runDispatcherReadout(env, fixture => readDispatcher(origin, fixture), jest.fn());
    if (inFlightFailure) {
      await grantStarted.promise;
      await new Promise(setImmediate);
      expect(browser.close).not.toHaveBeenCalled();
      finishGrant.resolve(providerResponse);
    }
    if (scenario === 'success') await expect(read).resolves.toBeUndefined();
    else await expect(read).rejects.toThrow({
      'wrong page': 'Stage: Console navigation and sign-in UI with password sign-in request pending, password URL seen=false, password POST intercepted=false (check failed).',
      'wrong origin': 'Stage: password sign-in request (DEV_DISPATCHER_UNVERIFIED, check failed).',
      'wrong identity': 'Stage: password sign-in request (DEV_DISPATCHER_UNVERIFIED, check failed).',
      'failed during grant': 'Stage: Console navigation and sign-in UI with password sign-in request pending, password URL seen=true, password POST intercepted=true (check failed).',
      'failed read': 'Stage: shipment tracking row (check failed).',
      'failed list': 'Stage: shipments resource list (DEV_DISPATCHER_UNVERIFIED, HTTP 504).',
      'failed logout': 'Stage: end dispatcher session (DEV_DISPATCHER_UNVERIFIED, check failed).',
    }[scenario]);
    if (scenario === 'failed list') {
      expect(consoleLog).toHaveBeenCalledWith(expect.stringMatching(/^DEV_DISPATCHER_SHIPMENTS_LIST status=504 duration_ms=\d+$/));
    }
    const rejected = ['wrong origin', 'wrong identity', 'failed during grant'].includes(scenario);
    const granted = !['wrong page', 'wrong origin'].includes(scenario);
    const verified = granted && !rejected;
    expect(route.abort).toHaveBeenCalledTimes(rejected ? 1 : 0);
    expect(route.fulfill).toHaveBeenCalledTimes(verified ? 1 : 0);
    if (verified) expect(route.fulfill).toHaveBeenCalledWith({
      status: 200, json: session, headers: { 'access-control-allow-origin': origin },
    });
    expect(route.continue).not.toHaveBeenCalled();
    expect(route.fetch).not.toHaveBeenCalled();
    expect(operations.filter(path => path === '/auth/v1/token')).toHaveLength(granted ? 1 : 0);
    expect(operations.filter(path => path === '/auth/v1/logout')).toHaveLength(granted ? 1 : 0);
    expect(operations.filter(path => path === '/rest/v1/rpc/user_capability_eval_v2')).toHaveLength(verified ? 1 : 0);
    expect(launch.mock.calls[0][0].env).not.toHaveProperty('DEV_SWEEP_JOURNEY_PASSWORDS');
    expect(launch.mock.calls[0][0].env).not.toHaveProperty('DEV_SWEEP_DISPATCHER_PASSWORD');
    expect(browser.newPage).toHaveBeenCalledWith({ baseURL: origin, serviceWorkers: 'block' });
  } finally {
    jest.restoreAllMocks();
  }
});
