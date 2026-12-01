BEGIN;

REVOKE EXECUTE ON FUNCTION api.integration_plugin_rotate_credentials_v1(uuid, text, jsonb, timestamptz, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.integration_plugin_rotate_credentials_v1(uuid, text, jsonb, timestamptz, text)
  TO service_role;

REVOKE EXECUTE ON FUNCTION public.tabular_import_prepare_base_v1(jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tabular_import_prepare_base_v1(jsonb)
  TO service_role;

COMMIT;
