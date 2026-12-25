BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT plan(27);

SELECT ok(NOT EXISTS (
  SELECT 1 FROM public.onboarding_policy_categories_v1(public.resolve_saas_onboarding_policy_v1(), 'tenant') c
  WHERE c.category = 'mobile_support_policy'
), 'existing tenants stay ready without their own mobile_support_policy');
SELECT ok(
  has_function_privilege('authenticated', fn, 'EXECUTE') AND NOT has_function_privilege('anon', fn, 'EXECUTE'),
  fn || ' is for signed-in users only'
) FROM (VALUES
  ('api.resolve_mobile_support_policy_v1(jsonb)'),
  ('api.submit_fieldops_support_message_v1(text, text, uuid)'),
  ('api.read_fieldops_inbox_v1()'),
  ('api.mark_fieldops_inbox_read_v1(uuid[])')
) AS fns(fn);
SELECT ok(NOT has_function_privilege('authenticated', 'public.fieldops_inbox_messages_v1(uuid, uuid)', 'EXECUTE'),
  'the inbox source that takes a user id is internal');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.fieldops_inbox_reads'::regclass),
  'read marks have row level security');
SELECT ok(NOT has_table_privilege('authenticated', 'public.fieldops_inbox_reads', 'INSERT, UPDATE, DELETE'),
  'users cannot write read marks directly');

CREATE FUNCTION pg_temp.act_as(p_user UUID) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM set_config('request.jwt.claim.role', 'authenticated', TRUE);
  PERFORM set_config('request.jwt.claim.sub', p_user::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', p_user)::text, TRUE);
END $$;

CREATE FUNCTION pg_temp.fieldops_support_inbox() RETURNS SETOF TEXT LANGUAGE plpgsql AS $test$
DECLARE
  v_org UUID := gen_random_uuid();
  v_other_org UUID := gen_random_uuid();
  v_driver UUID := gen_random_uuid();
  v_mate UUID := gen_random_uuid();
  v_foreign UUID := gen_random_uuid();
  v_no_role UUID := gen_random_uuid();
  v_dispatch UUID := gen_random_uuid();
  v_key UUID := gen_random_uuid();
  v_result JSONB;
  v_case UUID;
  v_reply UUID := gen_random_uuid();
  v_note UUID := gen_random_uuid();
  v_unrelated UUID := gen_random_uuid();
BEGIN
  INSERT INTO public.organizations (id, name, slug, billing_status) VALUES
    (v_org, 'Support tenant', 'support-' || v_org, 'active'),
    (v_other_org, 'Other support tenant', 'support-' || v_other_org, 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type) VALUES
    (v_driver, v_org, v_driver || '@example.test', 'Test Driver', 'driver', 'active', 'tenant'),
    (v_mate, v_org, v_mate || '@example.test', 'Test Mate', 'driver', 'active', 'tenant'),
    (v_no_role, v_org, v_no_role || '@example.test', 'No Role', 'driver', 'active', 'tenant'),
    (v_dispatch, v_org, v_dispatch || '@example.test', 'Test Dispatcher', 'dispatcher', 'active', 'tenant'),
    (v_foreign, v_other_org, v_foreign || '@example.test', 'Foreign Driver', 'driver', 'active', 'tenant');
  PERFORM public.provision_rbac_roles_from_templates_v1(v_org, ARRAY['driver'], v_driver);
  PERFORM public.provision_rbac_roles_from_templates_v1(v_other_org, ARRAY['driver'], v_foreign);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
  SELECT u.organization_id, u.id, r.id, u.id
    FROM public.users u
    JOIN public.rbac_roles r ON r.organization_id = u.organization_id AND r.key = 'driver'
   WHERE u.id IN (v_driver, v_mate, v_foreign);

  PERFORM pg_temp.act_as(v_driver);
  RETURN NEXT ok(
    (SELECT jsonb_array_length(p.value->'topics') FROM api.resolve_mobile_support_policy_v1('{}') p) > 0,
    'a driver reads the policy topics');
  RETURN NEXT is(api.read_fieldops_inbox_v1(), '{"items":[],"unread_count":0}'::jsonb, 'the inbox starts empty');

  v_result := api.submit_fieldops_support_message_v1('vehicle', '  Flat tyre on the ring road  ', v_key);
  v_case := (v_result->>'support_case_id')::uuid;
  RETURN NEXT ok(v_result->>'state' = 'sent' AND v_result->>'decision_log_id' IS NOT NULL, 'the message is sent and logged');
  RETURN NEXT is(
    api.submit_fieldops_support_message_v1('vehicle', 'Flat tyre on the ring road', v_key) - 'state', v_result - 'state',
    'a replayed key returns the first case');
  RETURN NEXT throws_ok(format('SELECT api.submit_fieldops_support_message_v1(%L, %L, %L)', 'made_up', 'Help', gen_random_uuid()),
    '22023', NULL, 'a topic outside the policy is refused');
  RETURN NEXT throws_ok(format('SELECT api.submit_fieldops_support_message_v1(%L, %L, %L)', 'other', '   ', gen_random_uuid()),
    '22023', NULL, 'an empty message is refused');

  EXECUTE 'RESET ROLE';
  RETURN NEXT is(
    (SELECT jsonb_build_object('n', count(*), 'subject', min(d.subject), 'priority', min(d.priority), 'channel', min(d.channel),
       'open', bool_and(d.is_open), 'messages', sum(d.message_count))
       FROM public.v_support_case_directory d WHERE d.organization_id = v_org),
    '{"n":1,"subject":"Test Driver: Vehicle problem","priority":"high","channel":"in_app","open":true,"messages":1}'::jsonb,
    'the Console support directory shows one open case with the driver and topic');
  RETURN NEXT is(
    (SELECT jsonb_build_object('body', m.body, 'author', m.author_label, 'direction', m.direction)
       FROM public.v_support_message_directory m WHERE m.support_case_id = v_case),
    '{"body":"Flat tyre on the ring road","author":"Test Driver","direction":"inbound"}'::jsonb,
    'the Console message thread shows the driver''s words');
  RETURN NEXT is(
    (SELECT array_agg(e.case_version ORDER BY e.case_version) FROM public.support_case_events e WHERE e.support_case_id = v_case),
    ARRAY[1, (SELECT version FROM public.support_cases WHERE id = v_case)],
    'the case version matches its last event, so a Console reply can append');

  INSERT INTO public.support_messages (id, support_case_id, organization_id, direction, channel, actor_user_id, body) VALUES
    (v_reply, v_case, v_org, 'outbound', 'in_app', v_dispatch, 'A van is on the way'),
    (v_note, v_case, v_org, 'internal', 'internal', v_dispatch, 'Second flat this month');
  WITH other_case AS (
    INSERT INTO public.support_cases (organization_id, resource_type, resource_id, subject, channel)
    VALUES (v_org, 'user', v_driver, 'Conduct review', 'in_app') RETURNING id
  )
  INSERT INTO public.support_messages (id, support_case_id, organization_id, direction, channel, actor_user_id, body)
  SELECT v_unrelated, id, v_org, 'outbound', 'in_app', v_dispatch, 'About the driver, not to the driver' FROM other_case;

  PERFORM pg_temp.act_as(v_driver);
  v_result := api.read_fieldops_inbox_v1();
  RETURN NEXT is(v_result->'unread_count', '1'::jsonb, 'only the reply to the driver counts as unread');
  RETURN NEXT is(v_result#>>'{items,0,body}', 'A van is on the way', 'the driver reads the reply, not internal notes or other cases');
  RETURN NEXT is(v_result#>>'{items,0,topic_label_ar}', 'مشكلة في المركبة', 'the item carries its topic in Arabic');

  PERFORM pg_temp.act_as(v_mate);
  RETURN NEXT is(api.read_fieldops_inbox_v1()->'items', '[]'::jsonb, 'a colleague does not see the reply');
  RETURN NEXT is(api.mark_fieldops_inbox_read_v1(ARRAY[v_reply])->'unread_count', '0'::jsonb, 'marking another user''s message is ignored');
  PERFORM pg_temp.act_as(v_foreign);
  RETURN NEXT is(api.read_fieldops_inbox_v1()->'items', '[]'::jsonb, 'another tenant does not see the reply');
  PERFORM pg_temp.act_as(v_no_role);
  RETURN NEXT throws_ok('SELECT api.read_fieldops_inbox_v1()', '42501', NULL, 'a user without tasks.complete is refused');
  RETURN NEXT throws_ok(format('SELECT api.submit_fieldops_support_message_v1(%L, %L, %L)', 'other', 'Help', gen_random_uuid()),
    '42501', NULL, 'a user without tasks.complete cannot open a case');

  PERFORM pg_temp.act_as(v_driver);
  v_result := api.mark_fieldops_inbox_read_v1(ARRAY[v_reply, v_note, v_unrelated]);
  RETURN NEXT ok(v_result->>'unread_count' = '0' AND (v_result#>>'{items,0,is_read}')::boolean, 'the driver marks the reply read');
  PERFORM api.mark_fieldops_inbox_read_v1(ARRAY[v_reply]);
  EXECUTE 'RESET ROLE';
  RETURN NEXT results_eq(
    format('SELECT user_id, support_message_id FROM public.fieldops_inbox_reads WHERE organization_id = %L', v_org),
    format('SELECT %L::uuid, %L::uuid', v_driver, v_reply),
    'exactly one read mark exists, for the driver''s own message');
END;
$test$;

SELECT * FROM pg_temp.fieldops_support_inbox();
SELECT * FROM finish();
ROLLBACK;
