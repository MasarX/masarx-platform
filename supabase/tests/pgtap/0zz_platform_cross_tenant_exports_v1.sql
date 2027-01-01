BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();

SELECT is((SELECT array_agg(t.key ORDER BY t.key) FROM public.rbac_role_template_permissions tp
  JOIN public.rbac_role_templates t ON t.id = tp.role_template_id AND t.is_active
  JOIN public.lookup_values p ON p.id = tp.permission_id AND p.status = 'active'
  JOIN public.lookup_definitions d ON d.id = p.lookup_definition_id AND d.category = 'rbac_permission'
  WHERE p.value = 'platform_exports.create'), ARRAY['platform_exporter','super_admin'], 'only export and all-permission templates hold the grant');
SELECT is(public.resolve_capabilities_v1(public.resolve_settings_merged('access_control_policy', 'global', NULL),
  ARRAY['platform_exporter']), ARRAY['platform_exports.create'], 'the exporter role holds only the export capability');

CREATE FUNCTION pg_temp.act_as(p_user uuid, p_role text DEFAULT 'authenticated') RETURNS void LANGUAGE sql AS $$
  SELECT set_config('role', p_role, true), set_config('request.jwt.claim.sub', COALESCE(p_user::text, ''), true),
    set_config('request.jwt.claim.role', p_role, true),
    set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', p_role, 'aal', 'aal2')::text, true);
$$;
SELECT ok(NOT has_table_privilege(r, t, 'SELECT,INSERT,UPDATE,DELETE') AND EXISTS (
  SELECT FROM pg_policy WHERE polrelid = t::regclass AND NOT polpermissive AND polcmd = '*'
    AND polroles @> ARRAY['authenticated'::regrole::oid, 'ui_rpc_executor'::regrole::oid]),
  r || ' has no direct access to ' || t || ' and both application roles have restrictive policies')
FROM unnest(ARRAY['anon', 'authenticated', 'service_role', 'ui_rpc_executor']) r,
     unnest(ARRAY['public.platform_export_redaction_policies', 'public.platform_export_jobs', 'public.platform_export_job_tenants',
                  'public.platform_export_job_datasets', 'public.platform_export_job_events']) t;
SELECT is(array_agg(cardinality(allowed_values) ORDER BY column_name), ARRAY[12,6], 'twelve export datasets and six states are pinned')
FROM public.lookup_column_contracts WHERE table_schema = 'public' AND lookup_category IN ('platform_export_dataset','platform_export_status');
SELECT ok(EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'platform-exports' AND public IS FALSE),
  'the platform-exports bucket is private');
SELECT ok(NOT has_sequence_privilege(r, 'public.platform_export_job_events_id_seq', 'SELECT,UPDATE,USAGE'),
  r || ' has no sequence access') FROM unnest(ARRAY['anon','authenticated','ui_rpc_executor','service_role']) r;
SELECT is(has_function_privilege(r, p.oid, 'EXECUTE'), CASE
    WHEN p.pronamespace = 'public'::regnamespace THEN false
    WHEN p.proname IN ('ui_platform_export_jobs_v1','platform_export_enqueue_v1','platform_export_cancel_v1','platform_export_download_v1')
      THEN r = 'authenticated' ELSE r = 'service_role' END, r || ' execute scope for ' || p.oid::regprocedure)
FROM pg_proc p CROSS JOIN unnest(ARRAY['anon','authenticated','ui_rpc_executor','service_role']) r
WHERE p.pronamespace IN ('public'::regnamespace,'api'::regnamespace)
  AND p.proname ~ '^(ui_)?platform_export_.*_v1$';
CREATE FUNCTION pg_temp.test_cross_tenant_export() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  home uuid := gen_random_uuid(); target uuid := gen_random_uuid(); outsider uuid := gen_random_uuid();
  staff uuid := gen_random_uuid(); admin uuid := gen_random_uuid(); target_client uuid := gen_random_uuid(); second_client uuid := gen_random_uuid();
  peer uuid := gen_random_uuid(); reader uuid := gen_random_uuid();
  job uuid; redaction_job uuid; result jsonb;
  args jsonb; artifact jsonb; export_key text; expiry timestamptz;
  enqueue constant text := 'SELECT api.platform_export_enqueue_v1(%L::jsonb)';
  complete_job constant text := 'SELECT api.platform_export_complete_v1(%L::jsonb)';
  download_job constant text := 'SELECT api.platform_export_download_v1(%L)';
  address_prefix constant text := left(gen_random_uuid()::text, 33);
  address_fields constant text[] := ARRAY[
    'sa_short_code','raw_input','normalized_line1','normalized_line2','line1','line2',
    'district','city','province','postal_code','country','building_number','additional_directions',
    'coordinates','latitude','longitude','lat','lng','lon'
  ];
BEGIN
  RETURN NEXT ok((SELECT address_fields <@ removed_fields FROM public.platform_export_redaction_policies WHERE policy_key = 'standard'),
    'standard redaction policy covers address and derived coordinate fields');
  RETURN QUERY SELECT is(public.platform_export_redact_json_v1(
    '{"profile":[{"phone_number_normalized":"marker","contactEmail":"marker","secret":"marker","addressLine2":"marker",
      "statusReason":"marker","correction_reason":"marker","suspensionReason":"marker","contactDetails":["marker"],
      "address_id":1,"status":"active","amount":9007199254740993.000000000000000001}]}', removed_fields),
    '{"profile":[{"address_id":1,"status":"active","amount":9007199254740993.000000000000000001}]}'::jsonb,
    policy_key || ' scrubs nested free text and contacts, preserving IDs, status and precision') FROM public.platform_export_redaction_policies;
  RETURN NEXT is((SELECT public.platform_export_redact_json_v1('{"profile":{"display_name":"Test","id":1}}', removed_fields)
    FROM public.platform_export_redaction_policies WHERE policy_key = 'strict'), '{"profile":{"id":1}}'::jsonb, 'strict removes names');
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug) VALUES (home, 'Export Home', 'export-' || home), (target, 'Export Target', 'export-' || target), (outsider, 'Export Outsider', 'export-' || outsider);
  PERFORM set_config('app.organization_onboarding_source', '', true);
  INSERT INTO auth.users (id, email) SELECT id, id || '@example.test' FROM unnest(ARRAY[staff, admin, peer, reader]) id;
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
    VALUES (staff, home, staff || '@example.test', 'Export Staff', 'super_admin', 'active', 'platform'),
           (peer, home, peer || '@example.test', 'Export Peer', 'ops_admin', 'active', 'platform'),
           (reader, home, reader || '@example.test', 'Directory Reader', 'ops_admin', 'active', 'platform'),
           (admin, target, admin || '@example.test', 'Export Admin', 'ops_admin', 'active', 'tenant')
    ON CONFLICT (id) DO UPDATE SET organization_id = EXCLUDED.organization_id, user_type = EXCLUDED.user_type, status = EXCLUDED.status, access_scope_type = EXCLUDED.access_scope_type;
  PERFORM public.upsert_settings_value_v1('access_control_policy', 'global', NULL,
    jsonb_set(v.value, '{assignments,user_id}', COALESCE(v.value #> '{assignments,user_id}', '{}') ||
      jsonb_build_object(peer, jsonb_build_array('platform_exporter'))), v.schema_version, 'Test platform exporter')
  FROM public.settings s JOIN public.settings_versions v ON v.id = s.settings_version_id AND v.scope_hash = s.scope_hash
  WHERE s.category = 'access_control_policy' AND s.scope_type = 'global' AND s.scope_id IS NULL;
  INSERT INTO public.clients (id, organization_id, name, slug, status)
    SELECT id, target, 'Export Client ' || id, 'export-' || id, 'active' FROM unnest(ARRAY[target_client, second_client]) id;
  INSERT INTO public.support_cases (id, organization_id, subject, status_reason, metadata)
    VALUES (target, target, 'marker subject', 'marker resolution', '{"resolution":"marker resolution"}');
  INSERT INTO public.addresses (
    id, organization_id, client_id, raw_input, normalized_line1, normalized_line2, line1, line2,
    district, city, province, postal_code, country, building_number, additional_directions,
    validation_status, coordinates
  ) SELECT (address_prefix || lpad(n::text, 3, '0'))::uuid, target, target_client,
    'Synthetic raw address ' || n, 'Synthetic normalized line 1', 'Synthetic normalized line 2',
    'Synthetic line 1', 'Synthetic line 2', 'Synthetic district', 'Riyadh', 'Riyadh', '12345', 'SA', '42',
    'Synthetic directions', 'valid', ST_SetSRID(ST_MakePoint(46.6753, 24.7136), 4326)::geography
  FROM generate_series(1, 200) n;
  args := jsonb_build_object('tenant_ids', jsonb_build_array(target, outsider), 'datasets', jsonb_build_array('users', 'shipments'),
    'redaction_policy', 'strict', 'ticket_reference', 'T-42', 'reason', 'Incident review');
  PERFORM pg_temp.act_as(admin);
  RETURN NEXT throws_like(format(enqueue, args), 'platform_staff_required%', 'tenant users cannot export');
  PERFORM pg_temp.act_as(reader);
  RETURN NEXT ok(public.user_has_capability_v1('organizations.read'), 'the directory reader can list organizations');
  RETURN NEXT throws_like(format(enqueue, args), 'platform_staff_required%', 'directory access cannot authorize export');
  PERFORM pg_temp.act_as(staff);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', staff, 'role', 'authenticated', 'aal', 'aal1')::text, true);
  RETURN NEXT throws_like(format(enqueue, args), 'privileged_session_required%', 'a low assurance session cannot export');
  PERFORM pg_temp.act_as(staff);
  RETURN NEXT throws_like(format(enqueue, args || jsonb_build_object('ticket_reference', E' \n\r\t')),
    'ticket_reference_required%', 'blank ticket is refused');
  RETURN NEXT throws_like(format(enqueue, args || jsonb_build_object('reason', U&'\00A0\2003')),
    'reason_required%', 'a Unicode whitespace reason is refused');
  RETURN NEXT throws_like(format(enqueue, args || '{"reason":true}'::jsonb),
    'reason_required%', 'non-string reasons are refused');
  result := api.platform_export_enqueue_v1(args);
  job := (result ->> 'id')::uuid;
  RETURN NEXT is(result ->> 'status', 'queued', 'staff receive a queued job');
  RETURN NEXT is(result ->> 'redaction_policy', 'strict', 'the selected policy is persisted');
  RESET ROLE;
  INSERT INTO public.lookup_values (lookup_definition_id, value, label, status)
    SELECT id, 'extra', 'Extra', 'active' FROM public.lookup_definitions WHERE category IN ('platform_export_status','platform_export_dataset');
  RETURN NEXT throws_ok(format('UPDATE public.platform_export_jobs SET status = ''extra'' WHERE id = %L', job),
    '23514', NULL, 'added lookup values cannot expand the six job states');
  RETURN NEXT throws_ok(format('INSERT INTO public.platform_export_job_datasets VALUES (%L, ''extra'')', job),
    '23514', NULL, 'added lookup values cannot expand the twelve datasets');
  RETURN NEXT is((SELECT count(*)::int FROM public.platform_export_job_tenants WHERE job_id = job), 2, 'only selected tenants are attached');
  RETURN NEXT is((SELECT array_agg(dataset ORDER BY dataset) FROM public.platform_export_job_datasets WHERE job_id = job),
    ARRAY['shipments','users'], 'only the selected valid datasets are attached');
  RETURN NEXT is((SELECT count(*)::int FROM public.platform_export_job_events WHERE job_id = job AND event_type = 'requested'), 1, 'the request is audited once');
  PERFORM pg_temp.act_as(peer);
  RETURN NEXT ok(NOT public.user_has_capability_v1('organizations.read'), 'exporter does not need directory access');
  RETURN NEXT is(api.ui_platform_export_jobs_v1() -> 'jobs', '[]'::jsonb, 'another exporter sees no requests');
  RETURN NEXT throws_like(format(enqueue, args || '{"datasets":["extra"]}'::jsonb), 'export_dataset_unknown%', 'unknown dataset rejected at enqueue');
  RETURN NEXT is(api.platform_export_enqueue_v1(args) ->> 'status', 'queued', 'assigned exporter can request a job');
  RETURN NEXT throws_like(format('SELECT api.platform_export_cancel_v1(%L::jsonb)', jsonb_build_object('job_id', job)),
    'export_job_not_found%', 'a peer cannot cancel someone else''s request');
  PERFORM pg_temp.act_as(staff);
  RETURN NEXT is(jsonb_array_length(api.ui_platform_export_jobs_v1() -> 'jobs'), 1, 'staff can list their export jobs');
  result := api.platform_export_enqueue_v1(jsonb_build_object('tenant_ids', jsonb_build_array(target, home), 'datasets', jsonb_build_array('addresses', 'support_cases'), 'redaction_policy', 'standard', 'ticket_reference', 'T-43', 'reason', 'Redaction regression'));
  redaction_job := (result ->> 'id')::uuid;
  RESET ROLE;
  UPDATE public.users SET user_type = 'ops_admin' WHERE id = staff;
  PERFORM pg_temp.act_as(NULL, 'service_role');
  RETURN NEXT throws_ok(format('SELECT api.platform_export_claim_v1(%L)', redaction_job),
    '42501', 'export_scope_unavailable', 'loss of export capability stops a queued job');
  RESET ROLE;
  UPDATE public.users SET user_type = 'super_admin' WHERE id = staff;
  SET LOCAL ROLE service_role;
  RETURN NEXT is(api.platform_export_claim_v1(redaction_job) ->> 'status', 'processing', 'first claim starts the job');
  result := api.platform_export_read_page_v1(redaction_job, target, 'support_cases');
  RETURN NEXT ok(result #>> '{rows,0,id}' = target::text AND result::text NOT LIKE '%marker%', 'standard removes both resolution copies');
  RETURN NEXT throws_ok(format('SELECT api.platform_export_claim_v1(%L)', redaction_job),
    '22023', 'export_job_not_claimable', 'a duplicate delivery cannot also claim in-progress work');
  RETURN NEXT throws_like(format('SELECT api.platform_export_read_page_v1(%L,%L,%L)', redaction_job, outsider, 'addresses'), 'export_scope_not_selected%', 'a worker cannot read an unselected tenant');
  RETURN NEXT throws_like(format('SELECT api.platform_export_read_page_v1(%L,%L,%L)', redaction_job, target, 'users'), 'export_scope_not_selected%', 'a worker cannot read an unselected dataset');
  result := api.platform_export_read_page_v1(redaction_job, target, 'addresses', NULL, 199);
  RETURN NEXT is(result #>> '{rows,0,id}', address_prefix || '001', 'the selected address is returned');
  RETURN NEXT is(jsonb_array_length(result->'rows'), 199, 'the extra address stays out of the page');
  RETURN NEXT is(result->>'next', address_prefix || '199', 'the cursor is the last returned id');
  RETURN NEXT ok(NOT ((result #> '{rows,0}') ?| address_fields), 'address exports remove address and derived coordinate keys');
  result := api.platform_export_read_page_v1(redaction_job, target, 'addresses', (result->>'next')::uuid, 199);
  RETURN NEXT ok(jsonb_array_length(result->'rows') = 1 AND result #>> '{rows,0,id}' = address_prefix || '200'
    AND result->'next' = 'null'::jsonb, 'last page returns just row 200 and no cursor');
  RESET ROLE;
  RETURN NEXT is((SELECT count(*) FROM public.platform_export_job_events
    WHERE job_id = redaction_job AND event_type = 'started'), 1::bigint, 'a job starts only once');
  UPDATE public.platform_export_redaction_policies SET active = false WHERE policy_key = 'standard';
  SET LOCAL ROLE service_role;
  RETURN NEXT throws_like(format('SELECT api.platform_export_read_page_v1(%L,%L,%L)', redaction_job, target, 'addresses'), 'redaction_policy_unknown%', 'inactive policies stop page reads');
  PERFORM pg_temp.act_as(staff);
  RETURN NEXT throws_like(format('SELECT api.platform_export_enqueue_v1(%L::jsonb)', jsonb_build_object('tenant_ids', jsonb_build_array(gen_random_uuid()), 'datasets', jsonb_build_array('users'), 'redaction_policy', 'strict', 'ticket_reference', 'T-2', 'reason', 'x')), 'tenant_selection_out_of_scope%', 'unknown tenant ids are refused');
  RETURN NEXT throws_like(format('SELECT api.platform_export_cancel_v1(%L::jsonb)',
    jsonb_build_object('job_id', job, 'reason', E'\t\n')), 'reason_required%', 'blank cancellation reason is refused');
  RETURN NEXT throws_like(format(download_job, job), 'export_artifact_unavailable%', 'a queued job cannot be downloaded');
  result := api.platform_export_cancel_v1(jsonb_build_object('job_id', job, 'reason', 'No longer needed'));
  RETURN NEXT is(result ->> 'status', 'cancelled', 'staff can cancel a queued job');
  RESET ROLE;
  RETURN NEXT is((SELECT count(*)::int FROM public.platform_export_job_events WHERE job_id = job AND event_type = 'cancelled'), 1, 'cancellation is audited');
  PERFORM pg_temp.act_as(NULL, 'service_role');
  RETURN NEXT throws_like(format('SELECT api.platform_export_claim_v1(%L)', job), 'export_job_not_claimable%', 'a cancelled job cannot be claimed');
  RESET ROLE;
  UPDATE public.platform_export_redaction_policies SET active = true WHERE policy_key = 'standard';

  export_key := 'platform-exports/' || redaction_job || '/export.json';
  expiry := clock_timestamp() + interval '30 minutes';
  artifact := jsonb_build_object('job_id', redaction_job, 'artifact_bucket', 'platform-exports',
    'artifact_key', export_key, 'artifact_expires_at', expiry, 'row_count', 201);
  SET LOCAL ROLE service_role;
  RETURN NEXT throws_like(format(complete_job, artifact || '{"artifact_bucket":"labels"}'::jsonb),
    'signed_artifact_scope_invalid%', 'a different bucket cannot be published');
  RETURN NEXT throws_like(format(complete_job, artifact || jsonb_build_object('artifact_key', 'platform-exports/' || job || '/export.json')),
    'signed_artifact_scope_invalid%', 'another job cannot supply the artifact');
  RETURN NEXT throws_like(format(complete_job, artifact || jsonb_build_object('artifact_key', export_key || '.bak')),
    'signed_artifact_scope_invalid%', 'only export.json can be published inside the job folder');
  RETURN NEXT throws_like(format(complete_job, artifact || jsonb_build_object('artifact_key', export_key || '/../rows')),
    'signed_artifact_scope_invalid%', 'a traversal cannot escape the job folder');
  RETURN NEXT throws_like(format(complete_job, artifact || jsonb_build_object('artifact_expires_at', expiry + interval '1 day')),
    'signed_artifact_invalid%', 'a worker cannot set more than a day of availability');
  RETURN NEXT throws_like(format(complete_job, artifact), 'export_artifact_unavailable%', 'a missing file cannot be published');
  PERFORM set_config('request.method', 'POST', true);
  IF to_regprocedure('public.platform_export_scope_intact_v1(uuid)') IS NOT NULL THEN
    RETURN NEXT ok(api.platform_export_begin_upload_v1(redaction_job), 'the worker reserves the upload');
  END IF;
  INSERT INTO storage.objects (bucket_id, name, owner, owner_id) VALUES ('platform-exports', export_key, staff, staff::text);
  RETURN NEXT throws_ok(format(complete_job, artifact || jsonb_build_object('artifact_expires_at', now() - interval '1 second')),
    '22023', 'signed_artifact_invalid', 'an uploaded but expired artifact cannot be published');
  RESET ROLE;
  UPDATE public.platform_export_redaction_policies SET active = false WHERE policy_key = 'standard';
  SET LOCAL ROLE service_role;
  RETURN NEXT throws_ok(format(complete_job, artifact), '42501', 'export_scope_unavailable',
    'a policy disabled after upload blocks publication');
  RESET ROLE;
  UPDATE public.platform_export_redaction_policies SET active = true WHERE policy_key = 'standard';
  UPDATE public.users SET user_type = 'ops_admin' WHERE id = staff;
  SET LOCAL ROLE service_role;
  RETURN NEXT throws_ok(format('SELECT api.platform_export_read_page_v1(%L,%L,%L)', redaction_job, target, 'addresses'),
    '42501', 'export_scope_unavailable', 'loss of capability stops worker reads');
  RETURN NEXT throws_ok(format(complete_job, artifact), '42501', 'export_scope_unavailable', 'revocation blocks completion');
  RESET ROLE;
  UPDATE public.users SET user_type = 'super_admin' WHERE id = staff;
  SET LOCAL ROLE service_role;
  RETURN NEXT is(api.platform_export_complete_v1(artifact) ->> 'status', 'ready', 'a scoped artifact can be published');
  PERFORM pg_temp.act_as(admin);
  RETURN NEXT throws_like(format(download_job, redaction_job), 'platform_staff_required%', 'tenant users cannot download');
  PERFORM pg_temp.act_as(peer);
  RETURN NEXT throws_like(format(download_job, redaction_job), 'export_job_not_found%', 'a peer cannot download');
  PERFORM pg_temp.act_as(staff);
  result := api.support_access_start_v1(jsonb_build_object('organization_id', target, 'reason', 'Support', 'minutes', 5));
  RETURN NEXT throws_like(format(download_job, redaction_job), 'platform_staff_required%', 'support sessions cannot export');
  PERFORM api.support_access_end_v1((result #>> '{session,id}')::uuid);
  RETURN NEXT is((SELECT count(*) FROM storage.objects WHERE bucket_id = 'platform-exports' AND name = export_key),
    0::bigint, 'even the staff owner cannot directly read or sign the object');
  RETURN NEXT throws_ok(format('INSERT INTO storage.objects (bucket_id, name, owner) VALUES (%L, %L, %L)',
    'platform-exports', export_key || '.other', staff), '42501', NULL, 'staff cannot upload an export');
  result := api.platform_export_download_v1(redaction_job);
  RETURN NEXT is(result, jsonb_build_object('job_id', redaction_job, 'bucket', 'platform-exports',
    'key', export_key, 'expires_at', expiry), 'the authorized RPC returns the authoritative deadline and key');
  RESET ROLE;
  RETURN NEXT is((SELECT count(*) FROM public.platform_export_job_events WHERE job_id = redaction_job
    AND event_type = 'download_authorized' AND actor_user_id = staff), 1::bigint, 'only successful authorization is recorded');
  UPDATE public.users SET user_type = 'ops_admin' WHERE id = staff;
  PERFORM pg_temp.act_as(NULL, 'service_role');
  RETURN NEXT is(api.platform_export_audit_download_v1(redaction_job), false, 'revocation while signing blocks release');
  PERFORM pg_temp.act_as(staff);
  RETURN NEXT throws_like(format(download_job, redaction_job), 'platform_staff_required%', 'a revoked requester loses downloads');
  RESET ROLE;
  UPDATE public.users SET user_type = 'super_admin' WHERE id = staff;
  PERFORM pg_temp.act_as(NULL, 'service_role');
  RETURN NEXT ok(api.platform_export_audit_download_v1(redaction_job), 'the signer records a successful download');
  RESET ROLE;
  RETURN NEXT ok((SELECT count(*) = 2 AND count(DISTINCT organization_id) = 2
    AND bool_and(actor_user_id = staff AND organization_id IN (home, target) AND metadata::text NOT LIKE '%' || target || '%'
      AND metadata::text NOT LIKE '%' || home || '%' AND metadata::text NOT LIKE '%T-43%')
    FROM public.audit_events WHERE resource_id = redaction_job::text AND action = 'security.sensitive_downloaded'),
    'each tenant gets an audit without ticket or tenant lists');
  UPDATE public.platform_export_jobs SET created_at = now() - interval '2 days',
    artifact_expires_at = now() - interval '1 day' WHERE id = redaction_job;
  PERFORM pg_temp.act_as(staff);
  RETURN NEXT throws_like(format(download_job, redaction_job), 'export_artifact_unavailable%', 'expired downloads stop in SQL');
  RESET ROLE;
  UPDATE public.platform_export_jobs SET artifact_expires_at = expiry WHERE id = redaction_job;
  INSERT INTO public.addresses (id, organization_id, client_id, raw_input, city, province, validation_status)
    VALUES ((address_prefix || '200')::uuid, target, second_client, 'Synthetic tie', 'Riyadh', 'Riyadh', 'valid');
  PERFORM pg_temp.act_as(staff);
  job := (api.platform_export_enqueue_v1(args || '{"datasets":["addresses","support_cases"]}'::jsonb) ->> 'id')::uuid;
  PERFORM pg_temp.act_as(NULL, 'service_role');
  PERFORM api.platform_export_claim_v1(job);
  result := api.platform_export_read_page_v1(job, target, 'support_cases');
  RETURN NEXT ok(result #>> '{rows,0,id}' = target::text AND result::text NOT LIKE '%marker%', 'strict removes both resolution copies');
  RETURN NEXT throws_ok(format('SELECT api.platform_export_read_page_v1(%L,%L,''addresses'',NULL,200)', job, target),
    '22023', 'export_cursor_ambiguous', '199 lower IDs followed by a tie cannot silently drop row 201');
  RETURN NEXT throws_ok(format('SELECT api.platform_export_read_page_v1(%L,%L,''addresses'')', job, target),
    '22023', 'export_cursor_ambiguous', 'two clients sharing a UUID within one page also fail closed');
  PERFORM pg_temp.act_as(staff);
  RETURN NEXT is(api.platform_export_cancel_v1(jsonb_build_object('job_id', job)) ->> 'status', 'cancelled',
    'staff can stop active work without supplying an optional cancellation note');
  PERFORM pg_temp.act_as(NULL, 'service_role');
  RETURN NEXT throws_ok(format('SELECT api.platform_export_read_page_v1(%L,%L,''support_cases'')', job, target),
    '22023', 'export_job_not_processing', 'a cancelled job cannot read another page');
  IF to_regprocedure('api.platform_export_begin_upload_v1(uuid)') IS NOT NULL THEN
    RETURN NEXT is(api.platform_export_begin_upload_v1(job), false, 'a cancelled job cannot reserve an upload');
  END IF;
  RETURN NEXT throws_like(format(complete_job, artifact || jsonb_build_object('job_id', job)),
    'export_job_not_processing%', 'late completion cannot undo cancellation');
  RESET ROLE;
  INSERT INTO public.organization_lifecycle(organization_id, status) VALUES (target, 'closed')
    ON CONFLICT (organization_id) DO UPDATE SET status = 'closed';
  RETURN NEXT is((SELECT status FROM public.platform_export_jobs WHERE id = redaction_job), 'expired',
    'closure invalidates existing exports');
  PERFORM pg_temp.act_as(staff);
  RETURN NEXT throws_like(format(download_job, redaction_job), 'export_artifact_unavailable%', 'closure blocks fresh links');
  RETURN NEXT throws_like(format(enqueue, args), 'tenant_selection_out_of_scope%', 'closed tenants cannot be selected');
  RESET ROLE;
  UPDATE public.organization_lifecycle SET status = 'erased' WHERE organization_id = target;
  RETURN NEXT ok(NOT EXISTS (SELECT 1 FROM public.platform_export_job_events WHERE job_id IN (job, redaction_job)
    AND metadata ?| ARRAY['ticket_reference','reason','error_code']), 'erasure clears free text in audit history');
  RETURN NEXT is((SELECT ticket_reference || reason FROM public.platform_export_jobs WHERE id = job),
    'ErasedErased', 'erasure clears the ticket and reason but keeps job history');
END;
$test$;
SELECT * FROM pg_temp.test_cross_tenant_export();
SELECT * FROM finish();
ROLLBACK;
