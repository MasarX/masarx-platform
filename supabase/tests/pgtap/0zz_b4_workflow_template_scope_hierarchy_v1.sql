-- pgTAP: workflow template visibility and writes follow platform/tenant/client/sender hierarchy.
BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(76);

CREATE FUNCTION pg_temp.run_checks()
RETURNS SETOF text
LANGUAGE plpgsql
AS $test$
DECLARE
  v_org UUID := gen_random_uuid();
  v_foreign_org UUID := gen_random_uuid();
  v_client UUID := gen_random_uuid();
  v_sibling_client UUID := gen_random_uuid();
  v_foreign_client UUID := gen_random_uuid();
  v_sender UUID := gen_random_uuid();
  v_sibling_sender UUID := gen_random_uuid();
  v_platform_user UUID := gen_random_uuid();
  v_tenant_user UUID := gen_random_uuid();
  v_client_user UUID := gen_random_uuid();
  v_sender_user UUID := gen_random_uuid();
  v_global_template UUID := gen_random_uuid();
  v_tenant_template UUID := gen_random_uuid();
  v_foreign_tenant_template UUID := gen_random_uuid();
  v_client_template UUID := gen_random_uuid();
  v_sibling_client_template UUID := gen_random_uuid();
  v_sender_template UUID := gen_random_uuid();
  v_sibling_sender_template UUID := gen_random_uuid();
  v_count INTEGER;
  v_result JSONB;
  v_steps JSONB := '{}'::jsonb;
  v_case RECORD;
  v_actor RECORD;
  v_schedule UUID := gen_random_uuid();
  v_foreign_schedule UUID := gen_random_uuid();
BEGIN
  EXECUTE 'SET LOCAL ROLE postgres';

  INSERT INTO public.organizations (id, name, slug) VALUES
    (v_org, 'B4 scope hierarchy org', 'b4-scope-' || left(v_org::text, 8)),
    (v_foreign_org, 'B4 foreign scope org', 'b4-foreign-' || left(v_foreign_org::text, 8));

  INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
    (v_client, v_org, 'B4 client', 'b4-client-' || left(v_client::text, 8), 'active'),
    (v_sibling_client, v_org, 'B4 sibling client', 'b4-sibling-' || left(v_sibling_client::text, 8), 'active'),
    (v_foreign_client, v_foreign_org, 'B4 foreign client', 'b4-foreign-client-' || left(v_foreign_client::text, 8), 'active');

  INSERT INTO public.senders (id, client_id, name, status) VALUES
    (v_sender, v_client, 'B4 sender', 'active'),
    (v_sibling_sender, v_sibling_client, 'B4 sibling sender', 'active');

  INSERT INTO public.users (
    id, organization_id, email, full_name, user_type, access_scope_type, access_scope_id
  ) VALUES
    (v_platform_user, v_org, 'b4-platform-' || left(v_platform_user::text, 8) || '@example.test', 'B4 Platform', 'super_admin', 'platform', NULL),
    (v_tenant_user, v_org, 'b4-tenant-' || left(v_tenant_user::text, 8) || '@example.test', 'B4 Tenant', 'ops_admin', 'tenant', NULL),
    (v_client_user, v_org, 'b4-client-' || left(v_client_user::text, 8) || '@example.test', 'B4 Client', 'client_admin', 'client', v_client),
    (v_sender_user, v_org, 'b4-sender-' || left(v_sender_user::text, 8) || '@example.test', 'B4 Sender', 'account_manager', 'sender', v_sender);

  INSERT INTO public.workflow_templates (
    id, name, description, version, status, scope_type, scope_id, notes
  ) VALUES
    (v_global_template, 'b4_global_' || left(v_global_template::text, 8), 'B4 global', 1, 'draft', 'global', NULL, 'pgTAP'),
    (v_tenant_template, 'b4_tenant_' || left(v_tenant_template::text, 8), 'B4 tenant', 1, 'draft', 'tenant', v_org, 'pgTAP'),
    (v_foreign_tenant_template, 'b4_foreign_' || left(v_foreign_tenant_template::text, 8), 'B4 foreign tenant', 1, 'draft', 'tenant', v_foreign_org, 'pgTAP'),
    (v_client_template, 'b4_client_' || left(v_client_template::text, 8), 'B4 client', 1, 'draft', 'client', v_client, 'pgTAP'),
    (v_sibling_client_template, 'b4_sibling_client_' || left(v_sibling_client_template::text, 8), 'B4 sibling client', 1, 'draft', 'client', v_sibling_client, 'pgTAP'),
    (v_sender_template, 'b4_sender_' || left(v_sender_template::text, 8), 'B4 sender', 1, 'draft', 'sender', v_sender, 'pgTAP'),
    (v_sibling_sender_template, 'b4_sibling_sender_' || left(v_sibling_sender_template::text, 8), 'B4 sibling sender', 1, 'draft', 'sender', v_sibling_sender, 'pgTAP');

  PERFORM set_config('request.jwt.claim.sub', '', true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT ok(NOT public.workflow_template_scope_allowed('global', NULL), 'unauthenticated caller is denied');
  SELECT count(*) INTO v_count FROM public.workflow_templates WHERE id IN (
    v_global_template, v_tenant_template, v_foreign_tenant_template, v_client_template,
    v_sibling_client_template, v_sender_template, v_sibling_sender_template
  );
  RETURN NEXT is(v_count, 0, 'unauthenticated RLS read returns no fixture rows');
  EXECUTE 'RESET ROLE';

  PERFORM set_config('request.jwt.claim.sub', v_platform_user::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT ok(public.workflow_template_scope_allowed('tenant', v_foreign_org), 'platform caller can access foreign tenant scope');
  SELECT count(*) INTO v_count FROM public.workflow_templates WHERE id IN (
    v_global_template, v_tenant_template, v_foreign_tenant_template, v_client_template,
    v_sibling_client_template, v_sender_template, v_sibling_sender_template
  );
  RETURN NEXT is(v_count, 7, 'platform RLS read sees every fixture scope');
  EXECUTE 'RESET ROLE';

  PERFORM set_config('request.jwt.claim.sub', v_tenant_user::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT ok(public.workflow_template_scope_allowed('tenant', v_org), 'tenant caller sees own tenant');
  RETURN NEXT ok(public.workflow_template_scope_allowed('client', v_client), 'tenant caller sees own client descendant');
  RETURN NEXT ok(public.workflow_template_scope_allowed('sender', v_sender), 'tenant caller sees own sender descendant');
  RETURN NEXT ok(NOT public.workflow_template_scope_allowed('client', v_foreign_client), 'tenant caller cannot see foreign client');
  SELECT count(*) INTO v_count FROM public.workflow_templates WHERE id IN (
    v_global_template, v_tenant_template, v_foreign_tenant_template, v_client_template,
    v_sibling_client_template, v_sender_template, v_sibling_sender_template
  );
  RETURN NEXT is(v_count, 6, 'tenant RLS read sees global plus its complete hierarchy only');
  EXECUTE 'RESET ROLE';

  PERFORM set_config('request.jwt.claim.sub', v_client_user::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT ok(public.workflow_template_scope_allowed('client', v_client), 'client caller sees exact client');
  RETURN NEXT ok(public.workflow_template_scope_allowed('sender', v_sender), 'client caller sees direct-child sender');
  RETURN NEXT ok(NOT public.workflow_template_scope_allowed('sender', v_sibling_sender), 'client caller cannot see sibling sender');
  RETURN NEXT ok(NOT public.workflow_template_scope_allowed('tenant', v_org), 'client caller cannot see tenant scope');
  SELECT count(*) INTO v_count FROM public.workflow_templates WHERE id IN (
    v_global_template, v_tenant_template, v_foreign_tenant_template, v_client_template,
    v_sibling_client_template, v_sender_template, v_sibling_sender_template
  );
  RETURN NEXT is(v_count, 3, 'client RLS read sees global, exact client, and direct-child sender');
  v_result := public.ui_set_workflow_template_status_v1(
    v_client_template, 'draft', 'verify exact client access');
  RETURN NEXT ok(v_result @> '{"changed":false}'::jsonb,
    'client lifecycle seam admits an exact-client no-op');
  RETURN NEXT throws_ok(
    format(
      'SELECT public.ui_set_workflow_template_status_v1(%L::uuid,%L,%L)',
      v_sibling_client_template, 'draft', 'verify sibling denial'),
    'P0002', 'ui_set_workflow_template_status_v1 template unavailable',
    'client lifecycle seam hides a sibling client template');
  EXECUTE 'RESET ROLE';

  PERFORM set_config('request.jwt.claim.sub', v_sender_user::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT ok(public.workflow_template_scope_allowed('sender', v_sender), 'sender caller sees exact sender');
  RETURN NEXT ok(NOT public.workflow_template_scope_allowed('sender', v_sibling_sender), 'sender caller cannot see sibling sender');
  SELECT count(*) INTO v_count FROM public.workflow_templates WHERE id IN (
    v_global_template, v_tenant_template, v_foreign_tenant_template, v_client_template,
    v_sibling_client_template, v_sender_template, v_sibling_sender_template
  );
  RETURN NEXT is(v_count, 2, 'sender RLS read sees global and exact sender only');
  EXECUTE 'RESET ROLE';

  -- Reading a scope does not grant writing it. A shared template and a template of a wider or sibling scope stay
  -- unchanged through every write RPC.
  EXECUTE 'SET LOCAL ROLE postgres';
  PERFORM set_config('request.jwt.claim.sub', '', true);
  FOR v_case IN
    SELECT * FROM (VALUES
      ('global', v_global_template), ('tenant', v_tenant_template), ('foreign', v_foreign_tenant_template),
      ('client', v_client_template), ('sibling_client', v_sibling_client_template), ('sender', v_sender_template)
    ) AS t(label, id)
  LOOP
    INSERT INTO public.workflow_template_steps (
      workflow_template_id, sequence_order, operation_name, transition_condition, handler_key, enabled
    ) VALUES (v_case.id, 1, 'record_workflow_completion', 'always', 'workflow_control', TRUE)
    RETURNING v_steps || jsonb_build_object(v_case.label, id) INTO v_steps;
  END LOOP;
  INSERT INTO public.workflow_schedule_triggers (id, scope_type, scope_id, workflow_template_id, schedule, enabled)
  VALUES
    (v_schedule, 'tenant', v_org, v_tenant_template, '{"type":"interval","interval_seconds":3600}', FALSE),
    (v_foreign_schedule, 'tenant', v_foreign_org, v_foreign_tenant_template, '{"type":"interval","interval_seconds":3600}', FALSE);
  UPDATE public.workflow_templates SET status = 'active' WHERE id = v_foreign_tenant_template;
  -- The Data API role holds no direct writes. The policies are proven with the grants a later release could add.
  GRANT INSERT, UPDATE, DELETE ON public.workflow_templates, public.workflow_template_steps TO authenticated;
  EXECUTE 'RESET ROLE';

  FOR v_actor IN
    SELECT * FROM (VALUES
      ('client admin', v_client_user, ARRAY['global','tenant','foreign','sibling_client']),
      ('tenant ops admin', v_tenant_user, ARRAY['global','foreign'])
    ) AS a(label, id, denied)
  LOOP
    PERFORM set_config('request.jwt.claim.sub', v_actor.id::text, true);
    EXECUTE 'SET LOCAL ROLE authenticated';
    FOR v_case IN
      SELECT * FROM (VALUES
        ('global', v_global_template), ('tenant', v_tenant_template), ('foreign', v_foreign_tenant_template),
        ('sibling_client', v_sibling_client_template)
      ) AS t(label, id)
      WHERE t.label = ANY (v_actor.denied)
    LOOP
      RETURN NEXT throws_ok(format('SELECT api.ui_create_workflow_template_step_v1(%L::jsonb)', jsonb_build_object(
          'workflow_template_id', v_case.id, 'operation_name', 'record_workflow_completion', 'transition_condition', 'always')),
        '42501', NULL, v_actor.label || ' cannot add a step to a template of scope ' || v_case.label);
      RETURN NEXT throws_ok(format('SELECT api.ui_create_workflow_template_step_v1(%L::uuid, %L::jsonb)', v_case.id,
          '{"operation_name":"b4_added","transition_condition":"always","handler_key":"workflow_control"}'),
        '42501', NULL, v_actor.label || ' cannot add a step by position to a template of scope ' || v_case.label);
      RETURN NEXT throws_ok(format('SELECT api.ui_update_workflow_template_step_v1(%L::jsonb)', jsonb_build_object(
          'step_id', v_steps->>v_case.label, 'patch', jsonb_build_object('operation_name', 'b4_changed'))),
        '42501', NULL, v_actor.label || ' cannot update a step of a template of scope ' || v_case.label);
      RETURN NEXT throws_ok(format('SELECT api.ui_duplicate_workflow_template_step_v1(%L::jsonb)', jsonb_build_object(
          'step_id', v_steps->>v_case.label)),
        '42501', NULL, v_actor.label || ' cannot duplicate a step of a template of scope ' || v_case.label);
      RETURN NEXT throws_ok(format('SELECT api.ui_delete_workflow_template_step_v1(%L::jsonb)', jsonb_build_object(
          'step_id', v_steps->>v_case.label)),
        '42501', NULL, v_actor.label || ' cannot delete a step of a template of scope ' || v_case.label);
      RETURN NEXT throws_ok(format('SELECT api.ui_set_workflow_template_status_v1(%L::jsonb)', jsonb_build_object(
          'template_id', v_case.id, 'status', 'active')),
        '42501', NULL, v_actor.label || ' cannot activate a template of scope ' || v_case.label);
    END LOOP;
    EXECUTE 'RESET ROLE';
  END LOOP;

  PERFORM set_config('request.jwt.claim.sub', v_tenant_user::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok(format('SELECT api.ui_set_workflow_template_status_v1(%L::uuid, %L, %L)',
      v_global_template, 'archived', 'tenant administrator'),
    '42501', NULL, 'system.write in one tenant does not archive a shared template');
  UPDATE public.workflow_templates SET description = 'changed by a tenant' WHERE id = v_global_template;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN NEXT is(v_count, 0, 'the update policy keeps a shared template from a tenant administrator');
  DELETE FROM public.workflow_template_steps WHERE workflow_template_id = v_global_template;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN NEXT is(v_count, 0, 'the delete policy keeps shared steps from a tenant administrator');
  RETURN NEXT throws_ok(
    $q$INSERT INTO public.workflow_templates (name, scope_type) VALUES ('b4_injected_global', 'global')$q$,
    '42501', NULL, 'the insert policy keeps a tenant administrator from adding a shared template');
  UPDATE public.workflow_templates SET description = 'changed by its owner' WHERE id = v_tenant_template;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN NEXT is(v_count, 1, 'the update policy admits a tenant administrator to a tenant template');
  RETURN NEXT lives_ok(format('SELECT api.ui_update_workflow_template_step_v1(%L::jsonb)', jsonb_build_object(
      'step_id', v_steps->>'client', 'patch', jsonb_build_object('operation_name', 'b4_changed'))),
    'a tenant administrator updates a step of a client template');
  RETURN NEXT lives_ok(format('SELECT api.ui_set_workflow_template_status_v1(%L::jsonb)', jsonb_build_object(
      'template_id', v_sender_template, 'status', 'active')),
    'a tenant administrator switches a workflow of a sender on');
  RETURN NEXT lives_ok(format('SELECT api.ui_set_workflow_template_status_v1(%L::jsonb)', jsonb_build_object(
      'template_id', v_sender_template, 'status', 'draft')),
    'and off again');
  RETURN NEXT throws_ok(format('SELECT api.ui_create_workflow_schedule_trigger_v1(%L::uuid, %L::jsonb)',
      v_foreign_tenant_template, '{"type":"interval","interval_seconds":3600}'),
    '42501', NULL, 'a schedule cannot point at another tenant template');
  RETURN NEXT throws_ok(format('SELECT api.ui_run_workflow_schedule_trigger_v1(%L::uuid)', v_foreign_schedule),
    '42501', NULL, 'a tenant administrator cannot run another tenant schedule');
  EXECUTE 'RESET ROLE';

  PERFORM set_config('request.jwt.claim.sub', v_client_user::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT lives_ok(format('SELECT api.ui_update_workflow_template_step_v1(%L::jsonb)', jsonb_build_object(
      'step_id', v_steps->>'sender', 'patch', jsonb_build_object('operation_name', 'b4_changed'))),
    'a client administrator updates a step of a sender template');
  RETURN NEXT throws_ok(format('SELECT api.ui_set_workflow_template_status_v1(%L::jsonb)', jsonb_build_object(
      'template_id', v_client_template, 'status', 'active')),
    '42501', NULL, 'a client administrator does not switch a workflow on, which needs system.write');
  RETURN NEXT lives_ok(format('SELECT api.ui_set_workflow_template_status_v1(%L::jsonb)', jsonb_build_object(
      'template_id', v_client_template, 'status', 'draft')),
    'a client administrator changes the status of its own template');
  RETURN NEXT throws_ok(format('SELECT api.ui_run_workflow_schedule_trigger_v1(%L::uuid)', v_schedule),
    '42501', NULL, 'a client administrator cannot run a tenant schedule');
  RETURN NEXT throws_ok(format('SELECT api.ui_create_workflow_template_v1(%L::jsonb)', jsonb_build_object(
      'name', 'b4_wider_scope', 'scope_type', 'tenant', 'scope_id', v_org)),
    '42501', NULL, 'a client administrator cannot create a tenant template');
  RETURN NEXT throws_ok(format('SELECT api.ui_create_workflow_template_v1(%L::jsonb)', jsonb_build_object(
      'name', 'b4_sibling_copy', 'scope_type', 'client', 'scope_id', v_client, 'clone_from', v_sibling_client_template)),
    '42501', NULL, 'a client administrator cannot copy a sibling client template');
  EXECUTE 'RESET ROLE';

  PERFORM set_config('request.jwt.claim.sub', v_platform_user::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT lives_ok(format('SELECT api.ui_duplicate_workflow_template_step_v1(%L::jsonb)', jsonb_build_object(
      'step_id', v_steps->>'global')),
    'a platform user duplicates a shared step');
  RETURN NEXT lives_ok(format('SELECT api.ui_set_workflow_template_status_v1(%L::jsonb)', jsonb_build_object(
      'template_id', v_global_template, 'status', 'active')),
    'a platform user activates a shared template');
  UPDATE public.workflow_templates SET description = 'changed by platform' WHERE id = v_global_template;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN NEXT is(v_count, 1, 'the update policy admits a platform user to a shared template');
  EXECUTE 'RESET ROLE';

  -- The name of a copy is predictable, so another tenant can take it first.
  EXECUTE 'SET LOCAL ROLE postgres';
  INSERT INTO public.workflow_templates (name, scope_type, scope_id)
  SELECT format('%s__tenant__%s', name, replace(v_org::text, '-', '')), 'tenant', v_foreign_org
    FROM public.workflow_templates WHERE id = v_global_template;
  RETURN NEXT throws_ok(format('SELECT public.clone_workflow_template_service_v1(%L, %L, %L)',
      v_global_template, 'tenant', v_org),
    '42501', NULL, 'a copy does not adopt a template that another tenant named first');
  RETURN NEXT ok(NOT has_function_privilege('authenticated',
      'public.clone_workflow_template_service_v1(uuid,text,uuid,text,jsonb)', 'EXECUTE'),
    'the unauthorized copy helper is not executable by signed-in users');
END;
$test$;

SELECT * FROM pg_temp.run_checks();

SELECT * FROM finish();
ROLLBACK;
