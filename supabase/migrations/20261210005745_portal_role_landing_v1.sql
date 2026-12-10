-- #2264: signed-in Portal senders land on their own shipment list.
-- 1) ui_dashboard_config gains an optional `landing` map (app key -> rules of role keys and an in-app path),
--    read through the existing scope-resolved ui_dashboard_config_v1. The platform default sends the
--    sender_user role to /resources/shipments in the Portal; every other role keeps the dashboard.
-- 2) The Portal Overview navigation item opens the dashboard's own /overview route, so a role that lands
--    elsewhere keeps the dashboard one click away.
-- Additive only: the prior release ignores `landing`, and /portal/overview is a new route it never links to;
-- its Overview item reaching /overview only after this release ships is the intended order.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';
SELECT pg_advisory_xact_lock(hashtext('20261210005745_portal_role_landing_v1'));

DO $portal_role_landing$
DECLARE
  v_actor CONSTANT TEXT := 'migration:20261210005745_portal_role_landing_v1.sql';
  v_root CONSTANT TEXT := public.get_root_scope_type_key_v1();
  v_landing_schema CONSTANT JSONB := '{"type":["object","null"],"propertyNames":{"pattern":"^[a-z][a-z0-9_]*$"},"additionalProperties":{"type":["array","null"],"maxItems":20,"items":{"type":"object","additionalProperties":false,"properties":{"user_types":{"type":"array","minItems":1,"maxItems":20,"uniqueItems":true,"items":{"type":"string","pattern":"^[a-z][a-z0-9_]*$"}},"path":{"type":"string","pattern":"^/[A-Za-z0-9_-][A-Za-z0-9_./-]*$"}},"required":["user_types","path"]}}}'::jsonb;
  v_landing CONSTANT JSONB := '{"portal":[{"user_types":["sender_user"],"path":"/resources/shipments"}]}'::jsonb;
  v_overview_href CONSTANT TEXT := '/portal/overview';
  v_schema public.schema_registry%ROWTYPE;
  v_schema_version INTEGER;
  v_row RECORD;
  v_sections JSONB;
  v_next JSONB;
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

  FOR v_row IN
    SELECT s.scope_type, s.scope_id, sv.value, sv.schema_version
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
     WHERE s.category = 'ui_navigation'
       AND jsonb_typeof(sv.value #> '{apps,portal,sections}') = 'array'
     ORDER BY s.scope_type, s.scope_id NULLS FIRST
  LOOP
    SELECT COALESCE(jsonb_agg(
             CASE WHEN jsonb_typeof(section.value->'items') = 'array' THEN
               jsonb_set(section.value, '{items}', (
                 SELECT COALESCE(jsonb_agg(
                          CASE WHEN item.value->>'id' = 'portal-home' AND item.value->>'href' = '/portal'
                               THEN jsonb_set(item.value, '{href}', to_jsonb(v_overview_href), FALSE)
                               ELSE item.value END
                          ORDER BY item.ordinal), '[]'::jsonb)
                   FROM jsonb_array_elements(section.value->'items') WITH ORDINALITY AS item(value, ordinal)
               ), FALSE)
             ELSE section.value END
             ORDER BY section.ordinal), '[]'::jsonb)
      INTO v_sections
      FROM jsonb_array_elements(v_row.value #> '{apps,portal,sections}') WITH ORDINALITY AS section(value, ordinal);
    v_next := jsonb_set(v_row.value, '{apps,portal,sections}', v_sections, FALSE);
    IF v_next IS DISTINCT FROM v_row.value THEN
      PERFORM public.upsert_settings_value_v1(
        'ui_navigation', v_row.scope_type, v_row.scope_id, v_next,
        v_actor, v_row.schema_version,
        'Portal Overview opens the dashboard route so a role that lands elsewhere keeps it (#2264)'
      );
    END IF;
  END LOOP;

  DELETE FROM public.settings_cache
   WHERE cache_key LIKE 'ui_dashboard_config:%'
      OR cache_key LIKE 'ui_navigation:%';
END;
$portal_role_landing$;

COMMIT;
