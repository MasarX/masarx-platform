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
    await db.query('DROP TRIGGER a000_materialize_organization_id ON public.outbound_calls');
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
    const owners = async () => (await db.query(`SELECT
      (SELECT organization_id FROM public.webhook_inbox WHERE id = $1) AS inbox,
      (SELECT organization_id FROM public.outbound_calls WHERE id = $2) AS outbound,
      (SELECT organization_id FROM public.outbound_calls WHERE id = $3) AS deleted,
      (SELECT count(*)::int FROM public.outbound_calls WHERE id IN ($2, $3)) AS calls,
      (SELECT organization_id FROM public.webhook_inbox WHERE id = $4) AS scoped`,
    [inbox, call, deleted, scoped])).rows[0];

    expect(await owners()).toEqual({ inbox: null, outbound: null, deleted: null, calls: 2, scoped: org });
    for (const [table, id, change] of [
      ['webhook_inbox', inbox, 'organization_id = $1'],
      ['outbound_calls', call, 'organization_id = $1'],
      ['outbound_calls', call, "context = jsonb_build_object('organization_id', $1::uuid)"],
    ]) {
      await db.query('SAVEPOINT healthy');
      const changed = await db.query(`UPDATE public.${table} SET ${change} WHERE id = $2`, [other, id]);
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
  } finally {
    await db.query('ROLLBACK');
    await db.end();
  }
});
