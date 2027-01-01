const { randomBytes, randomUUID } = require('node:crypto');
const { createEdgeDbJwt } = require('../../../scripts/ops/workspace/edge-db-jwt');

const base = 'https://isolated.example.test';
const caller = (role = 'edge_api_caller_role', ttlSec = 600) =>
  createEdgeDbJwt({ secret: randomBytes(32), role, nowSec: 2_000_000_000, ttlSec });
const jwt = caller();
const serviceKey = randomBytes(32).toString('hex');
const job = { id: randomUUID(), status: 'processing', datasets: ['users'], tenant_ids: [randomUUID()] };
const key = id => `platform-exports/${id}/export.json`;
const bucket = '/storage/v1/object/platform-exports';
const rpc = name => `/rest/v1/rpc/platform_export_${name}_v1`;
const request = token => new Request(base, {
  method: 'POST', headers: token ? { authorization: 'Bearer ' + token } : {},
  body: JSON.stringify({ job_id: randomUUID(), datasets: ['addresses'], tenant_ids: [randomUUID()] }),
});
let createExportWorker;
let createOutboundWakeHandler;

beforeAll(async () => {
  ({ createExportWorker } = await import('../../../supabase/functions/platform-export-worker/worker.mjs'));
  ({ createOutboundWakeHandler } = await import('../../../supabase/functions/outbound-wake/relay.mjs'));
});
beforeEach(() => jest.spyOn(Date, 'now').mockReturnValue(2_000_000_000_000));
afterEach(() => jest.restoreAllMocks());

function setup(replies = {}, callerJwt = jwt) {
  const paths = [];
  const fetchImpl = jest.fn(async (url, init) => {
    const path = url.slice(base.length);
    paths.push(path);
    if (replies[path]) return replies[path](init);
    if (path === rpc('dispatch')) return Response.json({ job });
    if (path === rpc('reserve')) return Response.json(true);
    if (path === rpc('read_page')) return Response.json({
      rows: [{ id: randomUUID(), organization_id: job.tenant_ids[0] }], next: null, tenant_id: job.tenant_ids[0], dataset: 'users',
    });
    if (path === rpc('fail')) return Response.json({ id: job.id, status: 'failed' });
    if (path === rpc('publish')) return Response.json({ id: job.id, status: 'ready' });
    if (init.method === 'DELETE') return Response.json({ message: 'Successfully deleted' });
    if (path === bucket + '/' + key(job.id)) return Response.json({});
    throw new Error('unexpected call');
  });
  const handler = createExportWorker({ supabaseUrl: base, serviceKey, callerJwt, fetchImpl });
  const calls = path => fetchImpl.mock.calls.filter(([url]) => url === base + path).map(([, init]) => init);
  return { handler, fetchImpl, paths, calls };
}

test('the export worker is an unpublished, JWT-protected internal POST route', () => {
  const registry = require('../../../config/edge/functions.json');
  expect(registry.functions.find(entry => entry.name === 'platform-export-worker')).toMatchObject({
    surface: 'internal', auth_mode: 'supabase_jwt',
    route: {
      path: '/functions/v1/platform-export-worker', methods: ['POST'], version: 'v1',
      auth: 'supabase_jwt', published: false, deprecated: false, sunset: null,
    },
  });
});

test('scheduled relay reaches the authenticated worker with an empty outbound queue, never on inline signals', async () => {
  const worker = setup({ [rpc('dispatch')]: () => Response.json({}) });
  const tasks = [];
  const routes = [];
  const handler = createOutboundWakeHandler({
    supabaseUrl: base, dbJwt: jwt, anonKey: randomUUID(), sweepExports: true, waitUntil: task => tasks.push(task),
    fetchImpl: async (url, init) => {
      routes.push(url);
      if (url.endsWith('/platform-export-worker')) return worker.handler(new Request(url, init));
      return Response.json(false);
    },
  });
  handler(new Request(base + '?inline=1', { method: 'POST' }));
  await Promise.all(tasks);
  expect(worker.paths).toEqual([]);
  handler(request(caller('authenticated')));
  handler(request());
  await Promise.all(tasks);
  expect(routes.filter(url => url.endsWith('/platform-export-worker'))).toEqual([base + '/functions/v1/platform-export-worker']);
  expect(worker.paths).toEqual([rpc('dispatch')]);
  expect(worker.calls(rpc('dispatch'))[0].body).toBe('{}');
});

test.each([
  ['missing', null, jwt], ['wrong signature', caller(), jwt], ['unconfigured', jwt, ''],
  ...[caller('authenticated'), caller('edge_api_caller_role', -1)].map(token => ['invalid claims', token, token]),
])('denies %s before accessing any service', async (_case, token, expected) => {
  const { handler, paths } = setup({}, expected);
  expect((await handler(request(token))).status).toBe(403);
  expect(paths).toEqual([]);
});

test.each([
  ['refused claim', () => Response.json({ code: '22023', message: 'export_job_not_claimable' }, { status: 400 })],
  ['lost claim reply', () => { throw new Error('lost response'); }],
  ['unclaimed job', () => Response.json({ job: { ...job, status: 'queued' } })],
  ['blocked bucket with claim', () => Response.json({ job, bucket_blocked: true })],
  ['contradictory cleanup', () => Response.json({ job, cleanup: [job.id] })],
])('%s cannot fail a job or remove another worker’s upload', async (_case, dispatch) => {
  const { handler, paths } = setup({ [rpc('dispatch')]: dispatch });
  const response = await handler(request(jwt));
  expect(response.status).toBe(502);
  expect((await response.json()).error.code).toBe('export_dispatch_failed');
  expect(paths).toEqual([rpc('dispatch')]);
});

test('uses only claimed scopes, preserves numeric precision, follows the cursor and completes exactly once', async () => {
  const tenants = [job.tenant_ids[0], randomUUID()];
  const datasets = ['users', 'clients'];
  const rows = Array.from({ length: 200 }, () => randomUUID()).sort().map(id => ({ id, organization_id: tenants[0] }));
  const last = rows.at(-1).id;
  const { handler, paths, calls, fetchImpl } = setup({
    [rpc('dispatch')]: () => Response.json({ job: { ...job, datasets, tenant_ids: tenants, reason: 'omit-me' } }),
    [rpc('read_page')]: ({ body }) => {
      const { p_dataset: dataset, p_organization_id: tenant_id, p_after } = JSON.parse(body);
      const first = dataset === 'users' && tenant_id === tenants[0] && !p_after;
      const page = { dataset, tenant_id, rows: first ? rows : [], next: first ? last : null };
      return new Response(JSON.stringify(page).replace('{"id":', '{"amount":9007199254740993,"id":'));
    },
  });
  const response = await handler(request(jwt));
  expect(response.status).toBe(204);
  expect(await response.text()).toBe('');
  expect(paths).toEqual([rpc('dispatch'), ...Array(5).fill(rpc('read_page')), rpc('reserve'), bucket + '/' + key(job.id), rpc('publish')]);
  expect(JSON.parse(calls(rpc('reserve'))[0].body)).toEqual({ p_job_id: job.id });
  const args = calls(rpc('read_page')).map(init => JSON.parse(init.body));
  expect(args.map(a => [a.p_organization_id, a.p_dataset, a.p_after])).toEqual([
    [tenants[0], 'users', null], [tenants[0], 'users', last], [tenants[0], 'clients', null],
    [tenants[1], 'users', null], [tenants[1], 'clients', null],
  ]);
  expect(args.every(a => a.p_limit === 200 && a.p_job_id === job.id)).toBe(true);
  for (const [, init] of fetchImpl.mock.calls) {
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.headers.authorization === 'Bearer ' + serviceKey).toBe(true);
  }
  const [upload] = calls(bucket + '/' + key(job.id));
  expect(upload.headers['x-upsert']).toBe('false');
  expect(upload.headers['cache-control']).toBe('private, no-store');
  expect(upload.headers['content-type']).toBe('application/json');
  const text = await upload.body.text();
  expect(text).toContain('9007199254740993');
  expect(text).not.toContain('omit-me');
  expect(JSON.parse(text).pages).toHaveLength(5);
  expect(JSON.parse(calls(rpc('publish'))[0].body)).toEqual({ p_args: {
    job_id: job.id, row_count: 200, artifact_bucket: 'platform-exports', artifact_key: key(job.id),
    artifact_expires_at: new Date(Date.now() + 3600000).toISOString(),
  } });
});

test.each([
  ['ambiguous UUID at page boundary', () => Response.json({
    code: '22023', message: 'export_cursor_ambiguous',
  }, { status: 400 })],
  ['inactive policy', () => new Response('private detail', { status: 400 })],
  ['oversized response', () => new Response('', { headers: { 'content-length': 9 * 1024 * 1024 } })],
  ['wrong tenant', () => Response.json({ dataset: 'users', tenant_id: randomUUID(), rows: [], next: null })],
  ['wrong dataset', () => Response.json({ dataset: 'clients', tenant_id: job.tenant_ids[0], rows: [], next: null })],
  ['bad cursor', () => Response.json({ dataset: 'users', tenant_id: job.tenant_ids[0], rows: [], next: randomUUID() })],
  ['foreign row', () => Response.json({
    dataset: 'users', tenant_id: job.tenant_ids[0], rows: [{ id: randomUUID(), organization_id: randomUUID() }], next: null,
  })],
  ['missing row scope', () => Response.json({
    dataset: 'users', tenant_id: job.tenant_ids[0], rows: [{ id: randomUUID() }], next: null,
  })],
])('fails closed without upload or sensitive errors for %s', async (_case, reply) => {
  const { handler, paths, calls } = setup({ [rpc('read_page')]: reply });
  const response = await handler(request(jwt));
  expect(response.status).toBe(502);
  expect(paths).toEqual([rpc('dispatch'), rpc('read_page'), rpc('fail')]);
  expect(JSON.parse(calls(rpc('fail'))[0].body)).toEqual({ p_args: { job_id: job.id, error_code: 'export_read_failed' } });
  expect(await response.text()).not.toContain('private detail');
});

test.each(['same page', '200/201', 'RPC refusal after 200'])('never publishes ambiguous scan events at %s', async scenario => {
  const tenant_id = job.tenant_ids[0];
  const dataset = 'scan_events';
  const scans = Array.from({ length: 200 }, () => randomUUID()).sort().map(id => ({
    id, organization_id: tenant_id, captured_at: '2026-12-01T00:00:00Z',
  }));
  const repeated = { ...scans.at(-1), captured_at: '2026-12-01T00:00:01Z' };
  const { handler, paths } = setup({
    [rpc('dispatch')]: () => Response.json({ job: { ...job, datasets: [dataset] } }),
    [rpc('read_page')]: ({ body }) => {
      if (scenario === 'same page') return Response.json({ dataset, tenant_id, rows: [scans.at(-1), repeated], next: null });
      if (!JSON.parse(body).p_after) return Response.json({ dataset, tenant_id, rows: scans, next: repeated.id });
      if (scenario === '200/201') return Response.json({ dataset, tenant_id, rows: [repeated], next: null });
      return Response.json({ code: '22023', message: 'export_cursor_ambiguous' }, { status: 400 });
    },
  });
  expect((await handler(request(jwt))).status).toBe(502);
  expect(paths).toEqual([rpc('dispatch'), ...Array(scenario === 'same page' ? 1 : 2).fill(rpc('read_page')), rpc('fail')]);
});

test('accepts organization and client-scoped sender rows from their selected pages', async () => {
  const { handler, calls } = setup({
    [rpc('dispatch')]: () => Response.json({ job: { ...job, datasets: ['organization', 'senders'] } }),
    [rpc('read_page')]: ({ body }) => {
      const { p_dataset: dataset, p_organization_id: tenant_id } = JSON.parse(body);
      const row = dataset === 'organization' ? { id: tenant_id } : { id: randomUUID(), client_id: randomUUID() };
      return Response.json({ dataset, tenant_id, rows: [row], next: null });
    },
  });
  expect((await handler(request(jwt))).status).toBe(204);
  expect(JSON.parse(calls(rpc('publish'))[0].body).p_args.row_count).toBe(2);
});

test('a timed-out page leaves a separate failure budget and no artifact', async () => {
  const controller = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  jest.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === 55000 ? controller.signal : timeout(ms));
  const { handler, calls, paths } = setup({
    [rpc('read_page')]: ({ signal }) => {
      controller.abort();
      signal.throwIfAborted();
    },
  });
  expect((await handler(request(jwt))).status).toBe(502);
  expect(paths).toEqual([rpc('dispatch'), rpc('read_page'), rpc('fail')]);
  const [failure] = calls(rpc('fail'));
  expect(failure.signal.aborted).toBe(false);
  expect(JSON.parse(failure.body).p_args.error_code).toBe('worker_timeout');
});

test.each([false, null, 'true'])('requires explicit upload authorization after the last page, got %p', async result => {
  const { handler, paths, calls } = setup({ [rpc('reserve')]: () => Response.json(result) });
  expect((await handler(request(jwt))).status).toBe(502);
  expect(paths).toEqual([rpc('dispatch'), rpc('read_page'), rpc('reserve'), rpc('fail')]);
  expect(JSON.parse(calls(rpc('fail'))[0].body).p_args.error_code).toBe('export_authorization_failed');
});

test('revocation during upload prevents publication and defers cleanup to the guarded sweep', async () => {
  const { handler, paths } = setup({ [rpc('publish')]: () => new Response('', { status: 403 }) });
  expect((await handler(request(jwt))).status).toBe(502);
  expect(paths.slice(-3)).toEqual([bucket + '/' + key(job.id), rpc('publish'), rpc('fail')]);
});

test.each([true, false])('defers ambiguous uploads to guarded cleanup, confirmed failure = %s', async confirmed => {
  const { handler, calls } = setup({
    [rpc('publish')]: () => { throw new Error('lost reply'); },
    [rpc('fail')]: () => confirmed ? Response.json({ id: job.id, status: 'failed' }) : new Response('', { status: 400 }),
  });
  expect((await handler(request(jwt))).status).toBe(502);
  expect(calls(bucket + '/' + key(job.id)).map(init => init.method)).toEqual(['POST']);
});

test('deletes only individually authorized keys and rejects arbitrary or duplicate targets', async () => {
  const cleanup = [randomUUID(), randomUUID()];
  const { handler, calls, paths } = setup({ [rpc('dispatch')]: () => Response.json({ cleanup }) });
  expect((await handler(request(jwt))).status).toBe(204);
  const objects = cleanup.map(id => bucket + '/' + key(id));
  expect(paths).toEqual([rpc('dispatch'), ...objects]);
  for (const path of objects) expect(calls(path)[0]).toMatchObject({ method: 'DELETE', body: undefined });
  cleanup.push('../outside');
  expect((await handler(request(jwt))).status).toBe(502);
  cleanup[2] = cleanup[0];
  expect((await handler(request(jwt))).status).toBe(502);
  expect(paths.slice(3)).toEqual([rpc('dispatch'), rpc('dispatch')]);
});

test.each([
  ['failed', () => new Response('', { status: 500 })],
  ['partial', () => Response.json([])],
  ['unconfirmed', () => Response.json({})],
])('%s deletion cannot report success or publish work', async (_case, reply) => {
  const id = randomUUID();
  const path = bucket + '/' + key(id);
  const { handler, paths } = setup({
    [rpc('dispatch')]: () => Response.json({ cleanup: [id] }),
    [path]: reply,
  });
  expect((await handler(request(jwt))).status).toBe(502);
  expect(paths).toEqual([rpc('dispatch'), path]);
});

test.each([true, false])('reports bucket drift after eligible cleanup, has targets = %s', async hasTargets => {
  const cleanup = hasTargets ? [randomUUID()] : [];
  const { handler, paths } = setup({ [rpc('dispatch')]: () => Response.json({ cleanup, bucket_blocked: true }) });
  const response = await handler(request(jwt));
  expect(response.status).toBe(503);
  expect((await response.json()).error.code).toBe('private_export_bucket_required');
  expect(paths).toEqual([rpc('dispatch'), ...cleanup.map(id => bucket + '/' + key(id))]);
});

test('a late upload response never starts publication or direct deletion', async () => {
  const controller = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  jest.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === 55000 ? controller.signal : timeout(ms));
  const upload = bucket + '/' + key(job.id);
  const { handler, paths, calls } = setup({
    [upload]: () => {
      controller.abort();
      return Response.json({});
    },
  });
  expect((await handler(request(jwt))).status).toBe(502);
  expect(paths).toEqual([rpc('dispatch'), rpc('read_page'), rpc('reserve'), upload, rpc('fail')]);
  expect(JSON.parse(calls(rpc('fail'))[0].body).p_args.error_code).toBe('worker_timeout');
});
