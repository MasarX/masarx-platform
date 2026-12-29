-- Keep the canonical FieldOps proof writer privileged after every body rewrite.
-- Several historical migrations replace this function body. This final
-- signature-specific posture migration makes the SECURITY DEFINER contract
-- explicit in a fresh replay and on upgrades from any prior schema revision.
BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER FUNCTION public.submit_fieldops_proof_v1(uuid, text, jsonb, uuid)
  SECURITY DEFINER;

ALTER FUNCTION public.submit_fieldops_proof_v1(uuid, text, jsonb, uuid)
  SET search_path TO public, extensions, pg_temp;

COMMIT;
