-- pgTAP: a client administrator manages the people of the own client and nobody else.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

SELECT is(
  (SELECT array_agg(DISTINCT r->>'key')
     FROM public.settings s
     JOIN public.settings_versions sv ON sv.id = s.settings_version_id
     CROSS JOIN LATERAL jsonb_array_elements(
       CASE WHEN jsonb_typeof(sv.value->'roles') = 'array' THEN sv.value->'roles' ELSE '[]'::jsonb END) r
    WHERE s.category = 'access_control_policy' AND r->'capability_keys' ? 'client_team.manage'),
  ARRAY['client_admin'], 'only client_admin holds client_team.manage');
SELECT is((SELECT count(*)::int FROM public.settings s JOIN public.settings_versions sv ON sv.id = s.settings_version_id
     CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(sv.value->'roles') = 'array' THEN sv.value->'roles' ELSE '[]'::jsonb END) r
    WHERE s.category = 'access_control_policy' AND r->>'key' <> 'client_admin' AND r->'capability_keys' ? 'client_updates.manage'),
  0, 'no other role holds client_updates.manage');
SELECT ok(
  NOT has_function_privilege('anon', f, 'EXECUTE') AND NOT has_function_privilege('service_role', f, 'EXECUTE')
  AND has_function_privilege('authenticated', f, 'EXECUTE'), f || ' is for signed-in people only')
  FROM unnest(ARRAY['api.client_team_list_v1()', 'api.client_team_change_role_v1(jsonb)',
    'api.client_team_set_active_v1(jsonb)', 'public.client_team_list_v1()',
    'public.client_team_change_role_v1(jsonb)', 'public.client_team_set_active_v1(jsonb)']) f;
SELECT ok(NOT has_function_privilege('authenticated', f, 'EXECUTE') AND NOT has_function_privilege('anon', f, 'EXECUTE'),
  f || ' is owner-only')
  FROM unnest(ARRAY['public.client_team_actor_v1()', 'public.client_team_writer_v1()', 'public.client_team_target_v1(public.users,uuid)',
    'public.client_team_member_client_v1(text,uuid)']) f;
SELECT ok(NOT has_function_privilege('authenticated', 'api.tenant_user_invite_apply_v1(jsonb)', 'EXECUTE'),
  'the invitation write stays service-only');

CREATE FUNCTION pg_temp.act_as(p_user UUID) RETURNS VOID LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', p_user::TEXT, TRUE), set_config('request.jwt.claim.role', 'authenticated', TRUE),
         set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::TEXT, TRUE);
$$;
CREATE FUNCTION pg_temp.act_as_service() RETURNS VOID LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', '', TRUE), set_config('request.jwt.claim.role', 'service_role', TRUE),
         set_config('request.jwt.claims', '{"role":"service_role"}', TRUE);
$$;

CREATE FUNCTION pg_temp.client_team_checks() RETURNS SETOF TEXT LANGUAGE plpgsql AS $test$
DECLARE
  v_org UUID := gen_random_uuid(); v_other_org UUID := gen_random_uuid();
  v_client UUID := gen_random_uuid(); v_peer_client UUID := gen_random_uuid(); v_far_client UUID := gen_random_uuid();
  v_sender UUID := gen_random_uuid(); v_sender2 UUID := gen_random_uuid(); v_peer_sender UUID := gen_random_uuid();
  v_admin UUID := gen_random_uuid(); v_admin2 UUID := gen_random_uuid(); v_member UUID := gen_random_uuid();
  v_staff UUID := gen_random_uuid(); v_peer UUID := gen_random_uuid(); v_far UUID := gen_random_uuid();
  v_scoped_staff UUID := gen_random_uuid(); v_new UUID := gen_random_uuid(); v_new2 UUID := gen_random_uuid();
  v_result JSONB; v_args JSONB; v_case RECORD; v_target UUID;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  SELECT id, 'Team fixture', 'client-team-' || id FROM unnest(ARRAY[v_org, v_other_org]) o(id);
  INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
    (v_client, v_org, 'Client', 'team-' || v_client, 'active'),
    (v_peer_client, v_org, 'Peer client', 'team-' || v_peer_client, 'active'),
    (v_far_client, v_other_org, 'Far client', 'team-' || v_far_client, 'active');
  INSERT INTO public.senders (id, client_id, name, status) VALUES
    (v_sender, v_client, 'Sender A', 'active'), (v_sender2, v_client, 'Sender B', 'active'),
    (v_peer_sender, v_peer_client, 'Peer sender', 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id) VALUES
    (v_admin, v_org, v_admin || '@example.test', 'Admin', 'client_admin', 'active', 'client', v_client),
    (v_admin2, v_org, v_admin2 || '@example.test', 'Second admin', 'client_admin', 'active', 'client', v_client),
    (v_member, v_org, v_member || '@example.test', 'Member', 'sender_user', 'active', 'sender', v_sender),
    (v_scoped_staff, v_org, v_scoped_staff || '@example.test', 'Staff on the client', 'account_manager', 'active', 'client', v_client),
    (v_staff, v_org, v_staff || '@example.test', 'Operator', 'ops_admin', 'active', 'tenant', NULL),
    (v_peer, v_org, v_peer || '@example.test', 'Peer admin', 'client_admin', 'active', 'client', v_peer_client),
    (v_far, v_other_org, v_far || '@example.test', 'Far admin', 'client_admin', 'active', 'client', v_far_client);

  -- Reading the team.
  PERFORM pg_temp.act_as(v_admin);
  SET LOCAL ROLE authenticated;
  v_result := api.client_team_list_v1();
  RESET ROLE;
  RETURN NEXT is((SELECT jsonb_agg(m->>'full_name') FROM jsonb_array_elements(v_result->'members') m),
    '["Admin", "Member", "Second admin"]'::jsonb, 'the list holds the client''s own people and no staff');
  RETURN NEXT is((SELECT jsonb_agg(s->>'name') FROM jsonb_array_elements(v_result->'senders') s),
    '["Default Sender", "Sender A", "Sender B"]'::jsonb, 'only the client''s own senders are offered');
  FOR v_case IN SELECT * FROM (VALUES (v_member, 'a sender user'), (v_staff, 'an operator'),
    (v_scoped_staff, 'staff limited to the client'), (NULL::UUID, 'nobody')) c(id, label) LOOP
    PERFORM pg_temp.act_as(v_case.id);
    RETURN NEXT throws_ok('SELECT public.client_team_list_v1()', '42501', 'client_team:not_allowed',
      v_case.label || ' cannot open the client team');
  END LOOP;

  -- Changing people: strangers, staff and the caller are refused the same way for each write.
  PERFORM pg_temp.act_as(v_admin);
  FOREACH v_target IN ARRAY ARRAY[v_staff, v_scoped_staff, v_peer, v_far, gen_random_uuid()] LOOP
    RETURN NEXT throws_ok(format('SELECT public.client_team_change_role_v1(%L)',
        jsonb_build_object('target_user_id', v_target, 'role', 'client_admin')),
      '42501', 'client_team:member_not_found', 'a person outside the client team cannot change role');
    RETURN NEXT throws_ok(format('SELECT public.client_team_set_active_v1(%L)',
        jsonb_build_object('target_user_id', v_target, 'active', FALSE)),
      '42501', 'client_team:member_not_found', 'a person outside the client team cannot be deactivated');
  END LOOP;
  RETURN NEXT throws_ok(format('SELECT public.client_team_set_active_v1(%L)',
      jsonb_build_object('target_user_id', v_admin, 'active', FALSE)),
    '23514', 'client_team:own_account', 'nobody deactivates the own account');
  RETURN NEXT throws_ok(format('SELECT public.client_team_change_role_v1(%L)',
      jsonb_build_object('target_user_id', v_member, 'role', 'ops_admin')),
    '42501', 'client_team:role_not_allowed', 'a staff role is refused');
  RETURN NEXT throws_ok(format('SELECT public.client_team_change_role_v1(%L)',
      jsonb_build_object('target_user_id', v_member, 'role', 'sender_user', 'sender_id', v_peer_sender)),
    '42501', 'client_team:sender_not_found', 'a sender of another client is refused');

  SET LOCAL ROLE authenticated;
  v_result := api.client_team_change_role_v1(jsonb_build_object('target_user_id', v_member, 'role', 'client_admin'));
  RESET ROLE;
  RETURN NEXT is((SELECT jsonb_build_array(user_type, access_scope_type, access_scope_id) FROM public.users WHERE id = v_member),
    jsonb_build_array('client_admin', 'client', v_client), 'a sender user becomes a client administrator');
  v_result := public.client_team_change_role_v1(jsonb_build_object('target_user_id', v_member, 'role', 'client_admin'));
  RETURN NEXT is(v_result->'idempotent_no_op', 'true'::jsonb, 'repeating the change does nothing');
  PERFORM public.client_team_change_role_v1(jsonb_build_object('target_user_id', v_member, 'role', 'sender_user', 'sender_id', v_sender2));
  RETURN NEXT is((SELECT jsonb_agg(r.key) FROM public.rbac_user_role_assignments a JOIN public.rbac_roles r ON r.id = a.role_id
     WHERE a.user_id = v_member AND a.revoked_at IS NULL), '["sender_user"]'::jsonb, 'one role record stays in force');

  v_result := public.client_team_set_active_v1(jsonb_build_object('target_user_id', v_member, 'active', FALSE));
  RETURN NEXT is(v_result->>'status', 'suspended', 'a member is deactivated');
  RETURN NEXT throws_ok(format('SELECT public.client_team_change_role_v1(%L)',
      jsonb_build_object('target_user_id', v_member, 'role', 'client_admin')),
    '23514', 'client_team:member_suspended', 'a deactivated member keeps the role');
  PERFORM pg_temp.act_as(v_member);
  RETURN NEXT ok(NOT public.user_has_capability_v1('shipments.read'), 'a deactivated member has no access');
  PERFORM pg_temp.act_as(v_admin);
  v_result := public.client_team_set_active_v1(jsonb_build_object('target_user_id', v_member, 'active', TRUE));
  RETURN NEXT is(v_result->>'status', 'active', 'the client reactivates its own member');
  RETURN NEXT is((SELECT count(*)::int FROM public.decision_log WHERE resource_id = v_member
      AND decision_inputs->>'actor_user_id' = v_admin::text), 5, 'each request is recorded with its actor');

  PERFORM pg_temp.act_as(v_staff);
  PERFORM public.suspend_user_v1(jsonb_build_object('target_user_id', v_member));
  UPDATE public.decision_log SET "timestamp" = "timestamp" + interval '1 second'
   WHERE resource_id = v_member AND performed_by_system = 'suspend_user_v1';
  PERFORM pg_temp.act_as(v_admin);
  RETURN NEXT throws_ok(format('SELECT public.client_team_set_active_v1(%L)',
      jsonb_build_object('target_user_id', v_member, 'active', TRUE)),
    '42501', 'client_team:suspended_by_operator', 'the client cannot undo an operator suspension');

  -- Inviting: the guard admits the client administrator, the write decides the boundary.
  SET LOCAL ROLE authenticated;
  v_result := api.tenant_user_invite_assert_operator_v1();
  RESET ROLE;
  RETURN NEXT is(v_result->>'actor_user_id', v_admin::text, 'a client administrator passes the invitation guard');
  RETURN NEXT throws_ok(format('SELECT public.tenant_user_invite_assert_operator_v1(%L)', v_other_org), '42501', NULL,
    'the guard refuses another organization');
  PERFORM pg_temp.act_as(v_sender);
  RETURN NEXT throws_ok('SELECT public.tenant_user_invite_assert_operator_v1()', '42501', NULL, 'a sender user cannot invite');

  PERFORM pg_temp.act_as_service();
  v_args := jsonb_build_object('actor_user_id', v_admin, 'organization_id', v_org, 'email', 'new-' || v_new || '@example.test',
    'full_name', 'New person', 'role_key', 'sender_user', 'access_scope_type', 'sender', 'access_scope_id', v_sender,
    'send_invite_email_requested', TRUE, 'preflight_only', TRUE);
  FOR v_case IN SELECT * FROM (VALUES
    ('{"role_key":"ops_admin"}'::jsonb, 'client_team:role_not_allowed', 'a staff role'),
    ('{"user_type":"ops_admin"}', 'client_team:role_not_allowed', 'a staff account behind a client role'),
    ('{"access_scope_type":"tenant"}', 'client_team:role_not_allowed', 'tenant scope'),
    ('{"send_invite_email_requested":false}', 'client_team:email_required', 'an account without a confirmed address'),
    (jsonb_build_object('access_scope_id', v_peer_sender), 'tenant_user_invite:scope_outside_tenant', 'a sender of another client'),
    (jsonb_build_object('role_key', 'client_admin', 'access_scope_type', 'client', 'access_scope_id', v_peer_client),
      'tenant_user_invite:scope_outside_tenant', 'another client'),
    (jsonb_build_object('organization_id', v_other_org), 'tenant_user_invite:inviter_not_authorized', 'another organization'),
    (jsonb_build_object('email', v_staff || '@example.test'), 'client_team:email_unavailable', 'the address of an operator'),
    (jsonb_build_object('email', v_peer || '@example.test'), 'client_team:email_unavailable', 'the address of a peer client'),
    (jsonb_build_object('email', v_far || '@example.test'), 'client_team:email_unavailable', 'an address in another organization'),
    (jsonb_build_object('email', v_admin2 || '@example.test'), 'client_team:already_member', 'an active member'),
    (jsonb_build_object('actor_user_id', v_sender), NULL, 'an inviter who does not exist'),
    (jsonb_build_object('actor_user_id', v_member), 'tenant_user_invite:inviter_not_authorized', 'a sender user as inviter')
  ) c(patch, message, label) LOOP
    RETURN NEXT throws_ok(format('SELECT public.tenant_user_invite_apply_v1(%L)', v_args || v_case.patch), NULL, v_case.message,
      'the invitation refuses ' || v_case.label);
  END LOOP;
  RETURN NEXT is(public.tenant_user_invite_apply_v1(v_args)->>'ok', 'true', 'a sender user of the own client may be invited');
  v_args := v_args - 'preflight_only' || jsonb_build_object('auth_user_id', v_new, 'invite_email_sent', TRUE);
  v_result := public.tenant_user_invite_apply_v1(v_args);
  RETURN NEXT is((SELECT jsonb_build_array(user_type, status, access_scope_type, access_scope_id) FROM public.users WHERE id = v_new),
    jsonb_build_array('sender_user', 'invited', 'sender', v_sender), 'the invited person waits inside the client');
  v_result := public.tenant_user_invite_apply_v1(v_args);
  RETURN NEXT is(v_result->'idempotent_no_op', 'true'::jsonb, 'a repeated invitation adds nothing');
  RETURN NEXT lives_ok(format('SELECT public.tenant_user_invite_resend_assert_v1(%L)', jsonb_build_object('actor_user_id', v_admin,
    'organization_id', v_org, 'target_user_id', v_new, 'role_key', 'sender_user')), 'the invitation can be sent again');
  RETURN NEXT throws_ok(format('SELECT public.tenant_user_invite_resend_assert_v1(%L)', jsonb_build_object('actor_user_id', v_peer,
    'organization_id', v_org, 'target_user_id', v_new, 'role_key', 'sender_user')), '42501', NULL, 'a peer client cannot send it again');
  RETURN NEXT is(public.tenant_user_invite_apply_v1(v_args || jsonb_build_object('email', 'admin-' || v_new2 || '@example.test',
      'auth_user_id', v_new2, 'role_key', 'client_admin', 'access_scope_type', 'client', 'access_scope_id', v_client))->>'status',
    'invited', 'a second client administrator may be invited');

  -- A cancelled invitation does not turn into an account without acceptance.
  PERFORM pg_temp.act_as(v_admin);
  PERFORM public.client_team_set_active_v1(jsonb_build_object('target_user_id', v_new, 'active', FALSE));
  v_result := public.client_team_set_active_v1(jsonb_build_object('target_user_id', v_new, 'active', TRUE));
  RETURN NEXT is(v_result->>'status', 'invited', 'a restored invitation still waits for acceptance');

  -- The operator can onboard the first people of a client again.
  PERFORM pg_temp.act_as_service();
  RETURN NEXT is(public.tenant_user_invite_apply_v1((v_args - 'auth_user_id') || jsonb_build_object('actor_user_id', v_staff, 'preflight_only', TRUE,
      'email', 'first@example.test', 'user_type', 'client_admin', 'role_key', 'client_admin',
      'access_scope_type', 'client', 'access_scope_id', v_client))->>'ok', 'true',
    'an operator may invite a client administrator');
  RETURN NEXT is(public.tenant_user_invite_apply_v1((v_args - 'auth_user_id') || jsonb_build_object('actor_user_id', v_staff, 'preflight_only', TRUE,
      'email', 'first@example.test', 'user_type', 'sender_user'))->>'ok', 'true',
    'an operator may invite a sender user');
  RETURN NEXT is(public.tenant_user_invite_apply_v1((v_args - 'auth_user_id') || jsonb_build_object(
      'actor_user_id', v_staff, 'preflight_only', TRUE))->>'existing_access_scope_type', 'sender',
    'preflight returns the existing user access_scope_type for resend callback routing');

  INSERT INTO public.decision_log (organization_id, decision_category, resource_type, resource_id, decision_point,
    decision_outcome, decision_inputs, performed_by_system)
  SELECT v_org, 'users.invite', 'user', v_new, 'tenant_user_invite_apply_v1', 'invited',
         jsonb_build_object('actor_user_id', v_admin), 'tenant_user_invite_apply_v1' FROM generate_series(1, 30);
  RETURN NEXT throws_ok(format('SELECT public.tenant_user_invite_apply_v1(%L)',
      v_args || '{"preflight_only":true,"email":"flood@example.test"}'::jsonb), '54000', 'client_team:too_many_invites',
    'one administrator sends a limited number of invitations an hour');

  -- An operator takes rights away from the client: its administrator cannot hand them to anybody.
  DELETE FROM public.decision_log WHERE resource_id = v_new AND decision_outcome = 'invited';
  v_args := v_args - 'auth_user_id';
  PERFORM pg_temp.act_as_service();
  RETURN NEXT is(jsonb_build_array(
      public.tenant_user_invite_apply_v1(v_args || '{"preflight_only":true,"email":"one@example.test"}'::jsonb)->'ok',
      public.tenant_user_invite_apply_v1(v_args || jsonb_build_object('preflight_only', TRUE, 'email', 'two@example.test',
        'role_key', 'client_admin', 'access_scope_type', 'client', 'access_scope_id', v_client))->'ok'),
    '[true, true]'::jsonb, 'an unrestricted administrator invites both roles');
  FOR v_case IN SELECT * FROM (VALUES ('client_updates.manage', FALSE), ('client_team.manage', FALSE), ('pickups.request', TRUE),
      ('shipments.create', TRUE), ('client_invoices.read', TRUE)) c(capability, sender_too) LOOP
    PERFORM public.upsert_settings_value_v1('access_control_policy', 'client', v_client,
      public.resolve_settings_merged('access_control_policy', 'client', v_client) || jsonb_build_object('denies', jsonb_build_array(
        jsonb_build_object('capability_key', v_case.capability, 'scope_type', 'client', 'scope_id', v_client))), 'test', 1, 'fixture');
    RETURN NEXT throws_ok(format('SELECT public.tenant_user_invite_apply_v1(%L)', v_args || jsonb_build_object('preflight_only', TRUE,
        'email', 'two@example.test', 'role_key', 'client_admin', 'access_scope_type', 'client', 'access_scope_id', v_client)), '42501',
      CASE WHEN v_case.capability = 'client_team.manage' THEN 'tenant_user_invite:inviter_not_authorized' ELSE 'tenant_user_invite:capability_escalation' END,
      'without ' || v_case.capability || ' nobody can be invited with it');
    IF v_case.sender_too THEN
      RETURN NEXT throws_ok(format('SELECT public.tenant_user_invite_apply_v1(%L)', v_args || '{"preflight_only":true,"email":"one@example.test"}'::jsonb),
        '42501', 'tenant_user_invite:capability_escalation', 'nor invited for a sender with ' || v_case.capability);
    END IF;
  END LOOP;
  PERFORM pg_temp.act_as(v_staff);
  PERFORM public.reactivate_user_v1(jsonb_build_object('target_user_id', v_member));
  PERFORM pg_temp.act_as(v_admin);
  RETURN NEXT throws_ok(format('SELECT public.client_team_change_role_v1(%L)', jsonb_build_object('target_user_id', v_member, 'role', 'client_admin')),
    '42501', 'tenant_user_invite:capability_escalation', 'nor promoted to it');

  -- One change at a time in a client; the caller is read again under the lock.
  RETURN NEXT ok(EXISTS (SELECT 1 FROM pg_locks l, LATERAL (SELECT hashtextextended('client_team:' || v_client, 0)) k(id)
      WHERE l.locktype = 'advisory' AND l.pid = pg_backend_pid() AND l.objsubid = 1
        AND l.classid::bigint = ((k.id >> 32) & 4294967295) AND l.objid::bigint = (k.id & 4294967295)), 'a change holds the lock of its client');
END;
$test$;
SELECT * FROM pg_temp.client_team_checks();
SELECT * FROM finish();
ROLLBACK;
