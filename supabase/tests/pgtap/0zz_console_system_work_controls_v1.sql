BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
SELECT plan(98);
SELECT has_table('public', 'system_work_queue_items', 'queue projection exists');
SELECT has_table('public', 'system_work_action_log', 'append-only action ledger exists');
SELECT has_function('public', 'ui_system_work_v1', ARRAY['jsonb'], 'redacted projection function exists');
SELECT has_function('public', 'ui_system_work_action_v1', ARRAY['jsonb'], 'idempotent control function exists');
SELECT has_function('public', 'check_throttle', ARRAY['text'], 'worker eligibility gate exists');
SELECT has_function('public', 'system_work_live_queue_v1', ARRAY['uuid','text','uuid'], 'canonical queue projection exists');
SELECT has_function('public', 'system_work_apply_source_action_v1', ARRAY['text', 'uuid', 'text', 'text'], 'canonical queue action helper exists');
SELECT function_privs_are(ns::name, fn::name, ARRAY['jsonb'], 'authenticated', ARRAY['EXECUTE'], ns || '.' || fn || ' is callable')
FROM unnest(ARRAY['public','api']) ns CROSS JOIN unnest(ARRAY['ui_system_work_v1','ui_system_work_action_v1']) fn;
SELECT ok(NOT has_table_privilege('authenticated', 'public.system_work_queue_items', 'SELECT'), 'authenticated cannot read raw queue rows');
SELECT ok(NOT has_table_privilege('authenticated', 'public.system_work_worker_state', 'SELECT'), 'authenticated cannot read global worker state');
SELECT ok(NOT has_table_privilege('authenticated', 'public.system_work_action_log', 'SELECT'), 'authenticated cannot read action log details');
SELECT ok(NOT has_function_privilege('authenticated', 'public.system_work_live_queue_v1(uuid,text,uuid)'::regprocedure, 'EXECUTE'), 'raw projection is not callable by authenticated clients');
SELECT ok(position('payload' in pg_get_functiondef('public.ui_system_work_v1(jsonb)'::regprocedure)) = 0, 'projection does not expose raw payload');
SELECT ok(position('reason_detail' in pg_get_functiondef('public.ui_system_work_v1(jsonb)'::regprocedure)) = 0, 'projection does not expose raw reason detail');
SELECT ok(position('q.*' in pg_get_functiondef('public.ui_system_work_v1(jsonb)'::regprocedure)) = 0, 'projection selects an explicit redacted column set');
SELECT ok(position('WHERE v_platform' in pg_get_functiondef('public.ui_system_work_v1(jsonb)'::regprocedure)) > 0, 'worker state is platform-only');
SELECT ok(position('idempotency_key' in pg_get_functiondef('public.ui_system_work_action_v1(jsonb)'::regprocedure)) > 0, 'control requires idempotency key');
SELECT ok(position('dedupe_scope' in pg_get_functiondef('public.ui_system_work_action_v1(jsonb)'::regprocedure)) > 0, 'control scopes idempotency to the resource boundary');
SELECT ok(position('ON CONFLICT (dedupe_scope, idempotency_key) DO NOTHING' in pg_get_functiondef('public.ui_system_work_action_v1(jsonb)'::regprocedure)) > 0, 'concurrent actions are atomically deduplicated');
SELECT ok(position('system_work_apply_source_action_v1' in pg_get_functiondef('public.ui_system_work_action_v1(jsonb)'::regprocedure)) > 0, 'item controls call the canonical action helper');
SELECT ok(position('An item or a complete source is required' in pg_get_functiondef('public.ui_system_work_action_v1(jsonb)'::regprocedure)) > 0, 'unbound projection rows fail closed');
SELECT ok(position('system_work_worker_state' in pg_get_functiondef('public.check_throttle(text)'::regprocedure)) > 0, 'check_throttle reads the SystemWork pause state');
SELECT ok(position('Worker paused by SystemWork operator' in pg_get_functiondef('public.check_throttle(text)'::regprocedure)) > 0, 'paused workers are ineligible');
SELECT ok(position('app.force_worker' in pg_get_functiondef('public.check_throttle(text)'::regprocedure)) > 0, 'worker cadence force override remains present');
SELECT ok(position('source_kind' in pg_get_functiondef('public.system_work_live_queue_v1(uuid,text,uuid)'::regprocedure)) > 0, 'projection rows carry canonical source binding');
SELECT ok(position(source_table in pg_get_functiondef('public.system_work_live_queue_v1(uuid,text,uuid)'::regprocedure)) > 0,
  'live projection reads ' || source_table)
FROM unnest(ARRAY['domain_events','webhook_inbox','outbound_calls','label_jobs','workflow_trigger_fires']) source_table;
SELECT ok(position('enqueue_ops_quarantine' in pg_get_functiondef('public.system_work_apply_source_action_v1(text, uuid, uuid, text, text)'::regprocedure)) > 0, 'quarantine uses canonical quarantine ledger');
SELECT ok(position('organization_id' in pg_get_functiondef('public.system_work_apply_source_action_v1(text, uuid, text, text)'::regprocedure)) > 0, 'canonical action helper resolves tenant ownership');
SELECT is((SELECT provolatile::text FROM pg_proc WHERE oid = 'public.ui_system_work_v1(jsonb)'::regprocedure),
  's', 'neither platform nor tenant reads may write');
SELECT is((SELECT provolatile::text FROM pg_proc WHERE oid = 'public.system_work_live_queue_v1(uuid,text,uuid)'::regprocedure),
  's', 'the underlying projection is read-only');
SELECT ok(NOT has_function_privilege('authenticated', 'public.system_work_apply_source_action_v1(text,uuid,uuid,text,text)', 'EXECUTE'),
  'authenticated cannot invoke the canonical helper directly');
SELECT ok(has_function_privilege('service_role', 'public.system_work_apply_source_action_v1(text,uuid,uuid,text,text)', 'EXECUTE'),
  'service role retains the canonical helper');
SELECT ok(position('INSERT INTO public.system_work_queue_items' in pg_get_functiondef('public.ui_system_work_v1(jsonb)'::regprocedure)) = 0, 'tenant-capable read contains no projection writes');
SELECT has_function('public', 'system_work_apply_source_action_v1', ARRAY['text', 'uuid', 'uuid', 'text', 'text'], 'organization-scoped canonical action helper exists');
SELECT ok(position('WHERE organization_id = v_org' in pg_get_functiondef('public.ui_system_work_action_v1(jsonb)'::regprocedure)) > 0,
  'projection action updates are organization-scoped');
SELECT ok(position('ON CONFLICT (organization_id, source_kind, source_id) DO NOTHING' in pg_get_functiondef('public.ui_system_work_action_v1(jsonb)'::regprocedure)) > 0,
  'projection upserts use the organization-scoped queue key');
SELECT ok(position('organization_id = p_organization_id' in pg_get_functiondef('public.system_work_apply_source_action_v1(text, uuid, uuid, text, text)'::regprocedure)) > 0,
  'canonical source lookup is organization-scoped');
SELECT ok(position('''jobs'', v_jobs' in pg_get_functiondef('public.ui_system_work_v1(jsonb)'::regprocedure)) > 0,
  'platform reads preserve scheduled-job data');

CREATE TEMP TABLE system_work_collision_ids ON COMMIT DROP AS
SELECT gen_random_uuid() AS organization_a, gen_random_uuid() AS organization_b, gen_random_uuid() AS source_id;
SET LOCAL app.organization_onboarding_source = 'provision_demo_accounts_v1';
CREATE TEMP TABLE label_fixtures AS
SELECT org, gen_random_uuid() AS client, gen_random_uuid() AS shipment, gen_random_uuid() AS template, source_id
FROM system_work_collision_ids CROSS JOIN LATERAL unnest(ARRAY[organization_a, organization_b]) org;
INSERT INTO public.organizations (id, name, slug)
SELECT org, 'SystemWork collision ' || org, 'system-work-' || left(org::text, 8) FROM label_fixtures;
INSERT INTO public.clients (id, organization_id, name, slug, status)
SELECT client, org, 'Synthetic', 'sw-' || client, 'active' FROM label_fixtures;
INSERT INTO public.shipments (id, organization_id, client_id, tracking_number, service_type, status)
SELECT shipment, org, client, 'SW-' || left(shipment::text, 8), 'delivery', 'pending' FROM label_fixtures;
INSERT INTO public.label_template_specs (id, organization_id, template_key, version, template_scope_type, template_scope_id, renderer_config, asset_refs)
SELECT template, org, 'sw_label', 1, 'tenant', org,
  '{"page":{"width_mm":100,"height_mm":150,"dpi":203},"barcode":{"type":"CODE128","value_path":"box.barcode"}}', '[]'
FROM label_fixtures;
INSERT INTO public.label_jobs (id, organization_id, client_id, shipment_id, label_type, template_id, template_version,
  template_snapshot, status, attempts, max_attempts, job_purpose, idempotency_key)
SELECT source_id, org, client, shipment, 'shipping', template, 1, '{}', 'failed', 3, 3, 'primary', 'sw-' || org FROM label_fixtures;
SELECT is((SELECT count(DISTINCT id)::integer FROM public.system_work_live_queue_v1(NULL, 'label_job',
  (SELECT source_id FROM system_work_collision_ids))), 2, 'colliding jobs get distinct handles');
SELECT throws_ok(
  format('SELECT public.system_work_apply_source_action_v1(%L, %L, %L, %L)',
    'label_job', (SELECT source_id FROM system_work_collision_ids), 'retry', 'collision test'),
  '42501', NULL, 'source-only actions fail closed when the source id is ambiguous');
SELECT is((SELECT count(*)::integer FROM public.label_jobs q, system_work_collision_ids c
  WHERE q.id = c.source_id AND q.status = 'failed'), 2,
  'ambiguous source actions leave both organizations unchanged');
-- Exercise the authenticated API over a real canonical failure and a conflicting ledger entry.
INSERT INTO auth.users (id) SELECT source_id FROM system_work_collision_ids;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT source_id, organization_a, source_id || '@example.test', 'Synthetic owner', 'super_admin', 'active', 'tenant'
FROM system_work_collision_ids ON CONFLICT (id) DO UPDATE SET organization_id = EXCLUDED.organization_id,
  user_type = EXCLUDED.user_type, status = EXCLUDED.status, access_scope_type = EXCLUDED.access_scope_type;
INSERT INTO public.domain_events (id, organization_id, event_type, status, payload)
SELECT source_id, organization_a, 'shipment.synthetic', 'failed', '{"private":"never-return"}'
FROM system_work_collision_ids;
SELECT public.enqueue_ops_quarantine(organization_b, 'domain_event', source_id, 'collision')
FROM system_work_collision_ids;
SELECT throws_ok(format('SELECT public.system_work_apply_source_action_v1(%L,%L,%L,%L,%L)',
  'domain_event', source_id, organization_a, 'quarantine', 'test'), '42501', 'Quarantine ownership mismatch',
  'a conflicting quarantine entry blocks the action') FROM system_work_collision_ids;
SELECT is((SELECT event_count FROM public.ops_quarantine JOIN system_work_collision_ids ON resource_id = source_id),
  1, 'the foreign ledger is unchanged');
SELECT is((SELECT status FROM public.domain_events JOIN system_work_collision_ids ON id = source_id),
  'failed', 'the blocked action leaves the canonical record unchanged');

UPDATE public.ops_quarantine SET status = 'dismissed' WHERE resource_id = (SELECT source_id FROM system_work_collision_ids);
SELECT set_config('request.jwt.claim.sub', source_id::text, true),
  set_config('request.jwt.claim.role', 'authenticated', true),
  set_config('request.jwt.claims', jsonb_build_object('sub', source_id, 'role', 'authenticated')::text, true)
FROM system_work_collision_ids;
GRANT SELECT ON system_work_collision_ids TO authenticated;
CREATE FUNCTION pg_temp.retry_work() RETURNS jsonb LANGUAGE sql AS $$
  SELECT api.ui_system_work_action_v1(jsonb_build_object('source_kind', 'domain_event', 'source_id', source_id,
    'action', 'retry', 'reason', 'synthetic retry', 'idempotency_key', 'same-intent')) FROM system_work_collision_ids
$$;
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT api.ui_system_work_action_v1('{"action":"pause_worker","worker_name":"domain_events_worker",
  "reason":"test","idempotency_key":"pause"}')$$, '42501', NULL, 'tenant cannot pause a worker');
SELECT throws_ok('SELECT * FROM public.system_work_queue_items', '42501', NULL, 'raw reads fail');
SELECT is(api.ui_system_work_v1('{}')->'workers', '[]'::jsonb, 'tenant cannot read global worker state');
SELECT throws_ok(format('SELECT api.ui_system_work_v1(%L)', jsonb_build_object('organization_id', org)),
  '42501', NULL, 'tenant cannot select ' || CASE WHEN org = organization_a THEN 'its own' ELSE 'another' END || ' organization')
FROM system_work_collision_ids CROSS JOIN LATERAL unnest(ARRAY[organization_a, organization_b]) org;
SELECT is(jsonb_array_length(api.ui_system_work_v1('{"queue_key":"labels"}')->'dlq'), 1,
  'tenant sees only its own matching label');
SELECT throws_ok(format('SELECT api.ui_system_work_action_v1(%L)', jsonb_build_object('source_kind', 'label_job',
  'source_id', source_id, 'organization_id', organization_b, 'action', 'retry', 'reason', 'test',
  'idempotency_key', 'foreign')), '42501', NULL, 'tenant cannot select another organization') FROM system_work_collision_ids;
SELECT throws_ok(format('SELECT api.ui_system_work_action_v1(%L)', jsonb_build_object('source_kind', 'label_job',
  'source_id', source_id, 'action', 'retry', 'reason', 'test', 'idempotency_key', 'collision')),
  '42501', NULL, 'ambiguous job cannot be retried even within one tenant') FROM system_work_collision_ids;
SELECT is(api.ui_system_work_v1('{"queue_key":"requests"}') #>> '{dlq,0,source_id}', auth.uid()::text,
  'a failure is visible before any platform visit');
SELECT ok(api.ui_system_work_v1('{}')::text NOT LIKE '%never-return%', 'canonical payload is redacted');
SELECT is(api.ui_system_work_action_v1(jsonb_build_object('item_id',
  api.ui_system_work_v1('{"queue_key":"requests"}') #>> '{dlq,0,id}', 'action','quarantine',
  'reason','synthetic hold','idempotency_key','hold'))->>'status', 'quarantine_applied', 'item handles resolve without a sync');
SELECT is(api.ui_system_work_v1('{"queue_key":"requests"}') #>> '{dlq,0,status}', 'quarantined', 'the open ledger is visible');
SELECT is(pg_temp.retry_work()->>'status', 'retry_applied', 'tenant retry reaches the canonical event');
SELECT is(pg_temp.retry_work()->>'status', 'already_applied', 'same intent replays after state change');
SELECT is(api.ui_system_work_action_v1(jsonb_build_object('source_kind', 'domain_event', 'source_id', source_id,
  'action', 'retry', 'reason', 'test', 'idempotency_key', 'different')) #>> '{error,code}',
  'item_not_retryable', 'another intent cannot revive a queued event') FROM system_work_collision_ids;
RESET ROLE;
SELECT is((SELECT status FROM public.domain_events JOIN system_work_collision_ids ON id = source_id),
  'pending', 'worker can claim the retried event');
SELECT is((SELECT count(*)::integer FROM public.system_work_action_log WHERE idempotency_key = digest('same-intent','sha256')),
  1, 'retry writes one audit entry');
SELECT is((SELECT count(*)::int FROM public.lease_label_jobs(organization_a, 60, 1)), 0,
  'blocked retries leave no claimable job') FROM system_work_collision_ids;
UPDATE public.label_jobs SET status = 'pending', max_attempts = 4
WHERE id = auth.uid() AND organization_id = (SELECT organization_a FROM system_work_collision_ids);
SELECT is((SELECT count(*)::int FROM public.lease_label_jobs(organization_a, 60, 1)), 0,
  'a failed sibling in another organization blocks even a scoped batch claim') FROM system_work_collision_ids;
UPDATE public.label_jobs SET status = 'pending', max_attempts = 4, scheduled_at = '-infinity' WHERE id = auth.uid();
SELECT is((SELECT count(*)::int FROM public.lease_label_jobs(organization_a, 60, 1)), 0,
  'two eligible siblings block scoped leasing') FROM system_work_collision_ids;
INSERT INTO public.label_jobs (id, organization_id, client_id, shipment_id, label_type, template_id, template_version,
  template_snapshot, job_purpose, idempotency_key, scheduled_at)
SELECT template, org, client, shipment, 'shipping', template, 1, '{}', 'primary', 'peer', 'epoch'
FROM label_fixtures WHERE org = (SELECT organization_a FROM system_work_collision_ids);
SELECT is((SELECT id FROM public.lease_label_jobs(NULL,60,1)), template, 'global batch skips collisions before LIMIT')
FROM label_fixtures WHERE org = (SELECT organization_a FROM system_work_collision_ids);
SELECT is((SELECT count(*)::int FROM public.label_jobs WHERE id = auth.uid() AND status = 'pending' AND attempts = 3),
  2, 'neither eligible sibling was leased');
UPDATE public.label_jobs SET status = 'failed', max_attempts = 3, scheduled_at = now()
WHERE id = auth.uid() AND organization_id = (SELECT organization_b FROM system_work_collision_ids);
UPDATE public.label_jobs SET id = gen_random_uuid()
WHERE id = auth.uid() AND organization_id = (SELECT organization_a FROM system_work_collision_ids);
SELECT is((SELECT count(*)::int FROM public.lease_label_jobs(organization_a, 60, 1)), 1,
  'the renderer can claim the rekeyed job') FROM system_work_collision_ids;
SELECT is((SELECT status FROM public.label_jobs WHERE id = source_id AND organization_id = organization_b),
  'failed', 'the renderer leaves the colliding job alone') FROM system_work_collision_ids;
SELECT is(api.ui_system_work_v1('{"status":"queued"}') #>> '{dlq,0,source_id}', auth.uid()::text, 'explicit queue view lists requests');
SELECT is(api.ui_system_work_v1('{"queue_key":"requests"}')->'dlq', '[]'::jsonb, 'default failure view omits pending work');
SELECT is(api.ui_system_work_v1('{"queue_key":"requests"}') #>> '{queues,0,waiting}', '1', 'retry is visible immediately');
UPDATE public.users SET access_scope_type = 'platform' WHERE id = auth.uid();
SET LOCAL ROLE authenticated;
SELECT is(api.ui_system_work_v1(jsonb_build_object('organization_id', organization_b, 'queue_key', 'labels',
  'status', 'failed')) #>> '{dlq,0,organization_id}', organization_b::text, 'platform can select the other tenant') FROM system_work_collision_ids;
SELECT is(api.ui_system_work_v1(jsonb_build_object('organization_id', organization_a, 'queue_key', 'labels',
  'status', 'failed'))->'queues', '[]'::jsonb, 'neither a foreign failure nor an own running label counts') FROM system_work_collision_ids;
SELECT is(jsonb_typeof(api.ui_system_work_v1('{}')->'jobs'), 'array', 'platform reads include scheduled jobs');
SELECT throws_ok($$SELECT api.ui_system_work_action_v1('{"action":"pause_worker","worker_name":"label_job_renderer",
  "reason":"test","idempotency_key":"invalid"}')$$, '22023', NULL, 'unsupported renderer pauses are refused');
SELECT is(api.ui_system_work_action_v1('{"action":"pause_worker","worker_name":"domain_events_worker",
  "reason":"test","idempotency_key":"pause"}')->>'status', 'pause_worker_applied', 'platform can pause a worker');
RESET ROLE;
SET LOCAL app.force_worker = 'domain_events_worker';
SELECT is((SELECT should_run FROM public.check_throttle('domain_events_worker')), false, 'pause overrides force');
SELECT is(public.run_domain_events_worker()->>'status', 'throttled', 'a paused invocation does not dispatch');
SELECT is((SELECT status FROM public.domain_events WHERE id = auth.uid()), 'pending', 'no claim during pause');
SET LOCAL ROLE authenticated;
SELECT is(api.ui_system_work_action_v1('{"action":"resume_worker","worker_name":"domain_events_worker",
  "reason":"test","idempotency_key":"resume"}')->>'status', 'resume_worker_applied', 'platform can resume a worker');
SELECT is(api.ui_system_work_action_v1(jsonb_build_object('action','policy_upsert','scope_id',organization_a,
  'queue_key','requests','max_inflight',7,'reason','test','idempotency_key','policy'))->>'status',
  'policy_upsert_applied', 'policy defaults to tenant scope') FROM system_work_collision_ids;
SELECT ok(api.ui_system_work_v1(jsonb_build_object('organization_id', organization_a, 'queue_key', 'requests',
  'status', 'dlq'))->'policies' @> jsonb_build_array(jsonb_build_object('scope_type','tenant','scope_id',organization_a,
  'queue_key','requests','max_inflight',7,'max_per_minute',600,'enabled',true)), 'editing survives an empty status filter')
FROM system_work_collision_ids;
SELECT ok(NOT EXISTS (SELECT FROM jsonb_array_elements(api.ui_system_work_v1(jsonb_build_object('organization_id',
  organization_b))->'policies') p WHERE p->>'scope_id' = organization_a::text), 'filter excludes other tenant policies') FROM system_work_collision_ids;
RESET ROLE;
SELECT is((SELECT reason FROM public.check_throttle('domain_events_worker')), 'forced', 'resume restores force');
SELECT is((public.system_work_resolve_policy_v1('requests',organization_a)).max_inflight, 7,
  'resolver returns the tenant limit') FROM system_work_collision_ids;
SELECT public.run_domain_events_worker();
SELECT isnt((SELECT status FROM public.domain_events WHERE id = auth.uid()), 'pending', 'dispatch resumes');
-- The newer failure in A must not displace any of B's rows.
UPDATE public.domain_events SET status = 'failed' WHERE id = auth.uid();
INSERT INTO public.domain_events (organization_id,event_type,status,created_at)
SELECT organization_b, 'shipment.page', 'failed', now() - n * interval '1 second'
FROM system_work_collision_ids CROSS JOIN generate_series(1,1001) n;
SET LOCAL ROLE authenticated;
SELECT is(jsonb_build_array(jsonb_array_length(r->'dlq'), r #> '{queues,0,failed}', r #> '{dlq,0,organization_id}'),
  jsonb_build_array(1000, 1001, organization_b), 'scope precedes the page limit and counts include the entire selected queue')
FROM system_work_collision_ids, api.ui_system_work_v1(jsonb_build_object('organization_id', organization_b,
  'queue_key', 'requests', 'status', 'failed')) r;
RESET ROLE;
UPDATE public.domain_events SET status = 'completed' WHERE id = auth.uid();
UPDATE public.users SET access_scope_type = 'tenant' WHERE id = auth.uid();
SET LOCAL ROLE authenticated;
SELECT is(api.ui_system_work_v1('{"queue_key":"requests"}')->'queues', '[]'::jsonb, 'completed work leaves the live queue');
SELECT is(pg_temp.retry_work()->>'status', 'already_applied', 'the key still replays after completion');
RESET ROLE;
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true),
  set_config('request.jwt.claim.role', 'service_role', true), set_config('request.jwt.claim.sub', '', true);
INSERT INTO public.organization_lifecycle (organization_id,status)
SELECT organization_a, 'closed' FROM system_work_collision_ids ON CONFLICT (organization_id) DO UPDATE SET status = 'closed';
SELECT public.tenant_erase_batch_v1(organization_a) FROM system_work_collision_ids;
SELECT ok(NOT EXISTS (SELECT FROM auth.users WHERE id = (SELECT source_id FROM system_work_collision_ids)),
  'erasure deletes the account after tenant and platform actions');
SELECT is((SELECT count(*)::int FROM public.system_work_action_log WHERE actor_user_id = (SELECT source_id FROM system_work_collision_ids)
  AND reason_digest = digest('synthetic retry','sha256')), 1, 'the immutable receipt survives without retaining the operator text');
SELECT * FROM finish();
ROLLBACK;
