-- Map the client and sender partition columns of the feedback_events read resource
-- so customer-scoped reads fail closed to the caller's own rows (#2558).
BEGIN;

DO $registry$
DECLARE
  v_setting record;
  v_next jsonb;
BEGIN
  SELECT s.scope_type, s.scope_id, sv.value, sv.schema_version INTO STRICT v_setting
  FROM public.settings s
  JOIN public.settings_versions sv ON sv.id = s.settings_version_id
    AND sv.category = s.category AND sv.scope_hash = s.scope_hash AND sv.value = s.cached_value
  WHERE s.category = 'ui_read_registry' AND s.scope_type = public.get_root_scope_type_key_v1()
    AND s.scope_id IS NULL AND sv.approved_at IS NOT NULL AND sv.effective_until IS NULL
  FOR UPDATE OF s, sv;

  IF (SELECT count(*) FROM jsonb_array_elements(v_setting.value->'resources') r
       WHERE r->>'key' = 'feedback_events'
         AND r#>>'{scope_columns,tenant}' = 'organization_id') <> 1 THEN
    RAISE EXCEPTION 'Feedback scope columns require one tenant-mapped feedback_events read resource';
  END IF;

  SELECT jsonb_agg(CASE WHEN resource->>'key' = 'feedback_events'
      THEN jsonb_set(resource, '{scope_columns}', (resource->'scope_columns')
        || jsonb_build_object('client', 'client_id', 'sender', 'sender_id'))
      ELSE resource END ORDER BY ordinal)
    INTO v_next
    FROM jsonb_array_elements(v_setting.value->'resources') WITH ORDINALITY AS resources(resource, ordinal);

  PERFORM public.upsert_settings_value_v1('ui_read_registry', v_setting.scope_type, v_setting.scope_id,
    jsonb_set(v_setting.value, '{resources}', v_next),
    'migration:20261217062644_feedback_events_ui_read_scope_columns_v1.sql', v_setting.schema_version,
    'Map client and sender scope columns for delivery feedback readback');
  DELETE FROM public.settings_cache WHERE cache_key LIKE 'ui_read_registry:%';
END;
$registry$;

COMMIT;
