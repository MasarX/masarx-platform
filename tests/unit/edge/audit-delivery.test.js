const { createHmac, randomUUID, randomBytes } = require('node:crypto');
const { auditWorker, proxy } = require('../../shared/audit-delivery-worker');
const { createEdgeDbJwt } = require('../../../scripts/ops/workspace/edge-db-jwt');

const key = randomBytes(32);
const body = '{"event": "تغيير", "amount": 9007199254740993, "note": "sensitive-marker"}';
const signature = 'sha256=' + createHmac('sha256', key).update(body).digest('hex');
const host = 'audit.example.test';
const publicA = [8, 8, 8, 8].join('.');
const publicAAAA = '2606:4700:4700::1111';
const url = 'https://' + host + '/events';
const lease = { p_id: randomUUID(), p_token: randomUUID() };
const fence = randomBytes(32).toString('hex');
const idempotency = randomUUID() + ':' + randomUUID();
const log = [];
beforeEach(() => {
  log.length = 0;
  for (const level of ['log', 'warn', 'error']) jest.spyOn(console, level).mockImplementation(line => log.push(line));
});
afterEach(() => jest.restoreAllMocks());

async function fixture({ policy = {}, spec = {}, live = true, reply, ...options } = {}) {
  const job = {
    id: lease.p_id, lease_token: lease.p_token, fence,
    spec: {
      body, url, signature, timeout_ms: 1000, idempotency_key: idempotency, ...spec,
      policy: {
        transport_mode: 'guarded_proxy', enforce_https_only: true, block_private_networks: true,
        domain_allowlist: [host], domain_denylist: [], allowed_methods: ['POST'], follow_redirects: true,
        header_allowlist: ['content-type', 'idempotency-key', 'x-masarx-signature'],
        max_payload_bytes: 1024, max_timeout_seconds: 2, ...policy,
      },
    },
  };
  const send = jest.fn(reply ?? (async () => new Response('sensitive-response', { status: 202 })));
  const rpc = jest.fn(async (name, args) => ({
    prepare_audit_deliveries_v1: 0, claim_signed_audit_delivery_v1: job, confirm_audit_delivery_v1: live,
    finish_audit_delivery_v1: args.p_code === 202 ? 'succeeded' : 'dead',
  })[name]);
  const { invoke } = await auditWorker({ rpc, send, ...options });
  return { rpc, send, invoke };
}

test('trusted batch sends the signed UTF-8 text verbatim through the proxy, with a token-fenced receipt', async () => {
  const { rpc, send, invoke } = await fixture();
  const response = await invoke();
  expect(response.status).toBe(200);
  expect(rpc.mock.calls).toEqual([
    ['prepare_audit_deliveries_v1', { p_limit: 1 }], ['claim_signed_audit_delivery_v1', {}],
    ['confirm_audit_delivery_v1', { ...lease, p_fence: fence }],
    ['finish_audit_delivery_v1', { ...lease, p_code: 202, p_failure: null }],
  ]);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(url, expect.objectContaining({
    method: 'POST', redirect: 'manual', body, client: { proxy: { url: proxy } },
    headers: { 'content-type': 'application/json', 'idempotency-key': idempotency, 'x-masarx-signature': signature },
  }));
  expect(log.map(JSON.parse)).toContainEqual(expect.objectContaining({
    event: 'audit.delivery_finished', result: 'succeeded', request_id: expect.any(String), trace_id: expect.any(String),
  }));
  const exposed = log.join('') + await response.text();
  for (const marker of [host, signature, lease.p_token, 'sensitive-', idempotency]) expect(exposed).not.toContain(marker);
});

test('rejects an untrusted batch role and request-supplied destinations or keys before any RPC', async () => {
  const { rpc, invoke } = await fixture();
  const token = createEdgeDbJwt({ secret: randomBytes(32), role: 'edge_webhook_role' });
  expect((await invoke({ batch: 1 }, token)).status).toBe(403);
  for (const override of [{ url }, { signing_secret_ref: 'other' }, { batch: 11 }]) {
    expect((await invoke({ batch: 1, ...override })).status).toBe(422);
  }
  expect(rpc).not.toHaveBeenCalled();
});

test.each([
  ['IPv4 only', { A: [publicA] }], ['IPv6 only', { AAAA: [publicAAAA] }],
  ['dual stack', { A: [publicA], AAAA: [publicAAAA] }],
])('uses the guarded proxy for %s when the resolver reports absent families as NotFound', async (_, dns) => {
  const { send, invoke } = await fixture({ dns });
  await invoke();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(url, expect.objectContaining({ client: { proxy: { url: proxy } } }));
});

test.each([
  ['no records', {}], ['empty DNS', { A: [], AAAA: [] }],
  ['failed lookup', { A: [publicA], AAAA: new Error('DNS failure') }],
  ['private DNS', { A: [[127, 0, 0, 1].join('.')] }],
  ['mixed public and private DNS', { A: [publicA], AAAA: [publicAAAA, '::1'] }],
])('rejects %s before reserving or sending', async (_, dns) => {
  const { rpc, send, invoke } = await fixture({ dns });
  await invoke();
  expect(rpc.mock.calls.map(([name]) => name)).not.toContain('confirm_audit_delivery_v1');
  expect(send).not.toHaveBeenCalled();
  expect(rpc).toHaveBeenLastCalledWith('finish_audit_delivery_v1', { ...lease, p_code: null, p_failure: 'audit_transport_failed' });
});

test.each([
  ['stale fence', { live: false }], ['missing proxy even on DEV', { proxyUrl: '' }],
  ['HTTP', { spec: { url: url.replace('https', 'http') } }],
  ['userinfo', { spec: { url: url.replace(host, 'user@' + host) } }],
  ['query', { spec: { url: url + '?key=invalid' } }], ['invalid signature', { spec: { signature: null } }],
  ['direct transport', { policy: { transport_mode: 'direct_trusted_host' } }],
  ['no exact host', { policy: { domain_allowlist: ['*'] } }], ['denied parent', { policy: { domain_denylist: ['example.test'] } }],
  ['malformed denylist', { policy: { domain_denylist: [null] } }], ['header restriction', { policy: { header_allowlist: ['content-type'] } }],
  ['timeout', { spec: { timeout_ms: 2001 } }], ['size in bytes', { policy: { max_payload_bytes: body.length } }],
  ['POST forbidden', { policy: { allowed_methods: ['GET'] } }],
])('never sends on %s', async (_, options) => {
  const { rpc, send, invoke } = await fixture(options);
  await invoke();
  expect(send).not.toHaveBeenCalled();
  expect(rpc).toHaveBeenLastCalledWith('finish_audit_delivery_v1', {
    ...lease, p_code: null, p_failure: expect.stringMatching(/^audit_(dispatch_blocked|transport_failed)$/),
  });
});

test('does not follow redirects even if policy normally permits them', async () => {
  const { rpc, send, invoke } = await fixture({ reply: async () => new Response(null, {
    status: 307, headers: { location: 'https://other.example.test/' },
  }) });
  await invoke();
  expect(send).toHaveBeenCalledTimes(1);
  expect(rpc).toHaveBeenLastCalledWith('finish_audit_delivery_v1', { ...lease, p_code: 307, p_failure: null });
});

test('records transport failure without disclosing errors', async () => {
  const { rpc, invoke } = await fixture({ reply: async () => { throw new Error('sensitive-marker ' + url); } });
  await invoke();
  expect(rpc).toHaveBeenLastCalledWith('finish_audit_delivery_v1', { ...lease, p_code: null, p_failure: 'audit_transport_failed' });
  expect(log.join('')).not.toContain('sensitive-marker');
});

test('ordinary inline batches do not wait on audit work', async () => {
  const { rpc, send, invoke } = await fixture();
  expect((await invoke({ batch: 1 }, undefined, '')).status).toBe(200);
  expect(rpc).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

test('failure of the claim RPC prevents sending and logs no exception text', async () => {
  const { rpc, send, invoke } = await fixture();
  rpc.mockImplementationOnce(async () => 0).mockImplementationOnce(async () => { throw new Error('sensitive-marker'); });
  expect((await invoke()).status).toBe(200);
  expect(send).not.toHaveBeenCalled();
  expect(log.map(JSON.parse)).toContainEqual(expect.objectContaining({ event: 'audit.worker_failed', stage: 'claim' }));
  expect(log.join('')).not.toContain('sensitive-marker');
});
