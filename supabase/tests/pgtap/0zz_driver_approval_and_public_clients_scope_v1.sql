-- pgTAP: approving a driver application never moves or changes an existing account, the public client list shows only
-- clients that opted in, and a tenant administrator is not told that an address belongs to another organization.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(24);

CREATE FUNCTION pg_temp.test_driver_approval_scope_v1()
RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  v_org uuid := gen_random_uuid();
  v_other_org uuid := gen_random_uuid();
  u_admin uuid := gen_random_uuid();
  u_staff uuid := gen_random_uuid();
  u_other uuid := gen_random_uuid();
  u_platform uuid := gen_random_uuid();
  u_new uuid := gen_random_uuid();
  v_request uuid;
  v_before jsonb;
  v_result jsonb;
  v_orgs bigint;
  v_shown text[];
  v_client uuid := gen_random_uuid();
  v_private uuid := gen_random_uuid();
  v_said_no uuid := gen_random_uuid();
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug) VALUES
    (v_org, 'Driver approval tenant', 'das-' || v_org),
    (v_other_org, 'Driver approval other tenant', 'das-' || v_other_org);
  PERFORM set_config('app.organization_onboarding_source', '', true);
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type) VALUES
    (u_admin, v_org, u_admin || '@example.test', 'Admin', 'ops_admin', 'active', 'tenant'),
    (u_staff, v_org, u_staff || '@example.test', 'Staff', 'ops_admin', 'suspended', 'tenant'),
    (u_other, v_other_org, u_other || '@example.test', 'Other tenant staff', 'ops_admin', 'active', 'tenant'),
    (u_platform, v_org, u_platform || '@example.test', 'Platform', 'ops_admin', 'active', 'platform');
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);

  -- An application that names a user of another tenant.
  INSERT INTO public.marketplace_participant_requests (requested_participant_type_key, email, full_name, organization_name)
  VALUES ('freelancer_driver', u_other || '@example.test', 'Applicant', 'Applicant fleet')
  RETURNING id INTO v_request;
  SELECT to_jsonb(u) INTO v_before FROM public.users u WHERE u.id = u_other;
  SELECT count(*) INTO v_orgs FROM public.organizations;
  v_result := public.marketplace_participant_request_review_apply_v1(v_request, 'approved', NULL, u_other);
  RETURN NEXT is(v_result->>'ok', 'false', 'an application that names another tenant''s user is refused');
  RETURN NEXT is(v_result #>> '{error,code}', 'invited_auth_user_conflict', 'the refusal has the same code as tenant signup');
  RETURN NEXT is((SELECT to_jsonb(u) FROM public.users u WHERE u.id = u_other), v_before,
    'the other tenant''s user keeps organization, role, scope and status');
  RETURN NEXT is((SELECT status FROM public.marketplace_participant_requests WHERE id = v_request), 'pending', 'the request stays open');
  RETURN NEXT is((SELECT count(*) FROM public.organizations), v_orgs, 'no organization is left behind');

  -- The same, when the reviewer names the organization.
  v_result := public.marketplace_participant_request_review_apply_v1(v_request, 'approved', NULL, u_other,
    p_approved_organization_id := v_org);
  RETURN NEXT is(v_result #>> '{error,code}', 'invited_auth_user_conflict', 'naming the organization does not move the user either');
  RETURN NEXT is((SELECT organization_id FROM public.users WHERE id = u_other), v_other_org, 'the user stays in the other tenant');

  -- An account with a different email.
  INSERT INTO public.marketplace_participant_requests (requested_participant_type_key, email, full_name, organization_name)
  VALUES ('freelancer_driver', 'someone-else@example.test', 'Applicant', 'Applicant fleet')
  RETURNING id INTO v_request;
  v_result := public.marketplace_participant_request_review_apply_v1(v_request, 'approved', NULL, u_staff,
    p_approved_organization_id := v_org);
  RETURN NEXT is(v_result #>> '{error,code}', 'invited_auth_user_conflict', 'an account with a different email is refused');

  -- An account of the approved organization.
  INSERT INTO public.marketplace_participant_requests (requested_participant_type_key, email, full_name, organization_name)
  VALUES ('freelancer_driver', upper(u_staff || '@example.test'), 'New name', 'Applicant fleet')
  RETURNING id INTO v_request;
  SELECT to_jsonb(u) INTO v_before FROM public.users u WHERE u.id = u_staff;
  v_result := public.marketplace_participant_request_review_apply_v1(v_request, 'approved', NULL, u_staff,
    p_approved_organization_id := v_org);
  RETURN NEXT is(v_result->>'ok', 'true', 'an account of the approved organization can be approved');
  RETURN NEXT is(v_result->>'approved_user_id', u_staff::text, 'the approval links the existing account');
  RETURN NEXT is((SELECT to_jsonb(u) FROM public.users u WHERE u.id = u_staff), v_before,
    'the staff account keeps its role, scope and status');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM public.driver_profiles WHERE user_id = u_staff AND organization_id = v_org),
    'the driver profile is created for the existing account');

  -- A new driver.
  INSERT INTO public.marketplace_participant_requests (requested_participant_type_key, email, full_name, organization_name)
  VALUES ('freelancer_driver', u_new || '@example.test', 'New driver', 'New fleet')
  RETURNING id INTO v_request;
  v_result := public.marketplace_participant_request_review_apply_v1(v_request, 'approved', NULL, u_new);
  RETURN NEXT is(v_result->>'ok', 'true', 'a new driver is still approved');
  RETURN NEXT is((SELECT user_type || '/' || status FROM public.users WHERE id = u_new), 'driver/active', 'the new account is an active driver');

  -- Public client list.
  UPDATE public.clients SET settings_override = COALESCE(settings_override, '{}') - 'is_public_reference';
  INSERT INTO public.clients (id, organization_id, name, slug, status, settings_override) VALUES
    (v_private, v_org, 'Private client', 'das-' || v_private, 'active', '{}'),
    (v_said_no, v_other_org, 'Client that said no', 'das-' || v_said_no, 'active', '{"is_public_reference": false}');
  RETURN NEXT is((SELECT count(*) FROM public.marketing_landing_clients_list_v1('en')), 0::bigint, 'nobody opted in: the list is empty');
  INSERT INTO public.clients (id, organization_id, name, slug, status, settings_override) VALUES
    (v_client, v_org, 'Public client', 'das-' || v_client, 'active', '{"is_public_reference": true}');
  UPDATE public.settings
     SET cached_value = cached_value || '{"require_public_flag": false, "fallback_when_empty": true}'
   WHERE category = 'marketing_landing_clients_policy' AND scope_type = 'global';
  SELECT array_agg(display_name) INTO v_shown FROM public.marketing_landing_clients_list_v1('en');
  RETURN NEXT is(v_shown, ARRAY['Public client'], 'only the client that opted in is listed, whatever the policy says');
  UPDATE public.clients SET settings_override = '{}' WHERE id = v_client;
  RETURN NEXT is((SELECT count(*) FROM public.marketing_landing_clients_list_v1('en')), 0::bigint, 'the policy cannot bring the fallback back');
  RETURN NEXT is(
    (SELECT v.value->>'require_public_flag' || '/' || (v.value->>'fallback_when_empty')
       FROM public.settings s JOIN public.settings_versions v ON v.id = s.settings_version_id
      WHERE s.category = 'marketing_landing_clients_policy' AND s.scope_type = 'global'),
    'true/false', 'the stored policy says the same');

  -- Invitation of an address that is in use elsewhere.
  PERFORM public.provision_rbac_roles_from_templates_v1(v_org, ARRAY['ops_admin', 'driver'], u_admin);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
  SELECT v_org, u.id, r.id, u.id FROM public.rbac_roles r, (VALUES (u_admin), (u_platform)) u(id)
   WHERE r.organization_id = v_org AND r.key = 'ops_admin'
  ON CONFLICT DO NOTHING;
  RETURN NEXT throws_ok(format('SELECT public.tenant_user_invite_apply_v1(%L::jsonb)', jsonb_build_object(
      'actor_user_id', u_admin, 'organization_id', v_org, 'email', u_other || '@example.test', 'full_name', 'X',
      'role_key', 'ops_admin', 'user_type', 'ops_admin', 'preflight_only', true)),
    '23505', 'tenant_user_invite:email_unavailable', 'a tenant administrator gets the generic answer for an address in use elsewhere');
  RETURN NEXT throws_ok(format('SELECT public.tenant_user_invite_apply_v1(%L::jsonb)', jsonb_build_object(
      'actor_user_id', u_admin, 'organization_id', v_org, 'email', 'fresh@example.test', 'full_name', 'X',
      'role_key', 'ops_admin', 'user_type', 'ops_admin', 'auth_user_id', u_other)),
    '23505', 'tenant_user_invite:email_unavailable', 'the same answer for an account in use elsewhere');
  RETURN NEXT throws_like(format('SELECT public.tenant_user_invite_apply_v1(%L::jsonb)', jsonb_build_object(
      'actor_user_id', u_platform, 'organization_id', v_org, 'email', u_other || '@example.test', 'full_name', 'X',
      'role_key', 'ops_admin', 'user_type', 'ops_admin', 'preflight_only', true)),
    '%belongs to another organization', 'a platform account keeps the detailed answer');
  RETURN NEXT lives_ok(format('SELECT public.tenant_user_invite_apply_v1(%L::jsonb)', jsonb_build_object(
      'actor_user_id', u_admin, 'organization_id', v_org, 'email', 'fresh@example.test', 'full_name', 'X',
      'role_key', 'ops_admin', 'user_type', 'ops_admin', 'preflight_only', true)),
    'a fresh address can still be invited');
  RETURN NEXT is(public.tenant_user_invite_apply_v1(jsonb_build_object(
      'actor_user_id', u_admin, 'organization_id', v_org, 'email', u_staff || '@example.test', 'full_name', 'X',
      'role_key', 'ops_admin', 'user_type', 'ops_admin', 'preflight_only', true))->>'existing_user_id',
    u_staff::text, 'an account of the same organization is still found');
  RETURN NEXT ok(NOT has_function_privilege('anon', 'public.marketing_landing_clients_list_v1(text)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.tenant_user_invite_apply_v1(jsonb)', 'EXECUTE'), 'grants are unchanged');
END;
$test$;

SELECT * FROM pg_temp.test_driver_approval_scope_v1();
SELECT * FROM finish();
ROLLBACK;
