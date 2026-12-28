-- pgTAP: ui_list_resource_v1 keyset cursor pagination + OFFSET compatibility
BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(48);

CREATE TEMP TABLE cursor_test_ids AS
SELECT
  gen_random_uuid() AS org_a,
  gen_random_uuid() AS org_b,
  gen_random_uuid() AS actor_a,
  gen_random_uuid() AS actor_b;

DO $caller$
DECLARE
  v_org_a UUID;
  v_org_b UUID;
  v_actor_a UUID;
  v_actor_b UUID;
BEGIN
  SELECT org_a, org_b, actor_a, actor_b
    INTO v_org_a, v_org_b, v_actor_a, v_actor_b
    FROM cursor_test_ids;

  INSERT INTO public.organizations(id, name, slug, billing_status) VALUES
    (v_org_a, 'UI cursor fixture tenant A', 'ui-cursor-a-' || v_org_a, 'active'),
    (v_org_b, 'UI cursor fixture tenant B', 'ui-cursor-b-' || v_org_b, 'active');

  INSERT INTO public.users(id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id) VALUES
    (v_actor_a, v_org_a, v_actor_a || '@example.test', 'UI cursor tenant A actor', 'ops_admin', 'active', 'tenant', NULL),
    (v_actor_b, v_org_b, v_actor_b || '@example.test', 'UI cursor tenant B actor', 'ops_admin', 'active', 'tenant', NULL);

  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_actor_a)::text, TRUE);
  PERFORM set_config('request.jwt.claim.sub', v_actor_a::text, TRUE);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', TRUE);
END;
$caller$;

CREATE TABLE public.ui_test_cursor_feed (
  id UUID PRIMARY KEY,
  organization_id UUID NOT NULL,
  created_at TIMESTAMPTZ,
  label TEXT NOT NULL,
  scalar_jsonb JSONB NOT NULL,
  scalar_json JSON,
  big_value BIGINT NOT NULL,
  precise_value NUMERIC(40, 12) NOT NULL
);

ALTER TABLE public.ui_test_cursor_feed ENABLE ROW LEVEL SECURITY;
CREATE POLICY ui_test_cursor_feed_select ON public.ui_test_cursor_feed
  FOR SELECT USING (organization_id = public.current_user_org_id());

-- Include two NULL created_at rows, a timestamp tie, and interleaved foreign-tenant rows.
INSERT INTO public.ui_test_cursor_feed (id, organization_id, created_at, label, scalar_jsonb, big_value, precise_value)
SELECT id, org_a, created_at, label, scalar_jsonb, big_value, precise_value
  FROM cursor_test_ids,
  (VALUES
    ('00000000-0000-0000-0000-000000000006'::uuid, NULL::timestamptz, 'a-null-hi', '"zeta"'::jsonb, 9007199254740993126::bigint, 12345678901234567890.123456789012::numeric),
    ('00000000-0000-0000-0000-000000000005'::uuid, NULL::timestamptz, 'a-null-lo', '"eta"'::jsonb, 9007199254740993125::bigint, 12345678901234567890.123456789011::numeric),
    ('00000000-0000-0000-0000-000000000004'::uuid, '2026-12-27T12:00:00Z'::timestamptz, 'a-tie-hi', '"gamma"'::jsonb, 9007199254740993124::bigint, 12345678901234567890.123456789010::numeric),
    ('00000000-0000-0000-0000-000000000003'::uuid, '2026-12-27T12:00:00Z'::timestamptz, 'a-tie-lo', '"beta"'::jsonb, 9007199254740993123::bigint, 12345678901234567890.123456789009::numeric),
    ('00000000-0000-0000-0000-000000000002'::uuid, '2026-12-27T11:00:00Z'::timestamptz, 'a-older-1', '"alpha"'::jsonb, 9007199254740993122::bigint, 12345678901234567890.123456789008::numeric),
    ('00000000-0000-0000-0000-000000000001'::uuid, '2026-12-27T10:00:00Z'::timestamptz, 'a-older-2', '"aardvark"'::jsonb, 9007199254740993121::bigint, 12345678901234567890.123456789007::numeric)
  ) AS rows(id, created_at, label, scalar_jsonb, big_value, precise_value)
UNION ALL
SELECT id, org_b, created_at, label, scalar_jsonb, big_value, precise_value
  FROM cursor_test_ids,
  (VALUES
    ('00000000-0000-0000-0000-0000000000b2'::uuid, '2026-12-27T12:00:00Z'::timestamptz, 'b-secret-1', '"foreign"'::jsonb, 1::bigint, 1::numeric),
    ('00000000-0000-0000-0000-0000000000b1'::uuid, '2026-12-27T10:30:00Z'::timestamptz, 'b-secret-2', '"foreign-old"'::jsonb, 0::bigint, 0::numeric)
  ) AS rows(id, created_at, label, scalar_jsonb, big_value, precise_value);

-- JSONB null and high-precision numeric values are retained exactly in rows.
UPDATE public.ui_test_cursor_feed
   SET scalar_jsonb = CASE id
     WHEN '00000000-0000-0000-0000-000000000006'::uuid THEN 'null'::jsonb
     WHEN '00000000-0000-0000-0000-000000000005'::uuid THEN '9007199254740993126.12345678901234567890'::jsonb
     ELSE scalar_jsonb
   END,
       scalar_json = CASE id
     WHEN '00000000-0000-0000-0000-000000000006'::uuid THEN 'null'::json
     WHEN '00000000-0000-0000-0000-000000000005'::uuid THEN '9007199254740993126.12345678901234567890'::json
     ELSE scalar_jsonb::json
   END;

CREATE VIEW public.ui_test_cursor_feed_v1 WITH (security_invoker = true) AS
SELECT id, organization_id, created_at, label
  FROM public.ui_test_cursor_feed;

CREATE VIEW public.ui_test_cursor_repeated_id_v1 WITH (security_invoker = true) AS
SELECT f.id, f.organization_id, f.created_at, f.label, copy
  FROM public.ui_test_cursor_feed f, generate_series(1, 2) AS copy;

GRANT SELECT ON public.ui_test_cursor_feed, public.ui_test_cursor_feed_v1, public.ui_test_cursor_repeated_id_v1
  TO ui_rpc_executor;

CREATE FUNCTION pg_temp.act_as_cursor_actor(p_actor UUID) RETURNS void
LANGUAGE plpgsql AS $actor$
BEGIN
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', p_actor)::text, TRUE);
  PERFORM set_config('request.jwt.claim.sub', p_actor::text, TRUE);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', TRUE);
END $actor$;

CREATE FUNCTION pg_temp.ui_cursor_feed_assertions() RETURNS SETOF TEXT
LANGUAGE plpgsql AS $fn$
DECLARE
  v_org_a UUID;
  v_org_b UUID;
  v_actor_a UUID;
  v_actor_b UUID;
  v_current JSONB;
  v_schema INTEGER;
  v_resources JSONB;
  v_page1 JSONB;
  v_page2 JSONB;
  v_page3 JSONB;
  v_page4 JSONB;
  v_offset_page JSONB;
  v_asc1 JSONB;
  v_asc2 JSONB;
  v_asc3 JSONB;
  v_asc4 JSONB;
  v_view1 JSONB;
  v_view2 JSONB;
  v_rep1 JSONB;
  v_rep_all JSONB := '[]'::jsonb;
  v_unproj JSONB;
  v_tenant_b_page JSONB;
  v_json1 JSONB;
  v_json2 JSONB;
  v_big1 JSONB;
  v_big2 JSONB;
  v_numeric1 JSONB;
  v_numeric2 JSONB;
  v_cross_cursor JSONB;
  v_off INT;
BEGIN
  SELECT org_a, org_b, actor_a, actor_b
    INTO v_org_a, v_org_b, v_actor_a, v_actor_b
    FROM cursor_test_ids;

  SELECT sv.value, sv.schema_version
    INTO v_current, v_schema
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
   WHERE s.category = 'ui_read_registry'
     AND s.scope_type = 'global'
     AND s.scope_id IS NULL;

  v_resources := COALESCE(v_current->'resources', '[]'::jsonb) || jsonb_build_array(
    jsonb_build_object(
      'key', 'ui_test_cursor_feed',
      'label', 'UI test cursor feed',
      'relation', 'public.ui_test_cursor_feed',
      'select', jsonb_build_array('id', 'created_at', 'label'),
      'id_column', 'id',
      'scope_columns', jsonb_build_object('tenant', 'organization_id'),
      'default_sort', jsonb_build_object('column', 'created_at', 'direction', 'desc'),
      'total_strategy', 'exact'
    ),
    jsonb_build_object(
      'key', 'ui_test_cursor_feed_view',
      'label', 'UI test cursor feed view',
      'relation', 'public.ui_test_cursor_feed_v1',
      'select', jsonb_build_array('id', 'created_at', 'label'),
      'id_column', 'id',
      'scope_columns', jsonb_build_object('tenant', 'organization_id'),
      'default_sort', jsonb_build_object('column', 'created_at', 'direction', 'desc'),
      'total_strategy', 'exact'
    ),
    jsonb_build_object(
      'key', 'ui_test_cursor_repeated_id',
      'label', 'UI test cursor repeated id view',
      'relation', 'public.ui_test_cursor_repeated_id_v1',
      'select', jsonb_build_array('id', 'created_at', 'label', 'copy'),
      'id_column', 'id',
      'scope_columns', jsonb_build_object('tenant', 'organization_id'),
      'default_sort', jsonb_build_object('column', 'created_at', 'direction', 'desc'),
      'total_strategy', 'exact'
    ),
    jsonb_build_object(
      'key', 'ui_test_cursor_jsonb',
      'label', 'UI JSONB scalar cursor feed',
      'relation', 'public.ui_test_cursor_feed',
      'select', jsonb_build_array('id', 'scalar_jsonb', 'label'),
      'id_column', 'id',
      'scope_columns', jsonb_build_object('tenant', 'organization_id'),
      'default_sort', jsonb_build_object('column', 'scalar_jsonb', 'direction', 'asc'),
      'total_strategy', 'exact'
    ),
    jsonb_build_object(
      'key', 'ui_test_cursor_json',
      'label', 'UI JSON scalar cursor feed',
      'relation', 'public.ui_test_cursor_feed',
      'select', jsonb_build_array('id', 'scalar_json', 'label'),
      'id_column', 'id',
      'scope_columns', jsonb_build_object('tenant', 'organization_id'),
      'default_sort', jsonb_build_object('column', 'scalar_json', 'direction', 'asc'),
      'total_strategy', 'exact'
    ),
    jsonb_build_object(
      'key', 'ui_test_cursor_bigint',
      'label', 'UI bigint cursor feed',
      'relation', 'public.ui_test_cursor_feed',
      'select', jsonb_build_array('id', 'big_value', 'label'),
      'id_column', 'id',
      'scope_columns', jsonb_build_object('tenant', 'organization_id'),
      'default_sort', jsonb_build_object('column', 'big_value', 'direction', 'desc'),
      'total_strategy', 'exact'
    ),
    jsonb_build_object(
      'key', 'ui_test_cursor_numeric',
      'label', 'UI numeric cursor feed',
      'relation', 'public.ui_test_cursor_feed',
      'select', jsonb_build_array('id', 'precise_value', 'label'),
      'id_column', 'id',
      'scope_columns', jsonb_build_object('tenant', 'organization_id'),
      'default_sort', jsonb_build_object('column', 'precise_value', 'direction', 'desc'),
      'total_strategy', 'exact'
    ),
    jsonb_build_object(
      'key', 'ui_test_cursor_unprojected_sort',
      'label', 'UI test cursor unprojected sort',
      'relation', 'public.ui_test_cursor_feed',
      'select', jsonb_build_array('id', 'label'),
      'id_column', 'id',
      'scope_columns', jsonb_build_object('tenant', 'organization_id'),
      'default_sort', jsonb_build_object('column', 'created_at', 'direction', 'desc'),
      'total_strategy', 'exact'
    )
  );

  v_current := jsonb_set(v_current, '{resources}', v_resources, true);
  PERFORM public.upsert_settings_value_v1('ui_read_registry', 'global', NULL, v_current, v_schema,
    'Rollback-only UI cursor fixture');
  PERFORM public.upsert_settings_value_v1('ui_read_registry', 'tenant', v_org_a, v_current, v_schema,
    'Rollback-only UI cursor fixture tenant A');
  PERFORM public.upsert_settings_value_v1('ui_read_registry', 'tenant', v_org_b, v_current, v_schema,
    'Rollback-only UI cursor fixture tenant B');

  -- 1. DESC order across NULL-to-NULL, NULL-to-non-NULL, and tie boundaries + OFFSET parity
  v_page1 := public.ui_list_resource_v1(
    'ui_test_cursor_feed', '{}'::jsonb, 1, 0,
    jsonb_build_object('key', 'created_at', 'direction', 'desc')
  );
  RETURN NEXT is((v_page1->>'total')::int, 6, 'DESC page 1 sees only tenant A exact total=6');
  RETURN NEXT is(v_page1->'items'->0->>'label', 'a-null-hi', 'DESC page 1 starts with highest NULLS FIRST row');
  RETURN NEXT ok(v_page1->'next_cursor'->'sort_value' = 'null'::jsonb, 'DESC NULL row emits explicit JSON null sort_value');

  v_page2 := public.ui_list_resource_v1(
    'ui_test_cursor_feed', '{}'::jsonb, 2, 0,
    jsonb_build_object('key', 'created_at', 'direction', 'desc', 'cursor', v_page1->'next_cursor')
  );
  RETURN NEXT is(v_page2->>'total_strategy', 'cursor', 'DESC cursor page skips COUNT via cursor total_strategy');
  RETURN NEXT ok(v_page2->'total' = 'null'::jsonb, 'DESC cursor page returns null total');
  RETURN NEXT is(v_page2->'items'->0->>'label', 'a-null-lo', 'DESC NULL cursor continues to second NULL row');
  RETURN NEXT is(v_page2->'items'->1->>'label', 'a-tie-hi', 'DESC NULL cursor transitions cleanly to non-NULL rows');

  v_cross_cursor := v_page2->'next_cursor';

  v_page3 := public.ui_list_resource_v1(
    'ui_test_cursor_feed', '{}'::jsonb, 2, 0,
    jsonb_build_object('key', 'created_at', 'direction', 'desc', 'cursor', v_cross_cursor)
  );
  v_offset_page := public.ui_list_resource_v1(
    'ui_test_cursor_feed', '{}'::jsonb, 2, 3,
    jsonb_build_object('key', 'created_at', 'direction', 'desc')
  );
  RETURN NEXT is(v_page3->'items', v_offset_page->'items', 'DESC tie-boundary cursor page matches legacy OFFSET page');

  v_page4 := public.ui_list_resource_v1(
    'ui_test_cursor_feed', '{}'::jsonb, 2, 0,
    jsonb_build_object('key', 'created_at', 'direction', 'desc', 'cursor', v_page3->'next_cursor')
  );
  RETURN NEXT is(v_page4->'items'->0->>'label', 'a-older-2', 'DESC final cursor page returns last tenant A row');
  RETURN NEXT ok(NOT (v_page4->>'has_more')::boolean AND v_page4->'next_cursor' = 'null'::jsonb, 'DESC final cursor page terminates cleanly');

  -- 2. ASC order across tie boundary and NULLS LAST cursor transition + OFFSET parity
  v_asc1 := public.ui_list_resource_v1(
    'ui_test_cursor_feed', '{}'::jsonb, 2, 0,
    jsonb_build_object('key', 'created_at', 'direction', 'asc')
  );
  RETURN NEXT is(v_asc1->'items'->0->>'label', 'a-older-2', 'ASC page 1 starts at oldest non-NULL row');
  RETURN NEXT is(v_asc1->'next_cursor'->>'sort_direction', 'asc', 'ASC page 1 emits asc cursor');

  v_asc2 := public.ui_list_resource_v1(
    'ui_test_cursor_feed', '{}'::jsonb, 2, 0,
    jsonb_build_object('key', 'created_at', 'direction', 'asc', 'cursor', v_asc1->'next_cursor')
  );
  v_offset_page := public.ui_list_resource_v1(
    'ui_test_cursor_feed', '{}'::jsonb, 2, 2,
    jsonb_build_object('key', 'created_at', 'direction', 'asc')
  );
  RETURN NEXT is(v_asc2->'items', v_offset_page->'items', 'ASC cursor page 2 matches legacy OFFSET page 2 across tie');

  v_asc3 := public.ui_list_resource_v1(
    'ui_test_cursor_feed', '{}'::jsonb, 1, 0,
    jsonb_build_object('key', 'created_at', 'direction', 'asc', 'cursor', v_asc2->'next_cursor')
  );
  RETURN NEXT is(v_asc3->'items'->0->>'label', 'a-null-lo', 'ASC non-NULL cursor transitions cleanly into NULLS LAST rows');
  RETURN NEXT ok(v_asc3->'next_cursor'->'sort_value' = 'null'::jsonb, 'ASC NULLS LAST row emits explicit JSON null sort_value');

  v_asc4 := public.ui_list_resource_v1(
    'ui_test_cursor_feed', '{}'::jsonb, 2, 0,
    jsonb_build_object('key', 'created_at', 'direction', 'asc', 'cursor', v_asc3->'next_cursor')
  );
  RETURN NEXT is(v_asc4->'items'->0->>'label', 'a-null-hi', 'ASC NULL cursor continues to final NULL row');
  RETURN NEXT ok(NOT (v_asc4->>'has_more')::boolean AND v_asc4->'next_cursor' = 'null'::jsonb, 'ASC final cursor page terminates cleanly');

  -- 3. Security-invoker view pagination (unique ids)
  v_view1 := public.ui_list_resource_v1(
    'ui_test_cursor_feed_view', '{}'::jsonb, 2, 0,
    jsonb_build_object('key', 'created_at', 'direction', 'asc')
  );
  v_view2 := public.ui_list_resource_v1(
    'ui_test_cursor_feed_view', '{}'::jsonb, 2, 0,
    jsonb_build_object('key', 'created_at', 'direction', 'asc', 'cursor', v_view1->'next_cursor')
  );
  RETURN NEXT is(v_view2->>'total_strategy', 'cursor', 'security_invoker view cursor page uses cursor strategy');
  RETURN NEXT is(v_view2->'items', v_asc2->'items', 'security_invoker view cursor page matches table cursor page');

  -- 4. View with repeated resource ids suppresses unsafe next_cursor and never skips rows
  v_rep1 := public.ui_list_resource_v1(
    'ui_test_cursor_repeated_id', '{}'::jsonb, 3, 0,
    jsonb_build_object('key', 'created_at', 'direction', 'desc')
  );
  RETURN NEXT is(jsonb_array_length(v_rep1->'items'), 3, 'repeated-id view returns full requested page');
  RETURN NEXT ok((v_rep1->>'has_more')::boolean, 'repeated-id view reports has_more=true');
  RETURN NEXT ok(v_rep1->'next_cursor' = 'null'::jsonb, 'repeated-id view suppresses next_cursor instead of skipping rows');
  FOR v_off IN 0..9 BY 3 LOOP
    v_rep_all := v_rep_all || (
      public.ui_list_resource_v1(
        'ui_test_cursor_repeated_id', '{}'::jsonb, 3, v_off,
        jsonb_build_object('key', 'created_at', 'direction', 'desc')
      )->'items'
    );
  END LOOP;
  RETURN NEXT is(jsonb_array_length(v_rep_all), 12, 'repeated-id view OFFSET fallback reads all 12 rows without skipping');

  -- 5. JSON and JSONB cursor continuation fail closed. JSONB offset reads keep
  -- JSON null distinct from SQL NULL and expose high-precision numbers exactly,
  -- while no unsafe cursor token is emitted.
  v_json1 := public.ui_list_resource_v1(
    'ui_test_cursor_jsonb', '{}'::jsonb, 10, 0,
    jsonb_build_object('key', 'scalar_jsonb', 'direction', 'asc')
  );
  RETURN NEXT ok(v_json1->'next_cursor' = 'null'::jsonb, 'JSONB sort suppresses cursor emission');
  RETURN NEXT ok((SELECT count(*) FROM jsonb_array_elements(v_json1->'items') AS elem WHERE elem->'scalar_jsonb' = 'null'::jsonb) = 1, 'JSONB JSON null remains a value in offset reads');
  RETURN NEXT ok((SELECT count(*) FROM jsonb_array_elements(v_json1->'items') AS elem WHERE elem->>'scalar_jsonb' = '9007199254740993126.12345678901234567890') = 1, 'JSONB high-precision numeric text remains exact');
  RETURN NEXT throws_ok(
    $q$SELECT public.ui_list_resource_v1('ui_test_cursor_jsonb', '{}'::jsonb, 2, 0, '{"key":"scalar_jsonb","direction":"asc","cursor":{"sort_key":"scalar_jsonb","sort_direction":"asc","sort_value":null,"id":"00000000-0000-0000-0000-000000000006"}}'::jsonb)$q$,
    'P0001',
    'ui_list_resource_v1 cursor pagination is not supported for sort type jsonb',
    'rejects JSONB cursor continuation instead of conflating JSON null with SQL NULL'
  );
  RETURN NEXT throws_ok(
    $q$SELECT public.ui_list_resource_v1('ui_test_cursor_json', '{}'::jsonb, 2, 0, '{"key":"scalar_json","direction":"asc","cursor":{"sort_key":"scalar_json","sort_direction":"asc","sort_value":"9007199254740993126.12345678901234567890","id":"00000000-0000-0000-0000-000000000005"}}'::jsonb)$q$,
    'P0001',
    'ui_list_resource_v1 sorting is not supported for sort type json',
    'rejects JSON cursor continuation before unsupported PostgreSQL comparison'
  );

  RETURN NEXT throws_ok(
    $q$SELECT public.ui_list_resource_v1('ui_test_cursor_jsonb', '{}'::jsonb, 2, 0, '{"key":"scalar_jsonb","direction":"asc","cursor":{"sort_key":"scalar_jsonb","sort_direction":"asc","sort_value":"9007199254740993126.12345678901234567890","id":"00000000-0000-0000-0000-000000000005"}}'::jsonb)$q$,
    'P0001',
    'ui_list_resource_v1 cursor pagination is not supported for sort type jsonb',
    'rejects JSONB high-precision cursor continuation instead of coercing numeric precision'
  );

  -- 6. Bigint and numeric cursor values stay exact strings across a JavaScript round trip.
  v_big1 := public.ui_list_resource_v1(
    'ui_test_cursor_bigint', '{}'::jsonb, 1, 0,
    jsonb_build_object('key', 'big_value', 'direction', 'desc')
  );
  v_big2 := public.ui_list_resource_v1(
    'ui_test_cursor_bigint', '{}'::jsonb, 1, 0,
    jsonb_build_object('key', 'big_value', 'direction', 'desc',
      'cursor', jsonb_set(v_big1->'next_cursor', '{sort_value}', to_jsonb(v_big1->'next_cursor'->>'sort_value')))
  );
  RETURN NEXT is(v_big1->'next_cursor'->>'sort_value', '9007199254740993126', 'bigint cursor retains exact value as text');
  RETURN NEXT is(v_big2->'items'->0->>'label', 'a-null-lo', 'bigint cursor continues after exact large value');

  v_numeric1 := public.ui_list_resource_v1(
    'ui_test_cursor_numeric', '{}'::jsonb, 1, 0,
    jsonb_build_object('key', 'precise_value', 'direction', 'desc')
  );
  v_numeric2 := public.ui_list_resource_v1(
    'ui_test_cursor_numeric', '{}'::jsonb, 1, 0,
    jsonb_build_object('key', 'precise_value', 'direction', 'desc',
      'cursor', jsonb_set(v_numeric1->'next_cursor', '{sort_value}', to_jsonb(v_numeric1->'next_cursor'->>'sort_value')))
  );
  RETURN NEXT is(v_numeric1->'next_cursor'->>'sort_value', '12345678901234567890.123456789012', 'numeric cursor retains exact value as text');
  RETURN NEXT is(v_numeric2->'items'->0->>'label', 'a-null-lo', 'numeric cursor continues after exact high-precision value');

  -- 7. Unprojected default_sort column stays backward compatible without emitting bogus cursor
  v_unproj := public.ui_list_resource_v1('ui_test_cursor_unprojected_sort', '{}'::jsonb, 2, 0, NULL);
  RETURN NEXT is(jsonb_array_length(v_unproj->'items'), 2, 'unprojected default_sort preserves legacy non-cursor page read');
  RETURN NEXT ok(v_unproj->'next_cursor' = 'null'::jsonb, 'unprojected default_sort suppresses next_cursor instead of emitting null sort_value');

  -- 8. Tenant isolation with cross-tenant cursor
  PERFORM pg_temp.act_as_cursor_actor(v_actor_b);
  v_tenant_b_page := public.ui_list_resource_v1(
    'ui_test_cursor_feed', '{}'::jsonb, 10, 0,
    jsonb_build_object('key', 'created_at', 'direction', 'desc', 'cursor', v_cross_cursor)
  );
  RETURN NEXT is(jsonb_array_length(v_tenant_b_page->'items'), 1, 'tenant B with tenant A cursor sees only tenant B rows after boundary');
  RETURN NEXT is(v_tenant_b_page->'items'->0->>'label', 'b-secret-2', 'tenant B cursor read never leaks tenant A rows');
  PERFORM pg_temp.act_as_cursor_actor(v_actor_a);

  -- 9. Fail-closed rejection paths
  RETURN NEXT throws_ok(
    $q$SELECT public.ui_list_resource_v1('ui_test_cursor_feed', '{}'::jsonb, 2, 0, '{"key":"created_at","direction":"desc","cursor":"not-an-object"}'::jsonb)$q$,
    'P0001',
    'ui_list_resource_v1 cursor must be a json object',
    'rejects non-object cursor token'
  );
  RETURN NEXT throws_ok(
    $q$SELECT public.ui_list_resource_v1('ui_test_cursor_feed', '{}'::jsonb, 2, 0, '{"key":"created_at","direction":"desc","cursor":{"sort_key":"created_at","sort_direction":"desc","id":"00000000-0000-0000-0000-000000000004"}}'::jsonb)$q$,
    'P0001',
    'ui_list_resource_v1 cursor requires sort_value',
    'rejects cursor missing sort_value'
  );
  RETURN NEXT throws_ok(
    $q$SELECT public.ui_list_resource_v1('ui_test_cursor_feed', '{}'::jsonb, 2, 0, '{"key":"created_at","direction":"desc","cursor":{"sort_key":"created_at","sort_direction":"desc","sort_value":{"nested":1},"id":"00000000-0000-0000-0000-000000000004"}}'::jsonb)$q$,
    'P0001',
    'ui_list_resource_v1 cursor sort_value must be scalar or null',
    'rejects cursor with non-scalar sort_value'
  );
  RETURN NEXT throws_ok(
    $q$SELECT public.ui_list_resource_v1('ui_test_cursor_feed', '{}'::jsonb, 2, 0, '{"key":"created_at","direction":"desc","cursor":{"sort_key":"created_at","sort_direction":"desc","sort_value":null,"id":"   "}}'::jsonb)$q$,
    'P0001',
    'ui_list_resource_v1 cursor requires id',
    'rejects cursor with blank id'
  );
  RETURN NEXT throws_ok(
    $q$SELECT public.ui_list_resource_v1('ui_test_cursor_feed', '{}'::jsonb, 2, 0, '{"key":"created_at","direction":"desc","cursor":{"sort_key":"label","sort_direction":"desc","sort_value":"x","id":"00000000-0000-0000-0000-000000000004"}}'::jsonb)$q$,
    'P0001',
    'ui_list_resource_v1 cursor sort_key mismatch',
    'rejects cursor with mismatched sort_key'
  );
  RETURN NEXT throws_ok(
    $q$SELECT public.ui_list_resource_v1('ui_test_cursor_feed', '{}'::jsonb, 2, 0, '{"key":"created_at","direction":"desc","cursor":{"sort_key":"created_at","sort_direction":"asc","sort_value":null,"id":"00000000-0000-0000-0000-000000000004"}}'::jsonb)$q$,
    'P0001',
    'ui_list_resource_v1 cursor sort_direction mismatch',
    'rejects cursor with mismatched sort_direction'
  );
  RETURN NEXT throws_ok(
    $q$SELECT public.ui_list_resource_v1('ui_test_cursor_feed', '{}'::jsonb, 2, 0, '{"key":"created_at","direction":"desc","cursor":{"sort_key":"created_at","sort_direction":"desc","sort_value":null,"id":"00000000-0000-0000-0000-000000000004","extra":true}}'::jsonb)$q$,
    'P0001',
    'ui_list_resource_v1 cursor contains unsupported keys',
    'rejects cursor with unexpected extra keys'
  );
  RETURN NEXT throws_ok(
    $q$SELECT public.ui_list_resource_v1('ui_test_cursor_feed', '{}'::jsonb, 2, 0, '{"key":"created_at","direction":"desc","group_key":"label","cursor":{"sort_key":"created_at","sort_direction":"desc","sort_value":null,"id":"00000000-0000-0000-0000-000000000004"}}'::jsonb)$q$,
    'P0001',
    'ui_list_resource_v1 cursor pagination is not supported with group_key',
    'rejects cursor combined with group_key'
  );
  RETURN NEXT throws_ok(
    $q$SELECT public.ui_list_resource_v1('ui_test_cursor_feed', '{}'::jsonb, 2, 0, '{"key":"organization_id","direction":"desc","cursor":{"sort_key":"organization_id","sort_direction":"desc","sort_value":"00000000-0000-0000-0000-000000000004","id":"00000000-0000-0000-0000-000000000004"}}'::jsonb)$q$,
    'P0001',
    'ui_list_resource_v1 cursor pagination requires projected sort column organization_id',
    'rejects cursor targeting unprojected p_sort.key'
  );
  RETURN NEXT throws_ok(
    $q$SELECT public.ui_list_resource_v1('ui_test_cursor_unprojected_sort', '{}'::jsonb, 2, 0, '{"cursor":{"sort_key":"created_at","sort_direction":"desc","sort_value":null,"id":"00000000-0000-0000-0000-000000000004"}}'::jsonb)$q$,
    'P0001',
    'ui_list_resource_v1 cursor pagination requires projected sort column created_at',
    'rejects cursor when default_sort column is absent from projection'
  );
  RETURN NEXT throws_ok(
    $q$SELECT public.ui_list_resource_v1('ui_test_cursor_feed', '{}'::jsonb, 2, 0, '{"key":"id","direction":"desc","cursor":{"sort_key":"id","sort_direction":"desc","sort_value":null,"id":"00000000-0000-0000-0000-000000000004"}}'::jsonb)$q$,
    'P0001',
    'ui_list_resource_v1 cursor sort_value must match id when sorting by id',
    'rejects cursor with mismatched null sort_value when sorting by id'
  );
END $fn$;

SELECT * FROM pg_temp.ui_cursor_feed_assertions();

SELECT finish();

ROLLBACK;
