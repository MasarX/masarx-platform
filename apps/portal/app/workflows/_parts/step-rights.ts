/**
 * Mirrors public.workflow_step_rights_v1() and public.workflow_step_edit_refusal_v1()
 * in supabase/migrations/20261228060105_sec_workflow_step_rights_v1.sql so the Portal
 * step library only offers steps the signed-in person is allowed to add.
 * Server triggers remain the authoritative enforcement boundary; a unit test enforces
 * parity with the SQL definition.
 */
export type WorkflowStepRight = {
  permission: string | null;
  ownLevel: boolean;
};

export const WORKFLOW_STEP_RIGHTS: Readonly<Record<string, WorkflowStepRight>> =
  {
    context_require: { permission: null, ownLevel: true },
    context_set_defaults: { permission: null, ownLevel: true },
    workflow_control: { permission: null, ownLevel: true },
    workflow_binding_noop: { permission: null, ownLevel: true },
    compute_webhook_ack: { permission: null, ownLevel: true },
    barcode_generate: { permission: null, ownLevel: true },
    context_extract_from_mapping: {
      permission: "mappings.read",
      ownLevel: false,
    },
    render_http_response: { permission: "mappings.read", ownLevel: false },
    variance_gate: { permission: "settlements.write", ownLevel: false },
    task_wait: { permission: "tasks.read", ownLevel: false },
    manual_review_wait: { permission: "manual_review.read", ownLevel: false },
    wait_workflow: { permission: "workflow_runs.read", ownLevel: false },
    wait_for_shipment: { permission: "shipments.read", ownLevel: false },
    geocode_cache: { permission: "addresses.write", ownLevel: false },
    geo_normalize: { permission: "addresses.read", ownLevel: false },
    geo_decision: { permission: "addresses.write", ownLevel: false },
    geo_local_lookup: { permission: "addresses.write", ownLevel: false },
    geo_coordinate: { permission: "addresses.write", ownLevel: false },
    geo_ai_extract: { permission: "addresses.write", ownLevel: false },
    geo_short_code_registry: { permission: "addresses.write", ownLevel: false },
    address_intake: { permission: "addresses.write", ownLevel: false },
    geocode_manual_review_enqueue: {
      permission: "addresses.write",
      ownLevel: false,
    },
    settlement_batch: { permission: "settlements.write", ownLevel: false },
    finance_transfer: { permission: "finance.write", ownLevel: false },
    bank_statement_match: { permission: "finance.write", ownLevel: false },
    settings_apply: { permission: "settings.approve", ownLevel: false },
    warehouse_transfer: {
      permission: "warehouse_transfers.write",
      ownLevel: false,
    },
    basket_assign: { permission: "baskets.write", ownLevel: false },
    shipment_create: { permission: "shipments.write", ownLevel: false },
    shipment_delete: { permission: "shipments.write", ownLevel: false },
    shipment_modify: { permission: "shipments.write", ownLevel: false },
    shipment_reschedule: { permission: "shipments.write", ownLevel: false },
    shipment_resort: { permission: "shipments.write", ownLevel: false },
    shipment_status_update: { permission: "shipments.write", ownLevel: false },
    shipment_update_action: { permission: "shipments.write", ownLevel: false },
    shipment_update_address: { permission: "shipments.write", ownLevel: false },
    shipment_update_attachment: {
      permission: "shipments.write",
      ownLevel: false,
    },
    shipment_update_driver: { permission: "shipments.write", ownLevel: false },
    shipment_update_geocode: { permission: "shipments.write", ownLevel: false },
    reserve_identifiers: { permission: "shipments.write", ownLevel: false },
    reserve_shipment_identifiers: {
      permission: "shipments.write",
      ownLevel: false,
    },
    zone_assign: { permission: "shipments.write", ownLevel: false },
    promise_assign: { permission: "shipments.write", ownLevel: false },
    task_completion_effects: { permission: "shipments.write", ownLevel: false },
    label_job: { permission: "shipments.write", ownLevel: false },
    label_bundle: { permission: "shipments.write", ownLevel: false },
    label_render: { permission: "shipments.write", ownLevel: false },
    label_print_prepare: { permission: "labels.download", ownLevel: false },
    label_print_execute: { permission: "labels.download", ownLevel: false },
    label_print_finalize: { permission: "labels.download", ownLevel: false },
    zone_override_apply: { permission: "zones.write", ownLevel: false },
    route_plan_apply: { permission: "route_plans.write", ownLevel: false },
    route_run_create: { permission: "routes.write", ownLevel: false },
    route_stop_finalize: { permission: "routes.write", ownLevel: false },
    dispatch_exception_resolution_apply: {
      permission: "tasks.write",
      ownLevel: false,
    },
    task_enqueue: { permission: "tasks.write", ownLevel: false },
    task_enqueue_dynamic: { permission: "tasks.write", ownLevel: false },
    task_enqueue_many: { permission: "tasks.write", ownLevel: false },
    manual_review: { permission: "manual_review.resolve", ownLevel: false },
    manual_review_assign: {
      permission: "manual_review.resolve",
      ownLevel: false,
    },
    manual_review_resolve: {
      permission: "manual_review.resolve",
      ownLevel: false,
    },
    comms_reply: { permission: "comms.write", ownLevel: false },
    recipient_notification_dynamic: {
      permission: "comms.write",
      ownLevel: false,
    },
    shipment_created_notification: {
      permission: "comms.write",
      ownLevel: false,
    },
    outbound_http: { permission: "webhooks.write", ownLevel: false },
    persist_http_response: { permission: "webhooks.write", ownLevel: false },
    provider_dispatch: { permission: "webhooks.write", ownLevel: false },
    api_gateway_dispatch_outbound: {
      permission: "api_gateway.write",
      ownLevel: false,
    },
    api_gateway_materialize_addresses: {
      permission: "api_gateway.write",
      ownLevel: false,
    },
    start_workflow: { permission: "system.write", ownLevel: false },
    dispatch_followup_workflow: { permission: "system.write", ownLevel: false },
    logistics_customer_migration: {
      permission: "system.write",
      ownLevel: false,
    },
    ops_maintenance_quarantine_label_jobs: {
      permission: "system.write",
      ownLevel: false,
    },
    ops_maintenance_quarantine_outbound_calls: {
      permission: "system.write",
      ownLevel: false,
    },
    ops_maintenance_quarantine_stale_workflow_runs: {
      permission: "system.write",
      ownLevel: false,
    },
    ops_maintenance_retry_domain_events: {
      permission: "system.write",
      ownLevel: false,
    },
    ops_maintenance_retry_webhook_inbox: {
      permission: "system.write",
      ownLevel: false,
    },
    ops_sweeper_dispatch_exception_review_sla_breaches: {
      permission: "system.write",
      ownLevel: false,
    },
    ops_sweeper_ensure_cron_jobs: {
      permission: "system.write",
      ownLevel: false,
    },
    ops_sweeper_label_renderer_cron_guard: {
      permission: "system.write",
      ownLevel: false,
    },
  };

export function canUseWorkflowStep(
  handlerKey: string,
  access: { scopeType: string | null; can: (capability: string) => boolean },
): boolean {
  const key = handlerKey.trim();
  if (!key) return false;
  const right = Object.prototype.hasOwnProperty.call(WORKFLOW_STEP_RIGHTS, key)
    ? WORKFLOW_STEP_RIGHTS[key]
    : undefined;
  if (right?.ownLevel || access.scopeType === "platform") return true;
  if (access.scopeType !== "tenant") return false;
  const required = right ? right.permission : "system.write";
  return required === null ? true : access.can(required);
}
