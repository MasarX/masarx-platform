BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT plan(8);
SELECT ok(NOT has_function_privilege('anon',
  'api.list_webhook_catalog_destinations_v1(uuid,uuid,text,uuid,integer)', 'EXECUTE'),
  'anonymous requests cannot list destinations');
SELECT ok(NOT (SELECT prosecdef FROM pg_proc WHERE oid =
  'api.list_webhook_catalog_destinations_v1(uuid,uuid,text,uuid,integer)'::regprocedure),
  'caller RLS applies to both relations');

CREATE TEMP TABLE catalog_fixture AS SELECT gen_random_uuid() org, gen_random_uuid() other_org,
  gen_random_uuid() client, gen_random_uuid() other_client, gen_random_uuid() actor,
  gen_random_uuid() dest, gen_random_uuid() other_dest;
GRANT SELECT ON catalog_fixture TO authenticated;
INSERT INTO public.organizations(id, name, slug)
SELECT org, 'Catalog fixture', 'catalog-' || org FROM catalog_fixture
UNION ALL SELECT other_org, 'Other tenant', 'catalog-' || other_org FROM catalog_fixture;
INSERT INTO public.clients(id, organization_id, name, slug, status)
SELECT client, org, 'Client', 'client-' || client, 'active' FROM catalog_fixture
UNION ALL SELECT other_client, other_org, 'Other client', 'client-' || other_client, 'active' FROM catalog_fixture;
INSERT INTO public.users(id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT actor, org, actor || '@example.test', 'Catalog reader', 'ops_admin', 'active', 'tenant' FROM catalog_fixture;
INSERT INTO public.webhook_destinations(id, organization_id, client_id, name, endpoint_url, circuit_state)
SELECT dest, org, client, 'Receiver', 'https://example.com/webhooks', 'disabled' FROM catalog_fixture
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
  WHERE subscription_enabled IS NULL AND schema_version IS NULL), 1::bigint,
  'an unsubscribed destination remains visible') FROM catalog_fixture;
SELECT is((SELECT count(*) FROM api.list_webhook_catalog_destinations_v1(other_org,NULL,'fixture.event')), 0::bigint,
  'supplying another tenant does not bypass RLS') FROM catalog_fixture;
SELECT is((SELECT count(*) FROM api.list_webhook_catalog_destinations_v1(org,other_client,'fixture.event')), 0::bigint,
  'client filter narrows the tenant') FROM catalog_fixture;
SELECT is((SELECT count(*) FROM api.list_webhook_catalog_destinations_v1(org,client,'fixture.event',dest)), 0::bigint,
  'cursor excludes the preceding page') FROM catalog_fixture;
RESET ROLE;
SELECT * FROM finish();
ROLLBACK;
