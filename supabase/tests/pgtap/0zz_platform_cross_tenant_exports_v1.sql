BEGIN; SELECT no_plan();
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE FUNCTION pg_temp.act_as(p_user uuid, p_role text DEFAULT 'authenticated') RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', COALESCE(p_user::text, ''), true),
    set_config('request.jwt.claim.role', p_role, true),
    set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', p_role, 'aal', 'aal2')::text, true);
$$;
SELECT ok(NOT has_table_privilege(r, t, 'SELECT,INSERT,UPDATE,DELETE'), r || ' has no direct access to ' || t)
FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r,
     unnest(ARRAY['public.platform_export_jobs', 'public.platform_export_job_tenants', 'public.platform_export_job_datasets', 'public.platform_export_job_events']) t;
SELECT ok(NOT has_function_privilege('anon', p.oid, 'EXECUTE') AND has_function_privilege('authenticated', p.oid, 'EXECUTE'), p.oid::regprocedure || ' is staff API only')
FROM pg_proc p WHERE p.pronamespace = 'api'::regnamespace AND p.proname IN ('ui_platform_export_jobs_v1', 'platform_export_enqueue_v1', 'platform_export_cancel_v1', 'platform_export_download_v1');
SELECT ok(NOT has_function_privilege('authenticated', p.oid, 'EXECUTE') AND has_function_privilege('service_role', p.oid, 'EXECUTE'), p.oid::regprocedure || ' is worker API only')
FROM pg_proc p WHERE p.pronamespace = 'api'::regnamespace AND p.proname IN ('platform_export_claim_v1', 'platform_export_read_page_v1', 'platform_export_complete_v1', 'platform_export_fail_v1');
CREATE FUNCTION pg_temp.test_cross_tenant_export() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  home uuid := gen_random_uuid(); target uuid := gen_random_uuid(); outsider uuid := gen_random_uuid();
  staff uuid := gen_random_uuid(); admin uuid := gen_random_uuid(); job uuid; result jsonb;
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug) VALUES (home, 'Export Home', 'export-' || home), (target, 'Export Target', 'export-' || target), (outsider, 'Export Outsider', 'export-' || outsider);
  PERFORM set_config('app.organization_onboarding_source', '', true);
  INSERT INTO auth.users (id, email) VALUES (staff, staff || '@example.test'), (admin, admin || '@example.test');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
    VALUES (staff, home, staff || '@example.test', 'Export Staff', 'ops_admin', 'active', 'platform'),
           (admin, target, admin || '@example.test', 'Export Admin', 'ops_admin', 'active', 'tenant')
    ON CONFLICT (id) DO UPDATE SET organization_id = EXCLUDED.organization_id, status = EXCLUDED.status, access_scope_type = EXCLUDED.access_scope_type;
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.act_as(admin);
  RETURN NEXT throws_like(format('SELECT api.platform_export_enqueue_v1(%L::jsonb)', jsonb_build_object('tenant_ids', jsonb_build_array(target), 'datasets', jsonb_build_array('users'), 'redaction_policy', 'standard', 'ticket_reference', 'T-1', 'reason', 'support')), 'platform_staff_required%', 'tenant users cannot enqueue a cross-tenant export');
  PERFORM pg_temp.act_as(staff);
  result := api.platform_export_enqueue_v1(jsonb_build_object('tenant_ids', jsonb_build_array(target, outsider), 'datasets', jsonb_build_array('users', 'shipments'), 'redaction_policy', 'strict', 'ticket_reference', 'T-42', 'reason', 'Incident review'));
  job := (result ->> 'id')::uuid;
  RETURN NEXT is(result ->> 'status', 'queued', 'staff receive a queued job');
  RETURN NEXT is(result ->> 'redaction_policy', 'strict', 'the selected policy is persisted');
  RETURN NEXT is((SELECT count(*)::int FROM public.platform_export_job_tenants WHERE job_id = job), 2, 'only selected tenants are attached');
  RETURN NEXT is((SELECT count(*)::int FROM public.platform_export_job_datasets WHERE job_id = job), 2, 'only selected datasets are attached');
  RETURN NEXT is((SELECT count(*)::int FROM public.platform_export_job_events WHERE job_id = job AND event_type = 'requested'), 1, 'the request is audited once');
  RETURN NEXT is(jsonb_array_length(api.ui_platform_export_jobs_v1() -> 'jobs'), 1, 'staff can list their export jobs');
  RETURN NEXT throws_like(format('SELECT api.platform_export_enqueue_v1(%L::jsonb)', jsonb_build_object('tenant_ids', jsonb_build_array(gen_random_uuid()), 'datasets', jsonb_build_array('users'), 'redaction_policy', 'standard', 'ticket_reference', 'T-2', 'reason', 'x')), 'tenant_selection_out_of_scope%', 'unknown tenant ids are refused');
  result := api.platform_export_cancel_v1(jsonb_build_object('job_id', job, 'reason', 'No longer needed'));
  RETURN NEXT is(result ->> 'status', 'cancelled', 'staff can cancel a queued job');
  RETURN NEXT is((SELECT count(*)::int FROM public.platform_export_job_events WHERE job_id = job AND event_type = 'cancelled'), 1, 'cancellation is audited');
  PERFORM pg_temp.act_as(staff, 'service_role');
  RETURN NEXT throws_like(format('SELECT api.platform_export_claim_v1(%L)', job), 'export_job_not_claimable%', 'a cancelled job cannot be claimed');
  RESET ROLE;
END;
$test$;
SELECT * FROM pg_temp.test_cross_tenant_export();
SELECT * FROM finish();
ROLLBACK;
