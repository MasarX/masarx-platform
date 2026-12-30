BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path TO public, extensions, pg_temp;

-- AUD-07: tenant-owned audit retention, legal holds, and signed delivery.
-- Secrets stay in the worker secret store. The database stores only a secret reference and
-- accepts the resulting signature from the worker before a delivery can be claimed.

CREATE TABLE public.audit_retention_policies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID,
  retention_days INTEGER NOT NULL DEFAULT 90 CHECK (retention_days BETWEEN 1 AND 3650),
  reason TEXT NOT NULL DEFAULT 'approved operational retention',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id)
);
CREATE UNIQUE INDEX audit_retention_policies_global_idx
  ON public.audit_retention_policies ((organization_id IS NULL)) WHERE organization_id IS NULL;
INSERT INTO public.audit_retention_policies (organization_id, retention_days, reason)
VALUES (NULL, 90, 'approved default for identifiable operational audit records')
ON CONFLICT DO NOTHING;
COMMENT ON TABLE public.audit_retention_policies IS
  'Row-driven audit retention. A tenant row overrides the global row; no retention interval is hardcoded in purge code.';

CREATE TABLE public.audit_legal_holds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  scope JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(scope) = 'object'),
  reason TEXT NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 1000),
  starts_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ends_at TIMESTAMPTZ,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ends_at IS NULL OR ends_at > starts_at)
);
CREATE INDEX audit_legal_holds_active_idx ON public.audit_legal_holds (organization_id, starts_at, ends_at);
COMMENT ON TABLE public.audit_legal_holds IS
  'Scoped legal holds for audit events. An empty scope holds every event in the tenant.';

CREATE TABLE public.audit_retention_policy_evidence (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL,
  organization_id UUID NOT NULL,
  policy_id UUID REFERENCES public.audit_retention_policies(id),
  resolved_retention_days INTEGER NOT NULL,
  cutoff_at TIMESTAMPTZ NOT NULL,
  held_event_count BIGINT NOT NULL DEFAULT 0,
  deleted_event_count BIGINT NOT NULL DEFAULT 0,
  redacted_delivery_count BIGINT NOT NULL DEFAULT 0,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX audit_retention_evidence_org_idx
  ON public.audit_retention_policy_evidence (organization_id, recorded_at DESC);
COMMENT ON TABLE public.audit_retention_policy_evidence IS
  'Immutable evidence of the policy and legal holds used by each audit purge run.';

CREATE TABLE public.audit_delivery_destinations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('siem', 'webhook')),
  endpoint_url TEXT NOT NULL CHECK (endpoint_url ~ '^https://'),
  signing_secret_ref TEXT NOT NULL CHECK (length(btrim(signing_secret_ref)) BETWEEN 1 AND 200),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  max_attempts INTEGER NOT NULL DEFAULT 8 CHECK (max_attempts BETWEEN 1 AND 12),
  retry_base_seconds INTEGER NOT NULL DEFAULT 30 CHECK (retry_base_seconds BETWEEN 1 AND 3600),
  timeout_ms INTEGER NOT NULL DEFAULT 10000 CHECK (timeout_ms BETWEEN 100 AND 60000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX audit_delivery_destinations_org_idx
  ON public.audit_delivery_destinations (organization_id, enabled);
COMMENT ON TABLE public.audit_delivery_destinations IS
  'Tenant-isolated SIEM/webhook endpoints. signing_secret_ref names an external secret, never its value.';

CREATE TABLE public.audit_delivery_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  audit_event_id UUID REFERENCES public.audit_events(id) ON DELETE SET NULL,
  destination_id UUID NOT NULL REFERENCES public.audit_delivery_destinations(id),
  idempotency_key TEXT NOT NULL,
  payload JSONB,
  payload_sha256 TEXT NOT NULL,
  payload_retention_until TIMESTAMPTZ NOT NULL,
  payload_redacted_at TIMESTAMPTZ,
  signature TEXT,
  status TEXT NOT NULL DEFAULT 'awaiting_signature'
    CHECK (status IN ('awaiting_signature', 'pending', 'in_flight', 'succeeded', 'dead')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  leased_until TIMESTAMPTZ,
  lease_token UUID,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at TIMESTAMPTZ,
  UNIQUE (idempotency_key),
  UNIQUE (audit_event_id, destination_id),
  CHECK (payload_redacted_at IS NULL OR payload IS NULL)
);
CREATE INDEX audit_delivery_outbox_claim_idx
  ON public.audit_delivery_outbox (status, next_attempt_at, created_at)
  WHERE status IN ('pending', 'in_flight');
CREATE INDEX audit_delivery_outbox_org_idx
  ON public.audit_delivery_outbox (organization_id, created_at DESC);
COMMENT ON TABLE public.audit_delivery_outbox IS
  'Durable, idempotent audit delivery queue. Only signed rows enter pending state. Terminal payloads are redacted after the tenant retention window unless held.';

CREATE TABLE public.audit_delivery_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  outbox_id UUID NOT NULL REFERENCES public.audit_delivery_outbox(id) ON DELETE CASCADE,
  attempt_no INTEGER NOT NULL CHECK (attempt_no > 0),
  status TEXT NOT NULL CHECK (status IN ('succeeded', 'retryable', 'dead')),
  response_code INTEGER,
  error_code TEXT,
  error_detail TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (outbox_id, attempt_no)
);
CREATE INDEX audit_delivery_attempts_outbox_idx ON public.audit_delivery_attempts (outbox_id, started_at DESC);

ALTER TABLE public.audit_retention_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_legal_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_retention_policy_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_delivery_destinations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_delivery_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_delivery_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.audit_retention_policies, public.audit_legal_holds,
  public.audit_retention_policy_evidence, public.audit_delivery_destinations,
  public.audit_delivery_outbox, public.audit_delivery_attempts FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.audit_retention_policy_v1(p_organization_id UUID)
RETURNS TABLE(policy_id UUID, retention_days INTEGER, source TEXT)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT p.id, p.retention_days, CASE WHEN p.organization_id IS NULL THEN 'global' ELSE 'tenant' END
  FROM public.audit_retention_policies p
  WHERE p.organization_id = p_organization_id OR p.organization_id IS NULL
  ORDER BY (p.organization_id IS NULL), p.updated_at DESC
  LIMIT 1;
$function$;
REVOKE ALL ON FUNCTION public.audit_retention_policy_v1(UUID) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.audit_retention_policy_v1(UUID) TO service_role;

CREATE OR REPLACE FUNCTION public.upsert_audit_retention_policy_v1(
  p_organization_id UUID, p_retention_days INTEGER, p_reason TEXT
) RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE v_id UUID;
BEGIN
  IF p_organization_id IS NULL OR p_retention_days NOT BETWEEN 1 AND 3650
     OR p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'Invalid tenant audit retention policy' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.audit_retention_policies(organization_id, retention_days, reason)
  VALUES (p_organization_id, p_retention_days, btrim(p_reason))
  ON CONFLICT (organization_id) DO UPDATE SET retention_days = EXCLUDED.retention_days,
    reason = EXCLUDED.reason, updated_at = now()
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.upsert_audit_retention_policy_v1(UUID, INTEGER, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_audit_retention_policy_v1(UUID, INTEGER, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.create_audit_legal_hold_v1(
  p_organization_id UUID, p_scope JSONB, p_reason TEXT, p_ends_at TIMESTAMPTZ DEFAULT NULL
) RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE v_id UUID;
BEGIN
  IF p_organization_id IS NULL OR jsonb_typeof(COALESCE(p_scope, '{}'::jsonb)) <> 'object'
     OR p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'Invalid audit legal hold' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.audit_legal_holds(organization_id, scope, reason, ends_at, created_by)
  VALUES (p_organization_id, COALESCE(p_scope, '{}'::jsonb), btrim(p_reason), p_ends_at, auth.uid())
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.create_audit_legal_hold_v1(UUID, JSONB, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_audit_legal_hold_v1(UUID, JSONB, TEXT, TIMESTAMPTZ) TO service_role;

CREATE OR REPLACE FUNCTION public.release_audit_legal_hold_v1(p_hold_id UUID)
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  UPDATE public.audit_legal_holds SET ends_at = now()
    WHERE id = p_hold_id AND (ends_at IS NULL OR ends_at > now());
  RETURN FOUND;
END;
$function$;
REVOKE ALL ON FUNCTION public.release_audit_legal_hold_v1(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_audit_legal_hold_v1(UUID) TO service_role;

CREATE OR REPLACE FUNCTION public.create_audit_delivery_destination_v1(
  p_organization_id UUID, p_kind TEXT, p_endpoint_url TEXT, p_signing_secret_ref TEXT,
  p_max_attempts INTEGER DEFAULT 8, p_retry_base_seconds INTEGER DEFAULT 30, p_timeout_ms INTEGER DEFAULT 10000
) RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE v_id UUID;
BEGIN
  IF p_organization_id IS NULL OR p_kind NOT IN ('siem', 'webhook') OR p_endpoint_url !~ '^https://'
     OR p_signing_secret_ref IS NULL OR length(btrim(p_signing_secret_ref)) NOT BETWEEN 1 AND 200
     OR p_max_attempts NOT BETWEEN 1 AND 12 OR p_retry_base_seconds NOT BETWEEN 1 AND 3600
     OR p_timeout_ms NOT BETWEEN 100 AND 60000 THEN
    RAISE EXCEPTION 'Invalid audit delivery destination' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.audit_delivery_destinations
    (organization_id, kind, endpoint_url, signing_secret_ref, max_attempts, retry_base_seconds, timeout_ms)
  VALUES (p_organization_id, p_kind, p_endpoint_url, btrim(p_signing_secret_ref), p_max_attempts, p_retry_base_seconds, p_timeout_ms)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.create_audit_delivery_destination_v1(UUID, TEXT, TEXT, TEXT, INTEGER, INTEGER, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_audit_delivery_destination_v1(UUID, TEXT, TEXT, TEXT, INTEGER, INTEGER, INTEGER) TO service_role;

CREATE OR REPLACE FUNCTION public.audit_event_on_legal_hold_v1(p_event public.audit_events)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.audit_legal_holds h
    WHERE h.organization_id = p_event.organization_id
      AND h.starts_at <= now() AND (h.ends_at IS NULL OR h.ends_at > now())
      AND (h.scope = '{}'::jsonb OR jsonb_build_object(
        'resource_type', p_event.resource_type, 'resource_id', p_event.resource_id, 'action', p_event.action
      ) @> h.scope)
  );
$function$;
REVOKE ALL ON FUNCTION public.audit_event_on_legal_hold_v1(public.audit_events) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.audit_event_on_legal_hold_v1(public.audit_events) TO service_role;

CREATE OR REPLACE FUNCTION public.audit_delivery_on_legal_hold_v1(p_outbox public.audit_delivery_outbox)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.audit_legal_holds h
    WHERE h.organization_id = p_outbox.organization_id
      AND h.starts_at <= now() AND (h.ends_at IS NULL OR h.ends_at > now())
      AND (h.scope = '{}'::jsonb OR (p_outbox.payload IS NOT NULL AND p_outbox.payload @> h.scope))
  );
$function$;
REVOKE ALL ON FUNCTION public.audit_delivery_on_legal_hold_v1(public.audit_delivery_outbox) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.audit_delivery_on_legal_hold_v1(public.audit_delivery_outbox) TO service_role;

-- The guard follows the same resolved policy as the purge worker, so a wider tenant policy
-- cannot be defeated by a direct DELETE and a held row is never removable.
CREATE OR REPLACE FUNCTION public.audit_events_guard_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE v_days INTEGER;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.seq IS NULL AND NEW.seq IS NOT NULL
       AND to_jsonb(NEW) - 'seq' - 'hash' = to_jsonb(OLD) - 'seq' - 'hash' THEN RETURN NEW; END IF;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT retention_days INTO v_days FROM public.audit_retention_policy_v1(OLD.organization_id);
    IF v_days IS NULL THEN RAISE EXCEPTION 'audit retention policy missing' USING ERRCODE = '23514'; END IF;
    IF OLD.created_at < now() - make_interval(days => COALESCE(v_days, 90))
       AND NOT public.audit_event_on_legal_hold_v1(OLD)
       AND EXISTS (SELECT 1 FROM public.audit_trail_heads h
                   WHERE h.organization_id = OLD.organization_id AND OLD.seq <= h.purged_through_seq) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'The audit trail cannot be changed' USING ERRCODE = '42501';
END;
$function$;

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
BEGIN
  FOR v_head IN SELECT * FROM public.audit_trail_heads ORDER BY organization_id FOR UPDATE LOOP
    SELECT * INTO v_policy FROM public.audit_retention_policy_v1(v_head.organization_id);
    IF NOT FOUND THEN RAISE EXCEPTION 'audit retention policy missing for organization %', v_head.organization_id USING ERRCODE = '23514'; END IF;
    v_cutoff := now() - make_interval(days => v_policy.retention_days);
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
        WHERE h.organization_id = v_head.organization_id AND e.organization_id = h.organization_id AND e.seq = v_through;
      IF FOUND THEN
        DELETE FROM public.audit_events e WHERE e.organization_id = v_head.organization_id AND e.seq <= v_through;
        GET DIAGNOSTICS v_deleted = ROW_COUNT;
        v_total := v_total + v_deleted;
      END IF;
    END IF;
    UPDATE public.audit_delivery_outbox o
    SET payload = NULL, payload_redacted_at = now(),
        status = CASE WHEN o.status = 'awaiting_signature' THEN 'dead' ELSE o.status END,
        last_error = CASE WHEN o.status = 'awaiting_signature' THEN 'delivery payload retention expired before signing' ELSE o.last_error END
    WHERE o.organization_id = v_head.organization_id
      AND o.payload IS NOT NULL
      AND o.status IN ('awaiting_signature', 'succeeded', 'dead')
      AND o.payload_retention_until <= now()
      AND o.created_at + make_interval(days => v_policy.retention_days) <= now()
      AND NOT public.audit_delivery_on_legal_hold_v1(o);
    GET DIAGNOSTICS v_redacted = ROW_COUNT;
    INSERT INTO public.audit_retention_policy_evidence
      (run_id, organization_id, policy_id, resolved_retention_days, cutoff_at, held_event_count, deleted_event_count, redacted_delivery_count)
    VALUES (v_run, v_head.organization_id, v_policy.policy_id, v_policy.retention_days, v_cutoff, v_held, v_deleted, v_redacted);
  END LOOP;
  RETURN v_total;
END;
$function$;
COMMENT ON FUNCTION public.purge_audit_events_v1() IS
  'Purges sealed audit prefixes using each tenant policy, preserves scoped legal holds, and records policy evidence.';
REVOKE ALL ON FUNCTION public.purge_audit_events_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_audit_events_v1() TO service_role;

CREATE OR REPLACE FUNCTION public.audit_delivery_enqueue_trigger_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE v_payload JSONB; v_retention_days INTEGER;
BEGIN
  v_payload := jsonb_build_object('id', NEW.id, 'organization_id', NEW.organization_id, 'created_at', NEW.created_at,
    'action', NEW.action, 'outcome', NEW.outcome, 'actor_type', NEW.actor_type, 'actor_user_id', NEW.actor_user_id,
    'resource_type', NEW.resource_type, 'resource_id', NEW.resource_id, 'reason', NEW.reason,
    'changes', NEW.changes, 'metadata', NEW.metadata, 'correlation_id', NEW.correlation_id);
  SELECT retention_days INTO v_retention_days
  FROM public.audit_retention_policy_v1(NEW.organization_id);
  IF v_retention_days IS NULL THEN
    RAISE EXCEPTION 'audit retention policy missing for organization %', NEW.organization_id USING ERRCODE = '23514';
  END IF;
  INSERT INTO public.audit_delivery_outbox
    (organization_id, audit_event_id, destination_id, idempotency_key, payload, payload_sha256, payload_retention_until)
  SELECT NEW.organization_id, NEW.id, d.id, NEW.id::text || ':' || d.id::text, v_payload,
    encode(digest(convert_to(v_payload::text, 'UTF8'), 'sha256'), 'hex'),
    NEW.created_at + make_interval(days => v_retention_days)
  FROM public.audit_delivery_destinations d
  WHERE d.organization_id = NEW.organization_id AND d.enabled
  ON CONFLICT (idempotency_key) DO NOTHING;
  RETURN NEW;
END;
$function$;
CREATE TRIGGER audit_delivery_enqueue AFTER INSERT ON public.audit_events
  FOR EACH ROW EXECUTE FUNCTION public.audit_delivery_enqueue_trigger_v1();

CREATE OR REPLACE FUNCTION public.sign_audit_delivery_v1(p_outbox_id UUID, p_signature TEXT)
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE v_count INTEGER;
BEGIN
  IF p_signature IS NULL OR length(btrim(p_signature)) < 16 OR length(p_signature) > 512 THEN
    RAISE EXCEPTION 'A bounded delivery signature is required' USING ERRCODE = '22023';
  END IF;
  UPDATE public.audit_delivery_outbox SET signature = btrim(p_signature), status = 'pending', next_attempt_at = now()
    WHERE id = p_outbox_id AND status = 'awaiting_signature' AND payload IS NOT NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count = 0 THEN RAISE EXCEPTION 'Outbox row is missing or already signed' USING ERRCODE = '42501'; END IF;
  RETURN TRUE;
END;
$function$;
REVOKE ALL ON FUNCTION public.sign_audit_delivery_v1(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sign_audit_delivery_v1(UUID, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.claim_audit_delivery_v1(p_limit INTEGER DEFAULT 100, p_lease_seconds INTEGER DEFAULT 60)
RETURNS TABLE(id UUID, organization_id UUID, destination_id UUID, endpoint_url TEXT, kind TEXT,
  idempotency_key TEXT, payload JSONB, signature TEXT, timeout_ms INTEGER, lease_token UUID)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  IF p_limit NOT BETWEEN 1 AND 500 OR p_lease_seconds NOT BETWEEN 5 AND 900 THEN
    RAISE EXCEPTION 'Invalid delivery claim bounds' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  WITH picked AS (
    SELECT o.id FROM public.audit_delivery_outbox o
    WHERE ((o.status = 'pending' AND o.next_attempt_at <= now())
       OR (o.status = 'in_flight' AND o.leased_until < now()))
      AND o.payload IS NOT NULL
    ORDER BY o.next_attempt_at, o.created_at LIMIT p_limit FOR UPDATE SKIP LOCKED
  ), leased AS (
    UPDATE public.audit_delivery_outbox o SET status = 'in_flight', lease_token = gen_random_uuid(),
      leased_until = now() + make_interval(secs => p_lease_seconds)
    FROM picked p WHERE o.id = p.id RETURNING o.*
  )
  SELECT l.id, l.organization_id, l.destination_id, d.endpoint_url, d.kind, l.idempotency_key,
    l.payload, l.signature, d.timeout_ms, l.lease_token FROM leased l JOIN public.audit_delivery_destinations d ON d.id = l.destination_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.claim_audit_delivery_v1(INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_audit_delivery_v1(INTEGER, INTEGER) TO service_role;

CREATE OR REPLACE FUNCTION public.record_audit_delivery_attempt_v1(
  p_outbox_id UUID, p_lease_token UUID, p_status TEXT, p_response_code INTEGER DEFAULT NULL,
  p_error_code TEXT DEFAULT NULL, p_error_detail TEXT DEFAULT NULL
) RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE v_o public.audit_delivery_outbox; v_attempt INTEGER; v_max INTEGER; v_base INTEGER; v_next TEXT;
BEGIN
  IF p_lease_token IS NULL OR p_status NOT IN ('succeeded', 'retryable', 'dead') THEN
    RAISE EXCEPTION 'A valid delivery lease token and result are required' USING ERRCODE = '22023';
  END IF;
  SELECT o, d.max_attempts, d.retry_base_seconds INTO v_o, v_max, v_base
    FROM public.audit_delivery_outbox o JOIN public.audit_delivery_destinations d ON d.id = o.destination_id
    WHERE o.id = p_outbox_id AND o.lease_token = p_lease_token AND o.status = 'in_flight' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Outbox lease is missing or stale' USING ERRCODE = '42501'; END IF;
  v_attempt := v_o.attempt_count + 1;
  INSERT INTO public.audit_delivery_attempts(outbox_id, attempt_no, status, response_code, error_code, error_detail)
  VALUES (p_outbox_id, v_attempt, p_status, p_response_code, left(p_error_code, 100), left(p_error_detail, 1000));
  IF p_status = 'succeeded' THEN
    v_next := 'succeeded';
    UPDATE public.audit_delivery_outbox SET status = v_next, attempt_count = v_attempt, leased_until = NULL,
      lease_token = NULL, delivered_at = now(), last_error = NULL WHERE id = p_outbox_id AND lease_token = p_lease_token;
  ELSIF p_status = 'dead' OR v_attempt >= v_max THEN
    v_next := 'dead';
    UPDATE public.audit_delivery_outbox SET status = v_next, attempt_count = v_attempt, leased_until = NULL,
      lease_token = NULL, last_error = left(COALESCE(p_error_code, p_error_detail, 'delivery failed'), 1000)
      WHERE id = p_outbox_id AND lease_token = p_lease_token;
  ELSE
    v_next := 'pending';
    UPDATE public.audit_delivery_outbox SET status = v_next, attempt_count = v_attempt, leased_until = NULL,
      lease_token = NULL, next_attempt_at = now() + make_interval(secs => LEAST(3600, v_base * (2 ^ LEAST(v_attempt - 1, 10)))),
      last_error = left(COALESCE(p_error_code, p_error_detail, 'delivery retryable failure'), 1000)
      WHERE id = p_outbox_id AND lease_token = p_lease_token;
  END IF;
  RETURN v_next;
END;
$function$;
REVOKE ALL ON FUNCTION public.record_audit_delivery_attempt_v1(UUID, UUID, TEXT, INTEGER, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_audit_delivery_attempt_v1(UUID, UUID, TEXT, INTEGER, TEXT, TEXT) TO service_role;

-- Preserve the old callable name as a fail-closed compatibility surface. A completion without
-- the claim token must never be able to mutate a row reclaimed by another worker.
CREATE OR REPLACE FUNCTION public.record_audit_delivery_attempt_v1(
  p_outbox_id UUID, p_status TEXT, p_response_code INTEGER DEFAULT NULL, p_error_code TEXT DEFAULT NULL,
  p_error_detail TEXT DEFAULT NULL
) RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  RAISE EXCEPTION 'A delivery lease token is required to complete an outbox attempt' USING ERRCODE = '42501';
END;
$function$;
REVOKE ALL ON FUNCTION public.record_audit_delivery_attempt_v1(UUID, TEXT, INTEGER, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_audit_delivery_attempt_v1(UUID, TEXT, INTEGER, TEXT, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.ui_verify_audit_trail_v1(p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID := COALESCE(public.audit_reader_org_v1(p_organization_id), '00000000-0000-0000-0000-000000000000');
  v_head public.audit_trail_heads; v_checked BIGINT; v_last BIGINT; v_broken BIGINT; v_pending BIGINT; v_since TIMESTAMPTZ; v_days INTEGER;
BEGIN
  SELECT retention_days INTO v_days FROM public.audit_retention_policy_v1(v_org);
  SELECT * INTO v_head FROM public.audit_trail_heads WHERE organization_id = v_org;
  SELECT count(*) INTO v_pending FROM public.audit_events WHERE organization_id = v_org AND seq IS NULL;
  SELECT count(*), max(c.seq), min(c.created_at),
    min(c.seq) FILTER (WHERE c.seq <> c.expected OR c.hash IS DISTINCT FROM public.audit_event_hash_v1(c.event, c.seq, c.previous))
    INTO v_checked, v_last, v_since, v_broken
  FROM (SELECT e AS event, e.seq, e.hash, e.created_at,
    COALESCE(lag(e.seq) OVER w, v_head.purged_through_seq) + 1 AS expected,
    COALESCE(lag(e.hash) OVER w, v_head.purged_hash) AS previous
    FROM public.audit_events e WHERE e.organization_id = v_org AND e.seq IS NOT NULL WINDOW w AS (ORDER BY e.seq)) c;
  IF v_broken IS NULL AND COALESCE(v_last, v_head.purged_through_seq, 0) <> COALESCE(v_head.last_seq, 0) THEN
    v_broken := COALESCE(v_last, v_head.purged_through_seq, 0) + 1;
  ELSIF v_broken IS NULL AND v_checked > 0 AND NOT EXISTS
    (SELECT 1 FROM public.audit_events e WHERE e.organization_id = v_org AND e.seq = v_head.last_seq AND e.hash = v_head.last_hash) THEN
    v_broken := v_last;
  END IF;
  RETURN jsonb_build_object('intact', v_broken IS NULL, 'checked', v_checked, 'pending', v_pending,
    'first_problem_seq', v_broken, 'since', v_since, 'last_seq', v_head.last_seq, 'last_hash', v_head.last_hash,
    'last_sealed_at', v_head.last_sealed_at, 'retention_days', v_days);
END;
$function$;

CREATE OR REPLACE FUNCTION public.ui_audit_delivery_health_v1(p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE v_org UUID; v_result JSONB;
BEGIN
  v_org := CASE WHEN public.request_role_is_service_v1() THEN p_organization_id
    ELSE public.audit_reader_org_v1(p_organization_id) END;
  IF NOT public.request_role_is_service_v1()
     AND NOT COALESCE(public.user_has_capability_v1('audit_log.read'), FALSE) THEN
    RAISE EXCEPTION 'Capability denied: audit_log.read' USING ERRCODE = '42501';
  END IF;
  SELECT jsonb_build_object(
    'organization_id', v_org,
    'counts', jsonb_build_object(
      'awaiting_signature', count(*) FILTER (WHERE status = 'awaiting_signature'),
      'pending', count(*) FILTER (WHERE status = 'pending'),
      'in_flight', count(*) FILTER (WHERE status = 'in_flight'),
      'succeeded', count(*) FILTER (WHERE status = 'succeeded'),
      'dead', count(*) FILTER (WHERE status = 'dead')),
    'copy', jsonb_build_object('en', 'Audit delivery health', 'ar', 'حالة تسليم سجل التدقيق'))
  INTO v_result FROM public.audit_delivery_outbox WHERE v_org IS NULL OR organization_id = v_org;
  RETURN v_result;
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_audit_delivery_health_v1(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_audit_delivery_health_v1(UUID) TO authenticated, service_role;
CREATE OR REPLACE FUNCTION api.ui_audit_delivery_health_v1(p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE sql SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.ui_audit_delivery_health_v1(p_organization_id); $function$;
GRANT EXECUTE ON FUNCTION api.ui_audit_delivery_health_v1(UUID) TO authenticated, service_role;

INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES
 ('public', 'audit_retention_policies', TRUE, TRUE, FALSE, 'Tenant audit retention policy rows.'),
 ('public', 'audit_legal_holds', TRUE, FALSE, FALSE, 'Scoped legal holds for audit retention.'),
 ('public', 'audit_retention_policy_evidence', TRUE, FALSE, FALSE, 'Retention, hold, and delivery-payload redaction evidence per purge run.'),
 ('public', 'audit_delivery_destinations', TRUE, TRUE, FALSE, 'Tenant SIEM/webhook delivery endpoints.'),
 ('public', 'audit_delivery_outbox', TRUE, FALSE, FALSE, 'Signed audit delivery outbox.'),
 ('public', 'audit_delivery_attempts', TRUE, FALSE, FALSE, 'Audit delivery attempt monitoring.')
ON CONFLICT (table_schema, table_name) DO UPDATE SET notes = EXCLUDED.notes;

COMMIT;
