BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;

SELECT plan(48);

SELECT is((SELECT count(*) FROM public.settings_category_registry
  WHERE cardinality(console_read_capabilities) > 0),
  52::bigint, 'all backfilled Console capabilities match a registered category');

SELECT is((SELECT count(*) FROM public.settings_category_registry r
  JOIN public.settings s ON s.category = r.category AND s.scope_type = 'global' AND s.scope_id IS NULL
  JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
  JOIN public.schema_registry sr ON sr.category = r.category AND sr.version = sv.schema_version AND sr.is_active
  WHERE cardinality(r.console_read_capabilities) > 0
    AND sv.approved_at IS NOT NULL AND sv.effective_from IS NOT NULL
    AND sv.change_reason = 'Register Console V2 settings defaults'
    AND sv.system_actor LIKE 'migration:%_console_settings_read_v1.sql'),
  15::bigint, 'the Console defaults have active schemas and approved versions with system attribution');

DO $fixture$
DECLARE
  own_org UUID := gen_random_uuid();
  foreign_org UUID := gen_random_uuid();
  foreign_client UUID := gen_random_uuid();
  operator_id UUID := gen_random_uuid();
  viewer_id UUID := gen_random_uuid();
  version_id UUID;
  baseline JSONB;
  schema_version INTEGER;
BEGIN
  INSERT INTO public.organizations (id, name, slug, billing_status)
  VALUES (own_org, 'Console settings own', 'settings-' || own_org, 'active'),
         (foreign_org, 'Console settings foreign', 'settings-' || foreign_org, 'active');

  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (foreign_client, foreign_org, 'Foreign client', 'settings-' || foreign_client, 'active');

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  VALUES (operator_id, own_org, operator_id || '@example.test', 'Gateway operator', 'ops_admin', 'active', 'platform', NULL),
         (viewer_id, own_org, viewer_id || '@example.test', 'Billing viewer', 'billing_viewer', 'active', 'tenant', NULL);

  SELECT sv.value, sv.schema_version INTO STRICT baseline, schema_version
  FROM public.settings s JOIN public.settings_versions sv ON sv.id = s.settings_version_id
  WHERE s.category = 'map_policy' AND s.scope_type = 'global' AND s.scope_id IS NULL;

  SELECT settings_version_id INTO STRICT version_id
  FROM public.upsert_settings_value_v1(
    'map_policy', 'tenant', own_org, baseline, schema_version, 'Console read fixture'
  );
  PERFORM public.upsert_settings_value_v1(
    'map_policy', 'tenant', foreign_org, baseline, schema_version, 'Foreign read fixture'
  );

  -- Exercise a legacy cached value that predates the current schema and redaction.
  UPDATE public.settings
  SET cached_value = cached_value || jsonb_build_object('client_secret', gen_random_uuid())
  WHERE category = 'map_policy' AND scope_type = 'tenant' AND scope_id = own_org;

  PERFORM set_config('test.console_settings_org', own_org::text, TRUE);
  PERFORM set_config('test.console_settings_foreign_org', foreign_org::text, TRUE);
  PERFORM set_config('test.console_settings_foreign_client', foreign_client::text, TRUE);
  PERFORM set_config('test.console_settings_operator', operator_id::text, TRUE);
  PERFORM set_config('test.console_settings_viewer', viewer_id::text, TRUE);
  PERFORM set_config('test.console_settings_version', version_id::text, TRUE);
END;
$fixture$;

SELECT ok(NOT has_function_privilege('anon', 'api.resolve_console_settings_v1(text,jsonb)', 'EXECUTE'),
  'anon has no execute grant');
SELECT ok(NOT has_function_privilege('service_role', 'api.resolve_console_settings_v1(text,jsonb)', 'EXECUTE'),
  'the browser RPC grants execute only to authenticated');
SELECT ok(has_function_privilege('service_role', 'api.resolve_settings_row_from_policy_context_v1(text,jsonb)', 'EXECUTE'),
  'the service role keeps the existing resolver');

SET LOCAL ROLE anon;
SELECT throws_ok($$SELECT * FROM api.resolve_console_settings_v1('api_gateway_thresholds', '{}')$$,
  '42501', NULL, 'anonymous RPC access is denied');
RESET ROLE;

SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', current_setting('test.console_settings_operator'), TRUE);
SELECT set_config('request.jwt.claims', jsonb_build_object(
  'role', 'authenticated', 'sub', current_setting('request.jwt.claim.sub'))::text, TRUE);
SET LOCAL ROLE authenticated;

SELECT ok(public.user_has_capability_v1('api_gateway.read',
  'tenant', current_setting('test.console_settings_org')::uuid), 'the hosted operator role can read the gateway');
SELECT ok((SELECT jsonb_typeof(value -> 'usage_pct_warn') = 'number'
  FROM api.resolve_console_settings_v1('api_gateway_thresholds', '{}')), 'the gateway gets its shared alert threshold');
SELECT is((SELECT settings_version_id FROM api.resolve_console_settings_v1('map_policy', '{}')),
  current_setting('test.console_settings_version')::uuid, 'omitting context still selects the caller tenant version');
SELECT is((SELECT value ->> 'client_secret' FROM api.resolve_console_settings_v1('map_policy', '{}')),
  'REDACTED', 'the browser gets the tenant policy with credential fields redacted');
SELECT ok((SELECT value_redacted FROM api.resolve_console_settings_v1('map_policy', '{}')),
  'the response identifies values that cannot prefill an edit');
SELECT ok((SELECT EXISTS (
  SELECT 1 FROM jsonb_array_elements(policy.value #> '{task_snooze,options}') AS option
  WHERE option -> 'value' = policy.value #> '{task_snooze,default_key}'
) FROM api.resolve_console_settings_v1('ui_presentation_policy', '{}') AS policy), 'task snooze keeps its configured default option');

SELECT throws_ok(format('SELECT * FROM api.resolve_console_settings_v1(''map_policy'', %L::jsonb)',
  jsonb_build_object('organization_id', current_setting('test.console_settings_foreign_org'))),
  '42501', NULL, 'even a platform operator cannot select another tenant');
SELECT throws_ok(format('SELECT * FROM api.resolve_console_settings_v1(''api_gateway_thresholds'', %L::jsonb)',
  jsonb_build_object('organization_id', current_setting('test.console_settings_org'),
                     'client_id', current_setting('test.console_settings_foreign_client'))),
  '42501', NULL, 'an own tenant claim cannot hide a foreign nested scope');
SELECT throws_ok($$SELECT * FROM api.resolve_console_settings_v1('api_gateway_thresholds', '[]')$$,
  '22023', NULL, 'non-object context is rejected');
SELECT throws_ok($$SELECT * FROM api.resolve_console_settings_v1('api_gateway_thresholds', '{"organization_id":"invalid"}')$$,
  '22023', NULL, 'malformed tenant cannot read the shared default');
SELECT throws_ok(format('SELECT * FROM api.resolve_console_settings_v1(''api_gateway_thresholds'', %L::jsonb)',
  jsonb_build_object('tenant_id', current_setting('test.console_settings_foreign_org'))),
  '22023', NULL, 'noncanonical tenant selectors are rejected');
SELECT throws_ok($$SELECT * FROM api.resolve_settings_row_from_policy_context_v1('api_gateway_thresholds', '{}')$$,
  '42501', NULL, 'an authorized operator still cannot use the service RPC');
SELECT throws_ok($$SELECT * FROM api.resolve_console_settings_v1('qa_unregistered_console_settings', '{}')$$,
  '42501', 'Console settings read denied', 'an operator cannot read an unregistered category');
RESET ROLE;

SELECT set_config('request.jwt.claim.sub', current_setting('test.console_settings_viewer'), TRUE);
SELECT set_config('request.jwt.claims', jsonb_build_object(
  'role', 'authenticated', 'sub', current_setting('request.jwt.claim.sub'))::text, TRUE);
SET LOCAL ROLE authenticated;

SELECT ok((SELECT length(value ->> 'iso_code') = 3 FROM api.resolve_console_settings_v1('tenant_currency', '{}')),
  'a billing viewer can read an allowed policy for the same tenant');
SELECT throws_ok(format('SELECT * FROM api.resolve_console_settings_v1(''tenant_currency'', %L::jsonb)',
  jsonb_build_object('organization_id', current_setting('test.console_settings_foreign_org'))),
  '42501', 'Console settings read denied', 'a tenant viewer cannot read the same allowed category for another tenant');
SELECT throws_ok($$SELECT * FROM api.resolve_console_settings_v1('api_gateway_thresholds', '{}')$$,
  '42501', NULL, 'a same-tenant billing viewer cannot read gateway settings');
RESET ROLE;

CREATE FUNCTION pg_temp.console_settings_scope_cases()
RETURNS SETOF TEXT LANGUAGE plpgsql AS $test$
DECLARE
  own_org UUID := current_setting('test.console_settings_org')::uuid;
  foreign_org UUID := current_setting('test.console_settings_foreign_org')::uuid;
  tenant_version UUID := current_setting('test.console_settings_version')::uuid;
  platform_actor UUID := current_setting('test.console_settings_operator')::uuid;
  client_id UUID := gen_random_uuid();
  peer_client UUID := gen_random_uuid();
  sender_id UUID := gen_random_uuid();
  peer_sender UUID := gen_random_uuid();
  own_source UUID := gen_random_uuid();
  foreign_source UUID := gen_random_uuid();
  own_branch UUID := gen_random_uuid();
  foreign_branch UUID := gen_random_uuid();
  mapping_id UUID := gen_random_uuid();
  client_actor UUID := gen_random_uuid();
  sender_actor UUID := gen_random_uuid();
  gateway_actor UUID := gen_random_uuid();
  provider_actor UUID := gen_random_uuid();
  plugin_actor UUID := gen_random_uuid();
  settings_actor UUID := gen_random_uuid();
  unprivileged_actor UUID := gen_random_uuid();
  missing_actor UUID := gen_random_uuid();
  provider_category TEXT := 'qa_console_provider_' || replace(gen_random_uuid()::text, '-', '');
  provider_version UUID;
  client_map_version UUID;
  sender_map_version UUID;
  access_policy JSONB;
  access_schema INTEGER;
  access_roles JSONB;
  subject RECORD;
  source_case RECORD;
  own_source_ctx JSONB := jsonb_build_object('webhook_source_id', own_source);
  foreign_source_ctx JSONB := jsonb_build_object('webhook_source_id', foreign_source);
BEGIN
  PERFORM set_config('request.jwt.claim.sub', '', TRUE);
  PERFORM set_config('request.jwt.claims', '{}', TRUE);

  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (client_id, own_org, 'Scoped client', 'settings-' || client_id, 'active'),
         (peer_client, own_org, 'Sibling client', 'settings-' || peer_client, 'active');
  INSERT INTO public.senders (id, client_id, name, status)
  VALUES (sender_id, client_id, 'Scoped sender', 'active'),
         (peer_sender, client_id, 'Sibling sender', 'active');
  INSERT INTO public.mapping_configs (id, mapping_type, mapping_key, mapping_config, mapping_version)
  VALUES (mapping_id, 'webhook_inbound', 'settings-' || mapping_id, '{}', 1);
  INSERT INTO public.webhook_sources (
    id, organization_id, source_identifier, name, provider_type, auth_token_hash, mapping_config_id
  )
  SELECT id, organization_id, 'settings-' || id, 'Settings source', 'api_gateway',
         extensions.crypt(gen_random_uuid()::text, extensions.gen_salt('bf')), mapping_id
  FROM (VALUES (own_source, own_org), (foreign_source, foreign_org)) AS source(id, organization_id);
  INSERT INTO public.branches (id, organization_id, code, name, timezone)
  VALUES (own_branch, own_org, 'settings', 'Settings resource', 'UTC'),
         (foreign_branch, foreign_org, 'settings', 'Foreign settings resource', 'UTC');

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  SELECT id, own_org, id || '@example.test', name, 'sender_user', 'active', scope_type, scope_id
  FROM (VALUES
    (client_actor, 'Client reader', 'client', client_id),
    (sender_actor, 'Sender reader', 'sender', sender_id),
    (gateway_actor, 'Gateway reader', 'tenant', NULL),
    (provider_actor, 'Provider reader', 'tenant', NULL),
    (plugin_actor, 'Plugin reader', 'tenant', NULL),
    (settings_actor, 'Settings reader', 'tenant', NULL),
    (unprivileged_actor, 'Unprivileged reader', 'tenant', NULL)
  ) AS actor(id, name, scope_type, scope_id);

  SELECT sv.value, sv.schema_version INTO STRICT access_policy, access_schema
  FROM public.settings s JOIN public.settings_versions sv ON sv.id = s.settings_version_id
  WHERE s.category = 'access_control_policy' AND s.scope_type = 'global' AND s.scope_id IS NULL;

  -- Each fixture role carries one capability, so another grant cannot mask a missing check.
  SELECT jsonb_agg(jsonb_build_object('key', 'console_settings_' || name, 'capability_keys', jsonb_build_array(capability)))
  INTO access_roles
  FROM (VALUES ('network', 'network.read'), ('gateway', 'api_gateway.read'),
    ('provider', 'provider_auth.read'), ('plugin', 'integration_plugins.write'),
    ('admin', 'settings.read')) AS role(name, capability);

  access_policy := jsonb_set(access_policy, '{roles}', access_policy->'roles' || access_roles);
  access_policy := jsonb_set(access_policy, '{assignments}',
    access_policy->'assignments' || jsonb_build_object('user_id',
      COALESCE(access_policy#>'{assignments,user_id}', '{}') || jsonb_build_object(
        client_actor::text, '[]'::jsonb, sender_actor::text, '[]'::jsonb,
        gateway_actor::text, '["console_settings_gateway"]'::jsonb,
        provider_actor::text, '["console_settings_provider"]'::jsonb,
        plugin_actor::text, '["console_settings_plugin"]'::jsonb,
        settings_actor::text, '["console_settings_admin"]'::jsonb,
        unprivileged_actor::text, '[]'::jsonb
      )
    )
  );
  PERFORM public.upsert_settings_value_v1(
    'access_control_policy', 'tenant', own_org, access_policy, access_schema, 'Console settings tenant capabilities'
  );
  PERFORM public.upsert_settings_value_v1(
    'access_control_policy', 'client', client_id,
    jsonb_set(access_policy, ARRAY['assignments', 'user_id', client_actor::text], '["console_settings_network"]'),
    access_schema, 'Console settings client capability'
  );
  PERFORM public.upsert_settings_value_v1(
    'access_control_policy', 'sender', sender_id,
    jsonb_set(access_policy, ARRAY['assignments', 'user_id', sender_actor::text], '["console_settings_network"]'),
    access_schema, 'Console settings sender capability'
  );

  PERFORM public.ensure_provider_account_settings_category_v1(provider_category);
  SELECT settings_version_id INTO STRICT provider_version
  FROM public.upsert_settings_value_v1(provider_category, 'source', own_source, '{"enabled":true}', 1, 'Console source fixture');
  SET CONSTRAINTS ALL IMMEDIATE;

  -- Give the client and the sender their own map policy.
  PERFORM public.upsert_settings_value_v1('map_policy', own.scope_type, own.scope_id,
      s.cached_value, sv.schema_version, 'Console settings own map policy')
    FROM (VALUES ('client', client_id), ('sender', sender_id)) AS own(scope_type, scope_id)
    JOIN public.settings s ON s.category = 'map_policy' AND s.scope_type = 'global'
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id;
  SELECT settings_version_id INTO STRICT client_map_version
  FROM public.settings WHERE category = 'map_policy' AND scope_type = 'client' AND scope_id = client_id;
  SELECT settings_version_id INTO STRICT sender_map_version
  FROM public.settings WHERE category = 'map_policy' AND scope_type = 'sender' AND scope_id = sender_id;

  RETURN NEXT throws_ok(format(
    'INSERT INTO public.users (organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
     VALUES (%L, %L, ''Unsupported source user'', ''sender_user'', ''active'', ''source'', %L)',
    own_org, gen_random_uuid() || '@example.test', own_source),
    '23514', NULL, 'the account model rejects source-scoped users');

  FOR subject IN
    SELECT * FROM (VALUES
      (client_actor, 'client', 'client_id', client_id, peer_client, client_map_version),
      (sender_actor, 'sender', 'sender_id', sender_id, peer_sender, sender_map_version)
    ) AS actor(id, scope_type, context_key, own_id, peer_id, own_map_version)
  LOOP
    PERFORM set_config('request.jwt.claim.sub', subject.id::text, TRUE);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', subject.id)::text, TRUE);
    SET LOCAL ROLE authenticated;

    RETURN NEXT is((SELECT settings_version_id FROM api.resolve_console_settings_v1('map_policy', '{}')),
      tenant_version, subject.scope_type || ' uses its own capability to read inherited tenant settings');
    RETURN NEXT is((SELECT settings_version_id FROM api.resolve_console_settings_v1(
      'map_policy', jsonb_build_object(subject.context_key, subject.own_id))),
      subject.own_map_version, subject.scope_type || ' can read through its own scope');
    RETURN NEXT throws_ok(format('SELECT * FROM api.resolve_console_settings_v1(''map_policy'', %L::jsonb)',
      jsonb_build_object(subject.context_key, subject.peer_id)), '42501', 'Console settings read denied',
      subject.scope_type || ' cannot read through a sibling scope');
    RETURN NEXT throws_ok($$SELECT * FROM api.resolve_console_settings_v1('api_gateway_thresholds', '{}')$$,
      '42501', 'Console settings read denied', subject.scope_type || ' needs a capability for the requested category');

    IF subject.scope_type = 'sender' THEN
      RETURN NEXT is((SELECT settings_version_id FROM api.resolve_console_settings_v1(
        'map_policy', jsonb_build_object('client_id', client_id))),
        client_map_version, 'sender uses its sender capability to read through its parent client');
      RETURN NEXT throws_ok(format('SELECT * FROM api.resolve_console_settings_v1(''map_policy'', %L::jsonb)',
        jsonb_build_object('client_id', peer_client)), '42501', 'Console settings read denied',
        'sender cannot read through another client in the same tenant');
    END IF;

    FOR source_case IN
      SELECT * FROM (VALUES ('own-tenant', own_source_ctx), ('foreign-tenant', foreign_source_ctx)) AS source(label, ctx)
    LOOP
      RETURN NEXT throws_ok(format('SELECT * FROM api.resolve_console_settings_v1(%L, %L::jsonb)',
        provider_category, source_case.ctx), '42501', 'Console settings read denied',
        subject.scope_type || ' cannot use an ' || source_case.label || ' source');
    END LOOP;
    RESET ROLE;
  END LOOP;

  FOR subject IN
    SELECT * FROM (VALUES (gateway_actor, 'api_gateway.read'), (provider_actor, 'provider_auth.read'),
      (plugin_actor, 'integration_plugins.write'), (settings_actor, 'settings.read')) AS actor(id, capability)
  LOOP
    PERFORM set_config('request.jwt.claim.sub', subject.id::text, TRUE);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', subject.id)::text, TRUE);
    SET LOCAL ROLE authenticated;

    RETURN NEXT is((SELECT settings_version_id FROM api.resolve_console_settings_v1(provider_category, own_source_ctx)),
      provider_version, subject.capability || ' alone can read the tenant source provider-account settings');
    RESET ROLE;
  END LOOP;

  PERFORM set_config('request.jwt.claim.sub', provider_actor::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', provider_actor)::text, TRUE);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(format('SELECT * FROM api.resolve_console_settings_v1(%L, %L::jsonb)',
    provider_category, foreign_source_ctx), '42501', 'Console settings read denied',
    'an authorized tenant reader cannot use another tenant source');
  RETURN NEXT throws_ok($$SELECT * FROM api.resolve_console_settings_v1('api_gateway_thresholds', '{}')$$,
    '42501', 'Console settings read denied', 'provider_auth.read alone cannot read ordinary gateway settings');
  RESET ROLE;

  PERFORM set_config('request.jwt.claim.sub', unprivileged_actor::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', unprivileged_actor)::text, TRUE);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(format('SELECT * FROM api.resolve_console_settings_v1(%L, %L::jsonb)',
    provider_category, own_source_ctx), '42501', 'Console settings read denied',
    'an unprivileged tenant user cannot read provider-account settings at a visible source');
  RESET ROLE;

  PERFORM set_config('request.jwt.claim.sub', platform_actor::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', platform_actor)::text, TRUE);
  SET LOCAL ROLE authenticated;
  RETURN NEXT ok((SELECT settings_version_id IS NOT NULL FROM api.resolve_console_settings_v1(
    'route_assignment_policy', jsonb_build_object('resource_id', own_branch))),
    'the platform operator can read through a resource in its own organization');
  RETURN NEXT throws_ok(format('SELECT * FROM api.resolve_console_settings_v1(''route_assignment_policy'', %L::jsonb)',
    jsonb_build_object('resource_id', foreign_branch)), '42501', 'Policy context is outside the permitted organization scope',
    'even the platform operator cannot read through a foreign resource');
  RESET ROLE;

  PERFORM set_config('request.jwt.claim.sub', '', TRUE);
  PERFORM set_config('request.jwt.claims', '{"role":"authenticated"}', TRUE);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok($$SELECT * FROM api.resolve_console_settings_v1('map_policy', '{}')$$,
    '42501', 'Console settings require an active tenant session', 'authenticated execution without a subject is denied');
  PERFORM set_config('request.jwt.claim.sub', missing_actor::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', missing_actor)::text, TRUE);
  RETURN NEXT throws_ok($$SELECT * FROM api.resolve_console_settings_v1('map_policy', '{}')$$,
    '42501', 'Console settings require an active tenant session', 'an authenticated subject without an active account is denied');
  RESET ROLE;
END;
$test$;

SELECT * FROM pg_temp.console_settings_scope_cases();


SELECT * FROM finish();
ROLLBACK;
