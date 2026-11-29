-- Carry delivery handover proof into the canonical task event.
BEGIN;
SET LOCAL lock_timeout = '30s';

DO $migration$
DECLARE
  definition TEXT := replace(
    pg_get_functiondef('public.submit_fieldops_proof_v1(uuid,text,jsonb,uuid)'::regprocedure),
    E'\r\n', E'\n'
  );
  declaration_anchor CONSTANT TEXT := $sql$
  v_artifact_count INT := 0;$sql$;
  validation_anchor CONSTANT TEXT := $sql$
  SELECT COUNT(DISTINCT artifact_id.value)::int
    INTO v_artifact_count$sql$;
  payload_anchor CONSTANT TEXT := $sql$
    'artifact_ids', CASE WHEN v_artifact_count > 0 THEN v_artifact_ids ELSE NULL END,$sql$;
  pod_anchor CONSTANT TEXT := $sql$
      'artifact_ids', CASE WHEN v_artifact_count > 0 THEN v_artifact_ids ELSE NULL END,$sql$;
  validate_handover CONSTANT TEXT := $sql$
  IF lower(v_stop.stop_kind) = 'delivery' AND v_outcome IN ('delivered', 'partial') THEN
    v_handover_mode := lower(COALESCE(
      NULLIF(btrim(v_evidence->>'handover_mode'), ''),
      NULLIF(btrim(v_evidence #>> '{pod,handover_mode}'), '')
    ));

    IF v_handover_mode IS NOT NULL AND NOT EXISTS (
      SELECT 1
      FROM public.lookup_values lv
      JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
      WHERE ld.category = 'delivery_handover_mode'
        AND lower(lv.value) = v_handover_mode
        AND COALESCE(lv.status, 'active') = 'active'
        AND (lv.effective_from IS NULL OR lv.effective_from <= now())
        AND (lv.effective_until IS NULL OR lv.effective_until > now())
    ) THEN
      RAISE EXCEPTION 'Select an available handover mode to complete the delivery'
        USING ERRCODE = '23514',
          DETAIL = 'fieldops_handover_mode_invalid',
          HINT = 'Refresh the stop and select a handover mode again.';
    END IF;

    IF v_handover_mode IS NOT NULL THEN
      BEGIN
        v_signature_artifact_id := COALESCE(
          NULLIF(btrim(v_evidence->>'signature_artifact_id'), ''),
          NULLIF(btrim(v_evidence #>> '{pod,signature_artifact_id}'), '')
        )::uuid;
      EXCEPTION WHEN invalid_text_representation THEN
        RAISE EXCEPTION 'Capture the delivery signature again' USING ERRCODE = '23514';
      END;

      IF v_signature_artifact_id IS NOT NULL THEN
        IF NOT EXISTS (
          SELECT 1
          FROM public.artifacts a
          WHERE a.id = v_signature_artifact_id
            AND a.organization_id = v_org
            AND lower(COALESCE(a.metadata->>'artifact_kind', '')) = 'signature'
            AND a.metadata->>'route_stop_id' = v_stop.id::text
        ) THEN
          RAISE EXCEPTION 'Capture the delivery signature again' USING ERRCODE = '23514';
        END IF;

        IF NOT (v_artifact_ids ? v_signature_artifact_id::text) THEN
          v_artifact_ids := v_artifact_ids || jsonb_build_array(v_signature_artifact_id);
        END IF;
      END IF;
    END IF;
  END IF;
$sql$;
BEGIN
  IF cardinality(string_to_array(definition, declaration_anchor)) <> 2
     OR cardinality(string_to_array(definition, validation_anchor)) <> 2
     OR cardinality(string_to_array(definition, payload_anchor)) <> 2
     OR cardinality(string_to_array(definition, pod_anchor)) <> 2 THEN
    RAISE EXCEPTION 'Unexpected submit_fieldops_proof_v1 definition while adding delivery handover proof';
  END IF;

  definition := replace(definition, declaration_anchor, declaration_anchor || $sql$
  v_handover_mode TEXT;
  v_signature_artifact_id UUID;$sql$);
  definition := replace(definition, validation_anchor, validate_handover || validation_anchor);
  definition := replace(definition, payload_anchor, payload_anchor || $sql$
    'handover_mode', v_handover_mode,
    'signature_artifact_id', v_signature_artifact_id,$sql$);
  EXECUTE replace(definition, pod_anchor, pod_anchor || $sql$
      'handover_mode', v_handover_mode,
      'signature_artifact_id', v_signature_artifact_id,$sql$);
END;
$migration$;

REVOKE ALL ON FUNCTION public.submit_fieldops_proof_v1(UUID, TEXT, JSONB, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_fieldops_proof_v1(UUID, TEXT, JSONB, UUID) TO authenticated, service_role;

COMMIT;
