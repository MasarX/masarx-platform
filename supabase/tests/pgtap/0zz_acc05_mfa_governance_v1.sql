BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
SELECT no_plan();
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass('public.' || t)), t || ' exists with RLS')
FROM unnest(ARRAY['mfa_requirement_policies', 'mfa_backup_factors', 'mfa_break_glass_requests', 'mfa_break_glass_approvals']) t;
SELECT has_column('public', 'mfa_requirement_policies', 'scope_type', 'policy scope is explicit');
SELECT has_column('public', 'mfa_requirement_policies', 'role_id', 'role policy can target an RBAC role');
SELECT has_column('public', 'mfa_requirement_policies', 'require_phishing_resistant', 'policy supports passkeys');
SELECT has_column('public', 'mfa_backup_factors', 'revoked_at', 'backup factors support revocation');
SELECT has_column('public', 'mfa_break_glass_approvals', 'approver_user_id', 'approvals identify approvers');
SELECT ok(to_regprocedure(ns || '.' || signature) IS NOT NULL, ns || '.' || signature || ' exists')
FROM unnest(ARRAY['public','api']) ns CROSS JOIN unnest(ARRAY[
  'mfa_policy_for_user_v1(uuid)', 'mfa_webauthn_readiness_v1()', 'mfa_register_backup_factor_v1(text,text,text)',
  'mfa_revoke_backup_factor_v1(text)', 'mfa_request_break_glass_v1(uuid,text)', 'mfa_approve_break_glass_v1(uuid)',
  'mfa_complete_break_glass_v1(uuid)', 'mfa_upsert_requirement_policy_v1(text,uuid,smallint,boolean,boolean,boolean,boolean)']) signature;
SELECT ok((SELECT count(*) = 8 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'api' AND p.proname LIKE 'mfa_%' AND p.prosecdef), 'all MFA API wrappers are SECURITY DEFINER');
SELECT ok(NOT has_table_privilege('anon', 'public.mfa_backup_factors', 'SELECT'), 'anonymous cannot read factor inventory');
SELECT hasnt_table('public', 'mfa_recovery_codes', 'Auth owns recovery codes');
SELECT hasnt_function('api', 'mfa_issue_recovery_codes_v1', 'no parallel SQL issuer');
SELECT hasnt_function('api', 'mfa_consume_recovery_code_v1', 'no boolean recovery shortcut');
SELECT ok(NOT has_function_privilege('authenticated', 'public.mfa_policy_for_user_v1(uuid)', 'EXECUTE'), 'policy definer stays private');

SELECT ok(prosecdef, 'MFA guard exists and runs as definer') FROM pg_proc WHERE oid = 'request_guard.mfa_policy_allows_v1()'::regprocedure;
SELECT ok(NOT has_function_privilege(caller, 'request_guard.mfa_policy_allows_v1()', 'EXECUTE'),
  caller || ' cannot invoke the guard') FROM unnest(ARRAY['authenticated','ui_rpc_executor','public','anon']) caller;

CREATE FUNCTION pg_temp.sign_in(person uuid, assurance text, method text DEFAULT 'totp') RETURNS void LANGUAGE plpgsql AS $$ BEGIN
  PERFORM set_config('request.jwt.claim.sub', person::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', person, 'role', 'authenticated',
    'aal', assurance, 'amr', jsonb_build_array(jsonb_build_object('method', method)))::text, true);
END; $$;

CREATE FUNCTION pg_temp.check_mfa() RETURNS SETOF text LANGUAGE plpgsql AS $$ DECLARE
  org uuid := gen_random_uuid(); visited uuid := gen_random_uuid();
  member uuid := gen_random_uuid(); admin_id uuid := gen_random_uuid();
  first_id uuid := gen_random_uuid(); second_id uuid := gen_random_uuid();
  check_mfa_request uuid; privileged_request uuid;
  visit_id uuid := gen_random_uuid(); other_visit uuid := gen_random_uuid();
  region uuid := gen_random_uuid(); node uuid; role_id uuid; window_case record;
  guard_sql constant text := 'SELECT request_guard.enforce_privileged_session_v1()';
BEGIN
  INSERT INTO public.organizations(id, name, slug) SELECT id, 'MFA test', 'mfa-' || id FROM unnest(ARRAY[org, visited]) id;
  INSERT INTO public.users(id, organization_id, email, full_name, user_type, access_scope_type, status)
    SELECT id, org, id || '@example.test', 'MFA test', 'super_admin', 'platform', 'active'
    FROM unnest(ARRAY[admin_id, first_id, second_id]) id;
  INSERT INTO public.users(id, organization_id, email, full_name, user_type, access_scope_type, status)
    VALUES (member, org, member || '@example.test', 'MFA member', 'ops_admin', 'tenant', 'active');
  SELECT r.role_id INTO STRICT role_id FROM public.provision_rbac_roles_from_templates_v1(org, ARRAY['finance'], member) r;
  INSERT INTO public.rbac_user_role_assignments(organization_id, user_id, role_id, assigned_by_user_id)
    VALUES (org, member, role_id, member) ON CONFLICT DO NOTHING;

  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.sign_in(admin_id, 'aal2');
  PERFORM api.mfa_upsert_requirement_policy_v1('tenant', p_webauthn_ready => false);
  PERFORM pg_temp.sign_in(admin_id, 'aal2', 'mfa/webauthn');
  RETURN NEXT lives_ok(guard_sql, 'registration off still accepts a verified admin passkey');
  PERFORM api.mfa_upsert_requirement_policy_v1('tenant');
  PERFORM api.mfa_upsert_requirement_policy_v1('role', role_id, 1::smallint);
  RETURN NEXT throws_ok($q$SELECT api.mfa_upsert_requirement_policy_v1('tenant', NULL, 3::smallint)$q$,
    '22023', 'Invalid MFA policy', 'cannot activate unsupported tenant AAL3');
  RETURN NEXT throws_ok($q$SELECT api.mfa_upsert_requirement_policy_v1('tenant', p_require_phishing_resistant => true, p_webauthn_ready => false)$q$,
    '23514', 'Phishing resistance requires WebAuthn readiness', 'cannot require an unavailable factor');
  PERFORM pg_temp.sign_in(member, 'aal1');
  RETURN NEXT throws_ok(guard_sql, 'PT403', 'mfa_required', 'weaker role cannot relax tenant AAL');
  PERFORM set_config('request.path', '/rpc/mfa_policy_for_user_v1', true);
  PERFORM set_config('request.method', 'POST', true);
  RETURN NEXT lives_ok(guard_sql, 'AAL1 can discover the required factors');
  PERFORM set_config('request.path', '/rpc/mfa_register_backup_factor_v1', true);
  RETURN NEXT throws_ok(guard_sql, 'PT403', 'mfa_required', 'AAL1 cannot register backup metadata during the ceremony');
  PERFORM pg_temp.sign_in(member, 'aal2');
  RETURN NEXT lives_ok(guard_sql, 'tenant AAL2 is accepted');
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
  RETURN NEXT throws_ok(guard_sql, 'PT403', 'mfa_required', 'TOTP cannot satisfy phishing resistance');
  PERFORM pg_temp.sign_in(member, 'aal2', 'mfa/webauthn');
  RETURN NEXT lives_ok(guard_sql, 'verified WebAuthn is accepted');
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
  RETURN NEXT is((SELECT count(*) FROM api.mfa_break_glass_approvals WHERE request_id = check_mfa_request), 1::bigint, 'own approval visible');
  PERFORM pg_temp.sign_in(second_id, 'aal2');
  RETURN NEXT is((SELECT count(*) FROM api.mfa_break_glass_approvals WHERE request_id = check_mfa_request), 0::bigint, 'peer approval hidden');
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
  INSERT INTO public.organization_memberships(organization_id, user_id, role_key) VALUES (org, member, 'member');
  INSERT INTO public.hierarchy_nodes(id, organization_id, node_type, node_key, label_en, label_ar, source_table, source_id)
    VALUES (region, org, 'region', region::text, 'Region', 'منطقة', NULL, NULL),
           (member, org, 'user', member::text, 'Member', 'عضو', 'users', member);
  INSERT INTO public.hierarchy_edges(parent_node_id, child_node_id) VALUES (region, member);
  FOREACH node IN ARRAY ARRAY[NULL::uuid, region] LOOP
    FOR window_case IN SELECT * FROM (VALUES
      ('future', now() + interval '1 hour', NULL, false), ('expired', now() - interval '1 hour', now(), false),
      ('active', now(), NULL, true)) w(label, starts, ends, expected) LOOP
      UPDATE public.rbac_user_role_assignments SET scope_node_id = node, effective_from = window_case.starts,
        effective_to = window_case.ends WHERE user_id = member;
      SET LOCAL ROLE authenticated;
      RETURN NEXT is(public.user_has_permission_v1('finance.read', org), node IS NULL AND window_case.expected, window_case.label || ' tenant permission');
      RETURN NEXT is(public.user_has_permission_v1('finance.read', org, region), window_case.expected, window_case.label || ' region permission');
      RETURN NEXT is(request_guard.privileged_session_allowed_v1(), NOT window_case.expected, window_case.label || ' TOTP access');
      RESET ROLE;
    END LOOP;
  END LOOP;
  INSERT INTO public.mfa_requirement_policies(organization_id, require_phishing_resistant) VALUES (visited, true);
  INSERT INTO public.tenant_support_sessions(id, organization_id, staff_user_id, reason, expires_at)
    VALUES (visit_id, visited, admin_id, 'Synthetic visit', now() + interval '5 minutes'),
           (other_visit, visited, first_id, 'Concurrent visit', now() + interval '5 minutes');
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.sign_in(admin_id, 'aal2');
  RETURN NEXT is(api.mfa_policy_for_user_v1()->>'support_session_id', visit_id::text, 'challenge discloses own visit only');
  RETURN NEXT ok(NOT request_guard.privileged_session_allowed_v1(), 'support staff must satisfy the visited tenant policy');
  PERFORM set_config('request.path', '/rpc/mfa_policy_for_user_v1', true);
  RETURN NEXT lives_ok(guard_sql, 'read-only support can resolve its MFA challenge');
  PERFORM pg_temp.sign_in(admin_id, 'aal2', 'mfa/webauthn');
  RETURN NEXT ok(request_guard.privileged_session_allowed_v1(), 'verified support staff meet both tenant policies');
  PERFORM set_config('request.path', '/rpc/support_access_end_v1', true);
  PERFORM pg_temp.sign_in(admin_id, 'aal1');
  RETURN NEXT ok(NOT request_guard.privileged_session_allowed_v1(), 'exit preserves home assurance');
  PERFORM pg_temp.sign_in(admin_id, 'aal2');
  RETURN NEXT lives_ok(guard_sql, 'staff may exit under home policy');
  RETURN NEXT throws_ok(format('SELECT api.support_access_end_v1(%L)', other_visit), '42501', 'support_session_not_found', 'cannot end another visit');
  RETURN NEXT ok((api.support_access_end_v1(visit_id)->>'ok')::boolean, 'end own visit without a visited passkey');
  RESET ROLE;
END; $$;
SELECT * FROM pg_temp.check_mfa();
SELECT * FROM finish();
ROLLBACK;
