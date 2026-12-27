-- Saved list views: a person's own views, sharing inside the same reach, limits and defaults.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();

SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO public.organizations (id, name, slug) VALUES
  ('5a170600-0a00-4000-8000-000000000001', 'Fixture A saved-views', 'saved-views-a'),
  ('5a170600-0a00-4000-8000-000000000002', 'Fixture B saved-views', 'saved-views-b');
INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
  ('5a170600-0a00-4000-8000-000000000011', '5a170600-0a00-4000-8000-000000000001', 'Client one', 'saved-views-c1', 'active'),
  ('5a170600-0a00-4000-8000-000000000012', '5a170600-0a00-4000-8000-000000000001', 'Client two', 'saved-views-c2', 'active'),
  ('5a170600-0a00-4000-8000-000000000013', '5a170600-0a00-4000-8000-000000000002', 'Client other', 'saved-views-c3', 'active');
INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type, access_scope_id, status) VALUES
  ('5a170600-0a00-4000-8000-0000000000a1', '5a170600-0a00-4000-8000-000000000001', 'saved-views-a1@example.test', 'Ops One', 'ops_admin', 'tenant', NULL, 'active'),
  ('5a170600-0a00-4000-8000-0000000000a2', '5a170600-0a00-4000-8000-000000000001', 'saved-views-a2@example.test', 'Ops Two', 'ops_admin', 'tenant', NULL, 'active'),
  ('5a170600-0a00-4000-8000-0000000000a3', '5a170600-0a00-4000-8000-000000000001', 'saved-views-a3@example.test', 'Finance Viewer', 'finance_viewer', 'tenant', NULL, 'active'),
  ('5a170600-0a00-4000-8000-0000000000c1', '5a170600-0a00-4000-8000-000000000001', 'saved-views-c1@example.test', 'Client Admin One', 'client_admin', 'client', '5a170600-0a00-4000-8000-000000000011', 'active'),
  ('5a170600-0a00-4000-8000-0000000000c2', '5a170600-0a00-4000-8000-000000000001', 'saved-views-c2@example.test', 'Client Admin Two', 'client_admin', 'client', '5a170600-0a00-4000-8000-000000000012', 'active'),
  ('5a170600-0a00-4000-8000-0000000000b1', '5a170600-0a00-4000-8000-000000000002', 'saved-views-b1@example.test', 'Other Ops', 'ops_admin', 'tenant', NULL, 'active');

-- Runs one statement as a signed-in person, or as anon, and gives back its JSON or the refusal.
CREATE FUNCTION pg_temp.ask(p_who text, p_sql text) RETURNS jsonb LANGUAGE plpgsql AS $f$
DECLARE v_result jsonb; v_id text := '5a170600-0a00-4000-8000-0000000000' || p_who;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', CASE WHEN p_who = 'anon' THEN '' ELSE v_id END, true);
  PERFORM set_config('request.jwt.claims', CASE WHEN p_who = 'anon' THEN '{"role":"anon"}'
    ELSE json_build_object('sub', v_id, 'role', 'authenticated')::text END, true);
  EXECUTE 'SET LOCAL ROLE ' || CASE WHEN p_who = 'anon' THEN 'anon' ELSE 'authenticated' END;
  BEGIN
    EXECUTE p_sql INTO v_result;
  EXCEPTION WHEN OTHERS THEN
    v_result := jsonb_build_object('error', SQLERRM, 'code', SQLSTATE);
  END;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  RETURN v_result;
END $f$;

CREATE FUNCTION pg_temp.save(p_who text, p_args jsonb) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT pg_temp.ask(p_who, format('SELECT api.ui_save_view_v1(%L::jsonb)', p_args));
$f$;
CREATE FUNCTION pg_temp.names(p_who text, p_list text DEFAULT 'console:shipments') RETURNS text LANGUAGE sql AS $f$
  SELECT string_agg(e->>'name', ',' ORDER BY e->>'name')
    FROM jsonb_array_elements(pg_temp.ask(p_who, format('SELECT api.ui_saved_views_v1(%L)', p_list))->'views') e;
$f$;
CREATE TEMP TABLE made (key text PRIMARY KEY, id uuid);

INSERT INTO made SELECT 'mine', (pg_temp.save('a1', '{"list_key":"console:shipments","name":" Late today ","config":{"sort":"eta"}}')->>'id')::uuid;
SELECT ok((SELECT id FROM made WHERE key = 'mine') IS NOT NULL, 'a person saves a view');
SELECT is(pg_temp.names('a1'), 'Late today', 'the owner reads it back with a clean name');
SELECT is(pg_temp.names('a1', 'console:drivers'), NULL, 'the view belongs to one list');
SELECT is(pg_temp.names('a2'), NULL, 'a colleague does not see a personal view');
SELECT is(pg_temp.save('a1', '{"list_key":"console:shipments","name":"late TODAY","config":{"sort":"other"}}')->>'error',
  'saved_view_name_taken', 'a second view cannot take the same name');
SELECT is((pg_temp.save('a1', '{"list_key":"console:shipments","name":"Late today","config":{"sort":"eta"}}')->>'id')::uuid,
  (SELECT id FROM made WHERE key = 'mine'), 'a repeated create returns the view it made the first time');
SELECT is(pg_temp.save('a1', jsonb_build_object('list_key', 'console:shipments', 'view_id', (SELECT id FROM made WHERE key='mine'), 'name', 'Late'))
  #>> '{config,sort}', 'eta', 'renaming keeps what the view holds');

-- Sharing
SELECT is(pg_temp.save('a3', '{"list_key":"console:shipments","name":"Mine","config":{},"shared":true}')->>'error',
  'saved_view_share_denied', 'sharing needs the capability');
SELECT is(pg_temp.ask('a3', $$SELECT api.ui_saved_views_v1('console:shipments')$$)->'can_share', 'false'::jsonb,
  'the list says who may share');
SELECT is(pg_temp.save('a1', jsonb_build_object('list_key','console:shipments','view_id',(SELECT id FROM made WHERE key='mine'),'shared',true))->'is_shared',
  'true'::jsonb, 'the owner shares a view');
SELECT is(pg_temp.names('a2'), 'Late', 'a colleague sees a shared view');
SELECT is(pg_temp.names('a3'), 'Late', 'a colleague without the capability can use a shared view');
SELECT is(pg_temp.names('c1'), NULL, 'a client account does not see a view the organization shared');
SELECT is(pg_temp.names('b1'), NULL, 'another organization does not see it');
SELECT is(pg_temp.ask('a2', $$SELECT api.ui_saved_views_v1('console:shipments')$$)#>>'{views,0,owner_name}', 'Ops One',
  'a shared view names who shared it');
SELECT is((SELECT count(*)::int FROM public.decision_log WHERE decision_category = 'ui_saved_view' AND decision_outcome = 'shared'), 1,
  'sharing is recorded');

-- Other people's views
SELECT is(pg_temp.save(who, jsonb_build_object('list_key','console:shipments','view_id',(SELECT id FROM made WHERE key='mine'),'name','Taken'))->>'error',
  wanted, format('%s cannot rename somebody else''s view', who))
FROM (VALUES ('a2','saved_view_not_owner'), ('a3','saved_view_share_denied'), ('c1','saved_view_not_found'), ('b1','saved_view_not_found')) v(who, wanted);
SELECT is(pg_temp.ask('a2', format('SELECT api.ui_delete_view_v1(%L)', (SELECT id FROM made WHERE key='mine')))->'deleted', 'false'::jsonb,
  'a colleague cannot delete it');

-- Default
SELECT is(pg_temp.ask('a2', format('SELECT api.ui_set_default_view_v1(%L,%L)', 'console:shipments', (SELECT id FROM made WHERE key='mine')))->>'ok', 'true',
  'a shared view can be a colleague''s default');
SELECT is((pg_temp.ask('a2', $$SELECT api.ui_saved_views_v1('console:shipments')$$)->>'default_view_id')::uuid, (SELECT id FROM made WHERE key='mine'),
  'the default is read back');
SELECT is(pg_temp.ask('a1', $$SELECT api.ui_saved_views_v1('console:shipments')$$)->>'default_view_id', NULL, 'a default is one person''s choice');
SELECT is(pg_temp.ask('b1', format('SELECT api.ui_set_default_view_v1(%L,%L)', 'console:shipments', (SELECT id FROM made WHERE key='mine')))->>'error',
  'saved_view_not_found', 'a view of another organization cannot be a default');
SELECT is(pg_temp.save('a2', jsonb_build_object('list_key','console:shipments','view_id',(SELECT id FROM made WHERE key='mine'),'shared',false))->'is_shared',
  'false'::jsonb, 'a holder of the capability can stop another person''s sharing');
SELECT is(pg_temp.names('a2'), NULL, 'then colleagues no longer see it');
SELECT is(pg_temp.names('a1'), 'Late', 'and the owner keeps it');
SELECT is(pg_temp.ask('a2', $$SELECT api.ui_saved_views_v1('console:shipments')$$)->>'default_view_id', NULL, 'a default that is gone is not named');

-- A view one client shares stays with that client.
UPDATE public.ui_saved_views SET is_shared = FALSE;
INSERT INTO public.ui_saved_views (organization_id, user_id, scope_type, scope_id, list_key, name, config, is_shared)
VALUES ('5a170600-0a00-4000-8000-000000000001', '5a170600-0a00-4000-8000-0000000000c1', 'client', '5a170600-0a00-4000-8000-000000000011',
  'portal:shipments', 'Client view', '{}', TRUE);
SELECT is(pg_temp.names('c1', 'portal:shipments'), 'Client view', 'a client account reads its own shared view');
SELECT is(pg_temp.names('c2', 'portal:shipments'), NULL, 'another client of the organization does not');
SELECT is(pg_temp.names('a1', 'portal:shipments'), NULL, 'nor does an organization account');
SELECT is(pg_temp.save('c1', '{"list_key":"portal:shipments","name":"More","config":{},"shared":true}')->>'error', 'saved_view_share_denied',
  'a client admin has no sharing capability');

-- Limits
SELECT is(pg_temp.save('a1', jsonb_build_object('list_key','console:shipments','name','Big','config',jsonb_build_object('x', repeat('a', 17000))))->>'error',
  'saved_view_too_large', 'a view has a size limit');
SELECT is(pg_temp.save('a1', jsonb_build_object('list_key','console:shipments','name', repeat('n', 81),'config','{}'::jsonb))->>'error',
  'saved_view_name_invalid', 'a name has a length limit');
SELECT is(pg_temp.save('a1', '{"list_key":"Console Shipments","name":"x","config":{}}')->>'error', 'saved_view_list_invalid', 'the list key is checked');
SELECT is(pg_temp.save('a1', '{"list_key":"console:shipments","name":"x","config":[]}')->>'error', 'saved_view_config_invalid', 'a view is an object');
INSERT INTO public.ui_saved_views (organization_id, user_id, scope_type, scope_id, list_key, name, config)
SELECT '5a170600-0a00-4000-8000-000000000001', '5a170600-0a00-4000-8000-0000000000a1', 'tenant', NULL, 'console:drivers', 'v' || n, '{}' FROM generate_series(1, 30) n;
SELECT is(pg_temp.save('a1', '{"list_key":"console:drivers","name":"one more","config":{}}')->>'error', 'saved_view_limit', 'a list has a count limit');

-- Views published through the ui_table_views setting are returned beside the saved ones.
SELECT public.upsert_settings_value_v1('ui_table_views', 'tenant', '5a170600-0a00-4000-8000-000000000001',
  '{"version":1,"resources":{"shipments":{"default_view_id":"team","views":{"team":{"label":"Team view"}}}}}', 'pgtap', 1, 'fixture');
SELECT is(pg_temp.ask('a1', $$SELECT api.ui_saved_views_v1('console:shipments')$$)#>>'{settings_views,team,label}', 'Team view', 'settings views are merged in');
SELECT is(pg_temp.ask('a3', $$SELECT api.ui_saved_views_v1('console:shipments')$$)->'settings_views', '{}'::jsonb, 'they still need settings.read');
SELECT is(pg_temp.ask('b1', $$SELECT api.ui_saved_views_v1('console:shipments')$$)->'settings_views', '{}'::jsonb, 'another organization does not get them');

-- Delete, and the closed doors
SELECT is(pg_temp.ask('a1', format('SELECT api.ui_delete_view_v1(%L)', (SELECT id FROM made WHERE key='mine')))->'deleted', 'true'::jsonb, 'the owner deletes a view');
SELECT is(pg_temp.ask('a1', format('SELECT api.ui_delete_view_v1(%L)', (SELECT id FROM made WHERE key='mine')))->'deleted', 'false'::jsonb, 'deleting again changes nothing');
SELECT is(pg_temp.ask('anon', call)->>'code', '42501', 'anon is refused: ' || call) FROM (VALUES
  ($$SELECT api.ui_saved_views_v1('console:shipments')$$), ($$SELECT api.ui_save_view_v1('{}')$$),
  ($$SELECT api.ui_delete_view_v1(gen_random_uuid())$$), ($$SELECT api.ui_set_default_view_v1('x', NULL)$$)) v(call);
SELECT is(has_table_privilege(r, t, 'SELECT,INSERT,UPDATE,DELETE'), FALSE, format('%s has no direct access to %s', r, t))
FROM unnest(ARRAY['anon','authenticated','service_role']) r, unnest(ARRAY['public.ui_saved_views','public.ui_saved_view_defaults']) t;

SELECT * FROM finish();
ROLLBACK;
