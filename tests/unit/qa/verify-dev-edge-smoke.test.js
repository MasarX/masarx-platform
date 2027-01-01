const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { parse } = require('yaml');
const { verifySmoke } = require('../../../scripts/qa/verify-dev-edge-smoke.cjs');
const registry = require('../../../config/edge/functions.json');
const { functionsForDeploy } = require('../../../scripts/edge/functions-registry');

const ref = 'a'.repeat(20);
const anonKey = ['header', Buffer.from(JSON.stringify({ role: 'anon', ref })).toString('base64url'), 'signature'].join('.');
const origins = { landing: 'https://landing.example.test', tracking: 'https://tracking.example.test' };

test('a matching status and provider trace fail without the handler response', async () => {
  const probe = jest.fn(async () => new Response(null, {
    status: 401,
    headers: { 'x-deno-execution-id': '00000000-0000-4000-8000-000000000000' },
  }));
  const results = await verifySmoke(ref, anonKey, origins, probe);
  expect(results.find(result => result.name === 'label-renderer')).toEqual({
    name: 'label-renderer', status: 401, durationMs: expect.any(Number), outcome: 'FAIL', reason: 'unexpected-body',
  });
});

test('matches handler JSON and rejects a platform error or a rejected request without retrying', async () => {
  const probe = jest.fn(async url => {
    if (url.endsWith('/label-renderer')) {
      return Response.json({ error: { code: 'authorization_failed' }, extra: 'discard' }, { status: 401 });
    }
    if (url.endsWith('/webhook-receiver')) {
      return Response.json({ error: { code: 'http_401' } }, {
        status: 401, headers: { 'sb-error-code': 'BOOT_ERROR' },
      });
    }
    if (url.endsWith('/api-gateway')) throw new Error('discard');
    if (url.endsWith('/scim')) return Response.json({ scimType: 'invalidToken' }, { status: 401 });
    if (url.endsWith('/api-caller')) return Response.json({ error: { code: 'authorization_failed' } }, { status: 403 });
    return Response.json({ ok: true });
  });
  const results = await verifySmoke(ref, anonKey, origins, probe);
  const enabled = functionsForDeploy(registry.functions, 'dev');
  expect(results.map(result => result.name)).toEqual(enabled.map(entry => entry.name));
  expect(probe).toHaveBeenCalledTimes(enabled.filter(entry => !registry.dev_smoke[entry.name].excluded).length);
  expect(new Set(probe.mock.calls.map(([url]) => url)).size).toBe(probe.mock.calls.length);
  expect(probe).toHaveBeenCalledWith(`https://${ref}.supabase.co/functions/v1/label-renderer`,
    expect.objectContaining({ method: 'POST', headers: { authorization: `Bearer ${anonKey}` }, redirect: 'error' }));
  expect(probe).toHaveBeenCalledWith(`https://${ref}.supabase.co/functions/v1/public-shipment-tracking/lookup`,
    expect.objectContaining({ method: 'POST', headers: { origin: origins.tracking } }));
  expect(results).toEqual(expect.arrayContaining([
    { name: 'label-renderer', status: 401, durationMs: expect.any(Number), outcome: 'PASS' },
    { name: 'scim', status: 401, durationMs: expect.any(Number), outcome: 'PASS' },
    { name: 'outbound-probe-ack', status: 200, durationMs: expect.any(Number), outcome: 'PASS' },
    { name: 'webhook-receiver', status: 401, durationMs: expect.any(Number), outcome: 'FAIL', reason: 'platform-error' },
    { name: 'api-gateway', status: 'unavailable', durationMs: expect.any(Number), outcome: 'FAIL', reason: 'request-failed' },
    { name: 'outbound-wake', outcome: 'EXCLUDED', reason: expect.any(String) },
  ]));
});

test.each([
  ['a wrong status', 'expected-status-401', async () => Response.json({ error: 'private detail' }, { status: 503 })],
  ['another JSON body', 'unexpected-body', async () => Response.json({ error: 'private detail' }, { status: 401 })],
  ['a page instead of JSON', 'unexpected-body', async () => new Response('<html>private detail</html>', { status: 401 })],
  ['no answer in time', 'timeout', async () => { throw new DOMException('private detail', 'TimeoutError'); }],
])('explains %s as %s without printing the response', async (_case, reason, probe) => {
  const results = await verifySmoke(ref, anonKey, origins, probe);
  expect(results.find(result => result.name === 'label-renderer')).toMatchObject({ outcome: 'FAIL', reason });
  expect(JSON.stringify(results)).not.toContain('private detail');
});

test('fails before making any requests if an enabled function lacks a smoke declaration', async () => {
  const probe = jest.fn();
  const functions = [...registry.functions, { name: 'missing-smoke', enabled: true, auth_mode: 'public_no_jwt' }];
  await expect(verifySmoke(ref, anonKey, origins, probe, { ...registry, functions }))
    .rejects.toThrow('missing-smoke: declare a DEV smoke request or exclusion');
  expect(probe).not.toHaveBeenCalled();
});

test('runs the smoke only after successful DEV Edge publication and keeps mismatches fatal', () => {
  const workflow = parse(readFileSync(resolve(__dirname, '../../../.github/workflows/main.yml'), 'utf8'));
  const steps = workflow.jobs.database.steps;
  const smoke = steps.find(step => step.run?.includes('node scripts/qa/verify-dev-edge-smoke.cjs'));
  expect(smoke.if).toBe("env.DEPLOY_ENV == 'dev' && steps.deploy.outcome == 'success'");
  expect(steps.indexOf(smoke)).toBeGreaterThan(steps.findIndex(step => step.id === 'deploy'));
  expect(smoke['continue-on-error']).toBeUndefined();
});
