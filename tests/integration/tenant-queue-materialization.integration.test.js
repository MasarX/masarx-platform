const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');

if (!process.env.DATABASE_URL) throw new Error('Disposable DATABASE_URL required');

// Recreate the pre-guard state in a rolled-back transaction, including the
// partial rollout where either organization_id column may already be populated.
test('queue upgrade rolls back conflicting tenants and preserves safe history', async () => {
  const sql = fs.readFileSync(path.join(__dirname,
    '../../supabase/migrations/20261230150008_ops04_tenant_queue_materialization_v1.sql'), 'utf8');
  const transaction = sql.match(/^(?:--[^\n]*\n|\s)*BEGIN;([\s\S]*)COMMIT;\s*$/);
  expect(transaction).not.toBeNull();
  const [, upgrade] = transaction;
  expect(upgrade).not.toMatch(/\b(?:COMMIT|ROLLBACK)\s*;/i);
  const db = new Client({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 10000,
    statement_timeout: 30000,
  });
  await db.connect();
  try {
    await db.query('BEGIN');
    await db.query('DROP TRIGGER trg_outbound_calls_tenant ON public.outbound_calls');
    await db.query('DROP TRIGGER a000_materialize_organization_id ON public.webhook_inbox');
    const org = randomUUID(), other = randomUUID(), source = randomUUID();
    const call = randomUUID(), inbox = randomUUID(), deleted = randomUUID(), scoped = randomUUID();
    await db.query(`INSERT INTO public.organizations(id, name, slug)
      VALUES ($1::uuid, 'Queue A', 'queue-' || $1::text), ($2::uuid, 'Queue B', 'queue-' || $2::text)`, [org, other]);
    await db.query(`WITH mapping AS (
      INSERT INTO public.mapping_configs(mapping_type, mapping_key, mapping_config)
      VALUES ('webhook_inbound', gen_random_uuid()::text, '{}') RETURNING id
    ) INSERT INTO public.webhook_sources
      (id, organization_id, source_identifier, name, provider_type, auth_token, mapping_config_id)
      SELECT $1, $2, gen_random_uuid()::text, 'Upgrade source', 'generic', gen_random_uuid()::text, id
      FROM mapping`, [source, org]);
    await db.query(`INSERT INTO public.webhook_inbox
      (id, webhook_source_id, provider_type, raw_payload, processing_status, correlation_id, organization_id)
      VALUES ($1, $2, 'generic', '{}', 'pending', gen_random_uuid(), NULL),
             ($3, $2, 'generic', '{"event":"scoped"}', 'pending', gen_random_uuid(), $4)`,
    [inbox, source, scoped, org]);
    await db.query(`INSERT INTO public.outbound_calls(id, call_type, target_type, target_id, method, url)
      VALUES ($1, 'provider_api', 'organization', $2, 'GET', 'https://example.test/upgrade'),
             ($3, 'provider_api', 'provider', gen_random_uuid(), 'GET', 'https://example.test/history')`,
    [call, org, deleted]);
    await db.query('SET CONSTRAINTS ALL IMMEDIATE');
    const shared = randomUUID(), privateB = randomUUID(), duplicate = randomUUID(), foreign = randomUUID();
    const missing = randomUUID(), unverified = randomUUID();
    await db.query(`INSERT INTO public.providers(id, organization_id, name, provider_type)
      VALUES ($1::uuid, '00000000-0000-0000-0000-000000000000', 'Shared ' || $1::text, 'http'),
             ($2, $3, 'Private B', 'http')`, [shared, privateB, other]);
    const clearStep = () => db.query("SELECT set_config('app.workflow_run_id', '', true), set_config('app.workflow_run_step_id', '', true)");
    const direct = async (id, targetType, targetId, shipment) => {
      await clearStep();
      return db.query(`INSERT INTO public.outbound_calls
        (id, call_type, target_type, target_id, method, url, shipment_id, context)
        VALUES ($1, 'provider_api', $2, $3, 'GET', 'https://example.test/direct', $4,
          jsonb_build_object('organization_id', $5::uuid))`, [id, targetType, targetId, shipment, org]);
    };
    await direct(missing, 'organization', org, randomUUID());
    await direct(unverified, 'provider', shared, null);

    // The real supplier producer has a webhook receipt and no explicit workflow step.
    const operation = randomUUID();
    await db.query(`WITH mapping AS (
      INSERT INTO public.mapping_configs(mapping_type, mapping_key, mapping_config)
      VALUES ('provider_response', $1::uuid::text, '{"field_mappings":{"status":"$.status"}}') RETURNING id
    ) INSERT INTO public.operation_templates(id, provider_id, operation_name, method, url_template, mapping_config_id, handler_key)
      SELECT $2, $1, 'queue_supplier', 'POST', 'https://supplier.example.test/send', id, 'outbound_http' FROM mapping`,
    [shared, operation]);
    const supplier = async () => {
      await clearStep();
      const [result] = (await db.query(`SELECT public.worker_action_call_supplier_api($1,
        jsonb_build_object('operation_template_id', $2::uuid, 'arguments', '{"max_retries":1}'::jsonb), '{}') AS job`,
      [inbox, operation])).rows;
      expect(result.job.status).toBe('queued');
      return result.job.outbound_call_id;
    };
    const historical = await supplier();
    expect((await db.query('SELECT organization_id FROM public.outbound_calls WHERE id = $1', [historical])).rows)
      .toEqual([{ organization_id: null }]);

    // Use both real renderer producers. Their target is a reference, not a provider row.
    await db.query(`SET LOCAL request.jwt.claims = '{"role":"service_role"}'`);
    await db.query("SET LOCAL request.jwt.claim.role = 'service_role'");
    await db.query(`SELECT public.upsert_label_provider_settings_v1('global', NULL,
      jsonb_build_object('version', 1, 'providers', jsonb_build_array(jsonb_build_object(
        'name', 'queue-renderer', 'invoke_url', 'https://renderer.example.test/render',
        'invoke_secret', gen_random_uuid()::text))), 'Synthetic queue upgrade')`);
    const [renderers] = (await db.query(`SELECT public.marketplace_system_org_id_v1() AS system,
      public.invoke_label_renderer(1)->>'edge_job_id' AS global_job,
      public.invoke_label_renderer_print_sync_v1(gen_random_uuid(), gen_random_uuid(),
        jsonb_build_object('organization_id', $1::uuid))->>'edge_job_id' AS tenant_job`, [org])).rows;
    await db.query("SET LOCAL request.jwt.claim.role = ''");
    await db.query("SET LOCAL request.jwt.claims = ''");
    expect((await db.query(`SELECT id FROM public.outbound_calls
      WHERE id IN ($1, $2) AND organization_id IS NULL AND target_id = renderer_credential_ref`,
    [renderers.global_job, renderers.tenant_job])).rowCount).toBe(2);

    // Recreate a pre-uniqueness shipment pair and two independently scoped runs.
    const jobs = [];
    for (const owner of [other, org]) {
      const client = randomUUID(), template = randomUUID();
      await db.query(`INSERT INTO public.clients(id, organization_id, name, slug, status)
        VALUES ($1::uuid, $2, 'Queue client', 'qc-' || $1::text, 'active')`, [client, owner]);
      if (owner === org) await db.query('ALTER TABLE public.shipments DISABLE TRIGGER trg_zz_shipments_keep_id_unique');
      await db.query(`INSERT INTO public.shipments(id, organization_id, client_id, service_type, tracking_number, status)
        VALUES ($1, $2, $3, 'delivery', $4, 'pending')`, [duplicate, owner, client, randomUUID()]);
      if (owner === org) await db.query('ALTER TABLE public.shipments ENABLE TRIGGER trg_zz_shipments_keep_id_unique');
      if (owner === other) {
        await db.query(`INSERT INTO public.shipments(id, organization_id, client_id, service_type, tracking_number, status)
          VALUES ($1, $2, $3, 'delivery', $4, 'pending')`, [foreign, owner, client, randomUUID()]);
      }
      await db.query(`INSERT INTO public.workflow_templates(id, name, status, scope_type, scope_id)
        VALUES ($1::uuid, 'queue_' || $1::text, 'active', 'tenant', $2)`, [template, owner]);
      await db.query(`INSERT INTO public.workflow_template_steps
        (workflow_template_id, sequence_order, operation_name, transition_condition, handler_key, metadata)
        VALUES ($1, 1, 'call_supplier_api', 'success', 'outbound_http', '{}')`, [template]);
      const run = (await db.query(`SELECT public.start_workflow_run($1,
        jsonb_build_object('organization_id', $2::uuid)) AS id`, [template, owner])).rows[0].id;
      const steps = await db.query('SELECT id FROM public.workflow_run_steps WHERE workflow_run_id = $1', [run]);
      expect(steps.rows).toHaveLength(1);
      const step = steps.rows[0].id;
      const enqueue = async (provider, shipment, context = {}) => {
        await db.query("SELECT set_config('app.workflow_run_id', $1, true), set_config('app.workflow_run_step_id', $2, true)", [run, step]);
        return db.query(`INSERT INTO public.outbound_calls
          (call_type, target_type, target_id, method, url, workflow_run_step_id, shipment_id, context)
          VALUES ('provider_api', 'provider', $1, 'GET', 'https://example.test/shared', $2, $3, $4)
          RETURNING id, organization_id`, [provider, step, shipment, context]);
      };
      const [{ id, organization_id }] = (await enqueue(shared, duplicate)).rows;
      expect(organization_id).toBeNull();
      jobs.push({ owner, id, enqueue });
    }
    const owners = async () => (await db.query(`SELECT
      (SELECT organization_id FROM public.webhook_inbox WHERE id = $1) AS inbox,
      (SELECT organization_id FROM public.outbound_calls WHERE id = $2) AS outbound,
      (SELECT organization_id FROM public.outbound_calls WHERE id = $3) AS deleted,
      (SELECT count(*)::int FROM public.outbound_calls WHERE id IN ($2, $3)) AS calls,
      (SELECT organization_id FROM public.webhook_inbox WHERE id = $4) AS scoped`,
    [inbox, call, deleted, scoped])).rows[0];

    expect(await owners()).toEqual({ inbox: null, outbound: null, deleted: null, calls: 2, scoped: org });
    const jobA = jobs.find(job => job.owner === org);
    for (const [table, id, change, value = other] of [
      ['webhook_inbox', inbox, 'organization_id = $1'],
      ['outbound_calls', call, 'organization_id = $1'],
      ['outbound_calls', call, "context = jsonb_build_object('organization_id', $1::uuid)"],
      ['outbound_calls', jobA.id, 'shipment_id = $1', foreign],
      ['outbound_calls', jobA.id, 'target_id = $1', privateB],
      ['outbound_calls', jobA.id, 'organization_id = $1'],
      ['outbound_calls', jobA.id, "context = jsonb_build_object('organization_id', $1::uuid)"],
      ['outbound_calls', missing, 'organization_id = $1', org],
      ['outbound_calls', historical, 'organization_id = $1'],
      ['outbound_calls', historical, "context = jsonb_build_object('webhook_id', $1::uuid)", scoped],
      ['outbound_calls', historical, 'target_id = $1', privateB],
      ['outbound_calls', renderers.tenant_job, "context = jsonb_build_object('organization_id', $1::uuid)"],
      ['outbound_calls', renderers.tenant_job, "body = jsonb_build_object('organization_id', $1::uuid)"],
      ['outbound_calls', renderers.global_job, "context = jsonb_build_object('organization_id', $1::uuid)"],
      ['outbound_calls', renderers.global_job, "body = jsonb_build_object('organization_id', $1::uuid)"],
      ['outbound_calls', renderers.global_job, 'organization_id = $1', org],
      ['outbound_calls', renderers.tenant_job, 'organization_id = $1', renderers.system],
    ]) {
      await db.query('SAVEPOINT healthy');
      const changed = await db.query(`UPDATE public.${table} SET ${change} WHERE id = $2`, [value, id]);
      expect(changed.rowCount).toBe(1);
      const before = await owners();
      await db.query('SAVEPOINT prior_to_upgrade');
      await expect(db.query(upgrade)).rejects.toMatchObject({
        code: '23514', message: `${table}: conflicting historical tenant relationships`,
      });
      await db.query('ROLLBACK TO prior_to_upgrade');
      expect(await owners()).toEqual(before);
      await db.query('ROLLBACK TO healthy');
    }

    await db.query(upgrade);
    expect(await owners()).toEqual({ inbox: org, outbound: org, deleted: null, calls: 2, scoped: org });
    expect((await db.query(`UPDATE public.webhook_inbox SET processing_status = 'processing',
      lease_expires_at = now() WHERE id = $1 RETURNING organization_id`, [inbox])).rows)
      .toEqual([{ organization_id: org }]);
    expect((await db.query(`UPDATE public.outbound_calls SET lease_expires_at = now()
      WHERE id = $1 RETURNING organization_id`, [call])).rows).toEqual([{ organization_id: org }]);

    const lease = id => db.query(`UPDATE public.outbound_calls SET lease_expires_at = now() + interval '1 minute'
      WHERE id = $1 RETURNING organization_id, lease_expires_at > now() AS leased`, [id]);
    expect((await lease(renderers.global_job)).rows).toEqual([{ organization_id: renderers.system, leased: true }]);
    expect((await lease(renderers.tenant_job)).rows).toEqual([{ organization_id: org, leased: true }]);
    const refused = async (write, code) => {
      await db.query('SAVEPOINT guarded');
      await expect(write()).rejects.toMatchObject({ code });
      await db.query('ROLLBACK TO guarded');
    };
    for (const id of [historical, await supplier()]) {
      const binding = await db.query(`SELECT organization_id, context->>'webhook_id' AS receipt,
        public.outbound_queue_provider_organization_v1(target_id, workflow_run_step_id) AS resolved
        FROM public.outbound_calls WHERE id = $1`, [id]);
      expect(binding.rows).toEqual([{ organization_id: org, receipt: inbox, resolved: org }]);
      await refused(() => db.query(`UPDATE public.outbound_calls SET context = jsonb_build_object('webhook_id', $1::uuid)
        WHERE id = $2`, [scoped, id]), '23514');
      await refused(() => db.query('UPDATE public.outbound_calls SET organization_id = $1 WHERE id = $2', [other, id]), '23514');
      expect((await lease(id)).rows).toEqual([{ organization_id: org, leased: true }]);
    }
    await refused(() => db.query(`INSERT INTO public.outbound_calls
      (call_type, target_type, target_id, method, url, workflow_run_step_id, context)
      SELECT call_type, target_type, target_id, method, url, workflow_run_step_id, context
      FROM public.outbound_calls WHERE id = $1`, [historical]), '23514');
    for (const id of [missing, unverified]) {
      await refused(() => lease(id), '23503');
      expect((await db.query('SELECT organization_id, lease_expires_at FROM public.outbound_calls WHERE id = $1', [id])).rows)
        .toEqual([{ organization_id: null, lease_expires_at: null }]);
    }
    await refused(() => direct(randomUUID(), 'provider', shared, null), '23503');
    await refused(() => jobA.enqueue(privateB, null), '23514');
    await refused(() => jobA.enqueue(shared, foreign), '23514');
    await refused(() => jobA.enqueue(shared, null, { organization_id: other }), '23514');
    for (const [column, value] of [['shipment_id', foreign], ['organization_id', other], ['target_id', privateB]]) {
      await db.query('SAVEPOINT valid_pair');
      await db.query('ALTER TABLE public.outbound_calls DISABLE TRIGGER trg_outbound_calls_tenant');
      await db.query(`UPDATE public.outbound_calls SET ${column} = $1 WHERE id = $2`, [value, jobA.id]);
      await db.query('ALTER TABLE public.outbound_calls ENABLE TRIGGER trg_outbound_calls_tenant');
      await refused(() => lease(jobA.id), '23514');
      await db.query('ROLLBACK TO valid_pair');
    }
    for (const { owner, id, enqueue } of jobs) {
      expect((await lease(id)).rows).toEqual([{ organization_id: owner, leased: true }]);
      const [fresh] = (await enqueue(shared, null, { organization_id: owner })).rows;
      expect(fresh.organization_id).toBe(owner);
      expect((await lease(fresh.id)).rows).toEqual([{ organization_id: owner, leased: true }]);
    }
  } finally {
    await db.query('ROLLBACK');
    await db.end();
  }
});
