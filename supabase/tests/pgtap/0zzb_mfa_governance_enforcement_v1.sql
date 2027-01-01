BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
SELECT no_plan();

SELECT has_function('request_guard', 'mfa_policy_allows_v1', ARRAY[]::text[], 'MFA policy guard exists');
SELECT ok((SELECT prosecdef FROM pg_proc WHERE oid = 'request_guard.mfa_policy_allows_v1()'::regprocedure),
  'MFA policy predicate runs with a controlled definer search path');
SELECT ok(NOT has_function_privilege(caller, 'request_guard.mfa_policy_allows_v1()', 'EXECUTE'),
  caller || ' cannot directly invoke the policy guard')
FROM unnest(ARRAY['authenticated','ui_rpc_executor','public','anon']) caller;

CREATE FUNCTION pg_temp.sign_in(person uuid, assurance text, method text DEFAULT 'totp')
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', person::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', person, 'role', 'authenticated',
    'aal', assurance, 'amr', jsonb_build_array(jsonb_build_object('method', method)))::text, true);
END;
$$;

CREATE FUNCTION pg_temp.check_mfa() RETURNS SETOF text LANGUAGE plpgsql AS $$
DECLARE
  org uuid := gen_random_uuid();
  visited uuid := gen_random_uuid();
  member uuid := gen_random_uuid();
  admin_id uuid := gen_random_uuid();
  first_id uuid := gen_random_uuid();
  second_id uuid := gen_random_uuid();
  check_mfa_request uuid;
  privileged_request uuid;
  visit_id uuid;
  other_visit uuid;
  scope_id uuid := gen_random_uuid();
  role_id uuid;
BEGIN
  INSERT INTO public.organizations(id, name, slug) VALUES (org, 'MFA test', 'mfa-' || org);
  INSERT INTO public.users(id, organization_id, email, full_name, user_type, access_scope_type, status)
    SELECT id, org, id || '@example.test', 'MFA test', 'super_admin', 'platform', 'active'
    FROM unnest(ARRAY[admin_id, first_id, second_id]) id;
  INSERT INTO public.users(id, organization_id, email, full_name, user_type, access_scope_type, status)
    VALUES (member, org, member || '@example.test', 'MFA member', 'ops_admin', 'tenant', 'active');
  PERFORM public.provision_rbac_roles_from_templates_v1(org, ARRAY['finance'], member);
  SELECT id INTO STRICT role_id FROM public.rbac_roles WHERE organization_id = org AND key = 'finance';
  INSERT INTO public.rbac_user_role_assignments(organization_id, user_id, role_id, assigned_by_user_id)
    VALUES (org, member, role_id, member) ON CONFLICT DO NOTHING;

  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.sign_in(admin_id, 'aal2');
  PERFORM api.mfa_upsert_requirement_policy_v1('tenant', NULL, 2::smallint);
  PERFORM api.mfa_upsert_requirement_policy_v1('role', role_id, 1::smallint);
  RETURN NEXT throws_ok($q$SELECT api.mfa_upsert_requirement_policy_v1('tenant', NULL, 3::smallint)$q$,
    '22023', 'Invalid MFA policy', 'cannot activate unsupported tenant AAL3');
  RETURN NEXT throws_ok($q$SELECT api.mfa_upsert_requirement_policy_v1('tenant', p_require_phishing_resistant => true, p_webauthn_ready => false)$q$,
    '23514', 'Phishing resistance requires WebAuthn readiness', 'cannot require an unavailable factor');
  PERFORM pg_temp.sign_in(member, 'aal1');
  RETURN NEXT throws_ok('SELECT request_guard.enforce_privileged_session_v1()', 'PT403', 'mfa_required',
    'weaker role cannot relax tenant AAL');
  PERFORM set_config('request.path', '/rpc/mfa_policy_for_user_v1', true);
  PERFORM set_config('request.method', 'POST', true);
  RETURN NEXT lives_ok('SELECT request_guard.enforce_privileged_session_v1()', 'AAL1 can discover the required factors');
  PERFORM set_config('request.path', '/rpc/mfa_register_backup_factor_v1', true);
  RETURN NEXT throws_ok('SELECT request_guard.enforce_privileged_session_v1()', 'PT403', 'mfa_required',
    'AAL1 cannot register backup metadata during the ceremony');
  PERFORM pg_temp.sign_in(member, 'aal2');
  RETURN NEXT lives_ok('SELECT request_guard.enforce_privileged_session_v1()', 'tenant AAL2 is accepted');
  PERFORM pg_temp.sign_in(admin_id, 'aal2');
  check_mfa_request := api.mfa_request_break_glass_v1(member, 'Synthetic recovery');
  RETURN NEXT throws_ok(format('SELECT api.mfa_approve_break_glass_v1(%L)', check_mfa_request),
    '42501', 'Independent break-glass approver required', 'a requester cannot approve their own request');
  PERFORM pg_temp.sign_in(first_id, 'aal2');
  privileged_request := api.mfa_request_break_glass_v1(admin_id, 'Recovery for an approver');
  PERFORM pg_temp.sign_in(admin_id, 'aal2');
  RETURN NEXT throws_ok(format('SELECT api.mfa_approve_break_glass_v1(%L)', privileged_request),
    '42501', 'Independent break-glass approver required', 'the target cannot approve their own recovery');
  PERFORM api.mfa_upsert_requirement_policy_v1('role', role_id, 2::smallint, true, false, false);
  RETURN NEXT throws_ok($q$SELECT api.mfa_upsert_requirement_policy_v1('tenant', p_webauthn_ready => false)$q$,
    '23514', 'Phishing resistance requires WebAuthn readiness', 'tenant cannot disable a factor required by a role');
  RETURN NEXT throws_ok(format('SELECT api.mfa_request_break_glass_v1(%L, %L)', member, 'Synthetic recovery'),
    '42501', 'Break-glass disabled', 'target role denies requests from an otherwise authorized admin');
  PERFORM pg_temp.sign_in(first_id, 'aal2');
  RETURN NEXT throws_ok(format('SELECT api.mfa_approve_break_glass_v1(%L)', check_mfa_request),
    '42501', 'Break-glass disabled', 'changed target policy blocks a pending approval');
  PERFORM pg_temp.sign_in(member, 'aal2');
  RETURN NEXT throws_ok('SELECT request_guard.enforce_privileged_session_v1()', 'PT403', 'mfa_required',
    'TOTP cannot satisfy phishing resistance');
  PERFORM pg_temp.sign_in(member, 'aal2', 'mfa/webauthn');
  RETURN NEXT lives_ok('SELECT request_guard.enforce_privileged_session_v1()', 'verified WebAuthn is accepted');
  RETURN NEXT throws_ok($sql$SELECT api.mfa_register_backup_factor_v1('disabled', 'recovery')$sql$,
    '22023', 'Invalid backup factor', 'metadata cannot register recovery codes');
  RETURN NEXT throws_ok(format('SELECT api.mfa_policy_for_user_v1(%L)', admin_id),
    '42501', 'Authenticated user required', 'the policy exception is self-only');
  PERFORM pg_temp.sign_in(admin_id, 'aal2');
  PERFORM api.mfa_upsert_requirement_policy_v1('role', role_id);
  PERFORM pg_temp.sign_in(member, 'aal2', 'mfa/recovery_code');
  RETURN NEXT ok(request_guard.privileged_session_allowed_v1(), 'Auth recovery satisfies enabled AAL2');
  PERFORM pg_temp.sign_in(first_id, 'aal2');
  RETURN NEXT is(api.mfa_approve_break_glass_v1(check_mfa_request), 1, 'first approval recorded');
  RETURN NEXT is(api.mfa_approve_break_glass_v1(check_mfa_request), 1, 'one approver cannot vote twice');
  RETURN NEXT is((SELECT count(*) FROM api.mfa_break_glass_approvals a WHERE a.request_id = check_mfa_request),
    1::bigint, 'an approver can read their own approval');
  PERFORM pg_temp.sign_in(second_id, 'aal2');
  RETURN NEXT is((SELECT count(*) FROM api.mfa_break_glass_approvals a WHERE a.request_id = check_mfa_request),
    0::bigint, 'an unrelated colleague cannot read the approval');
  RETURN NEXT is(api.mfa_approve_break_glass_v1(check_mfa_request), 2, 'independent approval recorded');
  PERFORM api.mfa_upsert_requirement_policy_v1('tenant', NULL, 2::smallint, false, false, false);
  RETURN NEXT ok(NOT api.mfa_complete_break_glass_v1(check_mfa_request), 'tenant disablement blocks completion');
  PERFORM pg_temp.sign_in(member, 'aal2', 'mfa/recovery_code');
  RETURN NEXT ok(NOT request_guard.privileged_session_allowed_v1(), 'disabled native recovery cannot satisfy AAL2');
  PERFORM pg_temp.sign_in(second_id, 'aal2');
  PERFORM api.mfa_upsert_requirement_policy_v1('tenant');
  RETURN NEXT ok(api.mfa_complete_break_glass_v1(check_mfa_request), 'enabled dual-approved request completes once');
  RETURN NEXT ok(NOT api.mfa_complete_break_glass_v1(check_mfa_request), 'completed request cannot be replayed');
  PERFORM api.mfa_upsert_requirement_policy_v1('role', role_id, 2::smallint, true);
  PERFORM pg_temp.sign_in(member, 'aal2');
  RESET ROLE;
  IF EXISTS (SELECT FROM pg_attribute WHERE attrelid = 'public.rbac_user_role_assignments'::regclass AND attname = 'scope_node_id') THEN
    INSERT INTO public.hierarchy_nodes(id, organization_id, node_type, node_key, label_en, label_ar)
      VALUES (scope_id, org, 'region', scope_id::text, 'Region', 'منطقة');
    UPDATE public.rbac_user_role_assignments SET scope_node_id = scope_id WHERE user_id = member;
  END IF;
  UPDATE public.rbac_user_role_assignments SET effective_from = now() + interval '1 hour' WHERE user_id = member;
  RETURN NEXT ok(request_guard.privileged_session_allowed_v1(), 'future assignment does not require passkey');
  UPDATE public.rbac_user_role_assignments SET effective_from = now() - interval '1 hour', effective_to = now() WHERE user_id = member;
  RETURN NEXT ok(request_guard.privileged_session_allowed_v1(), 'exclusive expiry does not require passkey');
  UPDATE public.rbac_user_role_assignments SET effective_from = now(), effective_to = NULL WHERE user_id = member;
  RETURN NEXT ok(NOT request_guard.privileged_session_allowed_v1(), 'active role tightens MFA even with a hierarchy scope');
  INSERT INTO public.organizations(id, name, slug) VALUES (visited, 'Support test', 'support-' || visited);
  INSERT INTO public.mfa_requirement_policies(organization_id, require_phishing_resistant) VALUES (visited, true);
  INSERT INTO public.tenant_support_sessions(organization_id, staff_user_id, reason, expires_at)
    VALUES (visited, admin_id, 'Synthetic visit', now() + interval '5 minutes') RETURNING id INTO visit_id;
  INSERT INTO public.tenant_support_sessions(organization_id, staff_user_id, reason, expires_at)
    VALUES (visited, first_id, 'Concurrent visit', now() + interval '5 minutes') RETURNING id INTO other_visit;
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.sign_in(admin_id, 'aal2');
  RETURN NEXT is(api.mfa_policy_for_user_v1()->>'support_session_id', visit_id::text, 'challenge discloses own visit only');
  RETURN NEXT ok(NOT request_guard.privileged_session_allowed_v1(), 'support staff must satisfy the visited tenant policy');
  PERFORM set_config('request.path', '/rpc/mfa_policy_for_user_v1', true);
  RETURN NEXT lives_ok('SELECT request_guard.enforce_privileged_session_v1()', 'read-only support can resolve its MFA challenge');
  PERFORM pg_temp.sign_in(admin_id, 'aal2', 'mfa/webauthn');
  RETURN NEXT ok(request_guard.privileged_session_allowed_v1(), 'verified support staff meet both tenant policies');
  PERFORM set_config('request.path', '/rpc/support_access_end_v1', true);
  PERFORM pg_temp.sign_in(admin_id, 'aal1');
  RETURN NEXT ok(NOT request_guard.privileged_session_allowed_v1(), 'exit preserves home assurance');
  PERFORM pg_temp.sign_in(admin_id, 'aal2');
  RETURN NEXT lives_ok('SELECT request_guard.enforce_privileged_session_v1()', 'staff may exit under home policy');
  RETURN NEXT throws_ok(format('SELECT api.support_access_end_v1(%L)', other_visit), '42501', 'support_session_not_found', 'cannot end another visit');
  RETURN NEXT ok((api.support_access_end_v1(visit_id)->>'ok')::boolean, 'end own visit without a visited passkey');
  RESET ROLE;
END;
$$;
SELECT * FROM pg_temp.check_mfa();
SELECT * FROM finish();
ROLLBACK;
