BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path TO public, extensions, pg_temp;

-- AUD-07 P0 remediation. This migration is append-only so the landed AUD-07
-- definition remains an auditable record of the original contract.

-- Trigger helpers are invoked by PostgreSQL, never by a client or worker.
REVOKE ALL ON FUNCTION public.audit_delivery_enqueue_trigger_v1()
  FROM PUBLIC, anon, authenticated, service_role;

-- Hold creation and purge use the same per-organization head row as their
-- serialization point. clock_timestamp() makes a hold's effective start time
-- reflect lock acquisition, even when its transaction waited behind purge.
CREATE OR REPLACE FUNCTION public.create_audit_legal_hold_v1(
  p_organization_id UUID, p_scope JSONB, p_reason TEXT, p_ends_at TIMESTAMPTZ DEFAULT NULL
) RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE v_id UUID; v_starts_at TIMESTAMPTZ; v_locked_org UUID;
BEGIN
  IF p_organization_id IS NULL OR jsonb_typeof(COALESCE(p_scope, '{}'::jsonb)) <> 'object'
     OR p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'Invalid audit legal hold' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.audit_trail_heads (organization_id)
  VALUES (p_organization_id)
  ON CONFLICT (organization_id) DO NOTHING;
  SELECT organization_id INTO v_locked_org FROM public.audit_trail_heads
    WHERE organization_id = p_organization_id FOR UPDATE;
  v_starts_at := clock_timestamp();

  IF p_ends_at IS NOT NULL AND p_ends_at <= v_starts_at THEN
    RAISE EXCEPTION 'Invalid audit legal hold' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.audit_legal_holds
    (organization_id, scope, reason, starts_at, ends_at, created_by)
  VALUES
    (p_organization_id, COALESCE(p_scope, '{}'::jsonb), btrim(p_reason),
     v_starts_at, p_ends_at, auth.uid())
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.create_audit_legal_hold_v1(UUID, JSONB, TEXT, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_audit_legal_hold_v1(UUID, JSONB, TEXT, TIMESTAMPTZ)
  TO service_role;

-- A purge holds the same head row for its complete decision and destructive
-- work. The current clock is sampled after that lock is acquired.
CREATE OR REPLACE FUNCTION public.purge_audit_events_v1()
RETURNS BIGINT LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_head public.audit_trail_heads;
  v_policy RECORD;
  v_through BIGINT;
  v_deleted BIGINT;
  v_held BIGINT;
  v_redacted BIGINT;
  v_total BIGINT := 0;
  v_run UUID := gen_random_uuid();
  v_cutoff TIMESTAMPTZ;
  v_now TIMESTAMPTZ;
BEGIN
  FOR v_head IN
    SELECT * FROM public.audit_trail_heads ORDER BY organization_id FOR UPDATE
  LOOP
    v_now := clock_timestamp();
    SELECT * INTO v_policy FROM public.audit_retention_policy_v1(v_head.organization_id);
    IF NOT FOUND THEN
      RAISE EXCEPTION 'audit retention policy missing for organization %', v_head.organization_id
        USING ERRCODE = '23514';
    END IF;
    v_cutoff := v_now - make_interval(days => v_policy.retention_days);
    SELECT count(*) INTO v_held FROM public.audit_events e
      WHERE e.organization_id = v_head.organization_id AND e.seq IS NOT NULL
        AND public.audit_event_on_legal_hold_v1(e);
    SELECT COALESCE(min(e.seq) - 1, v_head.last_seq) INTO v_through
      FROM public.audit_events e
      WHERE e.organization_id = v_head.organization_id AND e.seq IS NOT NULL
        AND (e.created_at >= v_cutoff OR public.audit_event_on_legal_hold_v1(e));
    v_deleted := 0;
    IF v_through > v_head.purged_through_seq THEN
      UPDATE public.audit_trail_heads h SET purged_through_seq = v_through, purged_hash = e.hash
        FROM public.audit_events e
        WHERE h.organization_id = v_head.organization_id
          AND e.organization_id = h.organization_id AND e.seq = v_through;
      IF FOUND THEN
        DELETE FROM public.audit_events e
        WHERE e.organization_id = v_head.organization_id AND e.seq <= v_through;
        GET DIAGNOSTICS v_deleted = ROW_COUNT;
        v_total := v_total + v_deleted;
      END IF;
    END IF;
    UPDATE public.audit_delivery_outbox o
    SET payload = NULL, payload_redacted_at = clock_timestamp(),
        status = CASE WHEN o.status = 'awaiting_signature' THEN 'dead' ELSE o.status END,
        last_error = CASE WHEN o.status = 'awaiting_signature'
          THEN 'delivery payload retention expired before signing' ELSE o.last_error END
    WHERE o.organization_id = v_head.organization_id
      AND o.payload IS NOT NULL
      AND o.status IN ('awaiting_signature', 'succeeded', 'dead')
      AND o.payload_retention_until <= clock_timestamp()
      AND o.created_at + make_interval(days => v_policy.retention_days) <= clock_timestamp()
      AND NOT public.audit_delivery_on_legal_hold_v1(o);
    GET DIAGNOSTICS v_redacted = ROW_COUNT;
    INSERT INTO public.audit_retention_policy_evidence
      (run_id, organization_id, policy_id, resolved_retention_days, cutoff_at,
       held_event_count, deleted_event_count, redacted_delivery_count)
    VALUES (v_run, v_head.organization_id, v_policy.policy_id, v_policy.retention_days,
      v_cutoff, v_held, v_deleted, v_redacted);
  END LOOP;
  RETURN v_total;
END;
$function$;
COMMENT ON FUNCTION public.purge_audit_events_v1() IS
  'Purges sealed audit prefixes using each tenant policy, preserves scoped legal holds, and records policy evidence.';
REVOKE ALL ON FUNCTION public.purge_audit_events_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_audit_events_v1() TO service_role;

-- Row locking plus a server-clock check closes the expiry race. If purge wins
-- the row lock it redacts the payload first. If signing wins, it can only move
-- a row whose retention deadline is still in the future.
CREATE OR REPLACE FUNCTION public.sign_audit_delivery_v1(p_outbox_id UUID, p_signature TEXT)
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE v_count INTEGER;
BEGIN
  IF p_signature IS NULL OR length(btrim(p_signature)) < 16 OR length(p_signature) > 512 THEN
    RAISE EXCEPTION 'A bounded delivery signature is required' USING ERRCODE = '22023';
  END IF;
  UPDATE public.audit_delivery_outbox
  SET signature = btrim(p_signature), status = 'pending', next_attempt_at = clock_timestamp()
  WHERE id = p_outbox_id
    AND status = 'awaiting_signature'
    AND payload IS NOT NULL
    AND payload_redacted_at IS NULL
    AND payload_retention_until > clock_timestamp();
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count = 0 THEN
    RAISE EXCEPTION 'Outbox row is missing, expired, or already signed' USING ERRCODE = '42501';
  END IF;
  RETURN TRUE;
END;
$function$;
REVOKE ALL ON FUNCTION public.sign_audit_delivery_v1(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sign_audit_delivery_v1(UUID, TEXT) TO service_role;

COMMIT;
