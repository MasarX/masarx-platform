BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT plan(13);

SELECT has_function('public', 'portal_audit_client_id_v1', ARRAY['public.audit_events'], 'client resolver exists');
SELECT has_function('public', 'portal_client_audit_actor_v1', ARRAY[]::text[], 'client actor guard exists');
SELECT has_function('public', 'ui_portal_client_audit_v1', ARRAY['jsonb', 'integer', 'jsonb'], 'client list RPC exists');
SELECT has_function('public', 'ui_export_portal_client_audit_v1', ARRAY['jsonb'], 'client export RPC exists');
SELECT has_index('public', 'audit_events', 'audit_events_org_created_idx', 'audit trail remains indexed by tenant and time');
SELECT results_eq(
  $$SELECT p.prosecdef FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'ui_portal_client_audit_v1'$$,
  ARRAY[true], 'client audit list is security definer');

-- A matching metadata client alone must never cross the organization boundary.
CREATE TEMP TABLE audit_fx AS SELECT gen_random_uuid() AS org_id, gen_random_uuid() AS client_id,
  gen_random_uuid() AS person_id, gen_random_uuid() AS other_client, gen_random_uuid() AS other_org;
INSERT INTO public.organizations (id, name, slug)
  SELECT org_id, 'Audit fixture', 'audit-' || org_id FROM audit_fx;
INSERT INTO public.clients (id, organization_id, name, slug, status)
  SELECT client_id, org_id, 'Audit fixture', 'audit-' || client_id, 'active' FROM audit_fx;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  SELECT person_id, org_id, person_id || '@example.test', 'Audit fixture', 'client_admin', 'active', 'client', client_id
  FROM audit_fx;
INSERT INTO public.audit_events (organization_id, category, action, outcome, actor_type, resource_type, metadata)
  SELECT v.org_id, 'fixture', v.action, 'success', 'user', 'client', jsonb_build_object('client_id', v.client_id)
  FROM audit_fx f, LATERAL (VALUES (f.org_id, f.client_id, 'fixture.visible'),
    (f.org_id, f.other_client, 'fixture.sibling'), (f.other_org, f.client_id, 'fixture.foreign')) v(org_id, client_id, action);
SELECT set_config('request.jwt.claim.role', 'authenticated', true),
  set_config('request.jwt.claim.sub', person_id::text, true),
  set_config('request.jwt.claims', jsonb_build_object('sub', person_id, 'role', 'authenticated')::text, true) FROM audit_fx;
SELECT results_eq(
  $$SELECT event->>'action' FROM public.portal_client_audit_page_v1(
    (SELECT client_id FROM audit_fx), '{"category":"fixture"}', 10)$$,
  ARRAY['fixture.visible'], 'only the matching tenant and client are visible');
SELECT ok(NOT has_function_privilege('authenticated',
  'public.portal_client_audit_page_v1(uuid,jsonb,integer,timestamptz,uuid)', 'EXECUTE'),
  'callers cannot select a client directly');
SELECT ok(NOT has_function_privilege('anon', 'api.ui_export_portal_client_audit_v1(jsonb)', 'EXECUTE'),
  'anonymous callers cannot export client audit events');

-- The same timestamp forces paging to use the UUID tie-breaker.
INSERT INTO public.audit_events (organization_id, category, action, outcome, actor_type, resource_type, metadata)
  SELECT org_id, 'bulk', 'bulk.visible', 'success', 'user', 'client', jsonb_build_object('client_id', client_id)
  FROM audit_fx CROSS JOIN generate_series(1, 10001);
WITH first_page AS (SELECT api.ui_portal_client_audit_v1('{"category":"bulk"}', 100) AS page),
  second_page AS (SELECT api.ui_portal_client_audit_v1('{"category":"bulk"}', 100, page->'next_cursor') AS page FROM first_page)
SELECT is((SELECT count(DISTINCT item->>'id') FROM (SELECT page FROM first_page UNION ALL SELECT page FROM second_page) pages,
  jsonb_array_elements(page->'rows') item), 200::bigint, 'two pages have no missing or repeated rows');
SELECT is(api.ui_export_portal_client_audit_v1('{"category":"bulk"}'),
  '{"truncated":true,"rows":[]}'::jsonb, 'an oversized export returns no partial data');
SELECT is(api.ui_export_portal_client_audit_v1('{"category":"fixture"}') #>> '{rows,0,action}',
  'fixture.visible', 'narrowing filters returns the matching row');
SELECT results_eq(
  $$SELECT metadata->>'rows' FROM public.audit_events WHERE organization_id = (SELECT org_id FROM audit_fx)
    AND action = 'audit.client_exported' AND outcome = 'success'$$,
  ARRAY['1'], 'only the completed export records success');

SELECT * FROM finish();
ROLLBACK;
