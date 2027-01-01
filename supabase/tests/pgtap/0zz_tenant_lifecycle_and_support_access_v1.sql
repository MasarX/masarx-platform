-- Suspension, closure, erasure, support access and export: who may do what, and what it changes.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();
\ir ../helpers/tenant_storage_fixture.psql
SELECT ok(NOT has_function_privilege(r, 'public.tenant_erasure_tick_v1()', 'EXECUTE')
  AND NOT has_function_privilege(r, 'public.tenant_storage_enqueue_v1(uuid,integer)', 'EXECUTE')
  AND NOT has_function_privilege(r, 'public.tenant_storage_authorize_deletion_v1(uuid,uuid)', 'EXECUTE')
  AND NOT has_table_privilege(r, 'public.tenant_erasure_worker_v1', 'SELECT,INSERT,UPDATE,DELETE'),
  r || ' cannot start or bypass a staff request') FROM unnest(ARRAY['authenticated','anon','service_role','ui_rpc_executor']) r;

SELECT ok(NOT has_function_privilege(r,p.oid,'EXECUTE'), r || ' cannot bypass audit via ' || p.proname)
FROM pg_proc p CROSS JOIN unnest(ARRAY['anon','authenticated','service_role','ui_rpc_executor','edge_api_caller_role']) r
WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('ui_platform_tenant_detail_base_v1',
  'ui_platform_tenant_detail_core_v1','tenant_lifecycle_change_core_v1','platform_tenant_batch_v1','platform_tenant_batch_core_v1');
SELECT is(provolatile,'v'::"char",oid::regprocedure || ' permits audit writes') FROM pg_proc
WHERE pronamespace IN ('public'::regnamespace,'api'::regnamespace) AND proname IN ('ui_platform_tenant_detail_v1','tenant_lifecycle_change_v1');

CREATE FUNCTION pg_temp.http_mismatch(args jsonb) RETURNS text LANGUAGE plpgsql
SET request.method = 'POST' SET request.path = '/rpc/tenant_lifecycle_change_v1' AS $$
DECLARE result jsonb := api.tenant_lifecycle_change_v1(args);
BEGIN
  RETURN ok(current_setting('response.status',true) = '400' AND result @> '{"ok":false,"code":"22023","message":"confirm_name_mismatch"}',
    'HTTP name denial for ' || (args->>'action'));
END $$;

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
  application_token uuid;
  driver_key text;
  expected_keys text[];
  acme_run uuid := gen_random_uuid();
  acme_run_step uuid := gen_random_uuid();
  old_run uuid := gen_random_uuid();
  old_run_step uuid := gen_random_uuid();
  session_id uuid;
  result jsonb;
  mapping uuid := gen_random_uuid();
  passes int := 0;
  lease record;
  audited boolean := to_regprocedure('public.ui_tenant_account_core_v1()') IS NOT NULL;
  request jsonb := jsonb_build_object('organization_id',acme,'action','request_erase','reason','Requested','confirm_name','Lifecycle Acme');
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
  INSERT INTO storage.buckets(id,name,public) VALUES ('fieldops-evidence','fieldops-evidence',false) ON CONFLICT DO NOTHING;
  INSERT INTO public.marketplace_participant_requests (id, requested_participant_type_key, requested_organization_id, email,
    full_name, organization_name, phone, verification_documents, reviewed_at, decision_metadata)
  VALUES (acme_application, 'freelancer_driver', acme, acme_application || '@example.test', 'Synthetic Driver', 'Acme', 'synthetic',
    '{"licence":"synthetic"}', now(), '{"request_additional_docs":true,"requested_documents":["license"]}') RETURNING public_status_token INTO application_token;
  driver_key := api.driver_application_document_reserve_v1(application_token, gen_random_uuid(),
    jsonb_build_array(jsonb_build_object('type','license','sha256',repeat('a',64),'size_bytes',1,'content_type','image/jpeg'))) #>> '{manifest,0,storage_key}';
  expected_keys := ARRAY[acme || '/pod/photo.jpg','bundles/' || acme || '/labels.pdf',acme || '/lc-import-' || acme || '.csv',driver_key];
  INSERT INTO storage.objects (bucket_id, name) VALUES
    ('fieldops-evidence', acme || '/pod/photo.jpg'), ('labels', 'bundles/' || acme || '/labels.pdf'), ('tabular-imports', acme || '/lc-import-' || acme || '.csv'),
    ('fieldops-evidence', driver_key), ('fieldops-evidence', other || '/pod/photo.jpg');
  -- Records that hold personal data. Only the erasure of these rows is under test, not the flows that write them.
  SET LOCAL session_replication_role = replica;
  INSERT INTO public.artifacts (organization_id, storage_bucket, storage_key) VALUES (acme, 'tabular-imports', acme || '/lc-import-' || acme || '.csv');
  INSERT INTO public.driver_documents (organization_id, user_id, doc_type, status) VALUES (acme, driver, 'licence', 'verified');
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
  RETURN NEXT throws_ok(format(change, request),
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
  result := api.support_access_start_v1(jsonb_build_object('organization_id', acme, 'reason', 'Case 12', 'minutes', 60));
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

  RESET ROLE;
  IF audited THEN
    RETURN NEXT ok(EXISTS (SELECT FROM audit_events e WHERE e.organization_id = acme AND e.actor_user_id = staff
      AND e.action = 'organization_lifecycle.read' AND to_jsonb(e)->>'support_session_id' = session_id::text
      AND to_jsonb(e)->>'authorization_mode' = 'support_session'),'active account read retains support attribution');
  END IF;
  SET LOCAL ROLE authenticated;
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

  PERFORM api.support_access_start_v1(jsonb_build_object('organization_id', acme, 'reason', 'Case 13', 'minutes', 5, 'allow_changes', true));
  RETURN NEXT ok(request_guard.support_session_allows_v1('POST', '/rpc/ui_execute_command_v1'), 'a session opened with changes may change');
  RETURN NEXT lives_ok(format('INSERT INTO storage.objects (bucket_id, name, owner) VALUES (''fieldops-evidence'', %L, %L)', acme || '/designer/b.png', staff),
    'and may store a file');
  RESET ROLE;
  UPDATE public.tenant_support_sessions SET expires_at = now() - interval '1 second' WHERE staff_user_id = staff AND ended_at IS NULL;
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(public.current_user_org_id(), home, 'an expired session stops by itself');
  RETURN NEXT lives_ok(format('SELECT api.support_access_start_v1(%L::jsonb)', jsonb_build_object('organization_id', acme, 'reason', 'Case 14', 'minutes', 5)),
    'and does not block the next one');
  RESET ROLE;
  UPDATE public.users SET access_scope_type = 'tenant' WHERE id = staff;
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(public.current_user_org_id(), home, 'losing platform access ends the reach of an open session');
  RESET ROLE;
  UPDATE public.users SET access_scope_type = 'platform' WHERE id = staff;
  DELETE FROM public.tenant_support_sessions WHERE staff_user_id = staff;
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
  IF audited THEN RETURN NEXT pg_temp.http_mismatch(request || '{"action":"schedule_closure","confirm_name":"Other"}'); END IF;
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
  PERFORM api.support_access_start_v1(jsonb_build_object('organization_id', acme, 'reason', 'Case 15', 'minutes', 5));
  PERFORM pg_temp.act_as(staff2);
  RETURN NEXT throws_ok(format(change, jsonb_build_object('organization_id', acme, 'action', 'close', 'reason', 'x', 'confirm_name', 'acme')),
    '22023', 'confirm_name_mismatch', 'closing needs the exact name');
  IF audited THEN RETURN NEXT pg_temp.http_mismatch(request || '{"action":"close","confirm_name":"Other"}'); END IF;
  RETURN NEXT is(api.tenant_lifecycle_change_v1(jsonb_build_object('organization_id', acme, 'action', 'close', 'reason', 'Notice over', 'confirm_name', 'Lifecycle Acme')) ->> 'lifecycle_status', 'closed', 'staff close it after the date');
  PERFORM pg_temp.act_as(staff);
  RETURN NEXT is(public.current_user_org_id(), home, 'closing ends support access');
  PERFORM pg_temp.act_as(admin);
  RETURN NEXT throws_like('SELECT api.ui_me_v1()', '%organization_closed%', 'its users are told it is closed');

  PERFORM pg_temp.act_as(staff);
  RETURN NEXT throws_ok(format(change, request || '{"action":"erase"}'), '22023',
    'tenant_erasure_client_upgrade_required','old clients cannot start a blind loop');
  RETURN QUERY SELECT throws_ok(format(change, request || jsonb_build_object('reason',v)), '22023',
    'reason_required','erase requires nonblank text') FROM jsonb_array_elements('["","\t\n ",false,{},42]') v;
  RETURN NEXT throws_ok(format(change, request || '{"confirm_name":"Other"}'), '22023',
    'confirm_name_mismatch','erase requires the exact name');
  IF audited THEN RETURN NEXT pg_temp.http_mismatch(request || '{"confirm_name":"Other"}'); END IF;
  PERFORM pg_temp.act_as(other_admin);
  RETURN NEXT throws_like(format(change, request), '%platform_staff_required%', 'another tenant cannot submit');
  PERFORM pg_temp.act_as(staff);
  RETURN NEXT throws_ok(format(change, request), '55000','tenant_erasure_unavailable','no configured worker');
  RESET ROLE;
  IF audited THEN
    RETURN NEXT is((SELECT count(*) FROM audit_events WHERE organization_id = acme AND action = 'organization_lifecycle.denied'
      AND reason = 'confirm_name_mismatch' AND outcome = 'denied' AND resource_id = acme::text),
      3::bigint,'schedule, close and erase each persist one denial for HTTP only');
    RETURN NEXT is((SELECT count(*) FROM audit_events e WHERE e.actor_user_id = staff AND e.organization_id = acme
      AND e.action = 'organization_lifecycle.read' AND e.resource_id = acme::text AND e.support_session_id IS NULL),
      1::bigint,'one direct staff detail read emits exactly one event');
  END IF;
  RETURN NEXT ok(NOT EXISTS (SELECT FROM tenant_storage_requests_v1 WHERE organization_id = acme),
    'closing and refused actions do not enqueue');
  SET LOCAL ROLE service_role;
  PERFORM api.tenant_storage_claim_deletions_v1(1);
  RESET ROLE;
  INSERT INTO retention_legal_holds(relation_name,record_id,organization_id,reason)
    VALUES ('public.organizations',acme,acme,'Synthetic legal hold');
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(format(change,request),'55000','tenant_erasure_legal_hold','hold blocks request');
  RESET ROLE;
  UPDATE retention_legal_holds SET released_at = now() WHERE record_id = acme;
  PERFORM public.tenant_storage_orphan_scan_v1(acme);
  INSERT INTO tenant_storage_requests_v1(organization_id,closed_at)
    SELECT acme,changed_at FROM organization_lifecycle WHERE organization_id = acme;
  INSERT INTO tenant_storage_deletion_ledger_v1(organization_id,bucket_id,object_name,object_id,status,lease_token,lease_until,delete_authorized_at)
    SELECT acme,bucket_id,name,id,'processing',gen_random_uuid(),'infinity',now() FROM storage.objects WHERE name = acme || '/pod/photo.jpg'
    RETURNING * INTO STRICT lease;
  PERFORM set_config('storage.operation','storage.object.delete',true),set_config('storage.allow_delete_query','true',true),set_config('request.method','DELETE',true),
    set_config('request.jwt.claim.role','service_role',true),set_config('request.headers',jsonb_build_object('x-tenant-storage-lease',lease.lease_token)::text,true);
  RETURN NEXT throws_ok(format('DELETE FROM storage.objects WHERE id=%L',lease.object_id),'42501','storage_delete_permit_invalid','legacy permit cannot spend an unconfirmed scan');
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.act_as(staff);
  result := api.tenant_lifecycle_change_v1(request);
  RETURN NEXT ok(result @> '{"done":false,"erase_pending":true,"lifecycle_status":"closed"}'
    AND NOT result ? 'files', 'one request queues work and returns no object paths');
  PERFORM pg_temp.act_as(staff2);
  RETURN NEXT is(api.tenant_lifecycle_change_v1(request || '{"reason":"Duplicate"}'),result,'replay is idempotent');
  result := api.ui_platform_tenant_detail_v1(acme);
  RETURN NEXT ok(result @> '{"tenant":{"erase_pending":true}}' AND result->'allowed_actions' = '[]', 'drawer shows pending without another erase');
  RETURN NEXT ok(api.ui_platform_tenants_v1()->'tenants' @> jsonb_build_array(result->'tenant'),'directory agrees with the pending drawer');
  IF to_regprocedure('api.ui_platform_tenants_v1(text,text,text,jsonb,integer,text)') IS NOT NULL THEN
    RETURN NEXT is(api.ui_platform_tenants_v1('lc-' || acme,p_limit => 1,p_group => 'total')->'tenants',
      jsonb_build_array(result->'tenant'),'paged directory preserves pending status and health fields');
  END IF;
  -- The Storage API deletes with the rights of the caller.
  PERFORM set_config('storage.allow_delete_query', 'true', true);
  PERFORM pg_temp.act_as(other_admin);
  DELETE FROM storage.objects WHERE name LIKE '%' || acme || '%';
  GET DIAGNOSTICS passes = ROW_COUNT;
  RETURN NEXT is(passes, 0, 'another tenant cannot delete them');
  RESET ROLE;
  IF audited THEN
    RETURN NEXT is((SELECT count(*) FROM audit_events WHERE actor_user_id = staff2 AND organization_id = acme
      AND action = 'organization_lifecycle.read' AND resource_id = acme::text),1::bigint,'pending detail emits one read and lists add none');
  END IF;
  -- Even a stale pre-upgrade list cannot confer visibility or delete rights.
  UPDATE organization_lifecycle SET erase_files = jsonb_build_array(jsonb_build_object(
    'bucket','fieldops-evidence','name',acme || '/pod/photo.jpg')) WHERE organization_id = acme;
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.act_as(staff);
  RETURN NEXT ok(NOT has_function_privilege('authenticated','public.tenant_files_to_erase_v1()','EXECUTE') AND NOT EXISTS (
    SELECT FROM storage.objects WHERE name = acme || '/pod/photo.jpg'), 'no legacy file list or read access');
  DELETE FROM storage.objects WHERE name LIKE '%' || acme || '%';
  GET DIAGNOSTICS passes = ROW_COUNT;
  RETURN NEXT is(passes,0,'staff cannot delete tenant objects');
  RESET ROLE;
  PERFORM pg_temp.act_as(NULL);
  PERFORM set_config('request.jwt.claim.role','service_role',true);
  RETURN NEXT throws_ok(format('DELETE FROM storage.objects WHERE id=%L',lease.object_id),'42501','storage_delete_permit_invalid','confirmation does not revive an old permit');
  RETURN NEXT is((SELECT count(*) FROM decision_log WHERE organization_id = acme AND decision_point = 'request_erase'
    AND decision_outcome = 'queued' AND decision_inputs->>'actor_user_id' = staff::text AND decision_reason = 'Requested'),
    1::bigint,'queue decision preserves original authority');
  RETURN NEXT is((SELECT count(DISTINCT object_name) FROM tenant_storage_deletion_ledger_v1 WHERE organization_id = acme
    AND status = 'pending' AND object_name = ANY(expected_keys)),4::bigint,'driver, POD, label bundle and import are queued');
  INSERT INTO tenant_storage_requests_v1(organization_id,closed_at,requested_by,request_reason,next_run_at)
    VALUES (other,now(),staff,'Synthetic stale closure','-infinity');
  FOR n IN 1..3 LOOP
    PERFORM public.tenant_erasure_tick_v1();
    UPDATE tenant_storage_requests_v1 SET next_run_at = '-infinity' WHERE organization_id = other AND next_run_at IS NOT NULL;
  END LOOP;
  RETURN NEXT ok((SELECT next_run_at IS NULL AND failure_count = 3 AND last_failure = '22023'
    FROM tenant_storage_requests_v1 WHERE organization_id = other),'permanent closure mismatch stops after three attempts');
  UPDATE tenant_storage_requests_v1 SET failure_count = 2, last_failure = '55P03' WHERE organization_id = acme;
  PERFORM public.tenant_erasure_tick_v1();
  RETURN NEXT ok((SELECT failure_count = 0 AND last_failure IS NULL FROM tenant_storage_requests_v1
    WHERE organization_id = acme),'healthy neighbor progresses and clears transient failures');
  RETURN NEXT ok(EXISTS (SELECT FROM auth.users WHERE id = admin) AND EXISTS (
    SELECT FROM organization_lifecycle WHERE organization_id = acme AND status = 'closed' AND erase_step = 0),
    'pending work blocks relational changes');
  FOR lease IN SELECT * FROM api.tenant_storage_claim_deletions_v1(100) LOOP
    RETURN NEXT ok(lease.organization_id = acme AND api.tenant_storage_authorize_deletion_v1(lease.id,lease.lease_token),
      'worker needs a permit for the requested tenant');
    PERFORM set_config('request.method','DELETE',true), set_config('storage.operation','storage.object.delete',true),
      set_config('request.headers',jsonb_build_object('x-tenant-storage-lease',lease.lease_token)::text,true);
    DELETE FROM storage.objects WHERE (bucket_id,name) = (lease.bucket_id,lease.object_name);
    RETURN NEXT ok(api.tenant_storage_record_deletion_v1(lease.id,lease.lease_token,true),'worker records confirmed absence');
  END LOOP;
  RETURN NEXT is((SELECT count(DISTINCT object_name) FROM tenant_storage_deletion_ledger_v1 WHERE organization_id = acme
    AND status = 'deleted' AND object_name = ANY(expected_keys)),4::bigint,'all four objects have deletion receipts');
  PERFORM set_config('request.headers','{}',true), set_config('request.method','',true);
  UPDATE tenant_erasure_worker_v1 SET last_claim_at = '-infinity';
  PERFORM public.tenant_erasure_tick_v1();
  RETURN NEXT ok(EXISTS (SELECT FROM auth.users WHERE id = admin),'stale dispatcher blocks even an empty queue');
  PERFORM api.tenant_storage_claim_deletions_v1(1);
  INSERT INTO retention_legal_holds(relation_name,record_id,organization_id,reason)
    VALUES ('public.users',admin,acme,'Synthetic late hold');
  PERFORM public.tenant_erasure_tick_v1();
  RETURN NEXT ok(EXISTS (SELECT FROM auth.users WHERE id = admin),'late hold blocks even after all receipts');
  UPDATE retention_legal_holds SET released_at = now() WHERE record_id = admin;
  FOR n IN 1..20 LOOP
    PERFORM public.tenant_erasure_tick_v1();
    EXIT WHEN EXISTS (SELECT FROM organization_lifecycle WHERE organization_id = acme AND status = 'erased');
  END LOOP;
  RETURN NEXT ok(EXISTS (SELECT FROM organization_lifecycle WHERE organization_id = acme AND status = 'erased'
    AND changed_by = staff AND reason = 'Requested') AND EXISTS (SELECT FROM decision_log WHERE organization_id = acme
    AND decision_point = 'erase' AND decision_outcome = 'erased' AND decision_inputs->>'actor_user_id' = staff::text),
    'server finishes without a browser and attributes completion to the original staff member');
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
END;
$test$;

SELECT * FROM pg_temp.test_tenant_lifecycle();

SELECT * FROM finish();
ROLLBACK;
