-- Install the primitives first. Activation, including bootstrap, is atomic in 102514.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

ALTER TABLE public.audit_table_changes
  ADD COLUMN seq BIGINT,
  ADD COLUMN previous_hash TEXT,
  ADD COLUMN hash TEXT,
  ADD COLUMN redaction_signature TEXT;
CREATE INDEX audit_table_changes_org_seq ON public.audit_table_changes (organization_id, seq);

ALTER TABLE public.audit_trail_heads
  ADD COLUMN event_purge_signature TEXT,
  ADD COLUMN table_changes_last_seq BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN table_changes_last_hash TEXT NOT NULL DEFAULT '',
  ADD COLUMN table_changes_merkle_root TEXT NOT NULL DEFAULT '',
  ADD COLUMN table_changes_last_sealed_at TIMESTAMPTZ,
  ADD COLUMN table_changes_manifest_id UUID,
  ADD COLUMN table_changes_purged_through_seq BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN table_changes_purged_hash TEXT NOT NULL DEFAULT '';

CREATE TABLE public.audit_seal_manifests (
  id UUID PRIMARY KEY,
  organization_id UUID NOT NULL,
  sealed_seq BIGINT NOT NULL,
  purged_through_seq BIGINT NOT NULL,
  head_snapshot JSONB NOT NULL,
  signature TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX audit_seal_manifests_org_seq ON public.audit_seal_manifests
  (organization_id, sealed_seq DESC, purged_through_seq DESC, created_at DESC);
ALTER TABLE public.audit_seal_manifests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.audit_seal_manifests FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY audit_seal_manifests_internal ON public.audit_seal_manifests
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES ('public', 'audit_seal_manifests', TRUE, FALSE, FALSE, 'Signed raw and event head snapshots. No row payloads.');

CREATE FUNCTION public.audit_raw_active_v1() RETURNS BOOLEAN
LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.audit_table_changes'::regclass
    AND tgname = 'audit_table_changes_guard')
$$;
REVOKE ALL ON FUNCTION public.audit_raw_active_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.audit_raw_active_v1() TO service_role;

-- Only the database owner can read the key. Never accept or expose it through session settings.
CREATE FUNCTION public.audit_seal_key_v1() RETURNS BYTEA
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE v_key TEXT;
BEGIN
  SELECT decrypted_secret INTO v_key FROM vault.decrypted_secrets WHERE name = 'audit_seal_signing_key';
  IF v_key IS NULL OR length(btrim(v_key)) < 32 THEN
    RAISE EXCEPTION 'Configure audit_seal_signing_key in Vault with at least 32 random characters' USING ERRCODE = '22023';
  END IF;
  RETURN convert_to(v_key, 'UTF8');
END $$;
REVOKE ALL ON FUNCTION public.audit_seal_key_v1() FROM PUBLIC, anon, authenticated, service_role;

-- Callers project rows in UTC. The digest includes the sequence, previous link and full partition key.
CREATE FUNCTION public.audit_table_change_hash_v1(p_row JSONB) RETURNS TEXT
LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog, extensions, public, pg_temp AS $$
  SELECT encode(digest(convert_to((p_row - 'hash' - 'redaction_signature')::text, 'UTF8'), 'sha256'), 'hex')
$$;
REVOKE ALL ON FUNCTION public.audit_table_change_hash_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.audit_redaction_signature_v1(p_row JSONB, p_key BYTEA) RETURNS TEXT
LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog, extensions, public, pg_temp AS $$
  SELECT encode(hmac(convert_to('redaction-v1:' || (p_row - 'redaction_signature')::text, 'UTF8'),
    p_key, 'sha256'), 'hex')
$$;
REVOKE ALL ON FUNCTION public.audit_redaction_signature_v1(JSONB, BYTEA) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.audit_raw_row_valid_v1(p_row JSONB, p_key BYTEA) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT CASE WHEN p_row->>'redaction_signature' IS NULL
    THEN p_row->>'hash' = public.audit_table_change_hash_v1(p_row)
    ELSE p_row->>'redaction_signature' = public.audit_redaction_signature_v1(p_row, p_key)
  END
$$;
REVOKE ALL ON FUNCTION public.audit_raw_row_valid_v1(JSONB, BYTEA) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.audit_table_change_chain_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp SET timezone TO 'UTC' AS $$
BEGIN
  -- Reject a duplicate before reserving a sequence, even for INSERT ... ON CONFLICT DO NOTHING.
  INSERT INTO public.audit_trail_heads (organization_id) VALUES (NEW.organization_id) ON CONFLICT DO NOTHING;
  SELECT table_changes_last_seq + 1, table_changes_last_hash INTO STRICT NEW.seq, NEW.previous_hash
    FROM public.audit_trail_heads WHERE organization_id = NEW.organization_id FOR UPDATE;
  IF TG_OP = 'INSERT' AND EXISTS (SELECT 1 FROM public.audit_table_changes
    WHERE organization_id = NEW.organization_id AND id = NEW.id AND created_at = NEW.created_at) THEN
    RAISE EXCEPTION 'Duplicate raw audit record' USING ERRCODE = '23505';
  END IF;
  NEW.redaction_signature := NULL;
  NEW.hash := public.audit_table_change_hash_v1(to_jsonb(NEW));
  UPDATE public.audit_trail_heads SET table_changes_last_seq = NEW.seq, table_changes_last_hash = NEW.hash
    WHERE organization_id = NEW.organization_id;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.audit_table_change_chain_v1() FROM PUBLIC, anon, authenticated, service_role;

-- These settings delimit the existing bounded SECURITY DEFINER routines. The invoker guard
-- also requires owner-only privileges, so setting a session variable cannot authorize DML.
ALTER FUNCTION public.tenant_erase_batch_v1(UUID, INTEGER) SET app.audit_raw_operation TO 'erase';
ALTER FUNCTION public.backfill_ingress_persisted_redaction_v1(INTEGER) SET app.audit_raw_operation TO 'sanitize';

CREATE FUNCTION public.audit_table_changes_guard_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog, pg_temp SET timezone TO 'UTC' AS $$
DECLARE
  v_mode TEXT := current_setting('app.audit_raw_operation', true);
  v_key BYTEA;
  v_mutable TEXT[] := ARRAY['row_old', 'row_new', 'request_context'];
BEGIN
  IF TG_OP = 'TRUNCATE' OR NOT has_function_privilege(current_user, 'public.audit_seal_key_v1()', 'EXECUTE') THEN
    RAISE EXCEPTION 'Raw audit changes require an authorized maintenance routine' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'DELETE' AND OLD.created_at < now() - INTERVAL '30 days' AND EXISTS (
    SELECT 1 FROM public.audit_trail_heads h WHERE h.organization_id = OLD.organization_id
      AND OLD.seq <= h.table_changes_purged_through_seq
  ) THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND to_jsonb(NEW) - v_mutable = to_jsonb(OLD) - v_mutable AND (
      (v_mode = 'erase' AND NEW.row_old IS NULL AND NEW.row_new IS NULL
        AND NEW.request_context IS NOT DISTINCT FROM OLD.request_context)
      OR (v_mode = 'sanitize'
        AND NEW.row_old IS NOT DISTINCT FROM public.redact_ingress_audit_row_v1(OLD.table_name, OLD.row_old)
        AND NEW.row_new IS NOT DISTINCT FROM public.redact_ingress_audit_row_v1(OLD.table_name, OLD.row_new)
        AND NEW.request_context IS NOT DISTINCT FROM public.redact_ingress_persisted_json_v1(OLD.request_context))
  ) THEN
    v_key := public.audit_seal_key_v1();
    IF public.audit_raw_row_valid_v1(to_jsonb(OLD), v_key) IS NOT TRUE THEN
      RAISE EXCEPTION 'Invalid raw audit evidence before redaction' USING ERRCODE = '23514';
    END IF;
    NEW.redaction_signature := public.audit_redaction_signature_v1(to_jsonb(NEW), v_key);
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Raw audit history is immutable' USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION public.audit_table_changes_guard_v1() FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.audit_table_changes_merkle_root_v1(p_org UUID, p_through BIGINT) RETURNS TEXT
LANGUAGE plpgsql STABLE SET search_path TO pg_catalog, extensions, public, pg_temp AS $$
DECLARE v_nodes TEXT[];
BEGIN
  SELECT array_agg(hash ORDER BY seq) INTO v_nodes FROM public.audit_table_changes
    WHERE organization_id = p_org AND seq <= p_through;
  WHILE cardinality(v_nodes) > 1 LOOP
    SELECT array_agg(encode(digest(convert_to(v_nodes[i] || COALESCE(v_nodes[i+1], v_nodes[i]), 'UTF8'),
      'sha256'), 'hex') ORDER BY i) INTO v_nodes FROM generate_series(1, cardinality(v_nodes), 2) i;
  END LOOP;
  RETURN COALESCE(v_nodes[1], '');
END $$;
REVOKE ALL ON FUNCTION public.audit_table_changes_merkle_root_v1(UUID, BIGINT) FROM PUBLIC, anon, authenticated, service_role;

-- A snapshot signs both heads and the retained range. Return its exact UTF-8 signing input
-- to external verifiers so clients never have to emulate PostgreSQL's JSONB rendering.
CREATE FUNCTION public.audit_raw_snapshot_v1(h public.audit_trail_heads) RETURNS JSONB
LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp SET timezone TO 'UTC' AS $$
  SELECT jsonb_build_object(
    'id', h.table_changes_manifest_id, 'organization_id', h.organization_id,
    'trail_name', 'audit_table_changes', 'signature_algorithm', 'hmac-sha256',
    'sealed_seq', h.table_changes_last_seq, 'chain_hash', h.table_changes_last_hash,
    'purged_through_seq', h.table_changes_purged_through_seq, 'purged_hash', h.table_changes_purged_hash,
    'merkle_root', h.table_changes_merkle_root, 'sealed_at', h.table_changes_last_sealed_at,
    'audit_events_last_seq', h.last_seq, 'audit_events_last_hash', h.last_hash)
$$;
REVOKE ALL ON FUNCTION public.audit_raw_snapshot_v1(public.audit_trail_heads) FROM PUBLIC, anon, authenticated, service_role;

-- Retention can overtake the last combined seal between the two independent cron jobs.
CREATE FUNCTION public.audit_event_purge_signature_v1(h public.audit_trail_heads) RETURNS TEXT
LANGUAGE sql STABLE SET search_path TO pg_catalog, extensions, public, pg_temp AS $$
  SELECT encode(hmac(convert_to(jsonb_build_array('event-purge-v1', h.organization_id,
    h.table_changes_manifest_id, h.purged_through_seq, h.purged_hash)::text, 'UTF8'),
    public.audit_seal_key_v1(), 'sha256'), 'hex')
$$;
REVOKE ALL ON FUNCTION public.audit_event_purge_signature_v1(public.audit_trail_heads) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.audit_raw_verify_v1(p_org UUID) RETURNS JSONB
LANGUAGE plpgsql STABLE SET search_path TO pg_catalog, extensions, public, pg_temp SET timezone TO 'UTC' AS $$
DECLARE
  h public.audit_trail_heads;
  m public.audit_seal_manifests;
  v_key BYTEA := public.audit_seal_key_v1();
  v_checked BIGINT;
  v_problem BIGINT;
  v_last TEXT;
  v_sealed_hash TEXT;
  v_event_invalid BOOLEAN;
  v_sealed public.audit_trail_heads;
BEGIN
  SELECT * INTO h FROM public.audit_trail_heads WHERE organization_id = p_org;
  SELECT * INTO m FROM public.audit_seal_manifests WHERE organization_id = p_org
    ORDER BY sealed_seq DESC, purged_through_seq DESC, created_at DESC LIMIT 1;
  SELECT count(*), min(expected) FILTER (WHERE seq IS DISTINCT FROM expected
      OR previous_hash IS DISTINCT FROM prior OR hash IS NULL
      OR public.audit_raw_row_valid_v1(stored, v_key) IS NOT TRUE),
    max(hash) FILTER (WHERE seq = h.table_changes_last_seq),
    max(hash) FILTER (WHERE seq = m.sealed_seq)
    INTO v_checked, v_problem, v_last, v_sealed_hash
  FROM (
    SELECT a.seq, a.previous_hash, a.hash, to_jsonb(a) AS stored,
      row_number() OVER w + COALESCE(h.table_changes_purged_through_seq, 0) AS expected,
      lag(a.hash, 1, h.table_changes_purged_hash) OVER w AS prior
    FROM public.audit_table_changes a WHERE a.organization_id = p_org WINDOW w AS (ORDER BY a.seq)
  ) s;
  IF h.organization_id IS NULL OR h.table_changes_purged_through_seq < 0
     OR (h.table_changes_purged_through_seq = 0 AND h.table_changes_purged_hash <> '')
     OR h.table_changes_purged_through_seq + v_checked <> h.table_changes_last_seq
     OR COALESCE(v_last, h.table_changes_purged_hash) IS DISTINCT FROM h.table_changes_last_hash THEN
    v_problem := COALESCE(v_problem, COALESCE(h.table_changes_purged_through_seq, 0) + v_checked + 1);
  END IF;
  -- Check the retained event chain even at bootstrap. Pending events have no sequence yet.
  SELECT bool_or(seq <> expected OR hash IS DISTINCT FROM public.audit_event_hash_v1(event, seq, prior))
      OR COALESCE(max(seq), h.purged_through_seq) <> h.last_seq
      OR COALESCE(max(hash) FILTER (WHERE seq = h.last_seq), h.purged_hash) <> h.last_hash
    INTO v_event_invalid
  FROM (SELECT e AS event, e.seq, e.hash, h.purged_through_seq + row_number() OVER w AS expected,
      lag(e.hash, 1, h.purged_hash) OVER w AS prior
    FROM public.audit_events e WHERE e.organization_id = p_org AND e.seq IS NOT NULL
    WINDOW w AS (ORDER BY e.seq)) events;
  IF v_event_invalid OR h.purged_through_seq < 0
     OR (h.purged_through_seq = 0 AND h.purged_hash <> '')
     OR (h.purged_through_seq > 0 AND h.purged_hash !~ '^[0-9a-f]{64}$') THEN
    v_problem := COALESCE(v_problem, h.table_changes_last_seq);
  END IF;
  IF m.id IS NULL THEN
    IF h.table_changes_manifest_id IS NOT NULL OR h.table_changes_last_sealed_at IS NOT NULL
       OR h.table_changes_purged_through_seq > 0 OR h.table_changes_merkle_root <> '' THEN
      v_problem := COALESCE(v_problem, h.table_changes_last_seq);
    END IF;
  ELSIF m.signature IS DISTINCT FROM encode(hmac(convert_to(m.head_snapshot::text, 'UTF8'), v_key, 'sha256'), 'hex') THEN
    v_problem := COALESCE(v_problem, m.sealed_seq);
  ELSE
    -- Appends since the last seal are checked above but do not belong to its Merkle tree.
    v_sealed := h;
    v_sealed.table_changes_last_seq := m.sealed_seq;
    v_sealed.table_changes_last_hash := COALESCE(v_sealed_hash, h.table_changes_purged_hash);
    v_sealed.last_seq := (m.head_snapshot->>'audit_events_last_seq')::bigint;
    IF v_sealed.last_seq < h.purged_through_seq THEN
      IF h.event_purge_signature IS DISTINCT FROM public.audit_event_purge_signature_v1(h) THEN
        v_problem := COALESCE(v_problem, m.sealed_seq);
      END IF;
      v_sealed.last_hash := m.head_snapshot->>'audit_events_last_hash';
    ELSIF v_sealed.last_seq = h.purged_through_seq THEN
      v_sealed.last_hash := h.purged_hash;
    ELSE
      SELECT hash INTO v_sealed.last_hash FROM public.audit_events WHERE organization_id = p_org AND seq = v_sealed.last_seq;
    END IF;
    IF m.id IS DISTINCT FROM h.table_changes_manifest_id OR m.created_at IS DISTINCT FROM h.table_changes_last_sealed_at
       OR m.purged_through_seq IS DISTINCT FROM h.table_changes_purged_through_seq
       OR m.sealed_seq < m.purged_through_seq OR m.sealed_seq > m.purged_through_seq + v_checked
       OR v_sealed.last_seq > h.last_seq OR m.head_snapshot IS DISTINCT FROM public.audit_raw_snapshot_v1(v_sealed)
       OR h.table_changes_merkle_root IS DISTINCT FROM public.audit_table_changes_merkle_root_v1(p_org, m.sealed_seq) THEN
      v_problem := COALESCE(v_problem, m.sealed_seq);
    END IF;
  END IF;
  RETURN jsonb_build_object('intact', v_problem IS NULL, 'checked', v_checked,
    'first_problem_seq', v_problem, 'gap_detected', v_problem IS NOT NULL,
    'last_seq', h.table_changes_last_seq, 'last_hash', h.table_changes_last_hash,
    'sealed_seq', m.sealed_seq, 'merkle_root', h.table_changes_merkle_root,
    'last_sealed_at', h.table_changes_last_sealed_at, 'retention_days', 30);
END $$;
REVOKE ALL ON FUNCTION public.audit_raw_verify_v1(UUID) FROM PUBLIC, anon, authenticated, service_role;

-- Both event retention implementations move the boundary under the head lock before DELETE.
CREATE FUNCTION public.audit_event_purge_checkpoint_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.audit_seal_manifests WHERE id = OLD.table_changes_manifest_id
      AND (head_snapshot->>'audit_events_last_seq')::bigint < NEW.purged_through_seq) THEN
    IF (public.audit_raw_verify_v1(OLD.organization_id)->>'intact')::boolean IS NOT TRUE
       OR NOT EXISTS (SELECT 1 FROM public.audit_events WHERE organization_id = OLD.organization_id
         AND seq = NEW.purged_through_seq AND hash = NEW.purged_hash) THEN
      RAISE EXCEPTION 'Invalid event retention checkpoint' USING ERRCODE = '23514';
    END IF;
    NEW.event_purge_signature := public.audit_event_purge_signature_v1(NEW);
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.audit_event_purge_checkpoint_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER audit_event_purge_checkpoint BEFORE UPDATE OF purged_through_seq ON public.audit_trail_heads
  FOR EACH ROW WHEN (OLD.table_changes_manifest_id IS NOT NULL AND NEW.purged_through_seq > OLD.purged_through_seq)
  EXECUTE FUNCTION public.audit_event_purge_checkpoint_v1();

-- Internal writer. The caller holds the head lock and has verified the entire old state.
CREATE FUNCTION public.audit_raw_write_seal_v1(p_org UUID) RETURNS JSONB
LANGUAGE plpgsql SET search_path TO pg_catalog, extensions, public, pg_temp AS $$
DECLARE
  h public.audit_trail_heads;
  m public.audit_seal_manifests;
  v_snapshot JSONB;
BEGIN
  UPDATE public.audit_trail_heads SET table_changes_manifest_id = gen_random_uuid(),
    table_changes_last_sealed_at = clock_timestamp(),
    table_changes_merkle_root = public.audit_table_changes_merkle_root_v1(p_org, table_changes_last_seq)
    WHERE organization_id = p_org RETURNING * INTO STRICT h;
  v_snapshot := public.audit_raw_snapshot_v1(h);
  INSERT INTO public.audit_seal_manifests
    (id, organization_id, sealed_seq, purged_through_seq, head_snapshot, signature, created_at)
  VALUES (h.table_changes_manifest_id, p_org, h.table_changes_last_seq, h.table_changes_purged_through_seq,
    v_snapshot, encode(hmac(convert_to(v_snapshot::text, 'UTF8'), public.audit_seal_key_v1(), 'sha256'), 'hex'),
    h.table_changes_last_sealed_at) RETURNING * INTO m;
  RETURN to_jsonb(m) || jsonb_build_object('signed_payload', v_snapshot::text);
END $$;
REVOKE ALL ON FUNCTION public.audit_raw_write_seal_v1(UUID) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.seal_audit_table_changes_v1(p_organization_id UUID) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  IF NOT public.audit_raw_active_v1() THEN
    RAISE EXCEPTION 'Raw audit sealing has not been activated' USING ERRCODE = '55000';
  END IF;
  PERFORM 1 FROM public.audit_trail_heads WHERE organization_id = p_organization_id FOR UPDATE;
  IF (public.audit_raw_verify_v1(p_organization_id)->>'intact')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'Raw audit chain verification failed' USING ERRCODE = '23514';
  END IF;
  RETURN public.audit_raw_write_seal_v1(p_organization_id);
END $$;
REVOKE ALL ON FUNCTION public.seal_audit_table_changes_v1(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.seal_audit_table_changes_v1(UUID) TO service_role;

CREATE FUNCTION public.run_audit_table_changes_sealer_v1() RETURNS INTEGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE v_org UUID; v_count INTEGER := 0;
BEGIN
  PERFORM public.audit_seal_key_v1();
  FOR v_org IN
    SELECT h.organization_id FROM public.audit_trail_heads h
    LEFT JOIN public.audit_seal_manifests m ON m.id = h.table_changes_manifest_id
    WHERE (h.table_changes_last_seq > 0 OR h.last_seq > 0 OR h.table_changes_manifest_id IS NOT NULL)
      AND (m.id IS NULL OR m.sealed_seq <> h.table_changes_last_seq
        OR m.head_snapshot->>'audit_events_last_seq' IS DISTINCT FROM h.last_seq::text
        OR m.head_snapshot->>'audit_events_last_hash' IS DISTINCT FROM h.last_hash)
    ORDER BY h.organization_id
  LOOP
    PERFORM public.seal_audit_table_changes_v1(v_org);
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END $$;
REVOKE ALL ON FUNCTION public.run_audit_table_changes_sealer_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.run_audit_table_changes_sealer_v1() TO service_role;

COMMIT;
