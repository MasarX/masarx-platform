-- Suspension, closure, erasure, support access and export: who may do what, and what it changes.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();

SELECT ok(to_regclass('public.tenant_support_access_requests') IS NOT NULL, 'JIT request ledger exists');
SELECT ok(to_regclass('public.tenant_support_sessions') IS NOT NULL, 'support sessions remain available');
SELECT has_function('public', 'support_access_request_v1', ARRAY['jsonb'], 'request RPC exists');
SELECT has_function('public', 'support_access_approve_v1', ARRAY['uuid'], 'approval RPC exists');
SELECT has_function('public', 'support_access_start_approved_v1', ARRAY['uuid'], 'approved start RPC exists');
SELECT has_function('public', 'support_access_revoke_v1', ARRAY['uuid'], 'tenant revoke RPC exists');
SELECT has_function('public', 'ui_tenant_support_alert_v1', ARRAY[]::text[], 'tenant alert read exists');
SELECT has_function('request_guard', 'support_session_allows_v1', ARRAY['text','text'], 'support request guard exists');
SELECT col_type_is('public', 'tenant_support_sessions', 'requested_resource_scopes', 'jsonb', 'session scopes are JSONB');
SELECT ok(has_table_privilege('authenticated', 'public.tenant_support_access_requests', 'SELECT') IS FALSE, 'request ledger is not directly readable');

CREATE FUNCTION pg_temp.act_as(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', COALESCE(p_user::text, ''), true), set_config('request.jwt.claim.role', 'authenticated', true),
    set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated', 'aal', 'aal2')::text, true);
$$;

SELECT ok(NOT has_table_privilege(r, t, 'SELECT,INSERT,UPDATE,DELETE'), r || ' has no direct access to ' || t)
FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r, unnest(ARRAY['public.organization_lifecycle', 'public.tenant_support_sessions']) t;
SELECT ok(NOT has_function_privilege('anon', p.oid, 'EXECUTE') AND has_function_privilege('authenticated', p.oid, 'EXECUTE'),
  p.oid::regprocedure || ' is for signed-in users only')
FROM pg_proc p WHERE p.pronamespace = 'api'::regnamespace AND p.proname IN ('ui_platform_tenants_v1', 'ui_platform_tenant_detail_v1',
  'ui_support_access_sessions_v1', 'ui_tenant_account_v1', 'tenant_lifecycle_change_v1', 'support_access_start_v1',
  'support_access_end_v1', 'tenant_export_page_v1');

CREATE FUNCTION pg_temp.approved_visit(args jsonb, approver uuid) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  requester uuid := auth.uid();
  request_id uuid := (api.support_access_request_v1(args || '{"ticket_reference":"T-12"}'::jsonb) ->> 'request_id')::uuid;
BEGIN
  PERFORM pg_temp.act_as(approver);
  PERFORM api.support_access_approve_v1(request_id);
  PERFORM pg_temp.act_as(requester);
  RETURN api.support_access_start_approved_v1(request_id);
END;
$$;

CREATE FUNCTION pg_temp.test_tenant_lifecycle() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  home uuid := gen_random_uuid();
  acme uuid := gen_random_uuid();
  other uuid := gen_random_uuid();
  staff uuid := gen_random_uuid();
  staff2 uuid := gen_random_uuid();
  admin uuid := gen_random_uuid();
  driver uuid := gen_random_uuid();
  other_admin uuid := gen_random_uuid();
  acme_client uuid := gen_random_uuid();
  other_client uuid := gen_random_uuid();
  acme_address uuid := gen_random_uuid();
  acme_shipment uuid := gen_random_uuid();
  acme_device uuid := gen_random_uuid();
  acme_case uuid := gen_random_uuid();
  acme_call uuid := gen_random_uuid();
  acme_application uuid := gen_random_uuid();
  acme_run uuid := gen_random_uuid();
  acme_run_step uuid := gen_random_uuid();
  old_run uuid := gen_random_uuid();
  old_run_step uuid := gen_random_uuid();
  args jsonb := jsonb_build_object('organization_id', acme, 'reason', 'Case 17', 'minutes', 15, 'ticket_reference', 'T-17');
  request_id uuid;
  checkpoint_sql text := format('UPDATE public.organization_lifecycle SET erase_after = gen_random_uuid(), erase_step = erase_step + 1 WHERE organization_id = %L', other);
  plan_version uuid;
  scope jsonb;
  session_id uuid;
  result jsonb;
  mapping uuid := gen_random_uuid();
  passes int := 0;
  token text := gen_random_uuid()::text;
  change text := 'SELECT api.tenant_lifecycle_change_v1(%L::jsonb)';
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug) VALUES (home, 'Lifecycle Home', 'lc-' || home),
    (acme, 'Lifecycle Acme', 'lc-' || acme), (other, 'Lifecycle Other', 'lc-' || other);
  PERFORM set_config('app.organization_onboarding_source', '', true);
  INSERT INTO auth.users (id, email) SELECT id, id || '@example.test' FROM unnest(ARRAY[staff, staff2, admin, driver, other_admin]) AS id;
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  VALUES (staff, home, staff || '@example.test', 'Staff One', 'ops_admin', 'active', 'platform'),
    (staff2, home, staff2 || '@example.test', 'Staff Two', 'ops_admin', 'active', 'platform'),
    (admin, acme, admin || '@example.test', 'Acme Admin', 'ops_admin', 'active', 'tenant'),
    (driver, acme, driver || '@example.test', 'Acme Driver', 'driver', 'active', 'tenant'),
    (other_admin, other, other_admin || '@example.test', 'Other Admin', 'ops_admin', 'active', 'tenant')
  ON CONFLICT (id) DO UPDATE SET organization_id = EXCLUDED.organization_id, full_name = EXCLUDED.full_name,
    user_type = EXCLUDED.user_type, status = EXCLUDED.status, access_scope_type = EXCLUDED.access_scope_type;
  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (acme_client, acme, 'Acme Client', 'lc-' || acme_client, 'active'), (other_client, other, 'Other Client', 'lc-' || other_client, 'active');
  INSERT INTO public.recipients (organization_id, client_id, name, phone_number, preferred_language)
  VALUES (acme, acme_client, 'Synthetic Person A', '+966500000001', 'ar'), (acme, acme_client, 'Synthetic Person B', '+966500000002', 'ar'),
    (other, other_client, 'Synthetic Person C', '+966500000003', 'ar');
  INSERT INTO public.addresses (id, organization_id, client_id, raw_input, line1, city, province, country, validation_status)
  VALUES (acme_address, acme, acme_client, 'Synthetic street 1', 'Synthetic street 1', 'Riyadh', 'Riyadh', 'SA', 'pending');
  INSERT INTO public.mapping_configs (id, organization_id, mapping_type, mapping_key, mapping_config)
  VALUES (mapping, acme, 'webhook_inbound', 'lc-' || acme, '{}'::jsonb);
  INSERT INTO public.webhook_sources (organization_id, name, source_identifier, provider_type, mapping_config_id, auth_token_hash, enabled)
  VALUES (acme, 'Lifecycle source', 'lc-' || acme, 'generic', mapping, extensions.crypt(token, extensions.gen_salt('bf', 4)), true);

  INSERT INTO public.webhook_sources (organization_id, name, source_identifier, provider_type, mapping_config_id, auth_token_hash, enabled, managed_metadata)
  VALUES (acme, 'Archived source', 'lc-archived-' || acme, 'generic', mapping, extensions.crypt('old', extensions.gen_salt('bf', 4)), false,
    '{"lifecycle": "archived"}'::jsonb);
  INSERT INTO storage.objects (bucket_id, name) VALUES
    ('fieldops-evidence', acme || '/pod/photo.jpg'), ('labels', 'bundles/' || acme || '/labels.pdf'), ('tabular-imports', 'lc-import-' || acme || '.csv'),
    ('fieldops-evidence', 'driver-applications/' || acme_application || '/licence.jpg'), ('fieldops-evidence', other || '/pod/photo.jpg');
  -- Records that hold personal data. Only the erasure of these rows is under test, not the flows that write them.
  SET LOCAL session_replication_role = replica;
  INSERT INTO public.artifacts (organization_id, storage_bucket, storage_key) VALUES (acme, 'tabular-imports', 'lc-import-' || acme || '.csv');
  INSERT INTO public.driver_documents (organization_id, user_id, doc_type, status) VALUES (acme, driver, 'licence', 'verified');
  INSERT INTO public.marketplace_participant_requests (id, requested_participant_type_key, approved_organization_id, email, full_name, organization_name, phone, verification_documents)
  VALUES (acme_application, 'driver', acme, acme_application || '@example.test', 'Synthetic Driver', 'Acme', 'synthetic', '{"licence": "synthetic"}');
  INSERT INTO public.workflow_runs (id, workflow_template_id, workflow_template_version, entry_point, workflow_status, context)
  SELECT acme_run, t.id, 1, 'manual', 'in_progress', jsonb_build_object('organization_id', acme, 'recipient_name', 'Synthetic')
  FROM public.workflow_templates t ORDER BY t.id LIMIT 1;
  INSERT INTO public.workflow_run_steps (id, workflow_run_id, workflow_template_step_id, sequence_order, step_status, operation_name, operation_result, max_retries, handler_key, handler_version)
  SELECT acme_run_step, acme_run, s.id, 1, 'pending', 'lifecycle', '{"recipient_name": "Synthetic"}', 3, s.handler_key, 'v1'
  FROM public.workflow_template_steps s ORDER BY s.id LIMIT 1;
  -- An earlier release stored runs that name the tenant only in their payload.
  INSERT INTO public.workflow_runs (id, workflow_template_id, workflow_template_version, entry_point, workflow_status, context)
  SELECT old_run, t.id, 1, 'manual', 'in_progress', jsonb_build_object('payload', jsonb_build_object('organization_id', acme, 'recipient_name', 'Synthetic'))
  FROM public.workflow_templates t WHERE t.scope_type = 'global' ORDER BY t.id LIMIT 1;
  INSERT INTO public.workflow_run_steps (id, workflow_run_id, workflow_template_step_id, sequence_order, step_status, operation_name, operation_result, max_retries, handler_key, handler_version)
  SELECT old_run_step, old_run, s.id, 1, 'pending', 'lifecycle', '{"recipient_name": "Synthetic"}', 3, s.handler_key, 'v1'
  FROM public.workflow_template_steps s ORDER BY s.id LIMIT 1;
  INSERT INTO public.shipments (id, organization_id, client_id, service_type, tracking_number, status, special_instructions, metadata)
  VALUES (acme_shipment, acme, acme_client, 'standard', 'LC-' || acme_shipment, 'delivered', 'Synthetic note', '{"recipient_phone": "synthetic", "weight": 2}');
  INSERT INTO public.shipment_actions (shipment_id, organization_id, client_id, action_type, action_category, "timestamp", notes, action_data)
  VALUES (acme_shipment, acme, acme_client, 'delivered', 'delivery', now(), 'Synthetic note', jsonb_build_object('delivery_completion', jsonb_build_object(
    'completion_kind', 'full', 'recipient_name', 'Synthetic Person A', 'recipient_identity_last4', '0000',
    'geostamp', jsonb_build_object('latitude', '1', 'longitude', '1'))));
  INSERT INTO public.user_devices (id, organization_id, user_id, device_platform, device_identifier_sha256, device_label, revoked_at, revoked_reason)
  VALUES (acme_device, acme, driver, 'ios', md5(acme_device::text), 'Synthetic phone', now(), 'lost');
  INSERT INTO public.scan_events (organization_id, scan_type, barcode, captured_at, device_id, metadata)
  VALUES (acme, 'pickup', 'LC-1', now(), acme_device, '{"note": "synthetic", "mode": "camera"}');
  INSERT INTO public.support_cases (id, organization_id, subject, metadata)
  VALUES (acme_case, acme, 'Synthetic subject', '{"requester_name": "Synthetic Person A", "source": "portal"}');
  INSERT INTO public.support_messages (organization_id, support_case_id, direction, channel, body) VALUES (acme, acme_case, 'inbound', 'portal', 'Synthetic body');
  INSERT INTO public.outbound_calls (id, call_type, target_type, target_id, method, url, workflow_run_step_id, shipment_id)
  VALUES (acme_call, 'sms', 'shipment', acme_shipment, 'POST', 'https://example.test', gen_random_uuid(), acme_shipment);
  INSERT INTO public.comms_attempts (outbound_call_id, provider_id, attempt_number, status) VALUES (acme_call, gen_random_uuid(), 1, 'sent');
  SET LOCAL session_replication_role = origin;

  SET LOCAL ROLE authenticated;

  -- Who may administer tenants.
  PERFORM pg_temp.act_as(admin);
  RETURN NEXT throws_like('SELECT api.ui_platform_tenants_v1()', 'platform_staff_required%', 'a tenant administrator cannot list tenants');
  RETURN NEXT throws_like(format('SELECT api.ui_platform_tenant_detail_v1(%L)', other), 'platform_staff_required%', 'nor open another tenant');
  RETURN NEXT throws_like(format('SELECT api.support_access_start_v1(%L::jsonb)', jsonb_build_object('organization_id', other, 'reason', 'x', 'minutes', 15)),
    'platform_staff_required%', 'nor start support access');
  RETURN NEXT throws_like(format(change, jsonb_build_object('organization_id', acme, 'action', 'suspend', 'reason', 'x')),
    'platform_staff_required%', 'nor suspend its own organization');
  RETURN NEXT throws_like(format(change, jsonb_build_object('organization_id', other, 'action', 'schedule_closure', 'reason', 'x', 'confirm_name', 'Lifecycle Other')),
    'platform_staff_required%', 'nor close another organization');
  PERFORM pg_temp.act_as(NULL);
  RETURN NEXT throws_like('SELECT api.ui_platform_tenants_v1()', 'platform_staff_required%', 'a request without a user is refused');

  PERFORM pg_temp.act_as(staff);
  RETURN NEXT ok(jsonb_path_exists(api.ui_platform_tenants_v1(), '$.tenants[*] ? (@.id == $id && @.active_users == 2 && @.health == "good")',
    jsonb_build_object('id', acme)), 'platform staff see the tenant and its users');
  RETURN NEXT is(api.ui_platform_tenant_detail_v1(home) -> 'allowed_actions', '[]'::jsonb, 'no action is offered on the staff organization');
  RETURN NEXT throws_ok(format(change, jsonb_build_object('organization_id', home, 'action', 'suspend', 'reason', 'x')), '22023', 'own_organization',
    'staff cannot suspend their own organization');
  RETURN NEXT throws_ok(format(change, jsonb_build_object('organization_id', acme, 'action', 'suspend', 'reason', ' ')), '22023', 'reason_required', 'a reason is required');
  RETURN NEXT throws_ok(format(change, jsonb_build_object('organization_id', acme, 'action', 'erase', 'reason', 'x', 'confirm_name', 'Lifecycle Acme')),
    '22023', 'tenant_action_not_allowed', 'an active tenant cannot be erased');

  -- Suspension blocks people and machines. Only staff can lift it.
  RETURN NEXT is(api.tenant_lifecycle_change_v1(jsonb_build_object('organization_id', acme, 'action', 'suspend', 'reason', 'Unpaid')) ->> 'lifecycle_status',
    'suspended', 'staff suspend a tenant');
  RETURN NEXT ok(jsonb_path_exists(api.ui_platform_tenants_v1(), '$.tenants[*] ? (@.id == $id && @.health == "blocked")', jsonb_build_object('id', acme)), 'it shows as blocked');
  PERFORM pg_temp.act_as(admin);
  RETURN NEXT is(public.current_user_org_id(), NULL, 'its users lose their organization');
  RETURN NEXT ok(NOT public.user_has_capability_v1('shipments.read'), 'and their permissions');
  RETURN NEXT is((SELECT count(*)::int FROM public.recipients), 0, 'and their data');
  RETURN NEXT throws_like('SELECT api.ui_me_v1()', '%organization_suspended%', 'the Console says why');
  PERFORM pg_temp.act_as(other_admin);
  RETURN NEXT is(public.current_user_org_id(), other, 'other tenants are not affected');
  RESET ROLE;
  UPDATE public.organizations SET billing_status = 'active' WHERE id = acme;
  RETURN NEXT is((SELECT enabled FROM public.get_webhook_source_by_token(token)), false, 'its webhooks and API keys stop');
  RETURN NEXT ok(NOT public.organization_access_open_v1(acme), 'a billing update does not lift the suspension');
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.act_as(staff);
  RETURN NEXT throws_ok(format(change, jsonb_build_object('organization_id', '00000000-0000-0000-0000-000000000000', 'action', 'suspend', 'reason', 'x')),
    'P0002', 'tenant_not_found', 'the shared organization is not a tenant');
  RETURN NEXT is(api.tenant_lifecycle_change_v1(jsonb_build_object('organization_id', acme, 'action', 'reactivate', 'reason', 'Paid')) ->> 'lifecycle_status',
    'active', 'staff reactivate it');
  RETURN NEXT ok(jsonb_path_query_array(api.ui_platform_tenant_detail_v1(acme), '$.history[*].action') @> '["reactivate", "suspend"]'::jsonb, 'both changes are in the history');
  PERFORM pg_temp.act_as(admin);
  RETURN NEXT is(public.current_user_org_id(), acme, 'its users are back');
  RESET ROLE;
  RETURN NEXT is((SELECT enabled FROM public.get_webhook_source_by_token(token)), true, 'and so are its webhooks');
  SET LOCAL ROLE authenticated;

  -- Support access narrows staff to one tenant.
  PERFORM pg_temp.act_as(staff);
  RETURN NEXT throws_ok(format('SELECT api.support_access_start_v1(%L::jsonb)', jsonb_build_object('organization_id', acme, 'reason', 'x', 'minutes', 241)),
    '22023', 'support_session_length_not_allowed', 'the longest session comes from the policy');
  result := pg_temp.approved_visit(jsonb_build_object('organization_id', acme, 'reason', 'Case 12', 'minutes', 60), staff2);
  session_id := (result #>> '{session,id}')::uuid;
  RETURN NEXT is(public.current_user_org_id(), acme, 'the session moves staff into the tenant');
  RETURN NEXT is(public.current_user_scope_type(), 'tenant', 'with tenant scope');
  RETURN NEXT is(public.current_user_scope_id(), acme, 'and the tenant as its scope');
  RETURN NEXT is((SELECT count(DISTINCT organization_id)::int FROM public.recipients), 1, 'staff see no other tenant during the session');
  RETURN NEXT is(api.ui_me_v1() #>> '{support_session,id}', session_id::text, 'the identity names the session');
  RETURN NEXT is(api.ui_me_v1() #>> '{org,id}', acme::text, 'and the visited organization');
  RETURN NEXT is(api.ui_me_v1() #>> '{user,id}', staff::text, 'but keeps the real user');
  RETURN NEXT throws_like('SELECT api.ui_platform_tenants_v1()', 'platform_staff_required%', 'tenant administration is closed during the session');
  RETURN NEXT throws_like($$SELECT api.tenant_export_page_v1('users')$$, 'tenant_user_required%', 'staff cannot export as the customer');
  RETURN NEXT throws_like(format(change, jsonb_build_object('organization_id', acme, 'action', 'schedule_closure', 'reason', 'x', 'confirm_name', 'Lifecycle Acme')),
    'tenant_user_required%', 'nor close the account as the customer');
  RETURN NEXT is(api.ui_tenant_account_v1() -> 'can_manage', 'false'::jsonb, 'the account page is read-only for them');

  RETURN NEXT ok(request_guard.support_session_allows_v1('POST', '/rpc/ui_list_resource_v1'), 'a view-only session reads lists');
  RETURN NEXT ok(request_guard.support_session_allows_v1('GET', '/shipments'), 'and records');
  RETURN NEXT ok(request_guard.support_session_allows_v1('POST', '/rpc/support_access_end_v1'), 'and can be ended');
  RETURN NEXT ok(NOT request_guard.support_session_allows_v1('POST', '/rpc/ui_execute_command_v1'), 'but runs no command');
  RETURN NEXT ok(NOT request_guard.support_session_allows_v1('PATCH', '/recipients'), 'changes no record');
  RETURN NEXT ok(NOT request_guard.support_session_allows_v1('POST', '/rpc/auth_get_active_role_v1'), 'submits no device proof: that function asks this first');
  RETURN NEXT ok(NOT request_guard.support_session_allows_v1('POST', '/rpc/resolve_tabular_import_policy_v1'), 'uploads no import file: that function asks this first');
  RETURN NEXT ok(NOT request_guard.support_session_allows_v1('POST', '/rpc/does_not_exist'), 'and calls nothing unknown');
  PERFORM set_config('request.method', 'POST', true), set_config('request.path', '/rpc/ui_execute_command_v1', true);
  RETURN NEXT throws_ok('SELECT request_guard.enforce_privileged_session_v1()', 'PT403', 'support_access_view_only', 'the request guard enforces it');
  PERFORM pg_temp.act_as(admin);
  RETURN NEXT lives_ok('SELECT request_guard.enforce_privileged_session_v1()', 'users without a session are not affected');
  PERFORM pg_temp.act_as(driver);
  PERFORM set_config('request.path', '/rpc/auth_get_active_role_v1', true);
  RETURN NEXT lives_ok('SELECT request_guard.enforce_privileged_session_v1()', 'a driver may ask for their own role');
  RETURN NEXT lives_ok('SELECT * FROM api.auth_get_active_role_v1()', 'and gets an answer');
  PERFORM set_config('request.method', '', true), set_config('request.path', '', true);
  PERFORM pg_temp.act_as(staff);
  RETURN NEXT throws_ok(format('INSERT INTO storage.objects (bucket_id, name, owner) VALUES (''fieldops-evidence'', %L, %L)', acme || '/designer/a.png', staff),
    '42501', NULL, 'a view-only visit stores no file');

  -- The customer sees the visit and can end it.
  PERFORM pg_temp.act_as(driver);
  RETURN NEXT throws_like(format('SELECT api.support_access_end_v1(%L)', session_id), 'support_session_not_found%', 'a driver cannot end the visit');
  PERFORM pg_temp.act_as(other_admin);
  RETURN NEXT throws_like(format('SELECT api.support_access_end_v1(%L)', session_id), 'support_session_not_found%', 'nor can another tenant');
  RETURN NEXT is(jsonb_array_length(api.ui_tenant_account_v1() -> 'sessions'), 0, 'which does not see it either');
  PERFORM pg_temp.act_as(admin);
  RETURN NEXT is(api.ui_tenant_account_v1() #>> '{sessions,0,reason}', 'Case 12', 'the customer sees why support came');
  RETURN NEXT is(api.support_access_end_v1(session_id) #>> '{session,status}', 'ended', 'and ends the visit');
  PERFORM pg_temp.act_as(staff);
  RETURN NEXT is(public.current_user_scope_type(), 'platform', 'staff are back at once');

  PERFORM pg_temp.approved_visit(jsonb_build_object('organization_id', acme, 'reason', 'Case 13', 'minutes', 5,
    'allow_changes', true, 'resource_scopes', jsonb_build_array('support.read','support.write')), staff2);
  RETURN NEXT ok(request_guard.support_session_allows_v1('POST', '/rpc/ui_execute_command_v1'), 'a session opened with changes may change');
  RETURN NEXT lives_ok(format('INSERT INTO storage.objects (bucket_id, name, owner) VALUES (''fieldops-evidence'', %L, %L)', acme || '/designer/b.png', staff),
    'and may store a file');
  RESET ROLE;
  UPDATE public.tenant_support_sessions SET expires_at = now() - interval '1 second' WHERE staff_user_id = staff AND ended_at IS NULL;
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(public.current_user_org_id(), home, 'an expired session stops by itself');
  RETURN NEXT lives_ok(format('SELECT pg_temp.approved_visit(%L::jsonb, %L)', jsonb_build_object('organization_id', acme, 'reason', 'Case 14', 'minutes', 5), staff2),
    'and does not block the next one');
  RESET ROLE;
  UPDATE public.users SET access_scope_type = 'tenant' WHERE id = staff;
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(public.current_user_org_id(), home, 'losing platform access ends the reach of an open session');
  RESET ROLE;
  UPDATE public.users SET access_scope_type = 'platform' WHERE id = staff;
  DELETE FROM public.tenant_support_sessions WHERE staff_user_id = staff;
  WITH plan AS (
    INSERT INTO public.saas_plans (plan_key, name_en, name_ar, status) VALUES ('jit_test', 'Support', 'الدعم', 'active') RETURNING id
  )
  INSERT INTO public.saas_plan_versions (plan_id, version, price_month, published_at)
  SELECT id, 1, 100, now() FROM plan RETURNING id INTO plan_version;
  PERFORM public.saas_start_subscription_v1(acme, plan_version, 'month', NULL, 0, false, now());
  PERFORM public.upsert_settings_value_v1('saas_entitlements_policy', 'tenant', acme,
    '{"version":1,"enabled":true,"enforcement_mode":"hard_fail","limits":[]}', 'pgtap', 1, 'Enforce subscription suspension');
  SET LOCAL ROLE authenticated;

  RETURN NEXT throws_ok(format('SELECT api.support_access_start_v1(%L)', args), '42501', 'support_access_request_not_approved', 'direct start cannot bypass approval');
  RETURN NEXT throws_ok(format('SELECT api.support_access_request_v1(%L)', args - 'ticket_reference'), '22023', 'support_access_ticket_required', 'ticket required');
  RETURN NEXT throws_ok(format('SELECT api.support_access_request_v1(%L)', args || jsonb_build_object('ticket_reference', E'\t')),
    '22023', 'support_access_ticket_required', 'a tab is not a ticket');
  RETURN NEXT throws_ok(format('SELECT api.support_access_request_v1(%L)', args || jsonb_build_object('reason', E' \r\n\u00a0')),
    '22023', 'support_access_request_invalid', 'a reason needs more than whitespace');
  FOREACH scope IN ARRAY ARRAY['[]'::jsonb, '["tenant.export"]', '["tenant.closure"]', '["cross_tenant"]', '["unknown"]', '["support.write"]', 'null'] LOOP
    RETURN NEXT throws_ok(format('SELECT api.support_access_request_v1(%L)', args || jsonb_build_object('resource_scopes', scope)),
      '42501', 'support_access_scope_denied', 'scope denied: ' || scope::text);
  END LOOP;
  RETURN NEXT throws_ok(format('SELECT api.support_access_request_v1(%L)', args || '{"allow_changes":true}'::jsonb),
    '42501', 'support_access_scope_denied', 'read scope does not authorize changes');
  request_id := (api.support_access_request_v1(args) ->> 'request_id')::uuid;
  RETURN NEXT throws_ok(format('SELECT api.support_access_approve_v1(%L)', request_id), '42501', 'support_access_request_not_pending', 'no self-approval');
  PERFORM pg_temp.act_as(staff2);
  RETURN NEXT is(api.ui_support_requests_v1(acme) #>> '{0,ticket_reference}', 'T-17', 'reviewer sees the linked ticket');
  PERFORM api.support_access_approve_v1(request_id);
  RETURN NEXT throws_ok(format('SELECT api.support_access_start_approved_v1(%L)', request_id), '42501', 'support_access_request_not_approved', 'approval is bound to requester');
  PERFORM pg_temp.act_as(staff);
  result := api.support_access_start_approved_v1(request_id) -> 'session';
  RETURN NEXT is(result -> 'requested_resource_scopes', '["support.read"]'::jsonb, 'returned session carries its actual scopes');
  RETURN NEXT ok(NOT request_guard.support_session_allows_v1('GET', '/rpc/tenant_export_page_v1'), 'GET cannot export');
  RETURN NEXT ok(NOT request_guard.support_session_allows_v1('PATCH', '/shipments'), 'read scope cannot write');
  RETURN NEXT is(api.ui_tenant_support_alert_v1(), '{"active":false}'::jsonb, 'visiting staff cannot impersonate tenant');
  RESET ROLE;
  UPDATE public.saas_subscriptions SET status = 'suspended' WHERE organization_id = acme;
  INSERT INTO public.retention_legal_holds (relation_name, record_id, organization_id, reason, released_at)
  VALUES ('public.tenant_support_access_requests', request_id, acme, 'Preserve ticket', statement_timestamp() + interval '1 day');
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.act_as(other_admin);
  RETURN NEXT is(api.ui_tenant_support_alert_v1(), '{"active":false}'::jsonb, 'no alert in a different tenant');
  RETURN NEXT throws_ok(format('SELECT api.support_access_revoke_v1(%L)', acme), '42501', 'support_access_revoke_denied', 'other tenant cannot revoke');
  PERFORM pg_temp.act_as(admin);
  RETURN NEXT is(api.check_my_plan_entitlement_v1('shipments.created'),
    '{"key":"shipments.created","allowed":false,"reason":"subscription_suspended"}'::jsonb, 'billing blocks new shipments');
  RETURN NEXT is(api.ui_tenant_support_alert_v1() ->> 'staff_name', 'Staff One', 'own tenant sees the operator');
  RETURN NEXT is(api.support_access_revoke_v1(acme) ->> 'sessions_ended', '1', 'revoked immediately');
  RETURN NEXT is(api.ui_tenant_support_alert_v1(), '{"active":false}'::jsonb, 'alert disappears');
  PERFORM pg_temp.act_as(staff);
  RETURN NEXT is(public.current_user_org_id(), home, 'tenant access ends immediately while held');
  RETURN NEXT throws_ok(format('SELECT api.support_access_start_approved_v1(%L)', request_id), '42501', 'support_access_request_not_approved', 'cannot replay revoked approval');
  RESET ROLE;
  RETURN NEXT ok(EXISTS (SELECT FROM public.tenant_support_access_requests r
    JOIN public.tenant_support_sessions s ON s.support_access_request_id = r.id AND s.organization_id = r.organization_id
    WHERE r.id = request_id AND r.organization_id = acme AND r.status = 'revoked' AND r.ticket_reference = 'T-17' AND r.reason = 'Case 17'
      AND public.retention_is_held_v1('public.tenant_support_access_requests', r.id, acme, statement_timestamp())
      AND r.revoked_at IS NOT NULL AND s.id = (result->>'id')::uuid AND s.ended_at >= r.revoked_at AND s.ended_by = admin),
    'revocation preserves the held ticket and reason and ends the linked visit during billing suspension');
  UPDATE public.retention_legal_holds SET released_at = now() WHERE organization_id = acme AND record_id = request_id;
  SET LOCAL ROLE authenticated;
  args := args || '{"allow_changes":true,"resource_scopes":["support.read","support.write"]}'::jsonb;
  request_id := (api.support_access_request_v1(args) ->> 'request_id')::uuid;
  PERFORM pg_temp.act_as(staff2);
  PERFORM api.support_access_approve_v1(request_id);
  PERFORM pg_temp.act_as(staff);
  result := api.support_access_start_v1(args) -> 'session';
  RETURN NEXT is(result -> 'requested_resource_scopes', args -> 'resource_scopes', 'legacy entry point consumes only a matching approval');
  RETURN NEXT ok(request_guard.support_session_allows_v1('PATCH', '/shipments'), 'approved writes work');
  RETURN NEXT ok(NOT request_guard.support_session_allows_v1('POST', '/rpc/tenant_lifecycle_change_v1'), 'write scope cannot close tenants');
  RETURN NEXT ok(NOT request_guard.support_session_allows_v1('GET', '/rpc/tenant_export_page_v1'), 'write scope cannot export');
  RETURN NEXT ok(NOT request_guard.support_session_allows_v1('POST', '/rpc/cross_tenant'), 'write scope cannot cross tenants');
  PERFORM api.support_access_end_v1((result ->> 'id')::uuid);
  RETURN NEXT throws_ok(format('SELECT api.support_access_start_v1(%L)', args), '42501', 'support_access_request_not_approved', 'ending a visit does not restore approval');
  RESET ROLE;
  PERFORM public.saas_refresh_standing_v1(acme, now());
  RETURN NEXT throws_ok(format('UPDATE public.tenant_support_access_requests SET status = ''bogus'' WHERE id = %L', request_id),
    '23514', NULL, 'ledger enforces its status lookup');
  RETURN NEXT throws_ok(format('UPDATE public.tenant_support_access_requests SET ticket_reference = %L WHERE id = %L', E'\t', request_id),
    '23514', NULL, 'ledger rejects blank tickets');
  RETURN NEXT throws_ok(format('UPDATE public.tenant_support_access_requests SET reason = %L WHERE id = %L', E'\n ', request_id),
    '23514', NULL, 'ledger rejects blank reasons');
  SET LOCAL ROLE authenticated;

  -- Export stays inside the tenant.
  PERFORM pg_temp.act_as(driver);
  RETURN NEXT throws_like($$SELECT api.tenant_export_page_v1('recipients')$$, 'tenant_user_required%', 'a driver cannot export');
  PERFORM pg_temp.act_as(admin);
  result := api.tenant_export_page_v1('recipients', NULL, 1);
  RETURN NEXT is(jsonb_array_length(result -> 'rows'), 1, 'the export is paged');
  RETURN NEXT is((SELECT count(*)::int FROM jsonb_array_elements(api.tenant_export_page_v1('recipients') -> 'rows') r WHERE r ->> 'organization_id' = acme::text), 2,
    'the export holds the rows of the tenant');
  RETURN NEXT is(jsonb_array_length(api.tenant_export_page_v1('recipients') -> 'rows'), 2, 'and only those');
  RETURN NEXT is(jsonb_array_length(api.tenant_export_page_v1('recipients', (result ->> 'next')::uuid, 1) -> 'rows'), 1, 'the next page continues');
  FOR result IN SELECT * FROM jsonb_array_elements(api.ui_tenant_account_v1() -> 'datasets') LOOP
    RETURN NEXT is(jsonb_array_length(api.tenant_export_page_v1(result ->> 'key') -> 'rows'), (result ->> 'rows')::int, 'export and count agree for ' || (result ->> 'key'));
  END LOOP;
  RETURN NEXT throws_ok($$SELECT api.tenant_export_page_v1('settings')$$, '22023', 'export_dataset_unknown', 'other tables cannot be exported');
  RETURN NEXT isnt(api.ui_tenant_account_v1() ->> 'last_export_at', NULL, 'the export is recorded');

  -- Closing: notice first, access until the date, then staff close and erase.
  RETURN NEXT throws_ok(format(change, jsonb_build_object('organization_id', acme, 'action', 'schedule_closure', 'reason', 'Leaving', 'confirm_name', 'Acme')),
    '22023', 'confirm_name_mismatch', 'the customer confirms with the exact name');
  RETURN NEXT is(api.tenant_lifecycle_change_v1(jsonb_build_object('organization_id', acme, 'action', 'schedule_closure', 'reason', 'Leaving', 'confirm_name', 'Lifecycle Acme')) ->> 'lifecycle_status',
    'closing', 'the customer plans the closure');
  RETURN NEXT is(public.current_user_org_id(), acme, 'and keeps access until the date');
  RETURN NEXT is(api.tenant_lifecycle_change_v1(jsonb_build_object('organization_id', acme, 'action', 'cancel_closure', 'reason', 'Staying')) ->> 'lifecycle_status', 'active', 'and can change its mind');
  PERFORM api.tenant_lifecycle_change_v1(jsonb_build_object('organization_id', acme, 'action', 'schedule_closure', 'reason', 'Leaving', 'confirm_name', 'Lifecycle Acme'));
  PERFORM pg_temp.act_as(staff);
  RETURN NEXT throws_ok(format(change, jsonb_build_object('organization_id', acme, 'action', 'close', 'reason', 'x', 'confirm_name', 'Lifecycle Acme')),
    '22023', 'tenant_action_not_allowed', 'staff cannot close before the date');
  PERFORM api.tenant_lifecycle_change_v1(jsonb_build_object('organization_id', acme, 'action', 'suspend', 'reason', 'x'));
  RETURN NEXT is(api.tenant_lifecycle_change_v1(jsonb_build_object('organization_id', acme, 'action', 'reactivate', 'reason', 'x')) ->> 'lifecycle_status', 'closing',
    'a suspension in between keeps the planned date');
  RESET ROLE;
  UPDATE public.organization_lifecycle SET closure_scheduled_for = now() - interval '1 day' WHERE organization_id = acme;
  RETURN NEXT throws_ok(format('SELECT public.tenant_erase_batch_v1(%L)', acme), '22023', 'tenant_not_closed', 'nothing is erased before the tenant is closed');
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.approved_visit(jsonb_build_object('organization_id', acme, 'reason', 'Case 15', 'minutes', 5), staff2);
  PERFORM pg_temp.act_as(staff2);
  request_id := (api.support_access_request_v1(args) ->> 'request_id')::uuid;
  RETURN NEXT throws_ok(format(change, jsonb_build_object('organization_id', acme, 'action', 'close', 'reason', 'x', 'confirm_name', 'acme')),
    '22023', 'confirm_name_mismatch', 'closing needs the exact name');
  RETURN NEXT is(api.tenant_lifecycle_change_v1(jsonb_build_object('organization_id', acme, 'action', 'close', 'reason', 'Notice over', 'confirm_name', 'Lifecycle Acme')) ->> 'lifecycle_status', 'closed', 'staff close it after the date');
  PERFORM pg_temp.act_as(staff);
  RETURN NEXT is(public.current_user_org_id(), home, 'closing ends support access');
  RETURN NEXT throws_ok(format('SELECT api.support_access_approve_v1(%L)', request_id), 'P0002', 'tenant_not_available', 'no approval after closure');
  RETURN NEXT throws_ok(format('SELECT api.support_access_request_v1(%L)', jsonb_build_object('organization_id', acme, 'reason', 'Case', 'ticket_reference', 'T-42')),
    'P0002', 'tenant_not_available', 'closed tenants cannot acquire new support text');
  PERFORM pg_temp.act_as(admin);
  RETURN NEXT throws_like('SELECT api.ui_me_v1()', '%organization_closed%', 'its users are told it is closed');

  PERFORM pg_temp.act_as(staff);
  result := api.tenant_lifecycle_change_v1(jsonb_build_object('organization_id', acme, 'action', 'erase', 'reason', 'Requested', 'confirm_name', 'Lifecycle Acme'));
  RETURN NEXT is((SELECT string_agg(replace(replace(f ->> 'name', acme::text, 'org'), acme_application::text, 'application'), ' ' ORDER BY f ->> 'name' COLLATE "C")
      FROM jsonb_array_elements(result -> 'files') f WHERE f ->> 'name' NOT LIKE '%/designer/%'),
    (SELECT string_agg(replace(replace(n, acme::text, 'org'), acme_application::text, 'application'), ' ' ORDER BY n COLLATE "C") FROM unnest(ARRAY[
      acme || '/pod/photo.jpg', 'bundles/' || acme || '/labels.pdf', 'lc-import-' || acme || '.csv', 'driver-applications/' || acme_application || '/licence.jpg']) n),
    'an erasure starts with the stored files of the tenant');
  RETURN NEXT is(api.tenant_lifecycle_change_v1(jsonb_build_object('organization_id', acme, 'action', 'erase', 'reason', 'Requested', 'confirm_name', 'Lifecycle Acme')) -> 'done',
    'false'::jsonb, 'it does not finish while files remain');
  -- The Storage API deletes with the rights of the caller.
  PERFORM set_config('storage.allow_delete_query', 'true', true);
  PERFORM pg_temp.act_as(other_admin);
  DELETE FROM storage.objects WHERE name LIKE '%' || acme || '%';
  GET DIAGNOSTICS passes = ROW_COUNT;
  RETURN NEXT is(passes, 0, 'another tenant cannot delete them');
  PERFORM pg_temp.act_as(staff);
  DELETE FROM storage.objects WHERE bucket_id IS NOT NULL;
  GET DIAGNOSTICS passes = ROW_COUNT;
  RETURN NEXT is(passes, jsonb_array_length(result -> 'files'), 'staff can delete exactly those files');
  passes := 0;
  LOOP
    result := api.tenant_lifecycle_change_v1(jsonb_build_object('organization_id', acme, 'action', 'erase', 'reason', 'Requested', 'confirm_name', 'Lifecycle Acme'));
    passes := passes + 1;
    EXIT WHEN (result ->> 'done')::boolean OR passes > 20;
  END LOOP;
  RETURN NEXT is(result ->> 'lifecycle_status', 'erased', 'staff erase it');
  RESET ROLE;
  RETURN NEXT is((SELECT count(*)::int FROM public.recipients WHERE organization_id = acme AND (name <> 'Erased' OR phone_number NOT LIKE '+999%')), 0, 'recipients are anonymous');
  RETURN NEXT is((SELECT count(*)::int FROM public.recipients WHERE organization_id = acme), 2, 'their rows stay for the shipments');
  RETURN NEXT is((SELECT raw_input || COALESCE(line1, '') FROM public.addresses WHERE id = acme_address), 'Erased', 'addresses are erased');
  RETURN NEXT is((SELECT count(*)::int FROM public.address_versions WHERE organization_id = acme), 0, 'with their history');
  RETURN NEXT is((SELECT count(*)::int FROM auth.users WHERE id IN (admin, driver)), 0, 'sign-in accounts are gone');
  RETURN NEXT is((SELECT count(*)::int FROM public.users WHERE organization_id = acme AND full_name <> 'Erased user'), 0, 'people are anonymous');
  RETURN NEXT is((SELECT special_instructions || metadata::text FROM public.shipments WHERE id = acme_shipment), NULL, 'shipment instructions are gone');
  RETURN NEXT is((SELECT metadata FROM public.shipments WHERE id = acme_shipment), '{"weight": 2}'::jsonb, 'shipment facts stay');
  RETURN NEXT is((SELECT concat_ws('/', delivery_completion_kind, recipient_name, pod_identity_last4, pod_geostamp_latitude, notes)
    FROM public.shipment_actions WHERE shipment_id = acme_shipment), 'full', 'a delivery keeps its outcome, not who received it or where');
  RETURN NEXT is((SELECT metadata FROM public.scan_events WHERE organization_id = acme), '{"mode": "camera"}'::jsonb, 'scans of a revoked phone are cleaned');
  RETURN NEXT is((SELECT count(*)::int FROM public.user_devices WHERE organization_id = acme), 0, 'phones are gone');
  RETURN NEXT is((SELECT metadata FROM public.support_cases WHERE id = acme_case AND subject IS NULL), '{"source": "portal"}'::jsonb, 'support cases are cleaned');
  RETURN NEXT is((SELECT count(*)::int FROM public.support_messages WHERE organization_id = acme AND body IS NOT NULL), 0, 'with their messages');
  RETURN NEXT is((SELECT count(*)::int FROM public.outbound_calls WHERE id = acme_call), 0, 'sent messages are gone');
  RETURN NEXT is((SELECT count(*)::int FROM storage.objects WHERE name = other || '/pod/photo.jpg'), 1, 'another tenant keeps its files');
  RETURN NEXT is((SELECT workflow_status || context::text FROM public.workflow_runs WHERE id = acme_run),
    'cancelled' || jsonb_build_object('organization_id', acme)::text, 'an open run is cancelled and holds no input');
  RETURN NEXT is((SELECT step_status || COALESCE(operation_result::text, '') FROM public.workflow_run_steps WHERE id = acme_run_step), 'skipped', 'nor output');
  RETURN NEXT is((SELECT workflow_status || context::text FROM public.workflow_runs WHERE id = old_run),
    'cancelled' || jsonb_build_object('payload', jsonb_build_object('organization_id', acme))::text, 'nor does a run that names the tenant only in its payload');
  RETURN NEXT is((SELECT step_status || COALESCE(operation_result::text, '') FROM public.workflow_run_steps WHERE id = old_run_step), 'skipped', 'or its step');
  RETURN NEXT is((SELECT count(*)::int FROM public.audit_table_changes WHERE table_name IN ('workflow_runs', 'workflow_run_steps')
    AND pk ->> 'id' IN (acme_run::text, acme_run_step::text, old_run::text, old_run_step::text) AND COALESCE(row_old, row_new) IS NOT NULL), 0, 'their audit trail holds no old values');
  RETURN NEXT is((SELECT full_name || COALESCE(phone, '') || verification_documents::text FROM public.marketplace_participant_requests WHERE id = acme_application),
    'Erased{}', 'driver applications are anonymous');
  RETURN NEXT is((SELECT count(*)::int FROM public.artifacts WHERE organization_id = acme) + (SELECT count(*)::int FROM public.driver_documents WHERE organization_id = acme),
    0, 'documents are gone');
  RETURN NEXT is((SELECT count(*)::int FROM public.webhook_sources WHERE organization_id = acme AND enabled), 0, 'webhook sources are off');
  RETURN NEXT is((SELECT count(*)::int FROM public.audit_table_changes WHERE organization_id = acme AND (row_old IS NOT NULL OR row_new IS NOT NULL)), 0, 'the audit trail holds no old values');
  RETURN NEXT ok((SELECT count(*) > 0 FROM public.audit_table_changes WHERE organization_id = acme), 'but still shows what changed');
  RETURN NEXT is((SELECT name FROM public.recipients WHERE organization_id = other), 'Synthetic Person C', 'another tenant keeps its data');
  RETURN NEXT is((SELECT count(*)::int FROM auth.users WHERE id IN (staff, staff2, other_admin)), 3, 'and its sign-ins');
  RETURN NEXT throws_like(format('DELETE FROM public.address_versions WHERE organization_id = %L', other), '%append-only%', 'address history stays append-only elsewhere')
    WHERE EXISTS (SELECT 1 FROM public.address_versions WHERE organization_id = other);

  -- Simulate an upgrade after the decision step, with only log cleanup left.
  INSERT INTO public.tenant_support_access_requests (organization_id, requested_by, reason, ticket_reference, requested_resource_scopes, minutes)
  VALUES (other, staff, 'Private', 'T-99', '["support.read"]', 15) RETURNING id INTO request_id;
  PERFORM public.log_decision(other, 'tenant_support_access', 'tenant_support_access_request', request_id,
    'request', 'pending', 'fixture', NULL, '{"ticket_reference":"T-99"}', 'Private');
  INSERT INTO public.organization_lifecycle (organization_id, status, erase_step) VALUES (other, 'closed', 9999)
  ON CONFLICT (organization_id) DO UPDATE SET status = 'closed', erase_step = 9999;
  ALTER FUNCTION public.retention_is_held_v1(text,uuid,uuid,timestamptz) RENAME TO held_fixture_v1;
  RETURN NEXT throws_ok(checkpoint_sql, '55000', 'tenant_erasure_preflight_unavailable', 'a missing retention helper prevents scrubbing');
  ALTER FUNCTION public.held_fixture_v1(text,uuid,uuid,timestamptz) RENAME TO retention_is_held_v1;
  ALTER FUNCTION public.tenant_assert_erasure_unheld_v1(uuid) RENAME TO preflight_fixture_v1;
  RETURN NEXT throws_ok(checkpoint_sql, '55000', 'tenant_erasure_preflight_unavailable', 'a missing preflight alone blocks the checkpoint');
  ALTER TABLE public.retention_legal_holds RENAME TO holds_fixture;
  RETURN NEXT throws_ok(checkpoint_sql, '55000', 'tenant_erasure_preflight_unavailable', 'missing preflight and holds table block the checkpoint');
  RETURN NEXT ok(EXISTS (SELECT FROM public.organization_lifecycle l JOIN public.tenant_support_access_requests r USING (organization_id)
    JOIN public.decision_log d ON d.organization_id = l.organization_id AND d.resource_id = r.id
    WHERE l.organization_id = other AND r.id = request_id AND r.ticket_reference = 'T-99' AND r.reason = 'Private'
      AND d.decision_inputs = '{"ticket_reference":"T-99"}' AND d.decision_reason = 'Private' AND NOT l.support_scrubbed
      AND l.erase_step = 9999 AND l.erase_after = '00000000-0000-0000-0000-000000000000'), 'evidence, marker and cursor stay intact');
  ALTER FUNCTION public.preflight_fixture_v1(uuid) RENAME TO tenant_assert_erasure_unheld_v1;
  RETURN NEXT throws_ok(checkpoint_sql, '55000', 'tenant_erasure_preflight_unavailable', 'missing hold storage alone blocks the checkpoint');
  ALTER TABLE public.holds_fixture RENAME TO retention_legal_holds;
  INSERT INTO public.retention_legal_holds (relation_name, record_id, organization_id, reason, released_at)
  VALUES ('public.tenant_support_access_requests', request_id, other, 'Synthetic', statement_timestamp() + interval '1 day');
  RETURN NEXT throws_ok(checkpoint_sql, '55000', 'tenant_erasure_legal_hold', 'the support trigger independently checks the hold');
  RETURN NEXT throws_ok(format('SELECT public.tenant_erase_batch_v1(%L)', other), '55000', 'tenant_erasure_legal_hold', 'future release still blocks');
  RETURN NEXT is((SELECT ticket_reference FROM public.tenant_support_access_requests WHERE id = request_id), 'T-99', 'held ticket unchanged');
  UPDATE public.retention_legal_holds SET released_at = now()
  WHERE relation_name = 'public.tenant_support_access_requests' AND record_id = request_id AND organization_id = other;
  RETURN NEXT ok(public.tenant_erase_batch_v1(other), 'a late batch completes after release');
  RETURN NEXT is((SELECT ARRAY[reason, ticket_reference] FROM public.tenant_support_access_requests WHERE id = request_id),
    ARRAY['Erased', 'Erased'], 'a resumed batch erases support text');
  RETURN NEXT is((SELECT decision_reason || decision_inputs::text FROM public.decision_log WHERE resource_id = request_id AND organization_id = other),
    'Erased{}', 'a late resume also removes the old ticket copy');
END;
$test$;

SELECT * FROM pg_temp.test_tenant_lifecycle();

SELECT * FROM finish();
ROLLBACK;
