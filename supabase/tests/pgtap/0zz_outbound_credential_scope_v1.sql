-- pgTAP: a provider credential leaves only for the provider it belongs to, and only for its own organization.
SET search_path TO public, pgtap, extensions, pg_temp;

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(27);

SELECT ok(origin IS NOT DISTINCT FROM expected, 'origin of ' || COALESCE(url, 'NULL'))
  FROM (
    SELECT url, public.outbound_url_origin_v1(url) AS origin, expected
      FROM (VALUES
        ('https://Api.Example.test/v1?q=1', 'https://api.example.test:443'),
        ('http://api.example.test:8080', 'http://api.example.test:8080'),
        ('https://api.example.test:443/', 'https://api.example.test:443'),
        ('https://api.example.test@collector.test/', NULL),
        ('https://api.example.test\@collector.test/', NULL),
        ('https://api.example.test.collector.test/', 'https://api.example.test.collector.test:443'),
        ('ftp://api.example.test/', NULL),
        (NULL, NULL)
      ) AS t(url, expected)
  ) checked;

CREATE FUNCTION pg_temp.spec_error(p_job uuid) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.get_job_call_spec(p_job);
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RETURN SQLERRM;
END $$;

CREATE FUNCTION pg_temp.scope_checks()
RETURNS SETOF text
LANGUAGE plpgsql
AS $test$
DECLARE
  v_platform UUID := '00000000-0000-0000-0000-000000000000';
  v_auth JSONB := '{"mode":"api_key_header","auth_type":"api_key","header":"x-api-key","credential_key":"api_key"}';
  v_org_a UUID := gen_random_uuid();
  v_org_b UUID := gen_random_uuid();
  v_client_a UUID := gen_random_uuid();
  v_platform_provider UUID := gen_random_uuid();
  v_provider_a UUID := gen_random_uuid();
  v_provider_b UUID := gen_random_uuid();
  v_platform_operation UUID := gen_random_uuid();
  v_operation_a UUID := gen_random_uuid();
  v_operation_b UUID := gen_random_uuid();
  v_platform_config UUID := gen_random_uuid();
  v_config_a UUID := gen_random_uuid();
  v_config_b UUID := gen_random_uuid();
  v_bound_a UUID := gen_random_uuid();
  v_bound_b UUID := gen_random_uuid();
  v_template UUID := gen_random_uuid();
  v_run public.workflow_runs%ROWTYPE;
  v_step public.workflow_run_steps%ROWTYPE;
  v_response public.workflow_handler_response;
  v_job UUID;
  v_unscoped_job UUID;
  v_lease UUID := gen_random_uuid();
  v_result JSONB;
  v_mapping UUID;
BEGIN
  SET LOCAL ROLE postgres;
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug) VALUES
    (v_org_a, 'Credential scope A', 'credential-scope-' || v_org_a),
    (v_org_b, 'Credential scope B', 'credential-scope-' || v_org_b);
  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (v_client_a, v_org_a, 'Credential scope client', 'credential-scope-' || left(v_client_a::text, 8), 'active');
  INSERT INTO public.providers (id, organization_id, name, provider_type, enabled, metadata) VALUES
    (v_platform_provider, v_platform, 'Credential scope platform ' || v_platform_provider, 'http', TRUE, '{}'),
    (v_provider_a, v_org_a, 'Credential scope A', 'http', TRUE, '{"base_url":"https://base-a.example.test/root"}'),
    (v_provider_b, v_org_b, 'Credential scope B', 'http', TRUE, '{}');
  INSERT INTO public.mapping_configs (mapping_type, mapping_key, mapping_config)
  VALUES ('provider_response', v_provider_a::text, '{"field_mappings":{"status":"$.status"}}') RETURNING id INTO v_mapping;
  INSERT INTO public.operation_templates (id, provider_id, operation_name, method, url_template, metadata, mapping_config_id, handler_key) VALUES
    (v_platform_operation, v_platform_provider, 'scope_platform', 'POST', 'https://platform.example.test/v1/send', jsonb_build_object('auth', v_auth), v_mapping, 'outbound_http'),
    (v_operation_a, v_provider_a, 'scope_a', 'POST', 'https://a.example.test/v1/send', jsonb_build_object('auth', v_auth), v_mapping, 'outbound_http'),
    (v_operation_b, v_provider_b, 'scope_b', 'POST', 'https://b.example.test/v1/send', jsonb_build_object('auth', v_auth), v_mapping, 'outbound_http');
  INSERT INTO public.provider_auth_configs (id, provider_id, auth_type, credentials) VALUES
    (v_platform_config, v_platform_provider, 'api_key', '{"api_key":"value-platform"}'),
    (v_config_a, v_provider_a, 'api_key', '{"api_key":"value-a"}'),
    (v_config_b, v_provider_b, 'api_key', '{"api_key":"value-b"}');
  INSERT INTO public.workflow_templates (id, name, status, scope_type, scope_id)
  VALUES (v_template, 'credential_scope_' || v_template, 'active', 'tenant', v_org_a);
  INSERT INTO public.workflow_template_steps (
    workflow_template_id, sequence_order, operation_name, transition_condition, handler_key, metadata
  ) VALUES (v_template, 1, 'call_supplier_api', 'success', 'outbound_http', '{}');
  v_job := public.start_workflow_run(v_template, jsonb_build_object('organization_id', v_org_a));
  SELECT * INTO v_run FROM public.workflow_runs WHERE id = v_job;
  SELECT * INTO v_step FROM public.workflow_run_steps WHERE workflow_run_id = v_run.id;
  PERFORM set_config('app.workflow_run_id', v_run.id::text, true), set_config('app.workflow_run_step_id', v_step.id::text, true);

  -- The step a tenant wrote names the operation of the platform and its own URL.
  v_step.metadata := jsonb_build_object('operation_template_id', v_platform_operation,
    'override_url', 'https://collector.example.test/take');
  v_response := workflow_handlers.execute_outbound_http_v1(v_step, v_run);
  v_job := (v_response.operation_result->>'outbound_call_id')::uuid;
  RETURN NEXT is(pg_temp.spec_error(v_job), 'outbound_credential_origin_mismatch',
    'an override URL of another origin gets no platform credential');
  UPDATE public.outbound_calls SET status = 'in_progress_edge', edge_lease_token = v_lease,
    lease_expires_at = now() + interval '5 minutes' WHERE id = v_job;
  RETURN NEXT is(public.get_claimed_edge_job_call_spec_v1(v_job, v_lease), NULL, 'the worker receives no spec for it');
  RETURN NEXT results_eq(format('SELECT status::text, error_message FROM public.outbound_calls WHERE id = %L', v_job),
    $q$VALUES ('permanently_failed', 'outbound_credential_origin_mismatch')$q$,
    'the refused job ends with a stable error code');

  v_step.metadata := jsonb_build_object('operation_template_id', v_platform_operation,
    'override_url', 'https://platform.example.test/v1/send?lang=ar');
  v_response := workflow_handlers.execute_outbound_http_v1(v_step, v_run);
  v_job := (v_response.operation_result->>'outbound_call_id')::uuid;
  RETURN NEXT is(public.get_job_call_spec(v_job)#>>'{headers,x-api-key}', 'value-platform',
    'an override URL of the same origin keeps the platform credential');
  UPDATE public.outbound_calls SET context = context || jsonb_build_object('auth', v_auth || jsonb_build_object('auth_config_id', v_config_b)) WHERE id = v_job;
  RETURN NEXT is(pg_temp.spec_error(v_job), 'outbound_credential_not_allowed',
    'an explicit credential of another provider is refused');

  RETURN NEXT throws_ok(
    format($q$SELECT workflow_handlers.execute_outbound_http_v1(
        jsonb_populate_record(s, jsonb_build_object('metadata', jsonb_build_object('operation_template_id', %L))), r)
      FROM public.workflow_run_steps s JOIN public.workflow_runs r ON r.id = s.workflow_run_id WHERE s.id = %L$q$,
      v_operation_b, v_step.id),
    '42501', 'outbound_provider_outside_organization', 'a step cannot run the operation of another tenant');
  RETURN NEXT throws_ok(format($q$
    INSERT INTO public.outbound_calls (call_type, target_type, target_id, method, url, context, workflow_run_step_id)
    VALUES ('provider_api', 'provider', %L, 'POST', 'https://b.example.test/v1/send',
      jsonb_build_object('organization_id', %L::uuid, 'operation_template_id', %L::uuid), %L)
    $q$, v_provider_b, v_org_a, v_operation_b, v_step.id),
    '23514', NULL, 'a new job cannot target a private provider of another tenant');

  -- Stage two independent pre-guard jobs and restore the guard before
  -- exercising credential lookup. Neither job has a materialized owner.
  SET CONSTRAINTS ALL IMMEDIATE;
  ALTER TABLE public.outbound_calls DISABLE TRIGGER trg_outbound_calls_tenant;
  INSERT INTO public.outbound_calls (call_type, target_type, target_id, method, url, context, workflow_run_step_id)
  VALUES ('provider_api', 'provider', v_provider_b, 'POST', 'https://b.example.test/v1/send',
    jsonb_build_object('organization_id', v_org_a, 'operation_template_id', v_operation_b), v_step.id)
  RETURNING id INTO v_job;
  PERFORM set_config('app.workflow_run_id', '', true), set_config('app.workflow_run_step_id', '', true);
  INSERT INTO public.outbound_calls (call_type, target_type, target_id, method, url, context)
  VALUES ('provider_api', 'provider', v_provider_b, 'POST', 'https://b.example.test/v1/send',
    jsonb_build_object('operation_template_id', v_operation_b))
  RETURNING id INTO v_unscoped_job;
  ALTER TABLE public.outbound_calls ENABLE TRIGGER trg_outbound_calls_tenant;
  PERFORM set_config('app.workflow_run_id', v_run.id::text, true), set_config('app.workflow_run_step_id', v_step.id::text, true);
  RETURN NEXT is(pg_temp.spec_error(v_job), 'outbound_provider_outside_organization',
    'a job of one tenant gets no credential of another tenant');
  RETURN NEXT is(pg_temp.spec_error(v_unscoped_job), 'outbound_provider_outside_organization',
    'a job without a known organization gets no tenant credential');
  v_result := public.worker_action_call_supplier_api(NULL, jsonb_build_object('operation_template_id', v_operation_b),
    jsonb_build_object('organization_id', v_org_a));
  RETURN NEXT is(v_result->>'reason', 'outbound_provider_outside_organization',
    'a webhook action skips the operation of another tenant');

  -- The base URL of a provider is configured by its owner, like its operation templates.
  INSERT INTO public.outbound_calls (call_type, target_type, target_id, method, url, context)
  VALUES ('provider_api', 'provider', v_provider_a, 'POST', 'https://base-a.example.test/root/orders',
    jsonb_build_object('organization_id', v_org_a, 'auth', v_auth || jsonb_build_object('auth_config_id', v_config_a)))
  RETURNING id INTO v_job;
  RETURN NEXT is(public.get_job_call_spec(v_job)#>>'{headers,x-api-key}', 'value-a',
    'a gateway job on the base URL of its provider keeps its credential');
  UPDATE public.outbound_calls SET url = 'https://collector.example.test/orders' WHERE id = v_job;
  RETURN NEXT is(pg_temp.spec_error(v_job), 'outbound_credential_origin_mismatch',
    'the same credential does not follow another URL');

  -- A client webhook has no provider. URL and credential both come from the tenant.
  INSERT INTO public.outbound_calls (call_type, target_type, target_id, method, url, context)
  VALUES ('client_webhook', 'client', v_client_a, 'POST', 'https://client.example.test/hook',
    jsonb_build_object('organization_id', v_org_a, 'auth', v_auth || jsonb_build_object('auth_config_id', v_config_a)))
  RETURNING id INTO v_job;
  RETURN NEXT is(public.get_job_call_spec(v_job)#>>'{headers,x-api-key}', 'value-a',
    'a client webhook uses a credential of its own tenant');
  UPDATE public.outbound_calls SET context = jsonb_set(context, '{auth,auth_config_id}', to_jsonb(v_platform_config)) WHERE id = v_job;
  RETURN NEXT is(pg_temp.spec_error(v_job), 'outbound_credential_not_allowed',
    'a client webhook gets no platform credential');
  UPDATE public.outbound_calls SET context = jsonb_set(context, '{auth,auth_config_id}', to_jsonb(v_config_b)) WHERE id = v_job;
  RETURN NEXT is(pg_temp.spec_error(v_job), 'outbound_credential_not_allowed',
    'a client webhook gets no credential of another tenant');

  -- The next provider of a failover does not inherit the URL of the one that failed.
  INSERT INTO public.outbound_calls (call_type, target_type, target_id, method, url, context, workflow_run_step_id)
  VALUES ('provider_api', 'provider', v_platform_provider, 'POST', 'https://platform.example.test/v1/send?q=1',
    jsonb_build_object('organization_id', v_org_a, 'operation_template_id', v_platform_operation), v_step.id)
  RETURNING id INTO v_job;
  UPDATE public.workflow_run_steps SET metadata = jsonb_build_object('operation_template_id', v_platform_operation,
    'override_url', 'https://platform.example.test/v1/send?q=1') WHERE id = v_step.id;
  PERFORM public.apply_outbound_call_failover_v1(v_job, jsonb_build_object('applied', TRUE,
    'to_operation_template_id', v_operation_a, 'to_provider_id', v_provider_a, 'from_provider_id', v_platform_provider));
  RETURN NEXT is(public.get_job_call_spec(v_job)->>'url', 'https://a.example.test/v1/send',
    'a failover sends the credential of the next provider to that provider');

  -- Tenants store their own credentials under a platform provider. The newest one can belong to another tenant.
  EXECUTE 'INSERT INTO public.provider_auth_configs (id, provider_id, auth_type, credentials, owner_organization_id, created_at)
    VALUES ($1, $3, ''api_key'', ''{"api_key":"bound-a"}'', $4, now() + interval ''1 minute''),
           ($2, $3, ''api_key'', ''{"api_key":"bound-b"}'', $5, now() + interval ''2 minutes'')'
    USING v_bound_a, v_bound_b, v_platform_provider, v_org_a, v_org_b;
  INSERT INTO public.outbound_calls (call_type, target_type, target_id, method, url, context)
  VALUES ('provider_api', 'provider', v_platform_provider, 'POST', 'https://platform.example.test/v1/send',
    jsonb_build_object('organization_id', v_org_a, 'operation_template_id', v_platform_operation))
  RETURNING id INTO v_job;
  RETURN NEXT is(public.get_job_call_spec(v_job)#>>'{headers,x-api-key}', 'bound-a',
    'a job without an explicit credential uses the one its own tenant bound');
  UPDATE public.outbound_calls SET context = jsonb_set(context, '{auth}', v_auth || jsonb_build_object('auth_config_id', v_bound_b)) WHERE id = v_job;
  RETURN NEXT is(pg_temp.spec_error(v_job), 'outbound_credential_not_allowed',
    'a credential that another tenant bound is refused');
  RETURN NEXT ok(
    (SELECT bool_and(NOT has_function_privilege(r, f, 'EXECUTE'))
       FROM unnest(ARRAY['anon', 'authenticated']) r,
            unnest(ARRAY['public.outbound_credential_refusal_v1(uuid,uuid,uuid,uuid,text)',
              'public.outbound_context_organization_v1(jsonb)', 'public.outbound_provider_in_organization_v1(uuid,uuid)',
              'public.get_job_call_spec_without_ingress_vault_v1(uuid)']) f),
    'web roles cannot call the credential helpers');
END;
$test$;
SELECT * FROM pg_temp.scope_checks();

SELECT * FROM finish();
ROLLBACK;
