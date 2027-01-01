BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT plan(21);
SELECT ok(NOT has_function_privilege('anon',
  'api.send_webhook_test_event_v1(uuid,text,jsonb,text,integer)', 'EXECUTE'),
  'anonymous requests cannot submit versioned samples');
SELECT ok(NOT has_function_privilege('anon',
  'api.list_webhook_catalog_destinations_v1(uuid,uuid,text,uuid,integer)', 'EXECUTE'),
  'anonymous requests cannot list destinations');
SELECT ok(NOT (SELECT prosecdef FROM pg_proc WHERE oid =
  'api.list_webhook_catalog_destinations_v1(uuid,uuid,text,uuid,integer)'::regprocedure),
  'caller RLS applies to both relations');

CREATE TEMP TABLE catalog_fixture AS SELECT gen_random_uuid() org, gen_random_uuid() other_org,
  gen_random_uuid() client, gen_random_uuid() other_client, gen_random_uuid() actor,
  gen_random_uuid() dest, gen_random_uuid() other_dest, gen_random_uuid() sibling,
  gen_random_uuid() reader;
GRANT SELECT ON catalog_fixture TO authenticated;
SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO public.organizations(id, name, slug)
SELECT org, 'Catalog fixture', 'catalog-' || org FROM catalog_fixture
UNION ALL SELECT other_org, 'Other tenant', 'catalog-' || other_org FROM catalog_fixture;
SELECT set_config('app.organization_onboarding_source', '', true);
INSERT INTO public.clients(id, organization_id, name, slug, status)
SELECT client, org, 'Client', 'client-' || client, 'active' FROM catalog_fixture
UNION ALL SELECT sibling, org, 'Sibling', 'client-' || sibling, 'active' FROM catalog_fixture
UNION ALL SELECT other_client, other_org, 'Other client', 'client-' || other_client, 'active' FROM catalog_fixture;
INSERT INTO public.users(id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT actor, org, actor || '@example.test', 'Catalog reader', 'ops_admin', 'active', 'tenant' FROM catalog_fixture;
INSERT INTO public.users(id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
SELECT reader, org, reader || '@example.test', 'Client reader', 'client_admin', 'active', 'client', client
FROM catalog_fixture;
INSERT INTO public.webhook_destinations(id, organization_id, client_id, name, endpoint_url, circuit_state)
SELECT dest, org, client, 'Receiver', 'https://example.com/webhooks', 'disabled' FROM catalog_fixture
UNION ALL SELECT gen_random_uuid(), org, sibling, 'Sibling', 'https://example.com/sibling', 'closed' FROM catalog_fixture
UNION ALL SELECT other_dest, other_org, other_client, 'Other', 'https://example.com/other', 'closed' FROM catalog_fixture;
INSERT INTO public.webhook_subscriptions(organization_id, client_id, destination_id, event_key, schema_version, enabled)
SELECT org, client, dest, 'fixture.event', 2, false FROM catalog_fixture;

SELECT set_config('request.jwt.claims', jsonb_build_object('sub',actor,'role','authenticated')::text, true),
  set_config('request.jwt.claim.sub', actor::text, true),
  set_config('request.jwt.claim.role','authenticated',true) FROM catalog_fixture;
SET LOCAL ROLE authenticated;
SELECT ok(public.user_has_capability_v1('webhooks.read'), 'reader has webhooks.read');
SELECT is((SELECT to_jsonb(d) FROM api.list_webhook_catalog_destinations_v1(org,client,'fixture.event') d),
  jsonb_build_object('destination_id',dest,'name','Receiver','client_id',client,'enabled',true,
    'circuit_state','disabled','subscription_enabled',false,'schema_version',2),
  'only safe fields, including stopped subscriptions and circuits') FROM catalog_fixture;
SELECT is((SELECT count(*) FROM api.list_webhook_catalog_destinations_v1(org,NULL,'other.event')
  WHERE subscription_enabled IS NULL AND schema_version IS NULL), 2::bigint,
  'an unsubscribed destination remains visible') FROM catalog_fixture;
SELECT is((SELECT count(*) FROM api.list_webhook_catalog_destinations_v1(other_org,NULL,'fixture.event')), 0::bigint,
  'supplying another tenant does not bypass RLS') FROM catalog_fixture;
SELECT is((SELECT count(*) FROM api.list_webhook_catalog_destinations_v1(org,other_client,'fixture.event')), 0::bigint,
  'client filter narrows the tenant') FROM catalog_fixture;
SELECT is((SELECT count(*) FROM api.list_webhook_catalog_destinations_v1(org,client,'fixture.event',dest)), 0::bigint,
  'cursor excludes the preceding page') FROM catalog_fixture;
RESET ROLE;
UPDATE public.webhook_destinations SET circuit_state = 'closed' WHERE id = (SELECT dest FROM catalog_fixture);
UPDATE public.webhook_subscriptions SET schema_version = 1, enabled = true
WHERE destination_id = (SELECT dest FROM catalog_fixture);
SET LOCAL ROLE authenticated;
SELECT is((SELECT schema_version FROM api.list_webhook_catalog_destinations_v1(org,client,'fixture.event')), 1,
  'the operator loaded version one') FROM catalog_fixture;
RESET ROLE;

-- Simulate an update after the catalog read and before the operator sends.
UPDATE public.webhook_subscriptions SET schema_version = 2 WHERE destination_id = (SELECT dest FROM catalog_fixture);
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT api.send_webhook_test_event_v1(other_dest,'fixture.event','{}','sample',1)
  FROM catalog_fixture$$, '42501', 'webhook_destination_scope_denied',
  'a tenant writer cannot inspect a foreign subscription by submitting a sample');
SELECT throws_ok($$SELECT api.send_webhook_test_event_v1(dest,'fixture.event','{}','sample',NULL)
  FROM catalog_fixture$$, '22023', 'webhook_subscription_version_mismatch',
  'an explicit null version cannot bypass the subscription check');
SELECT throws_ok($$SELECT api.send_webhook_test_event_v1(dest,'fixture.event','{"v":1}','sample',1)
  FROM catalog_fixture$$, '22023', 'webhook_subscription_version_mismatch',
  'stale sample is rejected before enqueue');
RESET ROLE;
SELECT is((SELECT count(*) FROM public.outbound_calls WHERE target_id = client), 0::bigint,
  'no outbound call for the stale sample') FROM catalog_fixture;
SELECT is((SELECT count(*) FROM public.webhook_test_events WHERE destination_id = dest), 0::bigint,
  'no stale receipt') FROM catalog_fixture;

SET LOCAL ROLE authenticated;
CREATE TEMP TABLE catalog_receipt AS
SELECT api.send_webhook_test_event_v1(dest,'fixture.event','{"v":2}','sample',2) AS receipt FROM catalog_fixture;
RESET ROLE;
SELECT is((SELECT jsonb_build_object('id', t.id, 'outbound_call_id', c.id, 'deduplicated', false)
  FROM public.webhook_test_events t JOIN public.outbound_calls c ON c.id = t.outbound_call_id
  WHERE t.destination_id = dest AND t.schema_version = 2 AND c.target_id = client AND c.body = '{"v":2}'),
  receipt, 'matching sample produces the queued version and receipt') FROM catalog_fixture, catalog_receipt;

UPDATE public.webhook_subscriptions SET schema_version = 3 WHERE destination_id = (SELECT dest FROM catalog_fixture);
SET LOCAL ROLE authenticated;
SELECT is(api.send_webhook_test_event_v1(dest,'fixture.event','{"v":2}','sample',2),
  receipt || '{"deduplicated":true}'::jsonb, 'retry after version change returns the same receipt')
FROM catalog_fixture, catalog_receipt;
SELECT is(api.send_webhook_test_event_v1(dest,'fixture.event','{"v":2}','sample'),
  receipt || '{"deduplicated":true}'::jsonb, 'four-argument clients still resolve the same receipt')
FROM catalog_fixture, catalog_receipt;
SELECT throws_ok($$SELECT api.send_webhook_test_event_v1(dest,'fixture.event','{"v":2}','sample',3)
  FROM catalog_fixture$$, '23505', 'webhook_test_event_idempotency_conflict',
  'same payload and key cannot be reinterpreted as a different version');
RESET ROLE;
SELECT is((SELECT count(*) FROM public.outbound_calls WHERE target_id = client), 1::bigint,
  'only one outbound call after retries') FROM catalog_fixture;

SELECT set_config('request.jwt.claims', jsonb_build_object('sub',reader,'role','authenticated')::text, true),
  set_config('request.jwt.claim.sub', reader::text, true) FROM catalog_fixture;
SET LOCAL ROLE authenticated;
SELECT is(ARRAY(SELECT destination_id FROM api.list_webhook_catalog_destinations_v1(org,NULL,'fixture.event')),
  ARRAY[dest], 'client reader sees own destination only even without a client filter') FROM catalog_fixture;
RESET ROLE;
SELECT * FROM finish();
ROLLBACK;
