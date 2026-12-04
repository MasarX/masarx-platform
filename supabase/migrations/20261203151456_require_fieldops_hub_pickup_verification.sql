BEGIN;
SET LOCAL lock_timeout = '30s';

-- Confirm the installed predecessor before replacing its body.
DO $preflight$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc
    WHERE oid = 'public.release_fieldops_hub_pickup_v1(uuid, text, uuid)'::regprocedure
      AND prosecdef
      AND proconfig = ARRAY['search_path=public, extensions, pg_temp']
      AND encode(sha256(convert_to(replace(prosrc, E'\r\n', E'\n'), 'UTF8')), 'hex')
          = 'b545f416c89cbea7f0995549d9b29b8476523bed2933fc8de3d73be0a7c14ebb'
  ) THEN
    RAISE EXCEPTION 'Unexpected installed definition for release_fieldops_hub_pickup_v1';
  END IF;
END;
$preflight$;

CREATE OR REPLACE FUNCTION public.release_fieldops_hub_pickup_v1(
  p_queue_id UUID,
  p_otp TEXT,
  p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id  UUID := auth.uid();
  v_org      UUID;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'release_fieldops_hub_pickup_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;
  v_org := public.current_user_org_id();
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'release_fieldops_hub_pickup_v1 requires organization context' USING ERRCODE = '42501';
  END IF;
  IF p_queue_id IS NULL THEN
    RAISE EXCEPTION 'release_fieldops_hub_pickup_v1 requires queue_id' USING ERRCODE = '22023';
  END IF;
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'release_fieldops_hub_pickup_v1 requires idempotency_key' USING ERRCODE = '22023';
  END IF;
  -- The hub queue has no trusted code issuer or verifier yet.
  RAISE EXCEPTION 'release_fieldops_hub_pickup_v1: invalid otp' USING ERRCODE = '28000';
END;
$$;

COMMENT ON FUNCTION public.release_fieldops_hub_pickup_v1(uuid, text, uuid)
  IS 'FieldOps Mobile V2 hub pickup release. Refuses release until the hub queue has a trusted code verifier.';

REVOKE ALL ON FUNCTION public.release_fieldops_hub_pickup_v1(uuid, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.release_fieldops_hub_pickup_v1(uuid, text, uuid) TO authenticated, service_role;

COMMIT;
