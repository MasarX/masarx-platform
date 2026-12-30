BEGIN;
SET LOCAL search_path TO pg_catalog, public, extensions, pgtap, pg_temp;

SELECT plan(9);

CREATE TEMP VIEW public_execute_functions AS
SELECT p.oid AS function_oid,
       format('%I.%I(%s)', n.nspname, p.proname, oidvectortypes(p.proargtypes)) AS signature
FROM pg_proc AS p
JOIN pg_namespace AS n ON n.oid = p.pronamespace
WHERE n.nspname IN ('public', 'api')
  AND p.prokind <> 'p'
  AND NOT EXISTS (
    SELECT 1
    FROM pg_depend AS d
    WHERE d.classid = 'pg_proc'::regclass
      AND d.objid = p.oid
      AND d.objsubid = 0
      AND d.refclassid = 'pg_extension'::regclass
      AND d.deptype = 'e'
  )
  AND EXISTS (
    SELECT 1
    FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) AS acl
    WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
  );

SELECT is_empty(
  'SELECT signature FROM pg_temp.public_execute_functions ORDER BY signature',
  'Application functions in public and api have no PUBLIC EXECUTE grant'
);

SELECT ok(
  NOT EXISTS (
    SELECT 1
    FROM pg_proc AS p
    CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) AS acl
    WHERE p.oid = 'public.client_api_idempotency_persistence_registry_v1()'::regprocedure
      AND acl.grantee = 0
      AND acl.privilege_type = 'EXECUTE'
  ),
  'client API idempotency persistence registry has no PUBLIC EXECUTE grant'
);

CREATE FUNCTION public.public_execute_guard_fixture_v1()
RETURNS integer LANGUAGE sql AS 'SELECT 1';

SELECT ok(
  EXISTS (
    SELECT 1 FROM pg_temp.public_execute_functions
    WHERE function_oid = 'public.public_execute_guard_fixture_v1()'::regprocedure
  ),
  'PUBLIC EXECUTE guard detects the default grant on an invoker function'
);

REVOKE EXECUTE ON FUNCTION public.public_execute_guard_fixture_v1() FROM PUBLIC;

SELECT ok(
  NOT EXISTS (
    SELECT 1 FROM pg_temp.public_execute_functions
    WHERE function_oid = 'public.public_execute_guard_fixture_v1()'::regprocedure
  ),
  'PUBLIC EXECUTE guard accepts the same function after exact-signature revocation'
);

CREATE FUNCTION api.public_execute_guard_fixture_v1()
RETURNS integer LANGUAGE sql AS 'SELECT 1';

SELECT ok(
  (SELECT proacl IS NULL FROM pg_proc WHERE oid = 'api.public_execute_guard_fixture_v1()'::regprocedure)
  AND EXISTS (
    SELECT 1 FROM pg_temp.public_execute_functions
    WHERE function_oid = 'api.public_execute_guard_fixture_v1()'::regprocedure
  ),
  'PUBLIC EXECUTE guard detects PostgreSQL default access on an api invoker function with a null ACL'
);

-- Read the applied statement so the regression checks the migration's exact overloads.
CREATE TEMP VIEW public_execute_closure_targets AS
SELECT signature, to_regprocedure(signature)::oid AS function_oid
FROM supabase_migrations.schema_migrations AS migration
CROSS JOIN LATERAL unnest(migration.statements) AS recorded(statement)
CROSS JOIN LATERAL regexp_matches(
  recorded.statement,
  '(?s)REVOKE EXECUTE ON FUNCTION[[:space:]]+(.*?)[[:space:]]+FROM PUBLIC[[:space:]]*;?[[:space:]]*$'
) AS parsed(parts)
CROSS JOIN LATERAL regexp_split_to_table(parsed.parts[1], ',[[:blank:]]*[\r\n]+[[:space:]]*') AS target(signature)
WHERE migration.name = 'revoke_public_function_execute';

SELECT is(
  (SELECT count(DISTINCT function_oid) FROM pg_temp.public_execute_closure_targets),
  454::bigint,
  'The PUBLIC EXECUTE closure targets resolve to the full replayed signature inventory'
);

-- The UI executor test separately requires all retained executor grants to match its privilege plan.
-- The loss allowlist covers database roles that had broader access through PUBLIC than their role contracts require.
CREATE TEMP VIEW public_execute_preservation_roles AS
  WITH allowed_loss_roles (role_name) AS (
    VALUES
      ('authenticator'),
      ('dashboard_user'),
      ('edge_api_caller_role'),
      ('edge_api_gateway_role'),
      ('edge_label_renderer_role'),
      ('edge_marketing_role'),
      ('edge_renderer_gateway_role'),
      ('edge_webhook_role'),
      ('geocoding_manual_role'),
      ('geocoding_worker_role'),
      ('label_renderer_role'),
      ('pg_checkpoint'),
      ('pg_create_subscription'),
      ('pg_database_owner'),
      ('pg_execute_server_program'),
      ('pg_maintain'),
      ('pg_monitor'),
      ('pg_read_all_data'),
      ('pg_read_all_settings'),
      ('pg_read_all_stats'),
      ('pg_read_server_files'),
      ('pg_signal_backend'),
      ('pg_stat_scan_tables'),
      ('pg_use_reserved_connections'),
      ('pg_write_all_data'),
      ('pg_write_server_files'),
      ('pgbouncer'),
      ('supabase_auth_admin'),
      ('supabase_etl_admin'),
      ('supabase_functions_admin'),
      ('supabase_read_only_user'),
      ('supabase_realtime_admin'),
      ('supabase_replication_admin'),
      ('supabase_storage_admin'),
      ('ui_rpc_executor')
  ), role_creations (role_name, after_closure) AS (
    SELECT
      (parse_ident(parsed.parts[1]))[1]::name,
      migration.version > (
        SELECT version
        FROM supabase_migrations.schema_migrations
        WHERE name = 'revoke_public_function_execute'
      )
    FROM supabase_migrations.schema_migrations AS migration
    CROSS JOIN LATERAL unnest(migration.statements) AS recorded(statement)
    CROSS JOIN LATERAL regexp_matches(
      recorded.statement,
      '\mCREATE[[:space:]]+ROLE[[:space:]]+("(?:[^"]|"")+"|[[:alpha:]_][[:alnum:]_$]*)',
      'gi'
    ) AS parsed(parts)
  ), later_created_roles (role_name) AS (
    -- A name also created at or before the closure is a closure-era role, so a later re-create keeps it in scope.
    SELECT role_name
    FROM role_creations
    GROUP BY role_name
    HAVING bool_and(coalesce(after_closure, false))
  )
  SELECT r.oid, r.rolname
  FROM pg_roles AS r
  WHERE NOT EXISTS (
    SELECT 1 FROM allowed_loss_roles AS allowed WHERE allowed.role_name = r.rolname::text
  )
    AND NOT EXISTS (
      SELECT 1 FROM later_created_roles AS later WHERE later.role_name = r.rolname
    );

DO $fixture$
DECLARE
  role_name text := 'pgtap_045b_later_' || replace(gen_random_uuid()::text, '-', '');
  role_statement text := format('DO $role$ BEGIN CREATE ROLE %I NOLOGIN; END; $role$;', role_name);
BEGIN
  INSERT INTO supabase_migrations.schema_migrations (version, name, statements)
  SELECT (max(version)::bigint + 1)::text, role_name, ARRAY[role_statement]
  FROM supabase_migrations.schema_migrations;

  EXECUTE role_statement;
  PERFORM set_config('pgtap.public_execute_later_role', role_name, true);
END;
$fixture$;

SELECT is_empty(
  $$
  SELECT r.rolname, target.signature
  FROM pg_temp.public_execute_preservation_roles AS r
  CROSS JOIN pg_temp.public_execute_closure_targets AS target
  WHERE NOT has_function_privilege(r.oid, target.function_oid, 'EXECUTE')
    AND NOT EXISTS (
      SELECT 1
      FROM (VALUES
        ('anon', 'public.build_workflow_schedule_trigger_context_v1(workflow_schedule_triggers, text, uuid, timestamp with time zone, uuid)'::regprocedure::oid),
        ('authenticated', 'public.build_workflow_schedule_trigger_context_v1(workflow_schedule_triggers, text, uuid, timestamp with time zone, uuid)'::regprocedure::oid),
        ('anon', 'public.find_extent(regclass,text)'::regprocedure::oid),
        ('authenticated', 'public.find_extent(regclass,text)'::regprocedure::oid),
        ('anon', 'public.cleanup_expired_geocodes(integer)'::regprocedure::oid),
        ('authenticated', 'public.cleanup_expired_geocodes(integer)'::regprocedure::oid),
        ('anon', 'public.clone_workflow_template_service_v1(uuid,text,uuid,text,jsonb)'::regprocedure::oid),
        ('authenticated', 'public.clone_workflow_template_service_v1(uuid,text,uuid,text,jsonb)'::regprocedure::oid),
        ('anon', 'public.assert_label_template_published(uuid,uuid)'::regprocedure::oid),
        ('authenticated', 'public.assert_label_template_published(uuid,uuid)'::regprocedure::oid),
        ('anon', 'public.audit_redact_row(text,text,jsonb)'::regprocedure::oid),
        ('authenticated', 'public.audit_redact_row(text,text,jsonb)'::regprocedure::oid),
        ('anon', 'public.check_label_render_slo_and_log(uuid)'::regprocedure::oid),
        ('authenticated', 'public.check_label_render_slo_and_log(uuid)'::regprocedure::oid),
        ('anon', 'public.check_throttle(text)'::regprocedure::oid),
        ('authenticated', 'public.check_throttle(text)'::regprocedure::oid),
        ('anon', 'public.ci_observability_summary()'::regprocedure::oid),
        ('authenticated', 'public.ci_observability_summary()'::regprocedure::oid),
        ('anon', 'public.compute_pricing_quote_v1(jsonb,jsonb)'::regprocedure::oid),
        ('authenticated', 'public.compute_pricing_quote_v1(jsonb,jsonb)'::regprocedure::oid),
        ('anon', 'public.compute_shipment_promise_v1(timestamp with time zone, text, text, jsonb, date)'::regprocedure::oid),
        ('authenticated', 'public.compute_shipment_promise_v1(timestamp with time zone, text, text, jsonb, date)'::regprocedure::oid),
        ('anon', 'public.compute_shipment_promise_v2(timestamp with time zone, text, jsonb, jsonb, date)'::regprocedure::oid),
        ('authenticated', 'public.compute_shipment_promise_v2(timestamp with time zone, text, jsonb, jsonb, date)'::regprocedure::oid),
        ('anon', 'public.count_api_call_log()'::regprocedure::oid),
        ('authenticated', 'public.count_api_call_log()'::regprocedure::oid),
        ('anon', 'public.count_clients()'::regprocedure::oid),
        ('authenticated', 'public.count_clients()'::regprocedure::oid),
        ('anon', 'public.count_organizations()'::regprocedure::oid),
        ('authenticated', 'public.count_organizations()'::regprocedure::oid),
        ('anon', 'public.count_webhook_sources()'::regprocedure::oid),
        ('authenticated', 'public.count_webhook_sources()'::regprocedure::oid),
        ('anon', 'public.deep_merge_jsonb(jsonb,jsonb)'::regprocedure::oid),
        ('authenticated', 'public.deep_merge_jsonb(jsonb,jsonb)'::regprocedure::oid),
        ('anon', 'public.enqueue_manual_review(uuid,uuid,text,uuid,text,text,jsonb)'::regprocedure::oid),
        ('authenticated', 'public.enqueue_manual_review(uuid,uuid,text,uuid,text,text,jsonb)'::regprocedure::oid),
        ('anon', 'public.find_shipment_by_client_reference_v1(uuid,text)'::regprocedure::oid),
        ('authenticated', 'public.find_shipment_by_client_reference_v1(uuid,text)'::regprocedure::oid),
        ('anon', 'public.find_shipment_by_tracking_v1(uuid,text)'::regprocedure::oid),
        ('authenticated', 'public.find_shipment_by_tracking_v1(uuid,text)'::regprocedure::oid),
        ('anon', 'public.integration_plugin_resolve_template_name_v1(jsonb)'::regprocedure::oid),
        ('authenticated', 'public.integration_plugin_resolve_template_name_v1(jsonb)'::regprocedure::oid),
        ('anon', 'public.integration_plugin_source_mapping_config_v1(text,jsonb,jsonb)'::regprocedure::oid),
        ('authenticated', 'public.integration_plugin_source_mapping_config_v1(text,jsonb,jsonb)'::regprocedure::oid),
        ('anon', 'public.is_active_lookup_value_v1(text,text,boolean)'::regprocedure::oid),
        ('authenticated', 'public.is_active_lookup_value_v1(text,text,boolean)'::regprocedure::oid),
        ('anon', 'public.marketplace_materializer_config_v1(text)'::regprocedure::oid),
        ('authenticated', 'public.marketplace_materializer_config_v1(text)'::regprocedure::oid),
        ('anon', 'public.marketplace_org_has_approved_participant_v1(uuid)'::regprocedure::oid),
        ('authenticated', 'public.marketplace_org_has_approved_participant_v1(uuid)'::regprocedure::oid),
        ('anon', 'public.marketplace_private_pool_contains_v1(jsonb,uuid)'::regprocedure::oid),
        ('anon', 'public.marketplace_profile_network_visible_v1(text,text)'::regprocedure::oid),
        ('anon', 'public.marketplace_system_org_id_v1()'::regprocedure::oid),
        ('authenticated', 'public.marketplace_system_org_id_v1()'::regprocedure::oid),
        ('anon', 'public.ops_maintenance_extract_task(jsonb,text)'::regprocedure::oid),
        ('authenticated', 'public.ops_maintenance_extract_task(jsonb,text)'::regprocedure::oid),
        ('anon', 'public.ops_maintenance_pick_backoff(jsonb,integer)'::regprocedure::oid),
        ('authenticated', 'public.ops_maintenance_pick_backoff(jsonb,integer)'::regprocedure::oid),
        ('anon', 'public.ops_maintenance_quarantine_label_jobs(jsonb)'::regprocedure::oid),
        ('authenticated', 'public.ops_maintenance_quarantine_label_jobs(jsonb)'::regprocedure::oid),
        ('anon', 'public.partition_apply_index_templates()'::regprocedure::oid),
        ('authenticated', 'public.partition_apply_index_templates()'::regprocedure::oid),
        ('anon', 'public.public_tracking_validate_location_change_v1(jsonb)'::regprocedure::oid),
        ('authenticated', 'public.public_tracking_validate_location_change_v1(jsonb)'::regprocedure::oid),
        ('anon', 'public.reconcile_marketplace_tenant_default_settings_v1()'::regprocedure::oid),
        ('authenticated', 'public.reconcile_marketplace_tenant_default_settings_v1()'::regprocedure::oid),
        ('anon', 'public.record_workflow_decision(uuid,uuid,jsonb)'::regprocedure::oid),
        ('authenticated', 'public.record_workflow_decision(uuid,uuid,jsonb)'::regprocedure::oid),
        ('anon', 'public.resolve_address_effective_v1(uuid,uuid,text,uuid)'::regprocedure::oid),
        ('authenticated', 'public.resolve_address_effective_v1(uuid,uuid,text,uuid)'::regprocedure::oid),
        ('anon', 'public.resolve_api_caller_endpoint_v1()'::regprocedure::oid),
        ('authenticated', 'public.resolve_api_caller_endpoint_v1()'::regprocedure::oid),
        ('anon', 'public.resolve_api_route_v1(text,text,uuid,uuid,uuid,uuid)'::regprocedure::oid),
        ('authenticated', 'public.resolve_api_route_v1(text,text,uuid,uuid,uuid,uuid)'::regprocedure::oid),
        ('anon', 'public.resolve_domain_event_policy(uuid,text)'::regprocedure::oid),
        ('authenticated', 'public.resolve_domain_event_policy(uuid,text)'::regprocedure::oid),
        ('anon', 'public.resolve_edge_dispatch_enabled_v1()'::regprocedure::oid),
        ('authenticated', 'public.resolve_edge_dispatch_enabled_v1()'::regprocedure::oid),
        ('anon', 'public.resolve_field_mapping_enum_v1(text,text,text,text)'::regprocedure::oid),
        ('authenticated', 'public.resolve_field_mapping_enum_v1(text,text,text,text)'::regprocedure::oid),
        ('anon', 'public.resolve_label_target_payload(text,uuid,uuid)'::regprocedure::oid),
        ('authenticated', 'public.resolve_label_target_payload(text,uuid,uuid)'::regprocedure::oid),
        ('anon', 'public.resolve_organization_id_strict(text,uuid)'::regprocedure::oid),
        ('authenticated', 'public.resolve_organization_id_strict(text,uuid)'::regprocedure::oid),
        ('anon', 'public.resolve_outbound_failover_candidate_v1(uuid,text,integer,text)'::regprocedure::oid),
        ('authenticated', 'public.resolve_outbound_failover_candidate_v1(uuid,text,integer,text)'::regprocedure::oid),
        ('anon', 'public.resolve_scope_from_context(text,jsonb)'::regprocedure::oid),
        ('authenticated', 'public.resolve_scope_from_context(text,jsonb)'::regprocedure::oid),
        ('anon', 'public.resolve_settings_merged_from_context(text,jsonb)'::regprocedure::oid),
        ('authenticated', 'public.resolve_settings_merged_from_context(text,jsonb)'::regprocedure::oid),
        ('anon', 'public.resolve_settings_row_from_context(text,jsonb)'::regprocedure::oid),
        ('anon', 'public.resolve_shipment_create_duplicate_v1(uuid,text,text)'::regprocedure::oid),
        ('authenticated', 'public.resolve_shipment_create_duplicate_v1(uuid,text,text)'::regprocedure::oid),
        ('anon', 'public.resolve_shipment_operation_policy_v1(jsonb)'::regprocedure::oid),
        ('authenticated', 'public.resolve_shipment_operation_policy_v1(jsonb)'::regprocedure::oid),
        ('anon', 'public.resolve_webhook_defaults(uuid)'::regprocedure::oid),
        ('authenticated', 'public.resolve_webhook_defaults(uuid)'::regprocedure::oid),
        ('anon', 'public.resolve_webhook_intake_defaults(uuid)'::regprocedure::oid),
        ('authenticated', 'public.resolve_webhook_intake_defaults(uuid)'::regprocedure::oid),
        ('anon', 'public.resolve_workflow_context_org_id(jsonb,uuid)'::regprocedure::oid),
        ('authenticated', 'public.resolve_workflow_context_org_id(jsonb,uuid)'::regprocedure::oid),
        ('anon', 'public.should_skip_outbound_call_for_opt_out(text,uuid,jsonb)'::regprocedure::oid),
        ('authenticated', 'public.should_skip_outbound_call_for_opt_out(text,uuid,jsonb)'::regprocedure::oid),
        ('anon', 'public.ui_assert_read_relation_v1(text,text,text,text)'::regprocedure::oid),
        ('authenticated', 'public.ui_assert_read_relation_v1(text,text,text,text)'::regprocedure::oid),
        ('anon', 'public.ui_assert_relation_read_contract_v1(text,text,text,text)'::regprocedure::oid),
        ('authenticated', 'public.ui_assert_relation_read_contract_v1(text,text,text,text)'::regprocedure::oid),
        ('anon', 'public.upsert_shipment_reference_numbers_v1(uuid,uuid,uuid,jsonb,text,uuid,jsonb)'::regprocedure::oid),
        ('authenticated', 'public.upsert_shipment_reference_numbers_v1(uuid,uuid,uuid,jsonb,text,uuid,jsonb)'::regprocedure::oid),
        ('anon', 'public.webhook_inbox_is_terminal_shipment_create_failure_v1(uuid)'::regprocedure::oid),
        ('authenticated', 'public.webhook_inbox_is_terminal_shipment_create_failure_v1(uuid)'::regprocedure::oid),
        ('anon', 'public.workflow_binding_policy_baseline_v1()'::regprocedure::oid),
        ('authenticated', 'public.workflow_binding_policy_baseline_v1()'::regprocedure::oid),
        ('anon', 'public.workflow_binding_policy_default_v1()'::regprocedure::oid),
        ('authenticated', 'public.workflow_binding_policy_default_v1()'::regprocedure::oid),
        ('anon', 'public.workflow_binding_stage_set_v1(jsonb,text,text,jsonb)'::regprocedure::oid),
        ('authenticated', 'public.workflow_binding_stage_set_v1(jsonb,text,text,jsonb)'::regprocedure::oid),
        ('anon', 'public.workflow_binding_stage_template_id_v1(jsonb)'::regprocedure::oid),
        ('authenticated', 'public.workflow_binding_stage_template_id_v1(jsonb)'::regprocedure::oid),
        ('anon', 'public.workflow_binding_stage_value_v1(jsonb,text,text)'::regprocedure::oid),
        ('authenticated', 'public.workflow_binding_stage_value_v1(jsonb,text,text)'::regprocedure::oid),
        ('anon', 'public.apply_address_patch_v1(uuid,uuid,uuid,text,jsonb,text,text,uuid)'::regprocedure::oid),
        ('authenticated', 'public.apply_address_patch_v1(uuid,uuid,uuid,text,jsonb,text,text,uuid)'::regprocedure::oid),
        ('anon', 'public.apply_lookup_column_contracts(text)'::regprocedure::oid),
        ('authenticated', 'public.apply_lookup_column_contracts(text)'::regprocedure::oid),
        ('anon', 'public.apply_scope_projection_contracts(text)'::regprocedure::oid),
        ('authenticated', 'public.apply_scope_projection_contracts(text)'::regprocedure::oid),
        ('anon', 'public.apply_table_contracts(text)'::regprocedure::oid),
        ('authenticated', 'public.apply_table_contracts(text)'::regprocedure::oid),
        ('anon', 'public.auto_learn_geography(uuid,uuid,uuid,uuid,jsonb,jsonb,numeric,text)'::regprocedure::oid),
        ('authenticated', 'public.auto_learn_geography(uuid,uuid,uuid,uuid,jsonb,jsonb,numeric,text)'::regprocedure::oid),
        ('anon', 'public.check_and_increment_comms_reply_rate_limit(uuid,uuid,text,integer,integer)'::regprocedure::oid),
        ('authenticated', 'public.check_and_increment_comms_reply_rate_limit(uuid,uuid,text,integer,integer)'::regprocedure::oid),
        ('anon', 'public.cleanup_expired_webhook_nonce_dedupe(integer)'::regprocedure::oid),
        ('authenticated', 'public.cleanup_expired_webhook_nonce_dedupe(integer)'::regprocedure::oid),
        ('anon', 'public.create_comms_reply_shipment_disambiguation_session(uuid,uuid,uuid,uuid,text,text,jsonb,integer)'::regprocedure::oid),
        ('authenticated', 'public.create_comms_reply_shipment_disambiguation_session(uuid,uuid,uuid,uuid,text,text,jsonb,integer)'::regprocedure::oid),
        ('anon', 'public.create_ops_alert_for_webhook(uuid,uuid,text,jsonb,text)'::regprocedure::oid),
        ('authenticated', 'public.create_ops_alert_for_webhook(uuid,uuid,text,jsonb,text)'::regprocedure::oid),
        ('anon', 'public.enqueue_ops_quarantine(uuid,text,uuid,text,text,jsonb,uuid)'::regprocedure::oid),
        ('authenticated', 'public.enqueue_ops_quarantine(uuid,text,uuid,text,text,jsonb,uuid)'::regprocedure::oid),
        ('anon', 'public.ensure_label_active_version_v1(uuid,uuid)'::regprocedure::oid),
        ('authenticated', 'public.ensure_label_active_version_v1(uuid,uuid)'::regprocedure::oid),
        ('anon', 'public.escalate_geocoding_manual_review(integer)'::regprocedure::oid),
        ('authenticated', 'public.escalate_geocoding_manual_review(integer)'::regprocedure::oid),
        ('anon', 'public.ops_maintenance_quarantine_stale_workflow_runs(jsonb)'::regprocedure::oid),
        ('authenticated', 'public.ops_maintenance_quarantine_stale_workflow_runs(jsonb)'::regprocedure::oid),
        ('anon', 'public.ops_maintenance_retry_domain_events(jsonb)'::regprocedure::oid),
        ('authenticated', 'public.ops_maintenance_retry_domain_events(jsonb)'::regprocedure::oid),
        ('anon', 'public.ops_maintenance_retry_webhook_inbox(jsonb)'::regprocedure::oid),
        ('authenticated', 'public.ops_maintenance_retry_webhook_inbox(jsonb)'::regprocedure::oid),
        ('anon', 'public.ops_sweeper_dispatch_exception_review_sla_breaches(jsonb)'::regprocedure::oid),
        ('authenticated', 'public.ops_sweeper_dispatch_exception_review_sla_breaches(jsonb)'::regprocedure::oid),
        ('anon', 'public.process_comms_delivery_receipt(uuid,uuid,jsonb,uuid)'::regprocedure::oid),
        ('authenticated', 'public.process_comms_delivery_receipt(uuid,uuid,jsonb,uuid)'::regprocedure::oid),
        ('anon', 'public.project_webhook_shipment_created_domain_event_v1(uuid,uuid)'::regprocedure::oid),
        ('authenticated', 'public.project_webhook_shipment_created_domain_event_v1(uuid,uuid)'::regprocedure::oid),
        ('anon', 'public.public_tracking_sync_active_route_stops_v1(jsonb)'::regprocedure::oid),
        ('authenticated', 'public.public_tracking_sync_active_route_stops_v1(jsonb)'::regprocedure::oid),
        ('anon', 'public.reclaim_stale_label_jobs(integer,integer)'::regprocedure::oid),
        ('authenticated', 'public.reclaim_stale_label_jobs(integer,integer)'::regprocedure::oid),
        ('anon', 'public.reconcile_stale_settlement_tasks_v1(uuid,text)'::regprocedure::oid),
        ('authenticated', 'public.reconcile_stale_settlement_tasks_v1(uuid,text)'::regprocedure::oid),
        ('anon', 'public.requeue_stuck_geocoding_steps(integer,integer)'::regprocedure::oid),
        ('authenticated', 'public.requeue_stuck_geocoding_steps(integer,integer)'::regprocedure::oid),
        ('anon', 'public.safe_log_decision(uuid,text,text,uuid,text,text,text,uuid,jsonb,text,uuid)'::regprocedure::oid),
        ('authenticated', 'public.safe_log_decision(uuid,text,text,uuid,text,text,text,uuid,jsonb,text,uuid)'::regprocedure::oid),
        ('anon', 'public.set_recipient_opt_out(uuid,text,boolean)'::regprocedure::oid),
        ('authenticated', 'public.set_recipient_opt_out(uuid,text,boolean)'::regprocedure::oid),
        ('anon', 'public.sync_shipment_reference_numbers_v1(uuid,uuid,uuid,jsonb,text,uuid,jsonb)'::regprocedure::oid),
        ('authenticated', 'public.sync_shipment_reference_numbers_v1(uuid,uuid,uuid,jsonb,text,uuid,jsonb)'::regprocedure::oid),
        ('anon', 'public.touch_recipient_channel_session(uuid,text,timestamp with time zone)'::regprocedure::oid),
        ('authenticated', 'public.touch_recipient_channel_session(uuid,text,timestamp with time zone)'::regprocedure::oid),
        ('anon', 'public.upsert_provider_usage_tracking(uuid,uuid,uuid,uuid,text,timestamp with time zone,integer,numeric)'::regprocedure::oid),
        ('authenticated', 'public.upsert_provider_usage_tracking(uuid,uuid,uuid,uuid,text,timestamp with time zone,integer,numeric)'::regprocedure::oid),
        ('anon', 'public.upsert_shipment_reference_number_v1(uuid,uuid,uuid,text,text,text,uuid,jsonb)'::regprocedure::oid),
        ('authenticated', 'public.upsert_shipment_reference_number_v1(uuid,uuid,uuid,text,text,text,uuid,jsonb)'::regprocedure::oid),
        ('anon', 'public.webhook_replay_protection_check(uuid,jsonb,jsonb,jsonb)'::regprocedure::oid),
        ('authenticated', 'public.webhook_replay_protection_check(uuid,jsonb,jsonb,jsonb)'::regprocedure::oid),
        ('anon', 'public.worker_action_mark_communication_reply(uuid,jsonb,jsonb)'::regprocedure::oid),
        ('authenticated', 'public.worker_action_mark_communication_reply(uuid,jsonb,jsonb)'::regprocedure::oid),
        ('anon', 'public.resolve_role_keys_v1(jsonb,uuid,text)'::regprocedure::oid),
        ('authenticated', 'public.resolve_role_keys_v1(jsonb,uuid,text)'::regprocedure::oid)
      ) AS expected_loss(role_name, function_oid)
      WHERE expected_loss.role_name = r.rolname
        AND expected_loss.function_oid = target.function_oid
    )
  ORDER BY r.rolname, target.signature
  $$,
  'Effective EXECUTE on the closure targets is preserved for roles in scope at the closure'
);

SELECT ok(
  EXISTS (
    SELECT 1
    FROM pg_roles AS r
    WHERE r.rolname = current_setting('pgtap.public_execute_later_role')::name
      AND NOT EXISTS (
        SELECT 1 FROM pg_temp.public_execute_preservation_roles AS checked WHERE checked.oid = r.oid
      )
  ),
  'The preservation check excludes a role created in a later migration'
);

SELECT set_eq(
  $$
  SELECT rolname::text FROM pg_temp.public_execute_preservation_roles
  WHERE rolname IN ('anon', 'authenticated', 'service_role')
  $$,
  ARRAY['anon', 'authenticated', 'service_role'],
  'The preservation check includes anon, authenticated and service_role, which existed at the closure and are outside the loss allowlist'
);

SELECT finish();
ROLLBACK;
