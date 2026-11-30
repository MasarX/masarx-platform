-- pgTAP: FieldOps V2 driver Today navigation.
BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(6);

CREATE FUNCTION pg_temp.test_fieldops_driver_today_navigation()
RETURNS SETOF TEXT
LANGUAGE plpgsql
AS $test$
DECLARE
  v_org_id UUID := gen_random_uuid();
  v_driver_id UUID := gen_random_uuid();
  v_nav JSONB;
  v_today JSONB;
  v_role TEXT;
  v_default_homes TEXT[];
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org_id, 'FieldOps Today fixture', 'pgtap-fieldops-today-' || v_org_id::text);

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  VALUES (v_driver_id, v_org_id, v_driver_id || '@example.test', 'Driver fixture', 'driver', 'active', 'tenant');

  PERFORM public.provision_rbac_roles_from_templates_v1(v_org_id, ARRAY['driver'], v_driver_id);

  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  SELECT v_org_id, v_driver_id, id
  FROM public.rbac_roles
  WHERE organization_id = v_org_id AND key = 'driver';

  PERFORM set_config('request.jwt.claim.sub', v_driver_id::text, TRUE);
  PERFORM set_config(
    'request.jwt.claims',
    jsonb_build_object('sub', v_driver_id, 'role', 'authenticated')::text,
    TRUE
  );

  SET LOCAL ROLE authenticated;
  v_nav := api.ui_navigation_v1('mobile');
  RESET ROLE;

  SELECT item
    INTO v_today
    FROM jsonb_array_elements(v_nav->'sections') AS section
    CROSS JOIN LATERAL jsonb_array_elements(section->'items') AS item
    WHERE section->>'id' = 'v2-home'
      AND item->>'id' = 'mobile-today';

  RETURN NEXT ok(
    v_today @> '{"href":"/mobile/today","capability":"tasks.read","icon":"calendar","label":"Today","label_ar":"اليوم"}'::jsonb
      AND v_today->'roles' = '["driver"]'::jsonb
      AND NOT (v_today ? 'disabled_reason'),
    'The live navigation resolver offers Today to a driver'
  );

  -- The shell applies the returned role list to its active role.
  FOREACH v_role IN ARRAY ARRAY['loader', 'rider', 'supervisor'] LOOP
    RETURN NEXT ok(
      v_today IS NULL OR NOT ((v_today->'roles') ? v_role),
      format('The resolved Today entry excludes the %s role', v_role)
    );
  END LOOP;

  SELECT array_agg(item->>'id')
    INTO v_default_homes
    FROM jsonb_array_elements(v_nav->'sections') AS section
    CROSS JOIN LATERAL jsonb_array_elements(section->'items') AS item
    WHERE item->'default_home' = 'true'::jsonb;

  RETURN NEXT is(v_default_homes, ARRAY['mobile-tasks'], 'Tasks is the only default home in the driver response');
END;
$test$;

SELECT * FROM pg_temp.test_fieldops_driver_today_navigation();

SELECT ok(
  NOT has_function_privilege('anon', 'api.ui_navigation_v1(text)', 'EXECUTE'),
  'Anonymous callers cannot access the live navigation resolver'
);

SELECT * FROM finish();
ROLLBACK;
