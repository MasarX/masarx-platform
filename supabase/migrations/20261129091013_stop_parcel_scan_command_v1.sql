BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

DO $migration$
DECLARE
  registry RECORD;
  command CONSTANT JSONB := '{
    "key": "stop_parcel_scan.record",
    "label": "Record stop parcel scan",
    "schema_category": "resource:stop_parcel_scan",
    "capability": "tasks.complete",
    "selection": {"mode": "single", "min_count": 1, "max_count": 1},
    "execution": {
      "type": "rpc",
      "rpc": "record_scan_event_v1",
      "payload_key": "p_scan",
      "params": {"p_scan": {"scan_type": "stop_parcel"}},
      "input_schema": {
        "version": "v1",
        "title": "Enter parcel barcode",
        "fields": [
          {"key": "barcode", "label": "Parcel barcode", "type": "text", "required": true},
          {"key": "metadata.scan_input_mode", "label": "Input mode", "type": "text", "required": true, "default_value": "manual_entry"},
          {"key": "metadata.scan_reason_code", "label": "Reason", "type": "lookup", "lookup_category": "stop_scan_manual_entry_reason", "required": true},
          {"key": "metadata.scan_reason_note", "label": "Note", "type": "textarea", "required": false}
        ]
      }
    }
  }'::jsonb;
BEGIN
  SELECT s.category, s.scope_type, s.scope_id, s.cached_value, sv.schema_version, sv.value
    INTO STRICT registry
  FROM public.settings s
  JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
  WHERE s.category = 'ui_command_registry' AND s.scope_type = 'global' AND s.scope_id IS NULL
  FOR UPDATE OF s, sv;

  IF registry.cached_value IS DISTINCT FROM registry.value
     OR jsonb_typeof(registry.value->'commands') IS DISTINCT FROM 'array'
     OR registry.value->'commands' @> jsonb_build_array(jsonb_build_object('key', command->>'key')) THEN
    RAISE EXCEPTION 'Cannot append stop_parcel_scan.record to the global ui_command_registry';
  END IF;

  PERFORM 1 FROM public.upsert_settings_value_v1(
    registry.category, registry.scope_type, registry.scope_id,
    jsonb_set(registry.value, '{commands}', (registry.value->'commands') || jsonb_build_array(command), FALSE),
    registry.schema_version, 'Register the FieldOps stop parcel scan and its manual-entry reason lookup');

  DELETE FROM public.settings_cache WHERE cache_key LIKE 'ui_command_registry:%';
END;
$migration$;

COMMIT;
