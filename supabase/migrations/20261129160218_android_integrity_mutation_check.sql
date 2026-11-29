-- Mutation check for the Android integrity boundary test; never merged.
-- Removes only the verified-result requirement so CI shows which boundary assertions catch it.
DO $mutation$
DECLARE
  definition text := replace(pg_get_functiondef(
    'public.assert_mobile_attestation_for_ingest_v1(text,uuid,uuid,uuid,uuid,jsonb)'::regprocedure
  ), E'\r\n', E'\n');
  requirement constant text := $sql$    IF v_mode = 'enforce' AND v_attestation ? 'integrity_token' THEN
      v_passed := FALSE;
      v_failure_reason := 'android_verification_required';
    ELSIF v_mode IS DISTINCT FROM 'enforce' AND v_has_integrity_token IS FALSE THEN$sql$;
BEGIN
  IF strpos(definition, requirement) = 0 THEN
    RAISE EXCEPTION 'Mutation target not found';
  END IF;
  EXECUTE replace(definition, requirement,
    $sql$    IF v_mode IS DISTINCT FROM 'enforce' AND v_has_integrity_token IS FALSE THEN$sql$);
END
$mutation$;
