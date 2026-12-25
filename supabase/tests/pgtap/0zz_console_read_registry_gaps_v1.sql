-- Who can read the lists added by 20261225110000_console_read_registry_gaps_v1.sql.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

SELECT ok(NOT has_table_privilege('authenticated', 'public.feature_flags', 'SELECT')
  AND NOT has_table_privilege('authenticated', 'public.v_feature_flag_summary', 'SELECT')
  AND NOT has_table_privilege('anon', 'public.v_feature_flag_summary', 'SELECT'),
  'browser roles still cannot read feature flags directly');
SELECT ok(NOT has_table_privilege('ui_rpc_executor', 'public.feature_flags', 'INSERT,UPDATE,DELETE')
  AND NOT has_table_privilege('ui_rpc_executor', 'public.settings_versions', 'SELECT'),
  'the shared read function cannot write flags or read raw settings values');
SELECT ok(NOT EXISTS (
  SELECT 1 FROM jsonb_array_elements(public.ui_rpc_registry_v1(public.get_root_scope_type_key_v1(), NULL)->'resources') r
  WHERE r->>'key' = 'settings_versions'), 'raw settings values are not a console list');

CREATE FUNCTION pg_temp.test_console_reads()
RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  v_org uuid := gen_random_uuid();
  v_other uuid := gen_random_uuid();
  v_client uuid := gen_random_uuid();
  v_user uuid := gen_random_uuid();
  v_mine uuid;
  v_profile uuid := gen_random_uuid();
  v_other_profile uuid := gen_random_uuid();
  v_request uuid := gen_random_uuid();
  v_other_request uuid := gen_random_uuid();
  v_private_request uuid := gen_random_uuid();
  v_type text;
  v_kind text;
  v_marketplace constant text[] := ARRAY['marketplace_request_items','marketplace_request_kinds','marketplace_events',
    'marketplace_reputation_events','marketplace_participant_profiles','marketplace_participant_memberships',
    'marketplace_participant_capabilities'];
  v_key text;
  v_role text;
BEGIN
  INSERT INTO public.organizations(id, name, slug)
    VALUES (v_org, 'Console reads', 'console-reads-' || v_org), (v_other, 'Console reads other', 'console-reads-' || v_other);
  INSERT INTO public.clients(id, organization_id, name, slug, status)
    VALUES (v_client, v_org, 'Console reads', 'console-reads-' || v_client, 'active');
  INSERT INTO public.users(id, organization_id, email, full_name, user_type, status, access_scope_type)
    VALUES (v_user, v_org, v_user || '@example.test', 'Console reads', 'ops_admin', 'active', 'tenant');
  INSERT INTO public.feature_flags(name, scope_type, scope_id, enabled, conditions) VALUES
    ('console_reads_mine', 'tenant', v_org, true, '{}'),
    ('console_reads_other', 'tenant', v_other, true, '{}'),
    ('console_reads_global', 'global', NULL, true, '{}');
  SELECT id INTO STRICT v_mine FROM public.feature_flags WHERE name = 'console_reads_mine';
  SELECT kind_key, participant_type_supply_key INTO STRICT v_kind, v_type
    FROM public.marketplace_request_kinds ORDER BY kind_key LIMIT 1;
  INSERT INTO public.marketplace_participant_profiles(id, organization_id, participant_type_key, status, display_name) VALUES
    (v_profile, v_org, v_type, 'approved', 'Mine'), (v_other_profile, v_other, v_type, 'pending', 'Other');
  INSERT INTO public.marketplace_participant_capabilities(participant_profile_id, capability_key) VALUES
    (v_profile, 'console.reads.mine'), (v_other_profile, 'console.reads.other');
  INSERT INTO public.marketplace_requests(id, requester_organization_id, request_kind_key, title, status) VALUES
    (v_request, v_org, v_kind, 'Mine', 'draft'), (v_other_request, v_other, v_kind, 'Other', 'draft');
  INSERT INTO public.marketplace_requests(id, requester_organization_id, request_kind_key, title, status, release_state)
    VALUES (v_private_request, v_other, v_kind, 'Private', 'published', 'private_pool');
  INSERT INTO public.marketplace_request_items(request_id, item_key) VALUES
    (v_request, 'mine'), (v_other_request, 'other'), (v_private_request, 'private');
  INSERT INTO public.marketplace_events(organization_id, resource_type, resource_id, event_type) VALUES
    (v_org, 'marketplace_request', v_request, 'mine'), (v_other, 'marketplace_request', v_private_request, 'other');
  SET CONSTRAINTS ALL IMMEDIATE;

  PERFORM set_config('request.jwt.claim.sub', v_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_user, 'role', 'authenticated')::text, true);

  SET LOCAL ROLE authenticated;
  RETURN NEXT is((SELECT jsonb_agg(i->>'key') FROM jsonb_array_elements(
      public.ui_list_resource_v1('feature_flag_summary')->'items') i), '["console_reads_mine"]'::jsonb,
    'an operator admin sees only the flags of their own tenant');
  RETURN NEXT is(public.ui_get_resource_v1('feature_flag_summary', v_mine)->>'id', v_mine::text, 'and can open one');
  RETURN NEXT lives_ok($q$SELECT public.ui_list_resource_v1('settings_resolution_directory')$q$,
    'an operator admin reads the settings resolution counters');
  RETURN NEXT is((SELECT jsonb_agg(i->>'item_key') FROM jsonb_array_elements(
      public.ui_list_resource_v1('marketplace_request_items')->'items') i), '["mine"]'::jsonb,
    'items of another tenant''s draft, or of a private request this tenant is not invited to, stay hidden');
  RETURN NEXT is((SELECT jsonb_agg(i->>'event_type') FROM jsonb_array_elements(
      public.ui_list_resource_v1('marketplace_events')->'items') i), '["mine"]'::jsonb,
    'marketplace events of another tenant stay hidden');
  RETURN NEXT is((SELECT jsonb_agg(i->>'capability_key') FROM jsonb_array_elements(
      public.ui_list_resource_v1('marketplace_participant_capabilities')->'items') i), '["console.reads.mine"]'::jsonb,
    'participant capabilities of another tenant stay hidden');
  RETURN NEXT is((SELECT jsonb_agg(i->>'display_name') FROM jsonb_array_elements(
      public.ui_list_resource_v1('marketplace_participant_profiles')->'items') i), '["Mine"]'::jsonb,
    'unapproved participants of another tenant stay hidden');
  FOREACH v_key IN ARRAY v_marketplace LOOP
    RETURN NEXT lives_ok(format('SELECT public.ui_list_resource_v1(%L)', v_key), 'an operator admin reads ' || v_key);
  END LOOP;

  FOREACH v_role IN ARRAY ARRAY['driver', 'client_admin'] LOOP
    SET LOCAL ROLE postgres;
    UPDATE public.users SET user_type = v_role,
      access_scope_type = CASE WHEN v_role = 'client_admin' THEN 'client' ELSE 'tenant' END,
      access_scope_id = CASE WHEN v_role = 'client_admin' THEN v_client END
     WHERE id = v_user;
    SET LOCAL ROLE authenticated;
    RETURN NEXT throws_ok($q$SELECT public.ui_list_resource_v1('feature_flag_summary')$q$, '42501', NULL::text,
      v_role || ' cannot read feature flags');
    RETURN NEXT throws_ok($q$SELECT public.ui_list_resource_v1('settings_resolution_directory')$q$, '42501', NULL::text,
      v_role || ' cannot read the settings resolution counters');
  END LOOP;
  FOREACH v_key IN ARRAY v_marketplace LOOP
    RETURN NEXT throws_ok(format('SELECT public.ui_list_resource_v1(%L)', v_key), '42501', NULL::text,
      'client_admin cannot read ' || v_key);
  END LOOP;
  SET LOCAL ROLE postgres;
END;
$test$;

SELECT * FROM pg_temp.test_console_reads();
SELECT * FROM finish();
ROLLBACK;
