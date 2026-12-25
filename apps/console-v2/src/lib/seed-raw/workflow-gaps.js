// Synthetic rows for run files, own workflow versions, business actions and token changes.
const hoursAgo = (hours) => new Date(Date.now() - hours * 3600000).toISOString();

// Mirrors the rows of ui_list_resource_v1('token_rotation_requests'), a read of domain_events.
export const token_rotation_requests = [
  {
    id: 'evt_token_3',
    organization_id: 'org_rashed',
    event_type: 'webhook_source.token_rotated',
    resource_type: 'webhook_source',
    resource_id: 'whs_exampleparcel_ksa',
    correlation_id: 'cor_9702',
    status: 'completed',
    created_at: hoursAgo(5),
    processed_at: hoursAgo(5),
    error_reason: null,
  },
  {
    id: 'evt_token_2',
    organization_id: 'org_rashed',
    event_type: 'webhook_source.token_rotated',
    resource_type: 'webhook_source',
    resource_id: 'whs_retired',
    correlation_id: 'cor_9544',
    status: 'pending',
    created_at: hoursAgo(80),
    processed_at: null,
    error_reason: null,
  },
];

const NAME = (event, stage) => `workflow_binding.${event}.${stage}.global.v1`;
const stage = (binding_key, stage_key, enabled = true) => ({
  binding_key,
  stage_key,
  is_overridden_at_requested_scope: false,
  resolved_scope_type: 'global',
  stage_value: { enabled },
  workflow_template_id: `tpl_${binding_key}_${stage_key}`,
  workflow_template_name: NAME(binding_key, stage_key),
  workflow_template_scope_type: 'global',
});

// Mirrors the items of ui_list_workflow_bindings_v1.
export const workflow_stage_bindings = [
  stage('customer_shipment_change', 'request_received'),
  stage('customer_shipment_change', 'review_requested'),
  stage('customer_shipment_change', 'post_apply'),
  stage('customer_shipment_change', 'post_reject', false),
  stage('marketing_lead', 'review_requested'),
  stage('tenant_signup', 'review_requested'),
];

// Mirrors ui_list_workflow_events_v1.
export const workflow_start_events = [
  {
    binding_key: 'customer_shipment_change',
    configurability_status: 'workflow_configurable',
    registered_stage_count: 4,
  },
  { binding_key: 'geocoding_enrichment', configurability_status: 'policy_only', registered_stage_count: 0 },
  {
    binding_key: 'marketing_lead',
    configurability_status: 'workflow_configurable',
    registered_stage_count: 1,
  },
  {
    binding_key: 'shipment_mutation_handler',
    configurability_status: 'not_configurable',
    registered_stage_count: 0,
  },
  {
    binding_key: 'tenant_signup',
    configurability_status: 'workflow_configurable',
    registered_stage_count: 1,
  },
];
