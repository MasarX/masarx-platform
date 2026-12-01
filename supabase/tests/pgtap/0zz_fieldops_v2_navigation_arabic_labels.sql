-- pgTAP: FieldOps V2 navigation rows carry Arabic labels (#1072).
BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(3);

CREATE TEMP TABLE fieldops_nav_rows ON COMMIT DROP AS
SELECT section->>'id' AS section_id, section AS node, 'section' AS kind
FROM public.settings s
JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
CROSS JOIN LATERAL jsonb_array_elements(sv.value #> '{apps,mobile,sections}') AS section
WHERE s.category = 'ui_navigation' AND s.scope_type = 'global'
UNION ALL
SELECT section->>'id', item, 'item'
FROM public.settings s
JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
CROSS JOIN LATERAL jsonb_array_elements(sv.value #> '{apps,mobile,sections}') AS section
CROSS JOIN LATERAL jsonb_array_elements(section->'items') AS item
WHERE s.category = 'ui_navigation' AND s.scope_type = 'global';

SELECT ok(
  (SELECT count(*) FROM fieldops_nav_rows
   WHERE section_id IN ('v2-home', 'v2-network-ops', 'v2-onboarding')) > 0,
  'The global FieldOps V2 navigation pack is present'
);

SELECT is(
  (SELECT array_agg(kind || ':' || COALESCE(node->>'id', '?') ORDER BY 1)
   FROM fieldops_nav_rows
   WHERE COALESCE(btrim(node->>'label_ar'), '') = ''),
  NULL,
  'Every FieldOps mobile navigation section and item has an Arabic label'
);

SELECT is(
  (SELECT node->>'label_ar' FROM fieldops_nav_rows
   WHERE kind = 'item' AND section_id = 'v2-home' AND node->>'id' = 'mobile-tasks'),
  'المهام',
  'The Tasks tab carries its Arabic label'
);

SELECT * FROM finish();
ROLLBACK;
