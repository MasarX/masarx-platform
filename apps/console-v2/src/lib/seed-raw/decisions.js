// decisions.js — decision_log + settings_resolution_log + ui_event_log + audit_table_changes seeds
// Anchored in:
//   • supabase/migrations/202510110003_mapping_lookup.sql (decision_log)
//   • supabase/migrations/202511021310_settings_resolution_log.sql
//   • supabase/migrations/202601162000_ui_event_log.sql
//   • supabase/migrations/202512011211_audit_table_changes.sql (audit ledger SSOT)
//
// Wave 6 — INSIGHTS audit reconciliation: the legacy `audit_log` export name
// referenced a non-existent backend table. Canonical SSOT is
// public.audit_table_changes. New canonical seed is `audit_table_changes`
// with real column shape (schema_name, table_name, op, pk, row_old, row_new,
// changed_by, correlation_id, created_at). The legacy `audit_log` export is
// retained as a shape-aliased mirror so out-of-tree consumers do not break,
// but `/insights/audit` now reads the canonical seam via
// `useResourceList<AuditTableChangeRow>('audit_table_changes')`.

const now = new Date('2026-04-25T13:30:00Z').getTime();
const minutesAgo = (m) => new Date(now - m * 60000).toISOString();

// SCHEMA-DRIFT NOTE (Wave 11 / W11-5 — see __audit__/SCHEMA-DRIFT/INSIGHTS.md §6):
// Aligned to canonical `public.decision_log` shape
// (supabase/migrations/202510110003_mapping_lookup.sql:129-145):
//   • RENAMED:  occurred_at → timestamp (canonical column).
//   • PROJECTED: `resolved_from` is NOT a direct decision_log column; it is
//     joined from `settings_resolution_log.winning_scope_type`. The seed
//     simulates that projection inline so the FE seam stays stable in
//     synthetic mode; live mode performs the actual JOIN.
export const decision_log = [
  { id: 'dlog_5821', timestamp: minutesAgo(0), decision_category: 'route_assignment', resource_type: 'route_run', resource_id: 'run_2843', resolved_from: 'tenant', settings_resolution_id: 'srlv_8331', decision_inputs: { policy: 'route_assignment_policy', selected_capacity: 22 } },
  { id: 'dlog_5820', timestamp: minutesAgo(1), decision_category: 'geocoding', resource_type: 'address', resource_id: 'addr_4711', resolved_from: 'client', settings_resolution_id: 'srlv_8328', decision_inputs: { provider: 'google', confidence: 0.94 } },
  { id: 'dlog_5819', timestamp: minutesAgo(2), decision_category: 'comms_scheduling', resource_type: 'shipment', resource_id: 'shp_9381301', resolved_from: 'tenant', settings_resolution_id: 'srlv_8327', decision_inputs: { channel: 'whatsapp', template: 'delivery_eta' } },
  { id: 'dlog_5818', timestamp: minutesAgo(4), decision_category: 'ndr_resolution', resource_type: 'task', resource_id: 'tsk_2901', resolved_from: 'client', settings_resolution_id: 'srlv_8324', decision_inputs: { resolution: 'reschedule', new_window: '2026-04-26T10:00:00Z' } },
  { id: 'dlog_5817', timestamp: minutesAgo(5), decision_category: 'webhook_routing', resource_type: 'webhook_inbox', resource_id: 'wbk_7741', resolved_from: 'sender', settings_resolution_id: 'srlv_8321', decision_inputs: { mapping_config: 'exampleparcel_ksa_v3', target: 'shipments.create' } },
  { id: 'dlog_5816', timestamp: minutesAgo(7), decision_category: 'rate_limiting', resource_type: 'provider', resource_id: 'prv_exampledepot', resolved_from: 'global', settings_resolution_id: 'srlv_8320', decision_inputs: { window: '60s', limit: 100, used: 78 } },
  { id: 'dlog_5815', timestamp: minutesAgo(9), decision_category: 'provider_selection', resource_type: 'shipment', resource_id: 'shp_9381418', resolved_from: 'tenant', settings_resolution_id: 'srlv_8318', decision_inputs: { selected: 'exampledepot', alternatives: ['examplecourier'] } },
  { id: 'dlog_5814', timestamp: minutesAgo(11), decision_category: 'cod_collection', resource_type: 'route_stop', resource_id: 'rs_44128', resolved_from: 'client', settings_resolution_id: 'srlv_8315', decision_inputs: { method: 'cash', collected: 580, expected: 580 } },
  { id: 'dlog_5813', timestamp: minutesAgo(14), decision_category: 'circuit_breaker', resource_type: 'provider', resource_id: 'prv_examplecourier_rto', resolved_from: 'global', settings_resolution_id: 'srlv_8312', decision_inputs: { state: 'half_open', failure_rate: 0.16 } },
  { id: 'dlog_5812', timestamp: minutesAgo(17), decision_category: 'workflow_trigger', resource_type: 'workflow_template', resource_id: 'tpl_intake_exampleparcel', resolved_from: 'client', settings_resolution_id: 'srlv_8310', decision_inputs: { trigger: 'webhook.shipment.created', run_id: 'wfr_3201' } },
  { id: 'dlog_5811', timestamp: minutesAgo(22), decision_category: 'transformation', resource_type: 'webhook_inbox', resource_id: 'wbk_7732', resolved_from: 'sender', settings_resolution_id: 'srlv_8307', decision_inputs: { mapping: 'exampleparcel_ksa_v3.shipment_inbound' } },
  { id: 'dlog_5810', timestamp: minutesAgo(28), decision_category: 'retry_logic', resource_type: 'comms_attempt', resource_id: 'comm_9912', resolved_from: 'tenant', settings_resolution_id: 'srlv_8302', decision_inputs: { attempt: 2, backoff_seconds: 30 } },
  { id: 'dlog_5809', timestamp: minutesAgo(35), decision_category: 'settings_resolution', resource_type: 'category', resource_id: 'pod.required_evidence', resolved_from: 'client', settings_resolution_id: 'srlv_8295', decision_inputs: { selected_value: ['photo'] } },
];

// SCHEMA-DRIFT NOTE (W14-6 — see __audit__/SCHEMA-DRIFT/INSIGHTS.md §8):
// Aligned to canonical `public.settings_resolution_log` shape
// (supabase/migrations/202511021310_settings_resolution_log.sql:12-26):
//   • RENAMED:   ladder_path -> scope_path (canonical JSONB column).
//   • FLATTENED: winning.{scope_type,scope_id,version} ->
//                  winning_scope_type, winning_scope_id, winning_version
//                  (canonical top-level columns).
//   • ADDED:     winning_settings_id, winning_settings_version_id (canonical
//                  pointers into settings/settings_versions).
//   • RETAINED FE-only: queried_scope is preserved as an operator UI
//                  breadcrumb. Live mode reads `inputs` JSONB instead;
//                  ResolutionLogRow is `Record<string, unknown>`-extensible.
export const settings_resolution_log = [
  {
    id: 'srlv_8331',
    organization_id: 'org_rashed',
    resolved_at: minutesAgo(0),
    category: 'route_assignment_policy',
    queried_scope: { tenant: 'org_rashed' },
    scope_path: [
      { rank: 0, scope_type: 'global', scope_id: 'global', has_value: true, version: 4 },
      { rank: 1, scope_type: 'tenant', scope_id: 'org_rashed', has_value: true, version: 2 },
    ],
    winning_scope_type: 'tenant',
    winning_scope_id: 'org_rashed',
    winning_settings_id: 'set_routing_tenant_rashed',
    winning_settings_version_id: 'sv_routing_tenant_rashed_v2',
    winning_version: 2,
  },
  {
    id: 'srlv_8328',
    organization_id: 'org_rashed',
    resolved_at: minutesAgo(1),
    category: 'address_policy',
    queried_scope: { client: 'cl_exampleparcel_ksa' },
    scope_path: [
      { rank: 0, scope_type: 'global', scope_id: 'global', has_value: true, version: 1 },
      { rank: 1, scope_type: 'tenant', scope_id: 'org_rashed', has_value: false },
      { rank: 2, scope_type: 'client', scope_id: 'cl_exampleparcel_ksa', has_value: true, version: 1 },
    ],
    winning_scope_type: 'client',
    winning_scope_id: 'cl_exampleparcel_ksa',
    winning_settings_id: 'set_address_client_examplemarket',
    winning_settings_version_id: 'sv_address_client_examplemarket_v1',
    winning_version: 1,
  },
  {
    id: 'srlv_8327',
    organization_id: 'org_rashed',
    resolved_at: minutesAgo(2),
    category: 'communication_policy',
    queried_scope: { tenant: 'org_rashed' },
    scope_path: [
      { rank: 0, scope_type: 'global', scope_id: 'global', has_value: true, version: 1 },
      { rank: 1, scope_type: 'tenant', scope_id: 'org_rashed', has_value: false },
    ],
    winning_scope_type: 'global',
    winning_scope_id: 'global',
    winning_settings_id: 'set_comms_global',
    winning_settings_version_id: 'sv_comms_global_v1',
    winning_version: 1,
  },
  {
    id: 'srlv_8324',
    organization_id: 'org_rashed',
    resolved_at: minutesAgo(4),
    category: 'ndr_policy',
    queried_scope: { client: 'cl_exampleparcel_ksa' },
    scope_path: [
      { rank: 0, scope_type: 'global', scope_id: 'global', has_value: true, version: 3 },
      { rank: 1, scope_type: 'tenant', scope_id: 'org_rashed', has_value: false },
      { rank: 2, scope_type: 'client', scope_id: 'cl_exampleparcel_ksa', has_value: false },
    ],
    winning_scope_type: 'global',
    winning_scope_id: 'global',
    winning_settings_id: 'set_ndr_global',
    winning_settings_version_id: 'sv_ndr_global_v3',
    winning_version: 3,
  },
  {
    id: 'srlv_8295',
    organization_id: 'org_rashed',
    resolved_at: minutesAgo(35),
    category: 'pod.required_evidence',
    queried_scope: { resource: 'shp_9381247' },
    scope_path: [
      { rank: 0, scope_type: 'global', scope_id: 'global', has_value: true, version: 14 },
      { rank: 1, scope_type: 'tenant', scope_id: 'org_rashed', has_value: false },
      { rank: 2, scope_type: 'client', scope_id: 'cl_exampleparcel_ksa', has_value: true, version: 3 },
      { rank: 3, scope_type: 'sender', scope_id: 'snd_examplemarket_jed_warehouse', has_value: false },
      { rank: 4, scope_type: 'source', scope_id: 'src_webhook_examplemarket_v3', has_value: false },
      { rank: 5, scope_type: 'resource', scope_id: 'shp_9381247', has_value: false },
    ],
    winning_scope_type: 'client',
    winning_scope_id: 'cl_exampleparcel_ksa',
    winning_settings_id: 'set_pod_client_examplemarket',
    winning_settings_version_id: 'sv_pod_client_examplemarket_v3',
    winning_version: 3,
  },
];

// W17-4: aligned to canonical public.ui_event_log
// (supabase/migrations/202601162000_ui_event_log.sql:7-22). Prior FE-only
// fields retired:
//   • occurred_at → created_at
//   • path        → event_context (canonical TEXT column)
//   • command     → event_name    (canonical TEXT column)
//   • form        → meta.form     (jsonb projection)
//   • dry_run     → meta.dry_run  (jsonb projection)
export const ui_event_log = [
  { id: 'uev_9001', created_at: minutesAgo(0), event_type: 'page.view', user_id: 'usr_admin_rashed', app: 'console', event_context: '/operate/dispatch' },
  { id: 'uev_9000', created_at: minutesAgo(1), event_type: 'cmd.invoke', user_id: 'usr_admin_rashed', app: 'console', event_name: 'route_runs.assign', meta: { dry_run: false } },
  { id: 'uev_8999', created_at: minutesAgo(2), event_type: 'form.submit', user_id: 'usr_admin_rashed', app: 'console', meta: { form: 'shipment.amend', dry_run: true } },
  { id: 'uev_8998', created_at: minutesAgo(4), event_type: 'cmd.invoke', user_id: 'usr_admin_rashed', app: 'console', event_name: 'exceptions.resolve', meta: { dry_run: false } },
  { id: 'uev_8997', created_at: minutesAgo(5), event_type: 'page.view', user_id: 'usr_admin_rashed', app: 'console', event_context: '/operate/exceptions' },
];

// Canonical audit ledger seed (Wave 6 reconciliation). Mirrors
// public.audit_table_changes from
// supabase/migrations/202512011211_audit_table_changes.sql:10-24:
//   id, organization_id, schema_name, table_name, op,
//   pk (jsonb), row_old (jsonb), row_new (jsonb),
//   changed_by, correlation_id, request_context, created_at
//
// Op values are constrained to ('INSERT','UPDATE','DELETE','TRUNCATE')
// per the migration check constraint (line 15). Pre-existing FE row keys
// are mapped: `table` -> `table_name`, `actor` -> `changed_by`,
// `occurred_at` -> `created_at`, `diff` -> derived from row_old/row_new.
export const audit_table_changes = [
  {
    id: 'aud_4501',
    organization_id: 'org_rashed',
    schema_name: 'public',
    table_name: 'route_runs',
    op: 'UPDATE',
    pk: { id: 'run_2843' },
    row_old: { driver_user_id: null },
    row_new: { driver_user_id: 'usr_dr_khalid' },
    changed_by: 'usr_admin_rashed',
    correlation_id: 'cor_9821',
    created_at: minutesAgo(0),
  },
  {
    id: 'aud_4500',
    organization_id: 'org_rashed',
    schema_name: 'public',
    table_name: 'shipments',
    op: 'UPDATE',
    pk: { id: 'shp_9381301' },
    row_old: { service_type: 'standard' },
    row_new: { service_type: 'express' },
    changed_by: 'usr_admin_rashed',
    correlation_id: 'cor_9819',
    created_at: minutesAgo(2),
  },
  {
    id: 'aud_4499',
    organization_id: 'org_rashed',
    schema_name: 'public',
    table_name: 'tasks',
    op: 'UPDATE',
    pk: { id: 'tsk_2901' },
    row_old: { status: 'open', resolution: null },
    row_new: { status: 'completed', resolution: 'reschedule' },
    changed_by: 'usr_admin_rashed',
    correlation_id: 'cor_9817',
    created_at: minutesAgo(4),
  },
  {
    id: 'aud_4498',
    organization_id: 'org_rashed',
    schema_name: 'public',
    table_name: 'settings_versions',
    op: 'INSERT',
    pk: { id: 'sv_002' },
    row_old: null,
    row_new: { category: 'pod.required_evidence', scope_id: 'cl_exampleparcel_ksa' },
    changed_by: 'usr_admin_rashed',
    correlation_id: 'cor_9810',
    created_at: minutesAgo(35),
  },
];

// Legacy alias retained for the `listAuditLog` adapter only (reads
// `seed.audit_log` directly — NOT via RESOURCE_DATA). New code must consume
// `audit_table_changes` directly via `useResourceList`. The legacy shape
// (`{ id, occurred_at, table, op, pk, actor, diff }`) is preserved for
// backwards compatibility with three remaining `useAuditLog` callers
// (dashboard.tsx · shipments.tsx · exceptions.tsx) until they migrate to
// the canonical resource shape.
//
// W19-5 closure: the redundant `audit_log: seed.audit_log` `RESOURCE_DATA`
// pass-through was removed (no `useResourceList<>('audit_log')` consumer
// exists). This export is retained because `listAuditLog` reads it directly.
// See `__audit__/DECISIONS/REGISTRY-ALIASES.md` §6.
export const audit_log = audit_table_changes.map((r) => ({
  id: r.id,
  occurred_at: r.created_at,
  table: r.table_name,
  op: r.op,
  pk: typeof r.pk === 'object' && r.pk ? r.pk.id : r.pk,
  actor: r.changed_by,
  diff: r.op === 'INSERT'
    ? Object.fromEntries(Object.entries(r.row_new || {}).map(([k, v]) => [k, [null, v]]))
    : r.op === 'DELETE'
      ? Object.fromEntries(Object.entries(r.row_old || {}).map(([k, v]) => [k, [v, null]]))
      : Object.fromEntries(
          Object.keys({ ...(r.row_old || {}), ...(r.row_new || {}) }).map((k) => [
            k,
            [(r.row_old || {})[k] ?? null, (r.row_new || {})[k] ?? null],
          ]),
        ),
}));

// W11-6 (CLAIM-WORKFLOWS-DEFERRED) — domain_events seed expanded so the
// per-run drilldown (workflow_runs drawer "Inbound events" tab) has at least
// one event per active workflow_run_id. The FE-only `recent_workflow_events`
// resource (workflows.js:71) is intentionally retained as a permanently-
// FE-derived list for the bindings event-tester surface — see
// __audit__/CROSSWALK/WORKFLOWS.md §"Important gaps (P1)" for the rationale
// (no canonical projection RPC exists yet; the canonical SSOT is
// public.domain_events filtered by workflow_run_id, which we now consume
// via useResourceList('domain_events', { filter: { workflow_run_id }})).
// W14-4: aligned to canonical `public.domain_events`
// (supabase/migrations/202511160100_domain_events_core.sql:13-28). FE seed uses
// canonical column names: `resource_type` + `resource_id` (was `aggregate_id`
// pre-W14-4) so `useResourceList<DomainEventRow>('domain_events')` mirrors the
// SSOT shape with no FE-side adapter.
// W16-2: `occurred_at` retired in favour of canonical `created_at` (the prior
// FE-only alias closed the residual rename listed in
// __audit__/SCHEMA-DRIFT/INSIGHTS.md section 7).
export const domain_events = [
  { id: 'evt_77001', created_at: minutesAgo(0), event_type: 'route_run.assigned', resource_type: 'route_run', resource_id: 'run_2843', correlation_id: 'cor_9821', workflow_run_id: 'wfr_3221', payload: { route_run_id: 'run_2843' } },
  { id: 'evt_77000', created_at: minutesAgo(2), event_type: 'shipment.amended', resource_type: 'shipment', resource_id: 'shp_9381301', correlation_id: 'cor_9819', workflow_run_id: 'wfr_3220', payload: { shipment_id: 'shp_9381301', op: 'cancel' } },
  { id: 'evt_76999', created_at: minutesAgo(4), event_type: 'task.resolved', resource_type: 'task', resource_id: 'tsk_2901', correlation_id: 'cor_9817', workflow_run_id: 'wfr_3219', payload: { task_id: 'tsk_2901', resolution: 'reschedule' } },
  { id: 'evt_76998b', created_at: minutesAgo(6), event_type: 'shipment.created', resource_type: 'shipment', resource_id: 'shp_9381500', correlation_id: 'cor_9815', workflow_run_id: 'wfr_3218', payload: { tracking_number: 'EXAMPLEMARKET-99280' } },
  { id: 'evt_76998a', created_at: minutesAgo(7), event_type: 'shipment.validation_failed', resource_type: 'shipment', resource_id: 'shp_9381502', correlation_id: 'cor_9814', workflow_run_id: 'wfr_3217', payload: { error: 'address.country missing' } },
  { id: 'evt_76998', created_at: minutesAgo(7), event_type: 'shipment.created', resource_type: 'shipment', resource_id: 'shp_9381502', correlation_id: 'cor_9814', workflow_run_id: 'wfr_3215', payload: { tracking_number: 'EXAMPLEMARKET-99275' } },
  { id: 'evt_76997b', created_at: minutesAgo(307), event_type: 'route_plan.published', resource_type: 'route_plan', resource_id: 'plan_42', correlation_id: 'cor_9712', workflow_run_id: 'wfr_3216', payload: { plan_id: 'plan_42', branch: 'rh_jed' } },
  { id: 'evt_76997', created_at: minutesAgo(11), event_type: 'route_stop.delivered', resource_type: 'route_stop', resource_id: 'rs_44128', correlation_id: 'cor_9810', workflow_run_id: null, payload: {} },
];

// The audit trail (supabase/migrations/20261225120300_audit_events_v1.sql). Times follow the real
// clock, because the page opens on the last 7 days.
const sinceNow = (m) => new Date(Date.now() - m * 60000).toISOString();
const auditEvent = (seq, minutes, action, resource, more = {}) => ({
  id: `aev_${seq}`,
  organization_id: 'org_rashed',
  created_at: sinceNow(minutes),
  category: action.split('.')[0],
  action,
  outcome: 'success',
  actor_type: 'user',
  actor_user_id: 'usr_admin_rashed',
  actor_name: 'Rashed Al-Otaibi',
  source_app: 'console-v2',
  resource_type: resource[0],
  resource_id: resource[1],
  resource_label: resource[2] ?? null,
  reason: null,
  on_behalf_of_user_id: null,
  on_behalf_of_name: null,
  support_session_id: null,
  authorization_mode: 'direct',
  allow_changes: false,
  changes: null,
  metadata: {},
  correlation_id: `cor_audit_${seq}`,
  seq,
  hash: seq.toString(16).padStart(64, '0'),
  ...more,
});
const automatic = { actor_type: 'system', authorization_mode: 'system', actor_user_id: null, actor_name: null, source_app: null };
export const audit_events = [
  auditEvent(1017, 1, 'tenant_support_sessions.read', ['tenant_support_sessions', 'org_rashed']),
  auditEvent(1016, 2, 'tenant_support_sessions.ended', ['tenant_support_sessions', 'ses_support_1'], {
    actor_user_id: 'usr_tenant_admin', actor_name: 'Lina Omar',
  }),
  auditEvent(1015, 3, 'tenant_support_sessions.started', ['tenant_support_sessions', 'ses_support_1', 'Support visit'], {
    actor_type: 'platform', actor_user_id: 'usr_support_1', actor_name: 'Maha Al-Qahtani',
    on_behalf_of_user_id: 'usr_admin_rashed', on_behalf_of_name: 'Rashed Al-Otaibi',
    support_session_id: 'ses_support_1', authorization_mode: 'support_session', allow_changes: true,
    reason: 'Investigate delivery exception',
  }),
  auditEvent(1014, 4, 'tenant_support_sessions.expired', ['tenant_support_sessions', 'ses_support_2'], automatic),
  auditEvent(1013, 5, 'organization_lifecycle.read', ['organization_lifecycle', 'org_rashed'], {
    actor_type: 'platform', actor_user_id: 'usr_support_1', actor_name: 'Maha Al-Qahtani',
    on_behalf_of_user_id: 'usr_admin_rashed', on_behalf_of_name: 'Rashed Al-Otaibi',
    support_session_id: 'ses_support_2', authorization_mode: 'support_session',
  }),
  auditEvent(1012, 6, 'settings.setting_updated', ['setting', 'set_dispatch', 'dispatch_policy'], { changes: { version: { from: 3, to: 4 } }, reason: 'Longer evening shift' }),
  auditEvent(1011, 21, 'access.user_role_created', ['user_role', 'urr_301', 'Dispatcher'], { changes: { user_id: { from: null, to: 'usr_disp_2' }, role_id: { from: null, to: 'role_dispatcher' } } }),
  auditEvent(1010, 34, 'audit.log_exported', ['audit_log', null], { metadata: { rows: 214 } }),
  auditEvent(1009, 58, 'access.role_updated', ['role', 'role_dispatcher', 'Dispatcher'], { outcome: 'denied', reason: 'Needs the roles permission' }),
  auditEvent(1008, 95, 'integrations.webhook_updated', ['webhook', 'wh_orders', 'Order intake'], { changes: { auth_token_hash: { hidden: true }, rate_limit_per_hour: { from: 600, to: 1200 } } }),
  auditEvent(1007, 180, 'billing.billing_invoice_updated', ['billing_invoice', 'inv_2041', 'INV-2041'], { ...automatic, changes: { status: { from: 'open', to: 'paid' }, amount_paid: { from: 0, to: 4820.5 } } }),
  auditEvent(1006, 420, 'customers.client_updated', ['client', 'cli_example', 'Example Parcel'], { source_app: 'portal', changes: { sla_tier: { from: 'standard', to: 'priority' }, billing_settings: { hidden: true } } }),
  auditEvent(1005, 900, 'settings.feature_flag_updated', ['feature_flag', 'flag_routes', 'route_preview'], { actor_type: 'platform', actor_user_id: null, actor_name: null, source_app: null, changes: { rollout_percentage: { from: 10, to: 50 } } }),
  auditEvent(1004, 1500, 'fleet.driver_created', ['driver', 'drv_118', 'DRV-118'], { changes: { status: { from: null, to: 'active' } } }),
  auditEvent(1003, 2900, 'operations.shipment_updated', ['shipment', 'shp_9381301', 'MSX9381301'], { actor_type: 'service', authorization_mode: 'service', actor_user_id: null, actor_name: null, source_app: null, changes: { status: { from: 'created', to: 'canceled' } } }),
  auditEvent(1002, 5200, 'access.user_updated', ['user', 'usr_disp_2'], { changes: { status: { from: 'active', to: 'suspended' }, email: { hidden: true } } }),
  auditEvent(1001, 20000, 'organization.branch_created', ['branch', 'br_north', 'Riyadh North'], { changes: { name: { from: null, to: 'Riyadh North' }, is_active: { from: null, to: true } } }),
];
