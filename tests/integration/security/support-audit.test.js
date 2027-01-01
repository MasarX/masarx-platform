const { randomUUID } = require('node:crypto');
const { assertEnv } = require('../../utils/test-env');
const { createAuthenticatedAal2FixtureToken } = require('../helpers/authenticated-aal2-fixture');
const { pool, createOrganization, createUser } = require('../helpers/tenant-utils');

assertEnv(['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'DATABASE_URL', 'INTEGRATION_TEST_JWT_SECRET'], 'JIT audit');
afterAll(() => pool.end());

async function rpc(userId, name, args, trace = randomUUID(), status = 200) {
  const response = await fetch(new URL('/rest/v1/rpc/' + name + '_v1', process.env.SUPABASE_URL), {
    method: 'POST',
    headers: {
      apikey: process.env.SUPABASE_ANON_KEY,
      Authorization: 'Bearer ' + createAuthenticatedAal2FixtureToken({ userId }),
      'Content-Profile': 'api',
      'Content-Type': 'application/json',
      'X-Correlation-Id': trace,
    },
    signal: AbortSignal.timeout(5000),
    body: JSON.stringify(args),
  });
  expect(response.status).toBe(status);
  return response.json();
}

test('each rejected support POST commits one scoped denial without changing the ledger or visits', async () => {
  const { id: home } = await createOrganization(pool, 'JIT platform');
  const { id: org } = await createOrganization(pool, 'JIT tenant');
  const user = (id, accessScopeType) => createUser(pool, id, randomUUID() + '@example.test', { accessScopeType });
  const staff = await user(home, 'platform');
  const reviewer = await user(home, 'platform');
  const admin = await user(org, 'tenant');
  const member = await user(org, 'tenant');
  const args = { organization_id: org, reason: 'Case 32', ticket_reference: 'T-32', minutes: 15 };
  const state = async () => (await pool.query(`
    SELECT (SELECT jsonb_agg(r ORDER BY id) FROM public.tenant_support_access_requests r WHERE organization_id = $1) requests,
      (SELECT jsonb_agg(s ORDER BY id) FROM public.tenant_support_sessions s WHERE organization_id = $1) visits
  `, [org])).rows;

  async function denied(actor, name, payload, scope, message, status = 403, visit = null) {
    const before = await state();
    const trace = randomUUID();
    const error = await rpc(actor, name, payload, trace, status);
    expect(error).toEqual({ ok: false, message, code: message === 'support_access_view_only' ? 'PT403' : { 403: '42501', 400: '22023', 404: 'P0002' }[status],
      details: null, hint: null });
    // A separate connection can see only evidence committed by the HTTP transaction.
    const { rows } = await pool.query(`SELECT actor_user_id, organization_id, reason, support_session_id FROM public.audit_events
      WHERE correlation_id = $1 AND outcome = 'denied'`, [trace]);
    expect(rows).toEqual([{ actor_user_id: actor, organization_id: scope, reason: message, support_session_id: visit }]);
    expect(await state()).toEqual(before);
  }

  const missing = { ...args, organization_id: randomUUID() };
  await denied(staff, 'support_access_request', { p_args: { ...missing, resource_scopes: ['tenant.export'] } }, home, 'support_access_scope_denied');
  for (const malformed of [{ organization_id: 'bad' }, { minutes: 'bad' }]) {
    await denied(admin, 'support_access_request', { p_args: malformed }, org, 'platform_staff_required: organizations.write');
  }
  await denied(staff, 'support_access_start', { p_args: missing }, home, 'tenant_not_available', 404);
  await denied(staff, 'tenant_lifecycle_change', { p_args: missing }, home, 'tenant_not_found', 404);
  await denied(staff, 'support_access_start', { p_args: { ...args, reason: '' } }, home, 'reason_required', 400);
  await denied(staff, 'support_access_start', { p_args: { ...args, minutes: 0 } }, home, 'support_session_length_not_allowed', 400);
  await denied(staff, 'support_access_start', { p_args: args }, org, 'support_access_request_not_approved');
  for (const resource_scopes of [['tenant.export'], ['support.read', 'support.write']]) {
    await denied(staff, 'support_access_request', { p_args: { ...args, resource_scopes } }, org, 'support_access_scope_denied');
  }
  const grant = { ...args, on_behalf_of_user_id: member, resource_scopes: ['support.read', 'support.write'], allow_changes: true };
  const request = await rpc(staff, 'support_access_request', { p_args: grant });
  const key = { p_request_id: request.request_id };
  const approval = { ...key, p_on_behalf_of_user_id: member };
  await denied(staff, 'support_access_approve', approval, org, 'support_access_request_not_pending');
  expect(await rpc(reviewer, 'support_access_approve', approval)).toMatchObject({ status: 'approved' });
  await denied(reviewer, 'support_access_start_approved', key, home, 'support_access_request_not_approved');
  await denied(staff, 'support_access_start', { p_args: { ...grant, on_behalf_of_user_id: admin } },
    org, 'support_identity_mismatch');
  const { session } = await rpc(staff, 'support_access_start_approved', key);
  expect(session).toMatchObject({ allow_changes: true, on_behalf_of_user_id: member });
  expect(session.requested_resource_scopes).toEqual(grant.resource_scopes);
  await denied(admin, 'support_access_revoke', { p_organization_id: home }, org, 'support_access_revoke_denied');
  expect(await rpc(admin, 'support_access_revoke', { p_organization_id: org })).toMatchObject({ sessions_ended: 1 });
  const { rows } = await pool.query(`SELECT actor_user_id, authorization_mode, on_behalf_of_user_id, support_session_id, allow_changes
    FROM public.audit_events WHERE organization_id = $1 AND action = 'tenant_support_sessions.ended' AND resource_id = $2`,
    [org, session.id]);
  expect(rows).toEqual([{ actor_user_id: admin, authorization_mode: 'direct', on_behalf_of_user_id: null,
    support_session_id: null, allow_changes: false }]);
  await denied(staff, 'support_access_start_approved', key, org, 'support_access_request_not_approved');

  const read = await rpc(staff, 'support_access_request', { p_args: args });
  const readKey = { p_request_id: read.request_id };
  await rpc(reviewer, 'support_access_approve', readKey);
  const { session: visit } = await rpc(staff, 'support_access_start_approved', readKey);
  expect(visit.requested_resource_scopes).toEqual(['support.read']);
  for (const [name, payload] of [['start_approved', readKey], ['start', { p_args: args }],
    ['request', { p_args: args }], ['approve', readKey]]) {
    await denied(staff, 'support_access_' + name, payload, org, 'support_access_view_only', 403, visit.id);
  }
  await rpc(staff, 'support_access_end', { p_session_id: visit.id });

  // An approval expiring before consumption fails inside the nested start.
  const plain = await rpc(staff, 'support_access_request', { p_args: args });
  const expired = { p_request_id: plain.request_id };
  await denied(staff, 'support_access_approve', expired, org, 'support_access_request_not_pending');
  expect(await rpc(reviewer, 'support_access_approve', expired)).toMatchObject({ status: 'approved' });
  await pool.query(`UPDATE public.tenant_support_access_requests SET created_at = now() - interval '1 hour' WHERE id = $1`,
    [plain.request_id]);
  await denied(staff, 'support_access_start_approved', expired, org, 'support_access_request_not_approved');
});
