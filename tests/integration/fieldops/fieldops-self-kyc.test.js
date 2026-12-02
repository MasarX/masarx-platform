const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../../scripts/ops/ci/cloud-pool-db-local');
const { upsertSettingValue } = require('../../../scripts/tests/bootstrap/lib/integration-fixtures');
const { getIntegrationFixtureProfile } = require('../helpers/integration-fixtures');

test('a driver can submit a pre-shift attestation and only that driver can read it back', async () => {
  const { DATABASE_URL } = process.env;
  if (!DATABASE_URL) throw new Error('FieldOps integration requires the isolated database');
  assertLoopbackOnly({ DATABASE_URL }, 'FieldOps self KYC fixture');
  const db = new Client({ connectionString: DATABASE_URL });
  const driverId = randomUUID();
  const otherDriverId = randomUUID();

  await db.connect();
  try {
    await db.query('BEGIN');
    const { slug } = getIntegrationFixtureProfile().organizations.alpha;
    const { rows: [org] } = await db.query('SELECT id FROM public.organizations WHERE slug = $1', [slug]);
    if (!org) throw new Error('Expected a hosted FieldOps organization fixture');

    await upsertSettingValue(db, {
      category: 'access_control_policy',
      scopeType: 'tenant',
      scopeId: org.id,
      value: {
        capabilities: [{ key: 'kyc.write' }],
        roles: [{ key: 'driver', capability_keys: ['kyc.write'] }],
        assignments: { user_type: { driver: ['driver'] } },
      },
      changeReason: 'FieldOps self KYC submission fixture',
    });
    await db.query(
      `INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
       SELECT id, $1, id::text || '@example.invalid', 'Synthetic driver', 'driver', 'active', 'tenant'
       FROM unnest($2::uuid[]) AS driver(id)`,
      [org.id, [driverId, otherDriverId]],
    );

    const setActor = (id) => db.query("SELECT set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ role: 'authenticated', sub: id, organization_id: org.id }),
    ]);
    await setActor(driverId);
    await db.query('SET LOCAL ROLE authenticated');
    const attestation = { shift_id: randomUUID(), health_ok: true };
    const { rows: [{ receipt }] } = await db.query(
      `SELECT api.ui_execute_self_kyc_v1(
         'driver_self_kyc.pre_shift', 'driver_self_kyc', ARRAY[]::uuid[], NULL, 0, $1, $2, $3
       ) AS receipt`,
      [{ category: 'pre_shift', payload: attestation }, randomUUID(), driverId],
    );
    expect(receipt).toMatchObject({
      ok: true, status: 'submitted', category: 'pre_shift', submission_id: expect.any(String),
    });

    const readSubmission = () => db.query(
      'SELECT id, user_id, event_type, result, submission FROM api.driver_self_kyc WHERE id = $1',
      [receipt.submission_id],
    );
    await expect(readSubmission()).resolves.toMatchObject({
      rows: [{
        id: receipt.submission_id,
        user_id: driverId,
        event_type: 'self_kyc_pre_shift',
        result: receipt,
        submission: attestation,
      }],
    });

    await setActor(otherDriverId);
    await expect(readSubmission()).resolves.toMatchObject({ rows: [] });
  } finally {
    try {
      await db.query('ROLLBACK');
    } finally {
      await db.end();
    }
  }
});
