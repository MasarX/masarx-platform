BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';
SELECT pg_advisory_xact_lock(hashtext('20261230101717_api_contract_views_repair_v1'));
CREATE SCHEMA IF NOT EXISTS api;
REVOKE ALL ON SCHEMA api FROM PUBLIC;
REVOKE USAGE ON SCHEMA api FROM anon;
GRANT USAGE ON SCHEMA api TO authenticated, service_role;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'edge_label_renderer_role') THEN
    EXECUTE 'GRANT USAGE ON SCHEMA api TO edge_label_renderer_role';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'edge_api_caller_role') THEN
    EXECUTE 'GRANT USAGE ON SCHEMA api TO edge_api_caller_role';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'edge_api_gateway_role') THEN
    EXECUTE 'GRANT USAGE ON SCHEMA api TO edge_api_gateway_role';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'edge_webhook_role') THEN
    EXECUTE 'GRANT USAGE ON SCHEMA api TO edge_webhook_role';
  END IF;
END;
$$;
CREATE OR REPLACE FUNCTION public.refresh_api_contract_views_v1()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  r RECORD;
  v_public_ref TEXT;
  v_has_exclusions BOOLEAN := FALSE;
BEGIN
  v_has_exclusions := (to_regclass('public.api_contract_view_exclusions') IS NOT NULL);
  EXECUTE 'CREATE SCHEMA IF NOT EXISTS api';
  EXECUTE 'REVOKE ALL ON SCHEMA api FROM PUBLIC';
  EXECUTE 'GRANT USAGE ON SCHEMA api TO authenticated';
  EXECUTE 'GRANT USAGE ON SCHEMA api TO service_role';
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'edge_label_renderer_role') THEN
    EXECUTE 'GRANT USAGE ON SCHEMA api TO edge_label_renderer_role';
  END IF;
  FOR r IN
    SELECT t.tablename
    FROM public.security_rls_user_facing t
    WHERE to_regclass(format('api.%I', t.tablename)) IS NULL
    ORDER BY t.tablename
  LOOP
    IF v_has_exclusions AND EXISTS (
      SELECT 1
      FROM public.api_contract_view_exclusions x
      WHERE x.schema_name = 'api'
        AND x.view_name = r.tablename
    ) THEN
      CONTINUE;
    END IF;
    EXECUTE format(
      'CREATE OR REPLACE VIEW api.%I WITH (security_invoker = true) AS SELECT * FROM public.%I',
      r.tablename, r.tablename
    );
    EXECUTE format('REVOKE ALL ON api.%I FROM PUBLIC, anon', r.tablename);
    v_public_ref := format('public.%I', r.tablename);
    IF has_table_privilege('authenticated', v_public_ref, 'select') THEN
      EXECUTE format('GRANT SELECT ON api.%I TO authenticated', r.tablename);
    END IF;
    IF has_table_privilege('authenticated', v_public_ref, 'insert') THEN
      EXECUTE format('GRANT INSERT ON api.%I TO authenticated', r.tablename);
    END IF;
    IF has_table_privilege('authenticated', v_public_ref, 'update') THEN
      EXECUTE format('GRANT UPDATE ON api.%I TO authenticated', r.tablename);
    END IF;
    IF has_table_privilege('authenticated', v_public_ref, 'delete') THEN
      EXECUTE format('GRANT DELETE ON api.%I TO authenticated', r.tablename);
    END IF;
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON api.%I TO service_role', r.tablename);
  END LOOP;
END;
$function$;
REVOKE ALL ON FUNCTION public.refresh_api_contract_views_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.refresh_api_contract_views_v1() TO service_role;

CREATE TEMP TABLE api_contract_view_repair_oids (
  view_name text PRIMARY KEY,
  old_oid oid NOT NULL
) ON COMMIT DROP;
INSERT INTO api_contract_view_repair_oids(view_name, old_oid)
SELECT view_name, to_regclass(view_name)::oid
FROM unnest(ARRAY[
  'api.notification_reads',
  'api.notification_read_all',
  'api.webhook_sources',
  'api.automation_asset_install_bindings',
  'api.automation_asset_install_variables',
  'api.automation_asset_installs',
  'api.automation_asset_listing_versions',
  'api.automation_asset_listings',
  'api.automation_asset_reviews',
  'api.basket_items',
  'api.basket_transitions',
  'api.baskets',
  'api.cod_reconciliation',
  'api.dispatch_exception_review_backlog_v',
  'api.dispatch_exception_review_sla_breaches_v',
  'api.driver_self_kyc',
  'api.geocodes',
  'api.intake_auth_rejections',
  'api.inventory_balances_v1',
  'api.label_design_drafts',
  'api.logistics_migration_items',
  'api.logistics_migration_profiles',
  'api.logistics_migration_requests',
  'api.logistics_migration_sources',
  'api.mapping_configs',
  'api.marketplace_awards',
  'api.marketplace_contracts',
  'api.marketplace_requests',
  'api.marketplace_work_packages',
  'api.metrics_webhook_events',
  'api.mis_sort_exceptions',
  'api.operation_templates',
  'api.ops_alerts',
  'api.pickup_failures',
  'api.pickup_requests',
  'api.pickup_waves',
  'api.planning_os_execution_cards',
  'api.planning_os_project_items',
  'api.return_to_branch_shipments_v1',
  'api.route_plans',
  'api.route_runs',
  'api.route_stops',
  'api.service_branch_directory',
  'api.service_branch_zone_directory',
  'api.service_level_directory',
  'api.service_offering_directory',
  'api.settings',
  'api.shipment_actions',
  'api.support_case_events',
  'api.support_cases',
  'api.support_messages',
  'api.support_user_roster_policy',
  'api.tasks_controls_v1',
  'api.user_devices',
  'api.vehicle_documents',
  'api.wave_catalog',
  'api.workflow_binding_dispatches',
  'api.workflow_binding_registry',
  'api.workflow_binding_stage_registry',
  'api.workflow_business_action_inventory_v1',
  'api.workflow_template_revisions',
  'api.workflow_template_steps',
  'api.workflow_templates',
  'api.zone_districts',
  'api.zone_override_requests',
  'api.zones',
  'public.v_route_run_directory',
  'public.console_route_run_directory_read_v1'
]) AS names(view_name)
WHERE to_regclass(view_name) IS NOT NULL;

DO $$
DECLARE
  v_name text;
BEGIN
  FOREACH v_name IN ARRAY ARRAY[
    'cod_reconciliation', 'marketplace_awards', 'marketplace_contracts',
    'marketplace_requests', 'marketplace_work_packages', 'support_case_events',
    'support_cases', 'support_messages', 'geocodes', 'webhook_sources'
  ] LOOP
    EXECUTE format('DROP VIEW IF EXISTS api.%I', v_name);
  END LOOP;
END;
$$;
CREATE OR REPLACE VIEW api.notification_reads WITH (security_invoker = true) AS
SELECT * FROM public.notification_reads;
CREATE OR REPLACE VIEW api.notification_read_all WITH (security_invoker = true) AS
SELECT * FROM public.notification_read_all;
REVOKE ALL ON api.notification_reads, api.notification_read_all FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON api.notification_reads, api.notification_read_all TO authenticated;
GRANT SELECT, INSERT, UPDATE ON api.notification_reads, api.notification_read_all TO service_role;
CREATE OR REPLACE VIEW api.webhook_sources WITH (security_invoker = true) AS SELECT id, organization_id, source_identifier, name, provider_type, auth_token, mapping_config_id, rate_limit_per_hour, enabled, created_at, updated_at, auth_token_hash, sender_id, managed_by, managed_metadata FROM public.webhook_sources;
REVOKE ALL ON api.webhook_sources FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.webhook_sources TO authenticated, service_role;
CREATE OR REPLACE VIEW api.automation_asset_install_bindings WITH (security_invoker=TRUE) AS SELECT * FROM public.automation_asset_install_bindings;
REVOKE ALL ON api.automation_asset_install_bindings FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.automation_asset_install_bindings TO authenticated, service_role;
CREATE OR REPLACE VIEW api.automation_asset_install_variables WITH (security_invoker=TRUE) AS SELECT * FROM public.automation_asset_install_variables;
REVOKE ALL ON api.automation_asset_install_variables FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.automation_asset_install_variables TO authenticated, service_role;
CREATE OR REPLACE VIEW api.automation_asset_installs WITH (security_invoker=TRUE) AS SELECT * FROM public.automation_asset_installs_read_v1;
REVOKE ALL ON api.automation_asset_installs FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.automation_asset_installs TO authenticated, service_role;
CREATE OR REPLACE VIEW api.automation_asset_listing_versions WITH (security_invoker=TRUE) AS SELECT * FROM public.automation_asset_listing_versions;
REVOKE ALL ON api.automation_asset_listing_versions FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.automation_asset_listing_versions TO authenticated, service_role;
CREATE OR REPLACE VIEW api.automation_asset_listings WITH (security_invoker=TRUE) AS SELECT * FROM public.automation_asset_listings;
REVOKE ALL ON api.automation_asset_listings FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.automation_asset_listings TO authenticated, service_role;
CREATE OR REPLACE VIEW api.automation_asset_reviews WITH (security_invoker=TRUE) AS SELECT * FROM public.automation_asset_reviews;
REVOKE ALL ON api.automation_asset_reviews FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.automation_asset_reviews TO authenticated, service_role;
CREATE OR REPLACE VIEW api.basket_items
WITH (security_invoker = true) AS
SELECT * FROM public.basket_items;
REVOKE ALL ON api.basket_items FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.basket_items TO authenticated, service_role;
CREATE OR REPLACE VIEW api.basket_transitions
WITH (security_invoker = true) AS
SELECT * FROM public.basket_transitions;
REVOKE ALL ON api.basket_transitions FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.basket_transitions TO authenticated, service_role;
CREATE OR REPLACE VIEW api.baskets
WITH (security_invoker = true) AS
SELECT * FROM public.baskets;
REVOKE ALL ON api.baskets FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.baskets TO authenticated, service_role;
CREATE OR REPLACE VIEW api.cod_reconciliation WITH (security_invoker = true) AS
 SELECT id,
    organization_id,
    client_id,
    sender_id,
    COALESCE(NULLIF(btrim(client_reference_number), ''::text), NULLIF(btrim(tracking_number), ''::text), id::text) AS order_reference,
    tracking_number,
    cod_amount AS original_cod_amount,
    cod_currency AS original_cod_currency,
    COALESCE(jsonb_typeof(metadata -> 'delivery_completion'::text) = 'object'::text AND (metadata -> 'delivery_completion'::text) ? 'payment_collection'::text, false) AS payment_collection_present,
    metadata #> '{delivery_completion,payment_collection}'::text[] AS payment_collection,
    created_at
   FROM public.shipments s
  WHERE (cod_amount > 0::numeric OR jsonb_typeof(metadata -> 'delivery_completion'::text) = 'object'::text AND (metadata -> 'delivery_completion'::text) ? 'payment_collection'::text) AND (( SELECT public.request_role_is_service_v1()) OR ( SELECT public.user_has_resource_capability_v1('shipments'::text, 'read'::text)) AND (( SELECT public.is_platform_user()) OR ( SELECT public.current_user_scope_type()) = 'tenant'::text AND organization_id = ( SELECT public.current_user_org_id()) OR ( SELECT public.current_user_scope_type()) = 'client'::text AND client_id = ( SELECT public.current_user_client_id()) OR ( SELECT public.current_user_scope_type()) = 'sender'::text AND sender_id = ( SELECT public.current_user_sender_id())));
REVOKE ALL ON api.cod_reconciliation FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.cod_reconciliation TO authenticated, service_role;
CREATE OR REPLACE VIEW api.dispatch_exception_review_backlog_v
WITH (security_invoker = true) AS
SELECT *
FROM public.dispatch_exception_review_backlog_v;
REVOKE ALL ON api.dispatch_exception_review_backlog_v FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.dispatch_exception_review_backlog_v TO authenticated, service_role;
CREATE OR REPLACE VIEW api.dispatch_exception_review_sla_breaches_v
WITH (security_invoker = true) AS
SELECT *
FROM public.dispatch_exception_review_sla_breaches_v;
REVOKE ALL ON api.dispatch_exception_review_sla_breaches_v FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.dispatch_exception_review_sla_breaches_v TO authenticated, service_role;
CREATE OR REPLACE VIEW api.driver_self_kyc WITH (security_invoker=TRUE) AS SELECT * FROM public.driver_self_kyc;
REVOKE ALL ON api.driver_self_kyc FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.driver_self_kyc TO authenticated, service_role;
CREATE OR REPLACE VIEW api.geocodes
WITH (security_invoker = true) AS
SELECT
  g.id,
  g.organization_id,
  g.client_id,
  g.address_id,
  g.provider_name,
  CASE
    WHEN g.coordinates IS NULL THEN NULL
    ELSE ST_Y(g.coordinates::geometry)::DOUBLE PRECISION
  END AS latitude,
  CASE
    WHEN g.coordinates IS NULL THEN NULL
    ELSE ST_X(g.coordinates::geometry)::DOUBLE PRECISION
  END AS longitude,
  CASE
    WHEN g.coordinates IS NULL THEN NULL
    ELSE ST_Y(g.coordinates::geometry)::DOUBLE PRECISION
  END AS lat,
  CASE
    WHEN g.coordinates IS NULL THEN NULL
    ELSE ST_X(g.coordinates::geometry)::DOUBLE PRECISION
  END AS lng,
  g.confidence_score,
  g.accuracy_type,
  g.formatted_address,
  g.metadata,
  g.is_primary,
  g.geocoded_at,
  g.expires_at,
  g.created_at,
  g.updated_at,
  (
    CASE
      WHEN g.expires_at IS NULL OR g.expires_at > now() THEN 1000000000000000::NUMERIC
      ELSE 0::NUMERIC
    END
    + CASE WHEN g.is_primary IS TRUE THEN 1000000000000::NUMERIC ELSE 0::NUMERIC END
    + COALESCE(g.confidence_score, 0)::NUMERIC * 1000000000::NUMERIC
    + COALESCE(EXTRACT(EPOCH FROM g.geocoded_at), 0)::NUMERIC
  ) AS map_rank
FROM public.geocodes g;
REVOKE ALL ON api.geocodes FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.geocodes TO authenticated, service_role;
CREATE OR REPLACE VIEW api.intake_auth_rejections
WITH (security_invoker = TRUE)
AS SELECT * FROM public.intake_auth_rejections;
REVOKE ALL ON api.intake_auth_rejections FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.intake_auth_rejections TO authenticated, service_role;
CREATE OR REPLACE VIEW api.inventory_balances_v1
WITH (security_invoker = true)
AS
SELECT * FROM public.inventory_balances_v1;
REVOKE ALL ON api.inventory_balances_v1 FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.inventory_balances_v1 TO authenticated, service_role;
CREATE OR REPLACE VIEW api.label_design_drafts
WITH (security_invoker = true)
AS
SELECT *
FROM public.label_design_drafts;
REVOKE ALL ON api.label_design_drafts FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.label_design_drafts TO authenticated, service_role;
CREATE OR REPLACE VIEW api.logistics_migration_items WITH (security_invoker = true) AS
SELECT * FROM public.logistics_migration_items;
REVOKE ALL ON api.logistics_migration_items FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.logistics_migration_items TO authenticated, service_role;
CREATE OR REPLACE VIEW api.logistics_migration_profiles WITH (security_invoker = true) AS
SELECT * FROM public.logistics_migration_profiles;
REVOKE ALL ON api.logistics_migration_profiles FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.logistics_migration_profiles TO authenticated, service_role;
CREATE OR REPLACE VIEW api.logistics_migration_requests WITH (security_invoker = true) AS
SELECT * FROM public.logistics_migration_requests;
REVOKE ALL ON api.logistics_migration_requests FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.logistics_migration_requests TO authenticated, service_role;
CREATE OR REPLACE VIEW api.logistics_migration_sources WITH (security_invoker = true) AS
SELECT * FROM public.logistics_migration_sources;
REVOKE ALL ON api.logistics_migration_sources FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.logistics_migration_sources TO authenticated, service_role;
CREATE OR REPLACE VIEW api.mapping_configs
WITH (security_invoker = true) AS
SELECT * FROM public.mapping_configs;
REVOKE ALL ON api.mapping_configs FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.mapping_configs TO service_role;
CREATE OR REPLACE VIEW api.marketplace_awards WITH (security_invoker = true) AS
SELECT
  id,
  created_at,
  updated_at,
  request_id,
  offer_id,
  requester_organization_id,
  supplier_organization_id,
  supplier_participant_profile_id,
  status,
  awarded_by_user_id,
  award_reason,
  award_terms,
  accepted_at,
  rejected_at,
  expires_at,
  metadata,
  award_version
FROM public.marketplace_awards;
REVOKE ALL ON api.marketplace_awards FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.marketplace_awards TO authenticated, service_role;
CREATE OR REPLACE VIEW api.marketplace_contracts WITH (security_invoker = true) AS
SELECT
  id,
  created_at,
  updated_at,
  award_id,
  request_id,
  requester_organization_id,
  supplier_organization_id,
  supplier_participant_profile_id,
  status,
  ownership_mode_key,
  settlement_mode_key,
  terms,
  metadata,
  activated_at,
  completed_at,
  cancelled_at,
  pending_change,
  settlement_reversed_at
FROM public.marketplace_contracts;
REVOKE ALL ON api.marketplace_contracts FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.marketplace_contracts TO authenticated, service_role;
CREATE OR REPLACE VIEW api.marketplace_requests WITH (security_invoker = true) AS
SELECT
  id,
  created_at,
  updated_at,
  requester_organization_id,
  request_kind_key,
  status,
  release_state,
  title,
  summary,
  request_details,
  public.marketplace_visible_private_pool_v1(requester_organization_id, private_pool) AS private_pool,
  visibility_mode_key,
  pricing_mode_key,
  negotiation_mode_key,
  ownership_mode_key,
  settlement_mode_key,
  tracking_display_mode_key,
  materializer_key,
  published_at,
  expires_at,
  closed_at,
  CASE WHEN readable.own THEN awarded_offer_id END AS awarded_offer_id,
  CASE WHEN readable.own THEN metadata ELSE '{}'::jsonb END AS metadata,
  CASE WHEN readable.own THEN decision_metadata ELSE '{}'::jsonb END AS decision_metadata
FROM public.marketplace_requests
CROSS JOIN LATERAL (
  SELECT public.marketplace_org_match_v1(requester_organization_id) OR public.request_role_is_service_v1() AS own
) AS readable;
REVOKE ALL ON api.marketplace_requests FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.marketplace_requests TO authenticated, service_role;
CREATE OR REPLACE VIEW api.marketplace_work_packages WITH (security_invoker = true) AS
SELECT
  id,
  created_at,
  updated_at,
  contract_id,
  award_id,
  request_id,
  requester_organization_id,
  supplier_organization_id,
  supplier_participant_profile_id,
  materializer_key,
  status,
  materialization_state,
  summary,
  execution_ref,
  metadata,
  materialized_at,
  completed_at,
  cancelled_at,
  settlement_reversed_at
FROM public.marketplace_work_packages;
REVOKE ALL ON api.marketplace_work_packages FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.marketplace_work_packages TO authenticated, service_role;
CREATE OR REPLACE VIEW api.metrics_webhook_events
WITH (security_invoker = true)
AS
SELECT *
FROM public.metrics_webhook_events;
REVOKE ALL ON api.metrics_webhook_events FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.metrics_webhook_events TO authenticated, service_role;
CREATE OR REPLACE VIEW api.mis_sort_exceptions
WITH (security_invoker = true) AS
SELECT * FROM public.mis_sort_exceptions;
REVOKE ALL ON api.mis_sort_exceptions FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.mis_sort_exceptions TO authenticated, service_role;
CREATE OR REPLACE VIEW api.operation_templates
WITH (security_invoker = true) AS
SELECT
  id,
  provider_id,
  operation_name,
  method,
  url_template,
  headers_template,
  body_template,
  request_mappings,
  mapping_config_id,
  timeout_seconds
FROM public.operation_templates;
REVOKE ALL ON api.operation_templates FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.operation_templates TO service_role;
CREATE OR REPLACE VIEW api.ops_alerts
WITH (security_invoker = true) AS
SELECT *
FROM public.ops_alerts;
REVOKE ALL ON api.ops_alerts FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.ops_alerts TO authenticated, service_role;
CREATE OR REPLACE VIEW api.pickup_failures
WITH (security_invoker = true) AS
SELECT *
FROM public.pickup_failures;
REVOKE ALL ON api.pickup_failures FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.pickup_failures TO authenticated, service_role;
CREATE OR REPLACE VIEW api.pickup_requests
WITH (security_invoker = true) AS
SELECT *
FROM public.pickup_requests;
REVOKE ALL ON api.pickup_requests FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.pickup_requests TO authenticated, service_role;
CREATE OR REPLACE VIEW api.pickup_waves
WITH (security_invoker = true) AS
SELECT *
FROM public.pickup_waves;
REVOKE ALL ON api.pickup_waves FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.pickup_waves TO authenticated, service_role;
CREATE OR REPLACE VIEW api.planning_os_execution_cards
WITH (security_invoker = true) AS
SELECT *
FROM public.planning_os_execution_cards;
REVOKE ALL ON api.planning_os_execution_cards FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.planning_os_execution_cards TO authenticated, service_role;
CREATE OR REPLACE VIEW api.planning_os_project_items
WITH (security_invoker = true) AS
SELECT *
FROM public.planning_os_project_items;
REVOKE ALL ON api.planning_os_project_items FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.planning_os_project_items TO authenticated, service_role;
CREATE OR REPLACE VIEW api.return_to_branch_shipments_v1
WITH (security_invoker = true) AS
SELECT q.*, public.fieldops_hub_pickup_intake_issue_v1(q.shipment_id, q.client_id, q.branch_id) AS hub_pickup_intake_issue
FROM public.return_to_branch_shipments_v1 q;
REVOKE ALL ON api.return_to_branch_shipments_v1 FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.return_to_branch_shipments_v1 TO authenticated, service_role;
CREATE OR REPLACE VIEW api.route_plans
WITH (security_invoker = true) AS
SELECT *
FROM public.route_plans;
REVOKE ALL ON api.route_plans FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.route_plans TO authenticated, service_role;
CREATE OR REPLACE VIEW api.route_runs
WITH (security_invoker = true) AS
SELECT
  rr.id,
  rr.organization_id,
  rr.branch_id,
  rr.driver_user_id,
  rr.vehicle_id,
  rr.status,
  rr.planned_date,
  rr.planned_start_at,
  rr.planned_end_at,
  rr.started_at,
  rr.ended_at,
  rr.metadata,
  rr.created_at,
  rr.updated_at,
  rr.idempotency_key,
  rr.idempotency_hash,
  rr.route_plan_id,
  COALESCE(
    public.ui_route_run_assignment_projection_v1(rr.id),
    COALESCE(rr.route_assignment, '{}'::jsonb)
  ) AS route_assignment,
  public.ui_route_run_execution_manifest_v1(rr.id) AS route_execution_manifest
FROM public.route_runs_visible_v1 rr;
REVOKE ALL ON api.route_runs FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.route_runs TO authenticated, service_role;
CREATE OR REPLACE VIEW api.route_stops
WITH (security_invoker = true) AS
SELECT *
FROM public.route_stops_visible_v1;
REVOKE ALL ON api.route_stops FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.route_stops TO authenticated;
CREATE OR REPLACE VIEW api.service_branch_directory WITH (security_invoker = true) AS
 SELECT id,
    organization_id,
    code,
    name,
    is_active
   FROM public.branches branch
  WHERE ( SELECT public.request_role_is_service_v1()) OR ( SELECT public.is_platform_user()) OR organization_id = ( SELECT public.current_user_org_id());
REVOKE ALL ON api.service_branch_directory FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.service_branch_directory TO authenticated, service_role;
CREATE OR REPLACE VIEW api.service_branch_zone_directory WITH (security_invoker = true) AS
 SELECT zone.id,
    zone.organization_id,
    zone.name,
    coverage.branch_id
   FROM public.zones zone
     CROSS JOIN LATERAL ( SELECT public.resolve_branch_id_for_zone_at(zone.id, public.workflow_now()) AS branch_id) coverage
     JOIN public.branches branch ON branch.id = coverage.branch_id AND branch.organization_id = zone.organization_id AND branch.is_active IS TRUE
  WHERE zone.is_active IS TRUE AND (( SELECT public.request_role_is_service_v1()) OR ( SELECT public.is_platform_user()) OR zone.organization_id = ( SELECT public.current_user_org_id()));
REVOKE ALL ON api.service_branch_zone_directory FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.service_branch_zone_directory TO authenticated, service_role;
CREATE OR REPLACE VIEW api.service_level_directory WITH (security_invoker = true) AS
 SELECT id,
    organization_id,
    key,
    name,
    description,
    is_active,
    metadata,
    created_at,
    updated_at,
    offering_count,
    available_offering_count
   FROM public.service_level_directory directory
  WHERE ( SELECT public.request_role_is_service_v1()) OR ( SELECT public.is_platform_user()) OR organization_id = ( SELECT public.current_user_org_id());
REVOKE ALL ON api.service_level_directory FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.service_level_directory TO authenticated, service_role;
CREATE OR REPLACE VIEW api.service_offering_directory WITH (security_invoker = true) AS
 SELECT id,
    organization_id,
    service_level_id,
    service_level_key,
    service_level_name,
    branch_id,
    branch_name,
    zone_id,
    zone_name,
    effective_from,
    effective_to,
    priority,
    is_active,
    metadata,
    display_name,
    is_available,
    created_at,
    updated_at
   FROM public.service_offering_directory directory
  WHERE ( SELECT public.request_role_is_service_v1()) OR ( SELECT public.is_platform_user()) OR organization_id = ( SELECT public.current_user_org_id());
REVOKE ALL ON api.service_offering_directory FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.service_offering_directory TO authenticated, service_role;
CREATE OR REPLACE VIEW api.settings
WITH (security_invoker = true) AS
SELECT
  scope_type,
  scope_id,
  category,
  cached_value,
  last_updated
FROM public.settings;
REVOKE ALL ON api.settings FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.settings TO service_role;
CREATE OR REPLACE VIEW api.shipment_actions
WITH (security_invoker = true) AS
SELECT *
FROM public.shipment_actions;
REVOKE ALL ON api.shipment_actions FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.shipment_actions TO authenticated, service_role;
CREATE OR REPLACE VIEW api.support_case_events WITH (security_invoker = true) AS
 SELECT id,
    support_case_id,
    organization_id,
    event_type,
    from_status,
    to_status,
    actor_user_id,
    actor_system,
    payload,
    idempotency_key,
    case_version,
    decision_log_id,
    settings_resolution_id,
    created_at
   FROM public.support_case_events_read_v1;
REVOKE ALL ON api.support_case_events FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.support_case_events TO authenticated, service_role;
CREATE OR REPLACE VIEW api.support_cases WITH (security_invoker = true) AS
 SELECT id,
    organization_id,
    client_id,
    sender_id,
    resource_type,
    resource_id,
    status,
    status_reason,
    priority,
    assigned_to,
    assigned_at,
    sla_minutes,
    sla_due_at,
    opened_at,
    resolved_at,
    closed_at,
    idempotency_key,
    version,
    metadata,
    created_at,
    updated_at,
    request_source,
    request_type_key,
    request_outcome,
    requester_channel,
    tracking_number,
    shipment_status_snapshot,
    change_summary,
    changed_fields,
    subject,
    channel,
    tags
   FROM public.support_cases_read_v1;
REVOKE ALL ON api.support_cases FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.support_cases TO authenticated, service_role;
CREATE OR REPLACE VIEW api.support_messages WITH (security_invoker = true) AS
 SELECT id,
    support_case_id,
    organization_id,
    direction,
    channel,
    actor_user_id,
    actor_system,
    body,
    artifact_id,
    metadata,
    created_at
   FROM public.support_messages_read_v1;
REVOKE ALL ON api.support_messages FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.support_messages TO authenticated, service_role;
CREATE OR REPLACE VIEW api.support_user_roster_policy
WITH (security_invoker = true) AS
SELECT *
FROM public.support_user_roster_policy;
REVOKE ALL ON api.support_user_roster_policy FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.support_user_roster_policy TO authenticated, service_role;
CREATE OR REPLACE VIEW api.tasks_controls_v1 WITH (security_invoker = true) AS
 WITH task_projection AS (
         SELECT t.id,
            t.organization_id,
            t.client_id,
            t.sender_id,
            t.task_type_id,
            t.resource_type,
            t.resource_id,
            t.status,
            t.status_reason,
            t.priority,
            t.queue_key,
            t.assigned_to,
            t.assigned_at,
            t.sla_minutes,
            t.sla_due_at,
            t.started_at,
            t.completed_at,
            t.canceled_at,
            t.workflow_run_id,
            t.idempotency_key,
            t.version,
            t.metadata,
            t.created_at,
            t.updated_at,
            t.task_type_key,
            t.sla_breached_at,
                CASE
                    WHEN t.resource_type = 'route_stop'::text AND stop_rr.id IS NOT NULL THEN rs.planned_window_start_at
                    WHEN t.resource_type = 'route_run'::text AND direct_rr.id IS NOT NULL THEN direct_rr.planned_start_at
                    ELSE NULL::timestamp with time zone
                END AS planned_at,
            COALESCE(NULLIF(t.metadata ->> 'area'::text, ''::text), NULLIF(t.metadata #>> '{address,district}'::text[], ''::text), NULLIF(t.metadata #>> '{address,city}'::text[], ''::text), NULLIF(t.metadata ->> 'city'::text, ''::text), ''::text) AS area,
            COALESCE(NULLIF(t.metadata ->> 'reference'::text, ''::text), NULLIF(t.metadata #>> '{customer,reference}'::text[], ''::text), t.id::text) AS sort_code
           FROM public.tasks t
             LEFT JOIN public.route_stops rs ON t.resource_type = 'route_stop'::text AND t.resource_id = rs.id AND t.organization_id = rs.organization_id AND (t.client_id IS NULL OR t.client_id = rs.client_id)
             LEFT JOIN public.route_runs stop_rr ON t.resource_type = 'route_stop'::text AND stop_rr.id = rs.route_run_id AND stop_rr.organization_id = rs.organization_id AND public.route_run_actor_can_read_v1(stop_rr.organization_id, stop_rr.id, stop_rr.driver_user_id)
             LEFT JOIN public.route_runs direct_rr ON t.resource_type = 'route_run'::text AND t.resource_id = direct_rr.id AND t.organization_id = direct_rr.organization_id AND public.route_run_actor_can_read_v1(direct_rr.organization_id, direct_rr.id, direct_rr.driver_user_id)
          WHERE ( SELECT auth.role()) = 'service_role'::text OR ( SELECT public.user_has_capability_v1('tasks.read'::text, public.current_user_scope_type(), public.current_user_scope_id())) AND (( SELECT public.is_platform_user()) OR ( SELECT public.current_user_scope_type()) = 'tenant'::text AND t.organization_id = ( SELECT public.current_user_org_id()) OR ( SELECT public.current_user_scope_type()) = 'client'::text AND t.client_id = ( SELECT public.current_user_client_id()) OR ( SELECT public.current_user_scope_type()) = 'sender'::text AND t.sender_id = ( SELECT public.current_user_sender_id()))
        ), classified AS (
         SELECT task_projection.id,
            task_projection.organization_id,
            task_projection.client_id,
            task_projection.sender_id,
            task_projection.task_type_id,
            task_projection.resource_type,
            task_projection.resource_id,
            task_projection.status,
            task_projection.status_reason,
            task_projection.priority,
            task_projection.queue_key,
            task_projection.assigned_to,
            task_projection.assigned_at,
            task_projection.sla_minutes,
            task_projection.sla_due_at,
            task_projection.started_at,
            task_projection.completed_at,
            task_projection.canceled_at,
            task_projection.workflow_run_id,
            task_projection.idempotency_key,
            task_projection.version,
            task_projection.metadata,
            task_projection.created_at,
            task_projection.updated_at,
            task_projection.task_type_key,
            task_projection.sla_breached_at,
            task_projection.planned_at,
            task_projection.area,
            task_projection.sort_code,
                CASE
                    WHEN task_projection.planned_at IS NULL THEN 'later'::text
                    WHEN task_projection.planned_at <= (statement_timestamp() + '01:00:00'::interval) THEN 'now'::text
                    WHEN task_projection.planned_at::date = CURRENT_DATE THEN 'today'::text
                    ELSE 'later'::text
                END AS urgency
           FROM task_projection
        )
 SELECT classified.id,
    classified.organization_id,
    classified.client_id,
    classified.sender_id,
    classified.task_type_id,
    classified.resource_type,
    classified.resource_id,
    classified.status,
    classified.status_reason,
    classified.priority,
    classified.queue_key,
    classified.assigned_to,
    classified.assigned_at,
    classified.sla_minutes,
    classified.sla_due_at,
    classified.started_at,
    classified.completed_at,
    classified.canceled_at,
    classified.workflow_run_id,
    classified.idempotency_key,
    classified.version,
    classified.metadata,
    classified.created_at,
    classified.updated_at,
    classified.task_type_key,
    classified.sla_breached_at,
    classified.planned_at,
    classified.area,
    classified.sort_code,
    classified.urgency,
        CASE classified.urgency
            WHEN 'now'::text THEN 0
            WHEN 'today'::text THEN 1
            ELSE 2
        END AS urgency_order,
    jsonb_build_array(
        CASE classified.urgency
            WHEN 'now'::text THEN 0
            WHEN 'today'::text THEN 1
            ELSE 2
        END, - classified.priority::numeric,
        CASE
            WHEN classified.planned_at IS NULL THEN 1
            ELSE 0
        END, COALESCE(EXTRACT(epoch FROM classified.planned_at), 0::numeric), classified.sort_code, classified.id::text) AS smart_order,
    jsonb_build_array(- classified.priority::numeric, classified.sort_code, classified.id::text) AS sort_priority,
    jsonb_build_array(
        CASE
            WHEN classified.planned_at IS NULL THEN 1
            ELSE 0
        END, COALESCE(EXTRACT(epoch FROM classified.planned_at), 0::numeric), classified.sort_code, classified.id::text) AS sort_eta,
    jsonb_build_array(classified.area, classified.sort_code, classified.id::text) AS sort_area,
        CASE
            WHEN classified.urgency = 'now'::text THEN 1
            ELSE 0
        END AS urgency_now,
        CASE
            WHEN classified.urgency = 'today'::text THEN 1
            ELSE 0
        END AS urgency_today,
        CASE
            WHEN classified.urgency = 'later'::text THEN 1
            ELSE 0
        END AS urgency_later,
    NULLIF(btrim(COALESCE(classified.metadata ->> 'reference'::text, classified.metadata #>> '{customer,reference}'::text[], ''::text)), ''::text) AS reference,
        CASE
            WHEN classified.resource_type = 'route_stop'::text AND exposed_rr.id IS NOT NULL THEN exposed_rs.stop_kind
            ELSE NULL::text
        END AS stop_kind,
        CASE
            WHEN classified.task_type_key = 'dispatch_exception_review'::text OR (classified.metadata ->> 'source'::text) = 'console_manual'::text THEN NULLIF(btrim(classified.metadata ->> 'subject'::text), ''::text)
            ELSE NULL::text
        END AS subject,
        CASE
            WHEN classified.task_type_key = 'dispatch_exception_review'::text THEN NULLIF(btrim(classified.metadata ->> 'dispatch_exception_reason'::text), ''::text)
            ELSE NULL::text
        END AS dispatch_exception_reason,
        CASE
            WHEN classified.task_type_key = 'dispatch_exception_review'::text AND jsonb_typeof(classified.metadata -> 'allowed_ndr_actions'::text) = 'array'::text THEN classified.metadata -> 'allowed_ndr_actions'::text
            WHEN (classified.metadata ->> 'source'::text) = 'console_manual'::text AND jsonb_typeof(classified.metadata -> 'allowed_actions'::text) = 'array'::text THEN classified.metadata -> 'allowed_actions'::text
            ELSE NULL::jsonb
        END AS allowed_actions,
        CASE
            WHEN classified.task_type_key = 'dispatch_exception_review'::text AND jsonb_typeof(classified.metadata -> 'evidence_required'::text) = 'boolean'::text THEN (classified.metadata ->> 'evidence_required'::text)::boolean
            ELSE NULL::boolean
        END AS evidence_required,
        CASE
            WHEN (classified.metadata ->> 'source'::text) = 'console_manual'::text THEN NULLIF(btrim(classified.metadata ->> 'description'::text), ''::text)
            ELSE NULL::text
        END AS description
   FROM classified
     LEFT JOIN public.route_stops exposed_rs ON classified.resource_type = 'route_stop'::text AND classified.resource_id = exposed_rs.id AND classified.organization_id = exposed_rs.organization_id AND (classified.client_id IS NULL OR classified.client_id = exposed_rs.client_id)
     LEFT JOIN public.route_runs exposed_rr ON classified.resource_type = 'route_stop'::text AND exposed_rr.id = exposed_rs.route_run_id AND exposed_rr.organization_id = exposed_rs.organization_id AND public.route_run_actor_can_read_v1(exposed_rr.organization_id, exposed_rr.id, exposed_rr.driver_user_id);
REVOKE ALL ON api.tasks_controls_v1 FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.tasks_controls_v1 TO authenticated, service_role;
CREATE OR REPLACE VIEW api.user_devices
WITH (security_invoker = true) AS
SELECT *
FROM public.user_devices;
REVOKE ALL ON api.user_devices FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.user_devices TO authenticated, service_role;
CREATE OR REPLACE VIEW api.vehicle_documents
WITH (security_invoker = true) AS
SELECT *
FROM public.vehicle_documents;
REVOKE ALL ON api.vehicle_documents FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.vehicle_documents TO authenticated, service_role;
CREATE OR REPLACE VIEW api.wave_catalog
WITH (security_invoker = true) AS
SELECT *
FROM public.wave_catalog;
REVOKE ALL ON api.wave_catalog FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.wave_catalog TO authenticated, service_role;
CREATE OR REPLACE VIEW api.workflow_binding_dispatches
WITH (security_invoker = true)
AS
SELECT * FROM public.workflow_binding_dispatches;
REVOKE ALL ON api.workflow_binding_dispatches FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.workflow_binding_dispatches TO authenticated, service_role;
CREATE OR REPLACE VIEW api.workflow_binding_registry
WITH (security_invoker = true)
AS
SELECT * FROM public.workflow_binding_registry;
REVOKE ALL ON api.workflow_binding_registry FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.workflow_binding_registry TO authenticated, service_role;
CREATE OR REPLACE VIEW api.workflow_binding_stage_registry
WITH (security_invoker = true)
AS
SELECT * FROM public.workflow_binding_stage_registry;
REVOKE ALL ON api.workflow_binding_stage_registry FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.workflow_binding_stage_registry TO authenticated, service_role;
CREATE OR REPLACE VIEW api.workflow_business_action_inventory_v1
WITH (security_invoker = true)
AS
SELECT *
FROM public.workflow_business_action_inventory_v1;
REVOKE ALL ON api.workflow_business_action_inventory_v1 FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.workflow_business_action_inventory_v1 TO authenticated, service_role;
CREATE OR REPLACE VIEW api.workflow_template_revisions WITH (security_invoker=TRUE) AS SELECT * FROM public.workflow_template_revisions;
REVOKE ALL ON api.workflow_template_revisions FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.workflow_template_revisions TO authenticated, service_role;
CREATE OR REPLACE VIEW api.workflow_template_steps
WITH (security_invoker = TRUE)
AS SELECT * FROM public.workflow_template_steps;
REVOKE ALL ON api.workflow_template_steps FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.workflow_template_steps TO authenticated, service_role;
CREATE OR REPLACE VIEW api.workflow_templates
WITH (security_invoker = TRUE)
AS SELECT * FROM public.workflow_templates;
REVOKE ALL ON api.workflow_templates FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.workflow_templates TO authenticated, service_role;
CREATE OR REPLACE VIEW api.zone_districts
WITH (security_invoker = true) AS
SELECT * FROM public.zone_districts;
REVOKE ALL ON api.zone_districts FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.zone_districts TO authenticated, service_role;
CREATE OR REPLACE VIEW api.zone_override_requests
WITH (security_invoker = true)
AS
SELECT * FROM public.zone_override_requests;
REVOKE ALL ON api.zone_override_requests FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.zone_override_requests TO authenticated, service_role;
CREATE OR REPLACE VIEW api.zones
WITH (security_invoker = true) AS
SELECT * FROM public.zones;
REVOKE ALL ON api.zones FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.zones TO authenticated, service_role;
CREATE OR REPLACE VIEW public.v_route_run_directory WITH (security_invoker = true) AS SELECT rr.id, rr.organization_id, rr.branch_id, rr.driver_user_id, rr.vehicle_id, rr.status, rr.planned_date, rr.planned_start_at, rr.planned_end_at, rr.started_at, rr.ended_at, rr.metadata, rr.created_at, rr.updated_at, 'RUN-'::text || upper(substr(replace(rr.id::text, '-'::text, ''::text), 1, 6)) AS run_display_id, CASE WHEN b.id IS NULL THEN NULL::text WHEN NULLIF(b.code, ''::text) IS NOT NULL AND NULLIF(b.name, ''::text) IS NOT NULL THEN (b.code || ' · '::text) || b.name ELSE COALESCE(NULLIF(b.name, ''::text), NULLIF(b.code, ''::text)) END AS branch_label, b.code AS branch_code, b.branch_type, COALESCE(NULLIF(u.full_name, ''::text), u.email, rr.driver_user_id::text) AS driver_label, COALESCE(NULLIF(v.plate_number, ''::text), v.vin, rr.vehicle_id::text) AS vehicle_label, COALESCE(stop_counts.stop_count, 0) AS stop_count, COALESCE(stop_counts.cod_total, 0::numeric) AS cod_total, NULLIF(active_assignment.value ->> 'route_run_assignment_id'::text, ''::text)::uuid AS assignment_id, NULLIF(active_assignment.value ->> 'assignment_status'::text, ''::text) AS assignment_status, NULLIF(active_assignment.value ->> 'assignment_mode'::text, ''::text) AS assignment_mode, NULLIF(active_assignment.value ->> 'assignment_version'::text, ''::text)::integer AS assignment_version, NULLIF(active_assignment.value ->> 'assigned_at'::text, ''::text)::timestamp with time zone AS assignment_assigned_at, NULLIF(active_assignment.value ->> 'driver_user_id'::text, ''::text)::uuid AS assignment_driver_user_id, NULLIF(active_assignment.value ->> 'vehicle_id'::text, ''::text)::uuid AS assignment_vehicle_id, NULLIF(COALESCE(active_assignment.value -> 'partner'::text, '{}'::jsonb), '{}'::jsonb) AS partner_payload, COALESCE(NULLIF(active_assignment.value #>> '{partner,partner_name}'::text[], ''::text), NULLIF(active_assignment.value #>> '{partner,partner_id}'::text[], ''::text)) AS partner_name, NULLIF(active_assignment.value ->> 'assignment_mode'::text, ''::text) = ANY (ARRAY['partner_fleet'::text, 'alternate_capacity_pool'::text]) AS is_partner_run, stop_counts.loaded_stop_count, stop_counts.closed_stop_count FROM api.route_runs rr LEFT JOIN LATERAL ( SELECT (array_agg(current_assignment.value))[1] AS value FROM (SELECT rr.route_assignment AS value OFFSET 0) current_assignment WHERE (current_assignment.value ->> 'assignment_status'::text) = ANY (ARRAY['assigned'::text, 'acknowledged'::text, 'accepted'::text]) ) active_assignment ON true LEFT JOIN public.branches b ON b.id = rr.branch_id LEFT JOIN LATERAL ( SELECT max(label.full_name) AS full_name, max(label.email) AS email FROM public.scoped_user_label_v1(rr.organization_id, rr.driver_user_id) label ) u ON true LEFT JOIN public.vehicles v ON v.id = rr.vehicle_id LEFT JOIN LATERAL ( SELECT max(totals.stop_count) AS stop_count, max(totals.cod_total) AS cod_total, max(totals.loaded_stop_count) AS loaded_stop_count, max(totals.closed_stop_count) AS closed_stop_count FROM public.route_run_stop_totals_v1(rr.id) totals ) stop_counts ON true;
REVOKE ALL ON public.v_route_run_directory FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.v_route_run_directory TO authenticated, service_role;
CREATE OR REPLACE VIEW public.console_route_run_directory_read_v1 WITH (security_invoker = true) AS SELECT id, organization_id, branch_id, driver_user_id, vehicle_id, status, planned_date, planned_start_at, planned_end_at, started_at, ended_at, public.console_v2_project_json_v1(metadata, '{"plan_id": true, "organization_id": true, "route_departure": {"confirmed_at": true}, "alternate_capacity": {"demand_class": true, "marketplace_request_id": true}}'::jsonb) AS metadata, created_at, updated_at, run_display_id, branch_label, branch_code, branch_type, driver_label, vehicle_label, stop_count, cod_total, assignment_id, assignment_status, assignment_mode, assignment_version, assignment_assigned_at, assignment_driver_user_id, assignment_vehicle_id, public.console_v2_project_json_v1(partner_payload, '{"partner_id": true, "partner_name": true}'::jsonb) AS partner_payload, partner_name, is_partner_run, loaded_stop_count, closed_stop_count FROM public.v_route_run_directory;
REVOKE ALL ON public.console_route_run_directory_read_v1 FROM PUBLIC, anon, authenticated, service_role;
REVOKE SELECT ON api.service_branch_directory, api.service_branch_zone_directory,
  api.service_level_directory, api.service_offering_directory FROM authenticated;
GRANT SELECT ON api.service_branch_directory, api.service_branch_zone_directory,
  api.service_level_directory, api.service_offering_directory TO service_role;
DO $grants$ DECLARE r RECORD; BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ui_rpc_executor') THEN FOR r IN SELECT * FROM public.ui_rpc_executor_privilege_plan_v1() LOOP IF r.object_kind = 'relation' THEN EXECUTE format('GRANT %s%s ON TABLE %s TO ui_rpc_executor', r.privilege, CASE WHEN r.column_name IS NULL THEN '' ELSE format(' (%I)', r.column_name) END, r.object_id::regclass); ELSIF r.object_kind = 'function' THEN EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO ui_rpc_executor', r.object_id::regprocedure); ELSIF r.object_kind = 'schema' THEN EXECUTE format('GRANT USAGE ON SCHEMA %I TO ui_rpc_executor', (SELECT nspname FROM pg_namespace WHERE oid = r.object_id)); END IF; END LOOP; END IF; END $grants$;
DO $receipt$
DECLARE
  v_current jsonb;
  v_after jsonb;
  v_value jsonb;
  v_removed jsonb;
  v_added jsonb;
  v_digest text;
  v_seal text;
  v_name text;
  v_key text;
  v_short text;
  v_recreated text[] := ARRAY[
  'api.notification_reads',
  'api.notification_read_all',
  'api.webhook_sources',
  'api.automation_asset_install_bindings',
  'api.automation_asset_install_variables',
  'api.automation_asset_installs',
  'api.automation_asset_listing_versions',
  'api.automation_asset_listings',
  'api.automation_asset_reviews',
  'api.basket_items',
  'api.basket_transitions',
  'api.baskets',
  'api.cod_reconciliation',
  'api.dispatch_exception_review_backlog_v',
  'api.dispatch_exception_review_sla_breaches_v',
  'api.driver_self_kyc',
  'api.geocodes',
  'api.intake_auth_rejections',
  'api.inventory_balances_v1',
  'api.label_design_drafts',
  'api.logistics_migration_items',
  'api.logistics_migration_profiles',
  'api.logistics_migration_requests',
  'api.logistics_migration_sources',
  'api.mapping_configs',
  'api.marketplace_awards',
  'api.marketplace_contracts',
  'api.marketplace_requests',
  'api.marketplace_work_packages',
  'api.metrics_webhook_events',
  'api.mis_sort_exceptions',
  'api.operation_templates',
  'api.ops_alerts',
  'api.pickup_failures',
  'api.pickup_requests',
  'api.pickup_waves',
  'api.planning_os_execution_cards',
  'api.planning_os_project_items',
  'api.return_to_branch_shipments_v1',
  'api.route_plans',
  'api.route_runs',
  'api.route_stops',
  'api.service_branch_directory',
  'api.service_branch_zone_directory',
  'api.service_level_directory',
  'api.service_offering_directory',
  'api.settings',
  'api.shipment_actions',
  'api.support_case_events',
  'api.support_cases',
  'api.support_messages',
  'api.support_user_roster_policy',
  'api.tasks_controls_v1',
  'api.user_devices',
  'api.vehicle_documents',
  'api.wave_catalog',
  'api.workflow_binding_dispatches',
  'api.workflow_binding_registry',
  'api.workflow_binding_stage_registry',
  'api.workflow_business_action_inventory_v1',
  'api.workflow_template_revisions',
  'api.workflow_template_steps',
  'api.workflow_templates',
  'api.zone_districts',
  'api.zone_override_requests',
  'api.zones',
  'public.v_route_run_directory',
  'public.console_route_run_directory_read_v1'
  ];
BEGIN
  SELECT COALESCE(jsonb_agg(to_jsonb(p) ORDER BY object_kind,object_id,privilege,column_name),'[]'::jsonb) INTO v_current FROM public.ui_rpc_executor_privilege_plan_v1() p;
  FOREACH v_name IN ARRAY ARRAY['public.marketplace_review_readback_state_v1','public.webhook_followup_readback_state_v1'] LOOP
    v_short := split_part(v_name,'.',2);
    EXECUTE format('LOCK TABLE %s IN EXCLUSIVE MODE',v_name);
    IF (SELECT relowner FROM pg_class WHERE oid=v_name::regclass) IS DISTINCT FROM current_user::regrole::oid THEN RAISE EXCEPTION 'Executor receipt owner mismatch for %',v_name; END IF;
    SELECT obj_description(v_name::regclass,'pg_class') INTO v_seal;
    EXECUTE format('SELECT encode(pg_catalog.sha256(convert_to(jsonb_object_agg(key,value ORDER BY key)::text,''UTF8'')),''hex'') FROM %s',v_name) INTO v_digest;
    IF v_digest IS NULL OR v_seal IS DISTINCT FROM v_short||':sha256:'||v_digest THEN RAISE EXCEPTION 'Executor receipt integrity mismatch for %',v_name; END IF;
    EXECUTE format('SELECT value FROM %s WHERE key=''plan_after''',v_name) INTO v_after;
    SELECT COALESCE(jsonb_agg(e ORDER BY e->>'object_kind',(e->>'object_id')::oid,e->>'privilege',e->>'column_name'),'[]'::jsonb) INTO v_removed
      FROM jsonb_array_elements(v_after) e WHERE NOT v_current @> jsonb_build_array(e);
    SELECT COALESCE(jsonb_agg(e ORDER BY e->>'object_kind',(e->>'object_id')::oid,e->>'privilege',e->>'column_name'),'[]'::jsonb) INTO v_added
      FROM jsonb_array_elements(v_current) e WHERE NOT v_after @> jsonb_build_array(e)
        AND e->>'object_kind'='relation' AND e->>'privilege'='SELECT' AND e->>'column_name' IS NULL
        AND EXISTS (
          SELECT 1
          FROM pg_class c
          JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE c.oid=(e->>'object_id')::oid
            AND format('%s.%s', n.nspname, c.relname)=ANY(v_recreated)
        );
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_removed) e
      WHERE e->>'object_kind' <> 'relation'
         OR e->>'privilege' <> 'SELECT'
         OR e->>'column_name' IS NOT NULL
         OR NOT EXISTS (
           SELECT 1 FROM api_contract_view_repair_oids o
           WHERE o.old_oid=(e->>'object_id')::oid
         )
    ) OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_current) e
      WHERE NOT v_after @> jsonb_build_array(e)
        AND NOT v_added @> jsonb_build_array(e)
    ) THEN
      RAISE EXCEPTION 'Unexpected executor receipt relation delta for % bad_removed=% unexpected=% removed=% added=%',v_name,
        (SELECT COALESCE(jsonb_agg(e ORDER BY e->>'object_kind',(e->>'object_id')::oid,e->>'privilege',e->>'column_name'),'[]'::jsonb)
           FROM jsonb_array_elements(v_removed) e
          WHERE e->>'object_kind' <> 'relation'
             OR e->>'privilege' <> 'SELECT'
             OR e->>'column_name' IS NOT NULL
             OR NOT EXISTS (SELECT 1 FROM api_contract_view_repair_oids o WHERE o.old_oid=(e->>'object_id')::oid)),
        (SELECT COALESCE(jsonb_agg(e ORDER BY e->>'object_kind',(e->>'object_id')::oid,e->>'privilege',e->>'column_name'),'[]'::jsonb)
           FROM jsonb_array_elements(v_current) e
          WHERE NOT v_after @> jsonb_build_array(e)
            AND NOT v_added @> jsonb_build_array(e)),
        v_removed,v_added;
    END IF;
    IF EXISTS (
      SELECT 1
      FROM api_contract_view_repair_oids o
      WHERE EXISTS (
        SELECT 1 FROM jsonb_array_elements(v_removed) e
        WHERE (e->>'object_id')::oid=o.old_oid
      )
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(v_added) e
        WHERE (e->>'object_id')::oid=to_regclass(o.view_name)::oid
      )
    ) THEN
      RAISE EXCEPTION 'Executor receipt replacement is missing the recreated view grant for %',v_name;
    END IF;
    FOREACH v_key IN ARRAY ARRAY['plan_before','plan_after'] LOOP
      EXECUTE format('SELECT value FROM %s WHERE key=$1',v_name) INTO v_value USING v_key;
      EXECUTE format('UPDATE %s AS receipt SET value=(SELECT COALESCE(jsonb_agg(entry ORDER BY entry->>''object_kind'',(entry->>''object_id'')::oid,entry->>''privilege'',entry->>''column_name''),''[]''::jsonb) FROM (SELECT entry FROM jsonb_array_elements(receipt.value) AS existing(entry) WHERE NOT $1 @> jsonb_build_array(entry) UNION ALL SELECT entry FROM jsonb_array_elements($2) AS additions(entry)) AS merged) WHERE key=$3',v_name) USING v_removed,v_added,v_key;
      EXECUTE format('SELECT value FROM %s WHERE key=$1',v_name) INTO v_value USING v_key;
      IF v_value IS DISTINCT FROM v_current THEN
        RAISE EXCEPTION 'Executor receipt epoch does not match the live privilege plan for % %',v_name,v_key;
      END IF;
    END LOOP;
    EXECUTE format('SELECT encode(pg_catalog.sha256(convert_to(jsonb_object_agg(key,value ORDER BY key)::text,''UTF8'')),''hex'') FROM %s',v_name) INTO v_digest;
    EXECUTE format('COMMENT ON TABLE %s IS %L',v_name,v_short||':sha256:'||v_digest);
  END LOOP;
END;
$receipt$;
GRANT SELECT, INSERT, UPDATE, DELETE ON api.label_design_drafts, api.zones, api.zone_districts TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON api.label_design_drafts, api.zones, api.zone_districts, api.baskets, api.basket_items, api.basket_transitions, api.workflow_binding_registry, api.workflow_binding_stage_registry, api.workflow_binding_dispatches, api.inventory_balances_v1 TO service_role;
GRANT SELECT, INSERT ON api.metrics_webhook_events TO service_role;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'edge_label_renderer_role') THEN EXECUTE 'GRANT SELECT, INSERT ON api.metrics_webhook_events TO edge_label_renderer_role'; END IF; END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON api.webhook_sources TO authenticated, service_role;
GRANT USAGE ON SCHEMA api TO anon;
GRANT EXECUTE ON FUNCTION api.public_tracking_config_v1() TO anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.list_notifications_v1(jsonb), api.mark_notification_read_v1(text), api.mark_all_notifications_read_v1() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.list_notifications_v1(jsonb), api.mark_notification_read_v1(text), api.mark_all_notifications_read_v1() TO authenticated;
COMMIT;
