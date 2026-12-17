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
SELECT pg_advisory_xact_lock(hashtext('20261217094503_portal_role_landing_v1'));

DO $portal_role_landing$
DECLARE
  v_actor CONSTANT TEXT := 'migration:20261217094503_portal_role_landing_v1.sql';
  v_root CONSTANT TEXT := public.get_root_scope_type_key_v1();
  v_landing_schema CONSTANT JSONB := '{"type":["object","null"],"propertyNames":{"pattern":"^[a-z][a-z0-9_]*$"},"additionalProperties":{"type":["array","null"],"maxItems":20,"items":{"type":"object","additionalProperties":false,"properties":{"user_types":{"type":"array","minItems":1,"maxItems":20,"uniqueItems":true,"items":{"type":"string","pattern":"^[a-z][a-z0-9_]*$"}},"path":{"type":"string","pattern":"^/[A-Za-z0-9_-][A-Za-z0-9_./-]*$"}},"required":["user_types","path"]}}}'::jsonb;
  v_landing CONSTANT JSONB := '{"portal":[{"user_types":["sender_user"],"path":"/resources/shipments"}]}'::jsonb;
  v_schema public.schema_registry%ROWTYPE;
  v_schema_version INTEGER;
  v_row RECORD;
  v_next JSONB;
  v_write RECORD;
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

  -- Lock the root settings row and its current version before reading it (as 202609060700 does), so no settings write
  -- can commit between this read and the write below; a concurrent write waits, or was already committed and is read.
  SELECT s.id AS settings_id, s.settings_version_id, s.scope_type, s.scope_id, s.cached_value, sv.value,
         sv.effective_from, sv.effective_until, sv.approved_at
    INTO v_row
    FROM public.settings s
    JOIN public.settings_versions sv
      ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
     AND sv.category = s.category AND sv.scope_type = s.scope_type
     AND sv.scope_id IS NOT DISTINCT FROM s.scope_id
   WHERE s.category = 'ui_dashboard_config'
     AND s.scope_type = v_root
     AND s.scope_id IS NULL
   FOR UPDATE OF s, sv;
  IF NOT FOUND OR jsonb_typeof(v_row.value) IS DISTINCT FROM 'object'
     OR v_row.cached_value IS DISTINCT FROM v_row.value
     OR v_row.effective_until IS NOT NULL OR v_row.effective_from > clock_timestamp()
     OR v_row.approved_at IS NULL THEN
    RAISE EXCEPTION 'platform dashboard config settings pair is missing or inconsistent';
  END IF;
  -- An existing explicit landing map is operator configuration; keep it.
  IF v_row.value ? 'landing' THEN
    RETURN;
  END IF;
  -- Every other key comes from the locked current value, so it is carried over unchanged.
  v_next := v_row.value || jsonb_build_object('landing', v_landing);
  SELECT w.settings_id, w.settings_version_id INTO v_write
    FROM public.upsert_settings_value_v1(
      'ui_dashboard_config', v_root, NULL, v_next,
      v_actor, v_schema_version,
      'Portal senders land on their own shipment list (#2264)'
    ) AS w;
  -- The write must replace exactly the locked row's pointer with the new value; anything else aborts the migration.
  IF v_write.settings_id IS DISTINCT FROM v_row.settings_id
     OR NOT EXISTS (
       SELECT 1 FROM public.settings s
        WHERE s.id = v_row.settings_id
          AND s.settings_version_id = v_write.settings_version_id
          AND s.cached_value = v_next
     ) THEN
    RAISE EXCEPTION 'platform dashboard config pointer changed during the landing write';
  END IF;

  DELETE FROM public.settings_cache
   WHERE cache_key LIKE 'ui_dashboard_config:%';
END;
$portal_role_landing$;

COMMIT;
