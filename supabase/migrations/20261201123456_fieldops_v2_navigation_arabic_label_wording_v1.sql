-- Align three FieldOps V2 Arabic navigation labels with the app catalog (#1207).
-- Data only: no grant, policy, function or shape change.
-- A label_ar changes only where it still holds the wording registered by
-- 20261130190845_fieldops_v2_navigation_arabic_labels_v1, so tenant-edited
-- Arabic labels, English labels, item ids and routes stay as they are.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

DO $migration$
DECLARE
  -- item id -> {from, to}.
  v_labels CONSTANT JSONB := '{
    "mobile-diagnostics": {"from": "التشخيص", "to": "التشخيصات"},
    "mobile-loader-today": {"from": "رئيسية المحمّل", "to": "رئيسية عامل التحميل"},
    "mobile-rider-today": {"from": "رئيسية الدرّاج", "to": "رئيسية مندوب الدراجة"}
  }'::jsonb;
  v_setting RECORD;
  v_value JSONB;
  v_sections JSONB;
  v_items JSONB;
  v_label JSONB;
  v_changed BOOLEAN;
  i INT;
  j INT;
BEGIN
  -- Scoped mobile arrays can replace the global array during settings resolution.
  FOR v_setting IN
    SELECT s.id, s.scope_type, s.scope_id, sv.schema_version, sv.value
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id
      AND sv.scope_hash = s.scope_hash
    WHERE s.category = 'ui_navigation'
      AND jsonb_typeof(sv.value #> '{apps,mobile,sections}') = 'array'
    ORDER BY s.id
    FOR UPDATE OF s, sv
  LOOP
    v_value := v_setting.value;
    v_sections := v_value #> '{apps,mobile,sections}';
    v_changed := FALSE;

    FOR i IN 0..jsonb_array_length(v_sections) - 1 LOOP
      v_items := v_sections #> ARRAY[i::text, 'items'];
      IF jsonb_typeof(v_items) IS DISTINCT FROM 'array' THEN
        CONTINUE;
      END IF;

      FOR j IN 0..jsonb_array_length(v_items) - 1 LOOP
        v_label := v_labels -> (v_items #>> ARRAY[j::text, 'id']);
        IF v_label IS NOT NULL
           AND v_items #>> ARRAY[j::text, 'label_ar'] = v_label ->> 'from' THEN
          v_items := jsonb_set(v_items, ARRAY[j::text, 'label_ar'], v_label -> 'to', FALSE);
          v_changed := TRUE;
        END IF;
      END LOOP;

      v_sections := jsonb_set(v_sections, ARRAY[i::text, 'items'], v_items, FALSE);
    END LOOP;

    IF v_changed THEN
      PERFORM public.upsert_settings_value_v1(
        'ui_navigation', v_setting.scope_type, v_setting.scope_id,
        jsonb_set(v_value, '{apps,mobile,sections}', v_sections, FALSE),
        v_setting.schema_version,
        'Align three FieldOps V2 Arabic navigation labels with the app catalog'
      );
    END IF;
  END LOOP;
END;
$migration$;

COMMIT;
