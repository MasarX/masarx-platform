BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();

SELECT has_index(
  'public', 'organizations', 'organizations_tenant_directory_name_idx',
  'tenant directory has a stable lower-name/id ordering index');
SELECT has_index(
  'public', 'organizations', 'organizations_tenant_directory_search_idx',
  'tenant directory search has a trigram index');
SELECT has_index(
  'public', 'organization_lifecycle', 'organization_lifecycle_tenant_directory_status_idx',
  'tenant lifecycle status filtering is indexed');
SELECT has_function(
  'public', 'ui_platform_tenants_v1', ARRAY['text', 'text', 'text', 'jsonb', 'integer', 'text'],
  'tenant directory exposes the bounded search/filter/cursor contract');
SELECT has_function(
  'api', 'ui_platform_tenants_v1', ARRAY['text', 'text', 'text', 'jsonb', 'integer', 'text'],
  'tenant directory API wrapper exposes the same contract');
SELECT ok(
  pg_get_functiondef('public.ui_platform_tenants_v1(text,text,text,jsonb,integer,text)'::regprocedure)
    LIKE '%next_cursor%' AND pg_get_functiondef('public.ui_platform_tenants_v1(text,text,text,jsonb,integer,text)'::regprocedure)
    LIKE '%ORDER BY m.sort_name, m.id%',
  'tenant directory returns a cursor and stable ordering');
SELECT ok(
  has_function_privilege('authenticated', 'api.ui_platform_tenants_v1(text,text,text,jsonb,integer,text)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'api.ui_platform_tenants_v1(text,text,text,jsonb,integer,text)', 'EXECUTE'),
  'tenant directory API is authenticated-only');

CREATE FUNCTION pg_temp.test_directory() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  staff uuid := gen_random_uuid();
  home uuid := gen_random_uuid();
  a uuid := gen_random_uuid();
  b uuid := gen_random_uuid();
  client uuid := gen_random_uuid();
  term text := 'directory-' || gen_random_uuid();
  first_page jsonb;
  last_page jsonb;
  filtered jsonb;
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug, billing_status) VALUES
    (home, 'Staff home', 'home-' || home, 'active'),
    (a, upper(term), 'first-' || a, 'active'),
    (b, term, 'second-' || b, 'suspended');
  PERFORM set_config('app.organization_onboarding_source', '', true);
  INSERT INTO public.organization_lifecycle (organization_id, status, reason) VALUES (b, 'suspended', 'Test');
  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (client, a, 'Directory client', 'dir-' || client, 'active');
  -- A previous-month shipment with no current volume needs attention.
  SET LOCAL session_replication_role = replica;
  INSERT INTO public.shipments (organization_id, client_id, service_type, tracking_number, status, created_at)
  VALUES (a, client, 'standard', 'DIR-' || client, 'delivered', now() - interval '40 days');
  SET LOCAL session_replication_role = origin;
  INSERT INTO auth.users (id, email) VALUES (staff, staff || '@example.test');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  VALUES (staff, home, staff || '@example.test', 'Staff', 'ops_admin', 'active', 'platform')
  ON CONFLICT (id) DO UPDATE SET organization_id = EXCLUDED.organization_id, user_type = EXCLUDED.user_type,
    status = EXCLUDED.status, access_scope_type = EXCLUDED.access_scope_type;

  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '{}', true);
  RETURN NEXT throws_like('SELECT api.ui_platform_tenants_v1(NULL::text)', 'platform_staff_required%',
    'the paged RPC also requires authorized staff');
  PERFORM set_config('request.jwt.claim.sub', staff::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims',
    jsonb_build_object('sub', staff, 'role', 'authenticated', 'aal', 'aal2')::text, true);

  first_page := api.ui_platform_tenants_v1(term, p_limit => 1, p_group => 'total');
  RETURN NEXT is(jsonb_array_length(first_page->'tenants'), 1, 'only the requested page is returned');
  RETURN NEXT is(first_page#>>'{tenants,0,id}', least(a,b)::text, 'case-folded name ties use UUID order');
  RETURN NEXT is(first_page->'counts', '{"total":2,"active":1,"stopped":1,"attention":1}'::jsonb,
    'the summary covers both pages and excludes the unrelated home tenant');
  RETURN NEXT ok((first_page->>'has_more')::boolean, 'a continuation is available');
  last_page := api.ui_platform_tenants_v1(term, p_limit => 1, p_cursor => first_page->'next_cursor', p_group => 'total');
  RETURN NEXT is(last_page#>>'{tenants,0,id}', greatest(a,b)::text, 'continuation returns the other name tie');
  RETURN NEXT ok(last_page->'next_cursor' = 'null'::jsonb AND NOT (last_page->>'has_more')::boolean
    AND last_page->'counts' = 'null'::jsonb, 'the last page has no continuation or repeated summary');

  filtered := api.ui_platform_tenants_v1(term, p_group => 'stopped');
  RETURN NEXT is(filtered->'counts', first_page->'counts', 'group selection preserves full search counts');
  RETURN NEXT is(filtered->'tenants', jsonb_build_array(api.ui_platform_tenant_detail_v1(b)->'tenant'),
    'the stopped group preserves the entire authorized tenant row');
  filtered := api.ui_platform_tenants_v1('first-' || a, p_status => 'active');
  RETURN NEXT is(filtered#>>'{tenants,0,id}', a::text, 'slug search includes implicit active tenants');
  RETURN NEXT is(api.ui_platform_tenants_v1(term, 'suspended', 'active')->'tenants', '[]'::jsonb,
    'billing and lifecycle filters intersect');
  RETURN NEXT is(api.ui_platform_tenants_v1(term, 'suspended')->'tenants',
    jsonb_build_array(api.ui_platform_tenant_detail_v1(b)->'tenant'), 'status filters before paging');
  filtered := api.ui_platform_tenants_v1(term, p_group => 'attention');
  RETURN NEXT is(filtered->'tenants', jsonb_build_array(api.ui_platform_tenant_detail_v1(a)->'tenant'),
    'attention includes the tenant with lapsed volume and excludes the blocked tenant');
  RETURN NEXT is(filtered#>>'{tenants,0,health}', 'attention', 'the page agrees with the attention count');
  RETURN NEXT throws_like($$SELECT api.ui_platform_tenants_v1(NULL::text, p_cursor => '{}'::jsonb)$$,
    '%cursor must contain%', 'a malformed cursor cannot silently restart the list');
END;
$test$;

SELECT * FROM pg_temp.test_directory();
SELECT * FROM finish();
ROLLBACK;
