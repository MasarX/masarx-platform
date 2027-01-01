BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(40);

CREATE FUNCTION pg_temp.wh_id(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('30420000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$$;

SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO public.organizations (id, name, slug)
SELECT pg_temp.wh_id(n), 'Webhook tenant ' || n, 'wh-contract-' || n FROM generate_series(1,2) n;
SELECT set_config('app.organization_onboarding_source', '', true);

INSERT INTO public.clients (id, organization_id, name, slug, status)
SELECT pg_temp.wh_id(n), pg_temp.wh_id(org), 'Client ' || n, 'wh-contract-' || n, 'active'
FROM (VALUES (11,1), (12,1), (13,2)) AS c(n,org);

INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type, access_scope_id, status)
SELECT pg_temp.wh_id(n), pg_temp.wh_id(1), 'wh-' || n || '@example.test', 'Reader ' || n,
       kind, scope, pg_temp.wh_id(client), 'active'
FROM (VALUES (21,'ops_admin','tenant',NULL), (22,'client_admin','client',11),
             (23,'finance_viewer','tenant',NULL), (24,'super_admin','platform',NULL)) AS u(n,kind,scope,client);

-- The platform RPC can extend immutable lookups. Exercise every write below
-- with an active extra state so lookup membership alone cannot pass the test.
DO $$
DECLARE
  definition_id uuid := (SELECT id FROM public.lookup_definitions WHERE category = 'webhook_circuit_state');
BEGIN
  PERFORM set_config('request.jwt.claim.sub', pg_temp.wh_id(24)::text, true);
  SET LOCAL request.jwt.claim.role = 'authenticated';
  SET LOCAL ROLE authenticated;
  PERFORM api.lookup_value_create_v1(jsonb_build_object(
    'lookup_definition_id', definition_id, 'value', 'open', 'label', 'Open', 'status', 'active'));
  RESET ROLE;
  RESET request.jwt.claim.role;
  PERFORM set_config('request.jwt.claim.sub', '', true);
END;
$$;
SELECT ok(EXISTS (
  SELECT FROM public.lookup_values v JOIN public.lookup_definitions d ON d.id = v.lookup_definition_id
  WHERE d.category = 'webhook_circuit_state' AND v.value = 'open' AND v.status = 'active' AND v.retired_at IS NULL
), 'platform registered open as an active webhook lookup');

-- Exercise every legal value and every transition column through real writes.
INSERT INTO public.webhook_destinations (id, organization_id, client_id, name, endpoint_url, method, circuit_state)
SELECT pg_temp.wh_id(n), c.organization_id, c.id, 'Destination ' || n,
       'https://receiver.example.test/callback', method, state
FROM (VALUES (31,11,'POST','closed'), (32,12,'PUT','disabled'), (33,13,'PATCH','half_open')) AS f(n,client,method,state)
JOIN public.clients c ON c.id = pg_temp.wh_id(client);

INSERT INTO public.webhook_destination_state_transitions
  (organization_id, client_id, destination_id, from_state, to_state, failure_count, reason, idempotency_key)
SELECT organization_id, client_id, id, circuit_state, next_state, 0, 'private detail', 'transition'
FROM public.webhook_destinations
JOIN (VALUES (31,'disabled'), (32,'half_open'), (33,'closed')) AS t(n,next_state) ON id = pg_temp.wh_id(n);

SELECT is(ARRAY(
  SELECT ARRAY[d.circuit_state, t.from_state, t.to_state]
  FROM public.webhook_destinations d
  JOIN public.webhook_destination_state_transitions t ON t.destination_id = d.id
  WHERE d.id BETWEEN pg_temp.wh_id(31) AND pg_temp.wh_id(33) ORDER BY d.id
), ARRAY[['closed','closed','disabled'],['disabled','disabled','half_open'],['half_open','half_open','closed']],
  'each webhook state column accepts closed, disabled and half_open');

INSERT INTO public.webhook_subscriptions (organization_id, client_id, destination_id, event_key, schema_version, filter)
SELECT organization_id, client_id, id, 'shipment.status_changed', 1, '{"private":true}'
FROM public.webhook_destinations WHERE id BETWEEN pg_temp.wh_id(31) AND pg_temp.wh_id(33);

INSERT INTO public.webhook_test_events
  (organization_id, client_id, destination_id, event_key, schema_version, idempotency_key, payload_hash, payload)
SELECT organization_id, client_id, id, 'shipment.status_changed', 1, 'test', 'test-digest', '{"private":true}'
FROM public.webhook_destinations WHERE id BETWEEN pg_temp.wh_id(31) AND pg_temp.wh_id(33);

-- A child with conflicting ownership must disappear even for a tenant reader
-- who can read both clients separately.
INSERT INTO public.webhook_test_events
  (organization_id, client_id, destination_id, event_key, schema_version, idempotency_key, payload_hash, payload)
VALUES (pg_temp.wh_id(1), pg_temp.wh_id(11), pg_temp.wh_id(32), 'shipment.status_changed', 1, 'other', 'digest', '{}');

SELECT throws_ok($$
  INSERT INTO public.webhook_destinations (organization_id, client_id, name, endpoint_url, method)
  VALUES (pg_temp.wh_id(1), pg_temp.wh_id(11), 'Invalid', 'https://receiver.example.test/', 'GET')
$$, '23514', 'Invalid lookup value for public.webhook_destinations.method: "GET" is not an allowed value for category "http_method"',
  'inserts enforce the webhook subset of HTTP methods');

SELECT throws_ok(format('UPDATE public.webhook_destinations SET %I = %L WHERE id = pg_temp.wh_id(31)', col, val),
  '23514', format('Invalid lookup value for public.webhook_destinations.%s: "%s" is not an allowed value for category "%s"', col, val, category),
  col || ' rejects "' || val || '"')
FROM (VALUES ('method','GET','http_method'), ('method','DELETE','http_method'), ('method','post','http_method'),
             ('circuit_state','open','webhook_circuit_state'), ('circuit_state','DISABLED','webhook_circuit_state')
) AS bad(col,val,category);

SELECT throws_ok(format($q$
  INSERT INTO public.webhook_destination_state_transitions
    (organization_id, client_id, destination_id, from_state, to_state, failure_count, reason, idempotency_key)
  VALUES (pg_temp.wh_id(1), pg_temp.wh_id(11), pg_temp.wh_id(31), %L, %L, 0, 'bad state', 'bad')
$q$, src, dst), '23514',
  format('Invalid lookup value for public.webhook_destination_state_transitions.%s: "open" is not an allowed value for category "webhook_circuit_state"', col),
  col || ' rejects open')
FROM (VALUES ('from_state','open','closed'), ('to_state','closed','open')) AS bad(col,src,dst);

SELECT lives_ok($$UPDATE public.webhook_destinations SET method = 'PATCH', circuit_state = 'disabled'
                 WHERE id = pg_temp.wh_id(31)$$, 'legal method and circuit changes are accepted');

SELECT is(count(DISTINCT table_name), 4::bigint, 'all four audited tables retain identifiable snapshots')
FROM public.audit_table_changes
WHERE organization_id = pg_temp.wh_id(1) AND table_name IN
  ('webhook_destinations','webhook_subscriptions','webhook_test_events','webhook_destination_state_transitions')
  AND row_new ? 'id';
SELECT ok(bool_and(NOT (coalesce(row_old, '{}') || coalesce(row_new, '{}')) ?|
  ARRAY['endpoint_url','headers','auth_config_id','filter','reason','payload','payload_hash','idempotency_key','outbound_call_id']),
  'prior and current audit images omit routing data, free text and payloads')
FROM public.audit_table_changes
WHERE organization_id = pg_temp.wh_id(1) AND table_name LIKE 'webhook_%';

WITH contracts(name) AS (VALUES ('webhook_destinations'), ('webhook_subscriptions'), ('webhook_test_events'),
  ('webhook_destination_state_transitions'), ('webhook_event_schema_catalog'))
SELECT ok(has_table_privilege('authenticated', v, 'SELECT') AND has_table_privilege('service_role', v, 'SELECT')
  AND NOT has_table_privilege('anon', v, 'SELECT,INSERT,UPDATE,DELETE')
  AND NOT has_table_privilege('authenticated', v, 'INSERT,UPDATE,DELETE')
  AND NOT has_table_privilege('service_role', v, 'INSERT,UPDATE,DELETE')
  AND NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid = v AND NOT attisdropped AND attname IN
    ('endpoint_url','method','headers','auth_config_id','filter','reason','payload','payload_hash',
     'schema','sample_payload','idempotency_key','outbound_call_id')),
  name || ' grants only read access and omits private columns')
FROM contracts CROSS JOIN LATERAL (SELECT ('api.' || name)::regclass AS v) views;

INSERT INTO public.webhook_event_schema_catalog
  (event_key, version, title_en, title_ar, schema, sample_payload, is_active)
VALUES ('contract.inactive', 1, 'Inactive', 'غير نشط', '{}', '{}', false);

SET LOCAL ROLE service_role;
SELECT is(ARRAY(SELECT destination_id FROM api.webhook_test_events
                WHERE destination_id BETWEEN pg_temp.wh_id(31) AND pg_temp.wh_id(33) ORDER BY destination_id),
  ARRAY[pg_temp.wh_id(31),pg_temp.wh_id(32),pg_temp.wh_id(33)],
  'service reads all three valid events and excludes mismatched ownership even with RLS bypass');
RESET ROLE;

CREATE FUNCTION pg_temp.wh_reader(actor int, expected uuid[]) RETURNS SETOF text LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', pg_temp.wh_id(actor)::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub',pg_temp.wh_id(actor),'role','authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(public.user_has_capability_v1('webhooks.read'), cardinality(expected) > 0, 'reader capability ' || actor);
  RETURN NEXT is(ARRAY(SELECT id FROM api.webhook_destinations ORDER BY id), expected, 'destination scope ' || actor);
  RETURN NEXT is(ARRAY(SELECT destination_id FROM api.webhook_subscriptions ORDER BY destination_id), expected, 'subscription scope ' || actor);
  RETURN NEXT is(ARRAY(SELECT destination_id FROM api.webhook_destination_state_transitions ORDER BY destination_id), expected, 'transition scope ' || actor);
  RETURN NEXT is(ARRAY(SELECT destination_id FROM api.webhook_test_events ORDER BY destination_id), expected, 'test-event scope ' || actor);
  RETURN NEXT is(EXISTS (SELECT FROM api.webhook_event_schema_catalog WHERE event_key='shipment.status_changed' AND version=1),
                 cardinality(expected) > 0, 'catalog requires webhook read capability ' || actor);
  RETURN NEXT is((SELECT count(*) FROM api.webhook_event_schema_catalog WHERE event_key='contract.inactive'),
                 0::bigint, 'inactive catalog entries are hidden from reader ' || actor);
  RESET ROLE;
END;
$$;
SELECT * FROM pg_temp.wh_reader(21, ARRAY[pg_temp.wh_id(31),pg_temp.wh_id(32)]);
SELECT * FROM pg_temp.wh_reader(22, ARRAY[pg_temp.wh_id(31)]);
SELECT * FROM pg_temp.wh_reader(23, ARRAY[]::uuid[]);
SELECT * FROM finish();
ROLLBACK;
