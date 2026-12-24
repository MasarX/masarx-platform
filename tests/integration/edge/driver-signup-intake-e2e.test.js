const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../../scripts/ops/ci/cloud-pool-db-local');
const { upsertSettingValue } = require('../../../scripts/tests/bootstrap/lib/integration-fixtures');
const { getIntegrationFixtureProfile } = require('../helpers/integration-fixtures');

describe('driver signup intake rejections', () => {
  let db;
  let base;
  let restorePolicy;

  // Jest records hook failures separately, so restoration cannot replace a request failure.
  afterEach(async () => {
    const restore = restorePolicy;
    restorePolicy = undefined;
    if (!restore) return;
    try {
      await restore();
    } catch {
      throw new Error('Failed to restore driver signup fixture policy');
    }
  });

  beforeAll(async () => {
    const { DATABASE_URL, SUPABASE_URL } = process.env;
    if (!DATABASE_URL?.trim() || !SUPABASE_URL?.trim()) {
      throw new Error('Driver signup integration requires the isolated database and Edge stack');
    }
    assertLoopbackOnly({ DATABASE_URL, SUPABASE_URL }, 'driver signup fixture');
    base = new URL(SUPABASE_URL);
    if (!['http:', 'https:'].includes(base.protocol)) throw new Error('SUPABASE_URL must be an HTTP URL');
    db = new Client({ connectionString: DATABASE_URL });
    await db.connect();
  });

  afterAll(async () => {
    await db?.end();
  });

  async function expectSignupRejection({ label, origin, entryKey, status, code }) {
    const email = `driver-${randomUUID()}@example.invalid`;
    // Kong logs status and timing for tagged requests; CI keeps those rows when an integration file fails (#2148).
    const requestId = randomUUID();
    const startedAt = new Date().toISOString();
    // A diagnostic bound well under the Jest timeout. One signal covers the headers and the body,
    // so a stall in either phase names the phase and its window.
    const signal = AbortSignal.timeout(15_000);
    const bounded = async (phase, read) => {
      try {
        return await read();
      } catch (error) {
        if (error?.name !== 'TimeoutError') throw error;
        throw new Error(`driver-signup-intake ${label} got no response ${phase} within 15 s `
          + `(started ${startedAt}, aborted ${new Date().toISOString()}, request ${requestId})`, { cause: error });
      }
    };
    const response = await bounded('headers', () => fetch(new URL('/functions/v1/driver-signup-intake', base), {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.41',
        'x-masarx-test-request-id': requestId,
        ...(origin ? { origin } : {}),
      },
      body: JSON.stringify({
        entry_key: entryKey,
        email,
        full_name: 'Synthetic driver',
        organization_name: 'Synthetic carrier',
        capabilities_requested: ['fragile'],
      }),
    }));

    expect(response.status).toBe(status);
    await expect(bounded('body', () => response.json())).resolves.toMatchObject({ ok: false, error: { code } });
    const { rows } = await db.query(
      'SELECT id FROM public.marketplace_participant_requests WHERE lower(email) = $1', [email],
    );
    expect(rows).toEqual([]);
  }

  test.each([
    ['missing origin', undefined, 'origin_required'],
    ['unlisted origin', `https://${randomUUID()}.example.invalid`, 'origin_not_allowed'],
  ])('rejects %s before creating a driver application', async (label, origin, code) => {
    await expectSignupRejection({ label, origin, status: 403, code });
  });

  test('rejects an allowed origin without a challenge response before creating a driver application', async () => {
    const { slug } = getIntegrationFixtureProfile().organizations.alpha;
    const { rows: [organization] } = await db.query('SELECT id FROM public.organizations WHERE slug = $1', [slug]);
    if (!organization) throw new Error('Expected a hosted fixture organization');

    const category = 'marketplace_compliance_policy';
    const { rows: [policy] } = await db.query(`
      SELECT version.value, version.schema_version
      FROM public.settings AS settings
      JOIN public.settings_versions AS version
        ON version.id = settings.settings_version_id AND version.scope_hash = settings.scope_hash
      WHERE settings.category = $1 AND settings.scope_type = 'global' AND settings.scope_id IS NULL
    `, [category]);
    if (!policy) throw new Error('Expected a canonical marketplace compliance policy');

    const entryKey = `driver-${randomUUID()}`;
    const setting = { category, scopeType: 'global', schemaVersion: policy.schema_version };
    // The Edge request resolves the entry in a separate database session.
    await upsertSettingValue(db, {
      ...setting,
      value: {
        ...policy.value,
        public_entries: {
          ...policy.value.public_entries,
          [entryKey]: {
            enabled: true,
            public: true,
            organization_id: organization.id,
            participant_type_key: 'freelancer_driver',
          },
        },
      },
      changeReason: 'Driver signup rejection fixture',
    });
    restorePolicy = () => upsertSettingValue(db, {
      ...setting, value: policy.value, changeReason: 'Restore driver signup fixture policy',
    });
    await expectSignupRejection({
      label: 'allowed origin without a challenge response', origin: base.origin, entryKey, status: 400, code: 'turnstile_required',
    });
  });
});
