-- Let the source editor read the settings it saves. ui_read_registry returns only
-- listed columns, so without this the signing profile and the signed timestamp
-- settings read back empty. Every scope keeps its own copy of the registry; a
-- copy that lists the directory gains the three columns. The profile is an id,
-- not a credential, and no role gains a capability.
BEGIN;
SET LOCAL lock_timeout = '10s';

DO $registry$
DECLARE
  v_columns CONSTANT text[] := ARRAY['hmac_auth_config_id', 'hmac_timestamp_header', 'hmac_tolerance_seconds'];
  v_setting record;
  v_resources jsonb;
BEGIN
  FOR v_setting IN
    SELECT s.scope_type, s.scope_id, sv.value, sv.schema_version
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id
       AND sv.category = s.category AND sv.scope_hash = s.scope_hash
     WHERE s.category = 'ui_read_registry'
     ORDER BY s.scope_type, s.scope_id NULLS FIRST
       FOR UPDATE OF s, sv
  LOOP
    SELECT jsonb_agg(CASE
             WHEN r.value->>'key' = 'webhook_source_directory' AND jsonb_typeof(r.value->'select') = 'array' THEN
               jsonb_set(r.value, '{select}', (r.value->'select') || COALESCE((
                 SELECT jsonb_agg(c.name ORDER BY c.position)
                   FROM unnest(v_columns) WITH ORDINALITY AS c(name, position)
                  WHERE NOT (r.value->'select') ? c.name
               ), '[]'::jsonb))
             ELSE r.value
           END ORDER BY r.position)
      INTO v_resources
      FROM jsonb_array_elements(v_setting.value->'resources') WITH ORDINALITY AS r(value, position);

    IF v_resources IS DISTINCT FROM v_setting.value->'resources' AND v_resources IS NOT NULL THEN
      PERFORM public.upsert_settings_value_v1('ui_read_registry', v_setting.scope_type, v_setting.scope_id,
        jsonb_set(v_setting.value, '{resources}', v_resources),
        'migration:20261226154500_webhook_source_directory_hmac_reads_v1.sql', v_setting.schema_version,
        'Read back the webhook signing profile and signed timestamp settings');
    END IF;
  END LOOP;
  DELETE FROM public.settings_cache WHERE cache_key LIKE 'ui_read_registry:%';
END;
$registry$;

COMMIT;
