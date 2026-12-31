-- OPS-01: backup expiry metadata, archive expiry, and restore erasure replay.

BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path = public, extensions, pg_temp;

CREATE TABLE IF NOT EXISTS public.retention_backup_expiry (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider TEXT NOT NULL CHECK (btrim(provider) <> ''),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('database_snapshot','point_in_time','object_copy','export')),
  source_id TEXT NOT NULL CHECK (btrim(source_id) <> ''),
  organization_id UUID,
  created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  destroyed_at TIMESTAMPTZ,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  UNIQUE (provider, source_kind, source_id),
  CHECK (expires_at BETWEEN created_at AND created_at + INTERVAL '30 days')
);
CREATE INDEX IF NOT EXISTS retention_backup_expiry_due_idx
  ON public.retention_backup_expiry (expires_at)
  WHERE destroyed_at IS NULL;

-- Canonical current-copy inventory. Expiry metadata is retained as an audit row,
-- while this row is removed only after the provider copy has been destroyed.
CREATE TABLE IF NOT EXISTS public.retention_backup_inventory (
  backup_id UUID PRIMARY KEY REFERENCES public.retention_backup_expiry(id) ON DELETE RESTRICT,
  -- Set only by the service after checking the provider and its restore points.
  verified_absent_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS public.retention_restore_sessions (
  restore_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  snapshot_created_at TIMESTAMPTZ NOT NULL,
  synthetic_only BOOLEAN NOT NULL DEFAULT FALSE,
  isolated BOOLEAN NOT NULL DEFAULT TRUE,
  outbound_disabled BOOLEAN NOT NULL DEFAULT TRUE,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  replayed_at TIMESTAMPTZ,
  CHECK (isolated AND outbound_disabled)
);
CREATE TABLE IF NOT EXISTS public.retention_restore_replays (
  restore_id UUID NOT NULL REFERENCES public.retention_restore_sessions(restore_id) ON DELETE CASCADE,
  erasure_id UUID NOT NULL REFERENCES public.retention_erasure_replay(id) ON DELETE RESTRICT,
  relation_name TEXT NOT NULL,
  record_id UUID NOT NULL,
  rows_deleted INTEGER NOT NULL CHECK (rows_deleted >= 0),
  replayed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (restore_id, erasure_id)
);
CREATE INDEX IF NOT EXISTS retention_restore_replays_record_idx
  ON public.retention_restore_replays (relation_name, record_id, replayed_at);

SELECT public.enforce_service_only_rls_v1('public.retention_backup_expiry'::regclass);
SELECT public.enforce_service_only_rls_v1('public.retention_backup_inventory'::regclass);
SELECT public.enforce_service_only_rls_v1('public.retention_restore_sessions'::regclass);
SELECT public.enforce_service_only_rls_v1('public.retention_restore_replays'::regclass);

CREATE OR REPLACE FUNCTION public.register_backup_expiry_v1(
  p_provider TEXT,
  p_source_kind TEXT,
  p_source_id TEXT,
  p_created_at TIMESTAMPTZ,
  p_expires_at TIMESTAMPTZ,
  p_organization_id UUID DEFAULT NULL,
  p_metadata JSONB DEFAULT '{}'::jsonb
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
DECLARE v_id UUID;
BEGIN
  IF p_created_at IS NULL OR p_expires_at IS NULL OR p_expires_at < p_created_at
     OR p_expires_at > p_created_at + INTERVAL '30 days' THEN
    RAISE EXCEPTION 'Backup expiry must be no later than 30 days after creation' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(COALESCE(p_metadata, '{}'::jsonb)) <> 'object' THEN
    RAISE EXCEPTION 'Backup metadata must be a JSON object' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.retention_backup_expiry(provider, source_kind, source_id, organization_id, created_at, expires_at, metadata)
  VALUES (p_provider, p_source_kind, p_source_id, p_organization_id, p_created_at, p_expires_at, COALESCE(p_metadata, '{}'::jsonb))
  ON CONFLICT (provider, source_kind, source_id) DO UPDATE SET metadata = EXCLUDED.metadata
  WHERE retention_backup_expiry.organization_id IS NOT DISTINCT FROM EXCLUDED.organization_id
    AND retention_backup_expiry.created_at = EXCLUDED.created_at
    AND retention_backup_expiry.expires_at = EXCLUDED.expires_at
    AND retention_backup_expiry.destroyed_at IS NULL
  RETURNING id INTO v_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Backup identity conflicts with prior registration' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.retention_backup_inventory(backup_id) VALUES (v_id) ON CONFLICT DO NOTHING;
  RETURN v_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.expire_backup_metadata_v1(
  p_limit INTEGER DEFAULT 1000,
  p_now TIMESTAMPTZ DEFAULT now()
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_now TIMESTAMPTZ := coalesce(p_now, now());
  v_due UUID[];
  v_deleted INTEGER;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50000 THEN
    RAISE EXCEPTION 'Backup expiry batch must be between 1 and 50000' USING ERRCODE = '22023';
  END IF;
  v_due := ARRAY(
    SELECT b.id FROM public.retention_backup_expiry b
    WHERE b.destroyed_at IS NULL AND b.expires_at <= v_now
      AND NOT public.retention_is_held_v1('public.retention_backup_expiry', b.id, b.organization_id, v_now)
    ORDER BY b.expires_at, b.id LIMIT p_limit FOR UPDATE SKIP LOCKED
  );
  WITH removed AS (
    DELETE FROM public.retention_backup_inventory i USING public.retention_backup_expiry b
    WHERE i.backup_id = b.id AND b.id = ANY(v_due)
      AND i.verified_absent_at BETWEEN b.expires_at AND v_now
    RETURNING i.backup_id, i.verified_absent_at
  )
  UPDATE public.retention_backup_expiry b SET destroyed_at = r.verified_absent_at
    FROM removed r WHERE b.id = r.backup_id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  IF v_deleted <> cardinality(v_due) OR EXISTS (
    SELECT 1 FROM public.retention_backup_inventory WHERE backup_id = ANY(v_due)
  ) THEN
    RAISE EXCEPTION 'Backup inventory is missing or removal is unverified' USING ERRCODE = 'XX001';
  END IF;
  RETURN v_deleted;
END;
$function$;

REVOKE ALL ON FUNCTION public.register_backup_expiry_v1(TEXT,TEXT,TEXT,TIMESTAMPTZ,TIMESTAMPTZ,UUID,JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.register_backup_expiry_v1(TEXT,TEXT,TEXT,TIMESTAMPTZ,TIMESTAMPTZ,UUID,JSONB) TO service_role;
REVOKE ALL ON FUNCTION public.expire_backup_metadata_v1(INTEGER,TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.expire_backup_metadata_v1(INTEGER,TIMESTAMPTZ) TO service_role;

CREATE OR REPLACE FUNCTION public.expire_archive_partitions_v1(
  p_now TIMESTAMPTZ DEFAULT now()
)
RETURNS TABLE (table_name TEXT, partition_name TEXT, dropped BOOLEAN, reason TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_row RECORD;
  v_now TIMESTAMPTZ := coalesce(p_now, now());
  v_partition_table TEXT;
BEGIN
  FOR v_row IN
    SELECT h.*, (pc.config->>'archive_retention_days')::integer AS archive_days
    FROM public.archiving_history h
    JOIN public.partitioning_config pc ON pc.table_name = h.table_name
    WHERE h.action = 'archive' AND h.outcome = 'success' AND pc.config ? 'archive_retention_days'
      AND NOT EXISTS (
        SELECT 1 FROM public.archiving_history d
        WHERE d.partition_name = h.partition_name AND d.table_name = h.table_name
          AND d.action = 'delete' AND d.outcome = 'success' AND d.executed_at >= h.executed_at
      )
    ORDER BY h.executed_at, h.id
    FOR UPDATE OF h SKIP LOCKED
  LOOP
    table_name := v_row.table_name;
    partition_name := v_row.partition_name;
    dropped := FALSE;
    IF v_row.archive_days IS NULL OR v_row.archive_days < 0 THEN
      RAISE EXCEPTION 'Invalid archive retention for %', table_name USING ERRCODE = '22023';
    END IF;
    IF greatest(v_row.executed_at, v_row.partition_end) + make_interval(days => v_row.archive_days) > v_now THEN
      reason := 'within_archive_window'; RETURN NEXT; CONTINUE;
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.retention_legal_holds
      WHERE relation_name IN ('archive.' || v_row.partition_name, 'public.' || v_row.table_name)
        AND released_at IS NULL AND starts_at <= v_now
        AND (ends_at IS NULL OR ends_at > v_now)
    ) THEN
      reason := 'legal_hold'; RETURN NEXT; CONTINUE;
    END IF;
    SELECT c.relname INTO v_partition_table
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'archive' AND c.relname = v_row.partition_name AND c.relkind = 'r'
      AND NOT c.relispartition AND c.relname ~ '^[a-z][a-z0-9_]{0,62}$';
    IF v_partition_table IS NULL THEN
      RAISE EXCEPTION 'Archive partition drop target failed catalog screening: %', v_row.partition_name
        USING ERRCODE = '22023';
    END IF;
    EXECUTE format('DROP TABLE %I.%I', 'archive', v_partition_table);
    INSERT INTO public.archiving_history(table_name, partition_name, action, outcome, executed_at)
    VALUES (v_row.table_name, v_partition_table, 'delete', 'success', v_now);
    dropped := TRUE; reason := 'expired';
    RETURN NEXT;
  END LOOP;
END;
$function$;

REVOKE ALL ON FUNCTION public.expire_archive_partitions_v1(TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.expire_archive_partitions_v1(TIMESTAMPTZ) TO service_role;

CREATE OR REPLACE FUNCTION public.start_retention_restore_v1(p_snapshot_created_at TIMESTAMPTZ)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
DECLARE v_id UUID;
BEGIN
  IF p_snapshot_created_at IS NULL OR p_snapshot_created_at > now() THEN
    RAISE EXCEPTION 'Restore snapshot timestamp must be in the past' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.retention_restore_sessions(snapshot_created_at, isolated, outbound_disabled)
  VALUES (p_snapshot_created_at, TRUE, TRUE) RETURNING restore_id INTO v_id;
  RETURN v_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.replay_erasure_after_restore_v1(
  p_restore_id UUID,
  p_now TIMESTAMPTZ DEFAULT now()
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_restore RECORD;
  v_target RECORD;
  v_schema TEXT;
  v_table TEXT;
  v_root TEXT;
  v_remaining BOOLEAN;
  v_now TIMESTAMPTZ := coalesce(p_now, now());
  v_deleted BIGINT;
  v_seen BIGINT;
BEGIN
  SELECT * INTO v_restore FROM public.retention_restore_sessions WHERE restore_id = p_restore_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Unknown restore session' USING ERRCODE = '22023'; END IF;
  IF NOT v_restore.isolated OR NOT v_restore.outbound_disabled THEN
    RAISE EXCEPTION 'Restore replay requires isolation and outbound jobs disabled' USING ERRCODE = '42501';
  END IF;
  FOR v_target IN
    SELECT e.relation_name, array_agg(e.id) AS events FROM public.retention_erasure_replay e
    WHERE e.erased_at > v_restore.snapshot_created_at
      AND v_restore.synthetic_only = (e.relation_name = 'pg_temp.retention_restore_fixture')
      AND NOT EXISTS (
        SELECT 1 FROM public.retention_restore_replays rr
        WHERE rr.restore_id = p_restore_id AND rr.erasure_id = e.id
      )
    GROUP BY e.relation_name
  LOOP
    SELECT n.nspname, c.relname, 'public.' || root.relname INTO v_schema, v_table, v_root
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_class root ON root.oid = coalesce(pg_partition_root(c.oid), c.oid)
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'id' AND a.atttypid = 'uuid'::regtype
    WHERE c.oid = to_regclass(v_target.relation_name) AND c.relkind = 'r'
      AND ((v_restore.synthetic_only AND n.oid = pg_my_temp_schema())
        OR (n.nspname = 'public' AND EXISTS (
          SELECT 1 FROM public.retention_policy_rules WHERE relation_name = 'public.' || root.relname
            AND root.relnamespace = 'public'::regnamespace AND NOT config @> '{"catalog_only":true}'
        )));
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Unknown restore target: %', v_target.relation_name USING ERRCODE = '22023';
    END IF;
    EXECUTE format($sql$
      WITH events AS MATERIALIZED (
        SELECT * FROM public.retention_erasure_replay WHERE id = ANY($1)
      ), erased AS (
        DELETE FROM %1$I.%2$I t USING events e
        WHERE t.id = e.record_id AND (to_jsonb(t)->>'organization_id')::uuid IS NOT DISTINCT FROM e.organization_id
          AND NOT public.retention_is_held_v1(e.relation_name, t.id, e.organization_id, $3)
          AND NOT public.retention_is_held_v1($4, t.id, e.organization_id, $3)
          AND NOT public.retention_is_shared_v1(e.relation_name::regclass, t.id)
        RETURNING e.id
      )
      INSERT INTO public.retention_restore_replays(restore_id, erasure_id, relation_name, record_id, rows_deleted, replayed_at)
      SELECT $2, e.id, e.relation_name, e.record_id, count(d.id), $3
      FROM events e LEFT JOIN erased d USING (id) GROUP BY e.id, e.relation_name, e.record_id
    $sql$, v_schema, v_table) USING v_target.events, p_restore_id, v_now, v_root;
    EXECUTE format($sql$
      SELECT EXISTS (
        SELECT 1 FROM %I.%I t JOIN public.retention_erasure_replay e ON t.id = e.record_id
        WHERE e.id = ANY($1) AND (to_jsonb(t)->>'organization_id')::uuid IS NOT DISTINCT FROM e.organization_id
      )
    $sql$, v_schema, v_table) INTO v_remaining USING v_target.events;
    IF v_remaining THEN
      RAISE EXCEPTION 'Erasure replay incomplete for %', v_target.relation_name USING ERRCODE = 'XX001';
    END IF;
  END LOOP;
  SELECT count(*), coalesce(sum(rows_deleted), 0) INTO v_seen, v_deleted
  FROM public.retention_restore_replays WHERE restore_id = p_restore_id;
  UPDATE public.retention_restore_sessions SET replayed_at = v_now WHERE restore_id = p_restore_id;
  RETURN jsonb_build_object('restore_id', p_restore_id, 'events_seen', v_seen, 'rows_deleted', v_deleted, 'status', 'verified');
END;
$function$;

REVOKE ALL ON FUNCTION public.start_retention_restore_v1(TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.start_retention_restore_v1(TIMESTAMPTZ) TO service_role;
REVOKE ALL ON FUNCTION public.replay_erasure_after_restore_v1(UUID,TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.replay_erasure_after_restore_v1(UUID,TIMESTAMPTZ) TO service_role;

CREATE OR REPLACE FUNCTION public.prove_retention_restore_replay_v1()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_id UUID;
  v_tenant UUID := gen_random_uuid();
  v_restore UUID;
  v_result JSONB;
BEGIN
  CREATE TEMP TABLE retention_restore_fixture (id UUID, organization_id UUID) ON COMMIT DROP;
  INSERT INTO public.retention_restore_sessions(snapshot_created_at, synthetic_only)
  VALUES (now() - INTERVAL '1 hour', TRUE) RETURNING restore_id INTO v_restore;
  -- Restore two tenant rows before replay. The second erasure arrives after the first pass.
  INSERT INTO pg_temp.retention_restore_fixture SELECT gen_random_uuid(), v_tenant FROM generate_series(1, 2);
  FOR v_id IN SELECT id FROM pg_temp.retention_restore_fixture LOOP
    INSERT INTO public.retention_erasure_replay(relation_name, record_id, organization_id)
    VALUES ('pg_temp.retention_restore_fixture', v_id, v_tenant);
    v_result := public.replay_erasure_after_restore_v1(v_restore);
    IF NOT EXISTS (
      SELECT 1 FROM public.retention_restore_replays rr JOIN public.retention_erasure_replay e ON e.id = rr.erasure_id
      WHERE rr.restore_id = v_restore AND rr.record_id = v_id AND rr.rows_deleted = 1 AND e.organization_id = v_tenant
    ) OR EXISTS (SELECT 1 FROM pg_temp.retention_restore_fixture WHERE id = v_id) THEN
      RAISE EXCEPTION 'Synthetic restore replay failed verification' USING ERRCODE = 'XX001';
    END IF;
  END LOOP;
  IF (v_result->>'rows_deleted')::integer <> 2 OR public.replay_erasure_after_restore_v1(v_restore) <> v_result THEN
    RAISE EXCEPTION 'Restore replay counts are not durable' USING ERRCODE = 'XX001';
  END IF;
  DELETE FROM public.retention_restore_sessions WHERE restore_id = v_restore;
  DELETE FROM public.retention_erasure_replay
    WHERE relation_name = 'pg_temp.retention_restore_fixture' AND organization_id = v_tenant;
  DROP TABLE pg_temp.retention_restore_fixture;
  RETURN v_result || jsonb_build_object('proof', 'synthetic_restore_erasure_replay',
    'durable_replay_metadata', TRUE, 'post_snapshot_event_replayed', TRUE);
END;
$function$;

REVOKE ALL ON FUNCTION public.prove_retention_restore_replay_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prove_retention_restore_replay_v1() TO service_role;

SELECT cron.schedule('retention_backup_expiry_daily', '41 2 * * *',
  'SELECT public.expire_backup_metadata_v1(5000, now())');
SELECT cron.schedule('retention_archive_expiry_daily', '47 2 * * *',
  'SELECT public.expire_archive_partitions_v1(now())');

COMMIT;
