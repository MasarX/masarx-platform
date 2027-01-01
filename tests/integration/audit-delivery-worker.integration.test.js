const { createHash, createHmac, randomUUID, randomBytes } = require('node:crypto');
const { Client } = require('pg');
const { auditWorker } = require('../shared/audit-delivery-worker');

test.each([
  ['blocks a malformed mixed allowlist', ['audit.example.test', '*.'], false],
  ['signs, retries and records the same request for a valid list', ['audit.example.test', '*.other.test'], true],
])('a scheduled audit-only wake %s', async (_, domains, permitted) => {
  const { createOutboundWakeHandler } = await import('../../supabase/functions/outbound-wake/relay.mjs');
  const db = new Client({ connectionString: process.env.DATABASE_URL, statement_timeout: 5000 });
  const org = randomUUID();
  const event = randomUUID();
  const key = randomBytes(32).toString('hex');
  const endpoint = 'https://audit.example.test/events';
  const ref = 'audit-delivery:' + org + ':' + createHash('sha256').update(endpoint).digest('hex');
  const send = jest.fn()
    .mockResolvedValueOnce(new Response('synthetic transient failure', { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  const statements = {
    try_start_outbound_wake_v1: 'SELECT api.try_start_outbound_wake_v1() AS result',
    prepare_audit_deliveries_v1: 'SELECT api.prepare_audit_deliveries_v1($1) AS result',
    claim_signed_audit_delivery_v1: 'SELECT api.claim_signed_audit_delivery_v1() AS result',
    confirm_audit_delivery_v1: 'SELECT api.confirm_audit_delivery_v1($1,$2,$3) AS result',
    finish_audit_delivery_v1: 'SELECT api.finish_audit_delivery_v1($1,$2,$3,$4) AS result',
  };
  const rpc = async (name, args = {}) => (await db.query(statements[name], Object.values(args))).rows[0].result;
  const worker = await auditWorker({ rpc, send });
  const sweep = async () => {
    await db.query("UPDATE public.cron_config SET enabled=true, last_run_at=NULL WHERE worker_name='outbound_wake_relay'");
    await db.query("SET LOCAL ROLE edge_api_caller_role");
    await db.query(`SET LOCAL request.jwt.claims = '{"role":"edge_api_caller_role","sub":"edge-function"}'`);
    let task;
    const relay = createOutboundWakeHandler({
      supabaseUrl: worker.origin, dbJwt: worker.dbJwt, anonKey: worker.anonKey,
      waitUntil: pending => { task = pending; },
      fetchImpl: async (url, options) => {
        if (url.endsWith('/rpc/try_start_outbound_wake_v1')) return Response.json(await rpc('try_start_outbound_wake_v1'));
        if (!url.endsWith('/functions/v1/api-caller')) throw new Error('Unexpected relay target');
        const headers = new Headers(options.headers);
        return worker.invoke(JSON.parse(options.body), headers.get('authorization').split(' ')[1],
          headers.get('x-masarx-audit-sweep'));
      },
    });
    expect(relay(new Request(worker.origin + '/functions/v1/outbound-wake', { method: 'POST' })).status).toBe(202);
    await task;
    await db.query('RESET ROLE');
  };
  await db.connect();
  try {
    await db.query('BEGIN');
    await db.query(`SET LOCAL request.jwt.claims = '{"role":"service_role"}'`);
    await db.query("INSERT INTO public.organizations (id,name,slug) VALUES ($1::uuid,'Audit test','audit-' || $1::uuid::text)", [org]);
    await db.query('SELECT vault.create_secret($1,$2)', [key, ref]);
    await db.query(`SELECT public.upsert_settings_value_v1('edge_dispatch_policy','global',NULL,
      '{"enabled":true,"endpoint_url":"https://edge.example.test/functions/v1/api-caller"}',1,'Synthetic audit test')`);
    await db.query(`SELECT public.upsert_settings_value_v1('outbound_egress_policy','tenant',$1,
      jsonb_build_object('version',1,'policy', public.resolve_settings('outbound_egress_policy','global',NULL)->'policy' ||
        '{"transport_mode":"guarded_proxy","domain_denylist":[],
          "allowed_methods":["POST"],"enforce_https_only":true,"block_private_networks":true,
          "max_timeout_seconds":60,"max_payload_bytes":262144,
          "header_allowlist":["content-type","idempotency-key","x-masarx-signature"]}'::jsonb ||
        jsonb_build_object('domain_allowlist',$2::jsonb)),1,'Synthetic audit test')`, [org, JSON.stringify(domains)]);
    const { rows: [destination] } = await db.query(
      "SELECT public.create_audit_delivery_destination_v1($1,'webhook',$2,$3) AS id", [org, endpoint, ref]);
    await db.query(`INSERT INTO public.audit_events(id,organization_id,category,action,outcome,actor_type,resource_type,metadata)
      VALUES ($1,$2,'security','fixture','success','system','fixture','{"event":"تغيير","value":9007199254740993}')`, [event, org]);
    await sweep();
    if (!permitted) {
      expect(send).not.toHaveBeenCalled();
      const blocked = await db.query(`SELECT status, last_error, dispatch_token FROM public.audit_delivery_outbox
        WHERE audit_event_id=$1`, [event]);
      expect(blocked.rows).toEqual([{ status: 'dead', last_error: 'audit_dispatch_blocked', dispatch_token: null }]);
      return;
    }
    expect(send).toHaveBeenCalledTimes(1);
    const { rows: [row] } = await db.query(`UPDATE public.audit_delivery_outbox SET next_attempt_at=now()
      WHERE audit_event_id=$1 AND status='pending' AND attempt_count=1 AND next_attempt_at>now()
      RETURNING payload::text AS body, signature`, [event]);
    expect(row.signature).toBe('sha256=' + createHmac('sha256', key).update(row.body).digest('hex'));
    await sweep();
    expect(send).toHaveBeenCalledTimes(2);
    for (const [url, init] of send.mock.calls) {
      expect(url).toBe(endpoint);
      expect(init.body).toBe(row.body);
      expect(init.headers['x-masarx-signature']).toBe(row.signature);
      expect(init.headers['idempotency-key']).toBe(event + ':' + destination.id);
    }
    const receipts = await db.query(`SELECT o.status, a.response_code, a.error_code, a.error_detail
      FROM public.audit_delivery_outbox o JOIN public.audit_delivery_attempts a ON a.outbox_id=o.id
      WHERE o.audit_event_id=$1 ORDER BY a.attempt_no`, [event]);
    expect(receipts.rows).toEqual([
      { status: 'succeeded', response_code: 503, error_code: 'audit_http_error', error_detail: null },
      { status: 'succeeded', response_code: 204, error_code: null, error_detail: null },
    ]);
  } finally {
    try { await db.query('ROLLBACK'); } finally { await db.end(); }
  }
});
