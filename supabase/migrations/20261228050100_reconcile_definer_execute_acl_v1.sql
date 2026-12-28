-- Reconcile legacy SECURITY DEFINER client ACLs with verified callers.
-- Keep the global default privileges unchanged. Every decision is signature-specific.
BEGIN;
SET LOCAL search_path TO pg_catalog, public, extensions;
SET LOCAL lock_timeout = '10s';

-- Internal helpers are not direct anon/authenticated entry points. Their
-- SECURITY DEFINER wrappers and service workers retain the operational path.
REVOKE EXECUTE ON FUNCTION public.api_gateway_apply_request_mapping_v1(api_routes,uuid,uuid,uuid,uuid,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.api_gateway_apply_request_mapping_v1(api_routes,uuid,uuid,uuid,uuid,jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.api_gateway_route_request_mapping_v1(api_routes,uuid,uuid,uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.api_gateway_route_request_mapping_v1(api_routes,uuid,uuid,uuid,uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.assert_label_template_published(uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assert_label_template_published(uuid,uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.assert_webhook_source_shipment_sender_v1(uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assert_webhook_source_shipment_sender_v1(uuid,uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.assert_workflow_start_payload_policy_v1(uuid,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assert_workflow_start_payload_policy_v1(uuid,jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.audit_redact_row(text,text,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.audit_redact_row(text,text,jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.automation_marketplace_scope_belongs_org_v1(text,uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.automation_marketplace_scope_belongs_org_v1(text,uuid,uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.bootstrap_scope_settings_defaults_v1(text,uuid,jsonb,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bootstrap_scope_settings_defaults_v1(text,uuid,jsonb,text) TO service_role;

REVOKE EXECUTE ON FUNCTION public.bootstrap_workflow_binding_defaults_v1(text,uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bootstrap_workflow_binding_defaults_v1(text,uuid,text) TO service_role;

REVOKE EXECUTE ON FUNCTION public.build_workflow_schedule_trigger_context_v1(workflow_schedule_triggers, text, uuid, timestamp with time zone, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.build_workflow_schedule_trigger_context_v1(workflow_schedule_triggers, text, uuid, timestamp with time zone, uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.check_label_render_slo_and_log(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_label_render_slo_and_log(uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.check_throttle(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_throttle(text) TO service_role;

REVOKE EXECUTE ON FUNCTION public.ci_observability_summary() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ci_observability_summary() TO service_role;

REVOKE EXECUTE ON FUNCTION public.compute_cod_payment_collection_summary_v1(uuid, uuid, text, uuid, timestamp with time zone, timestamp with time zone) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.compute_cod_payment_collection_summary_v1(uuid, uuid, text, uuid, timestamp with time zone, timestamp with time zone) TO service_role;

REVOKE EXECUTE ON FUNCTION public.compute_pricing_quote_v1(jsonb,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.compute_pricing_quote_v1(jsonb,jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.compute_shipment_promise_v1(timestamp with time zone, text, text, jsonb, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.compute_shipment_promise_v1(timestamp with time zone, text, text, jsonb, date) TO service_role;

REVOKE EXECUTE ON FUNCTION public.compute_shipment_promise_v2(timestamp with time zone, text, jsonb, jsonb, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.compute_shipment_promise_v2(timestamp with time zone, text, jsonb, jsonb, date) TO service_role;

REVOKE EXECUTE ON FUNCTION public.count_api_call_log() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.count_api_call_log() TO service_role;

REVOKE EXECUTE ON FUNCTION public.count_clients() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.count_clients() TO service_role;

REVOKE EXECUTE ON FUNCTION public.count_organizations() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.count_organizations() TO service_role;

REVOKE EXECUTE ON FUNCTION public.count_webhook_sources() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.count_webhook_sources() TO service_role;

REVOKE EXECUTE ON FUNCTION public.deep_merge_jsonb(jsonb,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.deep_merge_jsonb(jsonb,jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.default_allowed_scopes_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.default_allowed_scopes_v1() TO service_role;

REVOKE EXECUTE ON FUNCTION public.enqueue_manual_review(uuid,uuid,text,uuid,text,text,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_manual_review(uuid,uuid,text,uuid,text,text,jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.ensure_required_global_defaults_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_required_global_defaults_v1() TO service_role;

REVOKE EXECUTE ON FUNCTION public.fieldops_v2_existing_decision_v1(uuid,text,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fieldops_v2_existing_decision_v1(uuid,text,uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.find_shipment_by_client_reference_v1(uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.find_shipment_by_client_reference_v1(uuid,text) TO service_role;

REVOKE EXECUTE ON FUNCTION public.find_shipment_by_tracking_v1(uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.find_shipment_by_tracking_v1(uuid,text) TO service_role;

REVOKE EXECUTE ON FUNCTION public.get_outbound_edge_dispatch_timeout_v1(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_outbound_edge_dispatch_timeout_v1(uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.get_root_scope_type_key_v1() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_root_scope_type_key_v1() TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.integration_plugin_default_workflow_binding_v1(text,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.integration_plugin_default_workflow_binding_v1(text,uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.integration_plugin_hash_payload_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.integration_plugin_hash_payload_v1(jsonb) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.integration_plugin_next_version_no_v1(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.integration_plugin_next_version_no_v1(uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.integration_plugin_resolve_policy_v1(text,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.integration_plugin_resolve_policy_v1(text,uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.integration_plugin_resolve_template_name_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.integration_plugin_resolve_template_name_v1(jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.integration_plugin_scope_belongs_org_v1(text,uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.integration_plugin_scope_belongs_org_v1(text,uuid,uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.integration_plugin_source_mapping_config_v1(text,jsonb,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.integration_plugin_source_mapping_config_v1(text,jsonb,jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.invoke_label_renderer(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.invoke_label_renderer(integer) TO service_role;

REVOKE EXECUTE ON FUNCTION public.invoke_label_renderer_print_sync_v1(uuid,uuid,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.invoke_label_renderer_print_sync_v1(uuid,uuid,jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.is_active_lookup_value_v1(text,text,boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_active_lookup_value_v1(text,text,boolean) TO service_role;

REVOKE EXECUTE ON FUNCTION public.marketplace_application_status_by_token_v1(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marketplace_application_status_by_token_v1(text) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.marketplace_application_status_by_token_v1(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marketplace_application_status_by_token_v1(uuid) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.marketplace_application_status_v1(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.marketplace_application_status_v1(uuid) TO anon, authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.marketplace_matching_suggestions_v1(uuid,integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marketplace_matching_suggestions_v1(uuid,integer) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.marketplace_materializer_config_v1(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.marketplace_materializer_config_v1(text) TO service_role;

REVOKE EXECUTE ON FUNCTION public.marketplace_org_has_approved_participant_v1(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.marketplace_org_has_approved_participant_v1(uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.marketplace_participant_request_get_v1(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.marketplace_participant_request_get_v1(uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.marketplace_policy_default_v1(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.marketplace_policy_default_v1(text) TO service_role;

REVOKE EXECUTE ON FUNCTION public.marketplace_pricing_suggestion_v1(text,jsonb,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.marketplace_pricing_suggestion_v1(text,jsonb,jsonb) TO anon, authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.marketplace_private_pool_contains_v1(jsonb,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marketplace_private_pool_contains_v1(jsonb,uuid) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.marketplace_profile_network_visible_v1(text,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marketplace_profile_network_visible_v1(text,text) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.marketplace_system_org_id_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.marketplace_system_org_id_v1() TO service_role;

REVOKE EXECUTE ON FUNCTION public.next_billing_invoice_number_v1(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.next_billing_invoice_number_v1(uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.normalize_scope_type_v1(text,boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.normalize_scope_type_v1(text,boolean) TO service_role;

REVOKE EXECUTE ON FUNCTION public.onboarding_policy_bool_v1(jsonb,text[],boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.onboarding_policy_bool_v1(jsonb,text[],boolean) TO service_role;

REVOKE EXECUTE ON FUNCTION public.onboarding_policy_categories_v1(jsonb,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.onboarding_policy_categories_v1(jsonb,text) TO service_role;

REVOKE EXECUTE ON FUNCTION public.ops_maintenance_extract_task(jsonb,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ops_maintenance_extract_task(jsonb,text) TO service_role;

REVOKE EXECUTE ON FUNCTION public.ops_maintenance_pick_backoff(jsonb,integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ops_maintenance_pick_backoff(jsonb,integer) TO service_role;

REVOKE EXECUTE ON FUNCTION public.ops_maintenance_quarantine_label_jobs(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ops_maintenance_quarantine_label_jobs(jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.organization_onboarding_deferred_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.organization_onboarding_deferred_v1() TO service_role;

REVOKE EXECUTE ON FUNCTION public.partition_apply_index_templates() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.partition_apply_index_templates() TO service_role;

REVOKE EXECUTE ON FUNCTION public.pickup_generate_tracking_number_v1(uuid,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pickup_generate_tracking_number_v1(uuid,text,text) TO service_role;

REVOKE EXECUTE ON FUNCTION public.pickup_policy_default_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pickup_policy_default_v1() TO service_role;

REVOKE EXECUTE ON FUNCTION public.public_tracking_shipment_snapshot_v1(uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.public_tracking_shipment_snapshot_v1(uuid,uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.public_tracking_validate_location_change_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.public_tracking_validate_location_change_v1(jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.reconcile_marketplace_tenant_default_settings_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reconcile_marketplace_tenant_default_settings_v1() TO service_role;

REVOKE EXECUTE ON FUNCTION public.record_webhook_ack(uuid, uuid, text, integer, jsonb, jsonb, text, text, jsonb, timestamp with time zone, text, uuid, text, uuid, integer, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_webhook_ack(uuid, uuid, text, integer, jsonb, jsonb, text, text, jsonb, timestamp with time zone, text, uuid, text, uuid, integer, uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.record_workflow_decision(uuid,uuid,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_workflow_decision(uuid,uuid,jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.repair_integration_plugin_webhook_policy_v1(uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.repair_integration_plugin_webhook_policy_v1(uuid,uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_active_workflow_template_ref_v1(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_active_workflow_template_ref_v1(text) TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_address_effective_v1(uuid,uuid,text,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_address_effective_v1(uuid,uuid,text,uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_api_caller_endpoint_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_api_caller_endpoint_v1() TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_api_gateway_shipment_service_offering_v1(uuid,uuid,text,jsonb,jsonb,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_api_gateway_shipment_service_offering_v1(uuid,uuid,text,jsonb,jsonb,jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_api_route_v1(text,text,uuid,uuid,uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_api_route_v1(text,text,uuid,uuid,uuid,uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_branch_inventory_location_v1(uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_branch_inventory_location_v1(uuid,uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_domain_event_policy(uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_domain_event_policy(uuid,text) TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_edge_dispatch_enabled_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_edge_dispatch_enabled_v1() TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_field_mapping_enum_v1(text,text,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_field_mapping_enum_v1(text,text,text,text) TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_integration_plugin_egress_policy_for_job_v1(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_integration_plugin_egress_policy_for_job_v1(uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_label_print_fresh_scope_v1(uuid,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_label_print_fresh_scope_v1(uuid,jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_label_print_targets_v1(uuid,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_label_print_targets_v1(uuid,jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_label_target_payload(text,uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_label_target_payload(text,uuid,uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_ndr_branch_next_action_v1(uuid,uuid,uuid,text,text,text,text,text,text,jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_ndr_branch_next_action_v1(uuid,uuid,uuid,text,text,text,text,text,text,jsonb) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_ndr_branch_next_action_v2(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_ndr_branch_next_action_v2(jsonb) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_organization_id_for_scope_v1(text,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_organization_id_for_scope_v1(text,uuid) TO anon, authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_organization_id_strict(text,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_organization_id_strict(text,uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_outbound_failover_candidate_v1(uuid,text,integer,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_outbound_failover_candidate_v1(uuid,text,integer,text) TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_saas_onboarding_policy_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_saas_onboarding_policy_v1() TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_scope_from_context(text,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_scope_from_context(text,jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_scope_path_v1(text,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_scope_path_v1(text,uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_settings_merged_from_context(text,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_settings_merged_from_context(text,jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_settings_row_from_context(text,jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_settings_row_from_context(text,jsonb) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_shipment_create_duplicate_v1(uuid,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_shipment_create_duplicate_v1(uuid,text,text) TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_shipment_operation_policy_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_shipment_operation_policy_v1(jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_tabular_import_policy_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_tabular_import_policy_v1(jsonb) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_task_policy(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_task_policy(jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_task_sla_policy(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_task_sla_policy(jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_task_workflow_policy(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_task_workflow_policy(jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_webhook_defaults(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_webhook_defaults(uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_webhook_ingest_policy(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_webhook_ingest_policy(uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_webhook_intake_defaults(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_webhook_intake_defaults(uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_workflow_binding_v1(text,text,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_workflow_binding_v1(text,text,jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_workflow_context_org_id(jsonb,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_workflow_context_org_id(jsonb,uuid) TO anon, authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.route_run_scan_out_reconciliation_v1(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.route_run_scan_out_reconciliation_v1(uuid) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.should_skip_outbound_call_for_opt_out(text,uuid,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.should_skip_outbound_call_for_opt_out(text,uuid,jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.tabular_import_get_run_system_v1(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tabular_import_get_run_system_v1(uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.tabular_import_resolve_inline_node_contracts_v1(jsonb,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tabular_import_resolve_inline_node_contracts_v1(jsonb,jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.tenant_signup_jsonb_text_array_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tenant_signup_jsonb_text_array_v1(jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.tenant_signup_next_org_slug_v1(text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tenant_signup_next_org_slug_v1(text,text) TO service_role;

REVOKE EXECUTE ON FUNCTION public.tenant_signup_policy_bool_v1(jsonb,text[],boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tenant_signup_policy_bool_v1(jsonb,text[],boolean) TO service_role;

REVOKE EXECUTE ON FUNCTION public.tenant_signup_policy_int_v1(jsonb,text[],integer,integer,integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tenant_signup_policy_int_v1(jsonb,text[],integer,integer,integer) TO service_role;

REVOKE EXECUTE ON FUNCTION public.tenant_signup_slugify_v1(text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tenant_signup_slugify_v1(text,text) TO service_role;

REVOKE EXECUTE ON FUNCTION public.ui_assert_read_relation_v1(text,text,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ui_assert_read_relation_v1(text,text,text,text) TO service_role;

REVOKE EXECUTE ON FUNCTION public.ui_assert_relation_read_contract_v1(text,text,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ui_assert_relation_read_contract_v1(text,text,text,text) TO service_role;

REVOKE EXECUTE ON FUNCTION public.ui_finance_assert_reason_v1(text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ui_finance_assert_reason_v1(text,text) TO service_role;

REVOKE EXECUTE ON FUNCTION public.ui_finance_ledger_reason_min_length_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ui_finance_ledger_reason_min_length_v1() TO service_role;

REVOKE EXECUTE ON FUNCTION public.ui_read_registry_apply_required_import_contracts_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ui_read_registry_apply_required_import_contracts_v1(jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.ui_read_registry_apply_runtime_patches_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ui_read_registry_apply_runtime_patches_v1(jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.ui_read_registry_enrich_inline_related_node_import_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ui_read_registry_enrich_inline_related_node_import_v1(jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.ui_read_registry_enrich_lookup_defaults_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ui_read_registry_enrich_lookup_defaults_v1(jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.ui_read_registry_enrich_lookup_import_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ui_read_registry_enrich_lookup_import_v1(jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.ui_read_registry_enrich_reference_import_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ui_read_registry_enrich_reference_import_v1(jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.upsert_shipment_reference_numbers_v1(uuid,uuid,uuid,jsonb,text,uuid,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_shipment_reference_numbers_v1(uuid,uuid,uuid,jsonb,text,uuid,jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.upsert_tenant_domain_event_policy(uuid,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_tenant_domain_event_policy(uuid,jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.webhook_inbox_is_terminal_shipment_create_failure_v1(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.webhook_inbox_is_terminal_shipment_create_failure_v1(uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.workflow_binding_dispatch_step_result_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.workflow_binding_dispatch_step_result_v1(jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.workflow_binding_policy_baseline_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.workflow_binding_policy_baseline_v1() TO service_role;

REVOKE EXECUTE ON FUNCTION public.workflow_binding_policy_default_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.workflow_binding_policy_default_v1() TO service_role;

REVOKE EXECUTE ON FUNCTION public.workflow_binding_request_entry_point_v1(text,uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.workflow_binding_request_entry_point_v1(text,uuid,text) TO service_role;

REVOKE EXECUTE ON FUNCTION public.workflow_binding_stage_set_v1(jsonb,text,text,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.workflow_binding_stage_set_v1(jsonb,text,text,jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.workflow_binding_stage_template_id_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.workflow_binding_stage_template_id_v1(jsonb) TO service_role;

REVOKE EXECUTE ON FUNCTION public.workflow_binding_stage_value_v1(jsonb,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.workflow_binding_stage_value_v1(jsonb,text,text) TO service_role;

REVOKE EXECUTE ON FUNCTION public.workflow_template_scope_contract_valid_v1(text,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.workflow_template_scope_contract_valid_v1(text,uuid) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.workflow_template_supports_inbound_shipment_create_v1(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.workflow_template_supports_inbound_shipment_create_v1(uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.workflow_template_supports_shipment_intent_v1(uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.workflow_template_supports_shipment_intent_v1(uuid,text) TO service_role;

COMMIT;
