-- Feature flags resolve per tenant, control Console screens, and keep "off" apart from "stopped".
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT plan(28);

CREATE FUNCTION pg_temp.act_as(p_name text) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', current_setting('t.' || p_name), true),
         set_config('request.jwt.claims', jsonb_build_object('sub', current_setting('t.' || p_name), 'role', 'authenticated')::text, true);
$$;
DO $$ BEGIN EXECUTE format('GRANT USAGE ON SCHEMA %I TO authenticated', pg_my_temp_schema()::regnamespace::text); END $$;

DO $$
DECLARE
  v_org_a uuid := gen_random_uuid(); v_org_b uuid := gen_random_uuid();
  v_a uuid := gen_random_uuid(); v_b uuid := gen_random_uuid(); v_staff uuid := gen_random_uuid();
BEGIN
  INSERT INTO public.organizations (id, name, slug, billing_status) VALUES
    (v_org_a, 'Flag Tenant A', 'flag-a-' || v_org_a, 'active'), (v_org_b, 'Flag Tenant B', 'flag-b-' || v_org_b, 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type) VALUES
    (v_a, v_org_a, v_a || '@example.test', 'A Operator', 'ops_admin', 'active', 'tenant'),
    (v_b, v_org_b, v_b || '@example.test', 'B Operator', 'ops_admin', 'active', 'tenant'),
    (v_staff, v_org_a, v_staff || '@example.test', 'Platform Staff', 'super_admin', 'active', 'platform');
  INSERT INTO public.feature_flags (name, scope_type, scope_id, enabled, rollout_percentage, conditions) VALUES
    ('t_off', 'global', NULL, false, 100, '{"screens":["/finance/billing"]}'),
    ('t_on', 'global', NULL, true, 100, NULL),
    ('t_half', 'global', NULL, true, 50, NULL),
    ('t_pilot', 'global', NULL, true, 0, jsonb_build_object('screens', '["/insights/reporting"]'::jsonb, 'scopes',
      jsonb_build_array(jsonb_build_object('scope_type', 'tenant', 'scope_id', v_org_a, 'enabled', true, 'rollout_pct', 100)))),
    ('t_except', 'global', NULL, true, 100, jsonb_build_object('scopes',
      jsonb_build_array(jsonb_build_object('scope_type', 'tenant', 'scope_id', v_org_a, 'enabled', false, 'rollout_pct', 0)))),
    ('t_owned', 'tenant', v_org_b, true, 100, NULL),
    ('t_fresh', 'global', NULL, false, 0, NULL);
  PERFORM set_config('t.org_a', v_org_a::text, true), set_config('t.org_b', v_org_b::text, true),
          set_config('t.a', v_a::text, true), set_config('t.b', v_b::text, true), set_config('t.staff', v_staff::text, true);
END $$;

SELECT is(public.feature_flag_enabled_v1('t_missing', current_setting('t.org_a')::uuid), false, 'an unknown flag is off');
SELECT is(public.feature_flag_enabled_v1('t_off', current_setting('t.org_a')::uuid), false, 'an off flag ignores its percentage');
SELECT is(public.feature_flag_enabled_v1('t_on', current_setting('t.org_a')::uuid), true, 'a flag at 100% is on');
SELECT is(public.feature_flag_enabled_v1('t_pilot', current_setting('t.org_a')::uuid), true, 'a chosen tenant gets a flag at 0%');
SELECT is(public.feature_flag_enabled_v1('t_pilot', current_setting('t.org_b')::uuid), false, 'other tenants do not');
SELECT is(public.feature_flag_enabled_v1('t_except', current_setting('t.org_a')::uuid), false, 'an excluded tenant loses a flag at 100%');
SELECT is(public.feature_flag_enabled_v1('t_owned', current_setting('t.org_a')::uuid), false, 'a tenant flag is off for other tenants');
SELECT is(public.feature_flag_enabled_v1('t_owned', current_setting('t.org_b')::uuid), true, 'and on for its own tenant');
SELECT is(public.feature_flag_enabled_v1('t_owned', NULL), false, 'a tenant flag is off without a tenant');
SELECT ok((SELECT count(*) FILTER (WHERE public.feature_flag_enabled_v1('t_half', md5(i::text)::uuid)) BETWEEN 400 AND 600
  FROM generate_series(1, 1000) i), 'a 50% rollout reaches about half of the organizations');
SELECT ok((SELECT bool_and(public.feature_flag_enabled_v1('t_half', md5(i::text)::uuid)
    = public.feature_flag_enabled_v1('t_half', md5(i::text)::uuid, NULL, NULL, gen_random_uuid()))
  FROM generate_series(1, 50) i), 'everyone in one organization gets the same answer');

SELECT pg_temp.act_as('a');
SET LOCAL ROLE authenticated;
SELECT ok(api.my_feature_flags_v1()->'enabled' ?& ARRAY['t_on', 't_pilot'], 'a user sees the flags that are on for them');
SELECT ok(NOT api.my_feature_flags_v1()->'enabled' ?| ARRAY['t_off', 't_except', 't_owned'], 'and never the names of the others');
SELECT is(api.my_feature_flags_v1()->'hidden_screens', '["/finance/billing"]'::jsonb, 'an off flag hides its screens');
SELECT throws_ok($$SELECT public.feature_flag_enabled_v1('t_on', NULL)$$, '42501', NULL, 'browsers cannot ask about another tenant');
RESET ROLE;

SELECT pg_temp.act_as('b');
SET LOCAL ROLE authenticated;
SELECT is(api.my_feature_flags_v1()->'hidden_screens', '["/finance/billing", "/insights/reporting"]'::jsonb,
  'a tenant outside the pilot does not get the pilot screen');
RESET ROLE;

SELECT pg_temp.act_as('staff');
SET LOCAL ROLE authenticated;
SELECT is(api.my_feature_flags_v1()->'hidden_screens', '[]'::jsonb, 'platform staff keep every screen');

-- Off, on, stopped and back.
SELECT is((api.toggle_feature_flag_v1('{"name":"t_fresh","enabled":true}')->>'rollout_percentage')::int, 100,
  'switching on a flag with nobody chosen reaches everyone');
SELECT lives_ok($$SELECT api.set_rollout_v1('{"name":"t_fresh","rollout_percentage":30}')$$, 'the rollout is lowered');
SELECT lives_ok($$SELECT api.engage_kill_switch_v1('{"name":"t_fresh","reason":"test"}')$$, 'the flag is stopped');
RESET ROLE;
SELECT is((SELECT kill_switch FROM public.v_feature_flag_summary WHERE key = 't_fresh'), true, 'a stopped flag reads as stopped');
SELECT is((SELECT kill_switch FROM public.v_feature_flag_summary WHERE key = 't_off'), false, 'an off flag does not');
SET LOCAL ROLE authenticated;
SELECT is((api.toggle_feature_flag_v1('{"name":"t_fresh","enabled":true}')->>'rollout_percentage')::int, 30,
  'switching a stopped flag on brings back its rollout, not everyone');
SELECT lives_ok($$SELECT api.toggle_feature_flag_v1('{"name":"t_pilot","enabled":false}')$$, 'the pilot is switched off');
SELECT is((api.toggle_feature_flag_v1('{"name":"t_pilot","enabled":true}')->>'rollout_percentage')::int, 0,
  'switching a pilot back on keeps it to the chosen tenants');
SELECT lives_ok($$SELECT api.update_feature_flag_v1('{"name":"t_pilot","targeting":{"screens":["/finance/billing","/finance/billing"]}}')$$,
  'a screen is attached to a flag');
SELECT throws_ok($$SELECT api.update_feature_flag_v1('{"name":"t_pilot","targeting":{"screens":["/"]}}')$$, '22023', NULL,
  'the home page cannot be hidden');
RESET ROLE;
SELECT ok((SELECT conditions->'screens' = '["/finance/billing"]'::jsonb AND jsonb_array_length(conditions->'scopes') = 1
  FROM public.feature_flags WHERE name = 't_pilot'), 'changing screens keeps the chosen tenants');

SELECT * FROM finish();
ROLLBACK;
