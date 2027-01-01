const { randomBytes, randomUUID } = require('node:crypto');
const { createEdgeDbJwt } = require('../../../scripts/ops/workspace/edge-db-jwt');

const base = 'https://isolated.example.test';
const artifactLimit = 8 * 1024 * 1024;
const caller = (role = 'edge_api_caller_role', ttlSec = 600) =>
  createEdgeDbJwt({ secret: randomBytes(32), role, nowSec: 2_000_000_000, ttlSec });
const jwt = caller();
const serviceKey = randomBytes(32).toString('hex');
const job = { id: randomUUID(), status: 'processing', datasets: ['users'], tenant_ids: [randomUUID()] };
const key = id => `platform-exports/${id}/export.json`;
const bucket = '/storage/v1/object/platform-exports';
const rpc = name => `/rest/v1/rpc/platform_export_${name}_${name === 'read_page' ? 'v2' : 'v1'}`;
const readPage = ({ next, ...page }) => Response.json({ page: JSON.stringify(page), next });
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
    if (path === rpc('read_page')) return readPage({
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
      const page = JSON.stringify({ dataset, tenant_id, rows: first ? rows : [] })
        .replace('{"id":', '{"amount":9007199254740993.000000000000000001,"id":');
      return Response.json({ page, next: first ? last : null });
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
  expect(text).toContain('9007199254740993.000000000000000001');
  expect(text).not.toContain('"next"');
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
  ['oversized declared wire length', () => Response.json({
    page: JSON.stringify({ dataset: 'users', tenant_id: job.tenant_ids[0], rows: [] }), next: null,
  }, { headers: { 'content-length': 2 * artifactLimit + 2048 } })],
  ['missing v2 reader', () => new Response('', { status: 404 })],
  ['legacy UUID envelope', () => Response.json({ dataset: 'users', tenant_id: job.tenant_ids[0], rows: [], next: null })],
  ['internal page metadata', () => readPage({
    dataset: 'users', tenant_id: job.tenant_ids[0], rows: [], next: null, row_cursor: randomUUID(),
  })],
  ['internal row metadata', () => readPage({
    dataset: 'users', tenant_id: job.tenant_ids[0], next: null,
    rows: [{ id: randomUUID(), organization_id: job.tenant_ids[0], row_cursor: randomUUID() }],
  })],
  ['too many rows', () => readPage({
    dataset: 'users', tenant_id: job.tenant_ids[0], next: null,
    rows: Array.from({ length: 201 }, () => randomUUID()).sort().map(id => ({ id, organization_id: job.tenant_ids[0] })),
  })],
  ['wrong tenant', () => readPage({ dataset: 'users', tenant_id: randomUUID(), rows: [], next: null })],
  ['wrong dataset', () => readPage({ dataset: 'clients', tenant_id: job.tenant_ids[0], rows: [], next: null })],
  ['bad cursor', () => readPage({ dataset: 'users', tenant_id: job.tenant_ids[0], rows: [], next: randomUUID() })],
  ['foreign row', () => readPage({
    dataset: 'users', tenant_id: job.tenant_ids[0], rows: [{ id: randomUUID(), organization_id: randomUUID() }], next: null,
  })],
  ['missing row scope', () => readPage({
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

test.each(['same page', '200/201', 'RPC refusal after 200'])('refuses legacy scan replies or RPC errors at %s', async scenario => {
  const tenant_id = job.tenant_ids[0];
  const dataset = 'scan_events';
  const scans = Array.from({ length: 200 }, () => randomUUID()).sort().map(id => ({
    id, organization_id: tenant_id, captured_at: '2026-12-01T00:00:00+00:00',
  }));
  const repeated = { ...scans.at(-1), captured_at: '2026-12-01T00:00:01Z' };
  const { handler, paths } = setup({
    [rpc('dispatch')]: () => Response.json({ job: { ...job, datasets: [dataset] } }),
    [rpc('read_page')]: ({ body }) => {
      if (scenario === 'same page') return Response.json({ dataset, tenant_id, rows: [scans.at(-1), repeated], next: null });
      if (!JSON.parse(body).p_after) return readPage({ dataset, tenant_id, rows: scans, next: JSON.stringify(scans.at(-1)) });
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
      return readPage({ dataset, tenant_id, rows: [row], next: null });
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

function boundary(dataset) {
  const tenant_id = job.tenant_ids[0];
  const id = n => '00000000-0000-0000-0000-' + String(n).padStart(12, '0');
  const rows = Array.from({ length: 201 }, (_, n) => ({
    id: id(Math.min(n, 199)), organization_id: tenant_id,
    ...(dataset === 'scan_events'
      ? { captured_at: n === 200 ? '2026-12-01T00:00:00.100001+00:00' : '2026-12-01T00:00:00.1+00:00' }
      : { client_id: n === 200 ? id(2) : id(1) }),
  }));
  const last = rows[199];
  const cursor = dataset === 'scan_events'
    ? { id: last.id, captured_at: last.captured_at, organization_id: tenant_id }
    : { id: last.id, client_id: last.client_id };
  // Postgres returns text with spaces. Forward exactly, including formatting.
  const next = JSON.stringify(cursor).replaceAll('":', '": ').replaceAll(',', ', ');
  return { rows, tenant_id, cursor, next };
}

test.each(['addresses', 'shipments', 'scan_events'])('exports all 201 %s across a split full key', async dataset => {
  const { rows, tenant_id, next } = boundary(dataset);
  const { handler, calls, paths } = setup({
    [rpc('dispatch')]: () => Response.json({ job: { ...job, datasets: [dataset] } }),
    [rpc('read_page')]: ({ body }) => JSON.parse(body).p_after === null
      ? readPage({ dataset, tenant_id, rows: rows.slice(0, 200), next })
      : readPage({ dataset, tenant_id, rows: rows.slice(200), next: null }),
  });
  expect((await handler(request(jwt))).status).toBe(204);
  expect(paths).toEqual([rpc('dispatch'), rpc('read_page'), rpc('read_page'), rpc('reserve'), bucket + '/' + key(job.id), rpc('publish')]);
  expect(calls(rpc('read_page')).map(c => JSON.parse(c.body).p_after)).toEqual([null, next]);
  const artifact = await calls(bucket + '/' + key(job.id))[0].body.text();
  expect(JSON.parse(artifact)).toEqual({ pages: [
    { tenant_id, dataset, rows: rows.slice(0, 200) }, { tenant_id, dataset, rows: rows.slice(200) },
  ] });
  expect(JSON.parse(calls(rpc('publish'))[0].body).p_args.row_count).toBe(201);
});

test.each([
  ['missing', () => null],
  ['UUID-only', key => key.id],
  ['malformed', () => '{'],
  ['wrong tenant', key => JSON.stringify({ ...key, organization_id: randomUUID() })],
  ['wrong instant', key => JSON.stringify({ ...key, captured_at: '2026-12-01T00:00:00.100002+00:00' })],
  ['extra field', key => JSON.stringify({ ...key, metadata: 'private detail' })],
  ['bad calendar date', key => JSON.stringify({ ...key, captured_at: '2026-02-29T00:00:00+00:00' })],
])('rejects a %s full-page scan cursor before continuation', async (_reason, corrupt) => {
  const dataset = 'scan_events';
  const { rows, tenant_id, cursor } = boundary(dataset);
  const { handler, paths } = setup({
    [rpc('dispatch')]: () => Response.json({ job: { ...job, datasets: [dataset] } }),
    [rpc('read_page')]: () => readPage({ dataset, tenant_id, rows: rows.slice(0, 200), next: corrupt(cursor) }),
  });
  const response = await handler(request(jwt));
  expect(response.status).toBe(502);
  expect(await response.text()).not.toContain('private detail');
  expect(paths).toEqual([rpc('dispatch'), rpc('read_page'), rpc('fail')]);
});

test.each(['addresses', 'shipments', 'scan_events'])('rejects repeated and reversed %s keys within and across pages', async dataset => {
  const { rows, tenant_id, next } = boundary(dataset);
  const last = rows[199];
  const earlier = dataset === 'scan_events'
    ? { ...last, captured_at: '2026-12-01T00:00:00.099999+00:00' }
    : { ...last, client_id: rows[0].id };
  for (const invalid of [last, earlier]) {
    for (const split of [false, true]) {
      const { handler, paths } = setup({
        [rpc('dispatch')]: () => Response.json({ job: { ...job, datasets: [dataset] } }),
        [rpc('read_page')]: ({ body }) => split && !JSON.parse(body).p_after
          ? readPage({ dataset, tenant_id, rows: rows.slice(0, 200), next })
          : readPage({ dataset, tenant_id, rows: split ? [invalid] : [last, invalid], next: null }),
      });
      expect((await handler(request(jwt))).status).toBe(502);
      expect(paths).toEqual([rpc('dispatch'), ...Array(split ? 2 : 1).fill(rpc('read_page')), rpc('fail')]);
    }
  }
});

test.each(['addresses', 'shipments', 'scan_events'])('accepts increasing %s keys with the same UUID on one page', async dataset => {
  const { rows, tenant_id } = boundary(dataset);
  const { handler, calls } = setup({
    [rpc('dispatch')]: () => Response.json({ job: { ...job, datasets: [dataset] } }),
    [rpc('read_page')]: () => readPage({ dataset, tenant_id, rows: rows.slice(-2), next: null }),
  });
  expect((await handler(request(jwt))).status).toBe(204);
  const artifact = JSON.parse(await calls(bucket + '/' + key(job.id))[0].body.text());
  expect(artifact.pages[0].rows).toEqual(rows.slice(-2));
});

test('a client cursor must identify the last redacted row, even when the UUID matches', async () => {
  const dataset = 'shipments';
  const { rows, tenant_id, cursor } = boundary(dataset);
  const { handler, paths } = setup({
    [rpc('dispatch')]: () => Response.json({ job: { ...job, datasets: [dataset] } }),
    [rpc('read_page')]: () => readPage({
      dataset, tenant_id, rows: rows.slice(0, 200), next: JSON.stringify({ ...cursor, client_id: rows[200].client_id }),
    }),
  });
  expect((await handler(request(jwt))).status).toBe(502);
  expect(paths).toEqual([rpc('dispatch'), rpc('read_page'), rpc('fail')]);
});

test.each([0, 1])('counts the artifact framing and escaped pages at 8 MiB plus %i bytes', async extra => {
  const tenant_id = job.tenant_ids[0];
  const first = JSON.stringify({ dataset: 'clients', tenant_id, rows: [] });
  const prefix = '{"pages":[' + first + ',';
  const suffix = ']}';
  const makePage = value => JSON.stringify({
    dataset: 'users', tenant_id, rows: [{ id: tenant_id, organization_id: tenant_id, value }],
  });
  const available = artifactLimit + extra - Buffer.byteLength(prefix + makePage('') + suffix);
  // Each quote occupies two bytes in the artifact and four in the envelope.
  const page = makePage('"'.repeat(Math.floor(available / 2)) + 'x'.repeat(available % 2));
  const wire = JSON.stringify({ page, next: null });
  expect(Buffer.byteLength(wire)).toBeGreaterThan(artifactLimit);
  expect(Buffer.byteLength(prefix + page + suffix)).toBe(artifactLimit + extra);
  const { handler, paths, calls } = setup({
    [rpc('dispatch')]: () => Response.json({ job: { ...job, datasets: ['clients', 'users'] } }),
    [rpc('read_page')]: ({ body }) => JSON.parse(body).p_dataset === 'clients'
      ? Response.json({ page: first, next: null }) : new Response(wire),
  });
  const response = await handler(request(jwt));
  const reads = [rpc('dispatch'), rpc('read_page'), rpc('read_page')];
  if (extra) {
    expect(response.status).toBe(502);
    expect(paths).toEqual([...reads, rpc('fail')]);
  } else {
    expect(response.status).toBe(204);
    const upload = bucket + '/' + key(job.id);
    expect(paths).toEqual([...reads, rpc('reserve'), upload, rpc('publish')]);
    const bytes = Buffer.from(await calls(upload)[0].body.arrayBuffer());
    expect(bytes.equals(Buffer.from(prefix + page + suffix))).toBe(true);
  }
});

test('cancels excessive wire bytes without Content-Length before parsing a valid small page', async () => {
  const cancel = jest.fn();
  const page = JSON.stringify({ dataset: 'users', tenant_id: job.tenant_ids[0], rows: [] });
  const chunks = [Buffer.from(JSON.stringify({ page, next: null })), Buffer.alloc(2 * artifactLimit + 2048, 32)];
  const reply = new Response(new ReadableStream({
    pull(controller) {
      if (chunks.length) controller.enqueue(chunks.shift());
      else controller.close();
    },
    cancel,
  }, { highWaterMark: 0 }));
  expect(reply.headers.has('content-length')).toBe(false);
  const { handler, paths } = setup({ [rpc('read_page')]: () => reply });
  expect((await handler(request(jwt))).status).toBe(502);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(paths).toEqual([rpc('dispatch'), rpc('read_page'), rpc('fail')]);
});
