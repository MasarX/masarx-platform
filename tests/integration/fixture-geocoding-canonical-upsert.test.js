const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../scripts/ops/ci/cloud-pool-db-local');
const { upsertSettingValue } = require('../../scripts/tests/bootstrap/lib/integration-fixtures');
const { getIntegrationFixtureProfile } = require('./helpers/integration-fixtures');

test('writes a synthetic client geocoding override to the canonical version and cache', async () => {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) throw new Error('DATABASE_URL is required for the geocoding fixture contract');
  assertLoopbackOnly({ DATABASE_URL: connectionString }, 'geocoding fixture');

  const client = new Client({ connectionString });
  const scopeId = randomUUID();
  const { slug } = getIntegrationFixtureProfile().organizations.alpha;

  await client.connect();
  try {
    await client.query('BEGIN');
    const { rowCount } = await client.query(`
      INSERT INTO public.clients (id, organization_id, name, slug, status)
      SELECT $1, id, 'Synthetic geocoding client', $2, 'active'
      FROM public.organizations WHERE slug = $3
    `, [scopeId, `geocoding-${scopeId}`, slug]);
    if (rowCount !== 1) throw new Error('Expected one hosted fixture organization');

    const { rows: [defaults] } = await client.query(`
      SELECT version.value, version.schema_version
      FROM public.settings AS settings
      JOIN public.settings_versions AS version
        ON version.id = settings.settings_version_id AND version.scope_hash = settings.scope_hash
      WHERE settings.category = 'geocoding_policy' AND settings.scope_type = 'global' AND settings.scope_id IS NULL
    `);
    if (!defaults) throw new Error('Expected a canonical global geocoding policy');
    const value = { ...defaults.value, provider_priority: [] };
    delete value.enabled;
    await upsertSettingValue(client, {
      category: 'geocoding_policy', scopeType: 'client', scopeId, value, schemaVersion: defaults.schema_version,
    });

    const { rows } = await client.query(`
      SELECT settings.cached_value, version.value, version.effective_until
      FROM public.settings AS settings
      JOIN public.settings_versions AS version
        ON version.id = settings.settings_version_id AND version.scope_hash = settings.scope_hash
      WHERE settings.category = 'geocoding_policy' AND settings.scope_type = 'client' AND settings.scope_id = $1
    `, [scopeId]);
    expect(rows).toEqual([{ cached_value: value, value, effective_until: null }]);
  } finally {
    try {
      await client.query('ROLLBACK');
    } finally {
      await client.end();
    }
  }
});
