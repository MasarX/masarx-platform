-- pgTAP contract for the Track 5G Web RUM rollup projection.
SET search_path TO public, pgtap, extensions, pg_temp;
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(9);

SELECT has_view('public', 'v_web_vitals_rollups', 'Web RUM rollup view exists');
SELECT has_column('public', 'v_web_vitals_rollups', 'surface', 'surface dimension exists');
SELECT has_column('public', 'v_web_vitals_rollups', 'route', 'redacted route dimension exists');
SELECT has_column('public', 'v_web_vitals_rollups', 'release', 'release dimension exists');
SELECT has_column('public', 'v_web_vitals_rollups', 'lcp_p75_ms', 'LCP p75 exists');
SELECT has_column('public', 'v_web_vitals_rollups', 'inp_p75_ms', 'INP p75 exists');
SELECT has_column('public', 'v_web_vitals_rollups', 'cls_p75', 'CLS p75 exists');
SELECT ok(
  has_table_privilege('authenticated', 'public.v_web_vitals_rollups', 'SELECT')
  AND NOT has_table_privilege('anon', 'public.v_web_vitals_rollups', 'SELECT'),
  'authenticated can read rollups and anon cannot'
);
SELECT ok(
  EXISTS (
    SELECT 1
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id
    CROSS JOIN LATERAL jsonb_array_elements(COALESCE(sv.value->'resources', '[]'::jsonb)) AS resource
    WHERE s.category = 'ui_read_registry'
      AND resource->>'key' = 'web_vitals_rollups'
      AND resource->>'relation' = 'public.v_web_vitals_rollups'
      AND resource->>'capability_read' = 'observability.read'
  ),
  'Web RUM rollup is registered in the canonical UI read registry'
);

SELECT * FROM finish();
ROLLBACK;
