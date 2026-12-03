BEGIN;

SET LOCAL lock_timeout = '30s';

ALTER TABLE public.settings_versions ADD COLUMN system_actor TEXT;

COMMENT ON COLUMN public.settings_versions.system_actor IS
  'Names the non-person source of a settings change, such as migration:<file name>.';

CREATE FUNCTION public.upsert_settings_value_v1(
  p_category TEXT,
  p_scope_type TEXT,
  p_scope_id UUID,
  p_value JSONB,
  p_system_actor TEXT,
  p_schema_version INT,
  p_change_reason TEXT
)
RETURNS TABLE (
  settings_id UUID,
  settings_version_id UUID,
  settings_version_number INT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_write RECORD;
BEGIN
  IF p_system_actor IS NULL OR p_system_actor !~ '[^[:space:]]' THEN
    RAISE EXCEPTION 'upsert_settings_value_v1 requires a system actor'
      USING ERRCODE = '22023';
  END IF;

  -- Use the canonical writer for validation, closeout, and the current pointer.
  SELECT * INTO STRICT v_write
  FROM public.upsert_settings_value_v1(
    p_category, p_scope_type, p_scope_id, p_value, p_schema_version, p_change_reason
  );

  UPDATE public.settings_versions AS sv
     SET system_actor = p_system_actor
    FROM public.settings AS s
   WHERE s.id = v_write.settings_id
     AND sv.scope_hash = s.scope_hash
     AND sv.id = v_write.settings_version_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Failed to attribute settings version %', v_write.settings_version_id;
  END IF;

  RETURN QUERY SELECT v_write.settings_id, v_write.settings_version_id, v_write.settings_version_number;
END;
$function$;

REVOKE ALL ON FUNCTION public.upsert_settings_value_v1(TEXT, TEXT, UUID, JSONB, TEXT, INT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_settings_value_v1(TEXT, TEXT, UUID, JSONB, TEXT, INT, TEXT)
  TO service_role;

-- Match the exact migration reasons across the scopes those migrations wrote.
-- Update only attribution on previously unattributed approved versions.
UPDATE public.settings_versions AS sv
   SET system_actor = source.system_actor
  FROM (VALUES
    ('Add Arabic labels to the FieldOps V2 navigation',
     'migration:20261130190845_fieldops_v2_navigation_arabic_labels_v1.sql'),
    ('Align three FieldOps V2 Arabic navigation labels with the app catalog',
     'migration:20261201123456_fieldops_v2_navigation_arabic_label_wording_v1.sql')
  ) AS source(change_reason, system_actor)
 WHERE sv.category = 'ui_navigation'
   AND sv.change_reason = source.change_reason
   AND sv.approved_at IS NOT NULL
   AND sv.requested_by IS NULL
   AND sv.approved_by IS NULL
   AND sv.system_actor IS NULL;

COMMIT;
