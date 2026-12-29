-- These helpers write or change data for whatever scope they are given and check no caller. Checked commands, workers
-- and Edge functions call them as their owner or as service_role, and nothing calls them with a signed-in user's own
-- rights, so anon and authenticated lose EXECUTE. Every other grant stays.
BEGIN;
SET LOCAL lock_timeout = '10s';

REVOKE EXECUTE ON FUNCTION
  public.api_gateway_reject_before_dispatch_v1(uuid, uuid, uuid, uuid, integer, public.api_routes, uuid, text, text, text, jsonb, jsonb, integer, text, text, jsonb, text),
  public.apply_address_patch_v1(uuid, uuid, uuid, text, jsonb, text, text, uuid),
  public.apply_lookup_column_contracts(text),
  public.apply_scope_projection_contracts(text),
  public.apply_table_contracts(text),
  public.auto_learn_geography(uuid, uuid, uuid, uuid, jsonb, jsonb, numeric, text),
  public.bootstrap_client_onboarding_v1(uuid, text),
  public.check_and_increment_comms_reply_rate_limit(uuid, uuid, text, integer, integer),
  public.cleanup_expired_webhook_nonce_dedupe(integer),
  public.complete_label_job_shipment_v1(uuid, text, text, integer, jsonb, text),
  public.create_comms_reply_shipment_disambiguation_session(uuid, uuid, uuid, uuid, text, text, jsonb, integer),
  public.create_ops_alert_for_webhook(uuid, uuid, text, jsonb, text),
  public.enqueue_ops_quarantine(uuid, text, uuid, text, text, jsonb, uuid),
  public.ensure_branch_return_inventory_location_v1(uuid, uuid, text),
  public.ensure_inventory_item_system_v1(uuid, text, text, text, jsonb),
  public.ensure_label_active_version_v1(uuid, uuid),
  public.ensure_provider_account_settings_category_v1(text),
  public.escalate_geocoding_manual_review(integer),
  public.insert_webhook_inbox_record(uuid, uuid, text, jsonb, jsonb, text, uuid, text),
  public.integration_plugin_baseline_install_entry_v1(uuid, text, uuid, text, jsonb, text),
  public.log_decision_v1(uuid, text, text, uuid, text, text, text, uuid, jsonb, text),
  public.marketplace_append_reputation_event_v1(uuid, text, text, numeric, numeric, text, uuid, jsonb),
  public.marketplace_participant_request_record_error_v1(uuid, text, text, jsonb),
  public.marketplace_provision_freelancer_driver_fleet_profile_v1(uuid, uuid, jsonb),
  public.merge_shipment_box_label_identity_v1(uuid, uuid, text, uuid),
  public.ops_maintenance_quarantine_stale_workflow_runs(jsonb),
  public.ops_maintenance_retry_domain_events(jsonb),
  public.ops_maintenance_retry_webhook_inbox(jsonb),
  public.ops_sweeper_dispatch_exception_review_sla_breaches(jsonb),
  public.process_comms_delivery_receipt(uuid, uuid, jsonb, uuid),
  public.project_webhook_shipment_created_domain_event_v1(uuid, uuid),
  public.public_tracking_emit_support_message_v1(uuid, uuid, text, text, text, text, jsonb),
  public.public_tracking_sync_active_route_stops_v1(jsonb),
  public.reclaim_stale_label_jobs(integer, integer),
  public.reconcile_stale_settlement_tasks_v1(uuid, text),
  public.requeue_stuck_geocoding_steps(integer, integer),
  public.route_run_sync_stop_task_metadata_v1(uuid, text),
  public.run_workflow_binding_stage_v1(jsonb),
  public.safe_log_decision(uuid, text, text, uuid, text, text, text, uuid, jsonb, text, uuid),
  public.set_recipient_opt_out(uuid, text, boolean),
  public.shipment_apply_destination_address_change_v1(jsonb),
  public.sync_shipment_reference_numbers_v1(uuid, uuid, uuid, jsonb, text, uuid, jsonb),
  public.touch_recipient_channel_session(uuid, text, timestamp with time zone),
  public.upsert_provider_usage_tracking(uuid, uuid, uuid, uuid, text, timestamp with time zone, integer, numeric),
  public.upsert_shipment_reference_number_v1(uuid, uuid, uuid, text, text, text, uuid, jsonb),
  public.webhook_replay_protection_check(uuid, jsonb, jsonb, jsonb),
  public.worker_action_mark_communication_reply(uuid, jsonb, jsonb),
  public.workflow_template_step_recompute_checksum_v1(uuid)
FROM anon, authenticated;

COMMIT;
