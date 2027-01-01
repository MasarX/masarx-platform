-- Preserve scoped menu customizations and skip copies inheriting the Console menu.
DO $menu$
DECLARE
  entry CONSTANT jsonb := '{
    "id":"platform-announcements", "key":"platform-announcements", "icon":"bell",
    "href":"/platform/announcements", "route":"/platform/announcements", "capability":"system.write",
    "label":"Announcements & maintenance", "label_ar":"الإعلانات والصيانة"
  }';
  menu record;
  sections jsonb;
  idx int;
BEGIN
  FOR menu IN
    SELECT s.scope_type, s.scope_id, sv.schema_version, sv.value
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
     WHERE s.category = 'ui_navigation' AND jsonb_typeof(sv.value#>'{apps,console,sections}') = 'array'
     ORDER BY s.id FOR UPDATE OF s, sv
  LOOP
    sections := menu.value#>'{apps,console,sections}';
    CONTINUE WHEN sections = '[]' OR EXISTS (
      SELECT 1 FROM jsonb_path_query(sections, '$[*].items[*]') item
       WHERE entry->>'route' IN (item->>'route', item->>'href') OR item->>'id' = entry->>'id');
    SELECT min(pos)::int - 1 INTO idx FROM jsonb_array_elements(sections) WITH ORDINALITY x(section, pos)
     WHERE section->>'id' = 'platform' AND jsonb_typeof(section->'items') = 'array';
    IF idx IS NULL THEN
      sections := sections || jsonb_build_object('id', 'platform', 'label', 'Platform', 'items', jsonb_build_array(entry));
    ELSE
      sections := jsonb_insert(sections, ARRAY[idx::text, 'items', '0'], entry);
    END IF;
    PERFORM public.upsert_settings_value_v1('ui_navigation', menu.scope_type, menu.scope_id,
      jsonb_set(menu.value, '{apps,console,sections}', sections),
      'migration:20261230112502_console_announcements_menu_v1.sql', menu.schema_version,
      'Add announcements and maintenance to the Console menu');
  END LOOP;
  DELETE FROM public.settings_cache WHERE starts_with(cache_key, 'ui_navigation:');
END;
$menu$;
