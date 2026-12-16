-- Fill missing FieldOps tab icons without replacing configured artwork (#2492).
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

DO $migration$
DECLARE
  v_icons CONSTANT JSONB := '{"mobile-route":"route","mobile-more":"settings"}'::jsonb;
  v_setting RECORD;
  v_value JSONB;
  v_sections JSONB;
  v_items JSONB;
  v_icon JSONB;
  i INT;
  j INT;
BEGIN
  -- A scoped sections array can replace the global one during resolution.
  FOR v_setting IN
    SELECT s.scope_type, s.scope_id, sv.schema_version, sv.value
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
    WHERE s.category = 'ui_navigation'
      AND jsonb_typeof(sv.value #> '{apps,mobile,sections}') = 'array'
    ORDER BY s.id
    FOR UPDATE OF s, sv
  LOOP
    v_value := v_setting.value;
    v_sections := v_value #> '{apps,mobile,sections}';
    FOR i IN 0..jsonb_array_length(v_sections) - 1 LOOP
      v_items := v_sections #> ARRAY[i::text, 'items'];
      IF jsonb_typeof(v_items) IS DISTINCT FROM 'array' THEN
        CONTINUE;
      END IF;

      FOR j IN 0..jsonb_array_length(v_items) - 1 LOOP
        v_icon := v_icons -> (v_items -> j ->> 'id');
        IF v_icon IS NOT NULL AND COALESCE(v_items -> j ->> 'icon', '') !~ '[^[:space:]]' THEN
          v_value := jsonb_set(v_value, ARRAY['apps', 'mobile', 'sections', i::text, 'items', j::text, 'icon'], v_icon);
        END IF;
      END LOOP;
    END LOOP;

    IF v_value IS DISTINCT FROM v_setting.value THEN
      PERFORM public.upsert_settings_value_v1(
        'ui_navigation', v_setting.scope_type, v_setting.scope_id, v_value,
        'migration:20261216161713_fieldops_v2_navigation_icons_v1.sql', v_setting.schema_version,
        'Supply missing FieldOps Route and More navigation icons'
      );
    END IF;
  END LOOP;
END;
$migration$;

COMMIT;
