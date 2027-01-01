BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

SELECT ok(NOT has_function_privilege(r, f, 'EXECUTE'), r || ' cannot execute ' || f)
FROM unnest(ARRAY['anon','authenticated','service_role','edge_api_caller_role']) r
CROSS JOIN unnest(ARRAY['public.webhook_retry_hint_v1(public.outbound_calls,uuid)',
  'public.webhook_retry_block_v1(uuid)']) f;

CREATE FUNCTION pg_temp.id(text) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT md5('retry-hint-' || $1)::uuid
$$;
CREATE FUNCTION pg_temp.actor(text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', pg_temp.id($1)::text, true),
    set_config('request.jwt.claim.role', 'authenticated', true),
    set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.id($1), 'role', 'authenticated')::text, true);
END;
$$;

SET LOCAL app.organization_onboarding_source = 'provision_demo_accounts_v1';
INSERT INTO public.organizations(id, name, slug)
SELECT pg_temp.id(k), 'Synthetic', 'hint-' || k FROM unnest(ARRAY['org','other']) k;
SET LOCAL app.organization_onboarding_source = '';
INSERT INTO public.clients(id, organization_id, name, slug, status)
SELECT pg_temp.id(k), pg_temp.id('org'), 'Synthetic', 'hint-' || k, 'active' FROM unnest(ARRAY['client','peer']) k;
INSERT INTO public.users(id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
SELECT pg_temp.id(k), pg_temp.id(org), 'hint-' || k || '@example.test', 'Synthetic', kind, 'active', scope, pg_temp.id(client)
FROM (VALUES
  ('owner','org','super_admin','tenant',NULL),
  ('foreign','other','super_admin','tenant',NULL),
  ('peer_owner','org','super_admin','client','peer'),
  ('reader','org','client_admin','client','client')
) u(k,org,kind,scope,client);
INSERT INTO public.providers(id, organization_id, name, provider_type, enabled, metadata)
VALUES (pg_temp.id('provider'), pg_temp.id('org'), 'Synthetic', 'http', true, '{}');
INSERT INTO public.provider_auth_configs(id, provider_id, auth_type, credentials, credentials_vault_id)
VALUES (pg_temp.id('auth'), pg_temp.id('provider'), 'api_key', NULL,
  vault.create_secret(jsonb_build_object('api_key', encode(gen_random_bytes(20), 'hex'))::text,
    'provider_auth_configs/' || pg_temp.id('auth'), 'Rollback-only retry fixture', NULL));

CREATE TEMP TABLE retry_cases (scenario text PRIMARY KEY, block text, delivery_id uuid UNIQUE) ON COMMIT DROP;
INSERT INTO retry_cases(scenario, block) VALUES
  ('work', NULL), ('inspector', NULL),
  ('stale', 'webhook_delivery_changed'), ('filtered', 'webhook_delivery_changed'),
  ('expired', 'credential_expired'), ('disabled', 'webhook_destination_inactive'),
  ('limit', 'retry_limit_reached'), ('erased', 'delivery_details_erased'), ('sibling', 'delivery_sent_again');

-- Generate the real catalog envelope and destination-specific idempotency key.
INSERT INTO public.senders(id, client_id, name, status)
VALUES (pg_temp.id('sender'), pg_temp.id('client'), 'Synthetic', 'active');
INSERT INTO public.shipments(id, organization_id, client_id, sender_id, service_type, box_count, tracking_number, status)
VALUES (pg_temp.id('shipment'), pg_temp.id('org'), pg_temp.id('client'), pg_temp.id('sender'),
  'delivery', 1, 'HINT-' || pg_temp.id('shipment'), 'pending');
INSERT INTO public.webhook_destinations(id, organization_id, client_id, name, endpoint_url, auth_config_id)
SELECT pg_temp.id(scenario), pg_temp.id('org'), pg_temp.id('client'), scenario,
  'https://receiver.example.test/private-' || scenario, CASE WHEN scenario = 'expired' THEN pg_temp.id('auth') END
FROM retry_cases;
INSERT INTO public.webhook_subscriptions(organization_id, client_id, destination_id, event_key, schema_version)
SELECT pg_temp.id('org'), pg_temp.id('client'), pg_temp.id(scenario), 'shipment.status_changed', 1 FROM retry_cases;
UPDATE public.shipments SET status = 'in_transit' WHERE id = pg_temp.id('shipment');
UPDATE retry_cases r SET delivery_id = c.id FROM public.outbound_calls c
WHERE c.shipment_id = pg_temp.id('shipment') AND c.context->>'webhook_destination_id' = pg_temp.id(r.scenario)::text;
SELECT is(count(delivery_id)::int, 9, 'all destinations received the original status change') FROM retry_cases;
SELECT ok(bool_and(public.client_update_current_policy_v1(c, pg_temp.id('org')) IS NULL),
  'catalog fixtures have no legacy update policy') FROM public.outbound_calls c JOIN retry_cases r ON c.id = r.delivery_id;
UPDATE public.outbound_calls SET status = 'permanently_failed', completed_at = now()
WHERE id IN (SELECT delivery_id FROM retry_cases);

-- Change policy only after failure, so each refusal isolates a replay guard.
UPDATE public.webhook_destinations SET endpoint_url = 'https://receiver.example.test/replaced' WHERE id = pg_temp.id('stale');
UPDATE public.webhook_destinations SET enabled = false WHERE id = pg_temp.id('disabled');
UPDATE public.webhook_subscriptions SET filter = '{"mode":"allowlist","statuses":["cancelled"]}'
WHERE destination_id = pg_temp.id('filtered');
UPDATE public.provider_auth_configs SET expires_at = now() WHERE id = pg_temp.id('auth');
UPDATE public.outbound_calls SET context = context || '{"manual_retry_count":3}'::jsonb
WHERE id = (SELECT delivery_id FROM retry_cases WHERE scenario = 'limit');
UPDATE public.outbound_calls SET body = '{}' WHERE id = (SELECT delivery_id FROM retry_cases WHERE scenario = 'erased');
INSERT INTO public.outbound_calls(id, call_type, target_type, target_id, method, url, status, context)
SELECT pg_temp.id('later'), 'client_webhook', 'client', pg_temp.id('client'), 'POST', 'https://receiver.example.test/later',
  'completed', jsonb_build_object('retry_of', delivery_id) FROM retry_cases WHERE scenario = 'sibling';

INSERT INTO public.outbound_calls(id, call_type, target_type, target_id, method, url, status, context)
SELECT pg_temp.id(k), 'client_webhook', 'client', pg_temp.id('client'), 'POST', 'https://receiver.example.test/legacy',
  'permanently_failed', CASE WHEN k = 'template' THEN jsonb_build_object('operation_template_id', pg_temp.id('op'))
    ELSE '{"canonical_status":"in_transit"}'::jsonb END
FROM unnest(ARRAY['legacy','template']) k;
INSERT INTO retry_cases VALUES ('legacy','client_updates_off',pg_temp.id('legacy')), ('template',NULL,pg_temp.id('template'));
INSERT INTO public.outbound_calls(id, call_type, target_type, target_id, method, url, status, retry_count, max_retries, context)
VALUES (pg_temp.id('transient'), 'client_webhook', 'client', pg_temp.id('client'), 'POST', 'https://receiver.example.test/legacy',
  'failed', 1, 3, jsonb_build_object('operation_template_id', pg_temp.id('op')));
GRANT SELECT ON retry_cases TO authenticated;

CREATE FUNCTION pg_temp.detail(uuid) RETURNS jsonb LANGUAGE sql AS $$
  SELECT api.ui_get_client_delivery_detail_v1(jsonb_build_object('delivery_id', $1, 'direction', 'outbound'))->'delivery'
$$;
CREATE FUNCTION pg_temp.work(uuid) RETURNS jsonb LANGUAGE sql AS $$
  SELECT item FROM jsonb_array_elements(api.ui_system_work_v1('{"queue_key":"messages_and_calls"}')->'dlq') item
  WHERE item->>'source_kind' = 'outbound_call' AND item->>'source_id' = $1::text
$$;
CREATE FUNCTION pg_temp.retry_work(uuid) RETURNS jsonb LANGUAGE sql AS $$
  SELECT api.ui_system_work_action_v1(jsonb_build_object('source_kind', 'outbound_call', 'source_id', $1,
    'action', 'retry', 'reason', 'Synthetic retry', 'idempotency_key', gen_random_uuid()))
$$;
CREATE FUNCTION pg_temp.sample() RETURNS uuid LANGUAGE sql AS $$
  SELECT delivery_id FROM retry_cases WHERE scenario = 'work'
$$;

SET LOCAL ROLE authenticated;
SELECT pg_temp.actor('foreign');
SELECT is(pg_temp.work(pg_temp.sample()), NULL::jsonb, 'another tenant cannot see the failed call');
SELECT throws_ok('SELECT pg_temp.detail(pg_temp.sample())', 'P0002', 'Delivery not found', 'another tenant cannot inspect it');
SELECT throws_ok('SELECT pg_temp.retry_work(pg_temp.sample())', '42501', NULL, 'another tenant cannot retry it');
SELECT pg_temp.actor('peer_owner');
SELECT throws_ok('SELECT pg_temp.detail(pg_temp.sample())', 'P0002', 'Delivery not found', 'sibling client is out of scope');
SELECT pg_temp.actor('reader');
SELECT ok(pg_temp.detail(pg_temp.sample()) @> '{"can_retry":false,"retry_block_reason":"webhook_write_required"}',
  'a read-only client cannot retry even an eligible delivery');
SELECT throws_ok($$SELECT api.ui_retry_webhook_delivery_v1(jsonb_build_object('delivery_id', pg_temp.sample()))$$,
  '42501', 'Capability denied: webhooks.write', 'read-only client cannot write');
SELECT throws_ok('SELECT pg_temp.retry_work(pg_temp.sample())', '42501', NULL, 'client cannot retry through System Work');

SELECT pg_temp.actor('owner');
SELECT ok(pg_temp.detail(delivery_id) @> jsonb_build_object('can_retry', block IS NULL, 'retry_block_reason', block),
  scenario || ' inspector eligibility and exact reason') FROM retry_cases;
SELECT ok(pg_temp.work(delivery_id) @> jsonb_build_object('can_retry', block IS NULL, 'retry_block_reason', block),
  scenario || ' System Work eligibility and exact reason') FROM retry_cases;
SELECT ok((pg_temp.detail(delivery_id) || pg_temp.work(delivery_id))::text
  !~ ('private-|webhook_destination_id|idempotency-key|auth_config_id|' || pg_temp.id('auth') || '|' || pg_temp.id('expired')),
  'eligibility never reveals the destination path, key or credential reference') FROM retry_cases WHERE scenario = 'expired';
SELECT ok(pg_temp.detail(pg_temp.id('later')) @> '{"can_retry":false,"retry_block_reason":"delivery_not_failed"}',
  'completed deliveries are not retryable');
SELECT is(api.ui_retry_webhook_delivery_v1(jsonb_build_object('delivery_id', pg_temp.id('later'))) #>> '{error,code}',
  'delivery_not_failed', 'completed delivery stays terminal');
SELECT ok(pg_temp.detail(pg_temp.id('transient')) @> '{"can_retry":false,"retry_block_reason":"delivery_not_failed"}'
    AND pg_temp.work(pg_temp.id('transient')) IS NULL, 'automatic retries are not offered for manual replay');
SELECT is(api.ui_retry_webhook_delivery_v1(jsonb_build_object('delivery_id', pg_temp.id('transient'))) #>> '{error,code}',
  'delivery_not_failed', 'a failed delivery with automatic attempts remaining is refused');

SELECT is(pg_temp.retry_work(delivery_id), jsonb_build_object('ok', false, 'error', jsonb_build_object('code', block)),
  scenario || ' System Work refuses with the displayed reason') FROM retry_cases WHERE block IS NOT NULL;

-- A foreign open binding disqualifies an otherwise retryable System Work item.
RESET ROLE;
INSERT INTO public.ops_quarantine(id, organization_id, resource_type, resource_id, status, reason)
VALUES (pg_temp.id('binding'), pg_temp.id('other'), 'outbound_call', pg_temp.sample(), 'open', 'private-binding');
SET LOCAL ROLE authenticated;
SELECT ok(item @> '{"can_retry":false,"retry_block_reason":"delivery_unavailable","status":"dlq","organization_id":null}'
  AND item::text !~ ('private-binding|' || pg_temp.id('other') || '|' || pg_temp.id('binding')),
  'a conflicting binding disables System Work retry without disclosing foreign details')
FROM pg_temp.work(pg_temp.sample()) item;
SELECT throws_ok('SELECT pg_temp.retry_work(pg_temp.sample())', '42501', 'Quarantine ownership mismatch',
  'System Work denies the same retry under lock');
RESET ROLE;
SELECT is((SELECT status FROM public.outbound_calls WHERE id = pg_temp.sample()), 'permanently_failed',
  'the rejected action leaves the delivery untouched');
SELECT is((SELECT status FROM public.ops_quarantine WHERE id = pg_temp.id('binding')), 'open',
  'the rejected action leaves the foreign binding open');
UPDATE public.ops_quarantine SET status = 'dismissed' WHERE id = pg_temp.id('binding');
SET LOCAL ROLE authenticated;
SELECT ok(pg_temp.work(pg_temp.sample()) @> '{"can_retry":true,"retry_block_reason":null}',
  'a dismissed binding no longer prevents a retry');
SELECT is(pg_temp.retry_work(pg_temp.sample())->>'status', 'retry_applied', 'System Work retries without legacy settings');

-- Run inspector replays through the worker and read the result as the requester.
SELECT set_config('test.retry_job', api.client_delivery_replay_enqueue_v1(jsonb_build_object(
  'idempotency_key', gen_random_uuid(), 'items', jsonb_agg(jsonb_build_object('delivery_id', delivery_id, 'direction', 'outbound'))
))->>'job_id', true) FROM retry_cases WHERE scenario <> 'work';
RESET ROLE;
SELECT is(public.client_delivery_replay_process_v1(current_setting('test.retry_job')::uuid, 25)->'processed',
  '10'::jsonb, 'worker processes all ten inspector items');
SET LOCAL ROLE authenticated;
SELECT ok(api.ui_get_client_delivery_replay_job_v1(jsonb_build_object('job_id', current_setting('test.retry_job')))
  @> '{"ok":true,"job":{"status":"completed","total_items":10,"processed_items":10}}',
  'authenticated requester sees the completed job and all ten processed items');
WITH replay AS (
  SELECT api.ui_get_client_delivery_replay_job_v1(jsonb_build_object('job_id', current_setting('test.retry_job'))) #> '{job,items}' AS items
)
SELECT ok(items @> jsonb_build_array(jsonb_build_object('delivery_id', delivery_id,
  'outcome', CASE WHEN block IS NULL THEN 'success' ELSE 'skipped' END, 'outcome_code', COALESCE(block, 'requeued'))),
  scenario || ' inspector result agrees with readback') FROM replay CROSS JOIN retry_cases WHERE scenario <> 'work';

SELECT ok(pg_temp.detail(delivery_id) @> '{"status":"pending","can_retry":false,"retry_block_reason":"delivery_not_failed"}'
    AND pg_temp.work(delivery_id) IS NULL, scenario || ' requeued once and no longer offered') FROM retry_cases WHERE block IS NULL;
SELECT ok(pg_temp.detail(delivery_id) @> jsonb_build_object('status','permanently_failed','can_retry',false,'retry_block_reason',block)
    AND pg_temp.work(delivery_id) @> jsonb_build_object('can_retry',false,'retry_block_reason',block),
  scenario || ' refusal leaves the failed delivery unchanged') FROM retry_cases WHERE block IS NOT NULL;
RESET ROLE;
SELECT ok(c.url = d.endpoint_url AND c.headers->>'idempotency-key' = d.id || ':' || (c.context->>'event_id')
    AND c.context->>'manual_retry_count' = '1', r.scenario || ' preserves original receiver and event key')
FROM retry_cases r JOIN public.outbound_calls c ON c.id = r.delivery_id
JOIN public.webhook_destinations d ON d.id = pg_temp.id(r.scenario) WHERE r.scenario IN ('work','inspector');

-- Enabling legacy updates must restore only the eligible legacy call.
SELECT public.upsert_settings_value_v1('client_webhook_policy', 'client', pg_temp.id('client'),
  '{"version":1,"enabled":true,"url":"https://receiver.example.test/legacy","payload":{"mode":"passthrough_raw"}}',
  'test', 1, 'Synthetic legacy policy');
SET LOCAL ROLE authenticated;
SELECT ok(pg_temp.detail(pg_temp.id('legacy')) @> '{"can_retry":true,"retry_block_reason":null}'
    AND pg_temp.work(pg_temp.id('legacy')) @> '{"can_retry":true,"retry_block_reason":null}',
  'legacy delivery follows the current policy');
SELECT is(pg_temp.retry_work(pg_temp.id('legacy'))->>'status', 'retry_applied', 'enabled legacy delivery retries');
SELECT ok(pg_temp.detail(delivery_id) @> '{"can_retry":false,"retry_block_reason":"webhook_delivery_changed"}'
  AND pg_temp.work(delivery_id) @> '{"can_retry":false,"retry_block_reason":"webhook_delivery_changed"}',
  'legacy policy cannot override the catalog filter') FROM retry_cases WHERE scenario = 'filtered';
SELECT is(pg_temp.retry_work(delivery_id) #>> '{error,code}', 'webhook_delivery_changed',
  'legacy policy cannot redirect a blocked catalog retry') FROM retry_cases WHERE scenario = 'filtered';
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
