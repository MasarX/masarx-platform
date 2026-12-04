const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../../scripts/ops/ci/cloud-pool-db-local');
const { getIntegrationFixtureProfile } = require('../helpers/integration-fixtures');

test('concurrent plugin exports serialize a stale binding and re-read it after rollback', async () => {
  const { DATABASE_URL } = process.env;
  if (!DATABASE_URL) throw new Error('DATABASE_URL is required for plugin export');
  assertLoopbackOnly({ DATABASE_URL }, 'plugin export fixture');

  const first = new Client({ connectionString: DATABASE_URL });
  const second = new Client({ connectionString: DATABASE_URL });
  const pluginId = randomUUID();
  const versionId = randomUUID();
  const mappingId = randomUUID();
  const sourceId = randomUUID();
  const previousToken = randomUUID();
  const staleToken = randomUUID();
  const key = `export-${pluginId}`;
  const baseUrl = 'https://example.test';
  const { slug } = getIntegrationFixtureProfile().organizations.alpha;

  const exportHandoff = async (db) => {
    const { rows: [row] } = await db.query(
      'SELECT api.integration_plugin_export_handoff_v1($1, $2) AS receipt', [versionId, baseUrl],
    );
    return row.receipt;
  };

  await first.connect();
  let pending;
  try {
    await first.query('BEGIN');
    const { rows: [org] } = await first.query('SELECT id FROM public.organizations WHERE slug = $1', [slug]);
    if (!org) throw new Error('Expected the hosted fixture organization');
    await first.query(
      `INSERT INTO public.mapping_configs (id, mapping_type, mapping_key, mapping_config, mapping_version)
       VALUES ($1, 'provider_response', $2, '{}'::jsonb, 1)`, [mappingId, key],
    );
    await first.query(
      'INSERT INTO public.integration_plugins (id, organization_id, plugin_key, name) VALUES ($1, $2, $3, $3)',
      [pluginId, org.id, key],
    );
    await first.query(
      'INSERT INTO public.integration_plugin_versions (id, plugin_id, organization_id, version_no) VALUES ($1, $2, $3, 1)',
      [versionId, pluginId, org.id],
    );
    await first.query(
      `INSERT INTO public.webhook_sources
         (id, organization_id, source_identifier, name, provider_type, auth_token, mapping_config_id)
       VALUES ($1, $2, $3, $3, 'generic', $4, $5)`, [sourceId, org.id, key, previousToken, mappingId],
    );
    await first.query(
      `INSERT INTO public.integration_plugin_bindings
         (plugin_version_id, organization_id, scope_type, scope_id, binding_type,
          runtime_resource_type, runtime_resource_id, activation_payload)
       VALUES ($1, $2, 'tenant', $2, 'webhook_source', 'webhook_sources', $3,
               jsonb_build_object('issued_token', $4::text))`, [versionId, org.id, sourceId, staleToken],
    );
    await first.query('COMMIT');

    await second.connect();
    for (const db of [first, second]) {
      await db.query('BEGIN');
      await db.query("SET LOCAL statement_timeout = '6s'");
      await db.query("SELECT set_config('request.jwt.claims', '{\"role\":\"service_role\"}', true)");
    }
    const { rows: [{ pid }] } = await second.query('SELECT pg_backend_pid() AS pid');
    const initial = await exportHandoff(first);
    expect(initial).toMatchObject({
      ok: true, plugin_version_id: versionId, endpoint: `${baseUrl}/functions/v1/webhook-receiver`,
    });
    expect(typeof initial.token === 'string' && initial.token !== previousToken && initial.token !== staleToken).toBe(true);

    pending = Promise.allSettled([exportHandoff(second)]);
    const blockedUntil = Date.now() + 5_000;
    let blocked = false;
    while (!blocked && Date.now() < blockedUntil) {
      const { rows: [lock] } = await first.query(
        'SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked', [pid],
      );
      blocked = lock.blocked;
      // eslint-disable-next-line no-restricted-syntax -- Pace the pg_blocking_pids poll until the lock is observed or the deadline expires.
      if (!blocked) await delay(25);
    }
    expect(blocked).toBe(true);
    await first.query('ROLLBACK');

    const [outcome] = await pending;
    if (outcome.status === 'rejected') throw outcome.reason;
    const resumed = outcome.value;
    expect(resumed).toMatchObject({
      ok: true, plugin_version_id: versionId, endpoint: initial.endpoint,
    });
    expect(typeof resumed.token === 'string' && resumed.token !== initial.token).toBe(true);
    const { rows } = await second.query(
      `SELECT extensions.crypt($2::text, source.auth_token_hash) = source.auth_token_hash AS valid,
              binding.activation_payload->>'issued_token' = $2 AS bound
         FROM public.webhook_sources AS source
         JOIN public.integration_plugin_bindings AS binding ON binding.runtime_resource_id = source.id
        WHERE source.id = $1 AND binding.plugin_version_id = $3`,
      [sourceId, resumed.token, versionId],
    );
    expect(rows).toEqual([{ valid: true, bound: true }]);
  } finally {
    try {
      await first.query('ROLLBACK');
      await pending;
      await second.end();
      await first.query('DELETE FROM public.integration_plugin_bindings WHERE plugin_version_id = $1', [versionId]);
      await first.query('DELETE FROM public.integration_plugin_versions WHERE id = $1', [versionId]);
      await first.query('DELETE FROM public.integration_plugins WHERE id = $1', [pluginId]);
      await first.query('DELETE FROM public.webhook_sources WHERE id = $1', [sourceId]);
      await first.query('DELETE FROM public.mapping_configs WHERE id = $1', [mappingId]);
    } finally {
      await first.end();
    }
  }
});
