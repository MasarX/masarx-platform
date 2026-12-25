-- pgTAP: automatic paths run a workflow template only when it is shared or belongs to the source that names it.
SET search_path TO public, pgtap, extensions, pg_temp;

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(15);

CREATE FUNCTION pg_temp.intake_scope_checks()
RETURNS SETOF text
LANGUAGE plpgsql
AS $test$
DECLARE
  v_org UUID := gen_random_uuid();
  v_foreign_org UUID := gen_random_uuid();
  v_client UUID := gen_random_uuid();
  v_sibling_client UUID := gen_random_uuid();
  v_sender UUID := gen_random_uuid();
  v_source UUID := gen_random_uuid();
  v_mapping UUID := gen_random_uuid();
  v_token TEXT := 'intake-scope-' || gen_random_uuid();
  v_own UUID := gen_random_uuid();
  v_own_client UUID := gen_random_uuid();
  v_sibling UUID := gen_random_uuid();
  v_foreign UUID := gen_random_uuid();
  v_parent UUID := gen_random_uuid();
  v_plugin UUID := gen_random_uuid();
  v_version UUID := gen_random_uuid();
  v_ops UUID := gen_random_uuid();
  v_platform UUID := gen_random_uuid();
  v_case RECORD;
  v_result JSONB;
  v_count INTEGER;
  v_run public.workflow_runs%ROWTYPE;
  v_step public.workflow_run_steps%ROWTYPE;
  v_response public.workflow_handler_response;
BEGIN
  INSERT INTO public.organizations (id, name, slug) VALUES
    (v_org, 'Intake scope', 'intake-scope-' || v_org),
    (v_foreign_org, 'Intake scope foreign', 'intake-scope-' || v_foreign_org);
  INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
    (v_client, v_org, 'Intake scope client', 'intake-scope-' || left(v_client::text, 8), 'active'),
    (v_sibling_client, v_org, 'Intake scope sibling', 'intake-scope-' || left(v_sibling_client::text, 8), 'active');
  INSERT INTO public.senders (id, client_id, name, status) VALUES (v_sender, v_client, 'Intake scope sender', 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type) VALUES
    (v_ops, v_org, v_ops || '@example.test', 'Intake scope ops', 'ops_admin', 'tenant'),
    (v_platform, v_foreign_org, v_platform || '@example.test', 'Intake scope platform', 'super_admin', 'platform');
  INSERT INTO public.workflow_templates (id, name, status, scope_type, scope_id) VALUES
    (v_own, 'intake_scope_own_' || v_own, 'active', 'tenant', v_org),
    (v_own_client, 'intake_scope_client_' || v_own_client, 'active', 'client', v_client),
    (v_sibling, 'intake_scope_sibling_' || v_sibling, 'active', 'client', v_sibling_client),
    (v_foreign, 'intake_scope_foreign_' || v_foreign, 'active', 'tenant', v_foreign_org),
    (v_parent, 'intake_scope_parent_' || v_parent, 'active', 'tenant', v_org);
  INSERT INTO public.mapping_configs (id, organization_id, mapping_type, mapping_key, mapping_config)
  VALUES (v_mapping, v_org, 'webhook_inbound', 'intake-scope-' || v_mapping, '{"target":"custom.event"}');
  INSERT INTO public.webhook_sources (
    id, organization_id, source_identifier, name, provider_type, auth_token_hash, sender_id, mapping_config_id, enabled
  ) VALUES (
    v_source, v_org, 'intake-scope-' || v_source, 'Intake scope source', 'generic',
    extensions.crypt(v_token, extensions.gen_salt('bf')), v_sender, v_mapping, TRUE);

  FOR v_case IN
    SELECT * FROM (VALUES
      ('its own tenant', v_own, 1), ('its own client', v_own_client, 1),
      ('a sibling client', v_sibling, 0), ('another tenant', v_foreign, 0)
    ) AS t(label, id, expected)
  LOOP
    PERFORM public.upsert_webhook_ingest_policy('source', v_source, jsonb_build_object(
      'version', 1, 'ack', jsonb_build_object('mode', 'accepted_async', 'status_code', 202),
      'workflow', jsonb_build_object('template_id', v_case.id, 'intent', 'custom.event',
        'context_patch', jsonb_build_object('organization_id', v_foreign_org))));
    v_result := public.workflow_intake_webhook_core_v1(v_token,
      jsonb_build_object('x-correlation-id', gen_random_uuid()),
      jsonb_build_object('event', jsonb_build_object('id', v_case.id, 'type', 'custom.event'))::text,
      jsonb_build_object('event', jsonb_build_object('id', v_case.id, 'type', 'custom.event')));
    RETURN NEXT is((v_result->>'status')::int, 202, 'a webhook naming the template of ' || v_case.label || ' is accepted');
    SELECT count(*) INTO v_count FROM public.workflow_runs
     WHERE workflow_template_id = v_case.id AND context->>'organization_id' = v_org::text;
    RETURN NEXT is(v_count, v_case.expected, 'runs of the template of ' || v_case.label);
  END LOOP;
  RETURN NEXT is(
    (SELECT count(*)::int FROM public.workflow_runs WHERE context->>'organization_id' = v_foreign_org::text),
    0, 'a context patch does not hand a run to another tenant');

  -- Every path ends in start_workflow_run.
  RETURN NEXT throws_ok(format('SELECT public.start_workflow_run(%L, %L)', v_foreign,
      jsonb_build_object('organization_id', v_org)),
    '42501', NULL, 'a run of one tenant cannot use the template of another');
  v_run.id := public.start_workflow_run(v_parent, jsonb_build_object('organization_id', v_org));
  SELECT * INTO v_run FROM public.workflow_runs WHERE id = v_run.id;
  v_step.id := gen_random_uuid();
  v_step.workflow_run_id := v_run.id;
  v_step.metadata := jsonb_build_object('workflow_template_id', v_foreign,
    'context_patch', jsonb_build_object('organization_id', v_foreign_org));
  BEGIN
    v_response := workflow_handlers.execute_start_workflow_v1(v_step, v_run);
    RETURN NEXT fail('a step cannot start the template of another tenant under the name of that tenant');
  EXCEPTION WHEN insufficient_privilege THEN
    RETURN NEXT pass('a step cannot start the template of another tenant under the name of that tenant');
  END;
  PERFORM set_config('request.jwt.claim.sub', v_platform::text, true);
  RETURN NEXT lives_ok(format('SELECT public.start_workflow_run(%L, %L)', v_own,
      jsonb_build_object('organization_id', v_foreign_org)),
    'a platform user starts a tenant template by hand');

  -- Plugin validation and activation refuse the binding before intake would.
  INSERT INTO public.integration_plugins (id, organization_id, plugin_key, name, plugin_kind, status)
  VALUES (v_plugin, v_org, 'intake-scope-' || v_plugin, 'Intake scope plugin', 'webhook', 'draft');
  INSERT INTO public.integration_plugin_versions (id, plugin_id, organization_id, version_no, status, workflow_binding)
  VALUES (v_version, v_plugin, v_org, 1, 'draft', jsonb_build_object('template_id', v_foreign));
  PERFORM set_config('request.jwt.claim.sub', v_ops::text, true);
  v_result := public.integration_plugin_validate_v1(v_version, '{}', FALSE);
  RETURN NEXT ok(v_result->>'errors' LIKE '%is not active or missing%', 'validation reports the template of another tenant');
  UPDATE public.integration_plugin_versions SET workflow_binding = jsonb_build_object('template_id', v_own) WHERE id = v_version;
  v_result := public.integration_plugin_validate_v1(v_version, '{}', FALSE);
  RETURN NEXT ok(v_result->>'errors' NOT LIKE '%is not active or missing%', 'validation accepts its own template');
  UPDATE public.integration_plugin_versions SET status = 'approved', workflow_binding = jsonb_build_object('template_id', v_sibling)
   WHERE id = v_version;
  RETURN NEXT throws_like(format('SELECT public.integration_plugin_activate_v1(%L::uuid, %L, %L::uuid, %L)',
      v_version, 'client', v_client, 'pgTAP'),
    '%workflow template%missing/inactive%', 'activation for one client refuses the template of a sibling');
END;
$test$;
SELECT * FROM pg_temp.intake_scope_checks();

SELECT * FROM finish();
ROLLBACK;
