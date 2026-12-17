-- #2264: signed-in Portal senders land on their own shipment list.
-- ui_dashboard_config gains an optional `landing` map (app key -> rules of role keys and an in-app path), read through
-- the existing scope-resolved ui_dashboard_config_v1. The platform default sends the sender_user role to
-- /resources/shipments in the Portal; every other role keeps the dashboard.
-- Additive only, safe for the prior release on rollback: it ignores `landing`, and ui_navigation is left unchanged
-- (Portal Overview stays at /portal). The new release serves the dashboard at /portal/overview and points the
-- Overview item there at render time, only for a role whose configured landing is elsewhere.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';
SELECT pg_advisory_xact_lock(hashtext('20261217071532_portal_role_landing_v1'));

DO $portal_role_landing$
DECLARE
  v_actor CONSTANT TEXT := 'migration:20261217071532_portal_role_landing_v1.sql';
  v_root CONSTANT TEXT := public.get_root_scope_type_key_v1();
  v_landing_schema CONSTANT JSONB := '{"type":["object","null"],"propertyNames":{"pattern":"^[a-z][a-z0-9_]*$"},"additionalProperties":{"type":["array","null"],"maxItems":20,"items":{"type":"object","additionalProperties":false,"properties":{"user_types":{"type":"array","minItems":1,"maxItems":20,"uniqueItems":true,"items":{"type":"string","pattern":"^[a-z][a-z0-9_]*$"}},"path":{"type":"string","pattern":"^/[A-Za-z0-9_-][A-Za-z0-9_./-]*$"}},"required":["user_types","path"]}}}'::jsonb;
  v_landing CONSTANT JSONB := '{"portal":[{"user_types":["sender_user"],"path":"/resources/shipments"}]}'::jsonb;
  v_schema public.schema_registry%ROWTYPE;
  v_schema_version INTEGER;
  v_row RECORD;
BEGIN
  LOCK TABLE public.schema_registry IN SHARE ROW EXCLUSIVE MODE;
  SELECT * INTO v_schema FROM public.schema_registry
   WHERE category = 'ui_dashboard_config' AND is_active
   ORDER BY version DESC LIMIT 1 FOR UPDATE;
  IF NOT FOUND OR jsonb_typeof(v_schema.schema->'properties') IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'active dashboard config schema is missing or invalid';
  END IF;
  v_schema_version := v_schema.version;
  IF v_schema.schema #> '{properties,landing}' IS NULL THEN
    SELECT COALESCE(MAX(version), 0) + 1 INTO v_schema_version
      FROM public.schema_registry WHERE category = 'ui_dashboard_config';
    INSERT INTO public.schema_registry(category, version, schema, description, examples, is_active)
    VALUES ('ui_dashboard_config', v_schema_version,
      jsonb_set(v_schema.schema, '{properties,landing}', v_landing_schema, TRUE),
      'Dashboard with optional per-app role landing pages', v_schema.examples, TRUE);
    UPDATE public.schema_registry SET is_active = FALSE
     WHERE category = 'ui_dashboard_config' AND version <> v_schema_version AND is_active;
  END IF;

  SELECT s.scope_type, s.scope_id, sv.value
    INTO v_row
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
   WHERE s.category = 'ui_dashboard_config'
     AND s.scope_type = v_root
     AND s.scope_id IS NULL;
  IF NOT FOUND OR jsonb_typeof(v_row.value) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'platform dashboard config setting is missing or invalid';
  END IF;
  -- An existing explicit landing map is operator configuration; keep it.
  IF NOT v_row.value ? 'landing' THEN
    PERFORM public.upsert_settings_value_v1(
      'ui_dashboard_config', v_root, NULL,
      v_row.value || jsonb_build_object('landing', v_landing),
      v_actor, v_schema_version,
      'Portal senders land on their own shipment list (#2264)'
    );
  END IF;

  DELETE FROM public.settings_cache
   WHERE cache_key LIKE 'ui_dashboard_config:%';
END;
$portal_role_landing$;

COMMIT;
