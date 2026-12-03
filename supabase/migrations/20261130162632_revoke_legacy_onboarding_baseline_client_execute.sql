BEGIN;

-- The current onboarding bootstrap and readiness use the replacement baseline.
-- Legacy SECURITY DEFINER callers use their owner's privileges.
REVOKE EXECUTE ON FUNCTION public.integration_plugin_baseline_entry_hash_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.integration_plugin_baseline_entry_hash_v1(jsonb) TO service_role;
REVOKE EXECUTE ON FUNCTION public.integration_plugin_baseline_plugin_key_v1(text,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.integration_plugin_baseline_plugin_key_v1(text,jsonb) TO service_role;
REVOKE EXECUTE ON FUNCTION public.integration_plugin_baseline_policy_default_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.integration_plugin_baseline_policy_default_v1() TO service_role;
REVOKE EXECUTE ON FUNCTION public.integration_plugin_baseline_profile_v1(uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.integration_plugin_baseline_profile_v1(uuid,text) TO service_role;
REVOKE EXECUTE ON FUNCTION public.integration_plugin_baseline_readiness_v1(text,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.integration_plugin_baseline_readiness_v1(text,uuid) TO service_role;
REVOKE EXECUTE ON FUNCTION public.integration_plugin_baseline_scope_context_v1(text,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.integration_plugin_baseline_scope_context_v1(text,uuid) TO service_role;
REVOKE EXECUTE ON FUNCTION public.resolve_integration_plugin_baseline_policy_v1(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_integration_plugin_baseline_policy_v1(uuid) TO service_role;

COMMIT;
