const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../scripts/ops/ci/cloud-pool-db-local');
const { getIntegrationFixtureProfile } = require('./helpers/integration-fixtures');
const { createUser, setAuthContext } = require('./helpers/tenant-utils');

test('Console client readiness reports a missing default for the selected client', async () => {
  const { DATABASE_URL } = process.env;
  if (!DATABASE_URL) throw new Error('DATABASE_URL is required for onboarding readiness');
  assertLoopbackOnly({ DATABASE_URL }, 'onboarding readiness fixture');

  const db = new Client({ connectionString: DATABASE_URL });
  const profile = getIntegrationFixtureProfile();
  await db.connect();
  try {
    await db.query('BEGIN');
    const { rows: [fixture] } = await db.query(`
      SELECT org.id AS organization_id, client.id AS client_id, setting.category
        FROM public.organizations AS org
        JOIN public.clients AS client ON client.organization_id = org.id AND client.slug = $2
        JOIN public.settings AS setting ON setting.scope_type = 'client' AND setting.scope_id = client.id
        JOIN public.onboarding_policy_categories_v1(public.resolve_saas_onboarding_policy_v1(), 'client') AS required
          ON required.category = setting.category
       WHERE org.slug = $1
       ORDER BY setting.category
       LIMIT 1
    `, [profile.organizations.alpha.slug, profile.clients.oneOne.slug]);
    if (!fixture) throw new Error('Expected a required default in the hosted client fixture');

    const { organization_id: organizationId, client_id: clientId, category } = fixture;
    const userId = await createUser(db, organizationId, `readiness-${randomUUID()}@example.test`);
    await setAuthContext(db, userId, { organization_id: organizationId, access_scope_type: 'tenant' });
    const readReadiness = async () => {
      const { rows: [row] } = await db.query(
        "SELECT api.ui_get_onboarding_readiness_v1('client', $1) AS readiness", [clientId],
      );
      return row.readiness;
    };
    const baseline = await readReadiness();
    expect(baseline).toMatchObject({ scope_type: 'client', scope_id: clientId, organization_id: organizationId });

    await db.query('SAVEPOINT before_missing_default');
    await db.query('RESET ROLE');
    const removed = await db.query(`
      DELETE FROM public.settings WHERE scope_type = 'client' AND scope_id = $1 AND category = $2
    `, [clientId, category]);
    await setAuthContext(db, userId, { organization_id: organizationId, access_scope_type: 'tenant' });
    if (removed.rowCount !== 1) throw new Error('Expected one scoped fixture setting');
    const incomplete = await readReadiness();
    const missing = {
      severity: 'blocking',
      component: 'settings_defaults',
      code: 'missing_scope_default',
      category,
    };
    expect(incomplete.settings_defaults.present_count).toBe(baseline.settings_defaults.present_count - 1);
    expect(incomplete.blocking_findings).toContainEqual(expect.objectContaining(missing));

    await db.query('ROLLBACK TO SAVEPOINT before_missing_default');
    const readback = await readReadiness();
    expect(readback.settings_defaults.present_count).toBe(baseline.settings_defaults.present_count);
    expect(readback.settings_defaults.missing_categories).not.toContain(category);
    expect(readback.blocking_findings).not.toContainEqual(expect.objectContaining(missing));
  } finally {
    try {
      await db.query('ROLLBACK');
    } finally {
      await db.end();
    }
  }
});
