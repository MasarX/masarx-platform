-- Require a handover mode when delivery proof completes all or part of a stop.
BEGIN;
SET LOCAL lock_timeout = '30s';

DO $migration$
DECLARE
  definition TEXT := replace(
    pg_get_functiondef('public.submit_fieldops_proof_v1(uuid,text,jsonb,uuid)'::regprocedure),
    E'\r\n', E'\n'
  );
  optional_mode_anchor CONSTANT TEXT := '    IF v_handover_mode IS NOT NULL AND NOT EXISTS (';
BEGIN
  IF cardinality(string_to_array(definition, optional_mode_anchor)) <> 2 THEN
    RAISE EXCEPTION 'Unexpected submit_fieldops_proof_v1 definition while requiring a delivery handover mode';
  END IF;

  EXECUTE replace(definition, optional_mode_anchor,
    '    IF v_handover_mode IS NULL OR NOT EXISTS (');
END;
$migration$;

REVOKE ALL ON FUNCTION public.submit_fieldops_proof_v1(UUID, TEXT, JSONB, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_fieldops_proof_v1(UUID, TEXT, JSONB, UUID) TO authenticated, service_role;

COMMIT;
