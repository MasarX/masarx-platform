-- pgTAP contract for the Track 5G Web RUM rollup projection.
SET search_path TO public, pgtap, extensions, pg_temp;
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(13);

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

CREATE TEMP TABLE rum_actor AS SELECT gen_random_uuid() AS org, gen_random_uuid() AS actor;
INSERT INTO public.organizations (id, name, slug)
SELECT org, 'RUM fixture', 'rum-' || left(org::text, 8) FROM rum_actor;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT actor, org, actor || '@example.invalid', 'RUM tester', 'ops_admin', 'active', 'tenant' FROM rum_actor;
DO $fixture$
DECLARE
  v_actor RECORD;
  v_events JSONB;
BEGIN
  SELECT * INTO STRICT v_actor FROM rum_actor;
  PERFORM public.provision_rbac_roles_from_templates_v1(v_actor.org, ARRAY['ops_admin'], NULL);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  SELECT organization_id, v_actor.actor, id FROM public.rbac_roles
  WHERE organization_id = v_actor.org AND key = 'ops_admin';
  PERFORM set_config('request.jwt.claim.sub', v_actor.actor::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object(
    'sub', v_actor.actor, 'organization_id', v_actor.org, 'role', 'authenticated'
  )::text, true);

  SELECT jsonb_agg(jsonb_build_object(
    'type', 'web_vital.' || metric,
    'meta', jsonb_build_object('surface', 'console', 'route', '/shipments/[id]', 'release', 'r1', 'value', scale * n)
  )) INTO v_events
  FROM (VALUES ('lcp', 1000), ('inp', 100), ('cls', 0.01)) AS vitals(metric, scale)
  CROSS JOIN generate_series(1, 4) n;
  SET LOCAL ROLE authenticated;
  PERFORM public.ui_log_events_v1(v_events || '[
    {"type":"web_vital.lcp","meta":{"surface":"console","route":"/shipments/[id]","release":"r1","value":"invalid"}},
    {"type":"web_vital.lcp","meta":{"surface":"console","route":"/shipments/[id]","release":"r2","value":12}},
    {"type":"web_vital.lcp","meta":{"surface":"console","route":"/","release":"r1","value":34}}
  ]'::jsonb, 'console');
  PERFORM public.ui_log_events_v1(
    '[{"type":"web_vital.lcp","meta":{"surface":"portal","route":"/shipments/[id]","release":"r1","value":56}}]',
    'portal'
  );
  PERFORM public.ui_log_event_v1(
    '{"type":"web_vital.inp","meta":{"surface":"console-v2","route":"/shipments/[id]","release":"r1","value":78}}',
    'console-v2'
  );
  RESET ROLE;
END;
$fixture$;

CREATE TEMP VIEW rum_groups AS
SELECT r.* FROM public.v_web_vitals_rollups r JOIN rum_actor a ON a.org = r.organization_id;
SELECT is((SELECT count(DISTINCT id) FROM rum_groups), 5::bigint, 'surface, route and release isolate groups');
SELECT results_eq(
  $$SELECT lcp_p75_ms, inp_p75_ms, round(cls_p75::numeric, 4), lcp_samples, inp_samples, cls_samples
    FROM rum_groups WHERE surface = 'console' AND route = '/shipments/[id]' AND release = 'r1'$$,
  $$VALUES (3250::float8, 325::float8, 0.0325::numeric, 4, 4, 4)$$,
  'each p75 interpolates only the valid measurements for its metric'
);
SELECT is((SELECT lcp_p75_ms FROM rum_groups WHERE surface = 'portal'), 56::float8, 'Portal batch reaches rollup');
SELECT is((SELECT inp_p75_ms FROM rum_groups WHERE surface = 'console-v2'), 78::float8, 'Console V2 event reaches rollup');

SELECT * FROM finish();
ROLLBACK;
