-- pgTAP: the shipments read contract projects the promised delivery window (#2183).
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(43);

CREATE FUNCTION pg_temp.root_shipments_resource() RETURNS jsonb LANGUAGE sql STABLE AS $resource$
  SELECT r.value
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
    CROSS JOIN LATERAL jsonb_array_elements(sv.value->'resources') AS r(value)
   WHERE s.category = 'ui_read_registry' AND s.scope_type = public.get_root_scope_type_key_v1()
     AND s.scope_id IS NULL AND r.value->>'key' = 'shipments';
$resource$;

CREATE FUNCTION pg_temp.shipments_column(p_key text) RETURNS jsonb LANGUAGE sql STABLE AS $column$
  SELECT c.value FROM jsonb_array_elements(pg_temp.root_shipments_resource()->'columns') AS c(value)
   WHERE c.value->>'key' = p_key;
$column$;

SELECT col_type_is('public', 'shipments', 'promised_window_start_at', 'timestamp with time zone',
  'shipments stores the promised window start as timestamptz');
SELECT col_type_is('public', 'shipments', 'promised_window_end_at', 'timestamp with time zone',
  'shipments stores the promised window end as timestamptz');

-- Read back the changed root registry row.
SELECT is((SELECT count(*)::int FROM public.settings s
  JOIN public.settings_versions sv ON sv.id = s.settings_version_id
   AND sv.scope_hash = s.scope_hash AND sv.category = s.category
   AND sv.scope_type = s.scope_type AND sv.scope_id IS NOT DISTINCT FROM s.scope_id
  JOIN public.schema_registry sr ON sr.category = sv.category AND sr.version = sv.schema_version
  WHERE s.category = 'ui_read_registry' AND s.scope_type = public.get_root_scope_type_key_v1()
   AND s.scope_id IS NULL AND sv.effective_until IS NULL AND sv.effective_from <= now()
   AND sv.approved_at IS NOT NULL AND s.cached_value = sv.value), 1,
  'root ui_read_registry row has one current approved version matching its cache');
SELECT is((SELECT count(*)::int FROM public.settings s
  JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
  CROSS JOIN LATERAL jsonb_array_elements(sv.value->'resources') AS r(value)
  WHERE s.category = 'ui_read_registry' AND s.scope_type = public.get_root_scope_type_key_v1()
   AND s.scope_id IS NULL AND r.value->>'key' = 'shipments'), 1,
  'root registry declares one shipments resource');
SELECT ok(pg_temp.root_shipments_resource() @> '{"relation":"public.shipments","capability_read":"shipments.read",
  "scope_columns":{"tenant":"organization_id","client":"client_id","sender":"sender_id"}}'::jsonb,
  'shipments keeps its relation, read capability and tenant, client and sender row scope');
SELECT ok(pg_temp.shipments_column('promised_window_start_at') @> '{"key":"promised_window_start_at",
  "label":"Promised window start","format":"datetime","render_type":"datetime","edit_mode":"none"}'::jsonb
  AND pg_temp.shipments_column('promised_window_start_at')->>'label_ar' ~ '[؀-ۿ]'
  AND (pg_temp.shipments_column('promised_window_start_at')#>>'{import,enabled}')::boolean IS FALSE,
  'promised_window_start_at is a read-only, non-importable datetime field with an Arabic label');
SELECT ok(pg_temp.shipments_column('promised_window_end_at') @> '{"key":"promised_window_end_at",
  "label":"Promised window end","format":"datetime","render_type":"datetime","edit_mode":"none"}'::jsonb
  AND pg_temp.shipments_column('promised_window_end_at')->>'label_ar' ~ '[؀-ۿ]'
  AND (pg_temp.shipments_column('promised_window_end_at')#>>'{import,enabled}')::boolean IS FALSE,
  'promised_window_end_at is a read-only, non-importable datetime field with an Arabic label');
-- The migration's own version and the version it replaced, for the add-only proof.
CREATE FUNCTION pg_temp.window_change(OUT before_resource jsonb, OUT after_resource jsonb)
LANGUAGE sql STABLE AS $change$
  SELECT before_r.value, after_r.value
    FROM public.settings_versions mine
    JOIN public.settings_versions prior ON prior.category = mine.category
     AND prior.scope_hash = mine.scope_hash AND prior.version = mine.version - 1
    CROSS JOIN LATERAL jsonb_array_elements(prior.value->'resources') AS before_r(value)
    CROSS JOIN LATERAL jsonb_array_elements(mine.value->'resources') AS after_r(value)
   WHERE mine.category = 'ui_read_registry' AND mine.scope_type = public.get_root_scope_type_key_v1()
     AND mine.scope_id IS NULL AND mine.change_reason = 'Project the promised delivery window on shipments'
     AND before_r.value->>'key' = 'shipments' AND after_r.value->>'key' = 'shipments';
$change$;

SELECT ok((SELECT before_resource->'columns' @> jsonb_build_array(jsonb_build_object('key', 'promised_delivery_date'))
    AND NOT (before_resource->'columns' @> '[{"key":"promised_window_start_at"}]'::jsonb)
    AND NOT (before_resource->'columns' @> '[{"key":"promised_window_end_at"}]'::jsonb)
    AND (SELECT c.value FROM jsonb_array_elements(after_resource->'columns') c(value)
          WHERE c.value->>'key' = 'promised_delivery_date')
      = (SELECT c.value FROM jsonb_array_elements(before_resource->'columns') c(value)
          WHERE c.value->>'key' = 'promised_delivery_date')
    FROM pg_temp.window_change()),
  'promised_delivery_date keeps its exact prior contract');
SELECT is((SELECT jsonb_set(after_resource, '{columns}', COALESCE((
      SELECT jsonb_agg(c.value ORDER BY c.ordinal)
        FROM jsonb_array_elements(after_resource->'columns') WITH ORDINALITY AS c(value, ordinal)
       WHERE c.value->>'key' NOT IN ('promised_window_start_at', 'promised_window_end_at')), '[]'::jsonb))
    FROM pg_temp.window_change()),
  (SELECT before_resource FROM pg_temp.window_change()),
  'the shipments resource changed only by adding the two window fields');
SELECT is((SELECT sv.system_actor FROM public.settings_versions sv
   WHERE sv.category = 'ui_read_registry' AND sv.scope_type = public.get_root_scope_type_key_v1()
     AND sv.scope_id IS NULL AND sv.change_reason = 'Project the promised delivery window on shipments'),
  'migration:20261208165425_shipments_promised_window_projection_v1.sql',
  'the new registry version records the migration as its system actor');
SELECT is((SELECT array_agg(c.value->>'key' ORDER BY c.ordinal)
    FROM jsonb_array_elements(pg_temp.root_shipments_resource()->'columns') WITH ORDINALITY AS c(value, ordinal)
   WHERE c.value->>'key' IN ('promised_delivery_date', 'promised_window_start_at', 'promised_window_end_at')),
  ARRAY['promised_delivery_date', 'promised_window_start_at', 'promised_window_end_at'],
  'the window bounds appear once each, right after the promised date');
SELECT ok(public.ui_read_projection_columns_v1(pg_temp.root_shipments_resource(), 'public.shipments'::regclass)
    @> ARRAY['promised_delivery_date', 'promised_window_start_at', 'promised_window_end_at'],
  'the executor allowlist projects the promised date and both window bounds');

CREATE FUNCTION pg_temp.test_promised_window_reads() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  v_org uuid := gen_random_uuid();
  v_other_org uuid := gen_random_uuid();
  v_client uuid := gen_random_uuid();
  v_sibling_client uuid := gen_random_uuid();
  v_other_client uuid := gen_random_uuid();
  v_sender uuid := gen_random_uuid();
  v_second_sender uuid := gen_random_uuid();
  v_sibling_sender uuid := gen_random_uuid();
  v_other_sender uuid := gen_random_uuid();
  v_operator uuid := gen_random_uuid();
  v_client_reader uuid := gen_random_uuid();
  v_sender_reader uuid := gen_random_uuid();
  v_driver uuid := gen_random_uuid();
  v_unassigned_driver uuid := gen_random_uuid();
  v_own uuid := gen_random_uuid();
  v_none uuid := gen_random_uuid();
  v_second uuid := gen_random_uuid();
  v_sibling uuid := gen_random_uuid();
  v_foreign uuid := gen_random_uuid();
  v_start timestamptz := '2026-12-10 09:00:00+00';
  v_end timestamptz := '2026-12-10 13:00:00+00';
  v_meta_start timestamptz := '2026-12-11 14:00:00+00';
  v_meta_end timestamptz := '2026-12-11 18:00:00+00';
  v_access_policy jsonb;
  v_access_schema integer;
  v_list jsonb;
  v_item jsonb;
BEGIN
  INSERT INTO public.organizations(id, name, slug) VALUES
    (v_org, 'Promised window fixture', 'promised-window-' || v_org),
    (v_other_org, 'Promised window foreign fixture', 'promised-window-' || v_other_org);
  INSERT INTO public.clients(id, organization_id, name, slug, status) VALUES
    (v_client, v_org, 'Window client', 'window-' || v_client, 'active'),
    (v_sibling_client, v_org, 'Sibling window client', 'window-' || v_sibling_client, 'active'),
    (v_other_client, v_other_org, 'Foreign window client', 'window-' || v_other_client, 'active');
  INSERT INTO public.senders(id, client_id, name, status) VALUES
    (v_sender, v_client, 'Window sender', 'active'),
    (v_second_sender, v_client, 'Second window sender', 'active'),
    (v_sibling_sender, v_sibling_client, 'Sibling window sender', 'active'),
    (v_other_sender, v_other_client, 'Foreign window sender', 'active');
  INSERT INTO public.users(id, organization_id, email, full_name, user_type, access_scope_type, access_scope_id) VALUES
    (v_operator, v_org, 'window-' || v_operator || '@example.com', 'Window operator', 'ops_admin', 'tenant', NULL),
    (v_client_reader, v_org, 'window-' || v_client_reader || '@example.com', 'Window client user', 'client_admin', 'client', v_client),
    (v_sender_reader, v_org, 'window-' || v_sender_reader || '@example.com', 'Window sender user', 'sender_user', 'sender', v_sender),
    (v_driver, v_org, 'window-' || v_driver || '@example.com', 'Window driver', 'driver', 'tenant', NULL),
    (v_unassigned_driver, v_org, 'window-' || v_unassigned_driver || '@example.com', 'Window driver without read access', 'driver', 'tenant', NULL);

  -- Assign the capability in the policy that the shipment API evaluates.
  SELECT public.resolve_settings_merged('access_control_policy', 'tenant', v_org) INTO v_access_policy;
  SELECT version INTO STRICT v_access_schema FROM public.schema_registry
   WHERE category = 'access_control_policy' AND is_active ORDER BY version DESC LIMIT 1;
  v_access_policy := jsonb_set(v_access_policy, '{roles}', v_access_policy->'roles' || jsonb_build_array(
    jsonb_build_object('key', 'promised_window_fixture_reader', 'capability_keys', jsonb_build_array('shipments.read'))));
  v_access_policy := jsonb_set(v_access_policy, '{assignments}',
    COALESCE(v_access_policy->'assignments', '{}'::jsonb) || jsonb_build_object('user_id',
      COALESCE(v_access_policy#>'{assignments,user_id}', '{}'::jsonb) || jsonb_build_object(
        v_driver::text, jsonb_build_array('promised_window_fixture_reader'),
        v_unassigned_driver::text, '[]'::jsonb)));
  PERFORM public.upsert_settings_value_v1('access_control_policy', 'tenant', v_org, v_access_policy,
    v_access_schema, 'Rollback-only promised window driver fixture');

  INSERT INTO public.shipments(id, organization_id, client_id, sender_id, service_type, tracking_number, status,
    box_count, promised_delivery_date, promised_window_start_at, promised_window_end_at, metadata)
  VALUES
    (v_own, v_org, v_client, v_sender, 'delivery', 'WIN-' || v_own, 'pending', 1, '2026-12-10', v_start, v_end, '{}'),
    (v_none, v_org, v_client, v_sender, 'delivery', 'WIN-' || v_none, 'pending', 1, '2026-12-12', NULL, NULL, '{}'),
    (v_second, v_org, v_client, v_second_sender, 'delivery', 'WIN-' || v_second, 'pending', 1, NULL, NULL, NULL,
      jsonb_build_object('promised_window_start_at', v_meta_start, 'promised_window_end_at', v_meta_end)),
    (v_sibling, v_org, v_sibling_client, v_sibling_sender, 'delivery', 'WIN-' || v_sibling, 'pending', 1, NULL, v_start, v_end, '{}'),
    (v_foreign, v_other_org, v_other_client, v_other_sender, 'delivery', 'WIN-' || v_foreign, 'pending', 1, NULL, v_start, v_end, '{}');

  -- Operator: every shipment in the tenant, with typed window values.
  PERFORM set_config('request.jwt.claim.sub', v_operator::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_operator)::text, TRUE);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT ok(public.user_has_resource_capability_v1('shipments', 'read'), 'operator fixture can read shipments');
  v_list := api.ui_list_resource_v1('shipments', '{}'::jsonb, 50, 0, NULL);
  RETURN NEXT is(ARRAY(SELECT (i->>'id')::uuid FROM jsonb_array_elements(v_list->'items') i ORDER BY 1),
    ARRAY(SELECT unnest(ARRAY[v_own, v_none, v_second, v_sibling]) ORDER BY 1),
    'operator lists every tenant shipment and no foreign one');
  SELECT i INTO v_item FROM jsonb_array_elements(v_list->'items') i WHERE i->>'id' = v_own::text;
  RETURN NEXT ok((v_item->>'promised_window_start_at')::timestamptz = v_start
    AND (v_item->>'promised_window_end_at')::timestamptz = v_end
    AND v_item->>'promised_delivery_date' = '2026-12-10',
    'operator list returns the promised date and both window bounds');
  SELECT i INTO v_item FROM jsonb_array_elements(v_list->'items') i WHERE i->>'id' = v_second::text;
  RETURN NEXT ok((v_item->>'promised_window_start_at')::timestamptz = v_meta_start
    AND (v_item->>'promised_window_end_at')::timestamptz = v_meta_end,
    'a window set through validated planning metadata reads back typed');
  SELECT i INTO v_item FROM jsonb_array_elements(v_list->'items') i WHERE i->>'id' = v_none::text;
  RETURN NEXT ok(v_item->'promised_window_start_at' = 'null'::jsonb AND v_item->'promised_window_end_at' = 'null'::jsonb
    AND v_item->>'promised_delivery_date' = '2026-12-12',
    'a shipment without a window returns null bounds next to its promised date');
  v_item := api.ui_get_resource_v1('shipments', v_own);
  RETURN NEXT ok((v_item->>'promised_window_start_at')::timestamptz = v_start
    AND (v_item->>'promised_window_end_at')::timestamptz = v_end,
    'operator detail read returns both window bounds');
  RETURN NEXT ok(api.ui_get_resource_v1('shipments', v_foreign) IS NULL,
    'operator cannot read a foreign tenant shipment window');

  -- Portal client user: own client only, across its senders.
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claim.sub', v_client_reader::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_client_reader)::text, TRUE);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT ok(public.user_has_resource_capability_v1('shipments', 'read'), 'client fixture can read shipments');
  v_list := api.ui_list_resource_v1('shipments', '{}'::jsonb, 50, 0, NULL);
  RETURN NEXT is(ARRAY(SELECT (i->>'id')::uuid FROM jsonb_array_elements(v_list->'items') i ORDER BY 1),
    ARRAY(SELECT unnest(ARRAY[v_own, v_none, v_second]) ORDER BY 1),
    'client user lists only its own client shipments');
  SELECT i INTO v_item FROM jsonb_array_elements(v_list->'items') i WHERE i->>'id' = v_own::text;
  RETURN NEXT ok((v_item->>'promised_window_start_at')::timestamptz = v_start
    AND (v_item->>'promised_window_end_at')::timestamptz = v_end,
    'client user list returns the window for its own shipment');
  v_item := api.ui_get_resource_v1('shipments', v_second);
  RETURN NEXT ok((v_item->>'promised_window_start_at')::timestamptz = v_meta_start
    AND (v_item->>'promised_window_end_at')::timestamptz = v_meta_end,
    'client user detail read returns the window for another sender in its client');
  RETURN NEXT ok(api.ui_get_resource_v1('shipments', v_sibling) IS NULL,
    'client user cannot read a sibling client shipment window');
  RETURN NEXT ok(api.ui_get_resource_v1('shipments', v_foreign) IS NULL,
    'client user cannot read a foreign tenant shipment window');

  -- Portal sender user: own sender only.
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claim.sub', v_sender_reader::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_sender_reader)::text, TRUE);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT ok(public.user_has_resource_capability_v1('shipments', 'read'), 'sender fixture can read shipments');
  v_list := api.ui_list_resource_v1('shipments', '{}'::jsonb, 50, 0, NULL);
  RETURN NEXT is(ARRAY(SELECT (i->>'id')::uuid FROM jsonb_array_elements(v_list->'items') i ORDER BY 1),
    ARRAY(SELECT unnest(ARRAY[v_own, v_none]) ORDER BY 1),
    'sender user lists only its own sender shipments');
  SELECT i INTO v_item FROM jsonb_array_elements(v_list->'items') i WHERE i->>'id' = v_own::text;
  RETURN NEXT ok((v_item->>'promised_window_start_at')::timestamptz = v_start
    AND (v_item->>'promised_window_end_at')::timestamptz = v_end,
    'sender user list returns the window for its own shipment');
  v_item := api.ui_get_resource_v1('shipments', v_own);
  RETURN NEXT ok((v_item->>'promised_window_start_at')::timestamptz = v_start
    AND (v_item->>'promised_window_end_at')::timestamptz = v_end,
    'sender user detail read returns the window for its own shipment');
  RETURN NEXT ok(api.ui_get_resource_v1('shipments', v_second) IS NULL,
    'sender user cannot read another sender shipment window in the same client');
  RETURN NEXT ok(api.ui_get_resource_v1('shipments', v_sibling) IS NULL,
    'sender user cannot read a sibling client shipment window');

  -- Driver with shipments.read: its own tenant only.
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claim.sub', v_driver::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_driver)::text, TRUE);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT ok(public.user_has_resource_capability_v1('shipments', 'read'), 'driver fixture can read shipments');
  v_list := api.ui_list_resource_v1('shipments', '{}'::jsonb, 50, 0, NULL);
  RETURN NEXT is(ARRAY(SELECT (i->>'id')::uuid FROM jsonb_array_elements(v_list->'items') i ORDER BY 1),
    ARRAY(SELECT unnest(ARRAY[v_own, v_none, v_second, v_sibling]) ORDER BY 1),
    'driver lists only its own tenant shipments');
  SELECT i INTO v_item FROM jsonb_array_elements(v_list->'items') i WHERE i->>'id' = v_own::text;
  RETURN NEXT ok((v_item->>'promised_window_start_at')::timestamptz = v_start
    AND (v_item->>'promised_window_end_at')::timestamptz = v_end,
    'driver list returns the window for a shipment in its tenant');
  v_item := api.ui_get_resource_v1('shipments', v_own);
  RETURN NEXT ok((v_item->>'promised_window_start_at')::timestamptz = v_start
    AND (v_item->>'promised_window_end_at')::timestamptz = v_end,
    'driver detail returns the window for a shipment in its tenant');
  RETURN NEXT ok(api.ui_get_resource_v1('shipments', v_foreign) IS NULL,
    'driver cannot read a foreign tenant shipment window');

  -- The empty user assignment overrides the user-type fallback.
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claim.sub', v_unassigned_driver::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_unassigned_driver)::text, TRUE);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT ok(NOT public.user_has_resource_capability_v1('shipments', 'read'),
    'driver with an empty policy assignment has no shipments read');
  RETURN NEXT throws_ok($denied$SELECT api.ui_list_resource_v1('shipments', '{}'::jsonb, 50, 0, NULL)$denied$,
    '42501', 'Capability denied: shipments.read', 'driver without shipments.read cannot list shipment windows');
  RETURN NEXT throws_ok(format('SELECT api.ui_get_resource_v1(%L, %L::uuid)', 'shipments', v_own),
    '42501', 'Capability denied: shipments.read', 'driver without shipments.read cannot read an in-tenant shipment window');
  EXECUTE 'RESET ROLE';
END;
$test$;

SELECT * FROM pg_temp.test_promised_window_reads();

-- Anonymous callers get nothing: no column grant and no registry read.
SELECT ok(NOT has_column_privilege('anon', 'public.shipments', 'promised_window_start_at', 'SELECT')
  AND NOT has_column_privilege('anon', 'public.shipments', 'promised_window_end_at', 'SELECT'),
  'anonymous role has no grant on the promised window columns');
SELECT ok(NOT has_function_privilege('anon', 'public.ui_list_resource_v1(text,jsonb,integer,integer,jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.ui_get_resource_v1(text,uuid)', 'EXECUTE'),
  'anonymous role cannot execute the registry list or detail executor');
SELECT set_config('request.jwt.claim.sub', '', TRUE);
SELECT set_config('request.jwt.claims', '{"role":"anon"}', TRUE);
SET LOCAL ROLE anon;
SELECT throws_ok($anon$SELECT api.ui_list_resource_v1('shipments', '{}'::jsonb, 50, 0, NULL)$anon$,
  '42501', NULL::text, 'anonymous caller cannot list shipments through the registry');
SELECT throws_ok($anon$SELECT api.ui_get_resource_v1('shipments', gen_random_uuid())$anon$,
  '42501', NULL::text, 'anonymous caller cannot read a shipment through the registry');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
