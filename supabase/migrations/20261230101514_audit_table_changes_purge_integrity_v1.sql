-- Keep raw audit retention on the contiguous chain prefix.
-- Every permitted delete advances the purge head in the same transaction.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

CREATE OR REPLACE FUNCTION public.audit_table_changes_guard_v1()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID := COALESCE(OLD.organization_id, '00000000-0000-0000-0000-000000000000');
  v_purged_through_seq BIGINT;
  v_purged_hash TEXT;
BEGIN
  IF TG_OP = 'DELETE' AND public.request_role_is_service_v1() THEN
    IF OLD.created_at >= now() - INTERVAL '30 days' THEN
      RAISE EXCEPTION 'Only expired raw audit rows can be purged' USING ERRCODE = '42501';
    END IF;
    IF OLD.seq IS NULL OR OLD.hash IS NULL THEN
      RAISE EXCEPTION 'Raw audit rows must be chained before purge' USING ERRCODE = '42501';
    END IF;

    INSERT INTO public.audit_trail_heads (organization_id)
    VALUES (v_org)
    ON CONFLICT (organization_id) DO NOTHING;
    SELECT table_changes_purged_through_seq, table_changes_purged_hash
      INTO v_purged_through_seq, v_purged_hash
      FROM public.audit_trail_heads
     WHERE organization_id = v_org
     FOR UPDATE;
    IF OLD.seq IS DISTINCT FROM COALESCE(v_purged_through_seq, 0) + 1 THEN
      RAISE EXCEPTION 'Raw audit rows can only be purged as a contiguous prefix (expected sequence %, got %)',
        COALESCE(v_purged_through_seq, 0) + 1, OLD.seq
        USING ERRCODE = '42501';
    END IF;
    IF OLD.previous_hash IS DISTINCT FROM COALESCE(v_purged_hash, '')
       OR OLD.hash IS DISTINCT FROM public.audit_table_change_hash_v1(
         OLD.id, OLD.organization_id, OLD.schema_name, OLD.table_name, OLD.op,
         OLD.pk, OLD.row_old, OLD.row_new, OLD.changed_by, OLD.correlation_id,
         OLD.request_context, OLD.created_at, OLD.previous_hash) THEN
      RAISE EXCEPTION 'Raw audit chain link or hash is invalid at sequence %', OLD.seq
        USING ERRCODE = '42501';
    END IF;

    UPDATE public.audit_trail_heads
       SET table_changes_purged_through_seq = OLD.seq,
           table_changes_purged_hash = OLD.hash
     WHERE organization_id = v_org;
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'The raw audit trail cannot be changed' USING ERRCODE = '42501';
END;
$function$;

CREATE OR REPLACE FUNCTION public.purge_audit_table_changes_v1(
  p_keep INTERVAL DEFAULT INTERVAL '30 days', p_batch INTEGER DEFAULT 50000
) RETURNS BIGINT
LANGUAGE plpgsql SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_cutoff TIMESTAMPTZ := now() - p_keep;
  v_org UUID;
  v_head RECORD;
  v_row RECORD;
  v_next BIGINT;
  v_last_hash TEXT;
  v_deleted BIGINT;
  v_total BIGINT := 0;
BEGIN
  IF p_keep IS NULL OR p_keep <= INTERVAL '0 seconds' OR p_batch IS NULL OR p_batch < 1 THEN
    RAISE EXCEPTION 'p_keep must be positive and p_batch must be >= 1' USING ERRCODE = '22023';
  END IF;
  FOR v_org IN
    SELECT DISTINCT COALESCE(organization_id, '00000000-0000-0000-0000-000000000000'::uuid)
      FROM public.audit_table_changes
     WHERE seq IS NOT NULL
     ORDER BY 1
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(v_org::text || ':audit_table_changes', 0));
    INSERT INTO public.audit_trail_heads (organization_id)
    VALUES (v_org)
    ON CONFLICT (organization_id) DO NOTHING;
    SELECT table_changes_purged_through_seq, table_changes_purged_hash
      INTO v_head
      FROM public.audit_trail_heads
     WHERE organization_id = v_org
     FOR UPDATE;
    v_next := COALESCE(v_head.table_changes_purged_through_seq, 0) + 1;
    v_last_hash := COALESCE(v_head.table_changes_purged_hash, '');
    FOR v_row IN
      SELECT seq, hash, created_at
        FROM public.audit_table_changes
       WHERE COALESCE(organization_id, '00000000-0000-0000-0000-000000000000'::uuid) = v_org
         AND seq IS NOT NULL
         AND seq >= v_next
       ORDER BY seq
       LIMIT p_batch
    LOOP
      EXIT WHEN v_row.seq IS DISTINCT FROM v_next OR v_row.created_at >= v_cutoff;
      DELETE FROM public.audit_table_changes
       WHERE COALESCE(organization_id, '00000000-0000-0000-0000-000000000000'::uuid) = v_org
         AND seq = v_row.seq;
      GET DIAGNOSTICS v_deleted = ROW_COUNT;
      IF v_deleted <> 1 THEN
        RAISE EXCEPTION 'Expected to purge one raw audit row for organization % sequence %, deleted %',
          v_org, v_row.seq, v_deleted USING ERRCODE = '40001';
      END IF;
      v_next := v_next + 1;
      v_last_hash := v_row.hash;
      v_total := v_total + v_deleted;
    END LOOP;
    IF v_next > COALESCE(v_head.table_changes_purged_through_seq, 0) + 1 THEN
      UPDATE public.audit_trail_heads
         SET table_changes_purged_through_seq = v_next - 1,
             table_changes_purged_hash = v_last_hash
       WHERE organization_id = v_org;
      PERFORM public.seal_audit_table_changes_v1(v_org);
    END IF;
  END LOOP;
  RETURN v_total;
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
  v_unsealed BIGINT;
  v_retained BIGINT;
  v_max_seq BIGINT;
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
    WHERE COALESCE(a.organization_id, '00000000-0000-0000-0000-000000000000'::uuid) = v_org
      AND a.seq IS NOT NULL
    WINDOW w AS (ORDER BY a.seq)
  ) c;
  SELECT count(*) INTO v_unsealed
    FROM public.audit_table_changes
   WHERE COALESCE(organization_id, '00000000-0000-0000-0000-000000000000'::uuid) = v_org
     AND (seq IS NULL OR previous_hash IS NULL OR hash IS NULL);
  IF v_unsealed > 0 THEN
    v_problem := COALESCE(v_problem, COALESCE(v_head.table_changes_last_seq, 0) + 1);
  END IF;
  SELECT count(*), max(seq)
    INTO v_retained, v_max_seq
    FROM public.audit_table_changes
   WHERE COALESCE(organization_id, '00000000-0000-0000-0000-000000000000'::uuid) = v_org
     AND seq IS NOT NULL;
  IF v_problem IS NULL AND (
    (v_retained = 0 AND COALESCE(v_head.table_changes_purged_through_seq, 0)
      IS DISTINCT FROM COALESCE(v_head.table_changes_last_seq, 0))
    OR (v_retained > 0 AND v_max_seq IS DISTINCT FROM v_head.table_changes_last_seq)
  ) THEN
    v_problem := COALESCE(v_max_seq, COALESCE(v_head.table_changes_purged_through_seq, 0)) + 1;
  END IF;
  v_merkle := public.audit_table_changes_merkle_root_v1(v_org, v_head.table_changes_last_seq);
  IF v_problem IS NULL
     AND NOT (v_retained = 0 AND COALESCE(v_head.table_changes_purged_through_seq, 0)
       = COALESCE(v_head.table_changes_last_seq, 0))
     AND v_merkle IS DISTINCT FROM COALESCE(v_head.table_changes_merkle_root, '')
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

COMMIT;
