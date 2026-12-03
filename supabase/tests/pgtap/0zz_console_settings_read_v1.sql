BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;

SELECT plan(18);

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
         (viewer_id, own_org, viewer_id || '@example.test', 'Billing viewer', 'billing_viewer', 'active', 'tenant', own_org);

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
RESET ROLE;

SELECT set_config('request.jwt.claim.sub', current_setting('test.console_settings_viewer'), TRUE);
SELECT set_config('request.jwt.claims', jsonb_build_object(
  'role', 'authenticated', 'sub', current_setting('request.jwt.claim.sub'))::text, TRUE);
SET LOCAL ROLE authenticated;

SELECT ok((SELECT length(value ->> 'iso_code') = 3 FROM api.resolve_console_settings_v1('tenant_currency', '{}')),
  'a billing viewer can read an allowed policy for the same tenant');
SELECT throws_ok($$SELECT * FROM api.resolve_console_settings_v1('api_gateway_thresholds', '{}')$$,
  '42501', NULL, 'a same-tenant billing viewer cannot read gateway settings');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
