const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const migration = fs.readFileSync(
  path.join(root, 'supabase/migrations/20261231184608_retention_enforcement_workers_v1.sql'),
  'utf8',
);
const schedule = fs.readFileSync(
  path.join(root, 'docs/product/standards/privacy/retention-schedule.md'),
  'utf8',
);

test('retention leaves new policies off and keeps the existing screened cache path', () => {
  expect(migration).toMatch(/enabled BOOLEAN NOT NULL DEFAULT FALSE/);
  expect(migration).not.toMatch(/cron\.schedule/i);
  expect(migration).toContain("retention_delete_batch_v1('address_code_registry', p_limit, p_now)");
  expect(migration).toMatch(/SELECT t\.tableoid, t\.ctid, t\.id/);
  expect(migration).toMatch(/WHERE t\.tableoid = d\.tableoid AND t\.ctid = d\.ctid/);
  expect(migration).toContain("relation_name !~ '^public\\.[a-z]");
  expect(migration).not.toMatch(/EXECUTE v_query/);
  expect(migration).not.toMatch(/EXECUTE format\('(?:ALTER|GRANT|REVOKE|DROP POLICY)/i);
});

test('policy catalog includes named OPS-01 retention surfaces', () => {
  for (const name of [
    'marketing_demo_requests', 'bank_accounts', 'marketplace_disputes',
    'address_code_registry', 'message_templates', 'audit_table_changes',
    'settings_resolution_log', 'fieldops_v2_incidents', 'shipments',
    'driver_profiles', 'driver_compliance_events', 'audit_events', 'qa_runs',
  ]) expect(migration).toContain(name);
  expect(schedule).toContain('retention_policy_rules');
  expect(schedule).toContain('retention_erasure_replay');
});

test('each physical deletion appends a new event with the full key', () => {
  const batch = migration.split('CREATE OR REPLACE FUNCTION public.retention_delete_batch_v1(')[1]
    .split('$function$;')[0];
  expect(batch).toContain('public.retention_record_key_v1($6::regclass, to_jsonb(t))');
  expect(batch).toContain('SELECT physical_name, id, org, $6, record_key FROM erased');
  expect(batch).not.toMatch(/ON CONFLICT/i);
});

const lifecycle = fs.readFileSync(
  path.join(root, 'supabase/migrations/20270101024808_retention_lifecycle_v1.sql'),
  'utf8',
);

test('lifecycle migration leaves deletion and scheduling untouched', () => {
  expect(lifecycle).not.toMatch(/\bDELETE\s+FROM\b|\bTRUNCATE\b|cron\.|\benabled\s*=\s*true|retention_delete_batch_v1/i);
  expect(lifecycle).toContain("config = config - 'state_key'");
  expect(lifecycle).toContain("short.retention_days < long.retention_days");
  expect(lifecycle).toContain("long.retention_days = approved.retention_days");
  expect(schedule).toContain('20270101024808_retention_lifecycle_v1.sql');
});

test.each([
  ['set_recipient_use_v1', 'public.retention_is_shared_v1'],
  ['record_demo_disposition_v1', 'public.workflow_binding_dispatches'],
  ['set_incident_investigation_v1', 'public.fieldops_supervisor_decisions'],
])('%s checks a locked revision and operational evidence before closing', (name, evidence) => {
  const definition = lifecycle.split('CREATE FUNCTION public.' + name + '(')[1];
  const [body, grants] = definition.split('$function$;');
  const lockedRead = body.split(';').find((sql) => sql.includes('retention_revision IS NOT DISTINCT FROM p_revision'));
  expect(lockedRead).toMatch(/FOR (NO KEY )?UPDATE$/);
  if (name === 'record_demo_disposition_v1') {
    expect(lockedRead).toContain('retention_review_org_id = p_org');
    expect(body).toContain('t.version = p_version');
  }
  expect(body).toContain(evidence);
  expect(body).toContain('statement_timestamp()');
  expect(body).not.toMatch(/\bmetadata\b|p_closed_at|p_timestamp/i);
  expect(grants).toContain('REVOKE ALL ON FUNCTION public.' + name);
  expect(grants).toContain('FROM PUBLIC, anon, authenticated');
  expect(grants).toContain('GRANT EXECUTE ON FUNCTION public.' + name);
  expect(grants).toContain('TO service_role');
});

test('new recipient references serialize with retirement before inspecting the clock', () => {
  const trigger = lifecycle.split('CREATE FUNCTION public.reopen_referenced_recipient_v1()')[1]
    .split('$function$;')[0];
  expect(trigger).toMatch(/FOR NO KEY UPDATE;\s+IF v_closed IS NOT NULL THEN/);
  for (const relation of [
    'shipments', 'tracking_sessions', 'feedback_events', 'fieldops_hub_pickups',
    'comms_reply_sessions', 'recipient_preferences', 'recipient_channel_sessions',
    'outbound_calls', 'logistics_migration_items',
  ]) {
    expect(lifecycle).toContain('ON public.' + relation + '\n  FOR EACH ROW');
  }
});

test('the WhatsApp retirement lookup and context trigger use the same scope guard', () => {
  expect(lifecycle).toContain('public.retention_job_scope_matches_v1(context, p_org, p_client)');
  expect(lifecycle).toContain('public.retention_job_scope_matches_v1(v_context, organization_id, client_id)');
  expect(lifecycle).toMatch(/AFTER INSERT OR UPDATE OF call_type, context ON public\.outbound_calls\s+FOR EACH ROW WHEN \(NEW\.call_type = 'comms_whatsapp'/);
});

test('sibling review locks the lead before testing even unchanged ownership', () => {
  const previousScope = lifecycle.split("IF TG_OP <> 'INSERT' AND OLD.resource_type = 'marketing_lead_request' THEN")[1]
    .split('END IF;')[0];
  expect(previousScope).toMatch(/WHERE id = OLD\.resource_id FOR UPDATE;[\s\S]+retention_review_org_id = OLD\.organization_id/);
});

test('the exact dispatch result is locked with the task and invalidated on withdrawal', () => {
  const query = lifecycle.split('JOIN public.workflow_binding_dispatches d')[1].split(';')[0];
  expect(query).toContain("workflow_binding_dispatch_step_result_v1(to_jsonb(d))->>'task_id' = t.id::text");
  expect(query).toContain('FOR UPDATE OF t FOR SHARE OF d');
  expect(lifecycle).toContain('retention_dispatch_id = OLD.id');
  expect(lifecycle).toMatch(/step_operation_result, inline_progress_result, workflow_run_id\s+OR DELETE ON public\.workflow_binding_dispatches/);
});

test('legacy clocks need a fresh confirmation before eligibility or an idempotent return', () => {
  expect(lifecycle).toMatch(/state_column = 'retention_confirmed', state_values = ARRAY\['true'\][^;]+WHERE rule_key IN \('staff_contacts','field_incidents'\)/);
  expect(lifecycle).toContain('SELECT retention_confirmed AND retention_closed_at IS NOT NULL INTO v_confirmed');
  expect(lifecycle).toContain('SELECT retention_confirmed AND retention_closed_at IS NOT NULL AND investigation_decision_id = p_decision');
});
