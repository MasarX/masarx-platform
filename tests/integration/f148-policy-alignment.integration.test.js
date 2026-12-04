const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../scripts/ops/ci/cloud-pool-db-local');
const { upsertSettingValue } = require('../../scripts/tests/bootstrap/lib/integration-fixtures');
const { getIntegrationFixtureProfile } = require('./helpers/integration-fixtures');
const { createUser, setAuthContext, withFixtureAdminContext } = require('./helpers/tenant-utils');

test('a tenant fleet write deny takes precedence without removing Fleet read access', async () => {
  const { DATABASE_URL } = process.env;
  if (!DATABASE_URL) throw new Error('DATABASE_URL is required for Fleet policy alignment');
  assertLoopbackOnly({ DATABASE_URL }, 'Fleet policy fixture');

  const db = new Client({ connectionString: DATABASE_URL });
  const { slug } = getIntegrationFixtureProfile().organizations.alpha;
  await db.connect();
  try {
    await db.query('BEGIN');
    const { rows: [org] } = await db.query('SELECT id FROM public.organizations WHERE slug = $1', [slug]);
    if (!org) throw new Error('Expected the hosted fixture organization');
    const { rows: [policy] } = await db.query(`
      SELECT resolved.policy AS value,
             (SELECT version FROM public.schema_registry WHERE category = 'access_control_policy'
                AND is_active ORDER BY version DESC LIMIT 1) AS schema_version
        FROM public.resolve_access_control_policy_v1('tenant', $1::uuid, FALSE) AS resolved
    `, [org.id]);
    if (!policy?.value || !Number.isInteger(policy.schema_version)) throw new Error('Expected the approved access control policy');
    const userId = await createUser(db, org.id, `fleet-${randomUUID()}@example.test`, {
      provisionRbac: false,
    });
    await setAuthContext(db, userId, { organization_id: org.id, access_scope_type: 'tenant' });

    const permissions = async () => {
      const { rows: [result] } = await db.query(`
        SELECT public.user_has_capability_v1('fleet.read', 'tenant', $1::uuid) AS can_read,
               public.user_has_capability_v1('fleet.write', 'tenant', $1::uuid) AS can_write
      `, [org.id]);
      return result;
    };
    expect(await permissions()).toEqual({ can_read: true, can_write: true });

    await withFixtureAdminContext(db, (admin) => upsertSettingValue(admin, {
      category: 'access_control_policy',
      scopeType: 'tenant',
      scopeId: org.id,
      value: {
        ...policy.value,
        denies: [...(policy.value.denies ?? []), { capability_key: 'fleet.write' }],
      },
      schemaVersion: policy.schema_version,
    }));
    expect(await permissions()).toEqual({ can_read: true, can_write: false });

    const { rows: [readback] } = await db.query(
      "SELECT api.ui_list_resource_v1('vehicle_create_form_schema', '{\"is_active\":true}', 10, 0, NULL) AS result",
    );
    expect(readback.result.items).toHaveLength(1);
  } finally {
    try {
      await db.query('ROLLBACK');
    } finally {
      await db.end();
    }
  }
});
