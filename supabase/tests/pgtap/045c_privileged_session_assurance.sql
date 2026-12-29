BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(27);

-- The hosted pgTAP runner connects as postgres. Grant the role only inside
-- this rollback-scoped fixture so the executor-policy checks can exercise the
-- same SET ROLE boundary used by PostgREST.
GRANT ui_rpc_executor TO postgres WITH INHERIT FALSE, SET TRUE;

SELECT ok(
  (SELECT 'pgrst.db_pre_request=request_guard.enforce_privileged_session_v1' = ANY(rolconfig)
   FROM pg_roles
   WHERE rolname = 'authenticator'),
  'authenticator runs the assurance hook before Data API requests'
);

SELECT is_empty(
  $$SELECT db_role.rolname
      FROM pg_roles AS db_role
      WHERE db_role.rolname <> 'authenticator'
        AND pg_has_role('authenticator', db_role.oid, 'SET')
        AND (
          NOT has_schema_privilege(db_role.oid, 'request_guard', 'USAGE')
          OR NOT has_function_privilege(db_role.oid, 'request_guard.enforce_privileged_session_v1()', 'EXECUTE')
        )$$,
  'every role assumable by authenticator can enter the request hook'
);

SELECT ok(
  NOT has_function_privilege('public', 'request_guard.privileged_session_allowed_v1()', 'EXECUTE')
  AND NOT has_function_privilege('edge_marketing_role', 'request_guard.privileged_session_allowed_v1()', 'EXECUTE')
  AND NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'request_guard.enforce_privileged_session_v1()'::regprocedure),
  'request roles can enter the invoker hook and the definer predicate stays restricted'
);

CREATE FUNCTION pg_temp.test_privileged_session_assurance()
RETURNS SETOF text
LANGUAGE plpgsql
AS $test$
DECLARE
  v_org uuid := gen_random_uuid();
  v_finance uuid := gen_random_uuid();
  v_viewer uuid := gen_random_uuid();
  v_platform uuid := gen_random_uuid();
  v_bank uuid := gen_random_uuid();
  v_claims jsonb;
  v_bank_count integer;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'Session Assurance Test', 'session-assurance-' || v_org);

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type, status)
  VALUES
    (v_finance, v_org, v_finance || '@example.test', 'Finance User', 'ops_admin', 'tenant', 'active'),
    (v_viewer, v_org, v_viewer || '@example.test', 'Tenant User', 'sender_user', 'tenant', 'active'),
    (v_platform, v_org, v_platform || '@example.test', 'Platform User', 'super_admin', 'platform', 'active');

  PERFORM public.provision_rbac_roles_from_templates_v1(v_org, ARRAY['finance'], v_finance);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
  SELECT v_org, v_finance, assigned_role.id, v_finance
  FROM public.rbac_roles assigned_role
  WHERE assigned_role.organization_id = v_org AND assigned_role.key = 'finance'
  ON CONFLICT DO NOTHING;

  INSERT INTO public.bank_accounts (id, organization_id, key, name, bank_name, currency, is_active)
  VALUES (v_bank, v_org, 'mfa-test', 'Session Assurance Bank', 'Test Bank', 'sar', true);

  RETURN NEXT is(
    (SELECT count(*)::integer
     FROM pg_policies
     WHERE schemaname = 'public' AND policyname = 'privileged_session_assurance'
       AND permissive = 'RESTRICTIVE'
       AND roles @> ARRAY['authenticated', 'ui_rpc_executor']::name[]),
    3, 'sensitive table policies are restrictive and apply to authenticated sessions'
  );

  RETURN NEXT is((SELECT count(*)::integer FROM public.feature_flags
    WHERE name = 'privileged_session_assurance'
      AND scope_type = 'global' AND scope_id IS NULL), 1,
    'privileged assurance has one global default row');
  RETURN NEXT ok(NOT (SELECT enabled FROM public.feature_flags WHERE name = 'privileged_session_assurance'
    AND scope_type = 'global' AND scope_id IS NULL), 'privileged assurance is disabled by default');
  SET LOCAL ROLE authenticated;
  v_claims := jsonb_build_object('sub', v_finance, 'role', 'authenticated');
  PERFORM set_config('request.jwt.claim.sub', v_finance::text, true);
  PERFORM set_config('request.jwt.claims', (v_claims || '{"aal":"aal1"}')::text, true);
  RETURN NEXT ok(request_guard.privileged_session_allowed_v1(),
    'aal1 privileged access is allowed while assurance is explicitly disabled');
  RESET ROLE;
  UPDATE public.feature_flags
     SET enabled = true
   WHERE name = 'privileged_session_assurance'
     AND scope_type = 'global'
     AND scope_id IS NULL;
  SET LOCAL ROLE authenticated;
  RETURN NEXT ok(public.user_has_permission_v1('finance.read'), 'fixture has the finance role');
  RETURN NEXT throws_ok('SELECT request_guard.enforce_privileged_session_v1()', 'PT403', 'mfa_required',
    'finance session is denied before authenticator verification');
  RETURN NEXT is((SELECT count(*)::integer FROM public.bank_accounts WHERE id = v_bank), 0,
    'finance access to the bank account is hidden before authenticator verification');
  RESET ROLE;
  SET LOCAL ROLE authenticated;
  RETURN NEXT ok(NOT request_guard.privileged_session_allowed_v1(), 'missing assurance denies privileged access after activation');
  PERFORM set_config('request.jwt.claims', (v_claims || '{"aal":"aal1"}')::text, true);
  RETURN NEXT throws_ok('SELECT request_guard.enforce_privileged_session_v1()', 'PT403', 'mfa_required',
    'aal1 finance session is denied before an RPC');
  RETURN NEXT is((SELECT count(*)::integer FROM public.bank_accounts WHERE id = v_bank), 0,
    'restrictive policy hides the bank account from an aal1 finance session');
  RETURN NEXT ok(has_function_privilege('ui_rpc_executor',
    'request_guard.privileged_session_allowed_v1()', 'EXECUTE'),
    'executor can evaluate the restrictive assurance predicate');

  PERFORM set_config('request.path', '/rpc/tenant_user_invite_accept_v1', true);
  PERFORM set_config('request.method', 'POST', true);
  RETURN NEXT lives_ok('SELECT request_guard.enforce_privileged_session_v1()', 'self-service invitation activation is allowed at aal1');
  PERFORM set_config('request.path', '', true);
  PERFORM set_config('request.method', '', true);

  PERFORM set_config('request.jwt.claims', (v_claims || '{"aal":"aal2"}')::text, true);
  RETURN NEXT lives_ok('SELECT request_guard.enforce_privileged_session_v1()', 'aal2 finance session can reach an RPC');
  RETURN NEXT is((SELECT count(*)::integer FROM public.bank_accounts WHERE id = v_bank), 1,
    'aal2 preserves finance access to the bank account');

  PERFORM set_config('request.jwt.claim.sub', v_platform::text, true);
  PERFORM set_config('request.jwt.claims',
    jsonb_build_object('sub', v_platform, 'role', 'authenticated', 'aal', 'aal1')::text, true);
  RETURN NEXT throws_ok('SELECT request_guard.enforce_privileged_session_v1()', 'PT403', 'mfa_required',
    'aal1 platform session is denied after activation');
  SET LOCAL ROLE ui_rpc_executor;
  SELECT count(*)::integer INTO v_bank_count
  FROM public.bank_accounts
  WHERE id = v_bank;
  RESET ROLE;
  RETURN NEXT is(v_bank_count, 0,
    'the UI executor cannot read the bank account for an aal1 platform session');
  PERFORM set_config('request.jwt.claims',
    jsonb_build_object('sub', v_platform, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  SET LOCAL ROLE ui_rpc_executor;
  SELECT count(*)::integer INTO v_bank_count
  FROM public.bank_accounts
  WHERE id = v_bank;
  RESET ROLE;
  RETURN NEXT is(v_bank_count, 1,
    'the UI executor reads the bank account after platform authenticator verification');
  SET LOCAL ROLE authenticated;

  PERFORM set_config('request.jwt.claim.sub', v_viewer::text, true);
  PERFORM set_config('request.jwt.claims',
    jsonb_build_object('sub', v_viewer, 'role', 'authenticated', 'aal', 'aal1')::text, true);
  RETURN NEXT lives_ok('SELECT request_guard.enforce_privileged_session_v1()', 'unprivileged aal1 session can reach an RPC');
  RETURN NEXT is((SELECT count(*)::integer FROM public.bank_accounts WHERE id = v_bank), 0,
    'ordinary row policies still hide the bank account from an unprivileged user');

  SET LOCAL ROLE service_role;
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  RETURN NEXT lives_ok('SELECT request_guard.enforce_privileged_session_v1()', 'service requests can run without user MFA');

  SET LOCAL ROLE anon;
  PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true);
  RETURN NEXT lives_ok('SELECT request_guard.enforce_privileged_session_v1()', 'anonymous requests can run the hook');
  RESET ROLE;
  UPDATE public.feature_flags SET enabled = false WHERE name = 'privileged_session_assurance';
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.sub', v_finance::text, true);
  PERFORM set_config('request.jwt.claims', (v_claims || '{"aal":"aal1"}')::text, true);
  RETURN NEXT lives_ok('SELECT request_guard.enforce_privileged_session_v1()', 'turning enforcement off restores previous-release access');
  RETURN NEXT is((SELECT count(*)::integer FROM public.bank_accounts WHERE id = v_bank), 1,
    'rollback restores finance row visibility without DDL');
  RESET ROLE;
  DELETE FROM public.feature_flags WHERE name = 'privileged_session_assurance';
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.sub', v_finance::text, true);
  PERFORM set_config('request.jwt.claims', (v_claims || '{"aal":"aal1"}')::text, true);
  RETURN NEXT throws_ok('SELECT request_guard.enforce_privileged_session_v1()', 'PT403', 'mfa_required',
    'missing assurance configuration fails closed for a privileged session');
  RESET ROLE;
END;
$test$;

SELECT * FROM pg_temp.test_privileged_session_assurance();
SELECT * FROM finish();
ROLLBACK;
