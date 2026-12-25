-- Releases: platform staff write them, every organization reads the changes that are on for it.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT plan(27);

CREATE FUNCTION pg_temp.act_as(p_name text) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', current_setting('t.' || p_name), true),
         set_config('request.jwt.claims', jsonb_build_object('sub', current_setting('t.' || p_name), 'role', 'authenticated')::text, true);
$$;
CREATE FUNCTION pg_temp.titles() RETURNS text LANGUAGE sql AS $$
  SELECT COALESCE(string_agg(c->>'title', ',' ORDER BY c->>'title'), '')
    FROM jsonb_array_elements(api.list_releases_v1('{"limit":200}')->'releases') r, jsonb_array_elements(r->'changes') c
   WHERE r->>'version' LIKE 'pgtap-%';
$$;
DO $$ BEGIN EXECUTE format('GRANT USAGE ON SCHEMA %I TO authenticated', pg_my_temp_schema()::regnamespace::text); END $$;

DO $$
DECLARE
  v_org_a uuid := gen_random_uuid(); v_org_b uuid := gen_random_uuid(); v_client uuid := gen_random_uuid();
  v_a uuid := gen_random_uuid(); v_b uuid := gen_random_uuid(); v_c uuid := gen_random_uuid();
  v_staff uuid := gen_random_uuid(); v_gone uuid := gen_random_uuid();
BEGIN
  INSERT INTO public.organizations (id, name, slug, billing_status) VALUES
    (v_org_a, 'Release Tenant A', 'rel-a-' || v_org_a, 'active'), (v_org_b, 'Release Tenant B', 'rel-b-' || v_org_b, 'active');
  INSERT INTO public.clients (id, organization_id, name, slug) VALUES (v_client, v_org_a, 'Release Client', 'rel-client-' || v_client);
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id) VALUES
    (v_a, v_org_a, v_a || '@example.test', 'A Operator', 'ops_admin', 'active', 'tenant', NULL),
    (v_b, v_org_b, v_b || '@example.test', 'B Operator', 'ops_admin', 'active', 'tenant', NULL),
    (v_c, v_org_a, v_c || '@example.test', 'A Client', 'client_admin', 'active', 'client', v_client),
    (v_staff, v_org_a, v_staff || '@example.test', 'Platform Staff', 'super_admin', 'active', 'platform', NULL),
    (v_gone, v_org_a, v_gone || '@example.test', 'Suspended', 'ops_admin', 'suspended', 'tenant', NULL);
  INSERT INTO public.feature_flags (name, scope_type, enabled, rollout_percentage, conditions)
  VALUES ('t_release_pilot', 'global', true, 0, jsonb_build_object('scopes', jsonb_build_array(
    jsonb_build_object('scope_type', 'tenant', 'scope_id', v_org_a, 'enabled', true, 'rollout_pct', 100))));
  PERFORM set_config('t.a', v_a::text, true), set_config('t.b', v_b::text, true), set_config('t.c', v_c::text, true),
          set_config('t.staff', v_staff::text, true), set_config('t.gone', v_gone::text, true);
END $$;

SELECT ok(NOT has_table_privilege('authenticated', 'public.platform_releases', 'SELECT')
  AND NOT has_table_privilege('anon', 'public.platform_releases', 'SELECT'), 'browsers have no direct table access');
SELECT ok(NOT has_function_privilege('anon', 'api.list_releases_v1(jsonb)', 'EXECUTE'), 'signed-out visitors cannot list releases');

SELECT pg_temp.act_as('a');
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT api.save_release_v1('{"version":"pgtap-1"}')$$, '42501', NULL, 'a tenant admin cannot write releases');
SELECT throws_ok($$SELECT api.set_release_status_v1('{"status":"published"}')$$, '42501', NULL, 'or publish them');
SELECT throws_ok($$SELECT api.list_releases_v1('{"manage":true}')$$, '42501', NULL, 'or list drafts');
RESET ROLE;

SELECT pg_temp.act_as('staff');
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT api.save_release_v1('{"version":"no spaces allowed"}')$$, '22023', NULL, 'a version has no spaces');
SELECT throws_ok($$SELECT api.save_release_v1('{"version":"pgtap-1","changes":[{"kind":"magic","area":"console"}]}')$$,
  '22023', NULL, 'an unknown kind is refused');
SELECT throws_ok($$SELECT api.save_release_v1('{"version":"pgtap-1","changes":[{"kind":"new","area":"console","flag_key":"t_nope"}]}')$$,
  '22023', NULL, 'an unknown flag is refused');
SELECT set_config('t.release', api.save_release_v1('{"version":"pgtap-1","title":"First"}')->>'release_id', true);
SELECT throws_ok($$SELECT api.set_release_status_v1(jsonb_build_object('release_id', current_setting('t.release'), 'status', 'published'))$$,
  '22023', NULL, 'an unfinished release cannot be published');
SELECT throws_ok($$SELECT api.save_release_v1('{"version":"PGTAP-1"}')$$, '23505', NULL, 'a version is used once');
SELECT throws_ok($$SELECT api.save_release_v1(jsonb_build_object('release_id', current_setting('t.release'), 'version', 'pgtap-1',
  'expected_updated_at', '2020-01-01T00:00:00Z'))$$, '40001', NULL, 'a stale edit is refused');

SELECT set_config('t.updated', r->>'updated_at', true)
  FROM jsonb_array_elements(api.list_releases_v1('{"manage":true,"limit":200}')->'releases') r WHERE r->>'version' = 'pgtap-1';
SELECT lives_ok($$SELECT api.save_release_v1(jsonb_build_object('release_id', current_setting('t.release'), 'version', 'pgtap-1',
  'expected_updated_at', current_setting('t.updated'), 'title', 'First', 'title_ar', 'الأول', 'changes', '[
    {"kind":"new","area":"console","title":"everyone","title_ar":"الكل"},
    {"kind":"new","area":"portal","title":"pilot","title_ar":"تجربة","flag_key":"t_release_pilot"}]'::jsonb))$$,
  'both languages are saved');
RESET ROLE;

SELECT pg_temp.act_as('a');
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.titles(), '', 'a draft stays private');
RESET ROLE;

SELECT pg_temp.act_as('staff');
SET LOCAL ROLE authenticated;
SELECT lives_ok($$SELECT api.set_release_status_v1(jsonb_build_object('release_id', current_setting('t.release'), 'status', 'published'))$$, 'it is published');
SELECT throws_ok($$SELECT api.set_release_status_v1(jsonb_build_object('release_id', current_setting('t.release'), 'status', 'gone'))$$,
  NULL, NULL, 'an unknown status is refused');
RESET ROLE;

SELECT pg_temp.act_as('a');
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.titles(), 'everyone,pilot', 'the pilot tenant reads both changes');
SELECT ok(NOT api.list_releases_v1()::text LIKE '%flag_key%', 'flag names never reach readers');
SELECT is(api.list_releases_v1()->'seen_at', 'null'::jsonb, 'nothing is seen yet');
SELECT lives_ok($$SELECT api.mark_releases_seen_v1()$$, 'opening the page is remembered');
SELECT isnt(api.list_releases_v1()->'seen_at', 'null'::jsonb, 'and read back');
RESET ROLE;

SELECT pg_temp.act_as('b');
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.titles(), 'everyone', 'another tenant does not hear about the pilot');
SELECT is(api.list_releases_v1()->'seen_at', 'null'::jsonb, 'seen marks are personal');
RESET ROLE;

SELECT pg_temp.act_as('c');
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.titles(), 'pilot', 'a client reads only the areas clients use');
RESET ROLE;

SELECT pg_temp.act_as('gone');
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT api.list_releases_v1()$$, '42501', NULL, 'a suspended user is refused');
SELECT throws_ok($$SELECT api.mark_releases_seen_v1()$$, '42501', NULL, 'and leaves no mark');
RESET ROLE;

SELECT pg_temp.act_as('staff');
SET LOCAL ROLE authenticated;
SELECT lives_ok($$SELECT api.set_release_status_v1(jsonb_build_object('release_id', current_setting('t.release'), 'status', 'archived'))$$, 'it is archived');
RESET ROLE;
SELECT pg_temp.act_as('a');
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.titles(), '', 'an archived release disappears for readers');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
