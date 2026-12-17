-- FieldOps driver tabs use the icon names supported by the mobile shell (#2492).
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(6);

WITH mobile_items AS (
  SELECT item->>'id' AS id, item->>'icon' AS icon
  FROM public.settings s
  JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
  CROSS JOIN LATERAL jsonb_array_elements(sv.value #> '{apps,mobile,sections}') AS section
  CROSS JOIN LATERAL jsonb_array_elements(section->'items') AS item
  WHERE s.category = 'ui_navigation' AND s.scope_type = 'global'
    AND item->>'href' IS NOT NULL
)
SELECT is(
  (SELECT array_agg(DISTINCT icon) FROM mobile_items WHERE id = expected.tab),
  ARRAY[expected.icon_name],
  format('The %s tab supplies the %s icon', expected.tab, expected.icon_name)
)
FROM (VALUES
  ('mobile-tasks', 'list'),
  ('mobile-route', 'route'),
  ('mobile-eor', 'flag'),
  ('mobile-trips', 'truck'),
  ('mobile-more', 'settings')
) AS expected(tab, icon_name);

SELECT is(
  (SELECT array_agg(system_actor) FROM public.settings_versions
   WHERE category = 'ui_navigation' AND scope_type = 'global'
     AND change_reason = 'Supply missing FieldOps Route and More navigation icons'),
  ARRAY['migration:20261216161713_fieldops_v2_navigation_icons_v1.sql'],
  'The single global icon update records its source migration'
);

SELECT * FROM finish();
ROLLBACK;
