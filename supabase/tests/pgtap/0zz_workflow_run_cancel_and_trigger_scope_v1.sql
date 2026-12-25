-- pgTAP: a client admin closes only its own workflow runs, and a run trigger fires only for runs in its own scope:
-- its organization, its client or its sender. A waiting fire outside that scope ends as skipped and starts nothing.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(23);

CREATE FUNCTION pg_temp.act_as(p_user uuid) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', COALESCE(p_user::text, ''), true);
  PERFORM set_config('request.jwt.claim.role', CASE WHEN p_user IS NULL THEN '' ELSE 'authenticated' END, true);
  PERFORM set_config('request.jwt.claims', CASE WHEN p_user IS NULL THEN ''
    ELSE jsonb_build_object('sub', p_user, 'role', 'authenticated')::text END, true);
END;
$f$;

-- One worker tick, whatever the worker's own schedule says.
CREATE FUNCTION pg_temp.tick() RETURNS text LANGUAGE plpgsql AS $f$
DECLARE v_result json;
BEGIN
  PERFORM pg_temp.act_as(NULL);
  PERFORM set_config('app.force_worker', 'workflow_run_triggers_worker', true);
  v_result := public.run_workflow_run_triggers_worker();
  RETURN v_result->>'status';
END;
$f$;

CREATE FUNCTION pg_temp.test_run_scope_writes_v1()
RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  v_org uuid := gen_random_uuid();
  v_other_org uuid := gen_random_uuid();
  v_client uuid := gen_random_uuid();
  v_other_client uuid := gen_random_uuid();
  v_other_org_client uuid := gen_random_uuid();
  v_sender uuid := gen_random_uuid();
  v_sibling_sender uuid := gen_random_uuid();
  u_client uuid := gen_random_uuid();
  u_operator uuid := gen_random_uuid();
  u_other_org_operator uuid := gen_random_uuid();
  v_source uuid := gen_random_uuid();
  v_tenant_source uuid := gen_random_uuid();
  v_client_target uuid := gen_random_uuid();
  v_tenant_target uuid := gen_random_uuid();
  v_next_target uuid := gen_random_uuid();
  t_client uuid;
  t_tenant uuid;
  t_own uuid;
  t_sender uuid := gen_random_uuid();
  t_chain uuid := gen_random_uuid();
  v_late uuid;
  v_case record;
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug) VALUES
    (v_org, 'Trigger scope tenant', 'wts-' || v_org),
    (v_other_org, 'Trigger scope other tenant', 'wts-' || v_other_org);
  PERFORM set_config('app.organization_onboarding_source', '', true);
  INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
    (v_client, v_org, 'Trigger scope client', 'wts-' || v_client, 'active'),
    (v_other_client, v_org, 'Trigger scope other client', 'wts-' || v_other_client, 'active'),
    (v_other_org_client, v_other_org, 'Trigger scope other tenant client', 'wts-' || v_other_org_client, 'active');
  INSERT INTO public.senders (id, client_id, name, status) VALUES
    (v_sender, v_client, 'Trigger scope sender', 'active'),
    (v_sibling_sender, v_client, 'Trigger scope sibling sender', 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id) VALUES
    (u_client, v_org, u_client || '@example.test', 'Client admin', 'client_admin', 'active', 'client', v_client),
    (u_operator, v_org, u_operator || '@example.test', 'Operator', 'ops_admin', 'active', 'tenant', NULL),
    (u_other_org_operator, v_other_org, u_other_org_operator || '@example.test', 'Other operator', 'ops_admin', 'active', 'tenant', NULL);
  PERFORM public.provision_rbac_roles_from_templates_v1(v_org, ARRAY['ops_admin'], u_operator);
  PERFORM public.provision_rbac_roles_from_templates_v1(v_other_org, ARRAY['ops_admin'], u_other_org_operator);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
  SELECT r.organization_id, u.id, r.id, u.id
  FROM (VALUES (v_org, u_operator), (v_other_org, u_other_org_operator)) AS u(org, id)
  JOIN public.rbac_roles r ON r.organization_id = u.org AND r.key = 'ops_admin'
  ON CONFLICT DO NOTHING;

  INSERT INTO public.workflow_templates (id, name, version, status, scope_type, scope_id) VALUES
    (v_source, 'wts_shared_' || v_source, 1, 'active', public.get_root_scope_type_key_v1(), NULL),
    (v_tenant_source, 'wts_tenant_source_' || v_tenant_source, 1, 'active', 'tenant', v_org),
    (v_client_target, 'wts_client_target_' || v_client_target, 1, 'active', 'client', v_client),
    (v_tenant_target, 'wts_tenant_target_' || v_tenant_target, 1, 'active', 'tenant', v_org),
    (v_next_target, 'wts_next_target_' || v_next_target, 1, 'active', 'client', v_client);

  CREATE TEMP TABLE wts_runs ON COMMIT DROP AS
  SELECT public.start_workflow_run(f.template, f.context) AS id, f.label
  FROM (VALUES
    (v_source, 'client', jsonb_build_object('organization_id', v_org, 'client_id', v_client, 'sender_id', v_sender)),
    (v_source, 'event', jsonb_build_object('trigger_source', 'domain_event', 'organization_id', v_org, 'payload', jsonb_build_object('client_id', v_client))),
    (v_source, 'sibling', jsonb_build_object('organization_id', v_org, 'sender_id', v_sibling_sender)),
    (v_source, 'other client', jsonb_build_object('organization_id', v_org, 'client_id', v_other_client, 'recipient', 'other client data')),
    (v_source, 'organization', jsonb_build_object('organization_id', v_org)),
    (v_source, 'other tenant', jsonb_build_object('organization_id', v_other_org, 'client_id', v_other_org_client, 'recipient', 'other tenant data')),
    (v_source, 'nobody', jsonb_build_object('call_type', 'comms_email')),
    (v_tenant_source, 'template owner', '{}'::jsonb)
  ) AS f(template, label, context);

  -- Closing a run.
  PERFORM pg_temp.act_as(u_client);
  RETURN NEXT throws_ok(format('SELECT public.close_workflow_run(%L, %L)', (SELECT id FROM wts_runs WHERE label = 'other client'), 'cancelled'),
    '42501', NULL, 'a client admin cannot cancel another client''s run');
  RETURN NEXT is((SELECT workflow_status FROM public.workflow_runs JOIN wts_runs USING (id) WHERE label = 'other client'),
    'pending', 'the other client''s run keeps going');
  RETURN NEXT throws_ok(format('SELECT public.close_workflow_run(%L, %L)', (SELECT id FROM wts_runs WHERE label = 'organization'), 'cancelled'),
    '42501', NULL, 'a client admin cannot cancel a run that names no client');
  RETURN NEXT throws_ok(format('SELECT public.close_workflow_run(%L, %L)', (SELECT id FROM wts_runs WHERE label = 'other tenant'), 'cancelled'),
    '42501', NULL, 'a client admin cannot cancel another tenant''s run');
  FOR v_case IN SELECT * FROM (VALUES
      (jsonb_build_object('organization_id', v_org, 'client_id', v_client), u_client, 'a client admin cancels its own run'),
      (jsonb_build_object('organization_id', v_org, 'sender_id', v_sender), u_client, 'a client admin cancels a run of its sender'),
      (jsonb_build_object('organization_id', v_org, 'client_id', v_other_client), u_operator, 'an operator still cancels any client''s run')
    ) AS cases(context, user_id, label)
  LOOP
    PERFORM pg_temp.act_as(NULL);
    v_late := public.start_workflow_run(v_source, v_case.context);
    PERFORM pg_temp.act_as(v_case.user_id);
    RETURN NEXT lives_ok(format('SELECT public.close_workflow_run(%L, %L)', v_late, 'cancelled'), v_case.label);
  END LOOP;
  PERFORM pg_temp.act_as(NULL);
  v_late := public.start_workflow_run(v_source, jsonb_build_object('trigger_source', 'workflow_run_trigger',
    'organization_id', v_org, 'client_id', v_client, 'scope_type', 'client', 'scope_id', v_client));
  PERFORM pg_temp.act_as(u_client);
  RETURN NEXT throws_ok(format('SELECT public.close_workflow_run(%L, %L)', v_late, 'cancelled'),
    '42501', NULL, 'a client admin cannot cancel a run that another run started, as it cannot see it');

  -- Firing a trigger.
  SET LOCAL ROLE authenticated;
  t_client := (public.ui_create_workflow_run_trigger_v1(v_source, v_client_target, ARRAY['completed'], '{}'::jsonb, true, NULL, NULL)
    ->>'workflow_run_trigger_id')::uuid;
  SET LOCAL ROLE postgres;
  PERFORM pg_temp.act_as(u_operator);
  SET LOCAL ROLE authenticated;
  t_tenant := (public.ui_create_workflow_run_trigger_v1(v_source, v_tenant_target, ARRAY['completed'], '{}'::jsonb, true, NULL, NULL)
    ->>'workflow_run_trigger_id')::uuid;
  t_own := (public.ui_create_workflow_run_trigger_v1(v_tenant_source, v_tenant_target, ARRAY['completed'], '{}'::jsonb, true, NULL, NULL)
    ->>'workflow_run_trigger_id')::uuid;
  SET LOCAL ROLE postgres;
  PERFORM pg_temp.act_as(NULL);
  INSERT INTO public.workflow_run_triggers (id, scope_type, scope_id, organization_id, source_workflow_template_id, target_workflow_template_id) VALUES
    (t_sender, 'sender', v_sender, v_org, v_source, v_next_target),
    (t_chain, 'client', v_client, v_org, v_client_target, v_next_target);

  UPDATE public.workflow_runs r SET workflow_status = 'completed', completed_at = now() + interval '1 second'
    FROM wts_runs f WHERE f.id = r.id;
  -- The newest run is out of the client's scope: the scan must still move past it.
  UPDATE public.workflow_runs r SET completed_at = now() + interval '2 seconds'
    FROM wts_runs f WHERE f.id = r.id AND f.label = 'other tenant';
  RETURN NEXT is(pg_temp.tick(), 'completed', 'the worker runs');

  FOR v_case IN SELECT * FROM (VALUES
      (t_client, ARRAY['client', 'event', 'sibling'], 'a client trigger fires for its client''s runs only'),
      (t_tenant, ARRAY['client', 'event', 'organization', 'other client', 'sibling'], 'an organization trigger fires for every run of its organization only'),
      (t_sender, ARRAY['client'], 'a sender trigger fires for its sender''s runs only'),
      (t_own, ARRAY['template owner'], 'a run without an organization belongs to its template''s owner')
    ) AS cases(trigger_id, expected, label)
  LOOP
    RETURN NEXT is(
      (SELECT array_agg(f.label ORDER BY f.label COLLATE "C") FROM public.workflow_trigger_fires w JOIN wts_runs f ON f.id = w.source_workflow_run_id
        WHERE w.workflow_run_trigger_id = v_case.trigger_id AND w.fire_status = 'started'),
      v_case.expected, v_case.label);
  END LOOP;
  RETURN NEXT is((SELECT count(*) FROM public.workflow_runs WHERE workflow_template_id = v_client_target
      AND context#>>'{source_context,recipient}' IS NOT NULL), 0::bigint,
    'no other client''s or tenant''s data reaches the client''s workflow');
  RETURN NEXT is((SELECT count(*) FROM public.workflow_runs WHERE workflow_template_id = v_tenant_target
      AND context#>>'{source_context,recipient}' = 'other tenant data'), 0::bigint,
    'no other tenant''s data reaches the organization''s workflow');
  RETURN NEXT is((SELECT last_scanned_completed_at FROM public.workflow_run_triggers WHERE id = t_client), now() + interval '2 seconds',
    'the scan moves past runs it does not fire for');

  -- A client's own chain keeps working.
  UPDATE public.workflow_runs SET workflow_status = 'completed', completed_at = now() + interval '3 seconds'
   WHERE workflow_template_id = v_client_target;
  PERFORM pg_temp.tick();
  RETURN NEXT is((SELECT count(*) FROM public.workflow_trigger_fires WHERE workflow_run_trigger_id = t_chain AND fire_status = 'started'),
    3::bigint, 'a client trigger fires for runs that the same client''s trigger started');

  -- Fires that were already waiting when the check arrived.
  INSERT INTO public.workflow_trigger_fires (organization_id, workflow_run_trigger_id, source_workflow_run_id, fire_status)
  SELECT v_org, t_client, id, 'pending' FROM wts_runs WHERE label IN ('other client', 'other tenant', 'nobody');
  RETURN NEXT is(pg_temp.tick(), 'completed', 'the worker runs with old fires waiting');
  RETURN NEXT is((SELECT array_agg(DISTINCT w.fire_status || ': ' || w.last_error) FROM public.workflow_trigger_fires w JOIN wts_runs f ON f.id = w.source_workflow_run_id
      WHERE w.workflow_run_trigger_id = t_client AND f.label IN ('other client', 'other tenant', 'nobody')),
    ARRAY['skipped: source run is outside the trigger scope'], 'waiting fires outside the scope are skipped, with the reason');
  RETURN NEXT is((SELECT count(*) FROM public.workflow_trigger_fires w JOIN wts_runs f ON f.id = w.source_workflow_run_id
      WHERE w.workflow_run_trigger_id = t_client AND f.label IN ('other client', 'other tenant', 'nobody') AND w.target_workflow_run_id IS NOT NULL),
    0::bigint, 'and start nothing');
  RETURN NEXT is((SELECT count(*) FROM public.decision_log d JOIN public.workflow_trigger_fires w ON w.id = d.resource_id
      WHERE w.workflow_run_trigger_id = t_client AND d.decision_outcome = 'skipped'), 3::bigint, 'each skip is in the decision log');
  RETURN NEXT is((SELECT count(*) FROM public.workflow_trigger_fires WHERE workflow_run_trigger_id = t_client AND fire_status = 'started'),
    3::bigint, 'the client''s own fires stay as they were');

  RETURN NEXT ok(NOT has_function_privilege('authenticated', 'public.workflow_run_in_scope_v1(jsonb,text,uuid,uuid,text,uuid)', 'EXECUTE'),
    'signed-in users cannot call the scope check directly');
END;
$test$;

SELECT * FROM pg_temp.test_run_scope_writes_v1();
RESET ROLE;
SELECT * FROM finish();
ROLLBACK;
