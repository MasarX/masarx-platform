BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(10);

SELECT has_function('api', 'read_driver_shift_session_v1', ARRAY['uuid', 'uuid'],
  'FieldOps has a scoped driver shift confirmation RPC');
SELECT ok(
  has_function_privilege('authenticated', 'api.read_driver_shift_session_v1(uuid, uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'api.read_driver_shift_session_v1(uuid, uuid)', 'EXECUTE')
    AND NOT has_function_privilege('service_role', 'api.read_driver_shift_session_v1(uuid, uuid)', 'EXECUTE'),
  'only authenticated has client EXECUTE on the scoped RPC'
);
SELECT ok(NOT EXISTS (
  SELECT 1
  FROM pg_proc p
  CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
  WHERE p.oid = 'api.read_driver_shift_session_v1(uuid, uuid)'::regprocedure
    AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'
), 'PUBLIC has no EXECUTE on the scoped RPC');

CREATE FUNCTION pg_temp.test_fieldops_driver_shift_session_readback_v1()
RETURNS SETOF TEXT
LANGUAGE plpgsql
AS $function$
DECLARE
  v_org UUID := gen_random_uuid();
  v_other_org UUID := gen_random_uuid();
  v_driver UUID := gen_random_uuid();
  v_other_driver UUID := gen_random_uuid();
  v_foreign_driver UUID := gen_random_uuid();
  v_device UUID;
  v_other_device UUID;
  v_session UUID;
  v_opened_at CONSTANT TIMESTAMPTZ := '2026-05-25T13:23:16Z';
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'Shift Test Tenant', 'shift-test-' || v_org),
         (v_other_org, 'Other Shift Test Tenant', 'shift-test-' || v_other_org);

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type, status)
  VALUES (v_driver, v_org, v_driver || '@example.com', 'Test Driver', 'driver', 'tenant', 'active'),
         (v_other_driver, v_org, v_other_driver || '@example.com', 'Other Driver', 'driver', 'tenant', 'active'),
         (v_foreign_driver, v_other_org, v_foreign_driver || '@example.com', 'Foreign Driver', 'driver', 'tenant', 'active');

  PERFORM public.provision_rbac_roles_from_templates_v1(v_org, ARRAY['driver'], v_driver);
  PERFORM public.provision_rbac_roles_from_templates_v1(v_other_org, ARRAY['driver'], v_foreign_driver);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
  SELECT u.organization_id, u.id, r.id, u.id
  FROM public.users u
  JOIN public.rbac_roles r ON r.organization_id = u.organization_id AND r.key = 'driver'
  WHERE u.id IN (v_driver, v_other_driver, v_foreign_driver);

  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', '{"role":"authenticated"}', true);
  PERFORM set_config('request.jwt.claim.sub', v_driver::text, true);

  SELECT device_id INTO STRICT v_device FROM public.register_user_device_v1(jsonb_build_object(
    'device_platform', 'android', 'device_identifier_sha256', encode(digest(gen_random_bytes(32), 'sha256'), 'hex')
  ));
  SELECT device_id INTO STRICT v_other_device FROM public.register_user_device_v1(jsonb_build_object(
    'device_platform', 'android', 'device_identifier_sha256', encode(digest(gen_random_bytes(32), 'sha256'), 'hex')
  ));
  SELECT ops_session_id INTO STRICT v_session FROM public.open_ops_session_v1(jsonb_build_object(
    'session_type', 'driver_shift', 'device_id', v_device, 'opened_at', v_opened_at,
    'idempotency_key', 'pgtap-driver-shift-' || v_driver
  ));

  RETURN NEXT is(
    (SELECT to_jsonb(s) FROM api.read_driver_shift_session_v1(v_session, v_device) s),
    jsonb_build_object('ops_session_id', v_session, 'session_type', 'driver_shift',
      'status', 'open', 'device_id', v_device, 'opened_at', v_opened_at, 'closed_at', NULL),
    'the opening driver on the bound device gets exactly the confirmation fields'
  );
  RETURN NEXT is((SELECT count(*) FROM api.read_driver_shift_session_v1(v_session, v_other_device)),
    0::bigint, 'the same driver cannot confirm the shift on another registered device');
  RETURN NEXT is((SELECT count(*) FROM api.read_driver_shift_session_v1(v_session, NULL)),
    0::bigint, 'an omitted device binding cannot confirm the shift');

  PERFORM set_config('request.jwt.claim.sub', v_other_driver::text, true);
  RETURN NEXT is((SELECT count(*) FROM api.read_driver_shift_session_v1(v_session, v_device)),
    0::bigint, 'a different driver in the same tenant gets no row');

  PERFORM set_config('request.jwt.claim.sub', v_foreign_driver::text, true);
  RETURN NEXT is((SELECT count(*) FROM api.read_driver_shift_session_v1(v_session, v_device)),
    0::bigint, 'a driver in a different tenant gets no row');

  PERFORM set_config('request.jwt.claim.sub', v_driver::text, true);
  PERFORM public.transition_ops_session_v1(jsonb_build_object(
    'ops_session_id', v_session, 'to_status', 'closed', 'set_closed_at', true,
    'effective_at', v_opened_at + interval '1 hour', 'idempotency_key', 'pgtap-close-' || v_driver
  ));
  RETURN NEXT is((SELECT count(*) FROM api.read_driver_shift_session_v1(v_session, v_device)),
    0::bigint, 'the opening driver cannot confirm an already closed shift');

  EXECUTE 'SET LOCAL ROLE anon';
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', 'anon', true);
  PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true);
  RETURN NEXT throws_ok(
    format('SELECT * FROM api.read_driver_shift_session_v1(%L, %L)', v_session, v_device),
    '42501', NULL, 'anon cannot call the scoped RPC'
  );
  EXECUTE 'RESET ROLE';
END;
$function$;

SELECT * FROM pg_temp.test_fieldops_driver_shift_session_readback_v1();
SELECT * FROM finish();
ROLLBACK;
