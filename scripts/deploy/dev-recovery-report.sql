-- One parameter produced from the pinned Git tree and protected DEV binding.
-- No application routines, extension calls, job records or queue contents.
\getenv expected RECOVERY_EXPECTED
WITH baseline AS MATERIALIZED (
  SELECT $1::jsonb AS spec
), history AS (
  SELECT count(*) AS total, max(version COLLATE "C") AS latest,
    jsonb_agg(version ORDER BY version COLLATE "C") AS versions
  FROM (SELECT version FROM supabase_migrations.schema_migrations LIMIT 3422) h
), targets(signature, arguments, result, definer, grants) AS (
  VALUES
    ('public.resolve_organization_id_strict(text,uuid)', 'p_resource_type text, p_resource_id uuid',
      'uuid', true, 'anon,authenticated,service_role'),
    ('public.sql_transport_headers_v1(jsonb)', 'p_headers jsonb', 'jsonb', false, ''),
    ('public.dispatch_api_request_v1(text,text,jsonb,jsonb,integer)', 'http', 'bigint', true, 'edge_label_renderer_role,service_role'),
    ('public.call_api(text,text,jsonb,jsonb,integer)', 'http', 'jsonb', true, 'service_role'),
    ('public.call_api_wait(text,text,jsonb,jsonb,integer,integer)', 'wait', 'jsonb', true, 'edge_label_renderer_role,service_role'),
    ('public.check_async_response(bigint)', 'p_request_id bigint', 'jsonb', true, 'service_role'),
    ('public.purge_log_retention_v1(jsonb,integer)', 'purge', 'jsonb', false, 'service_role'),
    ('public.enqueue_label_renderer_edge_v1(uuid,jsonb)', 'p_organization_id uuid, p_payload jsonb', 'jsonb', false, ''),
    ('public.handoff_outbound_call_to_edge_v1(uuid,text,jsonb,integer)',
      'p_job_id uuid, p_method text, p_headers jsonb, p_timeout_seconds integer', 'jsonb', false, ''),
    ('public.dispatch_outbound_call_inline(uuid,jsonb)', 'p_job_id uuid, p_options jsonb DEFAULT ''{}''::jsonb', 'jsonb', true, 'service_role'),
    ('public.outbound_wake_relay_state_v1()', '',
      'TABLE(endpoint text, endpoint_matches boolean, dispatch_enabled boolean, blocked_with_pending_work boolean)', false, ''),
    ('public.run_outbound_wake_sweep_v1()', '', 'void', true, ''),
    ('public.post_outbound_wake_v1(text,boolean)', 'p_endpoint text, p_inline boolean', 'void', false, ''),
    ('public.try_post_inline_outbound_wake_v1()', '', 'void', false, ''),
    ('api.try_start_outbound_wake_v1()', '', 'boolean', true, 'edge_api_caller_role'),
    ('api.try_start_inline_outbound_wake_v1()', '', 'integer', true, 'edge_api_caller_role')
), routines AS (
  -- Join by name first so an unexpected overload also fails the comparison.
  SELECT t.*, p.*, n.nspname || '.' || p.proname AS qualified,
    string_to_array(t.grants, ',') AS readers
  FROM targets t
  JOIN pg_namespace n ON n.nspname = split_part(t.signature, '.', 1)
  JOIN pg_proc p ON p.pronamespace = n.oid AND p.proname = split_part(split_part(t.signature, '.', 2), '(', 1)
), checks AS (
  SELECT count(*) = (SELECT count(*) FROM targets)
    AND count(DISTINCT signature) = count(*)
    AND bool_and((oid::regprocedure::text = signature AND prokind = 'f'
      AND pg_get_function_result(oid) = result
      AND pg_get_function_arguments(oid) = CASE
        WHEN arguments IN ('http', 'wait') THEN
          'p_url text, p_method text DEFAULT ''POST''::text, p_headers jsonb DEFAULT ''{}''::jsonb, p_body jsonb DEFAULT ''{}''::jsonb, p_timeout_seconds integer DEFAULT NULL::integer'
          || CASE WHEN arguments = 'wait' THEN ', p_wait_seconds integer DEFAULT NULL::integer' ELSE '' END
        WHEN arguments = 'purge' THEN
          'p_targets jsonb DEFAULT ' || quote_literal('[
            {"rel":"public.audit_table_changes","ts":"created_at","keep":"30 days"},
            {"rel":"cron.job_run_details","ts":"start_time","keep":"7 days"},
            {"rel":"net._http_response","ts":"created","keep":"1 day"},
            {"rel":"public.request_contexts","ts":"started_at","keep":"7 days"}]'::jsonb::text)
          || '::jsonb, p_batch integer DEFAULT 50000'
        ELSE arguments END) IS TRUE) AS signatures_match,
    count(*) FILTER (WHERE encode(sha256(convert_to(prosrc, 'UTF8')), 'hex') = spec->'hashes'->>qualified
      AND proowner = 'postgres'::regrole AND prosecdef = definer
      AND NOT proisstrict AND NOT proleakproof AND proparallel = 'u' AND prosupport = 0::oid
      AND prolang = (SELECT l.oid FROM pg_language l WHERE l.lanname =
        CASE WHEN proname = 'outbound_wake_relay_state_v1' THEN 'sql' ELSE 'plpgsql' END)
      AND provolatile::text = CASE proname WHEN 'outbound_wake_relay_state_v1' THEN 's'
        WHEN 'sql_transport_headers_v1' THEN 'i' ELSE 'v' END
      AND proconfig = CASE
        WHEN arguments = 'purge' THEN ARRAY['search_path=pg_catalog, pg_temp', 'lock_timeout=5s']
        WHEN proname IN ('resolve_organization_id_strict', 'dispatch_api_request_v1', 'call_api',
          'call_api_wait', 'check_async_response', 'dispatch_outbound_call_inline')
          THEN ARRAY['search_path=public, extensions, pg_temp']
        ELSE ARRAY['search_path=pg_catalog, pg_temp'] END) AS definition_count,
    count(*) FILTER (WHERE
      (SELECT count(*) = cardinality(readers) + 1
         AND bool_and((a.grantor = proowner AND NOT a.is_grantable AND a.privilege_type = 'EXECUTE'
           AND (a.grantee = proowner OR g.rolname = ANY(readers))) IS TRUE)
       FROM aclexplode(proacl) a LEFT JOIN pg_roles g ON g.oid = a.grantee)
      AND (SELECT bool_and((has_function_privilege(role_name, r.oid, 'EXECUTE') =
        (role_name = ANY(readers) OR (role_name = 'service_role' AND 'edge_api_caller_role' = ANY(readers)))) IS TRUE)
        FROM unnest(ARRAY['anon','authenticated','service_role','edge_api_caller_role',
          'edge_label_renderer_role','ui_rpc_executor']) AS roles(role_name))
    ) AS grant_count
  FROM routines r CROSS JOIN baseline
), receipts AS (
  SELECT 'marketplace_review_readback_state_v1' AS label,
    jsonb_object_agg(key, value ORDER BY key) AS contents FROM public.marketplace_review_readback_state_v1
  UNION ALL
  SELECT 'webhook_followup_readback_state_v1',
    jsonb_object_agg(key, value ORDER BY key) FROM public.webhook_followup_readback_state_v1
), predecessor AS (
  SELECT bool_and((c.relowner = 'postgres'::regrole AND
    obj_description(c.oid, 'pg_class') = label || ':sha256:' || encode(sha256(convert_to(contents::text, 'UTF8')), 'hex')
    AND NOT (contents ?| ARRAY['route_stop_state_readback_extension_v1', 'outbound_status_readback_v1',
      'public_tracking_delivery_feedback_extension_v1'])
    AND contents->plan_key @> jsonb_build_array(jsonb_build_object('object_kind', 'relation',
      'object_id', 'public.outbound_calls'::regclass::oid, 'privilege', 'SELECT', 'column_name', NULL))) IS TRUE) AS intact
  FROM receipts CROSS JOIN unnest(ARRAY['plan_before','plan_after']) AS keys(plan_key)
  LEFT JOIN pg_class c ON c.oid = to_regclass('public.' || label)
), catalog AS (
  SELECT intact AND current_database() = 'postgres' AND current_user = 'postgres' AND session_user = 'postgres'
    AND EXISTS (SELECT FROM pg_sequence WHERE seqrelid = 'public.outbound_request_id_seq'::regclass
      AND seqtypid = 'bigint'::regtype AND seqincrement = -1 AND seqstart = -1
      AND seqmin = -9007199254740991 AND seqmax = -1 AND NOT seqcycle)
    AND EXISTS (SELECT FROM pg_index WHERE indexrelid = 'public.outbound_calls_renderer_request_id_idx'::regclass
      AND indrelid = 'public.outbound_calls'::regclass AND indisvalid AND indisunique AND indisready)
    AND (SELECT count(*) = 2 FROM pg_attribute WHERE attrelid = 'public.outbound_calls'::regclass
      AND NOT attisdropped AND (attname, atttypid) IN (('renderer_request_id', 'bigint'::regtype),
        ('renderer_credential_ref', 'uuid'::regtype)))
    AND (SELECT count(*) = 1 AND bool_and(a.grantor = 'postgres'::regrole
        AND a.privilege_type = 'SELECT' AND NOT a.is_grantable)
      FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
      WHERE c.oid = 'public.outbound_calls'::regclass AND a.grantee = 'ui_rpc_executor'::regrole)
    AND (SELECT count(DISTINCT r.ev_class) = 3 FROM pg_rewrite r JOIN pg_depend d
      ON d.classid = 'pg_rewrite'::regclass AND d.objid = r.oid
      WHERE r.rulename = '_RETURN' AND d.refclassid = 'pg_class'::regclass
        AND d.refobjid = 'public.outbound_calls'::regclass AND r.ev_class IN ('public.v_shipment_directory'::regclass,
          'public.v_api_gateway_request_directory'::regclass, 'public.command_comms_attempt_directory_v1'::regclass))
    AND NOT EXISTS (SELECT FROM pg_attribute WHERE NOT attisdropped AND
      (attrelid, attname) IN (('public.outbound_calls'::regclass, 'sql_request_id'),
        ('public.feedback_events'::regclass, 'driver_user_id'),
        ('public.console_cod_entries_read_v1'::regclass, 'needs_reconciliation')))
    AND NOT EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname || '.' || c.relname IN ('public.outbound_calls_sql_request_id_idx',
        'public.fieldops_supervisor_decisions', 'public.idx_shipment_holds_org_parcel_active_v1',
        'archive.dev_fixture_purge_receipts', 'public.idx_feedback_events__driver_user_id__fk',
        'public.feedback_events_shipment_rating_uq'))
    AND NOT EXISTS (SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname || '.' || p.proname IN ('public.outbound_call_status_read_v1',
        'public.fieldops_route_stop_collection_v1', 'public.fieldops_supervisor_can_decide_v1',
        'public.submit_fieldops_supervisor_decision_v1', 'api.submit_fieldops_supervisor_decision_v1',
        'workflow_handlers.route_stop_state_readback_v1', 'public.resolve_fieldops_tasks_base_v1',
        'public.warehouse_route_manifest_visible_v1', 'public.warehouse_manifest_branch_ids_v1',
        'public.route_load_parcels_v1', 'api.ui_cod_to_reconcile_count_v1', 'public.resolve_fieldops_tasks_v2',
        'api.resolve_fieldops_tasks_v2', 'api.public_tracking_submit_feedback_v1',
        'public.public_tracking_active_courier_v1', 'api.public_tracking_submit_contact_v1',
        'public.fieldops_actor_owns_evidence_path_v1'))
    AND to_regprocedure('public.route_run_assignment_projection_current_v1(uuid,boolean)') IS NULL
    AND to_regprocedure('public.route_stop_load_scan_readback_v1(uuid,uuid,uuid,uuid,uuid,boolean)') IS NULL
    AND NOT EXISTS (SELECT FROM jsonb_each_text(spec->'closeout') e
      LEFT JOIN pg_proc p ON p.oid = to_regprocedure(e.key)
      WHERE encode(sha256(convert_to(replace(p.prosrc, E'\r\n', E'\n'), 'UTF8')), 'hex') IS DISTINCT FROM e.value)
    AND NOT EXISTS (SELECT FROM jsonb_to_recordset(spec->'changed') AS d(name text, digest text)
      JOIN pg_namespace n ON n.nspname = split_part(d.name, '.', 1)
      JOIN pg_proc p ON p.pronamespace = n.oid AND p.proname = split_part(d.name, '.', 2)
      WHERE encode(sha256(convert_to(p.prosrc, 'UTF8')), 'hex') = d.digest)
    AND EXISTS (SELECT FROM pg_trigger WHERE tgrelid = 'public.shipment_actions'::regclass
      AND tgname = 'trg_shipment_actions_delivery_attempt_columns_sync' AND tgtype = 23
      AND tgfoid = 'public.sync_shipment_action_delivery_attempt_columns_v1()'::regprocedure)
    AND NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid = 'public.shipment_actions'::regclass
      AND tgname = 'trg_shipment_actions_delivery_attempt_insert_sync')
    AND EXISTS (SELECT FROM pg_policy WHERE polrelid = 'public.support_case_events'::regclass
      AND polname = 'support_case_events_select' AND polcmd = 'r'
      AND pg_get_expr(polqual, polrelid) NOT LIKE '%payload%')
    AND EXISTS (SELECT FROM pg_policy WHERE polrelid = 'public.feedback_events'::regclass
      AND polname = 'feedback_events_select' AND polroles = ARRAY['authenticated'::regrole::oid])
    AND NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = 'public.feedback_events'::regclass
      AND (polname = 'ui_rpc_executor_trusted' OR 'ui_rpc_executor'::regrole = ANY(polroles)))
    AND NOT EXISTS (SELECT FROM public.settings_versions WHERE spec->'actors' ? system_actor)
    AND EXISTS (SELECT FROM public.schema_registry WHERE category = 'public_tracking_policy' AND version = 1
      AND NOT (schema->'properties' ? 'contact')
      AND NOT (schema#>'{properties,rate_limit,properties}' ?| ARRAY['feedback','contact','contact_case']))
    AND (SELECT count(*) = 3 FROM public.lookup_definitions
      WHERE category IN ('address_component', 'address_type', 'incident_type'))
    AND NOT EXISTS (SELECT FROM public.lookup_definitions WHERE category = 'fieldops_supervisor_decision_action')
    AND NOT EXISTS (SELECT FROM public.settings_category_registry WHERE category = 'dashboard_metrics_policy')
    AND NOT EXISTS (SELECT FROM public.lookup_definitions d JOIN public.lookup_values v ON v.lookup_definition_id = d.id
      WHERE (d.category, v.value) IN (('target_type','organization'), ('component_health_status','unknown'),
        ('rbac_permission','fieldops_approvals.decide'), ('rbac_permission','route_execution_manifest.read'),
        ('rbac_permission','route_execution_manifest.load')))
    AND (SELECT count(*) = 1 FROM public.lookup_column_contracts WHERE table_schema = 'public'
      AND table_name = 'settings_approval_queue' AND column_name = 'status' AND lookup_category = 'approval_status')
    AS matches
  FROM baseline CROSS JOIN predecessor
), extensions AS (
  SELECT EXISTS (SELECT FROM pg_extension WHERE extname = 'pg_net'
      AND spec->>'net' <> 'unavailable' AND extversion COLLATE "C" = spec->>'net') AS net_match,
    EXISTS (SELECT FROM pg_extension WHERE extname = 'pg_cron'
      AND spec->>'cron' <> 'unavailable' AND extversion COLLATE "C" = spec->>'cron') AS cron_match,
    (SELECT count(*) = 4 FROM pg_depend d JOIN pg_extension e ON e.oid = d.refobjid
      WHERE d.refclassid = 'pg_extension'::regclass AND d.deptype = 'e'
        AND ((e.extname = 'pg_net' AND d.classid = 'pg_class'::regclass
            AND d.objid IN (to_regclass('net.http_request_queue'), to_regclass('net._http_response')))
          OR (e.extname = 'pg_net' AND d.classid = 'pg_proc'::regclass
            AND d.objid = to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)'))
          OR (e.extname = 'pg_cron' AND d.classid = 'pg_class'::regclass AND d.objid = 'cron.job'::regclass)))
    AND EXISTS (SELECT FROM pg_class WHERE oid = to_regclass('net.http_request_queue_id_seq') AND relkind = 'S')
    AS membership_matches
  FROM baseline
), wake AS (
  SELECT (SELECT count(*) = 1 AND bool_and((active AND username = 'postgres' AND database = current_database()
      AND schedule = '* * * * *' AND command = 'SELECT public.run_outbound_wake_sweep_v1();'
      AND jobname = 'outbound_wake_sweep') IS TRUE)
    FROM cron.job WHERE jobname = 'outbound_wake_sweep' OR command ILIKE '%run_outbound_wake_sweep_v1%')
    AND (SELECT count(*) = 1 AND bool_and((w.worker_type = 'outbound' AND w.schedule = '* * * * *'
      AND c.enabled AND c.batch_size = 10 AND c.interval_seconds = 55
      AND c.inline_wake_pending IS NOT NULL AND (NOT c.inline_wake_pending OR c.inline_wake_not_before IS NOT NULL)) IS TRUE)
    FROM public.worker_registry w JOIN public.cron_config c USING (worker_name)
    WHERE worker_name = 'outbound_wake_relay')
    AND (SELECT count(*) = 1 AND bool_and((v.category = s.category AND v.scope_type = s.scope_type
      AND v.scope_id IS NULL AND v.approved_at IS NOT NULL AND v.effective_until IS NULL
      AND s.cached_value = v.value AND v.value->'enabled' = 'true'::jsonb
      AND encode(sha256(convert_to(v.value->>'endpoint_url', 'UTF8')), 'hex') = spec->>'endpoint') IS TRUE)
    FROM public.settings s LEFT JOIN public.settings_versions v ON v.id = s.settings_version_id AND v.scope_hash = s.scope_hash
    WHERE s.category = 'edge_dispatch_policy' AND s.scope_type = 'global' AND s.scope_id IS NULL)
    AS matches
  FROM baseline
)
SELECT json_build_array(h.total, CASE WHEN h.latest = b.spec->'versions'->> -1 THEN h.latest END,
  (h.versions = b.spec->'versions') IS TRUE,
  c.signatures_match IS TRUE, c.definition_count, c.grant_count,
  catalog.matches IS TRUE, extensions.membership_matches IS TRUE,
  extensions.net_match, extensions.cron_match, wake.matches IS TRUE) AS recovery_report
FROM history h CROSS JOIN baseline b CROSS JOIN checks c CROSS JOIN catalog CROSS JOIN extensions CROSS JOIN wake
\bind :expected
\gset
