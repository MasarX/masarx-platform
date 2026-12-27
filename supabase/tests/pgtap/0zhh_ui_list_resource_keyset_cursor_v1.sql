-- pgTAP: ui_list_resource_v1 keyset cursor pagination + OFFSET compatibility
BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(11);

DO $caller$
DECLARE v_org UUID := gen_random_uuid(); v_actor UUID := gen_random_uuid();
BEGIN
  INSERT INTO public.organizations(id,name,slug,billing_status)
    VALUES(v_org,'UI cursor fixture caller','ui-cursor-fixture-'||v_org,'active');
  INSERT INTO public.users(id,organization_id,email,full_name,user_type,status,access_scope_type,access_scope_id)
    VALUES(v_actor,v_org,v_actor||'@example.test','UI cursor fixture caller','ops_admin','active','tenant',NULL);
  PERFORM set_config('request.jwt.claims',jsonb_build_object('role','authenticated','sub',v_actor)::text,TRUE);
  PERFORM set_config('request.jwt.claim.sub',v_actor::text,TRUE);
  PERFORM set_config('request.jwt.claim.role','authenticated',TRUE);
END;
$caller$;

CREATE TABLE public.ui_test_cursor_feed (
  id UUID PRIMARY KEY,
  created_at TIMESTAMPTZ,
  label TEXT NOT NULL
);

ALTER TABLE public.ui_test_cursor_feed ENABLE ROW LEVEL SECURITY;
CREATE POLICY ui_test_cursor_feed_select ON public.ui_test_cursor_feed
  FOR SELECT USING (TRUE);

-- Include a NULL created_at row and a timestamp tie to verify deterministic keyset ordering.
INSERT INTO public.ui_test_cursor_feed (id, created_at, label) VALUES
  ('00000000-0000-0000-0000-000000000005', NULL, 'row-null'),
  ('00000000-0000-0000-0000-000000000004', '2026-12-27T12:00:00Z', 'row-tie-hi'),
  ('00000000-0000-0000-0000-000000000003', '2026-12-27T12:00:00Z', 'row-tie-lo'),
  ('00000000-0000-0000-0000-000000000002', '2026-12-27T11:00:00Z', 'row-older-1'),
  ('00000000-0000-0000-0000-000000000001', '2026-12-27T10:00:00Z', 'row-older-2');

GRANT SELECT ON public.ui_test_cursor_feed TO ui_rpc_executor;

CREATE FUNCTION pg_temp.ui_cursor_feed_assertions() RETURNS SETOF TEXT
LANGUAGE plpgsql AS $$
DECLARE
  v_current JSONB;
  v_schema INTEGER;
  v_resources JSONB;
  v_page1 JSONB;
  v_page2 JSONB;
  v_page3 JSONB;
  v_offset_page2 JSONB;
BEGIN
  SELECT sv.value, sv.schema_version
    INTO v_current, v_schema
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id=s.settings_version_id AND sv.scope_hash=s.scope_hash
   WHERE s.category = 'ui_read_registry'
     AND s.scope_type = 'global'
     AND s.scope_id IS NULL;

  v_resources := COALESCE(v_current->'resources', '[]'::jsonb) || jsonb_build_array(
    jsonb_build_object(
      'key','ui_test_cursor_feed',
      'label','UI test cursor feed',
      'relation','public.ui_test_cursor_feed',
      'select',jsonb_build_array('id','created_at','label'),
      'id_column','id',
      'default_sort',jsonb_build_object('column','created_at','direction','desc'),
      'total_strategy','exact'
    )
  );

  v_current := jsonb_set(v_current, '{resources}', v_resources, true);
  PERFORM public.upsert_settings_value_v1('ui_read_registry','global',NULL,v_current,v_schema,
    'Rollback-only UI cursor fixture');
  PERFORM public.upsert_settings_value_v1('ui_read_registry','tenant',public.current_user_org_id(),v_current,v_schema,
    'Rollback-only UI cursor fixture presentation');

  -- Page 1 (no cursor): returns 2 items, exact total=5, has_more=true, next_cursor populated
  v_page1 := public.ui_list_resource_v1(
    'ui_test_cursor_feed', '{}'::jsonb, 2, 0,
    jsonb_build_object('key', 'created_at', 'direction', 'desc')
  );

  RETURN NEXT is(jsonb_array_length(v_page1->'items'), 2, 'page 1 returns requested limit');
  RETURN NEXT is((v_page1->>'total')::int, 5, 'page 1 preserves exact total when no cursor is passed');
  RETURN NEXT ok((v_page1->>'has_more')::boolean, 'page 1 reports has_more=true');
  RETURN NEXT ok(jsonb_typeof(v_page1->'next_cursor') = 'object', 'page 1 emits next_cursor');

  -- Page 2 via cursor: crosses tie boundary deterministically and skips COUNT(*)
  v_page2 := public.ui_list_resource_v1(
    'ui_test_cursor_feed', '{}'::jsonb, 2, 0,
    jsonb_build_object('key', 'created_at', 'direction', 'desc', 'cursor', v_page1->'next_cursor')
  );

  RETURN NEXT is(v_page2->>'total_strategy', 'cursor', 'cursor page uses cursor total_strategy (skips COUNT)');
  RETURN NEXT ok(v_page2->'total' = 'null'::jsonb, 'cursor page returns null total');
  RETURN NEXT is(v_page2->'items'->0->>'label', 'row-tie-lo', 'cursor page 2 starts at tied row deterministically');
  RETURN NEXT is(v_page2->'items'->1->>'label', 'row-older-1', 'cursor page 2 returns second row');

  -- Compare with legacy OFFSET page 2 to prove full compatibility
  v_offset_page2 := public.ui_list_resource_v1(
    'ui_test_cursor_feed', '{}'::jsonb, 2, 2,
    jsonb_build_object('key', 'created_at', 'direction', 'desc')
  );
  RETURN NEXT is(v_page2->'items', v_offset_page2->'items', 'cursor page 2 matches legacy OFFSET page 2 items');

  -- Page 3 via cursor: final page
  v_page3 := public.ui_list_resource_v1(
    'ui_test_cursor_feed', '{}'::jsonb, 2, 0,
    jsonb_build_object('key', 'created_at', 'direction', 'desc', 'cursor', v_page2->'next_cursor')
  );
  RETURN NEXT is(v_page3->'items'->0->>'label', 'row-older-2', 'cursor page 3 returns final row');
  RETURN NEXT ok(NOT (v_page3->>'has_more')::boolean AND v_page3->'next_cursor' = 'null'::jsonb, 'final cursor page terminates cleanly');
END $$;

SELECT * FROM pg_temp.ui_cursor_feed_assertions();

SELECT finish();

ROLLBACK;
