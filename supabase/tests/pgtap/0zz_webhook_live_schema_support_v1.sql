BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(59);

SELECT ok(NOT p.prosecdef AND p.provolatile = 's'
  AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
  AND has_function_privilege('service_role', p.oid, 'EXECUTE')
  AND NOT has_function_privilege('anon', p.oid, 'EXECUTE'),
  'live support uses invoker visibility and excludes anonymous calls')
FROM pg_proc p WHERE p.oid = 'public.webhook_live_schema_supported_v1(text,integer)'::regprocedure;

CREATE TEMP TABLE fixture AS SELECT gen_random_uuid() org, gen_random_uuid() other_org,
  gen_random_uuid() client, gen_random_uuid() other_client, gen_random_uuid() writer,
  gen_random_uuid() viewer, gen_random_uuid() dest, gen_random_uuid() sample_dest,
  gen_random_uuid() legacy_dest, gen_random_uuid() other_dest, gen_random_uuid() migrated_dest;
GRANT SELECT ON fixture TO authenticated;
SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO public.organizations(id, name, slug)
SELECT org, 'Webhook tenant', 'live-' || org FROM fixture
UNION ALL SELECT other_org, 'Other tenant', 'live-' || other_org FROM fixture;
SELECT set_config('app.organization_onboarding_source', '', true);
INSERT INTO public.clients(id, organization_id, name, slug, status)
SELECT client, org, 'Client', 'live-' || client, 'active' FROM fixture
UNION ALL SELECT other_client, other_org, 'Other client', 'live-' || other_client, 'active' FROM fixture;
INSERT INTO public.users(id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT writer, org, writer || '@example.test', 'Writer', 'ops_admin', 'active', 'tenant' FROM fixture
UNION ALL SELECT viewer, org, viewer || '@example.test', 'Viewer', 'finance_viewer', 'active', 'tenant' FROM fixture;
INSERT INTO public.webhook_destinations(id, organization_id, client_id, name, endpoint_url)
SELECT dest, org, client, 'Live', 'https://example.com/live' FROM fixture
UNION ALL SELECT sample_dest, org, client, 'Sample', 'https://example.com/sample' FROM fixture
UNION ALL SELECT legacy_dest, org, client, 'Existing', 'https://example.com/existing' FROM fixture
UNION ALL SELECT migrated_dest, org, client, 'Migrated', 'https://example.com/migrated' FROM fixture
UNION ALL SELECT other_dest, other_org, other_client, 'Other', 'https://example.com/other' FROM fixture;
INSERT INTO public.webhook_event_schema_catalog(event_key, version, title_en, title_ar, schema, sample_payload)
VALUES ('shipment.status_changed', 2, 'Sample', 'عينة', '{}', '{"v":2}'),
       ('sample.unimplemented', 1, 'Other', 'آخر', '{}', '{}');
INSERT INTO public.webhook_subscriptions(organization_id, client_id, destination_id, event_key, schema_version, filter)
SELECT org, client, legacy_dest, 'shipment.status_changed', 2, '{"keep":true}' FROM fixture;

-- Migrated bindings have no recorded live intent, even for supported v1.
INSERT INTO public.webhook_subscriptions(organization_id, client_id, destination_id, event_key, schema_version, test_only, enabled)
SELECT org, client, migrated_dest, 'shipment.status_changed', 1, true, false FROM fixture;

-- The destination FK does not guarantee matching ownership on a child.
INSERT INTO public.webhook_subscriptions(organization_id, client_id, destination_id, event_key, schema_version, test_only)
SELECT other_org, other_client, dest, 'sample.unimplemented', 1, true FROM fixture;

CREATE FUNCTION pg_temp.args(target uuid, version_no integer) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('destination_id', target, 'event_key', 'shipment.status_changed',
                            'schema_version', version_no)
$$;

CREATE FUNCTION pg_temp.toggle(target uuid, turn_on boolean) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('destination_id', target, 'event_key', 'shipment.status_changed', 'enabled', turn_on)
$$;

-- Exercise the version-pinned sender when deployed, and the existing four-arg
-- sender on a database that has only the original catalog migration.
CREATE FUNCTION pg_temp.send_sample(target uuid) RETURNS jsonb LANGUAGE plpgsql AS $$
BEGIN
  IF to_regprocedure('api.send_webhook_test_event_v1(uuid,text,jsonb,text,integer)') IS NOT NULL THEN
    RETURN api.send_webhook_test_event_v1(target, 'shipment.status_changed', '{"v":2}', 'sample', 2);
  END IF;
  RETURN api.send_webhook_test_event_v1(target, 'shipment.status_changed', '{"v":2}', 'sample');
END;
$$;

-- Exercise the registration boundary both before and after the delivery migration.
-- This transaction-local stand-in never emits or replaces the actual handler.
DO $fixture$
BEGIN
  IF to_regprocedure('public.webhook_status_changed_v1()') IS NULL THEN
    CREATE FUNCTION public.webhook_status_changed_v1() RETURNS trigger LANGUAGE plpgsql AS
      $stub$ BEGIN RETURN NULL; END; $stub$;
    CREATE TRIGGER trg_webhook_status_changed_v1 AFTER UPDATE OF status ON public.shipments
      FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
      EXECUTE FUNCTION public.webhook_status_changed_v1();
  END IF;
END;
$fixture$;
ALTER TABLE public.shipments DISABLE TRIGGER trg_webhook_status_changed_v1;

SELECT set_config('request.jwt.claims', jsonb_build_object('sub',writer,'role','authenticated')::text, true),
  set_config('request.jwt.claim.sub', writer::text, true),
  set_config('request.jwt.claim.role','authenticated',true) FROM fixture;
SET LOCAL ROLE authenticated;
SELECT is(public.webhook_live_schema_supported_v1('shipment.status_changed',1), false,
  'the active contract alone cannot register a live serializer');
SELECT throws_ok($$SELECT public.upsert_webhook_subscription_v1(pg_temp.args(dest,1)) FROM fixture$$,
  '22023', 'webhook_live_schema_unsupported', 'no live opt-in before emitter activation');
SELECT is((SELECT count(*) FROM public.webhook_subscriptions WHERE destination_id = dest), 0::bigint,
  'failed activation leaves no binding') FROM fixture;
SELECT ok((public.upsert_webhook_subscription_v1(pg_temp.args(sample_dest,1) || '{"test_only":true}')).test_only,
  'explicit samples can be configured before rollout') FROM fixture;
SELECT throws_ok($$SELECT public.upsert_webhook_subscription_v1(pg_temp.args(sample_dest,1)
  || '{"test_only":false,"enabled":true}') FROM fixture$$, '22023', 'webhook_live_schema_unsupported',
  'even an explicit promotion cannot bypass a missing emitter');
SELECT ok(NOT (public.upsert_webhook_subscription_v1(pg_temp.toggle(sample_dest,false))).enabled,
  'pause v1 sample before activation') FROM fixture;
RESET ROLE;
ALTER TABLE public.shipments ENABLE TRIGGER trg_webhook_status_changed_v1;
SET LOCAL ROLE service_role;
SELECT is(public.webhook_live_schema_supported_v1('shipment.status_changed',1), true,
  'a service caller can check deployed support');
RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT is(public.webhook_live_schema_supported_v1('shipment.status_changed',1), true,
  'the authorized onboarding reader sees active v1');
SELECT ok((public.upsert_webhook_subscription_v1(pg_temp.toggle(sample_dest,true))).test_only,
  're-enabling a v1 sample across rollout retains sample intent') FROM fixture;
SELECT ok((public.upsert_webhook_subscription_v1(pg_temp.toggle(migrated_dest,true))).test_only,
  're-enabling a migrated v1 binding cannot claim a live URL') FROM fixture;
SELECT throws_ok($$SELECT public.upsert_webhook_subscription_v1(pg_temp.toggle(sample_dest,true)
  || '{"test_only":false}') FROM fixture$$, '22023', 'webhook_subscription_conflict',
  'promotion must specify the intended version');
SELECT throws_ok($$SELECT public.upsert_webhook_subscription_v1(pg_temp.args(sample_dest,1)
  || '{"test_only":false}') FROM fixture$$, '22023', 'webhook_subscription_conflict',
  'promotion requires explicit enablement');
SELECT ok(EXISTS (SELECT FROM api.webhook_event_schema_catalog WHERE event_key = 'shipment.status_changed' AND version = 2)
  AND NOT public.webhook_live_schema_supported_v1('shipment.status_changed',2)
  AND NOT public.webhook_live_schema_supported_v1('sample.unimplemented',1),
  'publishing another version or event cannot widen support');
SELECT is(public.webhook_live_schema_supported_v1(k, v), false, 'closed for ' || label)
FROM (VALUES (NULL::text,1,'null event'), ('shipment.status_changed',NULL::integer,'null version'),
             ('unknown.event',1,'unknown event'), ('shipment.status_changed',99,'unknown version')) bad(k,v,label);
SELECT is((SELECT count(*) FROM public.resolve_webhook_destinations_v1(org,client)), 0::bigint,
  'neither pre-existing unsupported rows nor samples become live at rollout') FROM fixture;
SELECT throws_ok($$SELECT public.upsert_webhook_subscription_v1(pg_temp.args(other_dest,2)) FROM fixture$$,
  '42501', 'webhook_destination_scope_denied', 'scope is checked before live support');
SELECT throws_ok($$SELECT public.upsert_webhook_subscription_v1(pg_temp.args(other_dest,2) || '{"test_only":true}') FROM fixture$$,
  '42501', 'webhook_destination_scope_denied', 'samples cannot cross tenants');
SELECT throws_ok($$SELECT public.upsert_webhook_subscription_v1(pg_temp.args(dest,NULL)) FROM fixture$$,
  '22023', 'webhook_event_schema_not_found', 'explicit null does not become v1');
SELECT throws_ok($$SELECT public.upsert_webhook_subscription_v1(pg_temp.args(dest,2)) FROM fixture$$,
  '22023', 'webhook_live_schema_unsupported', 'new live v2 is rejected');

SELECT throws_ok($$SELECT public.upsert_webhook_subscription_v1(pg_temp.toggle(dest,true)) FROM fixture$$,
  '22023', 'webhook_subscription_version_mismatch', 'a stale toggle cannot recreate a missing row as live v1');
SELECT throws_ok($$SELECT public.upsert_webhook_subscription_v1(pg_temp.args(dest,1)
  || '{"event_key":"sample.unimplemented","test_only":true}') FROM fixture$$,
  '22023', 'webhook_subscription_conflict', 'a conflicting row outside locked scope cannot be overwritten');

CREATE TEMP TABLE original AS
SELECT public.upsert_webhook_subscription_v1(pg_temp.args(dest,1) || '{"filter":{"mode":"allowlist","statuses":["delivered"]}}') AS row_data FROM fixture;
SELECT is((public.upsert_webhook_subscription_v1(pg_temp.args(dest,1) || '{"filter":{"mode":"allowlist","statuses":["delivered"]}}')).id,
  (row_data).id, 'duplicate upserts retain the same subscription') FROM fixture, original;
SELECT throws_ok($$SELECT public.upsert_webhook_subscription_v1(pg_temp.args(dest,2) || '{"enabled":true}') FROM fixture$$,
  '22023', 'webhook_live_schema_unsupported', 'cannot switch live v1 to active v2');
SELECT throws_ok($$SELECT public.upsert_webhook_subscription_v1(pg_temp.args(dest,2) || '{"test_only":true}') FROM fixture$$,
  '22023', 'webhook_subscription_conflict', 'sample requests cannot replace a live binding');
SELECT throws_ok($$SELECT public.upsert_webhook_subscription_v1(pg_temp.args(dest,2) || '{"enabled":false}') FROM fixture$$,
  '22023', 'webhook_subscription_version_mismatch', 'stale disable cannot rewrite or stop v1');
SELECT throws_ok($$SELECT public.upsert_webhook_subscription_v1(pg_temp.args(dest,1) || '{"enabled":false,"test_only":true}') FROM fixture$$,
  '22023', 'webhook_subscription_version_mismatch', 'a sample stop cannot disable a live binding');
SELECT is((SELECT to_jsonb(s) FROM public.webhook_subscriptions s WHERE s.destination_id = dest),
  to_jsonb(row_data), 'rejections leave all live fields unchanged') FROM fixture, original;

SELECT ok(NOT (public.upsert_webhook_subscription_v1(pg_temp.toggle(dest,false))).enabled,
  'pause a filtered live subscription') FROM fixture;
SELECT throws_ok($$SELECT public.upsert_webhook_subscription_v1(pg_temp.toggle(dest,true) || '{"filter":{}}')
  FROM fixture$$, '22023', 'webhook_subscription_filter_mismatch', 'implicit filter reset rejected');
SELECT throws_ok($$SELECT public.upsert_webhook_subscription_v1(pg_temp.toggle(dest,true) || '{"expected_filter":{}}')
  FROM fixture$$, '22023', 'webhook_subscription_filter_mismatch', 'stale filter cannot enable a paused binding');
SELECT ok(EXISTS (SELECT FROM public.webhook_subscriptions WHERE destination_id = dest AND NOT enabled),
  'rejected edits leave the subscription paused') FROM fixture;
SELECT is(to_jsonb(public.upsert_webhook_subscription_v1(pg_temp.toggle(dest,true))) - 'updated_at',
  to_jsonb(row_data) - 'updated_at', 're-enable preserves the live version, mode and status allowlist')
FROM fixture, original;
SELECT is((public.upsert_webhook_subscription_v1(pg_temp.args(dest,1) || jsonb_build_object(
  'expected_filter', (row_data).filter, 'filter', '{"mode":"allowlist","statuses":["cancelled"]}'::jsonb))).filter,
  '{"mode":"allowlist","statuses":["cancelled"]}'::jsonb, 'matching prior filter permits a deliberate change')
FROM fixture, original;

SELECT throws_ok($$SELECT public.upsert_webhook_subscription_v1(pg_temp.args(sample_dest,2) || '{"test_only":true}')
  FROM fixture$$, '22023', 'webhook_subscription_version_mismatch', 'changing versions requires the previous version');
SELECT ok((public.upsert_webhook_subscription_v1(pg_temp.args(sample_dest,2)
  || '{"test_only":true,"expected_schema_version":1,"filter":{"mode":"all"},"expected_filter":{}}')).test_only,
  'active v2 remains configurable for samples') FROM fixture;
SELECT ok(NOT (public.upsert_webhook_subscription_v1(pg_temp.toggle(sample_dest,false))).enabled,
  'pause v2 sample') FROM fixture;
SELECT throws_ok($$SELECT public.upsert_webhook_subscription_v1(pg_temp.args(sample_dest,1)
  || '{"expected_schema_version":1,"enabled":true,"test_only":false}') FROM fixture$$,
  '22023', 'webhook_subscription_version_mismatch', 'stale v1 promotion cannot replace the paused v2 sample');
SELECT throws_ok($$SELECT public.upsert_webhook_subscription_v1(pg_temp.args(sample_dest,2)
  || '{"test_only":false,"enabled":true}') FROM fixture$$, '22023', 'webhook_live_schema_unsupported',
  'active v2 cannot be promoted to live');
SELECT ok((public.upsert_webhook_subscription_v1(pg_temp.toggle(sample_dest,true))).test_only,
  're-enabling v2 without version or mode retains sample intent') FROM fixture;
SELECT ok(EXISTS (SELECT FROM public.webhook_subscriptions WHERE destination_id = sample_dest AND enabled
  AND test_only AND schema_version = 2 AND filter = '{"mode":"all"}'), 'v2 sample retains its filter and version') FROM fixture;
SELECT throws_ok($$SELECT public.upsert_webhook_subscription_v1(pg_temp.toggle(legacy_dest,true)) FROM fixture$$,
  '22023', 'webhook_live_schema_unsupported', 'unsupported legacy live rows cannot implicitly switch to v1');
SELECT is(ARRAY(SELECT id FROM public.resolve_webhook_destinations_v1(org,client,'shipment.status_changed')),
  ARRAY[dest], 'only the enabled live v1 binding resolves') FROM fixture;

SELECT ok(EXISTS (SELECT FROM api.webhook_subscriptions s WHERE s.destination_id = sample_dest
  AND s.test_only AND s.enabled AND s.schema_version = 2), 'safe projection identifies enabled samples') FROM fixture;
CREATE TEMP TABLE receipt AS SELECT pg_temp.send_sample(sample_dest) AS result FROM fixture;
SELECT is(api.send_webhook_test_event_v1(sample_dest,'shipment.status_changed','{"v":2}','sample'),
  result || '{"deduplicated":true}'::jsonb, 'sample retry returns the original receipt') FROM fixture, receipt;
RESET ROLE;
SELECT is((SELECT count(*) FROM public.webhook_test_events t JOIN public.outbound_calls j ON j.id = t.outbound_call_id
  WHERE t.destination_id = sample_dest AND t.schema_version = 2 AND j.target_id = client
    AND j.context->>'test_event' = 'true' AND j.body = '{"v":2}'), 1::bigint,
  'one test job carries the requested v2 payload') FROM fixture;

SET LOCAL ROLE authenticated;
SELECT ok(NOT (public.upsert_webhook_subscription_v1(pg_temp.args(migrated_dest,1)
  || '{"test_only":false,"enabled":true}')).test_only, 'explicit promotion to deployed v1 succeeds') FROM fixture;
SELECT ok(EXISTS (SELECT FROM public.resolve_webhook_destinations_v1(org,client) WHERE id = migrated_dest),
  'only deliberate promotion makes the former sample routable') FROM fixture;
RESET ROLE;

UPDATE public.webhook_event_schema_catalog SET is_active = false WHERE event_key = 'shipment.status_changed';
SET LOCAL ROLE authenticated;
SELECT is(public.webhook_live_schema_supported_v1('shipment.status_changed',1), false,
  'deactivating a published contract immediately withdraws support');
SELECT throws_ok($$SELECT public.upsert_webhook_subscription_v1(pg_temp.args(dest,1)) FROM fixture$$,
  '22023', 'webhook_event_schema_not_found', 'stale v1 selection is rejected');
SELECT throws_ok($$SELECT public.upsert_webhook_subscription_v1(pg_temp.args(sample_dest,2) || '{"test_only":true}') FROM fixture$$,
  '22023', 'webhook_event_schema_not_found', 'deactivated v2 cannot be rebound as a sample');
SELECT is((SELECT count(*) FROM public.resolve_webhook_destinations_v1(org,client)), 0::bigint,
  'stale bindings disappear from resolution') FROM fixture;
SELECT ok(NOT (public.upsert_webhook_subscription_v1(pg_temp.args(legacy_dest,2) || '{"enabled":false}')).enabled,
  'a pre-existing unsupported and retired version can still be disabled') FROM fixture;
SELECT ok(EXISTS (SELECT FROM public.webhook_subscriptions s WHERE s.destination_id = legacy_dest
  AND NOT s.enabled AND s.schema_version = 2 AND s.filter = '{"keep":true}'),
  'disabling preserves the previous filter and version') FROM fixture;
RESET ROLE;

SELECT set_config('request.jwt.claims', jsonb_build_object('sub',viewer,'role','authenticated')::text, true),
  set_config('request.jwt.claim.sub', viewer::text, true) FROM fixture;
UPDATE public.webhook_event_schema_catalog SET is_active = true WHERE event_key = 'shipment.status_changed';
SET LOCAL ROLE authenticated;
SELECT is(public.webhook_live_schema_supported_v1('shipment.status_changed',1), false,
  'invoker cannot bypass catalog read policy');
SELECT throws_ok($$SELECT public.upsert_webhook_subscription_v1(pg_temp.args(dest,1)) FROM fixture$$,
  '42501', 'Capability denied: webhooks.write', 'read-only actor cannot write bindings');
RESET ROLE;
SELECT * FROM finish();
ROLLBACK;
