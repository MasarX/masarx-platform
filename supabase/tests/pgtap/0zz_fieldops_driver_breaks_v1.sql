BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT plan(24);

SELECT ok(NOT EXISTS (
  SELECT 1 FROM public.onboarding_policy_categories_v1(public.resolve_saas_onboarding_policy_v1(), 'tenant') c
  WHERE c.category = 'mobile_break_policy'
), 'existing tenants stay ready without their own mobile_break_policy');
SELECT is(
  (SELECT cached_value FROM public.settings WHERE category = 'mobile_break_policy' AND scope_type = 'global'),
  '{"version":1,"enabled":true,"duration_options_min":[15,30,45],"default_duration_min":30,"mandatory_after_min":300}'::jsonb,
  'the global break policy offers 15, 30 and 45 minutes and is due after five hours'
);
SELECT ok(
  has_function_privilege('authenticated', fn, 'EXECUTE') AND NOT has_function_privilege('anon', fn, 'EXECUTE'),
  fn || ' is for signed-in users only'
) FROM (VALUES
  ('api.read_fieldops_break_v1(uuid)'),
  ('api.start_fieldops_break_v1(uuid, integer)'),
  ('api.end_fieldops_break_v1(uuid)')
) AS fns(fn);

CREATE FUNCTION pg_temp.act_as(p_user UUID) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM set_config('request.jwt.claim.role', 'authenticated', TRUE);
  PERFORM set_config('request.jwt.claim.sub', p_user::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', p_user)::text, TRUE);
END $$;

CREATE FUNCTION pg_temp.fieldops_driver_breaks() RETURNS SETOF TEXT LANGUAGE plpgsql AS $test$
DECLARE
  v_org UUID := gen_random_uuid();
  v_other_org UUID := gen_random_uuid();
  v_driver UUID := gen_random_uuid();
  v_mate UUID := gen_random_uuid();
  v_foreign UUID := gen_random_uuid();
  v_no_role UUID := gen_random_uuid();
  v_no_profile UUID := gen_random_uuid();
  v_profile UUID := gen_random_uuid();
  v_shift UUID := gen_random_uuid();
  v_bare_shift UUID := gen_random_uuid();
  v_opened TIMESTAMPTZ := now() - interval '6 hours';
  v_state JSONB;
  v_break UUID;
BEGIN
  INSERT INTO public.organizations (id, name, slug, billing_status) VALUES
    (v_org, 'Break tenant', 'break-' || v_org, 'active'),
    (v_other_org, 'Other break tenant', 'break-' || v_other_org, 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type) VALUES
    (v_driver, v_org, v_driver || '@example.test', 'Break Driver', 'driver', 'active', 'tenant'),
    (v_mate, v_org, v_mate || '@example.test', 'Break Mate', 'driver', 'active', 'tenant'),
    (v_no_role, v_org, v_no_role || '@example.test', 'No Role', 'driver', 'active', 'tenant'),
    (v_no_profile, v_org, v_no_profile || '@example.test', 'No Profile', 'driver', 'active', 'tenant'),
    (v_foreign, v_other_org, v_foreign || '@example.test', 'Foreign Driver', 'driver', 'active', 'tenant');
  PERFORM public.provision_rbac_roles_from_templates_v1(v_org, ARRAY['driver'], v_driver);
  PERFORM public.provision_rbac_roles_from_templates_v1(v_other_org, ARRAY['driver'], v_foreign);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
  SELECT u.organization_id, u.id, r.id, u.id
    FROM public.users u
    JOIN public.rbac_roles r ON r.organization_id = u.organization_id AND r.key = 'driver'
   WHERE u.id IN (v_driver, v_mate, v_no_profile, v_foreign);
  INSERT INTO public.driver_profiles (id, organization_id, user_id, status) VALUES (v_profile, v_org, v_driver, 'active');
  INSERT INTO public.ops_sessions (id, organization_id, session_type, status, actor_user_id, opened_at) VALUES
    (v_shift, v_org, 'driver_shift', 'open', v_driver, v_opened),
    (v_bare_shift, v_org, 'driver_shift', 'open', v_no_profile, v_opened);
  INSERT INTO public.driver_hours_of_service (organization_id, driver_id, segment_start, duty_status)
  VALUES (v_org, v_profile, v_opened, 'on_duty');

  PERFORM pg_temp.act_as(v_driver);
  v_state := api.read_fieldops_break_v1(v_shift);
  RETURN NEXT ok(v_state->>'break' IS NULL AND (v_state->>'shift_open')::boolean, 'an open shift starts with no break');
  RETURN NEXT is((v_state->>'due_at')::timestamptz, v_opened + interval '5 hours', 'the first break is due five hours into the shift');
  RETURN NEXT throws_ok(format('SELECT api.start_fieldops_break_v1(%L, 20)', v_shift), '22023', NULL,
    'a length outside the policy is refused');

  v_state := api.start_fieldops_break_v1(v_shift, 30);
  RETURN NEXT is(v_state#>>'{break,duration_min}', '30', 'starting returns the running break');
  RETURN NEXT is(api.start_fieldops_break_v1(v_shift, 45)->'break', v_state->'break', 'a second start keeps the first break');
  RETURN NEXT is(
    (SELECT count(*) FROM public.driver_hours_of_service h
      WHERE h.driver_id = v_profile AND h.segment_end IS NULL AND h.duty_status = 'off_duty'),
    1::bigint, 'the break is the driver''s one open duty segment, which the Console reads');
  RETURN NEXT is(
    api.read_fieldops_break_v1(v_shift)->'break', v_state->'break', 'a reopened app reads the same break');

  PERFORM pg_temp.act_as(v_mate);
  RETURN NEXT throws_ok(format('SELECT api.read_fieldops_break_v1(%L)', v_shift), '42501', NULL, 'a colleague cannot read the break');
  RETURN NEXT throws_ok(format('SELECT api.end_fieldops_break_v1(%L)', v_shift), '42501', NULL, 'a colleague cannot end the break');
  PERFORM pg_temp.act_as(v_foreign);
  RETURN NEXT throws_ok(format('SELECT api.start_fieldops_break_v1(%L, 30)', v_shift), '42501', NULL, 'another tenant cannot start a break');
  PERFORM pg_temp.act_as(v_no_role);
  RETURN NEXT throws_ok(format('SELECT api.read_fieldops_break_v1(%L)', v_shift), '42501', NULL, 'a user without tasks.complete is refused');
  PERFORM pg_temp.act_as(v_no_profile);
  RETURN NEXT throws_ok(format('SELECT api.start_fieldops_break_v1(%L, 30)', v_bare_shift), 'P0002', NULL,
    'a user with no driver profile gets a specific refusal');

  EXECUTE 'RESET ROLE';
  SELECT h.id INTO v_break FROM public.driver_hours_of_service h
   WHERE h.driver_id = v_profile AND h.metadata->>'kind' = 'break';
  UPDATE public.driver_hours_of_service SET segment_start = now() - interval '30 minutes' WHERE id = v_break;

  PERFORM pg_temp.act_as(v_driver);
  v_state := api.end_fieldops_break_v1(v_shift);
  RETURN NEXT is(v_state->>'break', NULL, 'ending clears the running break');
  RETURN NEXT is((v_state->>'due_at')::timestamptz, now() + interval '5 hours', 'a full break restarts the five hours');
  RETURN NEXT is(
    (SELECT h.duty_status FROM public.driver_hours_of_service h WHERE h.driver_id = v_profile AND h.segment_end IS NULL),
    'on_duty', 'the interrupted duty status resumes');
  RETURN NEXT is(api.end_fieldops_break_v1(v_shift)->>'break', NULL, 'ending twice changes nothing');

  PERFORM api.start_fieldops_break_v1(v_shift, 15);
  PERFORM public.transition_ops_session_v1(jsonb_build_object(
    'ops_session_id', v_shift, 'to_status', 'closed', 'set_closed_at', TRUE, 'idempotency_key', 'pgtap-break-close-' || v_shift));
  RETURN NEXT is(
    (SELECT count(*) FROM public.driver_hours_of_service h WHERE h.driver_id = v_profile AND h.segment_end IS NULL),
    0::bigint, 'ending the shift ends its running break');
  RETURN NEXT throws_ok(format('SELECT api.start_fieldops_break_v1(%L, 15)', v_shift), '42501', NULL, 'a closed shift takes no break');
  EXECUTE 'RESET ROLE';
  RETURN NEXT is(
    (SELECT count(*) FROM public.decision_log d WHERE d.organization_id = v_org AND d.decision_category = 'fleet.hours_of_service_recorded'),
    3::bigint, 'each start and end is logged once');
END;
$test$;

SELECT * FROM pg_temp.fieldops_driver_breaks();
SELECT * FROM finish();
ROLLBACK;
