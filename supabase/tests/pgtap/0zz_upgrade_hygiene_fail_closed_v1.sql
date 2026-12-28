-- pgTAP: Upgrade hygiene fail-closed guards, self-healing label validation,
-- workflow freshness (NULL steps_checksum, backfill compatibility, terminal/failure
-- cleanup, authenticated trigger execution), and tenant/client/sender/capability
-- isolation for list_upgrade_notices_v1.

BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

CREATE FUNCTION pg_temp.uh_sign_in(p_user_id uuid)
RETURNS void
LANGUAGE sql
AS $$
  SELECT
    set_config('request.jwt.claim.sub', p_user_id::text, true),
    set_config('request.jwt.claim.role', 'authenticated', true),
    set_config('request.jwt.claims', jsonb_build_object('sub', p_user_id, 'role', 'authenticated')::text, true);
$$;

CREATE FUNCTION pg_temp.uh_sign_out()
RETURNS void
LANGUAGE sql
AS $$
  SELECT
    set_config('request.jwt.claim.sub', '', true),
    set_config('request.jwt.claim.role', '', true),
    set_config('request.jwt.claims', '', true);
$$;

CREATE FUNCTION pg_temp.test_upgrade_hygiene_v1()
RETURNS SETOF text
LANGUAGE plpgsql
AS $test$
DECLARE
  v_org uuid := gen_random_uuid();
  v_org2 uuid := gen_random_uuid();
  v_client1 uuid := gen_random_uuid();
  v_client2 uuid := gen_random_uuid();
  v_client9 uuid := gen_random_uuid();
  v_sender1 uuid := gen_random_uuid();
  v_sender1b uuid := gen_random_uuid();
  v_sender2 uuid := gen_random_uuid();
  u_ops uuid := gen_random_uuid();
  u_ops2 uuid := gen_random_uuid();
  u_driver uuid := gen_random_uuid();
  u_client1 uuid := gen_random_uuid();
  u_client2 uuid := gen_random_uuid();
  u_sender1 uuid := gen_random_uuid();
  u_sender1b uuid := gen_random_uuid();

  v_tpl_null_cs uuid := gen_random_uuid();
  v_tpl_step uuid := gen_random_uuid();
  v_tpl_ver integer;
  v_run_null_cs uuid := gen_random_uuid();
  v_run_step_null_cs uuid := gen_random_uuid();
  v_pinned_cs text;

  v_run_client1 uuid := gen_random_uuid();
  v_run_client2 uuid := gen_random_uuid();
  v_run_sender1 uuid := gen_random_uuid();
  v_run_sender1b uuid := gen_random_uuid();
  v_run_chained uuid := gen_random_uuid();
  v_run_org_only uuid := gen_random_uuid();
  v_run_org2 uuid := gen_random_uuid();
  v_run_close_test uuid := gen_random_uuid();
  v_run_close_step uuid := gen_random_uuid();
  v_wrapper_call uuid := gen_random_uuid();
  v_wrapper_run uuid;

  v_lbl_healthy_v1 uuid := gen_random_uuid();
  v_lbl_broken_v2 uuid := gen_random_uuid();
  v_lbl_stale_bad uuid := gen_random_uuid();
  v_lbl_sectioned uuid := gen_random_uuid();
  v_lbl_empty_section uuid := gen_random_uuid();
  v_lbl_bad_token_floor uuid := gen_random_uuid();
  v_lbl_overlap uuid := gen_random_uuid();
  v_lbl_non_numeric uuid := gen_random_uuid();
  v_lbl_unsectioned_bad_dims uuid := gen_random_uuid();
  v_lbl_max_dims uuid := gen_random_uuid();
  v_lbl_nonfinite_page uuid := gen_random_uuid();
  v_lbl_nonfinite_block uuid := gen_random_uuid();
  v_lbl_malformed_max_with_width uuid := gen_random_uuid();
  v_lbl_client1 uuid := gen_random_uuid();
  v_lbl_client2 uuid := gen_random_uuid();
  v_lbl_sender1 uuid := gen_random_uuid();
  v_lbl_sender1b uuid := gen_random_uuid();
  v_lbl_org2 uuid := gen_random_uuid();

  v_resolved record;
  v_notices jsonb;
  v_wf_ids uuid[];
  v_lbl_ids uuid[];
  v_status text;
  v_rule_version text;
  v_errors jsonb;
BEGIN
  PERFORM pg_temp.uh_sign_out();

  -- 1) Direct execution of internal freshness helpers/triggers stays closed to anon/authenticated.
  RETURN NEXT ok(
    NOT has_function_privilege('anon', 'public.workflow_template_effective_steps_checksum_v1(uuid)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.workflow_template_effective_steps_checksum_v1(uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.workflow_run_template_is_stale_v1(public.workflow_runs)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.workflow_run_template_is_stale_v1(public.workflow_runs)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.workflow_run_pin_template_checksum_v1()', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.workflow_run_pin_template_checksum_v1()', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.guard_workflow_run_step_freshness_v1()', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.guard_workflow_run_step_freshness_v1()', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.invalidate_label_template_validation_v1()', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.invalidate_label_template_validation_v1()', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.list_upgrade_notices_v1(integer)', 'EXECUTE')
    AND has_function_privilege('authenticated', 'public.list_upgrade_notices_v1(integer)', 'EXECUTE'),
    'Internal freshness helpers stay closed to anon/authenticated while list_upgrade_notices_v1 is authenticated-only'
  );

  RETURN NEXT ok(
    (SELECT jsonb_array_length(value->'added') = 2
        AND value->'removed' = '[]'::jsonb
        AND value->'added' @> jsonb_build_array(
          jsonb_build_object('object_kind', 'function',
            'object_id', 'public.guard_workflow_run_step_freshness_v1()'::regprocedure::oid,
            'privilege', 'EXECUTE', 'column_name', NULL),
          jsonb_build_object('object_kind', 'function',
            'object_id', 'public.invalidate_label_template_validation_v1()'::regprocedure::oid,
            'privilege', 'EXECUTE', 'column_name', NULL))
     FROM public.marketplace_review_readback_state_v1
    WHERE key = 'upgrade_hygiene_executor_receipt_v1'),
    'The upgrade-hygiene receipt records exactly the two reviewed executor additions'
  );
  RETURN NEXT is(
    (SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after'),
    (SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name)
       FROM public.ui_rpc_executor_privilege_plan_v1() AS p),
    'The upgrade-hygiene sealed successor plan matches the live executor plan'
  );

  -- 2) Seed isolated organizations, clients, senders, and users.
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug) VALUES
    (v_org, 'Upgrade Hygiene Org 1', 'uh-org1-' || v_org),
    (v_org2, 'Upgrade Hygiene Org 2', 'uh-org2-' || v_org2);
  PERFORM set_config('app.organization_onboarding_source', '', true);

  INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
    (v_client1, v_org, 'UH Client 1', 'uh-c1-' || v_client1, 'active'),
    (v_client2, v_org, 'UH Client 2', 'uh-c2-' || v_client2, 'active'),
    (v_client9, v_org2, 'UH Client 9', 'uh-c9-' || v_client9, 'active');

  INSERT INTO public.senders (id, client_id, name, status) VALUES
    (v_sender1, v_client1, 'UH Sender 1', 'active'),
    (v_sender1b, v_client1, 'UH Sender 1b', 'active'),
    (v_sender2, v_client2, 'UH Sender 2', 'active');

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id) VALUES
    (u_ops, v_org, u_ops || '@example.test', 'Ops 1', 'ops_admin', 'active', 'tenant', NULL),
    (u_ops2, v_org2, u_ops2 || '@example.test', 'Ops 2', 'ops_admin', 'active', 'tenant', NULL),
    (u_driver, v_org, u_driver || '@example.test', 'Driver 1', 'driver', 'active', 'tenant', NULL),
    (u_client1, v_org, u_client1 || '@example.test', 'Client 1 Admin', 'client_admin', 'active', 'client', v_client1),
    (u_client2, v_org, u_client2 || '@example.test', 'Client 2 Admin', 'client_admin', 'active', 'client', v_client2),
    (u_sender1, v_org, u_sender1 || '@example.test', 'Sender 1 User', 'sender_user', 'active', 'sender', v_sender1),
    (u_sender1b, v_org, u_sender1b || '@example.test', 'Sender 1b User', 'sender_user', 'active', 'sender', v_sender1b);

  PERFORM public.provision_rbac_roles_from_templates_v1(v_org, ARRAY['ops_admin'], u_ops);
  PERFORM public.provision_rbac_roles_from_templates_v1(v_org2, ARRAY['ops_admin'], u_ops2);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
  SELECT r.organization_id, u.id, r.id, u.id
  FROM (VALUES (v_org, u_ops), (v_org2, u_ops2)) AS u(org, id)
  JOIN public.rbac_roles r ON r.organization_id = u.org AND r.key = 'ops_admin'
  ON CONFLICT DO NOTHING;

  -- 3) Workflow freshness: template with NULL steps_checksum must still pin a non-null
  --    effective checksum and allow healthy step execution.
  INSERT INTO public.workflow_templates (id, name, version, status, scope_type, scope_id, steps_checksum)
  VALUES (v_tpl_null_cs, 'uh-null-checksum-' || v_tpl_null_cs, 1, 'active', 'global', NULL, NULL);

  INSERT INTO public.workflow_template_steps (
    id, workflow_template_id, sequence_order, operation_name, transition_condition, enabled, handler_key
  )
  VALUES (v_tpl_step, v_tpl_null_cs, 1, 'noop_step', 'always', TRUE, 'workflow_binding_noop');

  -- Force steps_checksum back to NULL after step-insert trigger so NULL steps_checksum is exercised.
  UPDATE public.workflow_templates SET steps_checksum = NULL WHERE id = v_tpl_null_cs;
  SELECT version INTO v_tpl_ver FROM public.workflow_templates WHERE id = v_tpl_null_cs;

  PERFORM set_config('app.workflow_run_id', v_run_null_cs::text, true);
  INSERT INTO public.workflow_runs (
    id, workflow_template_id, workflow_template_version, entry_point, workflow_status, context
  )
  VALUES (
    v_run_null_cs, v_tpl_null_cs, v_tpl_ver, 'manual', 'pending',
    jsonb_build_object('organization_id', v_org, 'trigger_source', 'manual')
  );

  SELECT workflow_template_steps_checksum INTO v_pinned_cs
    FROM public.workflow_runs WHERE id = v_run_null_cs;
  RETURN NEXT ok(
    v_pinned_cs IS NOT NULL AND btrim(v_pinned_cs) <> '',
    'Workflow run pins a non-null effective checksum even when workflow_templates.steps_checksum is NULL'
  );

  INSERT INTO public.workflow_run_steps (
    id, workflow_run_id, workflow_template_step_id, sequence_order, step_status, operation_name, handler_key, max_retries
  )
  VALUES (v_run_step_null_cs, v_run_null_cs, v_tpl_step, 1, 'pending', 'noop_step', 'workflow_binding_noop', 3);

  UPDATE public.workflow_run_steps
     SET step_status = 'in_progress'
   WHERE id = v_run_step_null_cs;
  RETURN NEXT is(
    (SELECT step_status FROM public.workflow_run_steps WHERE id = v_run_step_null_cs),
    'in_progress',
    'Fresh run on template with NULL steps_checksum advances to in_progress'
  );

  -- Outbound bridge runs must use the wrapper's current version. The wrapper step was
  -- repaired by an earlier migration, so a hard-coded version 1 would be stale here.
  PERFORM set_config('app.workflow_run_id', '', true), set_config('app.workflow_run_step_id', '', true);
  INSERT INTO public.outbound_calls(id, call_type, target_type, target_id, method, url, status, context)
  VALUES (v_wrapper_call, 'provider_api', 'provider', gen_random_uuid(), 'POST', 'https://example.test/freshness', 'pending',
    jsonb_build_object('organization_id', v_org));
  SELECT s.workflow_run_id INTO v_wrapper_run
    FROM public.outbound_calls o
    JOIN public.workflow_run_steps s ON s.id = o.workflow_run_step_id
   WHERE o.id = v_wrapper_call;
  RETURN NEXT ok(
    v_wrapper_run IS NOT NULL
    AND NOT public.workflow_run_template_is_stale_v1((SELECT wr FROM public.workflow_runs wr WHERE wr.id = v_wrapper_run))
    AND (SELECT workflow_template_version FROM public.workflow_runs WHERE id = v_wrapper_run) =
        (SELECT version FROM public.workflow_templates WHERE id = '99990000-0000-0000-0000-000000350000'),
    'Automatically attached outbound runs pin the current wrapper template version'
  );

  -- 4) Mutating the template marks the active run stale; forward step transition fails closed
  --    with 40001 while terminal/failure cleanup transitions and close_workflow_run succeed.
  UPDATE public.workflow_templates
     SET version = version + 1,
         steps_checksum = md5('mutated-template-v2')
   WHERE id = v_tpl_null_cs;

  RETURN NEXT ok(
    public.workflow_run_template_is_stale_v1((SELECT wr FROM public.workflow_runs wr WHERE wr.id = v_run_null_cs)),
    'Active run is flagged stale after template changes'
  );

  BEGIN
    UPDATE public.workflow_run_steps
       SET step_status = 'completed'
     WHERE id = v_run_step_null_cs;
    RETURN NEXT ok(FALSE, 'Advancing a stale workflow run step should fail closed with 40001');
  EXCEPTION WHEN SQLSTATE '40001' THEN
    RETURN NEXT ok(TRUE, 'Advancing a stale workflow run step fails closed with SQLSTATE 40001');
  END;

  -- Terminal/failure cleanup on a stale run must be permitted.
  UPDATE public.workflow_run_steps
     SET step_status = 'failed'
   WHERE id = v_run_step_null_cs;
  RETURN NEXT is(
    (SELECT step_status FROM public.workflow_run_steps WHERE id = v_run_step_null_cs),
    'failed',
    'Stale workflow run permits marking step failed during failure cleanup'
  );

  -- Authenticated close_workflow_run cancellation cleanup (setting step_status = skipped/cancelled) succeeds.
  SELECT version INTO v_tpl_ver FROM public.workflow_templates WHERE id = v_tpl_null_cs;
  PERFORM set_config('app.workflow_run_id', v_run_close_test::text, true);
  INSERT INTO public.workflow_runs (
    id, workflow_template_id, workflow_template_version, entry_point, workflow_status, context
  )
  VALUES (
    v_run_close_test, v_tpl_null_cs, v_tpl_ver, 'manual', 'in_progress',
    jsonb_build_object('organization_id', v_org, 'trigger_source', 'manual')
  );
  INSERT INTO public.workflow_run_steps (
    id, workflow_run_id, workflow_template_step_id, sequence_order, step_status, operation_name, handler_key, max_retries
  )
  VALUES (v_run_close_step, v_run_close_test, v_tpl_step, 1, 'pending', 'noop_step', 'workflow_binding_noop', 3);

  UPDATE public.workflow_templates
     SET version = version + 1,
         steps_checksum = md5('mutated-template-v3')
   WHERE id = v_tpl_null_cs;

  PERFORM pg_temp.uh_sign_in(u_ops);
  SET LOCAL ROLE authenticated;
  PERFORM public.close_workflow_run(v_run_close_test, 'cancelled');
  SET LOCAL ROLE postgres;
  PERFORM pg_temp.uh_sign_out();

  RETURN NEXT is(
    (SELECT workflow_status FROM public.workflow_runs WHERE id = v_run_close_test),
    'cancelled',
    'Authenticated close_workflow_run cancels a stale run without permission or freshness failure'
  );
  RETURN NEXT ok(
    NOT public.workflow_run_template_is_stale_v1((SELECT wr FROM public.workflow_runs wr WHERE wr.id = v_run_close_test)),
    'Cancelled workflow run is no longer stale'
  );

  -- 5) Label validation: stamping validation_rule_version on upsert, preserving
  --    validate_label_renderer_config + section containment + token floors + sections_pending,
  --    preserving label_template_specs immutability, invalidating on mutable label_sections
  --    and label_design_tokens UPDATE/DELETE, hardening assert_label_template_published,
  --    and avoiding unsafe numeric casts during revalidation.
  INSERT INTO public.label_template_specs (
    id, organization_id, template_key, version, template_scope_type, template_scope_id, renderer_config, asset_refs
  )
  VALUES (
    v_lbl_healthy_v1, v_org, 'uh_shipping', 1, 'tenant', v_org,
    jsonb_build_object(
      'page', jsonb_build_object('width_inch', 4, 'height_inch', 6, 'margin_inch', 0.1),
      'blocks', jsonb_build_array(
        jsonb_build_object('type', 'text', 'x', 20, 'y', 20, 'max_width', 80, 'font_size', 12)
      )
    ),
    '[]'::jsonb
  );

  -- Simulate an outdated validation_rule_version on an existing row; validate_label_template must overwrite it.
  UPDATE public.label_template_validation
     SET validation_rule_version = 'legacy-v0'
   WHERE template_id = v_lbl_healthy_v1 AND organization_id = v_org;

  PERFORM public.validate_label_template(v_lbl_healthy_v1, v_org, NULL);
  SELECT validation_status, validation_rule_version
    INTO v_status, v_rule_version
    FROM public.label_template_validation
   WHERE template_id = v_lbl_healthy_v1 AND organization_id = v_org;
  RETURN NEXT ok(
    v_status = 'passed' AND v_rule_version = '20261228101000-v1',
    'validate_label_template preserves validate_label_renderer_config (text max_width) and stamps active rule version on ON CONFLICT DO UPDATE'
  );

  -- Immutability of label_template_specs must remain enforced.
  BEGIN
    UPDATE public.label_template_specs
       SET renderer_config = jsonb_build_object(
         'page', jsonb_build_object('width_inch', 4, 'height_inch', 6),
         'blocks', jsonb_build_array()
       )
     WHERE id = v_lbl_healthy_v1 AND organization_id = v_org;
    RETURN NEXT ok(FALSE, 'Updating label_template_specs.renderer_config must be blocked by immutability trigger');
  EXCEPTION WHEN OTHERS THEN
    RETURN NEXT ok(
      SQLERRM LIKE '%immutable%',
      'label_template_specs remains immutable on UPDATE'
    );
  END;

  -- Overlap detection from validate_label_renderer_config must be enforced.
  INSERT INTO public.label_template_specs (
    id, organization_id, template_key, version, template_scope_type, template_scope_id, renderer_config, asset_refs
  )
  VALUES (
    v_lbl_overlap, v_org, 'uh_overlap', 1, 'tenant', v_org,
    jsonb_build_object(
      'page', jsonb_build_object('width_inch', 4, 'height_inch', 6),
      'blocks', jsonb_build_array(
        jsonb_build_object('type', 'text', 'x', 20, 'y', 20, 'width', 80, 'height', 20),
        jsonb_build_object('type', 'text', 'x', 40, 'y', 25, 'width', 80, 'height', 20)
      )
    ),
    '[]'::jsonb
  );
  SELECT validation_status, validation_errors
    INTO v_status, v_errors
    FROM public.label_template_validation
   WHERE template_id = v_lbl_overlap AND organization_id = v_org;
  RETURN NEXT ok(
    v_status = 'failed'
    AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_errors) e WHERE e->>'code' = 'blocks_overlap'
    ),
    'validate_label_template preserves validate_label_renderer_config overlap detection'
  );

  -- Non-numeric font_size/token values must not throw 22P02 during validation/revalidation.
  INSERT INTO public.label_template_specs (
    id, organization_id, template_key, version, template_scope_type, template_scope_id, renderer_config, asset_refs
  )
  VALUES (
    v_lbl_non_numeric, v_org, 'uh_non_numeric', 1, 'tenant', v_org,
    jsonb_build_object(
      'page', jsonb_build_object('width_pt', 288, 'height_pt', 432),
      'blocks', jsonb_build_array(
        jsonb_build_object('type', 'text', 'x', 20, 'y', 20, 'width', 80, 'height', 20, 'font_size', 'auto')
      )
    ),
    '[]'::jsonb
  );
  INSERT INTO public.label_design_tokens (organization_id, template_id, token_key, token_type, value)
  VALUES (v_org, v_lbl_non_numeric, 'min_font_size', 'font_size', '10'::jsonb);
  SELECT validation_status, validation_errors
    INTO v_status, v_errors
    FROM public.label_template_validation
   WHERE template_id = v_lbl_non_numeric AND organization_id = v_org;
  RETURN NEXT ok(
    v_status = 'failed'
    AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_errors) e WHERE e->>'code' = 'font_size_invalid'
    ),
    'Non-numeric font_size fails closed with font_size_invalid instead of crashing with 22P02'
  );

  -- Explicit malformed width/height values on an unsectioned text block must fail closed
  -- through the same validate_label_template runtime path used by template inserts.
  INSERT INTO public.label_template_specs (
    id, organization_id, template_key, version, template_scope_type, template_scope_id, renderer_config, asset_refs
  )
  VALUES (
    v_lbl_unsectioned_bad_dims, v_org, 'uh_unsectioned_bad_dims', 1, 'tenant', v_org,
    jsonb_build_object(
      'page', jsonb_build_object('width_pt', 288, 'height_pt', 432),
      'blocks', jsonb_build_array(
        jsonb_build_object('type', 'text', 'x', 20, 'y', 20, 'width', 'auto', 'height', 'auto')
      )
    ),
    '[]'::jsonb
  );
  PERFORM public.validate_label_template(v_lbl_unsectioned_bad_dims, v_org, NULL);
  SELECT validation_status, validation_errors
    INTO v_status, v_errors
    FROM public.label_template_validation
   WHERE template_id = v_lbl_unsectioned_bad_dims AND organization_id = v_org;
  RETURN NEXT ok(
    v_status = 'failed'
    AND (SELECT count(*) FROM jsonb_array_elements(v_errors) e WHERE e->>'code' = 'block_dim_invalid') = 2,
    'Unsectioned text width/height auto values fail closed in validate_label_template'
  );
  BEGIN
    PERFORM public.assert_label_template_published(v_lbl_unsectioned_bad_dims, v_org);
    RETURN NEXT ok(FALSE, 'assert_label_template_published must reject unsectioned text auto dimensions');
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    RETURN NEXT ok(TRUE, 'assert_label_template_published fails closed on unsectioned text auto dimensions');
  END;

  -- Explicit max_width/max_height dimensions use the same positive-finite rule
  -- as validate_label_renderer_config, including the publish exception path.
  INSERT INTO public.label_template_specs (
    id, organization_id, template_key, version, template_scope_type, template_scope_id, renderer_config, asset_refs
  )
  VALUES (
    v_lbl_max_dims, v_org, 'uh_max_dims', 1, 'tenant', v_org,
    jsonb_build_object(
      'page', jsonb_build_object('width_pt', 288, 'height_pt', 432),
      'blocks', jsonb_build_array(
        jsonb_build_object('type', 'text', 'x', 20, 'y', 20, 'max_width', 'auto', 'max_height', -5)
      )
    ),
    '[]'::jsonb
  );
  PERFORM public.validate_label_template(v_lbl_max_dims, v_org, NULL);
  SELECT validation_status, validation_errors
    INTO v_status, v_errors
    FROM public.label_template_validation
   WHERE template_id = v_lbl_max_dims AND organization_id = v_org;
  RETURN NEXT ok(
    v_status = 'failed'
    AND (SELECT count(*) FROM jsonb_array_elements(v_errors) e WHERE e->>'code' = 'block_dim_invalid') = 2,
    'validate_label_template rejects malformed text max_width/max_height values'
  );
  BEGIN
    PERFORM public.assert_label_template_published(v_lbl_max_dims, v_org);
    RETURN NEXT ok(FALSE, 'assert_label_template_published must reject malformed text max_width/max_height values');
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    RETURN NEXT ok(TRUE, 'assert_label_template_published fails closed on malformed text max_width/max_height values');
  END;

  -- Non-finite page and block values must fail through both validator and publish gate,
  -- without numeric overflow or JSONB materialization errors.
  INSERT INTO public.label_template_specs (
    id, organization_id, template_key, version, template_scope_type, template_scope_id, renderer_config, asset_refs
  )
  VALUES (
    v_lbl_nonfinite_page, v_org, 'uh_nonfinite_page', 1, 'tenant', v_org,
    jsonb_build_object(
      'page', jsonb_build_object('width_pt', 'NaN', 'height_pt', 432),
      'blocks', jsonb_build_array(
        jsonb_build_object('type', 'text', 'x', 20, 'y', 20, 'width', 80, 'height', 20)
      )
    ),
    '[]'::jsonb
  );
  PERFORM public.validate_label_template(v_lbl_nonfinite_page, v_org, NULL);
  SELECT validation_status INTO v_status
    FROM public.label_template_validation
   WHERE template_id = v_lbl_nonfinite_page AND organization_id = v_org;
  RETURN NEXT is(v_status, 'failed', 'validate_label_template rejects NaN page dimensions');
  BEGIN
    PERFORM public.assert_label_template_published(v_lbl_nonfinite_page, v_org);
    RETURN NEXT ok(FALSE, 'assert_label_template_published must reject NaN page dimensions');
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    RETURN NEXT ok(TRUE, 'assert_label_template_published fails closed on NaN page dimensions');
  END;

  INSERT INTO public.label_template_specs (
    id, organization_id, template_key, version, template_scope_type, template_scope_id, renderer_config, asset_refs
  )
  VALUES (
    v_lbl_nonfinite_block, v_org, 'uh_nonfinite_block', 1, 'tenant', v_org,
    jsonb_build_object(
      'page', jsonb_build_object('width_pt', 288, 'height_pt', 432),
      'blocks', jsonb_build_array(
        jsonb_build_object('type', 'text', 'x', 'Infinity', 'y', 20, 'width', 80, 'font_size', 'NaN', 'max_height', 'Infinity')
      )
    ),
    '[]'::jsonb
  );
  PERFORM public.validate_label_template(v_lbl_nonfinite_block, v_org, NULL);
  SELECT validation_status INTO v_status
    FROM public.label_template_validation
   WHERE template_id = v_lbl_nonfinite_block AND organization_id = v_org;
  RETURN NEXT ok(
    v_status = 'failed'
    AND (SELECT count(*) FROM jsonb_array_elements((SELECT validation_errors FROM public.label_template_validation WHERE template_id = v_lbl_nonfinite_block AND organization_id = v_org)) e WHERE e->>'code' IN ('block_coordinate_invalid', 'font_size_invalid', 'block_dim_invalid')) >= 3,
    'validate_label_template rejects Infinity coordinates, NaN font_size, and Infinity max_height'
  );
  BEGIN
    PERFORM public.assert_label_template_published(v_lbl_nonfinite_block, v_org);
    RETURN NEXT ok(FALSE, 'assert_label_template_published must reject non-finite block fields');
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    RETURN NEXT ok(TRUE, 'assert_label_template_published fails closed on non-finite block fields');
  END;

  INSERT INTO public.label_template_specs (
    id, organization_id, template_key, version, template_scope_type, template_scope_id, renderer_config, asset_refs
  )
  VALUES (
    v_lbl_malformed_max_with_width, v_org, 'uh_malformed_max_with_width', 1, 'tenant', v_org,
    jsonb_build_object(
      'page', jsonb_build_object('width_pt', 288, 'height_pt', 432),
      'blocks', jsonb_build_array(
        jsonb_build_object('type', 'text', 'x', 20, 'y', 20, 'width', 80, 'max_width', 'auto', 'height', 20)
      )
    ),
    '[]'::jsonb
  );
  PERFORM public.validate_label_template(v_lbl_malformed_max_with_width, v_org, NULL);
  SELECT validation_status INTO v_status
    FROM public.label_template_validation
   WHERE template_id = v_lbl_malformed_max_with_width AND organization_id = v_org;
  RETURN NEXT is(v_status, 'failed', 'validate_label_template rejects malformed max_width when width is present');
  BEGIN
    PERFORM public.assert_label_template_published(v_lbl_malformed_max_with_width, v_org);
    RETURN NEXT ok(FALSE, 'assert_label_template_published must reject malformed max_width when width is present');
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    RETURN NEXT ok(TRUE, 'assert_label_template_published fails closed on malformed max_width when width is present');
  END;

  -- Malformed design-token floor values (e.g., min_font_size:'invalid', barcode_min_module_width:'bad',
  -- barcode_min_height:0) must fail closed rather than silently allowing below-floor templates to pass.
  INSERT INTO public.label_template_specs (
    id, organization_id, template_key, version, template_scope_type, template_scope_id, renderer_config, asset_refs
  )
  VALUES (
    v_lbl_bad_token_floor, v_org, 'uh_bad_token_floor', 1, 'tenant', v_org,
    jsonb_build_object(
      'page', jsonb_build_object('width_inch', 4, 'height_inch', 6),
      'blocks', jsonb_build_array(
        jsonb_build_object('type', 'text', 'x', 20, 'y', 20, 'width', 80, 'height', 20, 'font_size', 4),
        jsonb_build_object('type', 'barcode', 'x', 20, 'y', 60, 'width', 80, 'height', 10, 'module_width', 0.1)
      )
    ),
    '[]'::jsonb
  );
  INSERT INTO public.label_design_tokens (organization_id, template_id, token_key, token_type, value)
  VALUES (v_org, v_lbl_bad_token_floor, 'min_font_size', 'font_size', '"invalid"'::jsonb);
  SELECT validation_status, validation_errors
    INTO v_status, v_errors
    FROM public.label_template_validation
   WHERE template_id = v_lbl_bad_token_floor AND organization_id = v_org;
  RETURN NEXT ok(
    v_status = 'failed'
    AND EXISTS (
      SELECT 1
        FROM jsonb_array_elements(v_errors) e
       WHERE e->>'code' = 'design_token_invalid'
         AND e->>'token_key' = 'min_font_size'
    ),
    'Malformed min_font_size design token fails closed with design_token_invalid instead of bypassing floor check'
  );
  BEGIN
    PERFORM public.assert_label_template_published(v_lbl_bad_token_floor, v_org);
    RETURN NEXT ok(FALSE, 'assert_label_template_published must reject template with malformed min_font_size token');
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    RETURN NEXT ok(TRUE, 'assert_label_template_published fails closed on malformed min_font_size token');
  END;

  -- Sibling barcode floor tokens: malformed barcode_min_module_width and non-positive barcode_min_height also fail closed.
  DELETE FROM public.label_design_tokens
   WHERE template_id = v_lbl_bad_token_floor AND organization_id = v_org;
  INSERT INTO public.label_design_tokens (organization_id, template_id, token_key, token_type, value)
  VALUES
    (v_org, v_lbl_bad_token_floor, 'barcode_min_module_width', 'barcode_min_width', '"bad"'::jsonb),
    (v_org, v_lbl_bad_token_floor, 'barcode_min_height', 'barcode_min_height', '0'::jsonb);
  SELECT validation_status, validation_errors
    INTO v_status, v_errors
    FROM public.label_template_validation
   WHERE template_id = v_lbl_bad_token_floor AND organization_id = v_org;
  RETURN NEXT ok(
    v_status = 'failed'
    AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_errors) e
       WHERE e->>'code' = 'design_token_invalid' AND e->>'token_key' = 'barcode_min_module_width'
    )
    AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_errors) e
       WHERE e->>'code' = 'design_token_invalid' AND e->>'token_key' = 'barcode_min_height'
    ),
    'Malformed barcode_min_module_width and non-positive barcode_min_height design tokens fail closed'
  );
  BEGIN
    PERFORM public.assert_label_template_published(v_lbl_bad_token_floor, v_org);
    RETURN NEXT ok(FALSE, 'assert_label_template_published must reject template with malformed barcode floor tokens');
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    RETURN NEXT ok(TRUE, 'assert_label_template_published fails closed on malformed barcode floor tokens');
  END;

  -- Present empty section_key:'' must preserve sectioned contract (sections_pending without section rows,
  -- and section_missing once any section row exists).
  INSERT INTO public.label_template_specs (
    id, organization_id, template_key, version, template_scope_type, template_scope_id, renderer_config, asset_refs
  )
  VALUES (
    v_lbl_empty_section, v_org, 'uh_empty_section', 1, 'tenant', v_org,
    jsonb_build_object(
      'page', jsonb_build_object('width_inch', 4, 'height_inch', 6),
      'blocks', jsonb_build_array(
        jsonb_build_object('type', 'text', 'x', 20, 'y', 20, 'width', 50, 'height', 20, 'section_key', '')
      )
    ),
    '[]'::jsonb
  );
  SELECT validation_status, validation_errors
    INTO v_status, v_errors
    FROM public.label_template_validation
   WHERE template_id = v_lbl_empty_section AND organization_id = v_org;
  RETURN NEXT ok(
    v_status = 'pending'
    AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_errors) e WHERE e->>'code' = 'sections_pending'
    ),
    'Present empty section_key:'''' keeps template pending with sections_pending when no section rows exist'
  );
  BEGIN
    PERFORM public.assert_label_template_published(v_lbl_empty_section, v_org);
    RETURN NEXT ok(FALSE, 'assert_label_template_published must reject template with empty section_key and no sections');
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    RETURN NEXT ok(TRUE, 'assert_label_template_published fails closed on empty section_key without sections');
  END;

  INSERT INTO public.label_sections (
    organization_id, template_id, section_key, x, y, width, height, padding_top, padding_right, padding_bottom, padding_left
  )
  VALUES (v_org, v_lbl_empty_section, 'header', 10, 10, 100, 40, 2, 2, 2, 2);
  SELECT validation_status, validation_errors
    INTO v_status, v_errors
    FROM public.label_template_validation
   WHERE template_id = v_lbl_empty_section AND organization_id = v_org;
  RETURN NEXT ok(
    v_status = 'failed'
    AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_errors) e WHERE e->>'code' = 'section_missing'
    ),
    'Present empty section_key:'''' fails closed with section_missing once label_sections rows exist'
  );
  BEGIN
    PERFORM public.assert_label_template_published(v_lbl_empty_section, v_org);
    RETURN NEXT ok(FALSE, 'assert_label_template_published must reject template with empty section_key even after section insert');
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    RETURN NEXT ok(TRUE, 'assert_label_template_published fails closed on empty section_key with sections present');
  END;

  -- Sectioned template: sections_pending before sections exist, then passed after insert,
  -- then invalidated on label_sections UPDATE/DELETE and label_design_tokens UPDATE/DELETE.
  INSERT INTO public.label_template_specs (
    id, organization_id, template_key, version, template_scope_type, template_scope_id, renderer_config, asset_refs
  )
  VALUES (
    v_lbl_sectioned, v_org, 'uh_sectioned', 1, 'tenant', v_org,
    jsonb_build_object(
      'page', jsonb_build_object('width_inch', 4, 'height_inch', 6),
      'blocks', jsonb_build_array(
        jsonb_build_object('type', 'text', 'x', 20, 'y', 20, 'width', 50, 'height', 20, 'font_size', 12, 'section_key', 'header')
      )
    ),
    '[]'::jsonb
  );
  SELECT validation_status, validation_errors
    INTO v_status, v_errors
    FROM public.label_template_validation
   WHERE template_id = v_lbl_sectioned AND organization_id = v_org;
  RETURN NEXT ok(
    v_status = 'pending'
    AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_errors) e WHERE e->>'code' = 'sections_pending'
    ),
    'Sectioned template without label_sections records pending with sections_pending'
  );

  BEGIN
    PERFORM public.assert_label_template_published(v_lbl_sectioned, v_org);
    RETURN NEXT ok(FALSE, 'assert_label_template_published must reject sections_pending template');
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    RETURN NEXT ok(TRUE, 'assert_label_template_published fails closed while sections_pending');
  END;

  INSERT INTO public.label_sections (
    organization_id, template_id, section_key, x, y, width, height, padding_top, padding_right, padding_bottom, padding_left
  )
  VALUES (v_org, v_lbl_sectioned, 'header', 10, 10, 100, 40, 2, 2, 2, 2);

  RETURN NEXT is(
    (SELECT validation_status FROM public.label_template_validation WHERE template_id = v_lbl_sectioned AND organization_id = v_org),
    'passed',
    'Inserting matching label_sections revalidates sectioned template to passed'
  );

  -- Updating mutable label_sections to shrink bounds invalidates cache to pending, and revalidation fails closed.
  UPDATE public.label_sections
     SET width = 30
   WHERE template_id = v_lbl_sectioned AND organization_id = v_org AND section_key = 'header';

  RETURN NEXT is(
    (SELECT validation_status FROM public.label_template_validation WHERE template_id = v_lbl_sectioned AND organization_id = v_org),
    'pending',
    'Updating label_sections invalidates label_template_validation cache to pending'
  );

  BEGIN
    PERFORM public.assert_label_template_published(v_lbl_sectioned, v_org);
    RETURN NEXT ok(FALSE, 'assert_label_template_published must fail closed after section shrinks below block');
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    RETURN NEXT ok(
      SQLERRM LIKE '%block_outside_section%',
      'assert_label_template_published revalidates invalidated section change and fails closed on block_outside_section'
    );
  END;

  -- Restoring section width invalidates to pending and revalidation passes again.
  UPDATE public.label_sections
     SET width = 100
   WHERE template_id = v_lbl_sectioned AND organization_id = v_org AND section_key = 'header';
  RETURN NEXT is(
    (SELECT validation_status FROM public.label_template_validation WHERE template_id = v_lbl_sectioned AND organization_id = v_org),
    'pending',
    'Restoring label_sections invalidates validation cache to pending'
  );
  PERFORM public.assert_label_template_published(v_lbl_sectioned, v_org);
  RETURN NEXT is(
    (SELECT validation_status FROM public.label_template_validation WHERE template_id = v_lbl_sectioned AND organization_id = v_org),
    'passed',
    'assert_label_template_published revalidates restored section to passed'
  );

  -- Mutable label_design_tokens UPDATE/DELETE invalidates cache and enforces token floors.
  INSERT INTO public.label_design_tokens (organization_id, template_id, token_key, token_type, value)
  VALUES (v_org, v_lbl_sectioned, 'min_font_size', 'font_size', '10'::jsonb);
  RETURN NEXT is(
    (SELECT validation_status FROM public.label_template_validation WHERE template_id = v_lbl_sectioned AND organization_id = v_org),
    'passed',
    'Inserting satisfied min_font_size token keeps template passed'
  );

  UPDATE public.label_design_tokens
     SET value = '16'::jsonb
   WHERE template_id = v_lbl_sectioned AND organization_id = v_org AND token_key = 'min_font_size';
  RETURN NEXT is(
    (SELECT validation_status FROM public.label_template_validation WHERE template_id = v_lbl_sectioned AND organization_id = v_org),
    'pending',
    'Updating label_design_tokens invalidates validation cache to pending'
  );

  BEGIN
    PERFORM public.assert_label_template_published(v_lbl_sectioned, v_org);
    RETURN NEXT ok(FALSE, 'assert_label_template_published must fail closed when updated min_font_size exceeds block font_size');
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    RETURN NEXT ok(
      SQLERRM LIKE '%font_size_below_min%',
      'assert_label_template_published revalidates updated token and fails closed on font_size_below_min'
    );
  END;

  DELETE FROM public.label_design_tokens
   WHERE template_id = v_lbl_sectioned AND organization_id = v_org AND token_key = 'min_font_size';
  RETURN NEXT is(
    (SELECT validation_status FROM public.label_template_validation WHERE template_id = v_lbl_sectioned AND organization_id = v_org),
    'pending',
    'Deleting label_design_tokens invalidates validation cache to pending'
  );
  PERFORM public.assert_label_template_published(v_lbl_sectioned, v_org);
  RETURN NEXT is(
    (SELECT validation_status FROM public.label_template_validation WHERE template_id = v_lbl_sectioned AND organization_id = v_org),
    'passed',
    'assert_label_template_published revalidates after token delete to passed'
  );

  -- Deleting label_sections invalidates to pending and revalidation returns sections_pending (fails closed).
  DELETE FROM public.label_sections
   WHERE template_id = v_lbl_sectioned AND organization_id = v_org AND section_key = 'header';
  RETURN NEXT is(
    (SELECT validation_status FROM public.label_template_validation WHERE template_id = v_lbl_sectioned AND organization_id = v_org),
    'pending',
    'Deleting label_sections invalidates validation cache to pending'
  );
  BEGIN
    PERFORM public.assert_label_template_published(v_lbl_sectioned, v_org);
    RETURN NEXT ok(FALSE, 'assert_label_template_published must fail closed after deleting all sections');
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    RETURN NEXT ok(TRUE, 'assert_label_template_published fails closed after deleting all sections');
  END;

  -- Hardened assert_label_template_published text-only exception regressions:
  -- empty errors, missing code, non-text block, or negative text dim must fail closed;
  -- only explicit text-block omitted-dim block_dim_invalid errors under active rule version pass.
  UPDATE public.label_template_validation
     SET validation_status = 'failed',
         validation_errors = '[]'::jsonb,
         validation_rule_version = '20261228101000-v1'
   WHERE template_id = v_lbl_healthy_v1 AND organization_id = v_org;
  BEGIN
    PERFORM public.assert_label_template_published(v_lbl_healthy_v1, v_org);
    RETURN NEXT ok(FALSE, 'assert_label_template_published must reject failed row with empty validation_errors');
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    RETURN NEXT ok(TRUE, 'assert_label_template_published fails closed on failed row with empty validation_errors');
  END;

  UPDATE public.label_template_validation
     SET validation_status = 'failed',
         validation_errors = '[{"block":{"type":"text"}}]'::jsonb,
         validation_rule_version = '20261228101000-v1'
   WHERE template_id = v_lbl_healthy_v1 AND organization_id = v_org;
  BEGIN
    PERFORM public.assert_label_template_published(v_lbl_healthy_v1, v_org);
    RETURN NEXT ok(FALSE, 'assert_label_template_published must reject malformed error missing code');
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    RETURN NEXT ok(TRUE, 'assert_label_template_published fails closed on malformed error missing code');
  END;

  UPDATE public.label_template_validation
     SET validation_status = 'failed',
         validation_errors = '[{"code":"block_dim_invalid","block":{"type":"text","width":-5}}]'::jsonb,
         validation_rule_version = '20261228101000-v1'
   WHERE template_id = v_lbl_healthy_v1 AND organization_id = v_org;
  BEGIN
    PERFORM public.assert_label_template_published(v_lbl_healthy_v1, v_org);
    RETURN NEXT ok(FALSE, 'assert_label_template_published must reject negative text block width');
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    RETURN NEXT ok(TRUE, 'assert_label_template_published fails closed on negative text block width');
  END;

  UPDATE public.label_template_validation
     SET validation_status = 'failed',
         validation_errors = '[{"code":"block_dim_invalid","block":{"type":"text","width":"auto","height":20}}]'::jsonb,
         validation_rule_version = '20261228101000-v1'
   WHERE template_id = v_lbl_healthy_v1 AND organization_id = v_org;
  BEGIN
    PERFORM public.assert_label_template_published(v_lbl_healthy_v1, v_org);
    RETURN NEXT ok(FALSE, 'assert_label_template_published must reject malformed text width auto');
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    RETURN NEXT ok(TRUE, 'assert_label_template_published fails closed on malformed text width auto');
  END;

  UPDATE public.label_template_validation
     SET validation_status = 'failed',
         validation_errors = '[{"code":"block_dim_invalid","block":{"type":"text","width":80,"height":"auto"}}]'::jsonb,
         validation_rule_version = '20261228101000-v1'
   WHERE template_id = v_lbl_healthy_v1 AND organization_id = v_org;
  BEGIN
    PERFORM public.assert_label_template_published(v_lbl_healthy_v1, v_org);
    RETURN NEXT ok(FALSE, 'assert_label_template_published must reject malformed text height auto');
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    RETURN NEXT ok(TRUE, 'assert_label_template_published fails closed on malformed text height auto');
  END;

  UPDATE public.label_template_validation
     SET validation_status = 'failed',
         validation_errors = '[{"code":"block_dim_invalid","block":{"type":"text","width":"auto","height":"auto"}}]'::jsonb,
         validation_rule_version = '20261228101000-v1'
   WHERE template_id = v_lbl_healthy_v1 AND organization_id = v_org;
  BEGIN
    PERFORM public.assert_label_template_published(v_lbl_healthy_v1, v_org);
    RETURN NEXT ok(FALSE, 'assert_label_template_published must reject malformed text width/height auto');
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    RETURN NEXT ok(TRUE, 'assert_label_template_published fails closed on malformed text width/height auto');
  END;

  UPDATE public.label_template_validation
     SET validation_status = 'failed',
         validation_errors = '[{"code":"block_dim_invalid","block":{"type":"text","width":"NaN"}}]'::jsonb,
         validation_rule_version = '20261228101000-v1'
   WHERE template_id = v_lbl_healthy_v1 AND organization_id = v_org;
  BEGIN
    PERFORM public.assert_label_template_published(v_lbl_healthy_v1, v_org);
    RETURN NEXT ok(FALSE, 'assert_label_template_published must reject non-finite text block width NaN');
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    RETURN NEXT ok(TRUE, 'assert_label_template_published fails closed on non-finite text block width NaN');
  END;

  UPDATE public.label_template_validation
     SET validation_status = 'failed',
         validation_errors = '[{"code":"block_dim_invalid","block":{"type":"text","max_width":-5}}]'::jsonb,
         validation_rule_version = '20261228101000-v1'
   WHERE template_id = v_lbl_healthy_v1 AND organization_id = v_org;
  BEGIN
    PERFORM public.assert_label_template_published(v_lbl_healthy_v1, v_org);
    RETURN NEXT ok(FALSE, 'assert_label_template_published must reject non-positive text max_width');
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    RETURN NEXT ok(TRUE, 'assert_label_template_published fails closed on non-positive text max_width');
  END;

  UPDATE public.label_template_validation
     SET validation_status = 'failed',
         validation_errors = '[{"code":"block_dim_invalid","block":{"type":"text","max_height":"auto"}}]'::jsonb,
         validation_rule_version = '20261228101000-v1'
   WHERE template_id = v_lbl_healthy_v1 AND organization_id = v_org;
  BEGIN
    PERFORM public.assert_label_template_published(v_lbl_healthy_v1, v_org);
    RETURN NEXT ok(FALSE, 'assert_label_template_published must reject malformed text max_height');
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    RETURN NEXT ok(TRUE, 'assert_label_template_published fails closed on malformed text max_height');
  END;

  UPDATE public.label_template_validation
     SET validation_status = 'failed',
         validation_errors = '[{"code":"block_dim_invalid","block":{"type":"text","x":20,"y":20,"width":80}}]'::jsonb,
         validation_rule_version = '20261228101000-v1'
   WHERE template_id = v_lbl_healthy_v1 AND organization_id = v_org;
  PERFORM public.assert_label_template_published(v_lbl_healthy_v1, v_org);
  RETURN NEXT ok(TRUE, 'assert_label_template_published allows text-only block_dim_invalid with valid positive width and omitted height');

  UPDATE public.label_template_validation
     SET validation_status = 'failed',
         validation_errors = '[{"code":"block_dim_invalid","block":{"type":"text","x":20,"y":20}}]'::jsonb,
         validation_rule_version = '20261228101000-v1'
   WHERE template_id = v_lbl_healthy_v1 AND organization_id = v_org;
  PERFORM public.assert_label_template_published(v_lbl_healthy_v1, v_org);
  RETURN NEXT ok(TRUE, 'assert_label_template_published allows explicit text-only omitted-dim block_dim_invalid under active rule version');

  UPDATE public.label_template_validation
     SET validation_status = 'failed',
         validation_errors = '[{"code":"block_dim_invalid","block":{"type":"text","x":20,"y":20,"height":20,"max_height":24}}]'::jsonb,
         validation_rule_version = '20261228101000-v1'
   WHERE template_id = v_lbl_healthy_v1 AND organization_id = v_org;
  PERFORM public.assert_label_template_published(v_lbl_healthy_v1, v_org);
  RETURN NEXT ok(TRUE, 'assert_label_template_published restores the symmetric omitted-width OR path');

  UPDATE public.label_template_validation
     SET validation_status = 'failed',
         validation_errors = '[{"code":"block_dim_invalid","block":{"type":"text","x":20,"y":20,"max_width":80,"max_height":24}}]'::jsonb,
         validation_rule_version = '20261228101000-v1'
   WHERE template_id = v_lbl_healthy_v1 AND organization_id = v_org;
  PERFORM public.assert_label_template_published(v_lbl_healthy_v1, v_org);
  RETURN NEXT ok(TRUE, 'assert_label_template_published accepts positive finite max dimensions with omitted base dimensions');

  -- Revalidate healthy v1 cleanly back to passed before resolve_label_template tests.
  PERFORM public.validate_label_template(v_lbl_healthy_v1, v_org, NULL);

  -- Add an invalid v2 alongside stale healthy v1; resolve_label_template (latest) must still resolve healthy v1.
  INSERT INTO public.label_template_specs (
    id, organization_id, template_key, version, template_scope_type, template_scope_id, renderer_config, asset_refs
  )
  VALUES (
    v_lbl_broken_v2, v_org, 'uh_shipping', 2, 'tenant', v_org,
    jsonb_build_object(
      'page', jsonb_build_object('width_inch', 4, 'height_inch', 6),
      'blocks', jsonb_build_array(
        jsonb_build_object('type', 'barcode', 'x', 500, 'y', 500, 'width', 40, 'height', 20)
      )
    ),
    '[]'::jsonb
  );

  -- Mark healthy v1 with a stale rule version to prove resolve_label_template revalidates rather than breaking.
  UPDATE public.label_template_validation
     SET validation_rule_version = 'legacy-v0'
   WHERE template_id = v_lbl_healthy_v1 AND organization_id = v_org;

  -- Broken template falsely marked passed under an old rule version must NOT bypass resolve_label_template.
  INSERT INTO public.label_template_specs (
    id, organization_id, template_key, version, template_scope_type, template_scope_id, renderer_config, asset_refs
  )
  VALUES (
    v_lbl_stale_bad, v_org, 'uh_stale_bad', 1, 'tenant', v_org,
    jsonb_build_object(
      'page', jsonb_build_object('width_inch', 4, 'height_inch', 6),
      'blocks', jsonb_build_array(
        jsonb_build_object('type', 'barcode', 'x', 500, 'y', 500, 'width', 40, 'height', 20)
      )
    ),
    '[]'::jsonb
  );
  UPDATE public.label_template_validation
     SET validation_status = 'passed',
         validation_errors = '[]'::jsonb,
         validation_rule_version = 'legacy-v0'
   WHERE template_id = v_lbl_stale_bad AND organization_id = v_org;

  PERFORM public.upsert_settings_value_v1(
    'label_design', 'tenant', v_org,
    jsonb_build_object(
      'templates', jsonb_build_object(
        'shipping', jsonb_build_object('template_key', 'uh_shipping'),
        'bad_label', jsonb_build_object('template_key', 'uh_stale_bad')
      )
    ),
    1, 'pgtap: upgrade hygiene label template rule version check'
  );

  SELECT * INTO v_resolved
    FROM public.resolve_label_template(v_org, NULL, NULL, 'shipping')
   LIMIT 1;
  RETURN NEXT is(
    v_resolved.template_id,
    v_lbl_healthy_v1,
    'resolve_label_template revalidates stale healthy v1 even when newer v2 is invalid'
  );
  RETURN NEXT is(
    (SELECT validation_rule_version FROM public.label_template_validation WHERE template_id = v_lbl_healthy_v1 AND organization_id = v_org),
    '20261228101000-v1',
    'resolve_label_template upgrades validation_rule_version after revalidating healthy template'
  );

  BEGIN
    PERFORM * FROM public.resolve_label_template(v_org, NULL, NULL, 'bad_label');
    RETURN NEXT ok(FALSE, 'resolve_label_template must reject broken template with stale passed cache');
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    RETURN NEXT ok(TRUE, 'resolve_label_template revalidates stale passed cache and fails closed on invalid template');
  END;

  -- 6) list_upgrade_notices_v1 isolation: tenant, client, sender, chained-run, and capability boundaries.
  UPDATE public.workflow_runs SET workflow_status = 'cancelled' WHERE id = v_run_null_cs;

  SELECT version INTO v_tpl_ver FROM public.workflow_templates WHERE id = v_tpl_null_cs;

  PERFORM set_config('app.workflow_run_id', v_run_client1::text, true);
  INSERT INTO public.workflow_runs (id, workflow_template_id, workflow_template_version, entry_point, workflow_status, context)
  VALUES (v_run_client1, v_tpl_null_cs, v_tpl_ver, 'manual', 'in_progress',
    jsonb_build_object('organization_id', v_org, 'client_id', v_client1, 'trigger_source', 'manual'));

  PERFORM set_config('app.workflow_run_id', v_run_client2::text, true);
  INSERT INTO public.workflow_runs (id, workflow_template_id, workflow_template_version, entry_point, workflow_status, context)
  VALUES (v_run_client2, v_tpl_null_cs, v_tpl_ver, 'manual', 'in_progress',
    jsonb_build_object('organization_id', v_org, 'client_id', v_client2, 'trigger_source', 'manual'));

  PERFORM set_config('app.workflow_run_id', v_run_sender1::text, true);
  INSERT INTO public.workflow_runs (id, workflow_template_id, workflow_template_version, entry_point, workflow_status, context)
  VALUES (v_run_sender1, v_tpl_null_cs, v_tpl_ver, 'manual', 'in_progress',
    jsonb_build_object('organization_id', v_org, 'client_id', v_client1, 'sender_id', v_sender1, 'trigger_source', 'manual'));

  PERFORM set_config('app.workflow_run_id', v_run_sender1b::text, true);
  INSERT INTO public.workflow_runs (id, workflow_template_id, workflow_template_version, entry_point, workflow_status, context)
  VALUES (v_run_sender1b, v_tpl_null_cs, v_tpl_ver, 'manual', 'in_progress',
    jsonb_build_object('organization_id', v_org, 'sender_id', v_sender1b, 'trigger_source', 'manual'));

  PERFORM set_config('app.workflow_run_id', v_run_chained::text, true);
  INSERT INTO public.workflow_runs (id, workflow_template_id, workflow_template_version, entry_point, workflow_status, context)
  VALUES (v_run_chained, v_tpl_null_cs, v_tpl_ver, 'manual', 'in_progress',
    jsonb_build_object('organization_id', v_org, 'client_id', v_client1, 'trigger_source', 'workflow_run_trigger'));

  PERFORM set_config('app.workflow_run_id', v_run_org_only::text, true);
  INSERT INTO public.workflow_runs (id, workflow_template_id, workflow_template_version, entry_point, workflow_status, context)
  VALUES (v_run_org_only, v_tpl_null_cs, v_tpl_ver, 'manual', 'in_progress',
    jsonb_build_object('organization_id', v_org, 'trigger_source', 'manual'));

  PERFORM set_config('app.workflow_run_id', v_run_org2::text, true);
  INSERT INTO public.workflow_runs (id, workflow_template_id, workflow_template_version, entry_point, workflow_status, context)
  VALUES (v_run_org2, v_tpl_null_cs, v_tpl_ver, 'manual', 'in_progress',
    jsonb_build_object('organization_id', v_org2, 'client_id', v_client9, 'trigger_source', 'manual'));

  UPDATE public.workflow_templates
     SET version = version + 1, steps_checksum = md5('mutated-template-v4')
   WHERE id = v_tpl_null_cs;

  INSERT INTO public.label_template_specs (
    id, organization_id, template_key, version, template_scope_type, template_scope_id, renderer_config, asset_refs
  ) VALUES
    (v_lbl_client1, v_org, 'uh_c1', 1, 'client', v_client1, '{"page":{"width_inch":4,"height_inch":6},"blocks":[{"type":"barcode","x":500,"y":500,"width":20,"height":20}]}'::jsonb, '[]'::jsonb),
    (v_lbl_client2, v_org, 'uh_c2', 1, 'client', v_client2, '{"page":{"width_inch":4,"height_inch":6},"blocks":[{"type":"barcode","x":500,"y":500,"width":20,"height":20}]}'::jsonb, '[]'::jsonb),
    (v_lbl_sender1, v_org, 'uh_s1', 1, 'sender', v_sender1, '{"page":{"width_inch":4,"height_inch":6},"blocks":[{"type":"barcode","x":500,"y":500,"width":20,"height":20}]}'::jsonb, '[]'::jsonb),
    (v_lbl_sender1b, v_org, 'uh_s1b', 1, 'sender', v_sender1b, '{"page":{"width_inch":4,"height_inch":6},"blocks":[{"type":"barcode","x":500,"y":500,"width":20,"height":20}]}'::jsonb, '[]'::jsonb),
    (v_lbl_org2, v_org2, 'uh_o2', 1, 'tenant', v_org2, '{"page":{"width_inch":4,"height_inch":6},"blocks":[{"type":"barcode","x":500,"y":500,"width":20,"height":20}]}'::jsonb, '[]'::jsonb);

  -- 6a) Unprivileged driver without workflow_runs.read or label_template_validation read gets 0 notices.
  PERFORM pg_temp.uh_sign_in(u_driver);
  SET LOCAL ROLE authenticated;
  v_notices := public.list_upgrade_notices_v1(100);
  SET LOCAL ROLE postgres;
  PERFORM pg_temp.uh_sign_out();
  RETURN NEXT is(
    (v_notices->'workflow_runs'->>'count')::int, 0,
    'Unprivileged driver without workflow_runs.read sees 0 workflow upgrade notices'
  );
  RETURN NEXT is(
    (v_notices->'label_templates'->>'count')::int, 0,
    'Unprivileged driver without label_template_validation read sees 0 label upgrade notices'
  );

  -- 6b) Org1 ops_admin sees all org1 stale runs/templates and ZERO org2 records.
  PERFORM pg_temp.uh_sign_in(u_ops);
  SET LOCAL ROLE authenticated;
  v_notices := public.list_upgrade_notices_v1(100);
  SET LOCAL ROLE postgres;
  PERFORM pg_temp.uh_sign_out();
  SELECT COALESCE(array_agg((r->>'id')::uuid), '{}'::uuid[]) INTO v_wf_ids
    FROM jsonb_array_elements(v_notices->'workflow_runs'->'records') r;
  SELECT COALESCE(array_agg((r->>'id')::uuid), '{}'::uuid[]) INTO v_lbl_ids
    FROM jsonb_array_elements(v_notices->'label_templates'->'records') r;
  RETURN NEXT ok(
    v_run_client1 = ANY(v_wf_ids)
    AND v_run_client2 = ANY(v_wf_ids)
    AND v_run_org_only = ANY(v_wf_ids)
    AND NOT (v_run_org2 = ANY(v_wf_ids)),
    'Org1 ops_admin sees org1 stale workflow runs and never org2 runs'
  );
  RETURN NEXT ok(
    v_lbl_client1 = ANY(v_lbl_ids)
    AND v_lbl_client2 = ANY(v_lbl_ids)
    AND NOT (v_lbl_org2 = ANY(v_lbl_ids)),
    'Org1 ops_admin sees org1 stale label templates and never org2 templates'
  );

  -- 6c) Org2 ops_admin sees ONLY org2 records and ZERO org1 records.
  PERFORM pg_temp.uh_sign_in(u_ops2);
  SET LOCAL ROLE authenticated;
  v_notices := public.list_upgrade_notices_v1(100);
  SET LOCAL ROLE postgres;
  PERFORM pg_temp.uh_sign_out();
  SELECT COALESCE(array_agg((r->>'id')::uuid), '{}'::uuid[]) INTO v_wf_ids
    FROM jsonb_array_elements(v_notices->'workflow_runs'->'records') r;
  SELECT COALESCE(array_agg((r->>'id')::uuid), '{}'::uuid[]) INTO v_lbl_ids
    FROM jsonb_array_elements(v_notices->'label_templates'->'records') r;
  RETURN NEXT ok(
    v_run_org2 = ANY(v_wf_ids) AND NOT (v_run_client1 = ANY(v_wf_ids)),
    'Org2 ops_admin sees org2 stale workflow runs and never org1 runs'
  );
  RETURN NEXT ok(
    v_lbl_org2 = ANY(v_lbl_ids) AND NOT (v_lbl_client1 = ANY(v_lbl_ids)),
    'Org2 ops_admin sees org2 stale label templates and never org1 templates'
  );

  -- 6d) Client 1 admin sees client1 + client1 senders runs (never client2, chained, org-only, or org2)
  --     and client1 + client1 senders + tenant/global label templates (never client2 or org2).
  PERFORM pg_temp.uh_sign_in(u_client1);
  SET LOCAL ROLE authenticated;
  v_notices := public.list_upgrade_notices_v1(100);
  SET LOCAL ROLE postgres;
  PERFORM pg_temp.uh_sign_out();
  SELECT COALESCE(array_agg((r->>'id')::uuid), '{}'::uuid[]) INTO v_wf_ids
    FROM jsonb_array_elements(v_notices->'workflow_runs'->'records') r;
  SELECT COALESCE(array_agg((r->>'id')::uuid), '{}'::uuid[]) INTO v_lbl_ids
    FROM jsonb_array_elements(v_notices->'label_templates'->'records') r;
  RETURN NEXT ok(
    v_run_client1 = ANY(v_wf_ids)
    AND v_run_sender1 = ANY(v_wf_ids)
    AND v_run_sender1b = ANY(v_wf_ids)
    AND NOT (v_run_client2 = ANY(v_wf_ids))
    AND NOT (v_run_chained = ANY(v_wf_ids))
    AND NOT (v_run_org_only = ANY(v_wf_ids))
    AND NOT (v_run_org2 = ANY(v_wf_ids)),
    'Client 1 admin workflow notices preserve client/sender RLS and exclude other clients, chained runs, and org-only runs'
  );
  RETURN NEXT ok(
    v_lbl_client1 = ANY(v_lbl_ids)
    AND v_lbl_sender1 = ANY(v_lbl_ids)
    AND v_lbl_sender1b = ANY(v_lbl_ids)
    AND NOT (v_lbl_client2 = ANY(v_lbl_ids))
    AND NOT (v_lbl_org2 = ANY(v_lbl_ids)),
    'Client 1 admin label notices preserve client/sender RLS and exclude client 2 and org 2 templates'
  );

  -- 6e) Sender 1 sees ONLY sender1 + inherited client1/tenant label templates (never sibling sender1b or client2)
  --     and ZERO unauthorized workflow runs.
  PERFORM pg_temp.uh_sign_in(u_sender1);
  SET LOCAL ROLE authenticated;
  v_notices := public.list_upgrade_notices_v1(100);
  SET LOCAL ROLE postgres;
  PERFORM pg_temp.uh_sign_out();
  SELECT COALESCE(array_agg((r->>'id')::uuid), '{}'::uuid[]) INTO v_wf_ids
    FROM jsonb_array_elements(v_notices->'workflow_runs'->'records') r;
  SELECT COALESCE(array_agg((r->>'id')::uuid), '{}'::uuid[]) INTO v_lbl_ids
    FROM jsonb_array_elements(v_notices->'label_templates'->'records') r;
  RETURN NEXT ok(
    NOT (v_run_sender1b = ANY(v_wf_ids))
    AND NOT (v_run_client1 = ANY(v_wf_ids))
    AND NOT (v_run_client2 = ANY(v_wf_ids))
    AND NOT (v_run_chained = ANY(v_wf_ids)),
    'Sender 1 workflow notices never expose sibling sender, client-only, other client, or chained runs'
  );
  RETURN NEXT ok(
    v_lbl_sender1 = ANY(v_lbl_ids)
    AND v_lbl_client1 = ANY(v_lbl_ids)
    AND NOT (v_lbl_sender1b = ANY(v_lbl_ids))
    AND NOT (v_lbl_client2 = ANY(v_lbl_ids))
    AND NOT (v_lbl_org2 = ANY(v_lbl_ids)),
    'Sender 1 label notices see own sender and inherited client1 templates but never sibling sender1b, client2, or org2'
  );
END;
$test$;

SELECT * FROM pg_temp.test_upgrade_hygiene_v1();
RESET ROLE;
SELECT * FROM finish();
ROLLBACK;
