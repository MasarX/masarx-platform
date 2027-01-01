-- pgTAP: AUD-04 domain mutation and sensitive-access audit boundaries.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT plan(60);

SELECT ok(to_regprocedure('public.audit_domain_write_capture_v1()') IS NOT NULL,
  'domain write capture trigger function exists');
SELECT ok(to_regprocedure('public.audit_sensitive_access_v1(text,text,text,jsonb,uuid)') IS NOT NULL,
  'sensitive access audit function exists');
SELECT ok(to_regprocedure('api.audit_sensitive_access_v1(text,text,text,jsonb,uuid)') IS NOT NULL,
  'API sensitive access audit wrapper exists');
SELECT ok(to_regprocedure('public.ui_get_shipment_pod_asset_download_v1(uuid,uuid)') IS NOT NULL,
  'POD download RPC exists at the canonical boundary');

SELECT ok(EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.shipments'::regclass AND tgname = 'audit_domain_shipments'),
  'shipment status and COD trigger is installed');
SELECT ok(EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.shipment_actions'::regclass AND tgname = 'audit_domain_shipment_actions'),
  'shipment action POD trigger is installed');
SELECT ok(EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.settlement_events'::regclass AND tgname = 'audit_domain_settlement_events'),
  'settlement event trigger is installed');
SELECT ok(EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.finance_events'::regclass AND tgname = 'audit_domain_finance_events'),
  'finance event trigger is installed');
SELECT ok(EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.tasks'::regclass AND tgname = 'audit_domain_tasks'),
  'manual task reassignment trigger is installed');
SELECT ok(EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.route_run_assignments'::regclass AND tgname = 'audit_domain_route_assignments'),
  'route assignment trigger is installed');
SELECT ok(EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.tabular_import_runs'::regclass AND tgname = 'audit_domain_import_runs'),
  'import lifecycle trigger is installed');
SELECT ok(EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.contactless_pod_submissions'::regclass AND tgname = 'audit_domain_pod_submissions'),
  'contactless POD trigger is installed');
SELECT ok(EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.route_stops'::regclass AND tgname = 'audit_domain_route_stop_pod'),
  'route-stop POD metadata trigger is installed');

SELECT ok(NOT has_function_privilege('authenticated', 'public.audit_sensitive_access_v1(text,text,text,jsonb,uuid)', 'EXECUTE'),
  'authenticated callers cannot invoke the sensitive access sink directly');
SELECT ok(NOT has_function_privilege('authenticated', 'api.audit_sensitive_access_v1(text,text,text,jsonb,uuid)', 'EXECUTE'),
  'authenticated callers cannot invoke the API sensitive access sink directly');
SELECT ok(has_function_privilege('service_role', 'public.audit_sensitive_access_v1(text,text,text,jsonb,uuid)', 'EXECUTE'),
  'service-role canonical callers can emit sensitive access events');
SELECT ok(has_function_privilege('service_role', 'api.audit_sensitive_access_v1(text,text,text,jsonb,uuid)', 'EXECUTE'),
  'service-role Edge callers can use the API sensitive access wrapper');
SELECT ok(NOT has_function_privilege('anon', 'public.audit_sensitive_access_v1(text,text,text,jsonb,uuid)', 'EXECUTE'),
  'anonymous callers cannot emit sensitive access events');
SELECT ok(NOT has_function_privilege('anon', 'api.audit_sensitive_access_v1(text,text,text,jsonb,uuid)', 'EXECUTE'),
  'anonymous callers cannot use the API audit wrapper');
SELECT ok(NOT p.prosecdef AND NOT EXISTS (
    SELECT 1 FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r
    WHERE has_function_privilege(r, p.oid, 'EXECUTE')),
  'export page helper is invoker-only and inaccessible to all API roles')
FROM pg_proc p WHERE p.oid = 'public.audit_tenant_export_page_v1(uuid,text,boolean,integer,integer,jsonb)'::regprocedure;

SET LOCAL ROLE authenticated;
SELECT throws_ok(
  $$SELECT public.audit_tenant_export_page_v1(gen_random_uuid(), 'users', true, 1, 1, '{"export_sequence":1}')$$,
  '42501', NULL, 'authenticated callers cannot forge export sequences');
SELECT throws_ok(
  $$SELECT public.audit_sensitive_access_v1('security.sensitive_downloaded', 'fixture', 'fixture', '{}'::jsonb, '00000000-0000-0000-0000-000000000001'::uuid)$$,
  '42501', NULL, 'direct authenticated invocation of the public sink is denied');
SELECT throws_ok(
  $$SELECT api.audit_sensitive_access_v1('security.sensitive_downloaded', 'fixture', 'fixture', '{}'::jsonb, '00000000-0000-0000-0000-000000000001'::uuid)$$,
  '42501', NULL, 'direct authenticated invocation of the API wrapper is denied');
RESET ROLE;

-- Exercise the trigger rather than matching its dynamically composed action names.
CREATE TEMP TABLE shipment_actions (id uuid DEFAULT gen_random_uuid(), organization_id uuid DEFAULT gen_random_uuid(), action_type text);
CREATE TRIGGER capture AFTER INSERT ON pg_temp.shipment_actions
  FOR EACH ROW EXECUTE FUNCTION public.audit_domain_write_capture_v1();
INSERT INTO pg_temp.shipment_actions (action_type) VALUES ('status_override'), ('pod');
SELECT is((SELECT e.action FROM public.audit_events e JOIN pg_temp.shipment_actions a
  ON e.organization_id = a.organization_id AND e.resource_id = a.id::text WHERE a.action_type = 'status_override'),
  'operations.shipment_status_overridden', 'shipment status overrides use a structured action');
SELECT is((SELECT e.action FROM public.audit_events e JOIN pg_temp.shipment_actions a
  ON e.organization_id = a.organization_id AND e.resource_id = a.id::text WHERE a.action_type = 'pod'),
  'operations.shipment_pod_changed', 'POD changes use a structured action');

-- Exercise actual PostgreSQL trigger cloning with leaf names unrelated to the logical tables.
CREATE TEMP TABLE audit_shipments (id uuid DEFAULT gen_random_uuid(), organization_id uuid DEFAULT gen_random_uuid(),
  status text, cod_amount numeric, cod_currency text) PARTITION BY HASH (id);
CREATE TEMP TABLE shipment_leaf PARTITION OF pg_temp.audit_shipments FOR VALUES WITH (MODULUS 1, REMAINDER 0);
CREATE TRIGGER capture AFTER UPDATE ON pg_temp.audit_shipments
  FOR EACH ROW EXECUTE FUNCTION public.audit_domain_write_capture_v1('shipments');
INSERT INTO pg_temp.audit_shipments (status) VALUES ('pending');
UPDATE pg_temp.audit_shipments SET status = 'delivered';
SELECT is((SELECT e.action FROM public.audit_events e JOIN pg_temp.audit_shipments s
  ON e.organization_id = s.organization_id AND e.resource_id = s.id::text WHERE e.metadata->>'table_name' = 'shipments'),
  'operations.shipment_status_overridden', 'shipment partitions record the logical shipment event');

CREATE TEMP TABLE audit_finance (id uuid DEFAULT gen_random_uuid(), organization_id uuid DEFAULT gen_random_uuid(),
  event_type text) PARTITION BY HASH (id);
CREATE TEMP TABLE finance_leaf PARTITION OF pg_temp.audit_finance FOR VALUES WITH (MODULUS 1, REMAINDER 0);
CREATE TRIGGER capture AFTER INSERT ON pg_temp.audit_finance
  FOR EACH ROW EXECUTE FUNCTION public.audit_domain_write_capture_v1('finance_events');
INSERT INTO pg_temp.audit_finance (event_type) VALUES ('cod_adjustment');
SELECT is((SELECT e.action FROM public.audit_events e JOIN pg_temp.audit_finance f
  ON e.organization_id = f.organization_id AND e.resource_id = f.id::text WHERE e.metadata->>'table_name' = 'finance_events'),
  'operations.cod_adjusted', 'finance partitions record the logical finance event');

SELECT is((SELECT prosrc LIKE '%correlation_id%' FROM pg_proc
  WHERE oid = 'public.audit_domain_write_capture_v1()'::regprocedure), true,
  'domain events retain correlation metadata');
SELECT is((SELECT prosrc LIKE '%v_org UUID := p_organization_id%' AND prosrc LIKE '%explicit tenant scope%' FROM pg_proc
  WHERE oid = 'public.audit_sensitive_access_v1(text,text,text,jsonb,uuid)'::regprocedure), true,
  'sensitive access requires explicit tenant attribution');
SELECT is((SELECT prosrc LIKE '%audit_sensitive_access_v1%' FROM pg_proc
  WHERE oid = 'public.ui_get_shipment_pod_asset_download_v1(uuid,uuid)'::regprocedure), true,
  'POD download records a sensitive access event');
SELECT is((SELECT provolatile::text FROM pg_proc
  WHERE oid = 'api.ui_get_shipment_pod_asset_download_v1(uuid,uuid)'::regprocedure), 'v',
  'PostgREST must execute the POD API POST in a read-write transaction');

-- A direct cursor request must be observable without any preceding export.
CREATE FUNCTION pg_temp.test_export_audit() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  v_org uuid := gen_random_uuid();
  v_other uuid := gen_random_uuid();
  v_admin uuid := gen_random_uuid();
  v_driver uuid := gen_random_uuid();
  v_foreign uuid := gen_random_uuid();
  v_first uuid := least(v_admin, v_driver);
  v_last uuid := greatest(v_admin, v_driver);
  v_lower uuid := '00000000-0000-0000-0000-000000000001';
  v_case record;
  v_corr uuid;
  v_after uuid;
  v_page jsonb;
  v_extra jsonb;
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug)
    VALUES (v_org, 'Export tenant', 'export-' || v_org), (v_other, 'Other tenant', 'export-' || v_other);
  PERFORM set_config('app.organization_onboarding_source', '', true);
  INSERT INTO auth.users (id, email)
    SELECT id, id || '@example.test' FROM unnest(ARRAY[v_admin, v_driver, v_foreign]) AS id;
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
    VALUES (v_admin, v_org, v_admin || '@example.test', 'Export Admin', 'ops_admin', 'active', 'tenant'),
      (v_driver, v_org, v_driver || '@example.test', 'Export Driver', 'driver', 'active', 'tenant'),
      (v_foreign, v_other, v_foreign || '@example.test', 'Other Admin', 'ops_admin', 'active', 'tenant')
    ON CONFLICT (id) DO UPDATE SET organization_id = EXCLUDED.organization_id, user_type = EXCLUDED.user_type,
      status = EXCLUDED.status, access_scope_type = EXCLUDED.access_scope_type;

  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', v_driver::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_driver, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_like(format('SELECT api.tenant_export_page_v1(''users'', %L, 10)', v_lower),
    'tenant_user_required%', 'a direct cursor does not bypass export authorization');
  RESET ROLE;

  PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_admin, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  FOR v_case IN SELECT * FROM (VALUES
    (1, 'direct cursor', 'users', 10, ARRAY[v_first, v_last], NULL::uuid, false, true),
    (2, 'first page', 'users', 1, ARRAY[v_first], v_first, true, true),
    (3, 'continuation', 'users', 1, ARRAY[v_last], v_last, false, true),
    (4, 'terminal page', 'users', 1, ARRAY[]::uuid[], NULL, false, false),
    (5, 'empty first page', 'recipients', 1, ARRAY[]::uuid[], NULL, true, true)
  ) AS cases(step, label, dataset, page_size, ids, next_id, first_page, audited) ORDER BY step LOOP
    v_corr := gen_random_uuid();
    PERFORM set_config('request.correlation_id', v_corr::text, true);
    v_after := CASE WHEN v_case.step = 1 THEN v_lower WHEN NOT v_case.first_page THEN (v_page->>'next')::uuid END;
    SET LOCAL ROLE authenticated;
    v_page := api.tenant_export_page_v1(v_case.dataset, v_after, v_case.page_size);
    RESET ROLE;
    RETURN NEXT is(ARRAY(SELECT (r->>'id')::uuid FROM jsonb_array_elements(v_page->'rows') r),
      v_case.ids, v_case.label || ' returns only the expected tenant rows');
    RETURN NEXT is(v_page->'next', COALESCE(to_jsonb(v_case.next_id), 'null'::jsonb),
      v_case.label || ' returns the expected cursor');
    RETURN NEXT is(ARRAY(SELECT d.decision_point FROM public.decision_log d
      WHERE d.correlation_id = v_corr AND d.decision_category = 'tenant_export' AND d.organization_id = v_org),
      CASE WHEN v_case.first_page THEN ARRAY[v_case.dataset] ELSE ARRAY[]::text[] END,
      v_case.label || ' records a summary only for a first page');
    RETURN NEXT is((SELECT COALESCE(jsonb_agg(jsonb_build_array(e.organization_id, e.actor_user_id, e.actor_type,
        e.resource_type, e.resource_id, e.outcome, e.changes, e.resource_label, e.reason, e.metadata)), '[]'::jsonb)
      FROM public.audit_events e WHERE e.correlation_id = v_corr AND e.action = 'security.sensitive_exported'),
      CASE WHEN v_case.audited THEN jsonb_build_array(jsonb_build_array(v_org, v_admin, 'user',
        'tenant_dataset', v_case.dataset, 'success', NULL, NULL, NULL,
        jsonb_build_object('correlation_id', v_corr, 'access_kind', 'export', 'dataset', v_case.dataset,
          'page_size', v_case.page_size, 'row_count', cardinality(v_case.ids), 'first_page', v_case.first_page)))
      ELSE '[]'::jsonb END, v_case.label || ' has the exact audit count, attribution and safe metadata');
  END LOOP;

  -- Exercise the private boundary as the RPC owner, retaining the signed-in admin.
  v_corr := gen_random_uuid();
  PERFORM set_config('request.correlation_id', v_corr::text, true);
  v_extra := jsonb_build_object('export_sequence', 4294967296, 'manifest_version', 1,
    'manifest_checksum', repeat('a', 64), 'page_checksum', repeat('b', 64),
    'actor_user_id', v_foreign, 'dataset', 'other', 'row_count', 99, 'cursor', v_last,
    'rows', jsonb_build_array(v_driver), 'filters', 'private', 'url', 'https://example.test');
  PERFORM public.audit_tenant_export_page_v1(v_org, 'users', true, 1, 1, v_extra);
  RETURN NEXT is((SELECT d.decision_inputs FROM public.decision_log d
      WHERE d.correlation_id = v_corr AND d.decision_category = 'tenant_export' AND d.resource_id = v_org
        AND d.resource_type = 'organization' AND d.decision_point = 'users' AND d.decision_outcome = 'exported'
        AND d.performed_by_system = 'tenant_export_page_v1'),
    jsonb_build_object('actor_user_id', v_admin, 'export_sequence', 4294967296, 'manifest_version', 1,
      'manifest_checksum', repeat('a', 64), 'page_checksum', repeat('b', 64)),
    'only manifest fields and server sequence accompany the real actor on the first decision');
  RETURN NEXT is((SELECT e.metadata FROM public.audit_events e
      WHERE e.correlation_id = v_corr AND e.action = 'security.sensitive_exported'),
    jsonb_build_object('correlation_id', v_corr, 'access_kind', 'export', 'dataset', 'users',
      'page_size', 1, 'row_count', 1, 'first_page', true, 'export_sequence', 4294967296),
    'only the server sequence is shared with the sensitive event');

  v_corr := gen_random_uuid();
  PERFORM set_config('request.correlation_id', v_corr::text, true);
  PERFORM public.audit_tenant_export_page_v1(v_org, 'users', false, 1, 2, v_extra);
  RETURN NEXT is((SELECT count(*) FROM public.decision_log d
    WHERE d.correlation_id = v_corr AND d.decision_category = 'tenant_export'), 0::bigint,
    'a continuation with manifest metadata cannot repeat the summary');
  RETURN NEXT is((SELECT e.metadata FROM public.audit_events e
      WHERE e.correlation_id = v_corr AND e.action = 'security.sensitive_exported'),
    jsonb_build_object('correlation_id', v_corr, 'access_kind', 'export', 'dataset', 'users',
      'page_size', 1, 'row_count', 2, 'first_page', false, 'export_sequence', 4294967296),
    'a continuation records actual row count including ties and no manifest fields');
  RETURN NEXT throws_ok(format($$SELECT public.audit_tenant_export_page_v1(%L, 'users', true, 1, 1,
    '{"export_sequence":{"cursor":"private"}}')$$, v_org), '22023', 'Invalid export sequence',
    'a nested payload cannot be used as an export sequence');
  RETURN NEXT throws_ok(format($$SELECT public.audit_tenant_export_page_v1(%L, 'users', true, 1, 1,
    '{"page_checksum":"https://example.test"}')$$, v_org), '22023', 'Invalid export manifest metadata',
    'a URL cannot be stored as a checksum');

  v_corr := gen_random_uuid();
  PERFORM set_config('request.correlation_id', v_corr::text, true);
  RETURN NEXT throws_ok(format($$SELECT public.audit_tenant_export_page_v1(%L, 'users', true, 1, 1)$$, v_other),
    '42501', 'Sensitive access audit belongs to another organization',
    'a mismatched tenant fails the whole export audit');
  RETURN NEXT is((SELECT count(*) FROM public.decision_log d
    WHERE d.correlation_id = v_corr AND d.decision_category = 'tenant_export'), 0::bigint,
    'a rejected sensitive event rolls back the first-page decision');
END;
$test$;
SELECT * FROM pg_temp.test_export_audit();

SELECT * FROM finish();
ROLLBACK;
