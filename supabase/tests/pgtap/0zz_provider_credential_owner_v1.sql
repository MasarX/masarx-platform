-- pgTAP: a stored provider credential is used only by the organization that owns it, or by everyone when the platform
-- shares it. Checked at intake, when the request is signed, when a credential is bound, and in the credential list.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(42);

CREATE FUNCTION pg_temp.act_as(p_user uuid, p_role text DEFAULT 'authenticated') RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', CASE WHEN p_user IS NULL THEN '{}'
    ELSE jsonb_build_object('sub', p_user, 'role', p_role, 'aal', 'aal2')::text END, true)
$$;

CREATE FUNCTION pg_temp.credential(p_provider uuid, p_username text, p_owner uuid DEFAULT NULL, p_unresolved boolean DEFAULT false)
RETURNS uuid LANGUAGE sql AS $$
  INSERT INTO public.provider_auth_configs (provider_id, auth_type, credentials, owner_organization_id, owner_unresolved)
  VALUES (p_provider, 'basic_auth', jsonb_build_object('username', p_username, 'password', 'synthetic'), p_owner, p_unresolved)
  RETURNING id
$$;

-- Sends one request for the source and returns the answer: the error, or the username it would be signed with.
CREATE FUNCTION pg_temp.signed_as(p_token text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_result jsonb; v_header text;
BEGIN
  v_result := public.workflow_intake_api_gateway_v1(p_token, 'POST', '/pgtap/credential-owner', NULL,
    '{"content-type": "application/json"}', '{"x": 1}');
  IF v_result->>'action' = 'error' THEN RETURN v_result #>> '{body,error}'; END IF;
  v_header := public.get_job_call_spec((v_result->>'outbound_call_id')::uuid) #>> '{headers,authorization}';
  RETURN split_part(convert_from(decode(split_part(v_header, ' ', 2), 'base64'), 'utf8'), ':', 1);
END;
$$;

CREATE FUNCTION pg_temp.test_provider_credential_owner_v1()
RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  v_nil uuid := '00000000-0000-0000-0000-000000000000';
  v_org_a uuid := gen_random_uuid();
  v_org_b uuid := gen_random_uuid();
  u_a uuid := gen_random_uuid();
  u_b uuid := gen_random_uuid();
  u_platform uuid := gen_random_uuid();
  v_shared uuid := gen_random_uuid();
  v_own_provider uuid := gen_random_uuid();
  v_pack uuid := gen_random_uuid();
  v_route uuid := gen_random_uuid();
  v_mapping uuid := gen_random_uuid();
  v_template uuid := gen_random_uuid();
  v_template_step uuid := gen_random_uuid();
  v_run uuid := gen_random_uuid();
  v_step uuid := gen_random_uuid();
  v_client uuid; v_sender uuid; v_org uuid;
  v_cat text := 'pgtap_credential_owner_account';
  t_a text := 'pgtap-credential-owner-a';
  t_b text := 'pgtap-credential-owner-b';
  v_b_cred uuid; v_a_cred uuid; v_shared_cred uuid; v_a_bound uuid; v_unresolved uuid; v_hmac_b uuid;
  v_vault_a uuid; v_vault_b uuid; v_source_a uuid := gen_random_uuid(); v_job uuid;
  v_args jsonb; v_result jsonb;
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug) VALUES
    (v_org_a, 'Credential owner A', 'pco-' || v_org_a), (v_org_b, 'Credential owner B', 'pco-' || v_org_b);
  PERFORM set_config('app.organization_onboarding_source', '', true);
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type) VALUES
    (u_a, v_org_a, u_a || '@example.test', 'Ops A', 'ops_admin', 'active', 'tenant'),
    (u_b, v_org_b, u_b || '@example.test', 'Ops B', 'ops_admin', 'active', 'tenant'),
    (u_platform, v_nil, u_platform || '@example.test', 'Platform', 'ops_admin', 'active', 'platform');
  PERFORM public.provision_rbac_roles_from_templates_v1(v_org_a, ARRAY['ops_admin'], u_a);
  PERFORM public.provision_rbac_roles_from_templates_v1(v_org_b, ARRAY['ops_admin'], u_b);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
  SELECT r.organization_id, u.id, r.id, u.id
    FROM (VALUES (v_org_a, u_a), (v_org_b, u_b)) u(org, id)
    JOIN public.rbac_roles r ON r.organization_id = u.org AND r.key = 'ops_admin'
  ON CONFLICT DO NOTHING;

  -- A shared provider with one route for everyone, and one source for each tenant.
  INSERT INTO public.providers (id, organization_id, name, provider_type, metadata) VALUES
    (v_shared, v_nil, 'pgtap shared provider ' || v_shared, '3pl', '{"base_url": "https://example.test"}'),
    (v_own_provider, v_org_b, 'pgtap own provider ' || v_own_provider, '3pl', '{"base_url": "https://example.test"}');
  INSERT INTO public.api_route_packs (id, name, description, enabled)
  VALUES (v_pack, 'pgtap-credential-owner', 'pgTAP credential owner', TRUE);
  INSERT INTO public.api_routes (id, pack_id, route_name, enabled, method, path_template, scope_type, provider_id,
    upstream_method, upstream_path_template, policy)
  VALUES (v_route, v_pack, 'pgtap_credential_owner', TRUE, 'POST', '/pgtap/credential-owner', 'global', v_shared, 'POST', '/up',
    jsonb_build_object(
      'auth', '{"mode": "basic_auth_header", "auth_type": "basic_auth", "header": "authorization"}'::jsonb,
      'provider_account', jsonb_build_object('category', v_cat, 'required', false)));
  INSERT INTO public.mapping_configs (id, mapping_type, mapping_key, mapping_config, mapping_version)
  VALUES (v_mapping, 'webhook_inbound', 'pgtap-credential-owner', '{}', 1);
  FOREACH v_org IN ARRAY ARRAY[v_org_a, v_org_b] LOOP
    INSERT INTO public.clients (organization_id, name, slug, status)
    VALUES (v_org, 'Credential owner client', 'pco-c-' || v_org, 'active') RETURNING id INTO v_client;
    INSERT INTO public.senders (client_id, name, status) VALUES (v_client, 'Credential owner sender', 'active') RETURNING id INTO v_sender;
    INSERT INTO public.webhook_sources (id, organization_id, source_identifier, name, provider_type, auth_token,
      mapping_config_id, rate_limit_per_hour, enabled, sender_id)
    VALUES (CASE WHEN v_org = v_org_a THEN v_source_a ELSE gen_random_uuid() END, v_org, 'pco-' || v_org, 'Credential owner source',
      'api_gateway', CASE WHEN v_org = v_org_a THEN t_a ELSE t_b END, v_mapping, 1000, TRUE, v_sender);
    -- An account that names no credential.
    PERFORM public.upsert_settings_value_v1(v_cat, 'tenant', v_org, '{"enabled": true, "company_id": "1"}', 'migration:pgtap', 1, 'pgtap');
  END LOOP;

  -- Workflow context that outbound calls need.
  INSERT INTO public.workflow_templates (id, name, version, status, scope_type) VALUES (v_template, 'pgtap_credential_owner', 1, 'active', 'global');
  INSERT INTO public.workflow_template_steps (id, workflow_template_id, sequence_order, operation_name, transition_condition, handler_key, handler_version, enabled)
  VALUES (v_template_step, v_template, 1, 'workflow_control', 'always', 'workflow_control', 'v1', TRUE);
  PERFORM set_config('app.workflow_run_id', v_run::text, true), set_config('platform.workflow_run_id', v_run::text, true),
    set_config('platform.workflow_engine', '1', true);
  INSERT INTO public.workflow_runs (id, workflow_template_id, workflow_template_version, entry_point, workflow_status, context)
  VALUES (v_run, v_template, 1, 'test', 'pending', '{}');
  INSERT INTO public.workflow_run_steps (id, workflow_run_id, workflow_template_step_id, sequence_order, step_status, operation_name, handler_key, handler_version, max_retries, enqueued_at)
  VALUES (v_step, v_run, v_template_step, 1, 'pending', 'workflow_control', 'workflow_control', 'v1', 1, now());
  PERFORM set_config('app.workflow_run_step_id', v_step::text, true), set_config('platform.workflow_run_step_id', v_step::text, true);

  -- 1. Ownership on creation.
  v_b_cred := pg_temp.credential(v_own_provider, 'b-own');
  RETURN NEXT is((SELECT owner_organization_id FROM public.provider_auth_configs WHERE id = v_b_cred), v_org_b,
    'the provider''s organization owns a credential on its own provider');
  UPDATE public.provider_auth_configs SET owner_organization_id = v_org_a WHERE id = v_b_cred;
  RETURN NEXT is((SELECT owner_organization_id FROM public.provider_auth_configs WHERE id = v_b_cred), v_org_b,
    'that owner cannot be changed to another organization');
  v_shared_cred := pg_temp.credential(v_shared, 'old-release');
  RETURN NEXT ok((SELECT owner_organization_id IS NULL AND NOT owner_unresolved FROM public.provider_auth_configs WHERE id = v_shared_cred),
    'a credential the platform stores on a shared provider is shared');
  DELETE FROM public.provider_auth_configs WHERE id = v_shared_cred;
  PERFORM pg_temp.act_as(u_b);
  v_b_cred := pg_temp.credential(v_shared, 'old-release-tenant');
  PERFORM pg_temp.act_as(NULL);
  RETURN NEXT is((SELECT owner_organization_id FROM public.provider_auth_configs WHERE id = v_b_cred), v_org_b,
    'a tenant''s insert without an owner still belongs to the tenant');
  DELETE FROM public.provider_auth_configs WHERE id = v_b_cred;

  -- 2. Nothing bound: only the organization's own credential, then a shared one.
  RETURN NEXT is(pg_temp.signed_as(t_a), 'provider_auth_config_missing', 'no credential: the request fails');
  v_b_cred := pg_temp.credential(v_shared, 'tenant-b', v_org_b);
  RETURN NEXT is(pg_temp.signed_as(t_a), 'provider_auth_config_missing', 'the only credential is tenant B''s: A''s request fails');
  RETURN NEXT is(pg_temp.signed_as(t_b), 'tenant-b', 'B''s own credential is still found without a binding');
  v_unresolved := pg_temp.credential(v_shared, 'nobody-knows', NULL, TRUE);
  RETURN NEXT is(pg_temp.signed_as(t_a), 'provider_auth_config_missing', 'a credential with no certain owner is not used');
  RETURN NEXT is(pg_temp.signed_as(t_b), 'tenant-b', 'and it does not get in the way of B''s own');
  v_shared_cred := pg_temp.credential(v_shared, 'platform');
  RETURN NEXT is(pg_temp.signed_as(t_a), 'platform', 'A uses the credential the platform shares');
  RETURN NEXT is(pg_temp.signed_as(t_b), 'tenant-b', 'B''s own credential comes before the shared one');
  v_a_cred := pg_temp.credential(v_shared, 'tenant-a-1', v_org_a);
  RETURN NEXT is(pg_temp.signed_as(t_a), 'tenant-a-1', 'A''s own credential comes before the shared one');
  PERFORM pg_temp.credential(v_shared, 'tenant-a-2', v_org_a);
  RETURN NEXT is(pg_temp.signed_as(t_a), 'provider_auth_config_ambiguous', 'two own credentials stay ambiguous');
  RETURN NEXT is(pg_temp.signed_as(t_b), 'tenant-b', 'A''s credentials do not make B''s ambiguous');

  -- 3. A bound credential. The setting is written directly: binding is not the only check.
  v_args := jsonb_build_object('enabled', true, 'company_id', '1');
  PERFORM public.upsert_settings_value_v1(v_cat, 'tenant', v_org_a, v_args || jsonb_build_object('auth_config_id', v_b_cred), 'migration:pgtap', 1, 'pgtap');
  RETURN NEXT is(pg_temp.signed_as(t_a), 'provider_auth_config_unavailable', 'a setting that names B''s credential is refused at intake');
  PERFORM public.upsert_settings_value_v1(v_cat, 'tenant', v_org_a, v_args || jsonb_build_object('auth_config_id', v_unresolved), 'migration:pgtap', 1, 'pgtap');
  RETURN NEXT is(pg_temp.signed_as(t_a), 'provider_auth_config_unavailable', 'a credential with no certain owner is refused when bound');
  PERFORM public.upsert_settings_value_v1(v_cat, 'tenant', v_org_a, v_args || jsonb_build_object('auth_config_id', v_shared_cred), 'migration:pgtap', 1, 'pgtap');
  RETURN NEXT is(pg_temp.signed_as(t_a), 'platform', 'a bound shared credential works');
  PERFORM public.upsert_settings_value_v1(v_cat, 'tenant', v_org_a, v_args || jsonb_build_object('auth_config_id', v_a_cred), 'migration:pgtap', 1, 'pgtap');
  RETURN NEXT is(pg_temp.signed_as(t_a), 'tenant-a-1', 'a bound own credential works');

  -- 4. The same rule when the request is signed, for a request that did not come through intake.
  FOR v_args IN SELECT * FROM jsonb_array_elements(jsonb_build_array(
    jsonb_build_object('cred', v_b_cred, 'org', v_org_a, 'ok', false, 'name', 'A''s request that names B''s credential is not signed'),
    jsonb_build_object('cred', gen_random_uuid(), 'org', v_org_a, 'ok', false, 'name', 'an unknown credential answers the same'),
    jsonb_build_object('cred', v_b_cred, 'org', NULL, 'ok', false, 'name', 'a request of no organization cannot use B''s credential'),
    jsonb_build_object('cred', v_b_cred, 'org', v_org_b, 'ok', true, 'name', 'B''s request is signed'),
    jsonb_build_object('cred', v_shared_cred, 'org', NULL, 'ok', true, 'name', 'a platform request uses the shared credential')))
  LOOP
    INSERT INTO public.outbound_calls (call_type, target_type, target_id, method, url, headers, body, context)
    VALUES ('provider_api', 'provider', v_shared, 'POST', 'https://example.test/up', '{}', '{}',
      jsonb_strip_nulls(jsonb_build_object('organization_id', v_args->'org', 'auth', jsonb_build_object(
        'mode', 'basic_auth_header', 'auth_type', 'basic_auth', 'header', 'authorization', 'auth_config_id', v_args->'cred'))))
    RETURNING id INTO v_job;
    IF (v_args->>'ok')::boolean THEN
      RETURN NEXT lives_ok(format('SELECT public.get_job_call_spec(%L)', v_job), v_args->>'name');
    ELSE
      RETURN NEXT throws_ok(format('SELECT public.get_job_call_spec(%L)', v_job), 'P0001',
        format('get_job_call_spec: credentials_missing (auth_config_id=%s job_id=%s)', v_args->>'cred', v_job), v_args->>'name');
    END IF;
  END LOOP;
  INSERT INTO public.outbound_calls (call_type, target_type, target_id, method, url, headers, body, context)
  VALUES ('provider_api', 'provider', v_shared, 'POST', 'https://example.test/up', '{}', '{}',
    '{"auth": {"mode": "basic_auth_header", "auth_type": "basic_auth", "header": "authorization"}}')
  RETURNING id INTO v_job;
  RETURN NEXT is(split_part(convert_from(decode(split_part(public.get_job_call_spec(v_job) #>> '{headers,authorization}', ' ', 2), 'base64'), 'utf8'), ':', 1),
    'platform', 'without a named credential a platform request picks the shared one, not the newest');

  -- 5. Binding from the console.
  v_args := jsonb_build_object('provider_id', v_shared, 'provider_account_category', v_cat, 'scope_type', 'tenant', 'company_id', '1');
  PERFORM pg_temp.act_as(u_a);
  RETURN NEXT throws_ok(format('SELECT public.ui_bind_provider_account_credential_v1(%L::jsonb)', v_args || jsonb_build_object('auth_config_id', v_b_cred)),
    '23503', format('ui_bind_provider_account_credential_v1 provider_auth_config %s not found', v_b_cred), 'A cannot bind B''s credential, and it looks unknown');
  RETURN NEXT throws_ok(format('SELECT public.ui_bind_provider_account_credential_v1(%L::jsonb)', v_args || jsonb_build_object('auth_config_id', v_unresolved)),
    '23503', NULL, 'A cannot bind a credential with no certain owner');
  RETURN NEXT lives_ok(format('SELECT public.ui_bind_provider_account_credential_v1(%L::jsonb)', v_args || jsonb_build_object('auth_config_id', v_shared_cred)),
    'A can bind a shared credential');
  v_result := public.ui_bind_provider_account_credential_v1(v_args || '{"credentials": {"username": "a-console", "password": "synthetic"}}');
  v_a_bound := (v_result->>'auth_config_id')::uuid;
  v_vault_a := (v_result->>'credentials_vault_id')::uuid;
  RETURN NEXT is((SELECT owner_organization_id FROM public.provider_auth_configs WHERE id = v_a_bound), v_org_a, 'a credential A stores belongs to A');
  RETURN NEXT is(pg_temp.signed_as(t_a), 'a-console', 'and signs A''s requests');
  PERFORM pg_temp.act_as(u_b);
  v_vault_b := (public.ui_bind_provider_account_credential_v1(v_args || '{"credentials": {"username": "b-console", "password": "synthetic"}}')->>'credentials_vault_id')::uuid;
  PERFORM pg_temp.act_as(u_a);
  RETURN NEXT throws_ok(format('SELECT public.ui_bind_provider_account_credential_v1(%L::jsonb)', v_args || jsonb_build_object('credentials_vault_id', v_vault_b)),
    '42501', format('ui_bind_provider_account_credential_v1 credentials_vault_id %s is not available', v_vault_b), 'A cannot attach the secret of B');
  RETURN NEXT throws_ok(format('SELECT public.ui_bind_provider_account_credential_v1(%L::jsonb)', v_args || jsonb_build_object('credentials_vault_id', v_pack)),
    '42501', format('ui_bind_provider_account_credential_v1 credentials_vault_id %s is not available', v_pack), 'an unknown secret answers the same');
  RETURN NEXT lives_ok(format('SELECT public.ui_bind_provider_account_credential_v1(%L::jsonb)', v_args || jsonb_build_object('credentials_vault_id', v_vault_a)),
    'A can attach its own secret again');

  -- 6. Create and rotate from the console.
  PERFORM pg_temp.act_as(u_b);
  v_args := jsonb_build_object('provider_id', v_own_provider, 'auth_type', 'basic_auth');
  RETURN NEXT throws_ok(format('SELECT public.ui_upsert_provider_auth_config_v1(%L::jsonb)',
      v_args || jsonb_build_object('credentials_vault_id', v_vault_a, 'credentials', '{"username": "x", "password": "y"}'::jsonb)),
    '42501', NULL, 'B cannot attach or overwrite the secret of A');
  RETURN NEXT lives_ok(format('SELECT public.ui_upsert_provider_auth_config_v1(%L::jsonb)',
    v_args || '{"credentials": {"username": "b-new", "password": "synthetic"}}'), 'B can store a credential on its own provider');
  RETURN NEXT throws_ok(format('SELECT public.ui_upsert_provider_auth_config_v1(%L::jsonb)',
      v_args || jsonb_build_object('credentials', '{"username": "x", "password": "y"}'::jsonb, 'owner_organization_id', v_org_a)),
    '42501', NULL, 'a tenant cannot store a credential for another tenant');
  PERFORM pg_temp.act_as(u_platform);
  v_result := public.ui_upsert_provider_auth_config_v1(jsonb_build_object('config_id', v_unresolved, 'owner_organization_id', v_org_b));
  RETURN NEXT ok((SELECT owner_organization_id = v_org_b AND NOT owner_unresolved FROM public.provider_auth_configs WHERE id = v_unresolved),
    'a platform account can settle the owner');
  v_result := public.ui_upsert_provider_auth_config_v1(jsonb_build_object('config_id', v_unresolved, 'owner_organization_id', NULL));
  RETURN NEXT ok((SELECT owner_organization_id IS NULL AND NOT owner_unresolved FROM public.provider_auth_configs WHERE id = v_unresolved),
    'or share the credential with every organization');
  v_result := public.ui_upsert_provider_auth_config_v1(jsonb_build_object('config_id', v_b_cred, 'credentials', '{"username": "tenant-b", "password": "rotated"}'::jsonb));
  RETURN NEXT is((SELECT owner_organization_id FROM public.provider_auth_configs WHERE id = v_b_cred), v_org_b, 'a rotation keeps the owner');

  -- 7. Webhook signing secret and the credential list.
  PERFORM pg_temp.act_as(NULL);
  INSERT INTO public.provider_auth_configs (provider_id, auth_type, credentials, owner_organization_id)
  VALUES (v_shared, 'hmac', '{"signing_secret": "synthetic"}', v_org_b) RETURNING id INTO v_hmac_b;
  PERFORM pg_temp.act_as(u_a);
  RETURN NEXT throws_ok(format('SELECT public.apply_webhook_source_hmac_policy_v1(%L, TRUE, %L)', v_source_a, v_hmac_b), '23503', NULL,
    'A''s webhook source cannot use B''s signing secret');
  PERFORM public.upsert_settings_value_v1(v_cat, 'source', v_source_a, jsonb_build_object('enabled', true, 'company_id', '1', 'auth_config_id', v_b_cred), 'migration:pgtap', 1, 'pgtap');
  RETURN NEXT is((SELECT count(*) FROM public.integration_credential_directory_rows_v1() r WHERE r.id = v_b_cred), 0::bigint,
    'A''s credential list does not show B''s credential, even when a setting names it');
  RETURN NEXT is((SELECT count(*) FROM public.integration_credential_directory_rows_v1() r
    JOIN public.provider_auth_configs p ON p.id = r.id WHERE p.credentials_vault_id = v_vault_a), 1::bigint, 'A''s list shows A''s bound credential');
  RETURN NEXT ok(NOT has_function_privilege('authenticated', 'public.provider_auth_config_usable_by_org_v1(uuid,uuid)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.provider_auth_secret_owned_by_org_v1(uuid,uuid)', 'EXECUTE'),
    'signed-in users cannot ask who may use a credential');
END;
$test$;

SELECT * FROM pg_temp.test_provider_credential_owner_v1();
SELECT * FROM finish();
ROLLBACK;
