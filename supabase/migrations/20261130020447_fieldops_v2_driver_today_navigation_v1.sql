-- Register the driver's Today view in the existing FieldOps V2 navigation pack.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

DO $migration$
DECLARE
  v_setting RECORD;
  v_items_path TEXT[];
  v_items JSONB;
  v_has_global_home BOOLEAN := FALSE;
  v_today CONSTANT JSONB := jsonb_build_object(
    'id', 'mobile-today',
    'label', 'Today',
    'label_ar', 'اليوم',
    'href', '/mobile/today',
    'capability', 'tasks.read',
    'icon', 'calendar',
    'roles', jsonb_build_array('driver')
  );
BEGIN
  -- Scoped mobile arrays can replace the global array during settings resolution.
  FOR v_setting IN
    SELECT s.id, s.scope_type, s.scope_id, sv.schema_version, sv.value
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id
      AND sv.scope_hash = s.scope_hash
    WHERE s.category = 'ui_navigation'
      AND sv.value #> '{apps,mobile,sections}' @> '[{"id":"v2-home"}]'::jsonb
    ORDER BY s.id
    FOR UPDATE OF s, sv
  LOOP
    v_has_global_home := v_has_global_home OR v_setting.scope_type = 'global';

    SELECT ARRAY['apps', 'mobile', 'sections', (section.ordinality - 1)::text, 'items']
      INTO STRICT v_items_path
      FROM jsonb_array_elements(v_setting.value #> '{apps,mobile,sections}')
        WITH ORDINALITY AS section(value, ordinality)
      WHERE section.value->>'id' = 'v2-home';

    v_items := v_setting.value #> v_items_path;
    IF jsonb_typeof(v_items) IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'ui_navigation setting % requires a v2-home items array', v_setting.id;
    END IF;

    -- The pack keys items by id inside a JSON array.
    IF v_items @> jsonb_build_array(jsonb_build_object('id', v_today->>'id')) THEN
      CONTINUE;
    END IF;

    PERFORM public.upsert_settings_value_v1(
      'ui_navigation', v_setting.scope_type, v_setting.scope_id,
      jsonb_set(v_setting.value, v_items_path, v_items || jsonb_build_array(v_today), FALSE),
      v_setting.schema_version,
      'Register Today in the FieldOps V2 driver navigation'
    );
  END LOOP;

  IF NOT v_has_global_home THEN
    RAISE EXCEPTION 'Global ui_navigation setting is missing the FieldOps V2 home section';
  END IF;
END;
$migration$;

COMMIT;
