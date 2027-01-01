BEGIN;
SET LOCAL lock_timeout = '30s';

DO $menu$
DECLARE
  v_row record;
  v_sections jsonb;
  v_items_path text[];
  v_item constant jsonb := '{
    "id":"platform-exports", "key":"platform-exports", "icon":"download",
    "label":"Cross-tenant exports", "label_ar":"تصدير متعدد المستأجرين",
    "href":"/platform/exports", "route":"/platform/exports",
    "capability":"platform_exports.create", "required_scope_type":"platform"
  }';
BEGIN
  FOR v_row IN
    SELECT s.scope_type, s.scope_id, sv.schema_version, sv.value
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
     WHERE s.category = 'ui_navigation'
       AND sv.value #> '{apps,console,sections}' @> '[{"id":"platform","items":[]}]'::jsonb
     ORDER BY s.scope_type, s.scope_id
     FOR UPDATE OF s
  LOOP
    v_sections := v_row.value #> '{apps,console,sections}';
    -- Keep custom placement, labels and ordering, including nested menu entries.
    CONTINUE WHEN EXISTS (
      SELECT 1 FROM jsonb_path_query(v_sections, 'lax $[*].**') AS node
       WHERE v_item->>'id' IN (node->>'id', node->>'key')
          OR v_item->>'route' IN (node->>'route', node->>'href')
    );

    SELECT ARRAY['apps', 'console', 'sections', (position - 1)::text, 'items'] INTO STRICT v_items_path
      FROM jsonb_array_elements(v_sections) WITH ORDINALITY AS sections(section, position)
     WHERE section->>'id' = 'platform' AND jsonb_typeof(section->'items') = 'array'
     ORDER BY position LIMIT 1;

    PERFORM public.upsert_settings_value_v1('ui_navigation', v_row.scope_type, v_row.scope_id,
      jsonb_set(v_row.value, v_items_path, (v_row.value #> v_items_path) || jsonb_build_array(v_item)),
      'migration:20261230112912_platform_export_console_menu_v1.sql', v_row.schema_version,
      'Add audited cross-tenant export workflow to the Console menu');
  END LOOP;
END;
$menu$;
COMMIT;
