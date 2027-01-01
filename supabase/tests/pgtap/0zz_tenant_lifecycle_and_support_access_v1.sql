-- Suspension, closure, erasure, support access and export: who may do what, and what it changes.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();

CREATE FUNCTION pg_temp.act_as(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', COALESCE(p_user::text, ''), true), set_config('request.jwt.claim.role', 'authenticated', true),
    set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated', 'aal', 'aal2')::text, true);
$$;

CREATE FUNCTION pg_temp.export_audits(org uuid, actor uuid, dataset text) RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT count(*) FROM public.audit_events e WHERE e.organization_id = org AND e.actor_user_id = actor
    AND e.action = 'security.sensitive_exported' AND e.resource_type = 'tenant_dataset' AND e.resource_id = dataset;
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
  shadow_client uuid := gen_random_uuid();
  shared_id uuid := gen_random_uuid();
  provider uuid := gen_random_uuid();
  alert_rule uuid := gen_random_uuid();
  alert_id uuid := gen_random_uuid();
  alert_call uuid := gen_random_uuid();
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
  session_id uuid;
  result jsonb;
  manifest jsonb;
  next_page jsonb;
  dataset text;
  boundary text;
  expected uuid[];
  seen uuid[];
  corr uuid;
  events jsonb;
  summary jsonb;
  seq jsonb;
  tenant_sequence bigint := 0;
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
  VALUES (acme_client, acme, 'Acme Client', 'lc-' || acme_client, 'active'), (other_client, other, 'Other Client', 'lc-' || other_client, 'active'),
    (shadow_client, other, 'Other Client Two', 'lc-' || shadow_client, 'active');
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
  FROM public.workflow_templates t WHERE t.scope_type = 'global' ORDER BY t.id LIMIT 1;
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
  INSERT INTO public.shipments (id, organization_id, client_id, tracking_number, service_type, status)
  VALUES (shared_id, other, other_client, 'LC-A-' || shared_id, 'delivery', 'pending'),
    (shared_id, other, shadow_client, 'LC-B-' || shared_id, 'delivery', 'pending');
  SET LOCAL session_replication_role = origin;
  -- Use the real outbound trigger and FK. Neither legacy bridge knows the caller's organization.
  INSERT INTO public.providers (id, organization_id, name, provider_type) VALUES (provider, acme, 'Lifecycle provider', 'comms');
  INSERT INTO public.user_phone_codes (organization_id, user_id, phone_number, code_hash)
    VALUES (acme, admin, '+966500000005', md5(gen_random_uuid()::text));
  INSERT INTO public.alert_rules(id, organization_id, rule_name, trigger_source, trigger_conditions, alert_channels)
    VALUES (alert_rule, acme, 'Lifecycle ' || acme, 'synthetic', '{}', '["whatsapp"]');
  INSERT INTO public.alert_triggers(id, organization_id, alert_rule_id, resource_type, resource_id, severity, message, notified_at)
    VALUES (alert_id, acme, alert_rule, 'shipment', acme_shipment, 'critical', 'Synthetic', now());
  PERFORM set_config('app.workflow_run_id', '', true), set_config('app.workflow_run_step_id', '', true);
  INSERT INTO public.outbound_calls (id, call_type, target_type, target_id, method, url, shipment_id, context)
  VALUES (acme_call, 'comms_whatsapp', 'provider', provider, 'POST', 'https://example.test', acme_shipment, '{}'),
    (alert_call, 'comms_whatsapp', 'provider', provider, 'POST', 'https://example.test', NULL, jsonb_build_object('alert_trigger_id', alert_id));
  INSERT INTO public.comms_attempts (outbound_call_id, provider_id, attempt_number, status)
  VALUES (acme_call, provider, 1, 'sent'), (alert_call, provider, 1, 'sent');
  RETURN NEXT is((SELECT count(*) FROM public.outbound_calls oc JOIN public.workflow_run_steps st ON st.id = oc.workflow_run_step_id
    JOIN public.workflow_runs wr ON wr.id = st.workflow_run_id WHERE oc.id IN (acme_call, alert_call)
    AND public.workflow_run_organization_v1(wr.context, wr.workflow_template_id) IS NULL), 2::bigint, 'both calls have real unowned runs');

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
  FOR read_number IN 1..2 LOOP
    result := api.ui_tenant_account_v1();
    RETURN NEXT is(result -> 'can_manage', 'false'::jsonb, 'the account page is read-only for them');
    RETURN NEXT is(result #>> '{export_manifest,manifest_version}', '1', 'the audited account includes the export manifest');
    RESET ROLE;
    RETURN NEXT is((SELECT count(*) FROM public.audit_events e WHERE e.organization_id = acme
      AND e.action = 'organization_lifecycle.read' AND e.resource_id = acme::text
      AND e.actor_user_id = staff AND e.support_session_id = session_id), read_number::bigint,
      'exactly one event per account read is attributed to the visiting support user and session');
    SET LOCAL ROLE authenticated;
  END LOOP;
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
  RETURN NEXT throws_like($$SELECT api.tenant_export_page_v2('shipments')$$, 'tenant_user_required%', 'a driver cannot export composite keys');
  RETURN NEXT throws_like($$SELECT api.tenant_export_manifest_v1()$$, 'tenant_user_required%', 'a driver cannot read the export manifest');
  PERFORM pg_temp.act_as(admin);
  manifest := api.tenant_export_manifest_v1();
  RETURN NEXT is(manifest ->> 'manifest_version', '1', 'the authenticated manifest reports its version');
  RETURN NEXT ok(length(manifest ->> 'manifest_checksum') = 64, 'the authenticated manifest binds a SHA-256 checksum');
  RETURN NEXT ok(NOT has_function_privilege('authenticated', 'public.tenant_export_rows_v1(uuid,text,uuid,integer)', 'EXECUTE'),
    'the caller cannot bypass tenant authorization using the internal reader');
  result := api.tenant_export_page_v1('recipients', NULL, 1);
  RETURN NEXT is(jsonb_array_length(result -> 'rows'), 1, 'the export is paged');
  RETURN NEXT is(result ->> 'cursor', result #>> '{rows,0,id}', 'cursor names the last exported row');
  RETURN NEXT is(result ->> 'next', result ->> 'cursor', 'legacy next is the same cursor');
  RETURN NEXT is(result ->> 'manifest_checksum', manifest ->> 'manifest_checksum', 'page binds the authorized manifest');
  RESET ROLE;
  RETURN NEXT is(pg_temp.export_audits(acme, admin, 'recipients'), 1::bigint, 'the first page itself records the sensitive export');
  SET LOCAL ROLE authenticated;
  next_page := api.tenant_export_page_v1('recipients', (result ->> 'next')::uuid, 1);
  RETURN NEXT is(jsonb_array_length(next_page -> 'rows'), 1, 'the next page continues');
  RETURN NEXT ok(next_page #>> '{rows,0,id}' > result #>> '{rows,0,id}', 'the second page advances in key order');
  RETURN NEXT is(next_page ->> 'manifest_checksum', result ->> 'manifest_checksum', 'the audit write leaves the registry checksum stable');
  RESET ROLE;
  RETURN NEXT is(result ->> 'checksum', encode(digest((result -> 'rows')::text, 'sha256'), 'hex'), 'page checksum covers returned rows');
  RETURN NEXT is(pg_temp.export_audits(acme, admin, 'recipients'), 2::bigint, 'both disclosed pages have sensitive export events');
  RETURN NEXT is((SELECT count(*) FROM public.decision_log d WHERE d.organization_id = acme
    AND d.decision_category = 'tenant_export' AND d.decision_point = 'recipients'),
    1::bigint, 'one export decision across both pages');
  SET LOCAL ROLE authenticated;
  RETURN NEXT is((SELECT count(*)::int FROM jsonb_array_elements(api.tenant_export_page_v1('recipients') -> 'rows') r WHERE r ->> 'organization_id' = acme::text), 2,
    'the export holds the rows of the tenant');
  RETURN NEXT is(jsonb_array_length(api.tenant_export_page_v1('recipients') -> 'rows'), 2, 'and only those');
  RETURN NEXT is((SELECT count(*) FROM jsonb_array_elements(api.tenant_export_page_v1('workflow_runs')->'rows') r
    WHERE r->>'id' IN (acme_run::text, old_run::text)), 2::bigint, 'direct and legacy runs export through the API');
  RETURN NEXT is((SELECT count(*) FROM jsonb_array_elements(api.tenant_export_page_v1('workflow_run_steps')->'rows') r
    WHERE r->>'id' IN (acme_run_step::text, old_run_step::text)), 2::bigint, 'steps follow both forms of run ownership');
  RETURN NEXT ok(api.tenant_export_page_v1('outbound_calls')->'rows' @> jsonb_build_array(
    jsonb_build_object('id', acme_call), jsonb_build_object('id', alert_call)), 'shipment and alert identify calls on unowned runs');
  RETURN NEXT ok(api.tenant_export_page_v1('comms_attempts')->'rows' @> jsonb_build_array(
    jsonb_build_object('outbound_call_id', acme_call), jsonb_build_object('outbound_call_id', alert_call)), 'both attempts follow their calls');
  result := api.tenant_export_page_v2('user_phone_codes')->'rows';
  RETURN NEXT ok(jsonb_array_length(result) = 1 AND NOT (result->0 ? 'code_hash'), 'one-time code hashes never reach the client');
  result := api.tenant_export_page_v1('storage_objects')->'rows';
  RETURN NEXT is((SELECT array_agg(r->>'name' ORDER BY r->>'name') FROM jsonb_array_elements(result) r),
    (SELECT array_agg(n ORDER BY n) FROM unnest(ARRAY[acme || '/pod/photo.jpg', acme || '/designer/b.png',
      'bundles/' || acme || '/labels.pdf', 'lc-import-' || acme || '.csv', 'driver-applications/' || acme_application || '/licence.jpg']) n),
    'Storage returns only this tenant’s folders, bundle, artifact and driver evidence');
  PERFORM pg_temp.act_as(other_admin);
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM jsonb_array_elements(api.tenant_export_page_v1('workflow_runs')->'rows') r
    WHERE r->>'id' IN (acme_run::text, old_run::text)), 'another tenant sees neither run');
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM jsonb_array_elements(api.tenant_export_page_v1('workflow_run_steps')->'rows') r
    WHERE r->>'id' IN (acme_run_step::text, old_run_step::text)), 'another tenant sees neither step');
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM jsonb_array_elements(api.tenant_export_page_v1('comms_attempts')->'rows') r
    WHERE r->>'outbound_call_id' IN (acme_call::text, alert_call::text)), 'another tenant cannot export either attempt');
  result := api.tenant_export_page_v2('shipments', NULL, 1);
  RESET ROLE;
  RETURN NEXT is(pg_temp.export_audits(other, other_admin, 'shipments'), 1::bigint, 'the first full-key page records the export');
  SET LOCAL ROLE authenticated;
  next_page := api.tenant_export_page_v2('shipments', result->>'next', 1);
  RETURN NEXT is(jsonb_array_length(result->'rows'), 1, 'full keys respect the one-row limit');
  RETURN NEXT is(jsonb_array_length(next_page->'rows'), 1, 'a duplicate UUID continues to the second page');
  RETURN NEXT is((SELECT array_agg((r->>'client_id')::uuid ORDER BY (r->>'client_id')::uuid)
    FROM jsonb_array_elements((result->'rows') || (next_page->'rows')) r WHERE r->>'id' = shared_id::text),
    ARRAY[least(other_client, shadow_client), greatest(other_client, shadow_client)], 'each composite shipment key appears exactly once');
  RETURN NEXT is(api.tenant_export_page_v2('shipments', next_page->>'cursor', 1)->'rows', '[]'::jsonb, 'the final cursor is exhausted');
  RESET ROLE;
  RETURN NEXT is(pg_temp.export_audits(other, other_admin, 'shipments'), 2::bigint, 'one further event for the continuation, none for the empty page');
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(jsonb_array_length(api.tenant_export_page_v1('shipments', NULL, 1)->'rows'), 2, 'legacy UUID pages keep ties together');
  RETURN NEXT throws_ok(format('SELECT api.tenant_export_page_v2(''shipments'', %L, 1)', jsonb_build_object('id', shared_id)),
    '22023', 'export_cursor_invalid', 'a partial composite key cannot skip records');
  RESET ROLE;
  -- A low UUID forces random self-writes past a naive UUID-only boundary.
  INSERT INTO public.audit_events (id, organization_id, category, action, outcome, actor_type, resource_type, metadata)
    VALUES ('00000000-0000-0000-0000-000000000000', other, 'security', 'security.sensitive_exported', 'success', 'system', 'tenant_dataset', '{"token":"private"}');
  INSERT INTO public.decision_log (id, organization_id, decision_category, resource_type, resource_id, decision_point, decision_outcome, decision_inputs)
    VALUES ('00000000-0000-0000-0000-000000000000', other, 'tenant_export', 'organization', other, 'decision_log', 'exported', '{"token":"private"}');
  FOR version IN 1..2 LOOP
    FOREACH dataset IN ARRAY ARRAY['organization','user_phone_codes','decision_log','audit_events'] LOOP
      boundary := CASE WHEN dataset = 'organization' THEN '00000000-0000-0000-0000-000000000000' END;
      expected := CASE WHEN boundary IS NOT NULL THEN ARRAY[other] ELSE ARRAY[]::uuid[] END;
      IF dataset IN ('decision_log','audit_events') THEN
        EXECUTE format('SELECT array_agg(id ORDER BY id) FROM public.%I WHERE organization_id = $1', dataset) INTO expected USING other;
        RETURN NEXT ok(cardinality(expected) > 1, dataset || ' has prior history');
      END IF;
      manifest := public.tenant_export_manifest_v1(other);
      RETURN NEXT is((SELECT (d->>'rows')::int FROM jsonb_array_elements(manifest->'datasets') d WHERE d->>'key' = dataset),
        cardinality(expected), dataset || ' counts all existing rows');
      seen := '{}';
      FOR page IN 1..cardinality(expected) + 1 LOOP
        corr := gen_random_uuid();
        PERFORM set_config('request.correlation_id', corr::text, true);
        SET LOCAL ROLE authenticated;
        -- Interleave another tenant between the first and second pages of each ledger.
        IF page = 2 AND dataset IN ('decision_log','audit_events') THEN
          PERFORM pg_temp.act_as(admin);
          RETURN NEXT is(api.tenant_export_page_v2(dataset, NULL, 1) #>> '{rows,0,organization_id}', acme::text,
            dataset || ' intervening disclosure belongs to the other tenant');
          PERFORM pg_temp.act_as(other_admin);
        END IF;
        result := CASE version WHEN 1 THEN api.tenant_export_page_v1(dataset, boundary::uuid, 1)
          ELSE api.tenant_export_page_v2(dataset, boundary, 1) END;
        RESET ROLE;
        SELECT COALESCE(jsonb_agg(e.metadata), '[]') INTO events FROM public.audit_events e
          WHERE e.correlation_id = corr AND e.action = 'security.sensitive_exported' AND e.actor_user_id = other_admin
            AND e.organization_id = other AND e.resource_id = dataset AND e.resource_type = 'tenant_dataset';
        seq := NULL;
        IF dataset IN ('decision_log','audit_events') AND page <= cardinality(expected) THEN
          tenant_sequence := tenant_sequence + 1;
          seq := to_jsonb(tenant_sequence);
        END IF;
        RETURN NEXT is(events #> '{0,export_sequence}', seq, dataset || ' numbering ignores other tenants and terminal pages');
        SELECT COALESCE(jsonb_agg(d.decision_inputs), '[]') INTO summary FROM public.decision_log d
          WHERE d.correlation_id = corr AND d.decision_category = 'tenant_export' AND d.organization_id = other;
        RETURN NEXT is(summary, CASE WHEN boundary IS NULL THEN jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
          'actor_user_id', other_admin, 'manifest_version', 1, 'manifest_checksum', manifest->>'manifest_checksum',
          'page_checksum', result->>'checksum', 'export_sequence', seq))) ELSE '[]'::jsonb END, dataset || ' first summary only');
        RETURN NEXT is(events, CASE WHEN boundary IS NULL OR page <= cardinality(expected) THEN jsonb_build_array(
          jsonb_strip_nulls(jsonb_build_object('dataset', dataset, 'page_size', 1, 'row_count', jsonb_array_length(result->'rows'),
            'first_page', boundary IS NULL, 'correlation_id', corr, 'access_kind', 'export', 'export_sequence', seq)))
          ELSE '[]'::jsonb END, dataset || ' exact safe event per first or disclosed page');
        RETURN NEXT ok(result->>'manifest_checksum' = manifest->>'manifest_checksum' AND result::text NOT LIKE '%"private"%'
          AND (result#>'{rows,0}' ? 'export_rank') IS NOT TRUE, dataset || ' stable manifest and redacted rows');
        RETURN NEXT is(jsonb_array_length(result->'rows'), (page <= cardinality(expected))::int, dataset || ' page size one');
        boundary := result->>'next';
        EXIT WHEN boundary IS NULL;
        seen := array_append(seen, (result#>>'{rows,0,id}')::uuid);
      END LOOP;
      RETURN NEXT is(ARRAY(SELECT unnest(seen) ORDER BY 1), expected, dataset || ' every prior row exactly once');
      RETURN NEXT ok(boundary IS NULL AND result->'rows' = '[]', dataset || ' terminates with an empty page');
    END LOOP;
  END LOOP;
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.act_as(admin);
  -- Every first page appends to the audit and decision datasets. Recount those two just before reading.
  FOR result IN SELECT * FROM jsonb_array_elements(api.ui_tenant_account_v1() -> 'datasets') LOOP
    manifest := result;
    IF result ->> 'key' IN ('audit_events', 'decision_log') THEN
      SELECT d INTO manifest FROM jsonb_array_elements(api.tenant_export_manifest_v1() -> 'datasets') d WHERE d ->> 'key' = result ->> 'key';
    END IF;
    RETURN NEXT is(jsonb_array_length(api.tenant_export_page_v1(result ->> 'key', NULL, 1000) -> 'rows'),
      (manifest ->> 'rows')::int, 'export and count agree for ' || (result ->> 'key'));
  END LOOP;
  RETURN NEXT throws_ok($$SELECT api.tenant_export_page_v1('unknown_dataset')$$, '22023', 'export_dataset_unknown', 'unregistered tables cannot be exported');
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
  PERFORM api.support_access_start_v1(jsonb_build_object('organization_id', acme, 'reason', 'Case 15', 'minutes', 5));
  PERFORM pg_temp.act_as(staff2);
  RETURN NEXT throws_ok(format(change, jsonb_build_object('organization_id', acme, 'action', 'close', 'reason', 'x', 'confirm_name', 'acme')),
    '22023', 'confirm_name_mismatch', 'closing needs the exact name');
  RETURN NEXT is(api.tenant_lifecycle_change_v1(jsonb_build_object('organization_id', acme, 'action', 'close', 'reason', 'Notice over', 'confirm_name', 'Lifecycle Acme')) ->> 'lifecycle_status', 'closed', 'staff close it after the date');
  PERFORM pg_temp.act_as(staff);
  RETURN NEXT is(public.current_user_org_id(), home, 'closing ends support access');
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
END;
$test$;

SELECT * FROM pg_temp.test_tenant_lifecycle();

SELECT * FROM finish();
ROLLBACK;
