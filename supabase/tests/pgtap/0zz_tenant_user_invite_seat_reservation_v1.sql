-- BILL-02: invite seat reservation is atomic, idempotent, and releasable.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(38);

CREATE FUNCTION pg_temp.uid(n INTEGER) RETURNS UUID LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4000-8000-5bb500000' || lpad(n::text, 3, '0'))::uuid
$$;

INSERT INTO public.organizations (id, name, slug)
VALUES (pg_temp.uid(1), 'Invite Seat Org', 'invite-seat-org')
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
VALUES (pg_temp.uid(2), pg_temp.uid(1), 'invite-seat-actor@example.test', 'Invite Seat Actor', 'ops_admin', 'active', 'tenant')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.saas_plans (id, plan_key, name_en, name_ar, status, is_public)
VALUES (pg_temp.uid(3), 'invite-seat-plan', 'Invite seat plan', 'باقة المقاعد', 'active', false)
ON CONFLICT (plan_key) DO NOTHING;
INSERT INTO public.saas_plan_versions (id, plan_id, version, currency, price_month, entitlements, published_at)
VALUES (pg_temp.uid(4), pg_temp.uid(3), 1, 'SAR', 0, '{"users.active":1}'::jsonb, now())
ON CONFLICT (plan_id, version) DO NOTHING;
INSERT INTO public.saas_subscriptions (
  organization_id, plan_version_id, status, billing_interval, period_anchor,
  current_period_start, current_period_end
) VALUES (
  pg_temp.uid(1), pg_temp.uid(4), 'active', 'month', now(), now(), now() + interval '1 month'
) ON CONFLICT (organization_id) DO UPDATE
  SET plan_version_id = EXCLUDED.plan_version_id, status = EXCLUDED.status,
      current_period_start = EXCLUDED.current_period_start, current_period_end = EXCLUDED.current_period_end;

SET LOCAL ROLE service_role;

SELECT is(
  (public.tenant_user_invite_reserve_v1(jsonb_build_object(
    'actor_user_id', pg_temp.uid(2), 'organization_id', pg_temp.uid(1),
    'email', 'first@example.test', 'send_invite_email', true,
    'requires_seat', true, 'entitlement_key', 'users.active', 'idempotency_key', 'invite-seat-1'
  ))->>'ok')::boolean,
  true, 'the first invite reserves the only seat'
);
SELECT is(
  (public.saas_entitlement_usage_v1(pg_temp.uid(1), 'users.active'))::numeric,
  1::numeric, 'the reservation counts toward capacity before Auth succeeds'
);
SELECT is(
  (SELECT count(*) FROM public.tenant_user_invite_seat_reservations
    WHERE organization_id = pg_temp.uid(1) AND status = 'reserved'),
  1::bigint, 'one active reservation is held'
);
SELECT lives_ok($$ INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  VALUES (pg_temp.uid(5), pg_temp.uid(1), 'first@example.test', 'First Invite', 'ops_admin', 'invited', 'tenant') $$,
  'the matching user insert consumes the held seat without double-counting it');
SELECT is(
  (public.tenant_user_invite_reserve_v1(jsonb_build_object(
    'actor_user_id', pg_temp.uid(2), 'organization_id', pg_temp.uid(1),
    'email', 'first@example.test', 'send_invite_email', true,
    'requires_seat', true, 'entitlement_key', 'users.active', 'idempotency_key', 'invite-seat-1'
  ))->>'idempotent')::boolean,
  true, 'a duplicate idempotency key reuses the reservation'
);
SELECT is(
  public.tenant_user_invite_reserve_v1(jsonb_build_object(
    'actor_user_id', pg_temp.uid(2), 'organization_id', pg_temp.uid(1),
    'email', 'second@example.test', 'send_invite_email', true,
    'requires_seat', true, 'entitlement_key', 'users.active', 'idempotency_key', 'invite-seat-2'
  ))->>'code',
  'seat_limit_reached', 'a second invite cannot overbook the only seat'
);
SELECT like(
  (SELECT prosrc FROM pg_proc WHERE oid = 'public.tenant_user_invite_reserve_v1(jsonb)'::regprocedure),
  '%pg_advisory_xact_lock%', 'seat admission serializes concurrent invites per organization'
);
SELECT like(
  (SELECT prosrc FROM pg_proc WHERE oid = 'public.tenant_user_invite_reserve_v1(jsonb)'::regprocedure),
  '%idempotency_key%', 'seat admission persists and rechecks the idempotency key'
);
SELECT like(
  (SELECT prosrc FROM pg_proc WHERE oid = 'public.tenant_user_invite_reserve_v1(jsonb)'::regprocedure),
  '%saas_limit:%', 'seat admission serializes quota checks on the entitlement lock'
);

CREATE TEMP TABLE reservation_ids AS
SELECT id FROM public.tenant_user_invite_seat_reservations
WHERE organization_id = pg_temp.uid(1) AND idempotency_key = 'invite-seat-1';
SELECT is(
  (public.tenant_user_invite_seat_finalize_v1(jsonb_build_object(
    'reservation_id', (SELECT id FROM reservation_ids), 'auth_user_id', pg_temp.uid(5),
    'result', '{"ok":true}'::jsonb
  ))->>'status'),
  'finalized', 'successful Auth and apply finalize the reservation'
);
SELECT is(
  (public.tenant_user_invite_seat_finalize_v1(jsonb_build_object(
    'reservation_id', (SELECT id FROM reservation_ids), 'auth_user_id', pg_temp.uid(5),
    'result', '{"ok":true}'::jsonb
  ))->>'idempotent')::boolean,
  false, 'the first finalization is explicitly non-idempotent'
);
SELECT is(
  (public.tenant_user_invite_seat_finalize_v1(jsonb_build_object(
    'reservation_id', (SELECT id FROM reservation_ids), 'auth_user_id', pg_temp.uid(5),
    'result', '{"ok":true}'::jsonb
  ))->>'idempotent')::boolean,
  true, 'finalization is idempotent on retry'
);

SELECT is(
  (public.tenant_user_invite_reserve_v1(jsonb_build_object(
    'actor_user_id', pg_temp.uid(2), 'organization_id', pg_temp.uid(1),
    'email', 'second@example.test', 'send_invite_email', true,
    'requires_seat', true, 'entitlement_key', 'users.active', 'idempotency_key', 'invite-seat-2'
  ))->>'ok')::boolean,
  false, 'a finalized seat remains consumed'
);
SELECT is(
  (public.tenant_user_invite_reserve_v1(jsonb_build_object(
    'actor_user_id', pg_temp.uid(2), 'organization_id', pg_temp.uid(1),
    'email', 'third@example.test', 'send_invite_email', true,
    'requires_seat', true, 'entitlement_key', 'users.active', 'idempotency_key', 'invite-seat-3'
  ))->>'code',
  'seat_limit_reached', 'finalized capacity still blocks another invite'
);

SELECT is(
  (public.tenant_user_invite_seat_release_v1(jsonb_build_object(
    'reservation_id', (SELECT id FROM reservation_ids), 'release_code', 'auth_failure'
  ))->>'status'),
  'finalized', 'release does not rewrite a committed reservation'
);
SELECT is(
  (public.tenant_user_invite_seat_release_v1(jsonb_build_object(
    'reservation_id', (SELECT id FROM reservation_ids), 'release_code', 'auth_failure'
  ))->>'ok')::boolean,
  false, 'a committed seat cannot be released'
);
SELECT is(
  (public.saas_entitlement_usage_v1(pg_temp.uid(1), 'users.active'))::numeric,
  1::numeric, 'committed users keep consuming their seat after a release attempt'
);

INSERT INTO public.saas_plan_versions (id, plan_id, version, currency, price_month, entitlements, published_at)
VALUES (pg_temp.uid(6), pg_temp.uid(3), 2, 'SAR', 0, '{"users.active":2}'::jsonb, now())
ON CONFLICT (plan_id, version) DO UPDATE SET entitlements = EXCLUDED.entitlements;
UPDATE public.saas_subscriptions SET plan_version_id = pg_temp.uid(6) WHERE organization_id = pg_temp.uid(1);

SELECT is(
  (public.tenant_user_invite_reserve_v1(jsonb_build_object(
    'actor_user_id', pg_temp.uid(2), 'organization_id', pg_temp.uid(1),
    'email', 'third@example.test', 'send_invite_email', true,
    'requires_seat', true, 'entitlement_key', 'users.active', 'idempotency_key', 'invite-seat-3'
  ))->>'ok')::boolean,
  true, 'capacity left after the committed seat accepts a new reservation'
);
CREATE TEMP TABLE released_reservation_ids AS
SELECT id FROM public.tenant_user_invite_seat_reservations
WHERE organization_id = pg_temp.uid(1) AND idempotency_key = 'invite-seat-3';
SELECT is(
  (public.tenant_user_invite_seat_release_v1(jsonb_build_object(
    'reservation_id', (SELECT id FROM released_reservation_ids), 'release_code', 'auth_failure'
  ))->>'status'),
  'released', 'an active reservation transitions to released'
);
SELECT is(
  (public.tenant_user_invite_seat_release_v1(jsonb_build_object(
    'reservation_id', (SELECT id FROM released_reservation_ids), 'release_code', 'auth_failure'
  ))->>'idempotent')::boolean,
  false, 'the first release is explicitly non-idempotent'
);
SELECT is(
  (public.tenant_user_invite_seat_release_v1(jsonb_build_object(
    'reservation_id', (SELECT id FROM released_reservation_ids), 'release_code', 'auth_failure'
  ))->>'idempotent')::boolean,
  true, 'release retries are idempotent'
);
SELECT is(
  public.tenant_user_invite_seat_release_v1(jsonb_build_object(
    'reservation_id', (SELECT id FROM released_reservation_ids), 'release_code', 'different_retry_code'
  ))->>'release_code',
  'auth_failure', 'an idempotent release preserves the original terminal release code'
);
SELECT is(
  (public.tenant_user_invite_reserve_v1(jsonb_build_object(
    'actor_user_id', pg_temp.uid(2), 'organization_id', pg_temp.uid(1),
    'email', 'third@example.test', 'send_invite_email', true,
    'requires_seat', true, 'entitlement_key', 'users.active', 'idempotency_key', 'invite-seat-3'
  ))->>'ok')::boolean,
  true, 'a released reservation makes the seat available again'
);
SELECT is(
  (public.tenant_user_invite_reserve_v1(jsonb_build_object(
    'actor_user_id', pg_temp.uid(2), 'organization_id', pg_temp.uid(1),
    'email', 'third@example.test', 'send_invite_email', true,
    'requires_seat', true, 'entitlement_key', 'users.active', 'idempotency_key', 'invite-seat-3'
  ))->>'idempotent')::boolean,
  true, 'retrying the new active reservation is idempotent'
);
INSERT INTO public.saas_plan_versions (id, plan_id, version, currency, price_month, entitlements, published_at)
VALUES (pg_temp.uid(10), pg_temp.uid(3), 3, 'SAR', 0, '{"users.active":3}'::jsonb, now())
ON CONFLICT (plan_id, version) DO UPDATE SET entitlements = EXCLUDED.entitlements;
UPDATE public.saas_subscriptions SET plan_version_id = pg_temp.uid(10) WHERE organization_id = pg_temp.uid(1);
INSERT INTO public.rbac_roles (id, organization_id, key, name)
VALUES (pg_temp.uid(8), pg_temp.uid(1), 'rollback_role', 'Rollback role')
ON CONFLICT (id) DO NOTHING;
SELECT public.tenant_user_invite_reserve_v1(jsonb_build_object(
  'actor_user_id', pg_temp.uid(2), 'organization_id', pg_temp.uid(1),
  'email', 'rollback@example.test', 'send_invite_email', true,
  'requires_seat', true, 'entitlement_key', 'users.active', 'idempotency_key', 'rollback-seat'
));
CREATE TEMP TABLE rollback_reservation_ids AS
SELECT id FROM public.tenant_user_invite_seat_reservations
WHERE organization_id = pg_temp.uid(1) AND idempotency_key = 'rollback-seat';
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
VALUES (pg_temp.uid(7), pg_temp.uid(1), 'rollback@example.test', 'Rollback member', 'ops_admin', 'active', 'tenant')
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.rbac_user_role_assignments (
  id, organization_id, user_id, role_id, assigned_by_user_id, metadata
) VALUES (
  pg_temp.uid(9), pg_temp.uid(1), pg_temp.uid(7), pg_temp.uid(8), pg_temp.uid(2),
  '{"source":"tenant_user_invite_apply_v1"}'::jsonb
) ON CONFLICT (id) DO NOTHING;
SELECT like(
  (SELECT prosrc FROM pg_proc WHERE oid = 'public.tenant_user_invite_rollback_v1(jsonb)'::regprocedure),
  '%pg_advisory_xact_lock%', 'rollback serializes with apply for the same tenant and email'
);
SELECT is(
  (public.tenant_user_invite_rollback_v1(jsonb_build_object(
    'reservation_id', (SELECT id FROM rollback_reservation_ids),
    'organization_id', pg_temp.uid(1), 'email', 'rollback@example.test',
    'auth_user_id', pg_temp.uid(7), 'assignment_id', pg_temp.uid(9),
    'created_user', true, 'created_assignment', true, 'release_code', 'finalize_failure'
  ))->>'status'),
  'released', 'finalize rollback releases its own reservation transactionally'
);
SELECT is((SELECT count(*) FROM public.users WHERE id = pg_temp.uid(7)), 0::bigint,
  'finalize rollback removes only the user created by this invite');
SELECT is((SELECT count(*) FROM public.rbac_user_role_assignments WHERE id = pg_temp.uid(9)), 0::bigint,
  'finalize rollback removes the role assignment created by this invite');
SELECT is(
  (public.tenant_user_invite_rollback_v1(jsonb_build_object(
    'reservation_id', (SELECT id FROM rollback_reservation_ids),
    'organization_id', pg_temp.uid(1), 'email', 'rollback@example.test',
    'auth_user_id', pg_temp.uid(7), 'assignment_id', pg_temp.uid(9),
    'created_user', true, 'created_assignment', true, 'release_code', 'different_retry'
  ))->>'ok')::boolean,
  true, 'duplicate rollback retry is idempotent and safe'
);
SELECT is(
  (public.tenant_user_invite_reserve_v1(jsonb_build_object(
    'actor_user_id', pg_temp.uid(2), 'organization_id', pg_temp.uid(1),
    'email', 'after-rollback@example.test', 'send_invite_email', true,
    'requires_seat', true, 'entitlement_key', 'users.active', 'idempotency_key', 'after-rollback-seat'
  ))->>'ok')::boolean,
  true, 'released rollback seat is available to a subsequent invite'
);

SELECT is(
  has_table_privilege('authenticated', 'public.tenant_user_invite_seat_reservations', 'SELECT'),
  false, 'authenticated cannot read reservation rows directly'
);
SELECT is(
  has_function_privilege('authenticated', 'public.tenant_user_invite_seat_finalize_v1(jsonb)', 'EXECUTE'),
  false, 'authenticated cannot finalize reservations directly'
);
SELECT ok(
  has_function_privilege('service_role', 'public.tenant_user_invite_reserve_v1(jsonb)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.tenant_user_invite_seat_finalize_v1(jsonb)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.tenant_user_invite_seat_release_v1(jsonb)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.tenant_user_invite_rollback_v1(jsonb)', 'EXECUTE'),
  'service_role has the only direct lifecycle EXECUTE grants'
);
SELECT ok(
  NOT has_function_privilege('anon', 'public.tenant_user_invite_reserve_v1(jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.tenant_user_invite_reserve_v1(jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.tenant_user_invite_seat_finalize_v1(jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.tenant_user_invite_seat_finalize_v1(jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.tenant_user_invite_seat_release_v1(jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.tenant_user_invite_seat_release_v1(jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.tenant_user_invite_rollback_v1(jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.tenant_user_invite_rollback_v1(jsonb)', 'EXECUTE'),
  'anonymous and authenticated roles cannot execute lifecycle functions'
);
SELECT ok(
  to_regprocedure('api.tenant_user_invite_reserve_v1(jsonb)') IS NOT NULL
    AND to_regprocedure('api.tenant_user_invite_seat_finalize_v1(jsonb)') IS NOT NULL
    AND to_regprocedure('api.tenant_user_invite_seat_release_v1(jsonb)') IS NOT NULL
    AND to_regprocedure('api.tenant_user_invite_rollback_v1(jsonb)') IS NOT NULL,
  'the service API RPC contract signatures exist'
);
SELECT ok(
  has_function_privilege('service_role', 'api.tenant_user_invite_reserve_v1(jsonb)', 'EXECUTE')
    AND has_function_privilege('service_role', 'api.tenant_user_invite_seat_finalize_v1(jsonb)', 'EXECUTE')
    AND has_function_privilege('service_role', 'api.tenant_user_invite_seat_release_v1(jsonb)', 'EXECUTE')
    AND has_function_privilege('service_role', 'api.tenant_user_invite_rollback_v1(jsonb)', 'EXECUTE'),
  'service_role can execute each API lifecycle contract'
);
SELECT ok(
  NOT has_function_privilege('authenticated', 'api.tenant_user_invite_reserve_v1(jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'api.tenant_user_invite_seat_finalize_v1(jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'api.tenant_user_invite_seat_release_v1(jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'api.tenant_user_invite_rollback_v1(jsonb)', 'EXECUTE'),
  'authenticated cannot execute service-only API lifecycle contracts'
);
SELECT ok(
  to_regclass('api.tenant_user_invite_seat_reservations') IS NULL,
  'the internal reservation table has no API contract view or relation'
);

SELECT * FROM finish();
ROLLBACK;
