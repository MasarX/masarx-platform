-- Exercise the public API as an authenticated operator. now() is fixed for the
-- transaction so each assignment boundary is exact, even on a slow runner.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(47);

CREATE FUNCTION pg_temp.fieldops_role_windows()
RETURNS SETOF TEXT
LANGUAGE plpgsql
AS $test$
DECLARE
  v_org UUID := gen_random_uuid();
  v_user UUID := gen_random_uuid();
  v_device UUID := gen_random_uuid();
  v_branch UUID := gen_random_uuid();
  v_driver UUID;
  v_loader UUID;
  v_alternative UUID := gen_random_uuid();
  v_replay UUID := gen_random_uuid();
  v_state TEXT;
  v_result JSONB;
  v_claims JSONB := jsonb_build_object('sub', v_user, 'role', 'authenticated', 'organization_id', v_org);
BEGIN
  EXECUTE 'SET LOCAL ROLE postgres';
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'Role Window Org', 'role-window-' || left(v_org::text, 8));
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  VALUES (v_user, v_org, 'role-window-' || left(v_user::text, 8) || '@example.invalid',
          'Role Window User', 'driver', 'active', 'tenant');
  INSERT INTO public.user_devices (id, organization_id, user_id, device_platform, device_identifier_sha256)
  VALUES (v_device, v_org, v_user, 'android', 'role-window-' || v_device::text);

  PERFORM public.provision_rbac_roles_from_templates_v1(v_org, ARRAY['driver', 'warehouse_operator'], NULL);
  SELECT id INTO STRICT v_driver FROM public.rbac_roles WHERE organization_id = v_org AND key = 'driver';
  SELECT id INTO STRICT v_loader FROM public.rbac_roles WHERE organization_id = v_org AND key = 'warehouse_operator';
  -- Keep tasks.read through driver throughout the denial matrix. A failure at
  -- the general permission gate must not mask a broken role-specific check.
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, effective_from, effective_to)
  VALUES (v_org, v_user, v_driver, now(), NULL),
         (v_org, v_user, v_loader, now(), now() + interval '1 microsecond');
  INSERT INTO public.branches (id, organization_id, code, name)
  VALUES (v_branch, v_org, 'window', 'Role Window Branch');
  INSERT INTO public.branch_memberships (branch_id, user_id, role_key)
  VALUES (v_branch, v_user, 'warehouse_operator');

  PERFORM set_config('request.jwt.claim.sub', v_user::text, true);
  PERFORM set_config('request.jwt.claims', v_claims::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';

  RETURN NEXT is(api.auth_set_active_role_v1(' Loader ')->>'active_role', 'loader',
    'a mobile alias is selectable at the inclusive start');
  RETURN NEXT is(api.auth_get_active_role_v1(), jsonb_build_object(
    'active_role', 'loader', 'organization_id', v_org, 'switched_at', now(),
    'assigned_roles', jsonb_build_array('driver', 'loader')),
    'both open-ended and bounded assignments are offered at the start');
  v_result := api.ui_set_fieldops_active_role_v1(v_device, v_loader);
  RETURN NEXT is(v_result->>'selected_role_id', v_loader::text,
    'the device can select the effective role by ID');
  RETURN NEXT is(v_result #> '{eligible_roles,1,branch_ids}', jsonb_build_array(v_branch),
    'the selected warehouse role carries its own current branch');
  RETURN NEXT is(api.submit_fieldops_role_set_v1('loader', v_replay)->>'state', 'active',
    'the role event accepts a live alias');
  RETURN NEXT is(api.submit_fieldops_role_set_v1('loader', v_replay)->>'state', 'replayed',
    'a live assignment still permits an actor-bound replay');

  FOREACH v_state IN ARRAY ARRAY['future', 'expired', 'inactive role', 'revoked'] LOOP
    EXECUTE 'SET LOCAL ROLE postgres';
    UPDATE public.rbac_user_role_assignments
       SET effective_from = CASE WHEN v_state = 'future' THEN now() + interval '1 microsecond'
                                 ELSE now() - interval '1 microsecond' END,
           effective_to = CASE WHEN v_state = 'expired' THEN now() END,
           revoked_at = CASE WHEN v_state = 'revoked' THEN now() END
     WHERE organization_id = v_org AND user_id = v_user AND role_id = v_loader;
    UPDATE public.rbac_roles SET is_active = (v_state <> 'inactive role') WHERE id = v_loader;
    EXECUTE 'SET LOCAL ROLE authenticated';

    RETURN NEXT is(api.auth_get_active_role_v1(),
      '{"active_role":null,"organization_id":null,"switched_at":null,"assigned_roles":["driver"]}'::jsonb,
      v_state || ' hides the stale drawer preference and offers only the valid alternative');
    v_result := api.ui_get_fieldops_active_role_v1(v_device);
    RETURN NEXT is(v_result - ARRAY['version', 'device_id', 'eligible_roles'],
      '{"selected_role_id":null,"selected_role":null,"selection_state":"single_eligible"}'::jsonb,
      v_state || ' leaves the device unselected');
    RETURN NEXT is((v_result->'eligible_roles') #- '{0,label}',
      jsonb_build_array(jsonb_build_object('role_id', v_driver, 'role_key', 'driver', 'branch_ids', '[]'::jsonb)),
      v_state || ' excludes the warehouse role despite an active branch membership');
    RETURN NEXT throws_ok('SELECT api.auth_set_active_role_v1(''loader'')',
      '42501', 'auth_set_active_role_v1: role loader not assigned to caller',
      v_state || ' denies a drawer write');
    RETURN NEXT throws_ok(format('SELECT api.ui_set_fieldops_active_role_v1(%L, %L)', v_device, v_loader),
      '42501', 'ui_set_fieldops_active_role_v1 role is not eligible',
      v_state || ' denies a device write');
    RETURN NEXT throws_ok(format('SELECT api.submit_fieldops_role_set_v1(%L, %L)', 'warehouse_operator', gen_random_uuid()),
      '42501', 'submit_fieldops_role_set_v1 role is not eligible',
      v_state || ' denies a new event by role key');
    RETURN NEXT throws_ok(format('SELECT api.submit_fieldops_role_set_v1(%L, %L)', 'loader', v_replay),
      '42501', 'submit_fieldops_role_set_v1 role is not eligible',
      v_state || ' denies replay even with the original actor and key');
  END LOOP;

  -- The saved persona can be backed by another live role. The saved device
  -- preference and writes by UUID must still match the exact role.
  EXECUTE 'SET LOCAL ROLE postgres';
  INSERT INTO public.rbac_roles (id, organization_id, key, name, metadata)
  VALUES (v_alternative, v_org, 'relief_loader', 'Relief Loader', '{"mobile_v2_role":"loader"}');
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  VALUES (v_org, v_user, v_alternative);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT is(api.auth_get_active_role_v1()->>'active_role', 'loader',
    'the same persona is valid through a different current assignment');
  RETURN NEXT is(api.ui_get_fieldops_active_role_v1(v_device)->>'selection_state', 'absent',
    'a shared alias does not revive the revoked device role');
  RETURN NEXT throws_ok(format('SELECT api.submit_fieldops_role_set_v1(%L, %L)', v_loader, gen_random_uuid()),
    '42501', 'submit_fieldops_role_set_v1 role is not eligible',
    'the revoked UUID remains ineligible for a new event');
  RETURN NEXT is(api.submit_fieldops_role_set_v1('relief_loader', gen_random_uuid())->>'state', 'active',
    'a new event accepts the effective alternative by key');
  RETURN NEXT is(api.ui_set_fieldops_active_role_v1(v_device, v_alternative)->>'selected_role_id',
    v_alternative::text, 'the device can select the alternative by ID');
  RETURN NEXT is(api.auth_set_active_role_v1('driver')->>'outcome', 'role_switched',
    'the user can explicitly switch to the other live persona');
  RETURN NEXT is(api.ui_set_fieldops_active_role_v1(v_device, NULL)->>'selection_state', 'absent',
    'clearing a device preference still works');

  PERFORM set_config('request.jwt.claims', (v_claims || jsonb_build_object('organization_id', gen_random_uuid()))::text, true);
  RETURN NEXT throws_ok('SELECT api.auth_get_active_role_v1()', '42501', NULL,
    'the drawer cannot read across an organization claim mismatch');
  RETURN NEXT throws_ok('SELECT api.auth_set_active_role_v1(''driver'')', '42501', NULL,
    'the drawer cannot write across an organization claim mismatch');
  RETURN NEXT throws_ok(format('SELECT api.ui_get_fieldops_active_role_v1(%L)', v_device), '42501', NULL,
    'the device cannot read across an organization claim mismatch');
  PERFORM set_config('request.jwt.claims', v_claims::text, true);
  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.rbac_user_role_assignments
     SET effective_from = now() - interval '1 day', effective_to = now()
   WHERE organization_id = v_org AND user_id = v_user AND revoked_at IS NULL;
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT is(api.auth_get_active_role_v1(),
    '{"active_role":null,"organization_id":null,"switched_at":null,"assigned_roles":[]}'::jsonb,
    'the drawer is empty when the final assignments expire');
  RETURN NEXT is(api.ui_get_fieldops_active_role_v1(v_device)->'eligible_roles', '[]'::jsonb,
    'branch membership alone cannot supply a device role');
  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.rbac_user_role_assignments SET effective_to = NULL
   WHERE organization_id = v_org AND user_id = v_user AND role_id = v_driver;
  UPDATE public.users SET status = 'suspended' WHERE id = v_user;
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok('SELECT api.auth_get_active_role_v1()', '42501', NULL,
    'suspension hides the saved preference even when its assignment is live');
  EXECUTE 'SET LOCAL ROLE postgres';
END;
$test$;

SELECT * FROM pg_temp.fieldops_role_windows();
SELECT * FROM finish();
ROLLBACK;
