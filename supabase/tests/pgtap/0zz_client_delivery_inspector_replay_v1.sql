-- Track 3 PR 3G contract, isolation, redaction, and bounded replay checks.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(81);

SELECT has_table('public', 'client_delivery_replay_jobs', 'replay jobs table exists');
SELECT has_table('public', 'client_delivery_replay_job_items', 'replay item table exists');
SELECT ok((SELECT rowsecurity FROM pg_tables WHERE schemaname = 'public' AND tablename = 'client_delivery_replay_jobs'), 'replay jobs have RLS');
SELECT ok((SELECT rowsecurity FROM pg_tables WHERE schemaname = 'public' AND tablename = 'client_delivery_replay_job_items'), 'replay items have RLS');
SELECT ok(NOT has_table_privilege('authenticated', 'public.outbound_calls', 'SELECT'), 'authenticated cannot read raw outbound queue');
SELECT ok(NOT has_table_privilege('authenticated', 'public.webhook_inbox', 'SELECT'), 'authenticated cannot read raw inbound queue');
SELECT ok(NOT has_table_privilege('authenticated', 'public.client_delivery_replay_jobs', 'INSERT'), 'authenticated cannot write replay ledger directly');
SELECT ok(NOT has_table_privilege('authenticated', 'public.client_delivery_replay_job_items', 'UPDATE'), 'authenticated cannot mutate replay outcomes directly');
SELECT ok((SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('client_delivery_replay_jobs', 'client_delivery_replay_job_items') AND roles @> ARRAY['service_role']::name[]) = 2, 'replay ledgers have service-role policies');
SELECT is_empty($$SELECT tablename FROM public.security_rls_user_facing WHERE tablename IN
  ('client_delivery_replay_jobs','client_delivery_replay_job_items')$$,'API inventory excludes both private ledgers');
SELECT ok(to_regclass('api.client_delivery_replay_jobs') IS NULL AND to_regclass('api.client_delivery_replay_job_items') IS NULL,
  'no raw ledger is published as a view');
SELECT has_view('public', 'v_client_delivery_detail_v1', 'delivery detail projection exists');
SELECT has_function('public', 'ui_get_client_delivery_detail_v1', ARRAY['jsonb'], 'detail RPC exists');
SELECT has_function('public', 'client_delivery_replay_enqueue_v1', ARRAY['jsonb'], 'enqueue RPC exists');
SELECT has_function('public', 'client_delivery_replay_process_v1', ARRAY['uuid', 'integer'], 'bounded worker RPC exists');
SELECT has_function('public', 'ui_get_client_delivery_replay_job_v1', ARRAY['jsonb'], 'job read RPC exists');

SELECT is(public.client_delivery_redact_json_v1(input::jsonb), expected::jsonb, description) FROM (VALUES
  ('{"Authorization":"Bearer secret","API_KEY":"api-secret","Access_Token":"access-secret","Password":"password-secret","safe":"ok"}',
   '{"API_KEY":"[redacted]","Access_Token":"[redacted]","Authorization":"[redacted]","Password":"[redacted]","safe":"ok"}',
   'redaction is case-insensitive for equivalent credential keys'),
  ('{"nested":{"credential":"credential-secret","private-key":"private-secret"},"array":[{"pWd":"password-secret"}]}',
   '{"array":[{"pWd":"[redacted]"}],"nested":{"credential":"[redacted]","private-key":"[redacted]"}}','nested credential keys'),
  ('"Authorization: Bearer bearer-secret api_key=api-secret password=password-secret"',
   '"Authorization: [redacted] api_key=[redacted] password=[redacted]"','embedded credential values'),
  ('{"idempotency_key":"raw-replay-secret","safe":"ok"}','{"idempotency_key":"[redacted]","safe":"ok"}','idempotency keys')
) cases(input,expected,description);
SELECT ok(def ~ 'redact_sensitive_url' AND def ~* 'client_secret' AND def ~* 'x-api-key','URL projection uses canonical redaction')
FROM pg_get_viewdef('public.v_client_delivery_detail_v1'::regclass, true) def;
SELECT ok(NOT has_function_privilege('authenticated','public.client_delivery_replay_process_v1(uuid,integer)','execute')
  AND has_function_privilege('service_role','public.client_delivery_replay_process_v1(uuid,integer)','execute'), 'only trusted workers may process');
SELECT ok(NOT has_function_privilege('anon','api.client_delivery_replay_enqueue_v1(jsonb)','execute'), 'anonymous enqueue denied');
SELECT throws_ok($$SELECT public.client_delivery_replay_process_v1(gen_random_uuid(),NULL)$$, '22023', NULL, 'null batch cannot remove the limit');
SELECT throws_ok($$SELECT public.client_delivery_replay_process_v1(gen_random_uuid(),26)$$, '22023', NULL, 'worker maximum is 25');
SELECT ok(NOT (pg_get_functiondef('public.client_delivery_replay_process_v1(uuid, integer)'::regprocedure) ~ 'raw_payload'), 'replay audit path never records the raw inbound payload');
SELECT ok(NOT (pg_get_viewdef('public.v_client_delivery_detail_v1'::regclass, true) ~ 'auth_token|raw_payload[^)]*::text'), 'delivery projection has no raw token or payload bypass');
SELECT ok(EXISTS (SELECT FROM public.audit_redaction_rules WHERE table_schema='public' AND table_name='client_delivery_replay_jobs'
  AND mode='denylist' AND columns @> ARRAY['idempotency_key']::text[]),'replay job audit snapshots denylist the idempotency key');
SELECT is(public.audit_redact_row('public','client_delivery_replay_jobs','{"idempotency_key":"raw-replay-secret","status":"queued"}'::jsonb),
  '{"idempotency_key":"[REDACTED]","status":"queued"}'::jsonb,'audit-safe projection redacts the replay idempotency key');

-- Synthetic clients 2 and 3 share a tenant. Client 4 belongs to tenant 5.
CREATE FUNCTION pg_temp.i(integer) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$ SELECT md5('delivery-test-' || $1)::uuid $$;
SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO public.organizations (id, name, slug)
SELECT pg_temp.i(n), 'Inspector '||n, 'inspector-'||n FROM unnest(ARRAY[1,5]) n;
SELECT set_config('app.organization_onboarding_source', '', true);
INSERT INTO public.clients (id, organization_id, name, slug, status)
SELECT pg_temp.i(n), pg_temp.i(org), 'Client '||n, 'inspector-'||n, 'active' FROM (VALUES (2,1),(3,1),(4,5)) t(n,org);
INSERT INTO public.users(id,organization_id,email,full_name,user_type,status,access_scope_type,access_scope_id)
SELECT pg_temp.i(n), pg_temp.i(org), 'inspector-'||n||'@example.test', 'Inspector '||n, kind,'active',scope,pg_temp.i(client)
FROM (VALUES (21,1,'super_admin','client',2),(22,1,'super_admin','client',3),(23,5,'super_admin','tenant',NULL),
             (24,1,'driver','tenant',NULL),(25,1,'super_admin','tenant',NULL),(26,1,'client_admin','client',2)) t(n,org,kind,scope,client);
INSERT INTO public.outbound_calls (id, call_type, target_type, target_id, method, url, status, context, headers)
SELECT pg_temp.i(n), 'client_webhook','client',pg_temp.i(client),'POST',
 'https://client.example.test/hook?API_KEY=api-secret&safe=keep&Access-Token=access-secret&Password=password-secret&client%5Fsecret=client-secret&x%2Dapi%2Dkey=x-api-secret#token=hidden',
 status, jsonb_build_object('operation_template_id',pg_temp.i(90)), '{"Idempotency-Key":"sensitive","Accept":"application/json"}'
FROM (VALUES (11,2,'permanently_failed'),(12,2,'pending'),(13,2,'completed'),(14,3,'pending'),(15,4,'pending'),
             (16,2,'pending'),(17,2,'pending')) t(n,client,status);

CREATE FUNCTION pg_temp.actor(n integer) RETURNS void LANGUAGE plpgsql AS $$
DECLARE jwt_role text := CASE WHEN n IS NULL THEN 'service_role' ELSE 'authenticated' END;
BEGIN
  PERFORM set_config('request.jwt.claim.sub',COALESCE(pg_temp.i(n)::text,''),true),
    set_config('request.jwt.claim.role',jwt_role,true),
    set_config('request.jwt.claims',jsonb_build_object('sub',pg_temp.i(n),'role',jwt_role)::text,true);
END $$;
CREATE FUNCTION pg_temp.args(VARIADIC ids integer[]) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('idempotency_key','replay-secret','items',
    jsonb_agg(jsonb_build_object('delivery_id',pg_temp.i(n),'direction','outbound'))) FROM unnest(ids) n
$$;
CREATE FUNCTION pg_temp.job() RETURNS uuid LANGUAGE sql AS $$ SELECT current_setting('test.replay_job')::uuid $$;
CREATE FUNCTION pg_temp.read_job() RETURNS jsonb LANGUAGE sql AS $$
  SELECT api.ui_get_client_delivery_replay_job_v1(jsonb_build_object('job_id',pg_temp.job()))->'job'
$$;
SELECT pg_temp.actor(26);
SET LOCAL ROLE authenticated;
SELECT is(api.ui_get_client_delivery_detail_v1(jsonb_build_object('delivery_id',pg_temp.i(11)))#>>'{delivery,status}',
  'permanently_failed','read-only client sees its own delivery');
SELECT throws_ok($$SELECT api.client_delivery_replay_enqueue_v1(pg_temp.args(11))$$,'42501',NULL,'read-only client cannot enqueue');
SELECT pg_temp.actor(21);
SELECT is(api.ui_get_client_delivery_detail_v1(jsonb_build_object('delivery_id',pg_temp.i(11)))#>>'{delivery,request_url}',
  'https://client.example.test/hook?API_KEY=REDACTED&safe=keep&Access-Token=REDACTED&Password=REDACTED&client%5Fsecret=REDACTED&x%2Dapi%2Dkey=REDACTED',
  'authenticated inspector preserves safe query values while masking credential variants');
SELECT is(api.ui_get_client_delivery_detail_v1(jsonb_build_object('delivery_id',pg_temp.i(11)))#>'{delivery,request_headers}',
  '{"Accept":"application/json"}'::jsonb, 'idempotency header stays private');
SELECT throws_ok($$SELECT api.client_delivery_replay_enqueue_v1('{"idempotency_key":"missing"}')$$,'22023',NULL,'missing items denied');
SELECT throws_ok($$SELECT api.client_delivery_replay_enqueue_v1(pg_temp.args(11,11))$$,'22023',NULL,'duplicate denied');
SELECT throws_ok($$SELECT api.client_delivery_replay_enqueue_v1(pg_temp.args(VARIADIC ARRAY(SELECT generate_series(1,101))))$$,
  '22023',NULL,'over 100 items denied');
SELECT set_config('test.replay_job',api.client_delivery_replay_enqueue_v1(pg_temp.args(11,12,13,16))->>'job_id',true);
SELECT ok(pg_temp.job() IS NOT NULL,'the first enqueue generates a job UUID');
SELECT is(pg_temp.read_job()->>'status','queued','first authenticated enqueue creates a readable job');
SELECT is(api.client_delivery_replay_enqueue_v1(pg_temp.args(16,13,12,11))->>'job_id',pg_temp.job()::text,'reordered retry returns same job');
SELECT throws_ok($$SELECT api.client_delivery_replay_enqueue_v1(pg_temp.args(11,12,13,17))$$,'22023',NULL,'different equal-size set denied');
SELECT throws_ok($$SELECT api.client_delivery_replay_enqueue_v1(pg_temp.args(11,14))$$,'42501',NULL,'other client item denied before key lookup');
SELECT pg_temp.actor(22);
SELECT throws_ok($$SELECT api.client_delivery_replay_enqueue_v1(pg_temp.args(14))$$,'22023',NULL,'another client cannot retrieve job by key');
SELECT throws_ok($$SELECT pg_temp.read_job()$$,'P0002',NULL,'other client cannot read job');
SELECT throws_ok($$SELECT api.ui_get_client_delivery_detail_v1(jsonb_build_object('delivery_id',pg_temp.i(11)))$$,'P0002',NULL,'other client cannot read detail');
SELECT pg_temp.actor(23);
SELECT throws_ok($$SELECT api.client_delivery_replay_enqueue_v1(pg_temp.args(11))$$,'42501',NULL,'other tenant denied');
SELECT throws_ok($$SELECT pg_temp.read_job()$$,'P0002',NULL,'other tenant cannot read job');
SELECT throws_ok($$SELECT api.ui_get_client_delivery_detail_v1(jsonb_build_object('delivery_id',pg_temp.i(11)))$$,'P0002',NULL,'other tenant cannot inspect delivery');
SELECT pg_temp.actor(24);
SELECT throws_ok($$SELECT pg_temp.read_job()$$,'42501',NULL,'no read capability');
SELECT throws_ok($$SELECT api.client_delivery_replay_enqueue_v1(pg_temp.args(11))$$,'42501',NULL,'no write capability');
SELECT pg_temp.actor(25);
SELECT throws_ok($$SELECT api.client_delivery_replay_enqueue_v1(pg_temp.args(11,14))$$,'42501',NULL,'tenant cannot mix clients');
RESET ROLE;
SELECT is((SELECT count(*)::int FROM public.client_delivery_replay_jobs WHERE organization_id=pg_temp.i(1)),1,'exactly one job');
SELECT is((SELECT decision_inputs->>'idempotency_key_sha256' FROM public.decision_log WHERE resource_id=pg_temp.job()),
  encode(digest('replay-secret','sha256'),'hex'),'decision records key digest');
SELECT ok(NOT EXISTS (SELECT FROM public.decision_log WHERE resource_id=pg_temp.job() AND decision_inputs::text LIKE '%replay-secret%'),'no raw audit key');
SELECT is((SELECT count(*)::int FROM public.audit_table_changes WHERE table_name='client_delivery_replay_jobs'
  AND row_new->>'organization_id'=pg_temp.i(1)::text AND op='INSERT'),1,'retries create no phantom job audit rows');
SELECT is((SELECT row_new->>'idempotency_key' FROM public.audit_table_changes WHERE table_name='client_delivery_replay_jobs'
  AND pk->>'id'=pg_temp.job()::text AND op='INSERT' LIMIT 1),'[REDACTED]','row audit masks the key');
SELECT throws_ok($$UPDATE public.client_delivery_replay_jobs SET status='invalid' WHERE id=pg_temp.job()$$,
  '23514',NULL,'job status must match its lookup');
SELECT throws_ok($$UPDATE public.client_delivery_replay_job_items SET direction='invalid' WHERE job_id=pg_temp.job()$$,
  '23514',NULL,'delivery direction must match its lookup');
SELECT throws_ok($$UPDATE public.client_delivery_replay_job_items SET outcome='invalid' WHERE job_id=pg_temp.job()$$,
  '23514',NULL,'item outcome must match its lookup');
-- A changed owner cannot be replayed by a queued request.
UPDATE public.outbound_calls SET target_id=pg_temp.i(3) WHERE id=pg_temp.i(16);
SELECT is((public.client_delivery_replay_process_v1(pg_temp.job(),2)->>'processed')::int,2,'worker respects bounded batch');
SELECT is((SELECT processed_items FROM public.client_delivery_replay_jobs WHERE id=pg_temp.job()),2,'two items remain');
DO $$ BEGIN EXECUTE (SELECT command FROM cron.job WHERE jobname='client_delivery_replay_tick' AND active); END $$;
SELECT is((SELECT status FROM public.outbound_calls WHERE id=pg_temp.i(11)),'pending','canonical retry requeues failed delivery');
SELECT is((SELECT status FROM public.outbound_calls WHERE id=pg_temp.i(13)),'completed','terminal delivery stays untouched');
SELECT is((SELECT count(*)::int FROM public.decision_log WHERE decision_category='client_delivery_replay'
  AND decision_inputs->>'job_id'=pg_temp.job()::text),4,'each processed item has a decision');
SELECT is((SELECT count(*)::int FROM public.audit_table_changes WHERE table_name='client_delivery_replay_job_items'
  AND op='UPDATE' AND row_new->>'job_id'=pg_temp.job()::text AND row_new->>'outcome' IS NOT NULL),4,'all outcomes audited');
SELECT is((public.client_delivery_replay_process_v1(pg_temp.job())->>'processed')::int,0,'finished job cannot be processed twice');
SET LOCAL ROLE authenticated;
SELECT pg_temp.actor(21);
SELECT is(pg_temp.read_job()->>'status','completed','scheduled worker finalizes job');
SELECT is((SELECT jsonb_object_agg(i->>'delivery_id',i->>'outcome') FROM jsonb_array_elements(pg_temp.read_job()->'items') i),
  jsonb_build_object(pg_temp.i(11),'success',pg_temp.i(12),'conflict',pg_temp.i(13),'skipped',pg_temp.i(16),'failed'),
  'authenticated readback returns exact success, conflict, skipped and failed outcomes');
SELECT ok(pg_temp.read_job() @> '{"processed_items":4,"success_count":1,"conflict_count":1,"skipped_count":1,"failed_count":1}',
  'terminal counters agree with per-item outcomes');
RESET ROLE;
SELECT pg_temp.actor(NULL);
INSERT INTO public.workflow_templates(id,name,version,status,scope_type,scope_id)
SELECT pg_temp.i(n),'Inspector route '||n,1,status,'tenant',pg_temp.i(org)
FROM (VALUES (40,1,'active'),(41,1,'draft'),(42,5,'active')) t(n,org);
INSERT INTO public.senders(id,client_id,name,status) VALUES (pg_temp.i(30),pg_temp.i(2),'Inspector sender','active');
INSERT INTO public.mapping_configs(id,mapping_type,mapping_key,mapping_config,mapping_version)
VALUES (pg_temp.i(31),'provider_response','inspector_'||pg_temp.i(31),'{"success_path":"$.ok","field_mappings":{}}',1);
INSERT INTO public.webhook_sources(id,organization_id,source_identifier,name,provider_type,mapping_config_id,auth_token_hash,sender_id)
VALUES (pg_temp.i(32),pg_temp.i(1),'inspector-'||pg_temp.i(32),'Inspector shop','shopify',pg_temp.i(31),md5(random()::text),pg_temp.i(30));
INSERT INTO public.webhook_inbox(id,webhook_source_id,provider_type,event_type,raw_payload,processing_status,correlation_id,organization_id,error_message)
SELECT pg_temp.i(n),pg_temp.i(32),'shopify',event,'{"secret":"sensitive"}','failed',gen_random_uuid(),pg_temp.i(1),reason
FROM (VALUES (33,'order.created','timeout'),(34,'order.created','timeout'),(35,'shipment.create','missing required context')) t(n,event,reason);
CREATE FUNCTION pg_temp.route(n integer) RETURNS uuid LANGUAGE sql AS $$
  SELECT public.upsert_tenant_domain_event_policy(pg_temp.i(1), CASE WHEN n IS NULL THEN '{}'::jsonb ELSE
    jsonb_build_object('webhook_inbox.replay_requested',jsonb_build_object('workflow_template_id',pg_temp.i(n))) END)
$$;
CREATE FUNCTION pg_temp.inbound(k text,VARIADIC ids integer[]) RETURNS uuid LANGUAGE sql AS $$
  SELECT (api.client_delivery_replay_enqueue_v1(jsonb_build_object('idempotency_key',k,'items',
    jsonb_agg(jsonb_build_object('direction','inbound','delivery_id',pg_temp.i(n)))))->>'job_id')::uuid FROM unnest(ids) n
$$;
CREATE FUNCTION pg_temp.rejected(k text, template integer) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE job uuid;
BEGIN
  PERFORM pg_temp.route(template);
  job := pg_temp.inbound(k,33);
  PERFORM pg_temp.actor(NULL);
  SET LOCAL ROLE service_role;
  PERFORM public.client_delivery_replay_process_v1(job);
  RESET ROLE;
  PERFORM pg_temp.actor(25);
  RETURN EXISTS (SELECT FROM public.client_delivery_replay_job_items WHERE job_id=job AND outcome='failed' AND outcome_code='55000')
    AND EXISTS (SELECT FROM public.webhook_inbox WHERE id=pg_temp.i(33) AND processing_status='failed' AND error_message='timeout')
    AND NOT EXISTS (SELECT FROM public.domain_events WHERE resource_id=pg_temp.i(33))
    AND NOT EXISTS (SELECT FROM public.webhook_inbox_replays WHERE webhook_inbox_id=pg_temp.i(33));
END $$;
SELECT pg_temp.actor(25);
SELECT ok(pg_temp.rejected('unmapped',NULL),'missing policy rolls back replay');
SELECT ok(pg_temp.rejected('disabled',41),'inactive template rolls back replay');
SELECT ok(pg_temp.rejected('foreign',42),'foreign tenant template rolls back replay');
SELECT pg_temp.route(40);
-- Break just one event in a mixed batch to exercise the post-write correlation check.
CREATE FUNCTION pg_temp.mismatch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.correlation_id := gen_random_uuid(); RETURN NEW; END $$;
CREATE TRIGGER mismatch BEFORE INSERT ON public.domain_events FOR EACH ROW
  WHEN (NEW.resource_id=pg_temp.i(34)) EXECUTE FUNCTION pg_temp.mismatch();
SET LOCAL ROLE authenticated;
SELECT is(api.ui_get_client_delivery_detail_v1(jsonb_build_object('direction','inbound','delivery_id',pg_temp.i(33)))#>>'{delivery,request_body,secret}',
  '[redacted]','inspector redacts incoming payload');
SELECT set_config('test.replay_job',pg_temp.inbound('inbound',33,34,35)::text,true);
SELECT is(pg_temp.read_job()->>'status','queued','tenant can enqueue inbound items');
RESET ROLE;
SELECT pg_temp.actor(24);
DO $$ BEGIN EXECUTE (SELECT command FROM cron.job WHERE jobname='client_delivery_replay_tick' AND active); END $$;
SELECT is(auth.uid(),pg_temp.i(24),'worker restores caller claims');
SELECT is((SELECT processing_status FROM public.webhook_inbox WHERE id=pg_temp.i(33)),'pending','scheduled worker requeues inbound item');
SELECT is((SELECT count(*)::int FROM public.domain_events e JOIN public.webhook_inbox_replays r
  ON r.webhook_inbox_id=e.resource_id AND r.correlation_id=e.correlation_id::text
  WHERE e.organization_id=pg_temp.i(1) AND e.resource_id=pg_temp.i(33) AND r.changed_by=pg_temp.i(25)
    AND e.event_type='webhook_inbox.replay_requested' AND e.status='pending'),1,'one pending replay matches the requester audit');
SELECT is_empty($$SELECT id FROM public.domain_events WHERE resource_id IN (pg_temp.i(34),pg_temp.i(35))$$,'no mismatched or terminal event');
SELECT is((SELECT count(*)::int FROM public.webhook_inbox WHERE id IN (pg_temp.i(34),pg_temp.i(35)) AND processing_status='failed'),2,
  'mismatched and terminal inboxes stay failed');
SELECT is((SELECT count(*)::int FROM public.decision_log WHERE decision_category='client_delivery_replay'
  AND decision_inputs->>'job_id'=pg_temp.job()::text AND decision_outcome='failed'),1,'failed item audit survives rollback');
SELECT pg_temp.actor(25);
SET LOCAL ROLE authenticated;
SELECT is((SELECT jsonb_object_agg(i->>'delivery_id',i->>'outcome') FROM jsonb_array_elements(pg_temp.read_job()->'items') i),
  jsonb_build_object(pg_temp.i(33),'success',pg_temp.i(34),'failed',pg_temp.i(35),'skipped'),'only a matching routed replay succeeds');
RESET ROLE;
SELECT pg_temp.actor(NULL);
SELECT set_config('app.force_worker','domain_events_worker',true);
SET LOCAL ROLE service_role;
SELECT public.run_domain_events_worker();
RESET ROLE;
SELECT is((SELECT r.workflow_template_id FROM public.domain_events e JOIN public.workflow_runs r ON r.id=e.workflow_run_id
  WHERE e.resource_id=pg_temp.i(33) AND e.status='processing' AND r.context->>'organization_id'=pg_temp.i(1)::text),
  pg_temp.i(40),'service worker claims the event for the configured tenant workflow');
SELECT * FROM finish();
ROLLBACK;
