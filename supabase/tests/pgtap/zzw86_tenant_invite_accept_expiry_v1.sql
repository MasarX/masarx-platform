SET search_path TO public, pgtap, extensions, pg_temp;

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(16);

SELECT ok(
  NOT has_function_privilege('anon', 'api.tenant_user_invite_accept_v1(uuid)', 'EXECUTE'),
  'anonymous users cannot execute the invite acceptance RPC'
);

DO $$
DECLARE
  v_org UUID := gen_random_uuid();
  v_user UUID := gen_random_uuid();
  v_other_org UUID := gen_random_uuid();
  v_other_user UUID := gen_random_uuid();
  v_node UUID;
  v_role UUID;
BEGIN
  INSERT INTO public.organizations (id, name, slug, billing_status)
  VALUES
    (v_org, 'Synthetic Invite Tenant', 'invite-tenant-' || v_org::text, 'active'),
    (v_other_org, 'Synthetic Other Tenant', 'invite-tenant-' || v_other_org::text, 'active');

  INSERT INTO public.users (
    id, organization_id, email, full_name, user_type, status, access_scope_type
  ) VALUES
    (v_user, v_org, 'invite-' || v_user::text || '@example.invalid',
     'Synthetic Invitee', 'ops_admin', 'invited', 'tenant'),
    (v_other_user, v_other_org, 'invite-' || v_other_user::text || '@example.invalid',
     'Synthetic Other Invitee', 'ops_admin', 'invited', 'tenant');

  WITH roles AS (
    INSERT INTO public.rbac_roles (organization_id, key, name, is_active)
    VALUES
      (v_org, 'invite_zulu', 'Permanent', true),
      (v_org, 'invite_alpha', 'Time bounded', true),
      (v_org, 'invite_inactive', 'Inactive', false),
      (v_org, 'invite_future', 'Future', true),
      (v_org, 'invite_expired', 'Expired', true),
      (v_org, 'invite_revoked', 'Revoked', true),
      (v_other_org, 'invite_pending', 'Pending', true)
    RETURNING id, organization_id, key
  )
  INSERT INTO public.rbac_user_role_assignments (
    organization_id, user_id, role_id, assigned_at, effective_from, effective_to, revoked_at
  )
  SELECT r.organization_id, CASE WHEN r.organization_id = v_org THEN v_user ELSE v_other_user END,
         r.id, now() - interval '1 day',
         CASE WHEN r.key IN ('invite_future', 'invite_pending') THEN now() + interval '1 hour'
              WHEN r.key = 'invite_expired' THEN now() - interval '1 hour' ELSE now() END,
         CASE WHEN r.key = 'invite_expired' THEN now()
              WHEN r.key = 'invite_alpha' THEN now() + interval '1 hour' END,
         CASE WHEN r.key = 'invite_revoked' THEN now() END
    FROM roles r;

  -- ACC-04 forbids node assignments until ACC-02 installs the hierarchy guards.
  IF NOT EXISTS (
    SELECT FROM pg_constraint WHERE conrelid = 'public.rbac_user_role_assignments'::regclass
      AND conname = 'rbac_user_role_assignments_unscoped_ck'
  ) THEN
    INSERT INTO public.hierarchy_nodes (organization_id, node_type, node_key, label_en, label_ar)
    VALUES (v_org, 'region', 'invite_region', 'Invite region', 'منطقة الدعوة') RETURNING id INTO v_node;
    INSERT INTO public.rbac_roles (organization_id, key, name)
    VALUES (v_org, 'invite_scoped', 'Scoped') RETURNING id INTO v_role;
    INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, scope_node_id)
    VALUES (v_org, v_user, v_role, v_node);
  END IF;

  PERFORM set_config('test.invite_user', v_user::text, true);
  PERFORM set_config('test.other_invite_user', v_other_user::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object(
    'sub', v_user, 'role', 'authenticated', 'organization_id', v_org
  )::text, true);
END $$;

SET LOCAL ROLE authenticated;

SELECT throws_ok(
  $$SELECT public.ui_me_v1()$$,
  'P0001',
  'ui_me_v1 requires an active Console user profile',
  'identity hydration requires explicit invite acceptance'
);

SELECT throws_ok(
  format('SELECT api.tenant_user_invite_accept_v1(%L::uuid)', current_setting('test.other_invite_user')),
  '42501',
  'tenant_user_invite_accept_v1 cannot accept another user invite',
  'authenticated invitee cannot accept another tenant user invitation'
);

SELECT throws_ok(
  $$SELECT api.tenant_user_invite_accept_v1()$$,
  'PT410',
  'tenant_user_invite:expired',
  'an invited profile without a matching Auth invitation cannot be accepted'
);

RESET ROLE;

INSERT INTO auth.users (id, email, aud, role, invited_at)
SELECT id, email, 'authenticated', 'authenticated', clock_timestamp() - interval '25 hours'
FROM public.users
WHERE id = current_setting('test.invite_user')::uuid;

SET LOCAL ROLE authenticated;

SELECT throws_ok(
  $$SELECT api.tenant_user_invite_accept_v1()$$,
  'PT410',
  'tenant_user_invite:expired',
  'an authenticated recipient cannot accept a 25-hour-old invitation'
);

RESET ROLE;

SELECT is(
  (SELECT status FROM public.users WHERE id = current_setting('test.invite_user')::uuid),
  'invited',
  'expired acceptance leaves the recipient invited'
);

UPDATE auth.users SET invited_at = clock_timestamp() - interval '23 hours'
WHERE id = current_setting('test.invite_user')::uuid;

INSERT INTO auth.users (id, email, aud, role, invited_at)
SELECT id, email, 'authenticated', 'authenticated', now()
FROM public.users WHERE id = current_setting('test.other_invite_user')::uuid;

CREATE TEMP TABLE invite_assignments_before AS
SELECT * FROM public.rbac_user_role_assignments
WHERE user_id IN (current_setting('test.invite_user')::uuid, current_setting('test.other_invite_user')::uuid);

SET LOCAL ROLE authenticated;

CREATE TEMP TABLE invite_receipts AS
SELECT auth.uid() AS user_id, '["invite_alpha","invite_zulu"]'::jsonb AS expected_keys,
       api.tenant_user_invite_accept_v1(current_setting('test.invite_user')::uuid) AS receipt;

SELECT is(
  (SELECT receipt->>'accepted' FROM invite_receipts),
  'true',
  'the same authenticated recipient can accept a 23-hour-old invitation'
);

SELECT is(api.tenant_user_invite_accept_v1()->>'accepted', 'false', 'replay is a no-op');

RESET ROLE;
SELECT set_config('request.jwt.claim.sub', id::text, true),
       set_config('request.jwt.claims', jsonb_build_object(
         'sub', id, 'role', 'authenticated', 'organization_id', organization_id
       )::text, true)
FROM public.users WHERE id = current_setting('test.other_invite_user')::uuid;

SET LOCAL ROLE authenticated;
INSERT INTO invite_receipts
SELECT auth.uid(), '[]'::jsonb, api.tenant_user_invite_accept_v1();

SELECT is(
  (SELECT receipt->>'accepted' FROM invite_receipts WHERE user_id = auth.uid()),
  'true', 'a recipient with only a future grant can still accept'
);

RESET ROLE;

SELECT is(
  jsonb_build_array(i.receipt->'user_id', i.receipt->'organization_id', i.receipt->'status', i.receipt->'role_keys'),
  jsonb_build_array(u.id, u.organization_id, 'active', i.expected_keys),
  'active recipient receipt reports exactly ' || i.expected_keys::text
)
FROM invite_receipts i JOIN public.users u ON u.id = i.user_id;

-- Scalar subqueries also reject duplicate evidence after replay.
SELECT is(
  (SELECT jsonb_build_array(d.id, d.organization_id, d.correlation_id, d.decision_inputs->'role_keys')
     FROM public.decision_log d
    WHERE d.resource_type = 'user' AND d.resource_id = u.id
      AND d.decision_point = 'tenant_user_invite_accept_v1' AND d.decision_outcome = 'accepted'),
  jsonb_build_array(i.receipt->'decision_id', u.organization_id, i.receipt->'correlation_id', i.expected_keys),
  'one matching acceptance decision reports exactly ' || i.expected_keys::text
)
FROM invite_receipts i JOIN public.users u ON u.id = i.user_id;

SELECT is(
  (SELECT jsonb_build_array(e.organization_id, e.correlation_id, e.payload->'role_keys')
     FROM public.domain_events e
    WHERE e.resource_type = 'user' AND e.resource_id = u.id AND e.event_type = 'user.invite_accepted'),
  jsonb_build_array(u.organization_id, i.receipt->'correlation_id', i.expected_keys),
  'one matching acceptance event reports exactly ' || i.expected_keys::text
)
FROM invite_receipts i JOIN public.users u ON u.id = i.user_id;

SELECT set_eq(
  $$SELECT a.* FROM public.rbac_user_role_assignments a JOIN invite_receipts i ON i.user_id = a.user_id$$,
  $$SELECT * FROM invite_assignments_before$$,
  'acceptance and replay leave assignment history unchanged'
);

SELECT * FROM finish();
ROLLBACK;
