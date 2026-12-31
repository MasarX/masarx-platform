BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
SELECT plan(68);
SELECT has_table('public', 'system_work_queue_items', 'queue projection exists');
SELECT has_table('public', 'system_work_action_log', 'append-only action ledger exists');
SELECT has_function('public', 'ui_system_work_v1', ARRAY['jsonb'], 'redacted projection function exists');
SELECT has_function('public', 'ui_system_work_action_v1', ARRAY['jsonb'], 'idempotent control function exists');
SELECT has_function('public', 'check_throttle', ARRAY['text'], 'worker eligibility gate exists');
SELECT has_function('public', 'system_work_sync_queue_projection_v1', ARRAY[]::text[], 'canonical queue projection sync exists');
SELECT has_function('public', 'system_work_apply_source_action_v1', ARRAY['text', 'uuid', 'text', 'text'], 'canonical queue action helper exists');
SELECT function_privs_are('public', 'ui_system_work_v1', ARRAY['jsonb'], 'authenticated', ARRAY['EXECUTE'], 'read is callable');
SELECT function_privs_are('public', 'ui_system_work_action_v1', ARRAY['jsonb'], 'authenticated', ARRAY['EXECUTE'], 'control is callable');
SELECT ok(NOT has_table_privilege('authenticated', 'public.system_work_queue_items', 'SELECT'), 'authenticated cannot read raw queue rows');
SELECT ok(NOT has_table_privilege('authenticated', 'public.system_work_worker_state', 'SELECT'), 'authenticated cannot read global worker state');
SELECT ok(NOT has_table_privilege('authenticated', 'public.system_work_action_log', 'SELECT'), 'authenticated cannot read action log details');
SELECT ok(NOT has_function_privilege('authenticated', 'public.system_work_redact_payload_v1(public.system_work_queue_items)'::regprocedure, 'EXECUTE'), 'raw redaction helper is not callable by authenticated clients');
SELECT ok(position('payload' in pg_get_functiondef('public.ui_system_work_v1(jsonb)'::regprocedure)) = 0, 'projection does not expose raw payload');
SELECT ok(position('reason_detail' in pg_get_functiondef('public.ui_system_work_v1(jsonb)'::regprocedure)) = 0, 'projection does not expose raw reason detail');
SELECT ok(position('q.*' in pg_get_functiondef('public.ui_system_work_v1(jsonb)'::regprocedure)) = 0, 'projection selects an explicit redacted column set');
SELECT ok(position('WHERE v_platform' in pg_get_functiondef('public.ui_system_work_v1(jsonb)'::regprocedure)) > 0, 'worker state is platform-only');
SELECT ok(position('idempotency_key' in pg_get_functiondef('public.ui_system_work_action_v1(jsonb)'::regprocedure)) > 0, 'control requires idempotency key');
SELECT ok(position('dedupe_scope' in pg_get_functiondef('public.ui_system_work_action_v1(jsonb)'::regprocedure)) > 0, 'control scopes idempotency to the resource boundary');
SELECT ok(position('ON CONFLICT (dedupe_scope, idempotency_key) DO NOTHING' in pg_get_functiondef('public.ui_system_work_action_v1(jsonb)'::regprocedure)) > 0, 'concurrent actions are atomically deduplicated');
SELECT ok(position('system_work_apply_source_action_v1' in pg_get_functiondef('public.ui_system_work_action_v1(jsonb)'::regprocedure)) > 0, 'item controls call the canonical action helper');
SELECT ok(position('System work item is not bound' in pg_get_functiondef('public.ui_system_work_action_v1(jsonb)'::regprocedure)) > 0, 'unbound projection rows fail closed');
SELECT ok(position('system_work_worker_state' in pg_get_functiondef('public.check_throttle(text)'::regprocedure)) > 0, 'check_throttle reads the SystemWork pause state');
SELECT ok(position('Worker paused by SystemWork operator' in pg_get_functiondef('public.check_throttle(text)'::regprocedure)) > 0, 'paused workers are ineligible');
SELECT ok(position('app.force_worker' in pg_get_functiondef('public.check_throttle(text)'::regprocedure)) > 0, 'worker cadence force override remains present');
SELECT ok(position('source_kind' in pg_get_functiondef('public.system_work_sync_queue_projection_v1()'::regprocedure)) > 0, 'projection rows carry canonical source binding');
SELECT ok(position('domain_events' in pg_get_functiondef('public.system_work_sync_queue_projection_v1()'::regprocedure)) > 0, 'requests are projected from domain_events');
SELECT ok(position('webhook_inbox' in pg_get_functiondef('public.system_work_sync_queue_projection_v1()'::regprocedure)) > 0, 'received events are projected from webhook_inbox');
SELECT ok(position('outbound_calls' in pg_get_functiondef('public.system_work_sync_queue_projection_v1()'::regprocedure)) > 0, 'messages are projected from outbound_calls');
SELECT ok(position('label_jobs' in pg_get_functiondef('public.system_work_sync_queue_projection_v1()'::regprocedure)) > 0, 'labels are projected from label_jobs');
SELECT ok(position('workflow_trigger_fires' in pg_get_functiondef('public.system_work_sync_queue_projection_v1()'::regprocedure)) > 0, 'linked runs are projected from workflow_trigger_fires');
SELECT ok(position('enqueue_ops_quarantine' in pg_get_functiondef('public.system_work_apply_source_action_v1(text, uuid, uuid, text, text)'::regprocedure)) > 0, 'quarantine uses canonical quarantine ledger');
SELECT ok(position('organization_id' in pg_get_functiondef('public.system_work_apply_source_action_v1(text, uuid, text, text)'::regprocedure)) > 0, 'canonical action helper resolves tenant ownership');
SELECT ok(position('IF v_platform THEN' in pg_get_functiondef('public.ui_system_work_v1(jsonb)'::regprocedure)) > 0, 'projection refresh is guarded by platform scope');
SELECT ok(position('IF v_platform THEN' in pg_get_functiondef('public.ui_system_work_v1(jsonb)'::regprocedure)) < position('PERFORM public.system_work_sync_queue_projection_v1()' in pg_get_functiondef('public.ui_system_work_v1(jsonb)'::regprocedure)), 'tenant-capable read cannot reach the sync without the platform guard');
SELECT ok(NOT has_function_privilege('authenticated', 'public.system_work_sync_queue_projection_v1()', 'EXECUTE'), 'authenticated cannot execute the worker-only projection sync');
SELECT ok(has_function_privilege('service_role', 'public.system_work_sync_queue_projection_v1()', 'EXECUTE'), 'service_role retains worker projection sync execution');
SELECT ok(position('INSERT INTO public.system_work_queue_items' in pg_get_functiondef('public.ui_system_work_v1(jsonb)'::regprocedure)) = 0, 'tenant-capable read contains no projection writes');
SELECT has_function('public', 'system_work_apply_source_action_v1', ARRAY['text', 'uuid', 'uuid', 'text', 'text'], 'organization-scoped canonical action helper exists');
SELECT ok(position('WHERE organization_id = v_org' in pg_get_functiondef('public.ui_system_work_action_v1(jsonb)'::regprocedure)) > 0,
  'projection action updates are organization-scoped');
SELECT ok(position('ON CONFLICT (organization_id, idempotency_key) DO UPDATE' in pg_get_functiondef('public.system_work_sync_queue_projection_v1()'::regprocedure)) > 0,
  'projection upserts use the organization-scoped queue key');
SELECT ok(position('organization_id = v_projection_org' in pg_get_functiondef('public.system_work_apply_source_action_v1(text, uuid, uuid, text, text)'::regprocedure)) > 0,
  'canonical source lookup is organization-scoped');
SELECT ok(position('''jobs'', v_jobs' in pg_get_functiondef('public.ui_system_work_v1(jsonb)'::regprocedure)) > 0,
  'platform reads preserve scheduled-job data');

SELECT function_privs_are('api', 'ui_system_work_v1', ARRAY['jsonb'], 'authenticated', ARRAY['EXECUTE'], 'read wrapper is callable');
SELECT function_privs_are('api', 'ui_system_work_action_v1', ARRAY['jsonb'], 'authenticated', ARRAY['EXECUTE'], 'action wrapper is callable');

CREATE TEMP TABLE system_work_collision_ids (
  organization_a UUID NOT NULL,
  organization_b UUID NOT NULL,
  source_id UUID NOT NULL
) ON COMMIT DROP;
INSERT INTO system_work_collision_ids
VALUES (gen_random_uuid(), gen_random_uuid(), gen_random_uuid());
SET LOCAL app.organization_onboarding_source = 'provision_demo_accounts_v1';
INSERT INTO public.organizations (id, name, slug)
SELECT organization_a, 'SystemWork collision A', 'system-work-collision-a-' || left(organization_a::text, 8)
FROM system_work_collision_ids
UNION ALL
SELECT organization_b, 'SystemWork collision B', 'system-work-collision-b-' || left(organization_b::text, 8)
FROM system_work_collision_ids;
INSERT INTO public.system_work_queue_items (
  organization_id, queue_key, worker_name, status, idempotency_key, source_kind, source_id
)
SELECT organization_a, 'labels', 'label_job_renderer', 'failed', 'collision-a', 'label_job', source_id
FROM system_work_collision_ids
UNION ALL
SELECT organization_b, 'labels', 'label_job_renderer', 'failed', 'collision-b', 'label_job', source_id
FROM system_work_collision_ids;
SELECT is((SELECT count(*)::integer FROM public.system_work_queue_items q, system_work_collision_ids c
  WHERE q.source_kind = 'label_job' AND q.source_id = c.source_id), 2,
  'the same canonical source id may have one projection per organization');
SELECT throws_ok(
  format('SELECT public.system_work_apply_source_action_v1(%L, %L, %L, %L)',
    'label_job', (SELECT source_id FROM system_work_collision_ids), 'retry', 'collision test'),
  '42501', NULL, 'source-only actions fail closed when the source id is ambiguous');
SELECT is((SELECT count(*)::integer FROM public.system_work_queue_items q, system_work_collision_ids c
  WHERE q.source_kind = 'label_job' AND q.source_id = c.source_id AND q.status = 'failed'), 2,
  'ambiguous source actions leave both organizations unchanged');
-- Exercise the authenticated API over a real canonical failure and a conflicting ledger entry.
INSERT INTO auth.users (id) SELECT source_id FROM system_work_collision_ids;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT source_id, organization_a, source_id || '@example.test', 'Synthetic owner', 'super_admin', 'active', 'tenant'
FROM system_work_collision_ids;
INSERT INTO public.domain_events (id, organization_id, event_type, status, payload)
SELECT source_id, organization_a, 'shipment.synthetic', 'failed', '{"private":"never-return"}'
FROM system_work_collision_ids;
SELECT public.system_work_sync_queue_projection_v1();
SELECT public.enqueue_ops_quarantine(organization_b, 'domain_event', source_id, 'collision')
FROM system_work_collision_ids;
SELECT throws_ok(format('SELECT public.system_work_apply_source_action_v1(%L,%L,%L,%L,%L)',
  'domain_event', source_id, organization_a, 'quarantine', 'test'), '42501', 'Quarantine ownership mismatch',
  'a conflicting quarantine entry blocks the action') FROM system_work_collision_ids;
SELECT is((SELECT event_count FROM public.ops_quarantine JOIN system_work_collision_ids ON resource_id = source_id),
  1, 'the foreign ledger is unchanged');
SELECT is((SELECT status FROM public.domain_events JOIN system_work_collision_ids ON id = source_id),
  'failed', 'the blocked action leaves the canonical record unchanged');

SELECT set_config('request.jwt.claim.sub', source_id::text, true),
  set_config('request.jwt.claim.role', 'authenticated', true),
  set_config('request.jwt.claims', jsonb_build_object('sub', source_id, 'role', 'authenticated')::text, true)
FROM system_work_collision_ids;
GRANT SELECT ON system_work_collision_ids TO authenticated;
CREATE FUNCTION pg_temp.retry_work() RETURNS jsonb LANGUAGE sql AS $$
  SELECT api.ui_system_work_action_v1(jsonb_build_object('source_kind', 'domain_event', 'source_id', source_id,
    'action', 'retry', 'reason', 'synthetic retry', 'idempotency_key', 'same-intent')) FROM system_work_collision_ids
$$;
INSERT INTO public.system_work_worker_state(worker_name, paused, reason)
VALUES ('domain_events_worker', false, 'private operator reason');
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT api.ui_system_work_action_v1('{"action":"pause_worker","worker_name":"domain_events_worker",
  "reason":"test","idempotency_key":"pause"}')$$, '42501', NULL, 'tenant cannot pause a worker');
SELECT throws_ok('SELECT payload FROM public.system_work_queue_items', '42501', NULL, 'raw reads fail');
SELECT is(api.ui_system_work_v1('{}')->'workers', '[]'::jsonb, 'tenant cannot read global worker state');
SELECT is(jsonb_array_length(api.ui_system_work_v1('{"queue_key":"labels"}')->'dlq'), 1,
  'tenant sees only its own matching label');
SELECT throws_ok(format('SELECT api.ui_system_work_action_v1(%L)', jsonb_build_object('source_kind', 'label_job',
  'source_id', source_id, 'organization_id', organization_b, 'action', 'retry', 'reason', 'test',
  'idempotency_key', 'foreign')), '42501', NULL, 'tenant cannot select another organization') FROM system_work_collision_ids;
SELECT is(pg_temp.retry_work()->>'status', 'retry_applied', 'tenant retry reaches the canonical event');
SELECT is(pg_temp.retry_work()->>'status', 'already_applied', 'same intent replays after state change');
SELECT is(api.ui_system_work_action_v1(jsonb_build_object('source_kind', 'domain_event', 'source_id', source_id,
  'action', 'retry', 'reason', 'test', 'idempotency_key', 'different')) #>> '{error,code}',
  'item_not_retryable', 'another intent cannot revive a queued event') FROM system_work_collision_ids;
RESET ROLE;
SELECT is((SELECT status FROM public.domain_events JOIN system_work_collision_ids ON id = source_id),
  'pending', 'worker can claim the retried event');
SELECT is((SELECT count(*)::integer FROM public.system_work_action_log WHERE idempotency_key = 'same-intent'),
  1, 'retry writes one audit entry');
UPDATE public.users SET access_scope_type = 'platform' WHERE id = auth.uid();
SET LOCAL ROLE authenticated;
SELECT is(jsonb_typeof(api.ui_system_work_v1('{}')->'jobs'), 'array', 'platform reads include scheduled jobs');
SELECT is(api.ui_system_work_action_v1('{"action":"pause_worker","worker_name":"domain_events_worker",
  "reason":"test","idempotency_key":"pause"}')->>'status', 'pause_worker_applied', 'platform can pause a worker');
RESET ROLE;
SET LOCAL app.force_worker = 'domain_events_worker';
SELECT is((SELECT should_run FROM public.check_throttle('domain_events_worker')), false, 'pause overrides force');
SET LOCAL ROLE authenticated;
SELECT is(api.ui_system_work_action_v1('{"action":"resume_worker","worker_name":"domain_events_worker",
  "reason":"test","idempotency_key":"resume"}')->>'status', 'resume_worker_applied', 'platform can resume a worker');
SELECT is(api.ui_system_work_action_v1(jsonb_build_object('action','policy_upsert','scope_id',organization_a,
  'queue_key','requests','max_inflight',7,'reason','test','idempotency_key','policy'))->>'status',
  'policy_upsert_applied', 'policy defaults to tenant scope') FROM system_work_collision_ids;
RESET ROLE;
SELECT is((SELECT reason FROM public.check_throttle('domain_events_worker')), 'forced', 'resume restores force');
SELECT is((public.system_work_resolve_policy_v1('requests',organization_a)).max_inflight, 7,
  'resolver returns the tenant limit') FROM system_work_collision_ids;
SELECT * FROM finish();
ROLLBACK;
