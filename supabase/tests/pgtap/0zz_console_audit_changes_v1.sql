BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
SELECT no_plan();

SELECT ok(has_function_privilege('authenticated', f, 'EXECUTE')
          AND NOT has_function_privilege('anon', f, 'EXECUTE')
          AND NOT has_function_privilege('service_role', f, 'EXECUTE'), f || ' requires a signed-in user')
FROM unnest(ARRAY['api.ui_list_audit_changes_v1(jsonb,integer,integer,jsonb)',
  'api.ui_audit_change_metrics_v1(jsonb,text[])', 'api.ui_get_audit_change_v1(uuid)',
  'public.audit_change_reader_org_v1()']) f;
SELECT ok(has_function_privilege('ui_rpc_executor', 'public.audit_change_reader_org_v1()', 'EXECUTE')
          AND NOT has_function_privilege('authenticated', 'public.audit_reader_org_v1(uuid)', 'EXECUTE'),
          'the executor can check its caller without exposing the internal reader');

CREATE TEMP TABLE fx AS SELECT
  gen_random_uuid() org, gen_random_uuid() other_org, gen_random_uuid() client, gen_random_uuid() sender,
  gen_random_uuid() admin_id, gen_random_uuid() viewer, gen_random_uuid() client_user, gen_random_uuid() sender_user,
  gen_random_uuid() staff, gen_random_uuid() visitor, gen_random_uuid() unknown_user,
  gen_random_uuid() foreign_id, gen_random_uuid() newest, gen_random_uuid() older,
  '{"type":"group","id":"root","op":"and","rules":[
     {"type":"rule","id":"table","key":"table_name","op":"eq","value":"pgt_audit_changes"},
     {"type":"group","id":"changes","op":"or","rules":[
       {"type":"rule","id":"created","key":"op","op":"eq","value":"INSERT"},
       {"type":"rule","id":"edited","key":"op","op":"eq","value":"UPDATE"}]}]}'::jsonb filters;
GRANT SELECT ON fx TO authenticated;
INSERT INTO public.organizations (id, name, slug)
SELECT id, 'Audit fixture', 'audit-' || id FROM fx, unnest(ARRAY[org, other_org]) id;
INSERT INTO public.clients (id, organization_id, name, slug, status)
SELECT client, org, 'Audit client', 'audit-' || client, 'active' FROM fx;
INSERT INTO public.senders (id, client_id, name, status)
SELECT sender, client, 'Audit sender', 'active' FROM fx;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
SELECT u.id, u.org_id, u.id || '@example.test', 'Audit actor', u.kind, 'active', u.scope, u.scope_id
FROM fx, LATERAL (VALUES
  (admin_id, org, 'ops_admin', 'tenant', NULL::uuid),
  (viewer, org, 'driver', 'tenant', NULL),
  (client_user, org, 'client_admin', 'client', client),
  (sender_user, org, 'sender_user', 'sender', sender),
  (staff, other_org, 'super_admin', 'platform', NULL),
  (visitor, other_org, 'super_admin', 'platform', NULL)
) u(id, org_id, kind, scope, scope_id);
-- Give both customer accounts the same operator capabilities as the tenant.
-- Their narrower scopes must still prevent access to every raw snapshot.
SELECT ok(settings_id IS NOT NULL, 'assign the operator role to the customer fixtures')
FROM fx, public.upsert_settings_value_v1('access_control_policy', 'tenant', org,
  jsonb_build_object('assignments', jsonb_build_object('user_id', jsonb_build_object(
    client_user, jsonb_build_array('ops_admin'), sender_user, jsonb_build_array('ops_admin')))),
  1, 'Audit scope test');
INSERT INTO public.tenant_support_sessions (organization_id, staff_user_id, reason, expires_at)
SELECT org, visitor, 'Synthetic access check', now() + interval '15 minutes' FROM fx;

-- More recent non-matches exercise both the outer AND and the nested OR.
INSERT INTO public.audit_table_changes (id, organization_id, schema_name, table_name, op, created_at)
SELECT c.id, c.org_id, 'public', c.name, c.op, statement_timestamp() + c.position * interval '1 microsecond'
FROM fx, LATERAL (VALUES
  (older, org, 'pgt_audit_changes', 'INSERT', 0),
  (newest, org, 'pgt_audit_changes', 'UPDATE', 1),
  (gen_random_uuid(), org, 'pgt_audit_changes', 'DELETE', 2),
  (gen_random_uuid(), org, 'pgt_unrelated', 'UPDATE', 3),
  (foreign_id, other_org, 'pgt_audit_changes', 'INSERT', 4)
) c(id, org_id, name, op, position);

CREATE FUNCTION pg_temp.act(p_id uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', p_id::text, true),
         set_config('request.jwt.claim.role', 'authenticated', true),
         set_config('request.jwt.claims', jsonb_build_object('sub', p_id, 'role', 'authenticated', 'aal', 'aal2')::text, true)
$$;

CREATE FUNCTION pg_temp.check_denials() RETURNS SETOF text LANGUAGE plpgsql AS $checks$
DECLARE
  actor record;
BEGIN
  FOR actor IN SELECT a.* FROM fx, LATERAL (VALUES
    (unknown_user, 'unresolved organization'), (viewer, 'missing capability'),
    (client_user, 'client'), (sender_user, 'sender'), (visitor, 'narrowed support')
  ) a(id, reason) LOOP
    PERFORM pg_temp.act(actor.id);
    IF actor.reason IN ('client', 'sender') THEN
      RETURN NEXT ok(public.user_has_resource_capability_v1('audit_table_changes', 'read'),
                     actor.reason || ' holds the mapped read capability');
    ELSIF actor.reason = 'narrowed support' THEN
      RETURN NEXT is(public.current_user_scope_type(), 'tenant', 'visiting staff have an effective tenant scope');
    END IF;
    RETURN NEXT throws_ok('SELECT api.ui_list_audit_changes_v1()', '42501', NULL, 'list denies ' || actor.reason);
    RETURN NEXT throws_ok('SELECT api.ui_audit_change_metrics_v1()', '42501', NULL, 'metrics deny ' || actor.reason);
    RETURN NEXT throws_ok('SELECT api.ui_get_audit_change_v1(newest) FROM fx', '42501', NULL, 'detail denies ' || actor.reason);
  END LOOP;
END;
$checks$;

CREATE TEMP TABLE page_one (page jsonb);
CREATE TEMP TABLE page_two (page jsonb);
GRANT SELECT, INSERT ON page_one, page_two TO authenticated;
SET LOCAL ROLE authenticated;
SELECT pg_temp.act(admin_id) FROM fx;
SELECT is(public.audit_change_reader_org_v1(), org, 'the reader resolves its tenant') FROM fx;
INSERT INTO page_one
SELECT api.ui_list_audit_changes_v1(filters, 1, 0, '{"key":"created_at","direction":"desc"}') AS page FROM fx;
SELECT is(page#>>'{items,0,id}', newest::text, 'page one contains the newest matching row') FROM page_one, fx;
SELECT ok((page->>'has_more')::boolean AND page#>>'{next_cursor,id}' = newest::text,
          'continuation comes from the last visible item') FROM page_one, fx;
INSERT INTO page_two
SELECT api.ui_list_audit_changes_v1(filters, 1, 99,
  jsonb_build_object('key','created_at','direction','desc','cursor',page->'next_cursor')) AS page FROM page_one, fx;
SELECT is(page#>>'{items,0,id}', older::text, 'the actual cursor supersedes the offset and preserves filters') FROM page_two, fx;
SELECT is(page->>'total_strategy', 'cursor', 'the second page uses keyset pagination') FROM page_two;
SELECT is(page->>'has_more', 'false', 'the second page ends the feed') FROM page_two;
SELECT is(api.ui_audit_change_metrics_v1(filters)->>'total', '2', 'metrics use the same nested filters and tenant') FROM fx;
SELECT is(api.ui_get_audit_change_v1(newest)->>'id', newest::text, 'detail reads an authorized raw change') FROM fx;
SELECT is(api.ui_get_audit_change_v1(foreign_id), NULL::jsonb, 'foreign detail is invisible') FROM fx;
SELECT throws_ok($$SELECT api.ui_list_audit_changes_v1('[]')$$, '22023', NULL, 'an invalid list filter cannot broaden the query');
SELECT throws_ok($$SELECT api.ui_audit_change_metrics_v1('[]')$$, '22023', NULL, 'metrics reject a non-object filter');

SELECT pg_temp.act(staff) FROM fx;
SELECT is(api.ui_list_audit_changes_v1(filters)->'items'->0->>'id', foreign_id::text,
          'platform staff resolve their own organization') FROM fx;
SELECT is(api.ui_resource_metrics_v1('audit_table_changes', filters)->>'total', '1',
          'the permissive executor policy cannot widen generic metrics') FROM fx;
SELECT is(api.ui_get_resource_v1('audit_table_changes', newest), NULL::jsonb,
          'generic detail cannot bypass the organization boundary') FROM fx;
SELECT is(jsonb_array_length(api.ui_list_resource_v1('audit_table_changes', filters)->'items'), 1,
          'generic list cannot bypass the organization boundary') FROM fx;

SELECT * FROM pg_temp.check_denials();
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
