const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../../scripts/ops/ci/cloud-pool-db-local');
const { getIntegrationFixtureProfile } = require('../helpers/integration-fixtures');

describe('public shipment tracking over Edge HTTP', () => {
  let db;
  let base;

  beforeAll(async () => {
    const { DATABASE_URL, SUPABASE_URL } = process.env;
    if (!DATABASE_URL || !SUPABASE_URL) {
      throw new Error('Tracking integration requires the isolated database and Edge stack');
    }
    assertLoopbackOnly({ DATABASE_URL, SUPABASE_URL }, 'tracking fixture');
    base = new URL(SUPABASE_URL);
    db = new Client({ connectionString: DATABASE_URL });
    await db.connect();
  });

  afterAll(async () => {
    await db?.end();
  });

  const post = (action, origin, body) => fetch(
    new URL(`/functions/v1/public-shipment-tracking/${action}`, base),
    {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        ...(origin ? { origin } : {}),
        'x-forwarded-for': '203.0.113.72',
      },
      body: JSON.stringify(body),
    },
  );

  test.each([
    ['missing', undefined, 'origin_required'],
    ['unlisted', `https://${randomUUID()}.example.invalid`, 'origin_not_allowed'],
  ])('rejects a lookup with a %s origin', async (_label, origin, code) => {
    const response = await post('lookup', origin, { reference: randomUUID() });
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ ok: false, error: { code } });
  });

  test('requires a challenge for lookup from an allowed origin', async () => {
    const response = await post('lookup', base.origin, { reference: randomUUID() });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'turnstile_required' },
    });
  });

  test('reopens a verified shipment session and records the view', async () => {
    const fixture = getIntegrationFixtureProfile();
    const { rows: [shipment] } = await db.query(
      `SELECT s.id, s.organization_id, s.client_id, s.sender_id, s.tracking_number, s.status
       FROM public.shipments s
       JOIN public.clients c ON c.id = s.client_id
       JOIN public.organizations o ON o.id = s.organization_id
       WHERE o.slug = $1 AND c.slug = $2
       ORDER BY s.created_at, s.id
       LIMIT 1`,
      [fixture.organizations.alpha.slug, fixture.clients.oneOne.slug],
    );
    if (!shipment) throw new Error('Expected a hosted tracking shipment fixture');

    const token = randomUUID();
    const sessionId = randomUUID();
    try {
      await db.query(
        `INSERT INTO public.tracking_sessions (
           id, organization_id, client_id, sender_id, shipment_id, token, expires_at
         ) VALUES ($1, $2, $3, $4, $5, $6, public.workflow_now() + interval '1 hour')`,
        [sessionId, shipment.organization_id, shipment.client_id, shipment.sender_id, shipment.id, token],
      );

      const response = await post('session', base.origin, { session_token: token });
      expect(response.status).toBe(200);
      expect(response.headers.get('access-control-allow-origin')).toBe(base.origin);
      await expect(response.json()).resolves.toMatchObject({
        ok: true,
        tracking: { shipment: { tracking_number: shipment.tracking_number, status: shipment.status } },
      });
      const { rows } = await db.query(
        `SELECT s.view_count, e.outcome
         FROM public.tracking_sessions s
         JOIN public.public_tracking_access_events e ON e.session_id = s.id
         WHERE s.id = $1 AND e.action_name = 'session'`,
        [sessionId],
      );
      expect(rows).toEqual([{ view_count: 1, outcome: 'rehydrated' }]);
    } finally {
      await db.query('DELETE FROM public.public_tracking_access_events WHERE session_id = $1', [sessionId]);
      await db.query('DELETE FROM public.tracking_sessions WHERE id = $1', [sessionId]);
    }
  });
});
