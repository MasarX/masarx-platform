-- Lists compare the caller's organization before they check a permission, and directory views
-- compute labels and totals for the page shown. The caller must still see the same rows and numbers.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();

CREATE TEMP TABLE ids AS SELECT
  gen_random_uuid() AS org, gen_random_uuid() AS other_org, gen_random_uuid() AS client, gen_random_uuid() AS other_client,
  gen_random_uuid() AS planner, gen_random_uuid() AS driver, gen_random_uuid() AS outsider, gen_random_uuid() AS blocked,
  gen_random_uuid() AS run, gen_random_uuid() AS second_run, gen_random_uuid() AS other_run, gen_random_uuid() AS recipient;
GRANT SELECT ON ids TO authenticated;

INSERT INTO public.organizations(id, name, slug, billing_status)
  SELECT org, 'Own first', 'own-first-' || org, 'active' FROM ids
  UNION ALL SELECT other_org, 'Own first other', 'own-first-' || other_org, 'active' FROM ids;
INSERT INTO public.clients(id, organization_id, name, slug, status)
  SELECT client, org, 'Own first client', 'own-first-' || client, 'active' FROM ids
  UNION ALL SELECT other_client, other_org, 'Own first other client', 'own-first-' || other_client, 'active' FROM ids;
INSERT INTO public.users(id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT u.id, u.org, u.id || '@example.invalid', u.name, u.kind, 'active', 'tenant'
  FROM ids, LATERAL (VALUES (planner, org, 'Planner', 'ops_admin'), (driver, org, 'Driver', 'driver'),
    (outsider, other_org, 'Outsider', 'ops_admin'), (blocked, org, 'Blocked', 'ops_admin')) u(id, org, name, kind);
INSERT INTO public.recipients(id, organization_id, client_id, name, phone_number)
  SELECT recipient, org, client, 'Own first recipient', '+966500000001' FROM ids;
INSERT INTO public.shipments(id, organization_id, client_id, recipient_id, tracking_number, service_type, status, cod_amount, cod_currency, created_at)
  SELECT gen_random_uuid(), org, client, recipient, 'OWNFIRST-' || n, 'delivery', CASE n WHEN 3 THEN 'delivered' ELSE 'pending' END,
    n * 10, 'SAR', now() - (4 - n) * interval '1 day' FROM ids, generate_series(1, 3) n
  UNION ALL SELECT gen_random_uuid(), other_org, other_client, NULL, 'OWNFIRST-OTHER', 'delivery', 'pending', 500, 'SAR', now() FROM ids;
INSERT INTO public.route_runs(id, organization_id, driver_user_id, status, planned_date)
  SELECT run, org, driver, 'planned', current_date FROM ids
  UNION ALL SELECT second_run, org, NULL, 'planned', current_date + 1 FROM ids
  UNION ALL SELECT other_run, other_org, NULL, 'planned', current_date FROM ids;
INSERT INTO public.route_stops(organization_id, route_run_id, client_id, shipment_id, sequence_order)
  SELECT s.organization_id,
    CASE s.tracking_number WHEN 'OWNFIRST-3' THEN second_run WHEN 'OWNFIRST-OTHER' THEN other_run ELSE run END,
    s.client_id, s.id, row_number() OVER (ORDER BY s.tracking_number)::int
  FROM public.shipments s, ids WHERE s.tracking_number LIKE 'OWNFIRST-%';

-- Give each user one test role, so a case controls its capabilities exactly.
CREATE FUNCTION pg_temp.set_caps(p_scope_id uuid, p_user uuid, p_caps text[], p_denies jsonb DEFAULT '[]',
  p_scope text DEFAULT 'tenant') RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_policy jsonb; v_version int; v_role text := 'qa_once_' || replace(p_user::text, '-', '');
BEGIN
  PERFORM set_config('request.jwt.claims', '{}', TRUE);
  SELECT policy INTO v_policy FROM public.resolve_access_control_policy_v1(p_scope, p_scope_id, FALSE);
  SELECT version INTO v_version FROM public.schema_registry
   WHERE category = 'access_control_policy' AND is_active ORDER BY version DESC LIMIT 1;
  v_policy := v_policy || jsonb_build_object(
    'denies', p_denies,
    'roles', (SELECT jsonb_agg(r) FROM jsonb_array_elements(v_policy->'roles') r WHERE r->>'key' <> v_role)
      || jsonb_build_array(jsonb_build_object('key', v_role, 'capability_keys', to_jsonb(p_caps))),
    'assignments', (v_policy->'assignments') || jsonb_build_object('user_id',
      COALESCE(v_policy#>'{assignments,user_id}', '{}') || jsonb_build_object(p_user::text, jsonb_build_array(v_role))));
  PERFORM public.upsert_settings_value_v1('access_control_policy', p_scope, p_scope_id, v_policy, v_version, 'Rollback-only access case');
END $$;
CREATE FUNCTION pg_temp.act_as(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, TRUE);
$$;
CREATE FUNCTION pg_temp.listed(p_resource text, p_sort text DEFAULT 'id', p_limit int DEFAULT 50, p_offset int DEFAULT 0)
  RETURNS jsonb LANGUAGE sql VOLATILE AS $$
  SELECT api.ui_list_resource_v1(p_resource, '{}', p_limit, p_offset, jsonb_build_object('key', p_sort, 'direction', 'asc'));
$$;
GRANT EXECUTE ON FUNCTION pg_temp.act_as(uuid), pg_temp.listed(text, text, int, int) TO authenticated;

SELECT pg_temp.set_caps(org, planner, ARRAY['routes.read', 'routes.write', 'shipments.read', 'recipients.read', 'clients.read']) FROM ids;
SELECT pg_temp.set_caps(org, driver, ARRAY['routes.read']) FROM ids;
SELECT pg_temp.set_caps(org, blocked, ARRAY['clients.read']) FROM ids;
SELECT pg_temp.set_caps(other_org, outsider, ARRAY['routes.read', 'routes.write', 'shipments.read', 'recipients.read']) FROM ids;

SET LOCAL ROLE authenticated;

-- 1. A planner sees the whole organization and nothing else.
SELECT pg_temp.act_as(planner) FROM ids;
SELECT is((SELECT count(*) FROM public.route_runs), 2::bigint, 'planner reads both routes of the organization');
SELECT is((SELECT count(*) FROM public.route_stops), 3::bigint, 'planner reads every stop of the organization');
SELECT is((SELECT jsonb_agg(jsonb_build_array(i->'stop_count', i->'cod_total') ORDER BY i->>'planned_date')
             FROM jsonb_array_elements(pg_temp.listed('route_run_directory')->'items') i),
  '[[2, 30], [1, 30]]', 'the route directory counts stops and adds up cash for each route');
SELECT is((SELECT jsonb_agg(i->'cod_amount' ORDER BY (i->>'sequence_order')::int)
             FROM jsonb_array_elements(pg_temp.listed('route_stops')->'items') i),
  '[10, 20, 30]', 'each stop keeps its own shipment amount');
SELECT is((SELECT jsonb_build_array(i->'total_shipments', i->'last_shipment_status', i->'client_label')
             FROM jsonb_array_elements(pg_temp.listed('recipient_directory')->'items') i),
  '[3, "delivered", "Own first client"]', 'the recipient directory shows the count and the latest status');

-- 2. Pages of a directory view: order, offset and total.
SELECT is((SELECT jsonb_agg(i->>'tracking_number') FROM jsonb_array_elements(l->'items') i), '["OWNFIRST-2", "OWNFIRST-3"]',
  'the second page starts after the first row, in the requested order')
  FROM (SELECT pg_temp.listed('shipment_directory', 'tracking_number', 2, 1) AS l) page;
SELECT is(pg_temp.listed('shipment_directory', 'tracking_number', 2, 0)->'total', '3', 'a full page still reports the total');
SELECT is(pg_temp.listed('shipment_directory', 'tracking_number', 2, 9)->'items', '[]', 'a page past the end is empty');

-- 3. A driver with read access sees the assigned route only.
SELECT pg_temp.act_as(driver) FROM ids;
SELECT is((SELECT array_agg(r.id) FROM public.route_runs r), ARRAY[run], 'driver reads the assigned route') FROM ids;
SELECT is((SELECT count(*) FROM public.route_stops), 2::bigint, 'driver reads the stops of that route');
SELECT is((SELECT jsonb_build_array(t.stop_count, t.cod_total) FROM public.route_run_stop_totals_v1(run) t), '[2, 30]',
  'driver reads the totals of the assigned route') FROM ids;
SELECT is((SELECT jsonb_build_array(t.stop_count, t.cod_total) FROM public.route_run_stop_totals_v1(second_run) t), '[0, 0]',
  'the totals of a route the driver cannot read stay empty') FROM ids;

-- 4. Another organization, and a user without the capability.
SELECT pg_temp.act_as(outsider) FROM ids;
SELECT is((SELECT array_agg(r.id) FROM public.route_runs r), ARRAY[other_run], 'another organization reads its own route') FROM ids;
SELECT is((SELECT jsonb_build_array(t.stop_count, t.cod_total) FROM public.route_run_stop_totals_v1(run) t), '[0, 0]',
  'route totals do not cross organizations') FROM ids;
SELECT is(pg_temp.listed('recipient_directory')->'total', '0', 'recipients do not cross organizations');
SELECT pg_temp.act_as(blocked) FROM ids;
SELECT is((SELECT count(*) FROM public.route_stops), 0::bigint, 'a user without route access reads no stops');
SELECT is((SELECT t.stop_count FROM public.route_run_stop_totals_v1(run) t), 0, 'and no route totals') FROM ids;
RESET ROLE;

-- 5. Progress of a route: every way to record a result agrees with the stop's own closeout state.
SELECT set_config('request.jwt.claims', '{}', TRUE);
CREATE TEMP TABLE progress AS SELECT gen_random_uuid() AS stop, gen_random_uuid() AS shipment, n, metadata, outcome, canonical, action_outcome
  FROM (VALUES
    (1, '{"status":"done"}'::jsonb, NULL, NULL, NULL), (2, '{"status":"Held"}', NULL, NULL, NULL),
    (3, '{"status":"rto"}', NULL, NULL, NULL), (4, '{"status":"cancelled"}', NULL, NULL, NULL),
    (5, '{"status":"in_progress","delivery_completion":{"completion_kind":"full"}}', NULL, NULL, NULL),
    (6, '{"delivery_completion":{"completion_kind":"partial"}}', NULL, NULL, NULL),
    (7, '{}', 'not_delivered', 'delivery_failed', NULL), (8, '{}', 'not_delivered', 'in_transit', NULL),
    (9, '{}', NULL, NULL, 'failed'), (10, '{"status":"pending"}', 'not_delivered', 'delivery_failed', NULL),
    (11, '{"status":"mystery"}', NULL, NULL, NULL), (12, '{}', NULL, NULL, NULL)
  ) cases(n, metadata, outcome, canonical, action_outcome);
GRANT SELECT ON progress TO authenticated;
INSERT INTO public.shipments(id, organization_id, client_id, tracking_number, service_type, status)
  SELECT p.shipment, org, client, 'OWNPROGRESS-' || p.n, 'delivery', 'pending' FROM progress p, ids;
INSERT INTO public.route_stops(id, organization_id, route_run_id, client_id, shipment_id, sequence_order, metadata)
  SELECT p.stop, org, second_run, client, p.shipment, 100 + p.n, p.metadata FROM progress p, ids;
INSERT INTO public.shipment_actions(organization_id, client_id, shipment_id, action_type, action_category, "timestamp", canonical_status, action_data)
  SELECT org, client, p.shipment, 'status_update', 'delivery', now(), COALESCE(p.canonical, 'in_transit'),
    jsonb_strip_nulls(jsonb_build_object('route_stop_id', p.stop, 'outcome', p.action_outcome,
      'delivery_attempt', CASE WHEN p.outcome IS NOT NULL THEN jsonb_build_object('outcome', p.outcome) END))
  FROM progress p, ids WHERE p.outcome IS NOT NULL OR p.action_outcome IS NOT NULL;
CREATE TEMP TABLE open_run AS SELECT second_run AS run FROM ids;
GRANT SELECT ON open_run TO authenticated;
SET LOCAL ROLE authenticated;
SELECT pg_temp.act_as(planner) FROM ids;
SELECT is(t.closed_stop_count, 7, 'the seven recorded results count as closed')
  FROM open_run, LATERAL public.route_run_stop_totals_v1(run) t;
SELECT is(t.closed_stop_count, (SELECT count(*)::int FROM jsonb_array_elements(pg_temp.listed('route_stops', 'id', 200)->'items') i
    WHERE i->>'route_run_id' = run::text AND i#>>'{metadata,closeout,state}' NOT IN ('open', 'unknown')),
  'and the stop list calls the same stops closed') FROM open_run, LATERAL public.route_run_stop_totals_v1(run) t;
SELECT is(t.loaded_stop_count, 0, 'no stop is loaded before a scan') FROM open_run, LATERAL public.route_run_stop_totals_v1(run) t;
RESET ROLE;
SELECT set_config('request.jwt.claims', '{}', TRUE);
INSERT INTO public.scan_events(organization_id, client_id, shipment_id, route_run_id, route_stop_id, barcode, scan_type, captured_at)
  SELECT org, client, p.shipment, second_run, CASE WHEN p.n <> 2 THEN p.stop END, 'OWNPROGRESS-' || p.n, 'load', now()
  FROM progress p, ids, generate_series(1, 2) WHERE p.n <= 2;
INSERT INTO public.task_types(organization_id, key, name) SELECT org, 'route_stop_execute', 'Route stop' FROM ids;
INSERT INTO public.tasks(organization_id, client_id, task_type_id, task_type_key, resource_type, resource_id, status, priority)
  SELECT org, client, tt.id, tt.key, 'route_stop', p.stop, 'completed', 50
  FROM progress p, ids, LATERAL (SELECT id, key FROM public.task_types WHERE key = 'route_stop_execute' AND organization_id = org) tt WHERE p.n IN (1, 12);
SET LOCAL ROLE authenticated;
SELECT pg_temp.act_as(planner) FROM ids;
SELECT is((SELECT jsonb_build_array(i->'loaded_stop_count', i->'closed_stop_count')
    FROM jsonb_array_elements(pg_temp.listed('route_run_directory')->'items') i WHERE i->>'id' = run::text), '[2, 8]',
  'a finished task closes its stop, and each stop counts once') FROM open_run;
SELECT is((SELECT jsonb_agg(jsonb_build_array(i->'load_scan_count', i->'load_scan_status', i->'last_load_scanned_at' <> 'null'::jsonb)
      ORDER BY (i->>'sequence_order')::int)
    FROM jsonb_array_elements(pg_temp.listed('route_stops', 'id', 200)->'items') i
    WHERE i->>'route_run_id' = run::text AND (i->>'sequence_order')::int BETWEEN 101 AND 103),
  '[[2, "scanned", true], [2, "scanned", true], [0, "missing", false]]', 'the stop list shows the load scans of each stop') FROM open_run;
SELECT is(api.ui_get_resource_v1('route_stops', p.stop)->'load_scan_status', '"scanned"', 'and so does one stop read by id')
  FROM progress p WHERE p.n = 1;
SELECT pg_temp.act_as(driver) FROM ids;
SELECT is((SELECT to_jsonb(t) FROM public.route_run_stop_totals_v1(run) t),
  '{"stop_count": 0, "cod_total": 0, "loaded_stop_count": null, "closed_stop_count": null}',
  'progress is null for a route the caller cannot read') FROM open_run;
RESET ROLE;
SELECT set_config('request.jwt.claims', '{}', TRUE);
UPDATE public.route_runs SET status = 'completed' WHERE id = (SELECT run FROM open_run);
SET LOCAL ROLE authenticated;
SELECT pg_temp.act_as(planner) FROM ids;
SELECT is((SELECT jsonb_build_array(t.stop_count, t.loaded_stop_count, t.closed_stop_count) FROM public.route_run_stop_totals_v1(run) t),
  '[13, null, null]', 'progress is null for a finished route') FROM open_run;
RESET ROLE;

-- 6. A view that repeats an id keeps every row: the list falls back to one plain page.
CREATE VIEW public.qa_repeated_id_v1 WITH (security_invoker = true) AS
  SELECT s.id, s.organization_id, s.tracking_number, copy FROM public.shipments s, generate_series(1, 2) copy;
GRANT SELECT ON public.qa_repeated_id_v1 TO authenticated, ui_rpc_executor;
SELECT set_config('request.jwt.claims', '{}', TRUE);
CREATE TEMP TABLE registry AS SELECT jsonb_set(v.value, '{resources}', (v.value->'resources') || jsonb_build_array(
    (SELECT r FROM jsonb_array_elements(v.value->'resources') r WHERE r->>'key' = 'shipment_directory')
      || '{"key": "qa_repeated_id", "relation": "public.qa_repeated_id_v1", "filters": [],
           "columns": [{"key": "id"}, {"key": "tracking_number"}, {"key": "copy"}]}')) AS value, v.schema_version
  FROM public.settings s JOIN public.settings_versions v ON v.id = s.settings_version_id
  WHERE s.category = 'ui_read_registry' AND s.scope_type = 'global' AND s.scope_id IS NULL;
SELECT public.upsert_settings_value_v1('ui_read_registry', scope, scope_id, value, schema_version, 'Rollback-only repeated id case')
  FROM registry, ids, LATERAL (VALUES ('global', NULL::uuid), ('tenant', org)) target(scope, scope_id);
SET LOCAL ROLE authenticated;
SELECT pg_temp.act_as(planner) FROM ids;
SELECT is(jsonb_array_length(pg_temp.listed('qa_repeated_id', 'tracking_number', 3)->'items'), 3, 'a page of repeated ids is still full');
RESET ROLE;

-- 7. Public tracking finds a shipment by number alone.
SELECT has_index('public', 'shipments', 'idx_shipments_tracking_upper', 'shipments have an index on the tracking number alone');
SELECT has_index('public', 'shipment_reference_numbers', 'idx_shipment_reference_numbers_value_upper', 'references have an index on the value alone');
SELECT ok(NOT has_function_privilege('anon', 'public.route_run_stop_totals_v1(uuid)', 'EXECUTE'), 'anon cannot read route totals');

SELECT * FROM finish();
ROLLBACK;
