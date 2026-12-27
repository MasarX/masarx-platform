-- pgTAP: people choose the own display time zone; the zone of the organization is unchanged and stays the default.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

SELECT ok(has_function_privilege('authenticated', f, 'EXECUTE') AND NOT has_function_privilege('anon', f, 'EXECUTE')
  AND NOT has_function_privilege('service_role', f, 'EXECUTE'), f || ' is for signed-in people only')
  FROM unnest(ARRAY['api.my_timezone_v1()', 'api.my_timezone_set_v1(text)', 'public.my_timezone_v1()',
    'public.my_timezone_set_v1(text)']) f;
SELECT ok(NOT has_function_privilege('anon', 'public.ui_me_v1()', 'EXECUTE')
  AND has_function_privilege('authenticated', 'public.ui_me_v1()', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.ui_me_v1()', 'EXECUTE'), 'the signed-in profile keeps its grants');

CREATE FUNCTION pg_temp.act_as(p_user UUID) RETURNS VOID LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', COALESCE(p_user::TEXT, ''), TRUE),
         set_config('request.jwt.claim.role', CASE WHEN p_user IS NULL THEN 'service_role' ELSE 'authenticated' END, TRUE),
         set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', p_user,
           'role', CASE WHEN p_user IS NULL THEN 'service_role' ELSE 'authenticated' END))::TEXT, TRUE);
$$;

CREATE FUNCTION pg_temp.time_zone_checks() RETURNS SETOF TEXT LANGUAGE plpgsql AS $test$
DECLARE
  v_org UUID := gen_random_uuid(); v_me UUID := gen_random_uuid(); v_peer UUID := gen_random_uuid(); v_gone UUID := gen_random_uuid();
  v_result JSONB; v_zone TEXT;
BEGIN
  INSERT INTO public.organizations (id, name, slug, timezone) VALUES (v_org, 'Zone fixture', 'zone-' || v_org, 'Asia/Riyadh');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type) VALUES
    (v_me, v_org, v_me || '@example.test', 'Me', 'ops_admin', 'active', 'tenant'),
    (v_peer, v_org, v_peer || '@example.test', 'Peer', 'ops_admin', 'active', 'tenant'),
    (v_gone, v_org, v_gone || '@example.test', 'Gone', 'ops_admin', 'suspended', 'tenant');
  INSERT INTO public.user_account_preferences (user_id, phone_number, language) VALUES (v_me, '+966500004401', 'ar');

  PERFORM pg_temp.act_as(v_me);
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(api.my_timezone_v1(), '{"timezone": null, "organization_timezone": "Asia/Riyadh"}'::jsonb,
    'nobody has an own zone until they choose one');
  RETURN NEXT is(api.ui_me_v1()->'personal_timezone', 'null'::jsonb, 'the profile has no own zone either');
  v_result := api.my_timezone_set_v1('Europe/London');
  RETURN NEXT is(v_result, '{"timezone": "Europe/London", "organization_timezone": "Asia/Riyadh"}'::jsonb, 'the choice is saved');
  v_result := api.ui_me_v1();
  RETURN NEXT is(jsonb_build_array(v_result->'timezone', v_result->'personal_timezone'), '["Asia/Riyadh", "Europe/London"]'::jsonb,
    'the profile gives both zones, and the one of the organization is unchanged');
  RESET ROLE;
  RETURN NEXT is((SELECT jsonb_build_array(phone_number, language) FROM public.user_account_preferences WHERE user_id = v_me),
    '["+966500004401", "ar"]'::jsonb, 'the other choices are kept');
  RETURN NEXT is((SELECT count(*)::int FROM public.decision_log WHERE resource_id = v_me AND decision_point = 'my_timezone_set_v1'), 1,
    'the change is recorded once');
  PERFORM public.my_timezone_set_v1('Europe/London');
  RETURN NEXT is((SELECT count(*)::int FROM public.decision_log WHERE resource_id = v_me AND decision_point = 'my_timezone_set_v1'), 1,
    'saving the same zone again records nothing');
  PERFORM public.my_account_update_v1('{"language":"en"}');
  RETURN NEXT is(public.my_timezone_v1()->>'timezone', 'Europe/London', 'saving the account page keeps the zone');

  FOREACH v_zone IN ARRAY ARRAY['Mars/Base', '+03:00', 'europe/london', 'posix/Europe/London', 'UTC; DROP'] LOOP
    RETURN NEXT throws_ok(format('SELECT public.my_timezone_set_v1(%L)', v_zone), '22023', 'my_account:invalid_timezone', v_zone || ' is refused');
  END LOOP;
  RETURN NEXT is(public.my_timezone_v1()->>'timezone', 'Europe/London', 'a refused zone changes nothing');

  PERFORM pg_temp.act_as(v_peer);
  RETURN NEXT is(public.my_timezone_v1()->'timezone', 'null'::jsonb, 'a colleague keeps the zone of the organization');
  RETURN NEXT is(public.my_timezone_set_v1('Asia/Dubai')->>'timezone', 'Asia/Dubai', 'a first choice needs no earlier account choices');
  PERFORM pg_temp.act_as(v_me);
  RETURN NEXT is(public.my_timezone_set_v1(' ')->'timezone', 'null'::jsonb, 'an empty choice goes back to the organization');

  PERFORM pg_temp.act_as(v_gone);
  RETURN NEXT throws_ok('SELECT public.my_timezone_set_v1(''UTC'')', '42501', 'my_account:not_allowed', 'a suspended person is refused');
  PERFORM pg_temp.act_as(NULL);
  RETURN NEXT throws_ok('SELECT public.my_timezone_v1()', '42501', 'my_account:not_allowed', 'a service caller is refused');
END;
$test$;
SELECT * FROM pg_temp.time_zone_checks();
SELECT * FROM finish();
ROLLBACK;
