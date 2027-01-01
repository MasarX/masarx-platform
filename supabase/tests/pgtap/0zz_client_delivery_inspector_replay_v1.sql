-- Track 3 PR 3G contract, isolation, redaction, and bounded replay checks.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(73);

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

SELECT is(
  public.client_delivery_redact_json_v1('{"Authorization":"Bearer secret","API_KEY":"api-secret","Access_Token":"access-secret","Password":"password-secret","safe":"ok"}'::jsonb),
  '{"API_KEY":"[redacted]","Access_Token":"[redacted]","Authorization":"[redacted]","Password":"[redacted]","safe":"ok"}'::jsonb,
  'redaction is case-insensitive for equivalent credential keys'
);
SELECT is(
  public.client_delivery_redact_json_v1('{"nested":{"credential":"credential-secret","private-key":"private-secret"},"array":[{"pWd":"password-secret"}]}'::jsonb),
  '{"array":[{"pWd":"[redacted]"}],"nested":{"credential":"[redacted]","private-key":"[redacted]"}}'::jsonb,
  'redaction recursively closes nested credential bypasses'
);
SELECT is(
  public.client_delivery_redact_json_v1('"Authorization: Bearer bearer-secret api_key=api-secret password=password-secret"'::jsonb),
  '"Authorization: [redacted] api_key=[redacted] password=[redacted]"'::jsonb,
  'redaction closes credential values embedded in strings'
);
SELECT ok(
  pg_get_viewdef('public.v_client_delivery_detail_v1'::regclass, true) ~ 'redact_sensitive_url'
    AND pg_get_viewdef('public.v_client_delivery_detail_v1'::regclass, true) ~* 'client_secret'
    AND pg_get_viewdef('public.v_client_delivery_detail_v1'::regclass, true) ~* 'x-api-key',
  'URL projection uses the canonical redactor for credential query keys'
);
SELECT ok(NOT has_function_privilege('authenticated','public.client_delivery_replay_process_v1(uuid,integer)','execute')
  AND has_function_privilege('service_role','public.client_delivery_replay_process_v1(uuid,integer)','execute'), 'only trusted workers may process');
SELECT ok(NOT has_function_privilege('anon','api.client_delivery_replay_enqueue_v1(jsonb)','execute'), 'anonymous enqueue denied');
SELECT throws_ok($$SELECT public.client_delivery_replay_process_v1(gen_random_uuid(),NULL)$$, '22023', NULL, 'null batch cannot remove the limit');
SELECT throws_ok($$SELECT public.client_delivery_replay_process_v1(gen_random_uuid(),26)$$, '22023', NULL, 'worker maximum is 25');
SELECT ok(NOT (pg_get_functiondef('public.client_delivery_replay_process_v1(uuid, integer)'::regprocedure) ~ 'raw_payload'), 'replay audit path never records the raw inbound payload');
SELECT ok(NOT (pg_get_viewdef('public.v_client_delivery_detail_v1'::regclass, true) ~ 'auth_token|raw_payload[^)]*::text'), 'delivery projection has no raw token or payload bypass');
SELECT ok(
  EXISTS (
    SELECT 1 FROM public.audit_redaction_rules
    WHERE table_schema = 'public' AND table_name = 'client_delivery_replay_jobs'
      AND mode = 'denylist' AND columns @> ARRAY['idempotency_key']::text[]
  ),
  'replay job audit snapshots denylist the idempotency key'
);
SELECT is(
  public.audit_redact_row(
    'public', 'client_delivery_replay_jobs',
    '{"idempotency_key":"raw-replay-secret","status":"queued"}'::jsonb
  ),
  '{"idempotency_key":"[REDACTED]","status":"queued"}'::jsonb,
  'audit-safe row projection redacts the replay idempotency key'
);
SELECT is(
  public.client_delivery_redact_json_v1(
    '{"idempotency_key":"raw-replay-secret","safe":"ok"}'::jsonb
  ),
  '{"idempotency_key":"[redacted]","safe":"ok"}'::jsonb,
  'delivery redaction helper removes idempotency key values from nested audit payloads'
);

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
BEGIN
  PERFORM set_config('request.jwt.claim.sub',pg_temp.i(n)::text,true),
    set_config('request.jwt.claim.role','authenticated',true),
    set_config('request.jwt.claims',jsonb_build_object('sub',pg_temp.i(n),'role','authenticated')::text,true);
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
SELECT pg_temp.actor(25);
INSERT INTO public.senders(id,client_id,name,status) VALUES (pg_temp.i(30),pg_temp.i(2),'Inspector sender','active');
INSERT INTO public.mapping_configs(id,mapping_type,mapping_key,mapping_config,mapping_version)
VALUES (pg_temp.i(31),'provider_response','inspector_'||pg_temp.i(31),'{"success_path":"$.ok","field_mappings":{}}',1);
INSERT INTO public.webhook_sources(id,organization_id,source_identifier,name,provider_type,mapping_config_id,auth_token_hash,sender_id)
VALUES (pg_temp.i(32),pg_temp.i(1),'inspector-'||pg_temp.i(32),'Inspector shop','shopify',pg_temp.i(31),md5(random()::text),pg_temp.i(30));
INSERT INTO public.webhook_inbox(id,webhook_source_id,provider_type,event_type,raw_payload,processing_status,correlation_id,organization_id)
VALUES (pg_temp.i(33),pg_temp.i(32),'shopify','order.created','{"secret":"sensitive"}','failed',gen_random_uuid(),pg_temp.i(1));
SET LOCAL ROLE authenticated;
SELECT is(api.ui_get_client_delivery_detail_v1(jsonb_build_object('direction','inbound','delivery_id',pg_temp.i(33)))#>>'{delivery,request_body,secret}',
  '[redacted]','inspector redacts incoming payload');
SELECT set_config('test.replay_job',api.client_delivery_replay_enqueue_v1(jsonb_build_object('idempotency_key','inbound',
  'items',jsonb_build_array(jsonb_build_object('direction','inbound','delivery_id',pg_temp.i(33)))))->>'job_id',true);
SELECT is(pg_temp.read_job()->>'status','queued','tenant can enqueue inbound item');
RESET ROLE;
SELECT pg_temp.actor(24);
DO $$ BEGIN EXECUTE (SELECT command FROM cron.job WHERE jobname='client_delivery_replay_tick' AND active); END $$;
SELECT is(auth.uid(),pg_temp.i(24),'worker restores caller claims');
SELECT is((SELECT processing_status FROM public.webhook_inbox WHERE id=pg_temp.i(33)),'pending','scheduled worker requeues inbound item');
SELECT pg_temp.actor(25);
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.read_job()#>>'{items,0,outcome}','success','inbound outcome visible to tenant');
SELECT * FROM finish();
ROLLBACK;
