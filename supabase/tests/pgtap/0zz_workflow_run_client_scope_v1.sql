-- pgTAP: client and sender accounts see only their own workflow runs. Organization accounts keep every run of their
-- organization. The same answer comes from the table, its steps, the run list and the output status read.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(17);

CREATE FUNCTION pg_temp.test_workflow_run_scope_v1()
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
  u_other_client uuid := gen_random_uuid();
  u_sender uuid := gen_random_uuid();
  u_sibling_sender uuid := gen_random_uuid();
  u_operator uuid := gen_random_uuid();
  u_other_org_operator uuid := gen_random_uuid();
  v_template uuid;
  v_role record;
  v_seen text[];
  v_steps text[];
  v_listed bigint;
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug) VALUES
    (v_org, 'Run scope tenant', 'wrs-' || v_org),
    (v_other_org, 'Run scope other tenant', 'wrs-' || v_other_org);
  PERFORM set_config('app.organization_onboarding_source', '', true);
  INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
    (v_client, v_org, 'Run scope client', 'wrs-' || v_client, 'active'),
    (v_other_client, v_org, 'Run scope other client', 'wrs-' || v_other_client, 'active'),
    (v_other_org_client, v_other_org, 'Run scope other tenant client', 'wrs-' || v_other_org_client, 'active');
  INSERT INTO public.senders (id, client_id, name, status) VALUES
    (v_sender, v_client, 'Run scope sender', 'active'),
    (v_sibling_sender, v_client, 'Run scope sibling sender', 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id) VALUES
    (u_client, v_org, u_client || '@example.test', 'Client admin', 'client_admin', 'active', 'client', v_client),
    (u_other_client, v_org, u_other_client || '@example.test', 'Other client admin', 'client_admin', 'active', 'client', v_other_client),
    (u_sender, v_org, u_sender || '@example.test', 'Sender', 'sender_user', 'active', 'sender', v_sender),
    (u_sibling_sender, v_org, u_sibling_sender || '@example.test', 'Sibling sender', 'sender_user', 'active', 'sender', v_sibling_sender),
    (u_operator, v_org, u_operator || '@example.test', 'Operator', 'ops_admin', 'active', 'tenant', NULL),
    (u_other_org_operator, v_other_org, u_other_org_operator || '@example.test', 'Other operator', 'ops_admin', 'active', 'tenant', NULL);
  PERFORM public.provision_rbac_roles_from_templates_v1(v_org, ARRAY['ops_admin'], u_operator);
  PERFORM public.provision_rbac_roles_from_templates_v1(v_other_org, ARRAY['ops_admin'], u_other_org_operator);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
  SELECT r.organization_id, u.id, r.id, u.id
  FROM (VALUES (v_org, u_operator), (v_other_org, u_other_org_operator)) AS u(org, id)
  JOIN public.rbac_roles r ON r.organization_id = u.org AND r.key = 'ops_admin'
  ON CONFLICT DO NOTHING;

  SELECT wt.id INTO STRICT v_template
    FROM public.workflow_templates wt
   WHERE wt.scope_type = public.get_root_scope_type_key_v1()
     AND wt.status = 'active'
     AND EXISTS (SELECT 1 FROM public.workflow_template_steps s WHERE s.workflow_template_id = wt.id)
   ORDER BY wt.name, wt.id LIMIT 1;

  CREATE TEMP TABLE wrs_runs ON COMMIT DROP AS
  SELECT public.start_workflow_run(v_template, f.context) AS id, f.label
  FROM (VALUES
    ('client+sender', jsonb_build_object('trigger_source', 'manual', 'organization_id', v_org, 'client_id', v_client, 'sender_id', v_sender)),
    ('client', jsonb_build_object('trigger_source', 'manual', 'organization_id', v_org, 'client_id', v_client)),
    ('event', jsonb_build_object('trigger_source', 'domain_event', 'organization_id', v_org, 'payload', jsonb_build_object('client_id', v_client))),
    ('sibling', jsonb_build_object('organization_id', v_org, 'sender_id', v_sibling_sender)),
    ('other client', jsonb_build_object('trigger_source', 'manual', 'organization_id', v_org, 'client_id', v_other_client)),
    -- Whoever starts a run by hand writes its payload, so a client named only there does not own the run.
    ('payload only', jsonb_build_object('trigger_source', 'manual', 'organization_id', v_org, 'payload', jsonb_build_object('client_id', v_client))),
    ('chained', jsonb_build_object('trigger_source', 'workflow_run_trigger', 'organization_id', v_org, 'client_id', v_client,
      'source_context', jsonb_build_object('client_id', v_other_client))),
    ('organization', jsonb_build_object('trigger_source', 'manual', 'organization_id', v_org)),
    ('other tenant', jsonb_build_object('organization_id', v_other_org, 'client_id', v_other_org_client))
  ) AS f(label, context);
  GRANT SELECT ON wrs_runs TO authenticated;

  FOR v_role IN
    SELECT * FROM (VALUES
      (u_client, 'client admin', true, ARRAY['client', 'client+sender', 'event', 'sibling']),
      (u_other_client, 'other client admin', true, ARRAY['other client']),
      (u_sender, 'sender', false, ARRAY['client+sender']),
      (u_sibling_sender, 'sibling sender', false, ARRAY['sibling']),
      (u_operator, 'operator', true,
        ARRAY['chained', 'client', 'client+sender', 'event', 'organization', 'other client', 'payload only', 'sibling']),
      (u_other_org_operator, 'other tenant operator', true, ARRAY['other tenant'])
    ) AS roles(user_id, label, lists, expected)
  LOOP
    PERFORM set_config('request.jwt.claim.sub', v_role.user_id::text, true);
    PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_role.user_id, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    SELECT array_agg(f.label ORDER BY f.label COLLATE "C") INTO v_seen
      FROM wrs_runs f JOIN api.workflow_runs r USING (id);
    SELECT array_agg(DISTINCT f.label COLLATE "C" ORDER BY f.label COLLATE "C") INTO v_steps
      FROM wrs_runs f JOIN api.workflow_run_steps s ON s.workflow_run_id = f.id;
    IF v_role.lists THEN
      SELECT count(*) INTO v_listed
        FROM jsonb_array_elements(api.ui_list_resource_v1('workflow_runs', '{}'::jsonb, 200, 0, NULL)->'items') item
        JOIN wrs_runs f ON f.id::text = item->>'id';
    END IF;
    SET LOCAL ROLE postgres;
    RETURN NEXT is(v_seen, v_role.expected, v_role.label || ' reads only the runs in its scope');
    RETURN NEXT is(v_steps, v_role.expected, v_role.label || ' reads only the steps of those runs');
    IF v_role.lists THEN
      RETURN NEXT is(v_listed, cardinality(v_role.expected)::bigint, v_role.label || ' lists only those runs');
    END IF;
  END LOOP;

  PERFORM set_config('request.jwt.claim.sub', u_client::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', u_client, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(
    format('SELECT api.ui_get_workflow_run_output_status_v1(%L)', (SELECT id FROM wrs_runs WHERE label = 'other client')),
    '42501', NULL, 'a client admin cannot read the output of another client''s run');
  SET LOCAL ROLE postgres;
END;
$test$;

SELECT * FROM pg_temp.test_workflow_run_scope_v1();
RESET ROLE;
SELECT * FROM finish();
ROLLBACK;
