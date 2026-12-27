-- Isolate trusted executor policy rewrites from the large list-read migration.
-- The original migration is append-only and remains unchanged after landing.
-- Keeping these rewrites in their own migration limits the lock scope of the
-- policy update and lets the deployment retry this work independently.
BEGIN;
SET LOCAL lock_timeout = '30s';

ALTER POLICY ui_rpc_executor_trusted ON public.addresses USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.addresses_p0 USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.alert_rules USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.alert_triggers USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
DO $dated_partitions$
BEGIN
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.api_call_log_2025_w41_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log_2025_w41_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.api_call_log_2025_w42_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log_2025_w42_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.api_call_log_2025_w43_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log_2025_w43_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.api_call_log_2025_w44_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log_2025_w44_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.api_call_log_2026_w52_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log_2026_w52_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.api_call_log_2026_w53_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log_2026_w53_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.api_call_log_2027_w01_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log_2027_w01_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.api_call_log_2027_w02_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log_2027_w02_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
END;
$dated_partitions$;
ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log_p0 USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.api_gateway_rate_limits USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.api_gateway_requests USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.api_route_packs USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.api_routes USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.audit_table_changes USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
DO $dated_partitions$
BEGIN
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.audit_table_changes_2026_12_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.audit_table_changes_2026_12_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.audit_table_changes_2027_01_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.audit_table_changes_2027_01_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.audit_table_changes_2027_02_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.audit_table_changes_2027_02_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.audit_table_changes_2027_03_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.audit_table_changes_2027_03_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
END;
$dated_partitions$;
ALTER POLICY ui_rpc_executor_trusted ON public.audit_table_changes_p0 USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.automation_asset_install_bindings USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.automation_asset_install_variables USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.automation_asset_installs USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.automation_asset_listing_versions USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.automation_asset_listings USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.automation_asset_reviews USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.bank_accounts USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.bank_recon_matches USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.basket_items USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.basket_transitions USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.baskets USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.billing_invoice_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.billing_invoice_lines USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.billing_invoices USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.branch_capacity_windows USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.branch_coverage_windows USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.branch_memberships USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.branch_zones USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.branches USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.canonical_cities USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.canonical_districts USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.capability_grant_requests USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.circuit_breaker_state USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.clients USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.commercial_agreement_terms USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.commercial_agreements USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.comms_attempts USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.decision_log USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
DO $dated_partitions$
BEGIN
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.decision_log_2025_10_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.decision_log_2025_10_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.decision_log_2026_12_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.decision_log_2026_12_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.decision_log_2027_01_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.decision_log_2027_01_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.decision_log_2027_02_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.decision_log_2027_02_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.decision_log_2027_03_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.decision_log_2027_03_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
END;
$dated_partitions$;
ALTER POLICY ui_rpc_executor_trusted ON public.decision_log_p0 USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.domain_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.driver_compliance_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.driver_documents USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.driver_hours_of_service USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.driver_profiles USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.feedback_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.field_mappings USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.finance_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.geocodes USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.geocoding_attempts USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.handling_units USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.import_jobs USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.intake_auth_rejections USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.integration_connections USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.integration_plugin_approval_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.integration_plugin_bindings USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.integration_plugin_validation_runs USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.integration_plugin_versions USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.integration_plugins USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.kpi_definitions USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.kpi_rollups_daily USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.label_artifacts USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.label_design_tokens USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.label_design_tokens_p0 USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.label_jobs USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.label_sections USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.label_sections_p0 USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.label_template_specs USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.label_template_validation USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.label_template_validation_p0 USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.label_versions USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.labels USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.logistics_migration_items USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.logistics_migration_profiles USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.logistics_migration_requests USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.logistics_migration_sources USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.lookup_definitions USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.lookup_values USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.manual_review_tasks USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.mapping_configs USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.mapping_operation_reports USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.marketing_demo_requests USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_availability_windows USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_awards USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_contracts USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_disputes USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_offers USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_participant_profiles USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_participant_requests USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_reputation_snapshots USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_requests USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_verification_records USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_work_packages USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.mis_sort_exceptions USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.operation_handlers USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.operation_templates USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.ops_alerts USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.ops_sessions USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.organizations USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.outbound_calls USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.planning_os_execution_cards USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.planning_os_project_items USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.provider_auth_configs USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.provider_health_logs USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.providers USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.rbac_role_permissions USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.rbac_role_template_permissions USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.rbac_role_templates USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.rbac_roles USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.rbac_user_role_assignments USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.recipients USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.route_plan_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.route_plans USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.route_run_assignment_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.route_run_assignments USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.route_runs USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.route_stop_reassignment_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.route_stops USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.scan_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.schema_registry USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.scope_projection_contracts USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.scope_type_registry USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.senders USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.service_levels USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.service_offerings USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.settings_category_registry USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.settings_resolution_log USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
DO $dated_partitions$
BEGIN
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.settings_resolution_log_2026_12_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.settings_resolution_log_2026_12_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.settings_resolution_log_2027_01_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.settings_resolution_log_2027_01_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.settings_resolution_log_2027_02_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.settings_resolution_log_2027_02_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.settings_resolution_log_2027_03_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.settings_resolution_log_2027_03_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
END;
$dated_partitions$;
ALTER POLICY ui_rpc_executor_trusted ON public.settings_resolution_log_p0 USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.settlement_batch_finance_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.settlement_batches USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.settlement_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.shipment_actions USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.shipment_boxes USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.shipment_reference_numbers USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.shipments USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.shipments_p0 USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.subscriptions USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.support_case_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.support_cases USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.support_messages USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.support_user_roster_policy USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.tabular_import_runs USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.task_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.task_types USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.tasks USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.tenant_signup_requests USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.ui_event_log USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.user_devices USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.users USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.vehicle_assignments USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.vehicle_documents USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.vehicle_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.vehicle_maintenance_windows USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.vehicle_types USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.vehicles USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.warehouse_transfer_items USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.warehouse_transfers USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.wave_catalog USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.webhook_inbox USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.webhook_inbox_replays USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
DO $dated_partitions$
BEGIN
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.webhook_log_2025_w41_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log_2025_w41_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.webhook_log_2025_w42_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log_2025_w42_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.webhook_log_2025_w43_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log_2025_w43_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.webhook_log_2025_w44_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log_2025_w44_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.webhook_log_2026_w52_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log_2026_w52_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.webhook_log_2026_w53_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log_2026_w53_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.webhook_log_2027_w01_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log_2027_w01_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.webhook_log_2027_w02_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log_2027_w02_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
END;
$dated_partitions$;
ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log_p0 USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.webhook_rules USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.webhook_sources USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.workflow_binding_dispatches USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.workflow_binding_registry USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.workflow_binding_stage_registry USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.workflow_run_steps USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.workflow_run_triggers USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.workflow_runs USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.workflow_schedule_triggers USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.workflow_template_revisions USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.workflow_template_steps USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.workflow_templates USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.workflow_trigger_fires USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.zone_districts USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.zone_override_requests USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.zones USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));

COMMIT;
