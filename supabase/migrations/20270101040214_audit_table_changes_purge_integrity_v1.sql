-- Raw deletion stays paused until owner activation. The hold guard and replay trigger
-- from 20270101040104 remain in force for every row removed by a verified prefix purge.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

SELECT 'public.audit_raw_held_v1(public.audit_table_changes,regclass,timestamptz)'::regprocedure;

UPDATE public.partitioning_config
   SET config = jsonb_set(COALESCE(config, '{}'::jsonb), '{retention_policy}', '"retain"', true)
 WHERE table_name = 'audit_table_changes';

-- Row triggers clone onto partitions, but each partition needs its own BEFORE TRUNCATE guard.
CREATE FUNCTION public.audit_raw_require_custody_v1() RETURNS VOID
LANGUAGE plpgsql STABLE SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  IF current_setting('session_replication_role') = 'replica'
    OR EXISTS (SELECT FROM pg_partition_tree('public.audit_table_changes') p
    WHERE (SELECT count(*) FROM pg_trigger WHERE tgrelid = p.relid
      -- pg_trigger.h flags: ROW=1, BEFORE=2, DELETE=8, TRUNCATE=32.
      AND tgenabled IN ('O', 'A') AND tgqual IS NULL AND (tgname, tgfoid, tgtype) IN (
        ('audit_raw_hold_guard', 'public.audit_raw_hold_guard_v1()'::regprocedure, 11),
        ('audit_raw_replay', 'public.audit_raw_replay_v1()'::regprocedure, 9),
        ('audit_table_changes_guard_truncate', 'public.audit_raw_block_truncate_v1()'::regprocedure, 34))) <> 3) THEN
    RAISE EXCEPTION 'Raw audit hold, replay and truncate triggers must be enabled' USING ERRCODE = '55000';
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.audit_raw_require_custody_v1() FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.purge_audit_table_changes_v1(
  p_keep INTERVAL DEFAULT INTERVAL '30 days', p_batch INTEGER DEFAULT 50000
) RETURNS BIGINT
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  v_cutoff TIMESTAMPTZ := now() - p_keep;
  h public.audit_trail_heads;
  v_through BIGINT;
  v_deleted BIGINT;
  v_total BIGINT := 0;
BEGIN
  IF v_cutoff IS NULL OR v_cutoff > now() - INTERVAL '30 days' OR p_batch IS NULL OR p_batch < 1 THEN
    RAISE EXCEPTION 'Keep at least 30 days and supply a positive batch size' USING ERRCODE = '22023';
  END IF;
  IF NOT public.audit_raw_active_v1() THEN
    RAISE EXCEPTION 'Raw audit sealing has not been activated' USING ERRCODE = '55000';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Raw audit purge requires READ COMMITTED to see newly committed holds' USING ERRCODE = '55000';
  END IF;
  LOCK TABLE public.retention_legal_holds IN SHARE MODE;
  PERFORM public.audit_raw_require_custody_v1();
  FOR h IN
    SELECT heads.* FROM public.audit_trail_heads heads WHERE EXISTS (
      SELECT 1 FROM public.audit_table_changes a WHERE a.organization_id = heads.organization_id
        AND a.created_at < v_cutoff)
    ORDER BY heads.organization_id FOR UPDATE
  LOOP
    IF (public.audit_raw_verify_v1(h.organization_id)->>'intact')::boolean IS NOT TRUE THEN
      RAISE EXCEPTION 'Raw audit verification failed before purge' USING ERRCODE = '23514';
    END IF;
    -- The verified chain is contiguous. Stop inspecting rows at the first barrier in this batch.
    v_through := least(h.table_changes_last_seq, h.table_changes_purged_through_seq + (p_batch - v_total));
    SELECT COALESCE((SELECT a.seq - 1 FROM public.audit_table_changes a
      WHERE a.organization_id = h.organization_id AND a.seq <= v_through
        AND (a.created_at >= v_cutoff OR public.audit_raw_held_v1(a, a.tableoid::regclass, clock_timestamp()) IS NOT FALSE)
      ORDER BY a.seq LIMIT 1), v_through) INTO v_through;
    CONTINUE WHEN v_through = h.table_changes_purged_through_seq;
    UPDATE public.audit_trail_heads heads SET table_changes_purged_through_seq = v_through,
      table_changes_purged_hash = a.hash FROM public.audit_table_changes a
      WHERE heads.organization_id = h.organization_id AND a.organization_id = h.organization_id AND a.seq = v_through;
    DELETE FROM public.audit_table_changes WHERE organization_id = h.organization_id AND seq <= v_through;
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    IF v_deleted IS DISTINCT FROM v_through - h.table_changes_purged_through_seq THEN
      RAISE EXCEPTION 'Raw audit purge count mismatch' USING ERRCODE = '40001';
    END IF;
    PERFORM public.audit_raw_write_seal_v1(h.organization_id);
    v_total := v_total + v_deleted;
    EXIT WHEN v_total >= p_batch;
  END LOOP;
  RETURN v_total;
END $$;
REVOKE ALL ON FUNCTION public.purge_audit_table_changes_v1(INTERVAL, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_audit_table_changes_v1(INTERVAL, INTEGER) TO service_role;

CREATE OR REPLACE FUNCTION public.purge_log_retention_v1(
  p_targets jsonb DEFAULT '[
    {"rel":"public.audit_table_changes","ts":"created_at","keep":"30 days"},
    {"rel":"cron.job_run_details","ts":"start_time","keep":"7 days"},
    {"rel":"public.request_contexts","ts":"started_at","keep":"7 days"},
    {"rel":"public.outbound_calls","ts":"completed_at","keep":"90 days"}, {"rel":"public.intake_auth_rejections","ts":"occurred_at","keep":"90 days"}, {"rel":"public.api_call_log","ts":"timestamp","keep":"90 days"}, {"rel":"public.webhook_log","ts":"timestamp","keep":"90 days"}, {"rel":"public.ops_alerts","ts":"created_at","keep":"90 days"}, {"rel":"public.provider_health_logs","ts":"created_at","keep":"90 days"}
  ]'::jsonb,
  p_batch integer DEFAULT 50000
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp
SET lock_timeout TO '5s'
AS $$
DECLARE
  t jsonb;
  target regclass;
  row_tableoid oid;
  row_ctid tid;
  deleted_count bigint;
  row_deleted bigint;
  skipped_fk_count bigint;
  target_errors jsonb;
  out jsonb := '{}'::jsonb;
BEGIN
  IF p_batch IS NULL OR p_batch < 1 THEN
    RAISE EXCEPTION 'p_batch must be >= 1';
  END IF;
  FOR t IN SELECT * FROM jsonb_array_elements(p_targets) LOOP
    deleted_count := 0;
    skipped_fk_count := 0;
    target_errors := '[]'::jsonb;
    BEGIN
      target := (t->>'rel')::regclass;
      IF target = 'public.audit_table_changes'::regclass THEN
        deleted_count := public.purge_audit_table_changes_v1((t->>'keep')::interval, p_batch);
      ELSIF pg_partition_root(target) = 'public.audit_table_changes'::regclass THEN
        RAISE EXCEPTION 'Raw retention must target the full chain' USING ERRCODE = '22023';
      ELSE
        -- Only independent logs may fall back to skipping FK-blocked rows.
        BEGIN
          EXECUTE format(
            'DELETE FROM %1$s WHERE (tableoid, ctid) IN (SELECT tableoid, ctid FROM %1$s WHERE %2$I < now() - $1::interval LIMIT $2)',
            target, t->>'ts')
          USING t->>'keep', p_batch;
          GET DIAGNOSTICS deleted_count = ROW_COUNT;
        EXCEPTION WHEN foreign_key_violation THEN
          FOR row_tableoid, row_ctid IN EXECUTE format(
            'SELECT tableoid, ctid FROM %1$s WHERE %2$I < now() - $1::interval LIMIT $2',
            target, t->>'ts')
          USING t->>'keep', p_batch LOOP
            BEGIN
              EXECUTE format('DELETE FROM %1$s WHERE tableoid = $1 AND ctid = $2', target)
              USING row_tableoid, row_ctid;
              GET DIAGNOSTICS row_deleted = ROW_COUNT;
              deleted_count := deleted_count + row_deleted;
            EXCEPTION
              WHEN foreign_key_violation THEN
                skipped_fk_count := skipped_fk_count + 1;
              WHEN OTHERS THEN
                target_errors := target_errors || jsonb_build_array(jsonb_build_object('sqlstate', SQLSTATE, 'message', SQLERRM));
                EXIT;
            END;
          END LOOP;
        END;
      END IF;
    EXCEPTION
      WHEN OTHERS THEN
        target_errors := target_errors || jsonb_build_array(jsonb_build_object('sqlstate', SQLSTATE, 'message', SQLERRM));
    END;
    out := out || jsonb_build_object(
      t->>'rel',
      jsonb_build_object('deleted', deleted_count, 'skipped_fk', skipped_fk_count, 'errors', target_errors));
  END LOOP;
  RETURN out;
END;
$$;

REVOKE ALL ON FUNCTION public.purge_log_retention_v1(JSONB, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_log_retention_v1(JSONB, INTEGER) TO service_role;

-- Bootstrap outside deploy under an exclusive lock. Sort the chain trigger after
-- a00_ingress_persistence_redaction so even bootstrap hashes the sanitized NEW record.
CREATE FUNCTION public.activate_audit_table_changes_v1() RETURNS VOID
LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog, pg_temp SET lock_timeout TO '30s' AS $$
DECLARE r RECORD;
BEGIN
  PERFORM public.audit_seal_key_v1();
  LOCK TABLE public.audit_table_changes IN ACCESS EXCLUSIVE MODE;
  IF public.audit_raw_active_v1() THEN RETURN; END IF;
  PERFORM public.audit_raw_require_custody_v1();
  CREATE TRIGGER audit_table_changes_chain_before_insert
    BEFORE INSERT OR UPDATE OF seq ON public.audit_table_changes
    FOR EACH ROW EXECUTE FUNCTION public.audit_table_change_chain_v1();
  FOR r IN SELECT organization_id, created_at, id FROM public.audit_table_changes
    ORDER BY organization_id, created_at, id
  LOOP
    UPDATE public.audit_table_changes SET seq = NULL
      WHERE organization_id = r.organization_id AND created_at = r.created_at AND id = r.id;
  END LOOP;
  CREATE TRIGGER audit_table_changes_guard BEFORE UPDATE OR DELETE ON public.audit_table_changes
    FOR EACH ROW EXECUTE FUNCTION public.audit_table_changes_guard_v1();
  DROP TRIGGER audit_raw_delete_paused ON public.audit_table_changes;
  DROP FUNCTION public.audit_raw_delete_paused_v1();
  PERFORM public.run_audit_table_changes_sealer_v1();
  PERFORM cron.schedule('audit_table_changes_seal_minutely', '* * * * *',
    'SELECT public.run_audit_table_changes_sealer_v1()');
END $$;
REVOKE ALL ON FUNCTION public.activate_audit_table_changes_v1() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public.activate_audit_table_changes_v1() IS
  'Only after verifying chain-ordered restore replay and provisioning audit_seal_signing_key, activate as owner to enable signed prefix deletion.';

CREATE FUNCTION public.ui_verify_audit_table_changes_v1(p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE v_org UUID := public.audit_reader_org_v1(p_organization_id);
BEGIN
  IF v_org IS NULL OR (public.support_session_for_user_v1(auth.uid())).id IS NOT NULL THEN
    RAISE EXCEPTION 'Organization audit access required' USING ERRCODE = '42501';
  END IF;
  IF NOT public.audit_raw_active_v1() THEN
    RAISE EXCEPTION 'Raw audit sealing has not been activated' USING ERRCODE = '55000';
  END IF;
  RETURN public.audit_raw_verify_v1(v_org);
END $$;

CREATE FUNCTION public.ui_get_audit_seal_manifest_v1(p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE v_org UUID := public.audit_reader_org_v1(p_organization_id);
BEGIN
  IF v_org IS NULL OR (public.support_session_for_user_v1(auth.uid())).id IS NOT NULL THEN
    RAISE EXCEPTION 'Organization audit access required' USING ERRCODE = '42501';
  END IF;
  RETURN (SELECT to_jsonb(m) || jsonb_build_object('signed_payload', m.head_snapshot::text)
    FROM public.audit_seal_manifests m JOIN public.audit_trail_heads h ON h.table_changes_manifest_id = m.id
    WHERE h.organization_id = v_org AND m.organization_id = v_org);
END $$;

CREATE FUNCTION api.ui_verify_audit_table_changes_v1(p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO pg_catalog, pg_temp
AS $$ SELECT public.ui_verify_audit_table_changes_v1($1) $$;
CREATE FUNCTION api.ui_get_audit_seal_manifest_v1(p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO pg_catalog, pg_temp
AS $$ SELECT public.ui_get_audit_seal_manifest_v1($1) $$;

REVOKE ALL ON FUNCTION public.ui_verify_audit_table_changes_v1(UUID) FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.ui_get_audit_seal_manifest_v1(UUID) FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION api.ui_verify_audit_table_changes_v1(UUID) FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION api.ui_get_audit_seal_manifest_v1(UUID) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.ui_verify_audit_table_changes_v1(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.ui_get_audit_seal_manifest_v1(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION api.ui_verify_audit_table_changes_v1(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION api.ui_get_audit_seal_manifest_v1(UUID) TO authenticated;

COMMIT;
