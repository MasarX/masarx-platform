BEGIN;
SET LOCAL search_path = extensions, public, pg_temp;

SELECT plan(7);

SELECT ok(
  has_function_privilege('service_role', signature, 'EXECUTE')
  AND NOT has_function_privilege('anon', signature, 'EXECUTE')
  AND NOT has_function_privilege('authenticated', signature, 'EXECUTE'),
  format('%s retains service_role EXECUTE and denies direct client EXECUTE', signature)
)
FROM (VALUES
  ('public.integration_plugin_baseline_entry_hash_v1(jsonb)'),
  ('public.integration_plugin_baseline_plugin_key_v1(text,jsonb)'),
  ('public.integration_plugin_baseline_policy_default_v1()'),
  ('public.integration_plugin_baseline_profile_v1(uuid,text)'),
  ('public.integration_plugin_baseline_readiness_v1(text,uuid)'),
  ('public.integration_plugin_baseline_scope_context_v1(text,uuid)'),
  ('public.resolve_integration_plugin_baseline_policy_v1(uuid)')
) AS legacy(signature);

SELECT finish();
ROLLBACK;
