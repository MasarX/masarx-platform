-- Raw audit integrity: per-organization hash chain, Merkle seals, signed manifests,
-- and governed read/verification RPCs for the legacy Console audit page.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

ALTER TABLE public.audit_table_changes
  ADD COLUMN IF NOT EXISTS seq BIGINT,
  ADD COLUMN IF NOT EXISTS previous_hash TEXT,
  ADD COLUMN IF NOT EXISTS hash TEXT;

ALTER TABLE public.audit_trail_heads
  ADD COLUMN IF NOT EXISTS table_changes_last_seq BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS table_changes_last_hash TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS table_changes_merkle_root TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS table_changes_last_sealed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS table_changes_purged_through_seq BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS table_changes_purged_hash TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS public.audit_seal_manifests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  trail_name TEXT NOT NULL CHECK (trail_name IN ('audit_table_changes', 'audit_events')),
  sealed_seq BIGINT NOT NULL,
  chain_hash TEXT NOT NULL,
  merkle_root TEXT NOT NULL,
  head_snapshot JSONB NOT NULL,
  signature TEXT NOT NULL,
  signature_algorithm TEXT NOT NULL DEFAULT 'hmac-sha256',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, trail_name, sealed_seq)
);
COMMENT ON TABLE public.audit_seal_manifests IS
  'Exportable integrity manifests for audit_table_changes and audit_events heads. The signature key is runtime supplied.';
ALTER TABLE public.audit_seal_manifests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.audit_seal_manifests FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY audit_seal_manifests_internal ON public.audit_seal_manifests
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);

CREATE OR REPLACE FUNCTION public.audit_table_change_hash_v1(
  p_id UUID, p_organization_id UUID, p_schema_name TEXT, p_table_name TEXT, p_op TEXT,
  p_pk JSONB, p_row_old JSONB, p_row_new JSONB, p_changed_by TEXT, p_correlation_id UUID,
  p_request_context JSONB, p_created_at TIMESTAMPTZ, p_previous_hash TEXT
) RETURNS TEXT
LANGUAGE SQL IMMUTABLE SET search_path TO public, extensions, pg_temp
AS $$
  SELECT encode(digest(convert_to(jsonb_build_object(
    'id', p_id, 'organization_id', p_organization_id, 'schema_name', p_schema_name,
    'table_name', p_table_name, 'op', p_op, 'pk', p_pk, 'row_old', p_row_old,
    'row_new', p_row_new, 'changed_by', p_changed_by, 'correlation_id', p_correlation_id,
    'request_context', p_request_context,
    'created_at_epoch', (extract(epoch FROM p_created_at) * 1000000)::bigint,
    'previous_hash', COALESCE(p_previous_hash, '')
  )::text, 'UTF8'), 'sha256'), 'hex');
$$;

CREATE OR REPLACE FUNCTION public.audit_table_change_chain_before_insert_v1()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID := COALESCE(NEW.organization_id, '00000000-0000-0000-0000-000000000000');
  v_last_seq BIGINT;
  v_last_hash TEXT;
BEGIN
  IF TG_TABLE_NAME LIKE 'audit_table_changes%' AND TG_OP = 'INSERT' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(v_org::text || ':audit_table_changes', 0));
    INSERT INTO public.audit_trail_heads (organization_id)
    VALUES (v_org)
    ON CONFLICT (organization_id) DO NOTHING;
    SELECT table_changes_last_seq, table_changes_last_hash
      INTO v_last_seq, v_last_hash
      FROM public.audit_trail_heads
     WHERE organization_id = v_org
     FOR UPDATE;
    NEW.seq := COALESCE(v_last_seq, 0) + 1;
    NEW.previous_hash := COALESCE(v_last_hash, '');
    NEW.hash := public.audit_table_change_hash_v1(
      NEW.id, NEW.organization_id, NEW.schema_name, NEW.table_name, NEW.op,
      NEW.pk, NEW.row_old, NEW.row_new, NEW.changed_by, NEW.correlation_id,
      NEW.request_context, NEW.created_at, NEW.previous_hash);
    UPDATE public.audit_trail_heads
       SET table_changes_last_seq = NEW.seq,
           table_changes_last_hash = NEW.hash
     WHERE organization_id = v_org;
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS audit_table_changes_chain_before_insert ON public.audit_table_changes;
CREATE TRIGGER audit_table_changes_chain_before_insert
  BEFORE INSERT ON public.audit_table_changes
  FOR EACH ROW EXECUTE FUNCTION public.audit_table_change_chain_before_insert_v1();

CREATE OR REPLACE FUNCTION public.audit_table_changes_guard_v1()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  IF TG_OP = 'DELETE' AND OLD.created_at < now() - INTERVAL '30 days'
     AND public.request_role_is_service_v1() THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'The raw audit trail cannot be changed' USING ERRCODE = '42501';
END;
$function$;

DROP TRIGGER IF EXISTS audit_table_changes_guard ON public.audit_table_changes;
CREATE TRIGGER audit_table_changes_guard
  BEFORE UPDATE OR DELETE ON public.audit_table_changes
  FOR EACH ROW EXECUTE FUNCTION public.audit_table_changes_guard_v1();
DROP TRIGGER IF EXISTS audit_table_changes_guard_truncate ON public.audit_table_changes;
CREATE TRIGGER audit_table_changes_guard_truncate
  BEFORE TRUNCATE ON public.audit_table_changes
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_table_changes_guard_v1();

CREATE OR REPLACE FUNCTION public.audit_table_changes_merkle_root_v1(
  p_organization_id UUID, p_through_seq BIGINT DEFAULT NULL
) RETURNS TEXT
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_nodes TEXT[];
  v_next TEXT[];
  v_i INTEGER;
  v_right TEXT;
BEGIN
  SELECT COALESCE(array_agg(a.hash ORDER BY a.seq), ARRAY[]::TEXT[])
    INTO v_nodes
    FROM public.audit_table_changes a
   WHERE COALESCE(a.organization_id, '00000000-0000-0000-0000-000000000000') = p_organization_id
     AND a.seq IS NOT NULL
     AND (p_through_seq IS NULL OR a.seq <= p_through_seq);
  IF COALESCE(array_length(v_nodes, 1), 0) = 0 THEN RETURN ''; END IF;
  WHILE array_length(v_nodes, 1) > 1 LOOP
    v_next := ARRAY[]::TEXT[];
    v_i := 1;
    WHILE v_i <= array_length(v_nodes, 1) LOOP
      v_right := CASE WHEN v_i + 1 <= array_length(v_nodes, 1) THEN v_nodes[v_i + 1] ELSE v_nodes[v_i] END;
      v_next := array_append(v_next, encode(digest(convert_to(v_nodes[v_i] || v_right, 'UTF8'), 'sha256'), 'hex'));
      v_i := v_i + 2;
    END LOOP;
    v_nodes := v_next;
  END LOOP;
  RETURN v_nodes[1];
END;
$function$;

CREATE OR REPLACE FUNCTION public.audit_seal_signature_v1(p_payload TEXT)
RETURNS TEXT
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE v_key TEXT := NULLIF(current_setting('app.audit_seal_signing_key', true), '');
BEGIN
  IF v_key IS NULL THEN
    RAISE EXCEPTION 'audit seal signing key is not configured' USING ERRCODE = '22023';
  END IF;
  RETURN encode(hmac(convert_to(p_payload, 'UTF8'), convert_to(v_key, 'UTF8'), 'sha256'), 'hex');
END;
$function$;

CREATE OR REPLACE FUNCTION public.seal_audit_table_changes_v1(p_organization_id UUID DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID := COALESCE(p_organization_id, '00000000-0000-0000-0000-000000000000');
  v_head public.audit_trail_heads;
  v_root TEXT;
  v_snapshot JSONB;
  v_payload TEXT;
  v_manifest public.audit_seal_manifests;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(v_org::text || ':audit_table_changes', 0));
  INSERT INTO public.audit_trail_heads (organization_id) VALUES (v_org) ON CONFLICT DO NOTHING;
  SELECT * INTO v_head FROM public.audit_trail_heads WHERE organization_id = v_org FOR UPDATE;
  v_root := public.audit_table_changes_merkle_root_v1(v_org, v_head.table_changes_last_seq);
  UPDATE public.audit_trail_heads
     SET table_changes_merkle_root = v_root, table_changes_last_sealed_at = now()
   WHERE organization_id = v_org
   RETURNING * INTO v_head;
  v_snapshot := jsonb_build_object(
    'organization_id', v_org, 'trail_name', 'audit_table_changes',
    'sealed_seq', v_head.table_changes_last_seq, 'chain_hash', v_head.table_changes_last_hash,
    'merkle_root', v_root, 'sealed_at', v_head.table_changes_last_sealed_at,
    'audit_events_last_seq', v_head.last_seq, 'audit_events_last_hash', v_head.last_hash);
  v_payload := v_snapshot::text;
  INSERT INTO public.audit_seal_manifests
    (organization_id, trail_name, sealed_seq, chain_hash, merkle_root, head_snapshot, signature)
  VALUES (v_org, 'audit_table_changes', v_head.table_changes_last_seq, v_head.table_changes_last_hash,
    v_root, v_snapshot, public.audit_seal_signature_v1(v_payload))
  ON CONFLICT (organization_id, trail_name, sealed_seq) DO UPDATE
    SET chain_hash = EXCLUDED.chain_hash, merkle_root = EXCLUDED.merkle_root,
        head_snapshot = EXCLUDED.head_snapshot, signature = EXCLUDED.signature,
        created_at = now()
  RETURNING * INTO v_manifest;
  RETURN jsonb_build_object('manifest', row_to_json(v_manifest)::jsonb, 'head', row_to_json(v_head)::jsonb);
END;
$function$;
REVOKE ALL ON FUNCTION public.seal_audit_table_changes_v1(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.seal_audit_table_changes_v1(UUID) TO service_role;

CREATE OR REPLACE FUNCTION public.seal_audit_table_changes_all_v1()
RETURNS INTEGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE v_org UUID; v_count INTEGER := 0;
BEGIN
  FOR v_org IN
    SELECT DISTINCT organization_id FROM public.audit_trail_heads WHERE table_changes_last_seq > 0
    UNION
    SELECT DISTINCT COALESCE(organization_id, '00000000-0000-0000-0000-000000000000')
      FROM public.audit_table_changes WHERE seq IS NOT NULL
  LOOP
    PERFORM public.seal_audit_table_changes_v1(v_org);
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END;
$function$;
REVOKE ALL ON FUNCTION public.seal_audit_table_changes_all_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.seal_audit_table_changes_all_v1() TO service_role;

DO $schedule$
BEGIN
  IF to_regclass('cron.job') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'audit_table_changes_seal_minutely') THEN
    PERFORM cron.schedule('audit_table_changes_seal_minutely', '* * * * *', 'SELECT public.seal_audit_table_changes_all_v1()');
  END IF;
END;
$schedule$;

CREATE OR REPLACE FUNCTION public.audit_table_changes_reader_org_v1(p_organization_id UUID DEFAULT NULL)
RETURNS UUID
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  IF NOT COALESCE(public.user_has_resource_capability_v1('audit_table_changes', 'read'), FALSE) THEN
    RAISE EXCEPTION 'Audit log read capability is required' USING ERRCODE = '42501';
  END IF;
  IF COALESCE(public.is_platform_user(), FALSE) THEN RETURN p_organization_id; END IF;
  IF p_organization_id IS NOT NULL AND p_organization_id IS DISTINCT FROM public.current_user_org_id() THEN
    RAISE EXCEPTION 'Audit log belongs to another organization' USING ERRCODE = '42501';
  END IF;
  RETURN public.current_user_org_id();
END;
$function$;

CREATE OR REPLACE FUNCTION public.ui_list_audit_table_changes_v1(
  p_filters JSONB DEFAULT '{}'::jsonb, p_limit INTEGER DEFAULT 100, p_offset INTEGER DEFAULT 0,
  p_sort JSONB DEFAULT NULL, p_organization_id UUID DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID := public.audit_table_changes_reader_org_v1(p_organization_id);
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 200);
  v_offset INTEGER := GREATEST(COALESCE(p_offset, 0), 0);
  v_items JSONB;
  v_total BIGINT;
  v_sort TEXT := CASE WHEN lower(p_sort->>'direction') = 'asc' THEN 'ASC' ELSE 'DESC' END;
  v_sort_col TEXT := CASE WHEN p_sort->>'key' IN ('created_at', 'seq') THEN p_sort->>'key' ELSE 'created_at' END;
BEGIN
  SELECT count(*) INTO v_total FROM public.audit_table_changes a
   WHERE (v_org IS NULL OR a.organization_id = v_org)
     AND (NULLIF(p_filters->>'table_name', '') IS NULL OR a.table_name = p_filters->>'table_name')
     AND (NULLIF(p_filters->>'op', '') IS NULL OR a.op = p_filters->>'op')
     AND (NULLIF(p_filters->>'changed_by', '') IS NULL OR a.changed_by ILIKE '%' || replace(replace(replace(p_filters->>'changed_by', '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%' ESCAPE '\\')
     AND (NULLIF(p_filters->>'correlation_id', '') IS NULL OR a.correlation_id = NULLIF(p_filters->>'correlation_id', '')::uuid);
  EXECUTE format($sql$
    SELECT COALESCE(jsonb_agg(row_to_json(r)), '[]'::jsonb) FROM (
      SELECT a.id, a.organization_id, a.schema_name, a.table_name, a.op, a.pk, a.row_old, a.row_new,
        a.changed_by, a.correlation_id, a.request_context, a.created_at, a.seq, a.previous_hash, a.hash
      FROM public.audit_table_changes a
      WHERE ($1 IS NULL OR a.organization_id = $1)
        AND (NULLIF($2->>'table_name', '') IS NULL OR a.table_name = $2->>'table_name')
        AND (NULLIF($2->>'op', '') IS NULL OR a.op = $2->>'op')
        AND (NULLIF($2->>'changed_by', '') IS NULL OR a.changed_by ILIKE '%%' || replace(replace(replace($2->>'changed_by', '\\', '\\\\'), '%%', '\\%%'), '_', '\\_') || '%%' ESCAPE '\\')
        AND (NULLIF($2->>'correlation_id', '') IS NULL OR a.correlation_id = NULLIF($2->>'correlation_id', '')::uuid)
      ORDER BY a.%I %s, a.id DESC LIMIT $3 OFFSET $4
    ) r$sql$, v_sort_col, v_sort)
    INTO v_items USING v_org, COALESCE(p_filters, '{}'::jsonb), v_limit, v_offset;
  RETURN jsonb_build_object('resource', 'audit_table_changes', 'items', COALESCE(v_items, '[]'::jsonb),
    'limit', v_limit, 'offset', v_offset, 'total', v_total);
END;
$function$;

CREATE OR REPLACE FUNCTION public.ui_audit_table_changes_metrics_v1(
  p_filters JSONB DEFAULT '{}'::jsonb, p_columns TEXT[] DEFAULT NULL, p_organization_id UUID DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE v_org UUID := public.audit_table_changes_reader_org_v1(p_organization_id); v_total BIGINT;
BEGIN
  SELECT count(*) INTO v_total FROM public.audit_table_changes a
   WHERE (v_org IS NULL OR a.organization_id = v_org)
     AND (NULLIF(p_filters->>'table_name', '') IS NULL OR a.table_name = p_filters->>'table_name')
     AND (NULLIF(p_filters->>'op', '') IS NULL OR a.op = p_filters->>'op');
  RETURN jsonb_build_object('resource', 'audit_table_changes', 'total', v_total, 'columns', '{}'::jsonb);
END;
$function$;

CREATE OR REPLACE FUNCTION public.ui_get_audit_table_change_v1(p_id UUID, p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE v_org UUID := public.audit_table_changes_reader_org_v1(p_organization_id); v_row JSONB;
BEGIN
  SELECT row_to_json(a)::jsonb INTO v_row FROM public.audit_table_changes a
   WHERE a.id = p_id AND (v_org IS NULL OR a.organization_id = v_org);
  RETURN v_row;
END;
$function$;

CREATE OR REPLACE FUNCTION public.ui_verify_audit_table_changes_v1(p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID := public.audit_table_changes_reader_org_v1(p_organization_id);
  v_head public.audit_trail_heads;
  v_expected BIGINT;
  v_problem BIGINT;
  v_checked BIGINT;
  v_merkle TEXT;
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'An organization is required to verify a raw audit trail' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_head FROM public.audit_trail_heads WHERE organization_id = v_org;
  SELECT count(*), min(seq) FILTER (WHERE seq <> expected OR previous_hash IS DISTINCT FROM prior_hash
      OR hash IS DISTINCT FROM public.audit_table_change_hash_v1(id, organization_id, schema_name, table_name, op,
        pk, row_old, row_new, changed_by, correlation_id, request_context, created_at, previous_hash)))
    INTO v_checked, v_problem
  FROM (
    SELECT a.*, COALESCE(lag(a.seq) OVER w, COALESCE(v_head.table_changes_purged_through_seq, 0)) + 1 AS expected,
      COALESCE(lag(a.hash) OVER w, COALESCE(v_head.table_changes_purged_hash, '')) AS prior_hash
    FROM public.audit_table_changes a
    WHERE a.organization_id = v_org AND a.seq IS NOT NULL
    WINDOW w AS (ORDER BY a.seq)
  ) c;
  IF v_problem IS NULL AND COALESCE((SELECT max(seq) FROM public.audit_table_changes WHERE organization_id = v_org), 0)
      <> COALESCE(v_head.table_changes_last_seq, 0) THEN
    v_problem := COALESCE((SELECT max(seq) FROM public.audit_table_changes WHERE organization_id = v_org), 0) + 1;
  END IF;
  v_merkle := public.audit_table_changes_merkle_root_v1(v_org, v_head.table_changes_last_seq);
  IF v_problem IS NULL AND v_merkle IS DISTINCT FROM COALESCE(v_head.table_changes_merkle_root, '')
     AND v_head.table_changes_last_sealed_at IS NOT NULL THEN
    v_problem := COALESCE(v_head.table_changes_last_seq, 0);
  END IF;
  RETURN jsonb_build_object('intact', v_problem IS NULL, 'checked', v_checked,
    'first_problem_seq', v_problem, 'gap_detected', v_problem IS NOT NULL,
    'last_seq', v_head.table_changes_last_seq, 'last_hash', v_head.table_changes_last_hash,
    'merkle_root', v_head.table_changes_merkle_root, 'last_sealed_at', v_head.table_changes_last_sealed_at,
    'retention_days', 30);
END;
$function$;

CREATE OR REPLACE FUNCTION public.ui_export_audit_table_changes_v1(
  p_filters JSONB DEFAULT '{}'::jsonb, p_organization_id UUID DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID := public.audit_table_changes_reader_org_v1(p_organization_id);
  v_rows JSONB;
  v_manifest JSONB;
BEGIN
  SELECT public.ui_list_audit_table_changes_v1(p_filters, 10000, 0, NULL, v_org)->'items' INTO v_rows;
  SELECT row_to_json(m)::jsonb INTO v_manifest FROM public.audit_seal_manifests m
   WHERE m.organization_id = v_org AND m.trail_name = 'audit_table_changes'
   ORDER BY m.sealed_seq DESC, m.created_at DESC LIMIT 1;
  RETURN jsonb_build_object('rows', COALESCE(v_rows, '[]'::jsonb), 'seal_manifest', v_manifest,
    'generated_at', now());
END;
$function$;

CREATE OR REPLACE FUNCTION public.ui_get_audit_seal_manifest_v1(p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE v_org UUID := public.audit_table_changes_reader_org_v1(p_organization_id);
BEGIN
  RETURN jsonb_build_object(
    'heads', COALESCE((SELECT jsonb_agg(row_to_json(h)::jsonb ORDER BY h.organization_id)
      FROM public.audit_trail_heads h WHERE v_org IS NULL OR h.organization_id = v_org), '[]'::jsonb),
    'manifests', COALESCE((SELECT jsonb_agg(row_to_json(m)::jsonb ORDER BY m.created_at DESC)
      FROM public.audit_seal_manifests m WHERE v_org IS NULL OR m.organization_id = v_org), '[]'::jsonb));
END;
$function$;

CREATE OR REPLACE FUNCTION public.seal_audit_events_v1(p_limit INTEGER DEFAULT 20000)
RETURNS INTEGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_event public.audit_events;
  v_head public.audit_trail_heads;
  v_org UUID;
  v_count INTEGER := 0;
  v_snapshot JSONB;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtextextended('seal_audit_events_v1', 0)) THEN RETURN 0; END IF;
  FOR v_org IN SELECT DISTINCT e.organization_id FROM public.audit_events e WHERE e.seq IS NULL LOOP
    INSERT INTO public.audit_trail_heads (organization_id) VALUES (v_org) ON CONFLICT DO NOTHING;
    SELECT * INTO STRICT v_head FROM public.audit_trail_heads h WHERE h.organization_id = v_org FOR UPDATE;
    FOR v_event IN SELECT * FROM public.audit_events e WHERE e.organization_id = v_org AND e.seq IS NULL
      ORDER BY e.created_at, e.id LIMIT GREATEST(p_limit - v_count, 0) LOOP
      v_head.last_seq := v_head.last_seq + 1;
      v_head.last_hash := public.audit_event_hash_v1(v_event, v_head.last_seq, v_head.last_hash);
      UPDATE public.audit_events SET seq = v_head.last_seq, hash = v_head.last_hash WHERE id = v_event.id;
      v_count := v_count + 1;
    END LOOP;
    UPDATE public.audit_trail_heads SET last_seq = v_head.last_seq, last_hash = v_head.last_hash, last_sealed_at = now()
      WHERE organization_id = v_org;
    v_snapshot := jsonb_build_object('organization_id', v_org, 'trail_name', 'audit_events',
      'sealed_seq', v_head.last_seq, 'chain_hash', v_head.last_hash, 'merkle_root', v_head.last_hash,
      'sealed_at', now(), 'table_changes_last_seq', v_head.table_changes_last_seq,
      'table_changes_last_hash', v_head.table_changes_last_hash);
    INSERT INTO public.audit_seal_manifests
      (organization_id, trail_name, sealed_seq, chain_hash, merkle_root, head_snapshot, signature)
    VALUES (v_org, 'audit_events', v_head.last_seq, v_head.last_hash, v_head.last_hash, v_snapshot,
      public.audit_seal_signature_v1(v_snapshot::text))
    ON CONFLICT (organization_id, trail_name, sealed_seq) DO UPDATE SET
      chain_hash = EXCLUDED.chain_hash, merkle_root = EXCLUDED.merkle_root,
      head_snapshot = EXCLUDED.head_snapshot, signature = EXCLUDED.signature, created_at = now();
    EXIT WHEN v_count >= p_limit;
  END LOOP;
  RETURN v_count;
END;
$function$;
REVOKE ALL ON FUNCTION public.seal_audit_events_v1(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.seal_audit_events_v1(INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.ui_list_audit_table_changes_v1(JSONB, INTEGER, INTEGER, JSONB, UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.ui_get_audit_table_change_v1(UUID, UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.ui_audit_table_changes_metrics_v1(JSONB, TEXT[], UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.ui_verify_audit_table_changes_v1(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.ui_export_audit_table_changes_v1(JSONB, UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.ui_get_audit_seal_manifest_v1(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_list_audit_table_changes_v1(JSONB, INTEGER, INTEGER, JSONB, UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_get_audit_table_change_v1(UUID, UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_audit_table_changes_metrics_v1(JSONB, TEXT[], UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_verify_audit_table_changes_v1(UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_export_audit_table_changes_v1(JSONB, UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_get_audit_seal_manifest_v1(UUID) TO authenticated, service_role;


CREATE OR REPLACE FUNCTION api.ui_list_audit_table_changes_v1(
  p_filters JSONB DEFAULT '{}'::jsonb, p_limit INTEGER DEFAULT 100, p_offset INTEGER DEFAULT 0,
  p_sort JSONB DEFAULT NULL, p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE SQL SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $$ SELECT public.ui_list_audit_table_changes_v1($1, $2, $3, $4, $5) $$;
CREATE OR REPLACE FUNCTION api.ui_audit_table_changes_metrics_v1(
  p_filters JSONB DEFAULT '{}'::jsonb, p_columns TEXT[] DEFAULT NULL, p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE SQL SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $$ SELECT public.ui_audit_table_changes_metrics_v1($1, $2, $3) $$;
CREATE OR REPLACE FUNCTION api.ui_get_audit_table_change_v1(p_id UUID, p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE SQL SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $$ SELECT public.ui_get_audit_table_change_v1($1, $2) $$;
CREATE OR REPLACE FUNCTION api.ui_verify_audit_table_changes_v1(p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE SQL SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $$ SELECT public.ui_verify_audit_table_changes_v1($1) $$;
CREATE OR REPLACE FUNCTION api.ui_export_audit_table_changes_v1(p_filters JSONB DEFAULT '{}'::jsonb, p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE SQL SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $$ SELECT public.ui_export_audit_table_changes_v1($1, $2) $$;
CREATE OR REPLACE FUNCTION api.ui_get_audit_seal_manifest_v1(p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE SQL SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $$ SELECT public.ui_get_audit_seal_manifest_v1($1) $$;

REVOKE ALL ON FUNCTION api.ui_list_audit_table_changes_v1(JSONB, INTEGER, INTEGER, JSONB, UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION api.ui_get_audit_table_change_v1(UUID, UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION api.ui_audit_table_changes_metrics_v1(JSONB, TEXT[], UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION api.ui_verify_audit_table_changes_v1(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION api.ui_export_audit_table_changes_v1(JSONB, UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION api.ui_get_audit_seal_manifest_v1(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.ui_list_audit_table_changes_v1(JSONB, INTEGER, INTEGER, JSONB, UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_get_audit_table_change_v1(UUID, UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_audit_table_changes_metrics_v1(JSONB, TEXT[], UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_verify_audit_table_changes_v1(UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_export_audit_table_changes_v1(JSONB, UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_get_audit_seal_manifest_v1(UUID) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.audit_table_change_hash_v1(UUID, UUID, TEXT, TEXT, TEXT, JSONB, JSONB, JSONB, TEXT, UUID, JSONB, TIMESTAMPTZ, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.audit_table_change_chain_before_insert_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.audit_table_changes_guard_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.audit_table_changes_merkle_root_v1(UUID, BIGINT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.audit_seal_signature_v1(TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.audit_table_changes_reader_org_v1(UUID) FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
