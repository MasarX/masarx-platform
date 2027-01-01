BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SET LOCAL timezone TO 'UTC';
SELECT no_plan();

SELECT is_empty($$
  SELECT dataset_key FROM public.tenant_export_registry_v1
  WHERE enabled AND source_table IN ('webhook_destinations', 'webhook_subscriptions',
    'webhook_destination_state_transitions', 'webhook_test_events')
    AND (source_schema <> 'api' OR scope_mode <> 'relation' OR tenant_column IS DISTINCT FROM 'organization_id'
      OR relation_table IS DISTINCT FROM 'clients' OR relation_fk_column IS DISTINCT FROM 'client_id'
      OR relation_tenant_column IS DISTINCT FROM 'organization_id' OR key_columns <> ARRAY['id'])
$$, 'no alias can expose an enabled raw source or use a partial ownership check');

CREATE FUNCTION pg_temp.wh_export_id(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('30070000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$$;

SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO public.organizations (id, name, slug)
SELECT pg_temp.wh_export_id(n), 'Webhook export ' || n, 'wh-export-' || n FROM generate_series(1,2) n;
SELECT set_config('app.organization_onboarding_source', '', true);
INSERT INTO public.clients (id, organization_id, name, slug, status)
SELECT pg_temp.wh_export_id(n), pg_temp.wh_export_id(org), 'Client ' || n, 'wh-export-' || n, 'active'
FROM (VALUES (11,1), (12,1), (13,2), (14,1)) c(n,org);

INSERT INTO auth.users (id, email)
SELECT pg_temp.wh_export_id(n), 'wh-export-' || n || '@example.test' FROM generate_series(21,23) n;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT pg_temp.wh_export_id(n), pg_temp.wh_export_id(org), 'wh-export-' || n || '@example.test',
       'Reader ' || n, kind, 'active', 'tenant'
FROM (VALUES (21,1,'ops_admin'), (22,2,'ops_admin'), (23,1,'driver')) u(n,org,kind)
ON CONFLICT (id) DO UPDATE SET organization_id = EXCLUDED.organization_id, user_type = EXCLUDED.user_type,
  status = EXCLUDED.status, access_scope_type = EXCLUDED.access_scope_type;

INSERT INTO public.webhook_destinations (id, organization_id, client_id, name, endpoint_url)
SELECT pg_temp.wh_export_id(n), c.organization_id, c.id, 'Destination ' || n,
       'https://receiver.example.test/private-route'
FROM generate_series(31,34) n JOIN public.clients c ON c.id = pg_temp.wh_export_id(n - 20);

-- 31/32 and 33 are healthy. 34 and its matching children become stale when
-- the client moves. 35 conflicts only on client, 36 on both, 37 only on org
-- (its client will belong to org 2 but the destination still names org 1).
CREATE TEMP TABLE wh_export_children AS
SELECT pg_temp.wh_export_id(n) id, pg_temp.wh_export_id(org) organization_id,
       pg_temp.wh_export_id(client) client_id, pg_temp.wh_export_id(dest) destination_id,
       'synthetic.' || n event_key
FROM (VALUES (31,1,11,31), (32,1,12,32), (33,2,13,33), (34,1,14,34),
             (35,1,11,32), (36,1,12,33), (37,2,14,34)) f(n,org,client,dest);

INSERT INTO public.webhook_subscriptions (id, organization_id, client_id, destination_id, event_key, schema_version, filter)
SELECT id, organization_id, client_id, destination_id, event_key, 1, '{"private":true}' FROM wh_export_children;
INSERT INTO public.webhook_destination_state_transitions
  (id, organization_id, client_id, destination_id, from_state, to_state, failure_count, reason, idempotency_key)
SELECT id, organization_id, client_id, destination_id, 'closed', 'disabled', 1, 'private reason', event_key
FROM wh_export_children;
INSERT INTO public.webhook_test_events
  (id, organization_id, client_id, destination_id, event_key, schema_version, idempotency_key, payload_hash, payload)
SELECT id, organization_id, client_id, destination_id, event_key, 1, event_key, 'digest', '{"private":true}'
FROM wh_export_children;
UPDATE public.clients SET organization_id = pg_temp.wh_export_id(2) WHERE id = pg_temp.wh_export_id(14);

-- Reproduce the original direct selector against the very same fixtures.
SELECT is(ARRAY(SELECT id FROM public.webhook_test_events t WHERE organization_id = pg_temp.wh_export_id(1)
                AND to_jsonb(t) ? 'payload' ORDER BY id),
  ARRAY[pg_temp.wh_export_id(31),pg_temp.wh_export_id(32),pg_temp.wh_export_id(34),
        pg_temp.wh_export_id(35),pg_temp.wh_export_id(36)],
  'organization alone includes private payloads and three conflicting events');
SELECT is((SELECT count(*) FROM api.webhook_destinations WHERE id = pg_temp.wh_export_id(34)), 1::bigint,
  'the privileged catalog still sees the stale destination before the client owner check');

CREATE FUNCTION pg_temp.wh_export_actor(n int) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', pg_temp.wh_export_id(n)::text, true),
    set_config('request.jwt.claim.role', 'authenticated', true),
    set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.wh_export_id(n),
      'role', 'authenticated', 'aal', 'aal2')::text, true);
$$;

CREATE FUNCTION pg_temp.check_wh_export(org int, ids uuid[]) RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  dataset text;
  label text;
  manifest jsonb;
  expected jsonb;
  actual jsonb;
  page jsonb;
  boundary text;
BEGIN
  PERFORM pg_temp.wh_export_actor(20 + org);
  SET LOCAL ROLE authenticated;
  manifest := api.tenant_export_manifest_v1();
  RESET ROLE;
  FOREACH dataset IN ARRAY ARRAY['webhook_destinations','webhook_subscriptions',
                                 'webhook_destination_state_transitions','webhook_test_events'] LOOP
    label := dataset || ' tenant ' || org;
    -- Pin membership independently of the view, and compare every projected value.
    EXECUTE format('SELECT jsonb_agg(to_jsonb(v) ORDER BY v.id) FROM api.%I v WHERE v.id = ANY($1)', dataset)
      INTO expected USING ids;
    RETURN NEXT is(jsonb_array_length(expected), cardinality(ids), label || ' has all healthy controls');
    RETURN NEXT is((SELECT jsonb_agg(row_data ORDER BY id)
      FROM public.tenant_export_rows_v1(pg_temp.wh_export_id(org), dataset, NULL, 1000)),
      expected, label || ' privileged reader exports only healthy projections');
    RETURN NEXT is((SELECT (d->>'rows')::int FROM jsonb_array_elements(manifest->'datasets') d
      WHERE d->>'key' = dataset AND d->>'source_table' = 'api.' || dataset),
      cardinality(ids), label || ' manifest counts the scoped view');
    FOR version IN 1..2 LOOP
      boundary := NULL;
      actual := '[]'::jsonb;
      FOR i IN 1..cardinality(ids) + 1 LOOP
        SET LOCAL ROLE authenticated;
        page := CASE version WHEN 1 THEN api.tenant_export_page_v1(dataset, boundary::uuid, 1)
          ELSE api.tenant_export_page_v2(dataset, boundary, 1) END;
        RESET ROLE;
        RETURN NEXT is(page->>'manifest_checksum', manifest->>'manifest_checksum', label || ' binds the manifest');
        RETURN NEXT is(page->>'checksum', encode(digest((page->'rows')::text, 'sha256'), 'hex'),
          label || ' checksum covers only the disclosed page');
        RETURN NEXT is(page->>'cursor', ids[i]::text, label || ' v' || version || ' cursor ' || i);
        RETURN NEXT is(page->>'next', page->>'cursor', label || ' next agrees with cursor');
        boundary := page->>'next';
        actual := actual || (page->'rows');
      END LOOP;
      RETURN NEXT is(page->'rows', '[]'::jsonb, label || ' v' || version || ' exhausts the final cursor');
      RETURN NEXT is(actual, expected, label || ' v' || version || ' pages match healthy catalog rows in order');
      RETURN NEXT ok(NOT EXISTS (SELECT FROM jsonb_array_elements(actual) r WHERE r ?|
        ARRAY['endpoint_url','headers','method','auth_config_id','filter','reason','payload','payload_hash',
              'idempotency_key','outbound_call_id']), label || ' v' || version || ' omits private keys entirely');
    END LOOP;
  END LOOP;
END;
$test$;
SELECT * FROM pg_temp.check_wh_export(1, ARRAY[pg_temp.wh_export_id(31),pg_temp.wh_export_id(32)]);
SELECT * FROM pg_temp.check_wh_export(2, ARRAY[pg_temp.wh_export_id(33)]);

SELECT pg_temp.wh_export_actor(23);
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT api.tenant_export_page_v1('webhook_destinations')$$,
  '42501', 'tenant_user_required: organizations.write', 'driver cannot request legacy pages');
SELECT throws_ok($$SELECT api.tenant_export_page_v2('webhook_test_events')$$,
  '42501', 'tenant_user_required: organizations.write', 'driver cannot request full-key pages');
RESET ROLE;

UPDATE public.tenant_export_registry_v1 SET enabled = false WHERE dataset_key = 'webhook_test_events';
SELECT pg_temp.wh_export_actor(21);
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT api.tenant_export_page_v2('webhook_test_events')$$,
  '22023', 'export_dataset_unknown', 'disabled projection never falls back to the public table');
SELECT throws_ok($$SELECT api.tenant_export_page_v1('public.webhook_destinations')$$,
  '22023', 'export_dataset_unknown', 'a schema-qualified dataset cannot select the raw table');
RESET ROLE;
SELECT * FROM finish();
ROLLBACK;
