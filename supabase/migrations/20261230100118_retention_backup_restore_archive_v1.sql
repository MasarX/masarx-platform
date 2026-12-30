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
  CHECK (expires_at <= created_at + INTERVAL '30 days')
);
CREATE INDEX IF NOT EXISTS retention_backup_expiry_due_idx
  ON public.retention_backup_expiry (expires_at)
  WHERE destroyed_at IS NULL;

-- Canonical current-copy inventory. Expiry metadata is retained as an audit row,
-- while this row is removed only after the provider copy has been destroyed.
CREATE TABLE IF NOT EXISTS public.retention_backup_inventory (
  backup_id UUID PRIMARY KEY REFERENCES public.retention_backup_expiry(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (btrim(provider) <> ''),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('database_snapshot','point_in_time','object_copy','export')),
  source_id TEXT NOT NULL CHECK (btrim(source_id) <> ''),
  organization_id UUID,
  created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  UNIQUE (provider, source_kind, source_id)
);
CREATE INDEX IF NOT EXISTS retention_backup_inventory_due_idx
  ON public.retention_backup_inventory (expires_at);

CREATE TABLE IF NOT EXISTS public.retention_restore_sessions (
  restore_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  snapshot_created_at TIMESTAMPTZ NOT NULL,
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

ALTER TABLE public.retention_backup_expiry ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.retention_backup_expiry FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.retention_backup_expiry TO service_role;
CREATE POLICY retention_backup_expiry_service_policy ON public.retention_backup_expiry
  FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);

ALTER TABLE public.retention_backup_inventory ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.retention_backup_inventory FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.retention_backup_inventory TO service_role;
CREATE POLICY retention_backup_inventory_service_policy ON public.retention_backup_inventory
  FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);

ALTER TABLE public.retention_restore_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.retention_restore_sessions FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.retention_restore_sessions TO service_role;
CREATE POLICY retention_restore_sessions_service_policy ON public.retention_restore_sessions
  FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);

ALTER TABLE public.retention_restore_replays ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.retention_restore_replays FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.retention_restore_replays TO service_role;
CREATE POLICY retention_restore_replays_service_policy ON public.retention_restore_replays
  FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);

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
  IF p_created_at IS NULL OR p_expires_at IS NULL OR p_expires_at > p_created_at + INTERVAL '30 days' THEN
    RAISE EXCEPTION 'Backup expiry must be no later than 30 days after creation' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(COALESCE(p_metadata, '{}'::jsonb)) <> 'object' THEN
    RAISE EXCEPTION 'Backup metadata must be a JSON object' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.retention_backup_expiry(provider, source_kind, source_id, organization_id, created_at, expires_at, metadata)
  VALUES (p_provider, p_source_kind, p_source_id, p_organization_id, p_created_at, p_expires_at, COALESCE(p_metadata, '{}'::jsonb))
  ON CONFLICT (provider, source_kind, source_id) DO UPDATE
    SET organization_id = EXCLUDED.organization_id, created_at = EXCLUDED.created_at,
        expires_at = EXCLUDED.expires_at, metadata = EXCLUDED.metadata, destroyed_at = NULL
  RETURNING id INTO v_id;
  INSERT INTO public.retention_backup_inventory(
    backup_id, provider, source_kind, source_id, organization_id, created_at, expires_at, metadata
  )
  SELECT id, provider, source_kind, source_id, organization_id, created_at, expires_at, metadata
  FROM public.retention_backup_expiry
  WHERE id = v_id
  ON CONFLICT (backup_id) DO UPDATE SET
    provider = EXCLUDED.provider, source_kind = EXCLUDED.source_kind, source_id = EXCLUDED.source_id,
    organization_id = EXCLUDED.organization_id, created_at = EXCLUDED.created_at,
    expires_at = EXCLUDED.expires_at, metadata = EXCLUDED.metadata;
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
DECLARE v_deleted INTEGER;
  v_due INTEGER;
  v_inventory_deleted INTEGER;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50000 THEN
    RAISE EXCEPTION 'Backup expiry batch must be between 1 and 50000' USING ERRCODE = '22023';
  END IF;
  WITH due AS (
    SELECT b.id
    FROM public.retention_backup_expiry b
    WHERE b.destroyed_at IS NULL AND b.expires_at <= COALESCE(p_now, now())
      AND NOT public.retention_is_held_v1('public.retention_backup_expiry', b.id, b.organization_id)
    ORDER BY b.expires_at, b.id LIMIT p_limit FOR UPDATE SKIP LOCKED
  )
  SELECT count(*) INTO v_due FROM due;
  IF EXISTS (
    SELECT 1
    FROM public.retention_backup_expiry b
    WHERE b.destroyed_at IS NULL AND b.expires_at <= COALESCE(p_now, now())
      AND NOT public.retention_is_held_v1('public.retention_backup_expiry', b.id, b.organization_id)
      AND NOT EXISTS (SELECT 1 FROM public.retention_backup_inventory i WHERE i.backup_id = b.id)
    ORDER BY b.expires_at, b.id LIMIT p_limit
  ) THEN
    RAISE EXCEPTION 'Backup inventory is missing for an expired copy' USING ERRCODE = 'XX001';
  END IF;
  WITH due AS (
    SELECT b.id
    FROM public.retention_backup_expiry b
    WHERE b.destroyed_at IS NULL AND b.expires_at <= COALESCE(p_now, now())
      AND NOT public.retention_is_held_v1('public.retention_backup_expiry', b.id, b.organization_id)
    ORDER BY b.expires_at, b.id LIMIT p_limit FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.retention_backup_inventory i USING due
  WHERE i.backup_id = due.id;
  GET DIAGNOSTICS v_inventory_deleted = ROW_COUNT;
  IF v_inventory_deleted <> v_due THEN
    RAISE EXCEPTION 'Backup inventory deletion was incomplete: expected %, deleted %', v_due, v_inventory_deleted
      USING ERRCODE = 'XX001';
  END IF;
  WITH due AS (
    SELECT b.id
    FROM public.retention_backup_expiry b
    WHERE b.destroyed_at IS NULL AND b.expires_at <= COALESCE(p_now, now())
      AND NOT public.retention_is_held_v1('public.retention_backup_expiry', b.id, b.organization_id)
    ORDER BY b.expires_at, b.id LIMIT p_limit FOR UPDATE SKIP LOCKED
  )
  UPDATE public.retention_backup_expiry b
  SET destroyed_at = COALESCE(p_now, now())
  FROM due WHERE b.id = due.id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  IF v_deleted <> v_due OR EXISTS (
    SELECT 1 FROM public.retention_backup_inventory i
    JOIN public.retention_backup_expiry b ON b.id = i.backup_id
    WHERE b.destroyed_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Backup expiry verification failed' USING ERRCODE = 'XX001';
  END IF;
  RETURN COALESCE(v_deleted, 0);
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
  v_days INTEGER;
  v_expiry TIMESTAMPTZ;
  v_partition_schema TEXT;
  v_partition_table TEXT;
BEGIN
  FOR v_row IN
    SELECT h.id, h.table_name, h.partition_name, h.partition_end, h.executed_at,
           COALESCE(NULLIF(pc.config->>'archive_retention_days','')::integer, 30) AS archive_days
    FROM public.archiving_history h
    LEFT JOIN public.partitioning_config pc ON pc.table_name = h.table_name
    WHERE h.action = 'archive' AND h.outcome = 'success'
      AND h.partition_name ~ '^[a-z][a-z0-9_]{0,62}$'
      AND EXISTS (
        SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'archive' AND c.relname = h.partition_name AND c.relkind IN ('r', 'p')
      )
    ORDER BY h.executed_at, h.id
  LOOP
    v_days := GREATEST(v_row.archive_days, 0);
    v_expiry := COALESCE(v_row.partition_end, v_row.executed_at) + make_interval(days => v_days);
    table_name := v_row.table_name; partition_name := v_row.partition_name; dropped := FALSE;
    IF v_expiry > COALESCE(p_now, now()) THEN
      reason := 'within_archive_window'; RETURN NEXT; CONTINUE;
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.retention_legal_holds
      WHERE relation_name = 'archive.' || v_row.partition_name
        AND released_at IS NULL AND starts_at <= COALESCE(p_now, now())
        AND (ends_at IS NULL OR ends_at > COALESCE(p_now, now()))
    ) THEN
      reason := 'legal_hold'; RETURN NEXT; CONTINUE;
    END IF;
    SELECT n.nspname, c.relname INTO v_partition_schema, v_partition_table
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'archive' AND c.relname = v_row.partition_name AND c.relkind IN ('r', 'p');
    IF v_partition_schema IS NULL OR v_partition_table IS NULL THEN
      RAISE EXCEPTION 'Archive partition drop target failed catalog screening: %', v_row.partition_name
        USING ERRCODE = '22023';
    END IF;
    EXECUTE format('DROP TABLE %I.%I', v_partition_schema, v_partition_table);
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
  v_event RECORD;
  v_deleted INTEGER := 0;
  v_row_deleted INTEGER := 0;
  v_seen INTEGER := 0;
  v_relation regclass;
  v_relation_schema TEXT;
  v_relation_table TEXT;
BEGIN
  SELECT * INTO v_restore FROM public.retention_restore_sessions WHERE restore_id = p_restore_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Unknown restore session' USING ERRCODE = '22023'; END IF;
  IF NOT v_restore.isolated OR NOT v_restore.outbound_disabled THEN
    RAISE EXCEPTION 'Restore replay requires isolation and outbound jobs disabled' USING ERRCODE = '42501';
  END IF;
  FOR v_event IN
    SELECT e.* FROM public.retention_erasure_replay e
    WHERE e.erased_at > v_restore.snapshot_created_at
      AND NOT EXISTS (
        SELECT 1 FROM public.retention_restore_replays rr
        WHERE rr.restore_id = p_restore_id AND rr.erasure_id = e.id
      )
    ORDER BY e.erased_at, e.id
  LOOP
    v_seen := v_seen + 1;
    v_row_deleted := 0;
    IF v_event.relation_name !~ '^(public|archive|pg_temp)\.[a-z][a-z0-9_]{0,62}$' THEN
      RAISE EXCEPTION 'Restore replay relation failed identifier screening: %', v_event.relation_name
        USING ERRCODE = '22023';
    END IF;
    v_relation := to_regclass(v_event.relation_name);
    SELECT n.nspname, c.relname INTO v_relation_schema, v_relation_table
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.oid = v_relation
      AND (n.nspname IN ('public', 'archive') OR (v_event.relation_name LIKE 'pg_temp.%' AND n.nspname LIKE 'pg_temp_%'))
      AND c.relkind IN ('r', 'p')
      AND EXISTS (
        SELECT 1 FROM pg_attribute a
        WHERE a.attrelid = c.oid AND a.attname = 'id' AND NOT a.attisdropped
      );
    IF v_relation_schema IS NOT NULL THEN
      EXECUTE format('DELETE FROM %I.%I WHERE id = $1', v_relation_schema, v_relation_table)
        USING v_event.record_id;
      GET DIAGNOSTICS v_row_deleted = ROW_COUNT;
      v_deleted := v_deleted + COALESCE(v_row_deleted, 0);
    END IF;
    INSERT INTO public.retention_restore_replays(
      restore_id, erasure_id, relation_name, record_id, rows_deleted, replayed_at
    ) VALUES (
      p_restore_id, v_event.id, v_event.relation_name, v_event.record_id,
      COALESCE(v_row_deleted, 0), COALESCE(p_now, now())
    );
  END LOOP;
  UPDATE public.retention_restore_sessions SET replayed_at = COALESCE(p_now, now()) WHERE restore_id = p_restore_id;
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
  v_id UUID := gen_random_uuid();
  v_later_id UUID := gen_random_uuid();
  v_restore UUID;
  v_erasure UUID;
  v_later_erasure UUID;
  v_result JSONB;
  v_later_result JSONB;
BEGIN
  CREATE TEMP TABLE retention_restore_fixture (id UUID PRIMARY KEY, organization_id UUID, marker TEXT) ON COMMIT DROP;
  INSERT INTO retention_restore_fixture VALUES (v_id, gen_random_uuid(), 'synthetic-erased-tenant-row');
  v_restore := public.start_retention_restore_v1(now() - INTERVAL '1 hour');
  INSERT INTO public.retention_erasure_replay(relation_name, record_id, erased_at)
  VALUES ('pg_temp.retention_restore_fixture', v_id, now())
  ON CONFLICT (relation_name, record_id) DO UPDATE SET erased_at = EXCLUDED.erased_at, replayed_at = NULL
  RETURNING id INTO v_erasure;
  v_result := public.replay_erasure_after_restore_v1(v_restore, now());
  IF NOT EXISTS (
    SELECT 1 FROM public.retention_restore_replays rr
    WHERE rr.restore_id = v_restore AND rr.erasure_id = v_erasure
      AND rr.relation_name = 'pg_temp.retention_restore_fixture' AND rr.record_id = v_id
      AND rr.rows_deleted = 1
  ) THEN
    RAISE EXCEPTION 'Synthetic restore replay metadata was not persisted' USING ERRCODE = 'XX001';
  END IF;
  IF EXISTS (SELECT 1 FROM retention_restore_fixture WHERE id = v_id) THEN
    RAISE EXCEPTION 'Synthetic restore replay resurrected erased tenant data' USING ERRCODE = 'XX001';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.retention_erasure_replay
    WHERE id = v_erasure AND replayed_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Restore replay consumed shared erasure metadata' USING ERRCODE = 'XX001';
  END IF;
  INSERT INTO retention_restore_fixture VALUES (v_later_id, gen_random_uuid(), 'synthetic-post-replay-erasure');
  INSERT INTO public.retention_erasure_replay(relation_name, record_id, erased_at)
  VALUES ('pg_temp.retention_restore_fixture', v_later_id, now())
  RETURNING id INTO v_later_erasure;
  v_later_result := public.replay_erasure_after_restore_v1(v_restore, now());
  IF NOT EXISTS (
    SELECT 1 FROM public.retention_restore_replays rr
    WHERE rr.restore_id = v_restore AND rr.erasure_id = v_later_erasure
      AND rr.rows_deleted = 1
  ) OR EXISTS (SELECT 1 FROM retention_restore_fixture WHERE id = v_later_id) THEN
    RAISE EXCEPTION 'Post-snapshot erasure was not replayed for the isolated restore' USING ERRCODE = 'XX001';
  END IF;
  DELETE FROM public.retention_restore_replays WHERE restore_id = v_restore;
  DELETE FROM public.retention_erasure_replay
  WHERE relation_name = 'pg_temp.retention_restore_fixture' AND record_id IN (v_id, v_later_id);
  DELETE FROM public.retention_restore_sessions WHERE restore_id = v_restore;
  RETURN v_result || v_later_result || jsonb_build_object(
    'proof', 'synthetic_restore_erasure_replay',
    'durable_replay_metadata', TRUE,
    'post_snapshot_event_replayed', TRUE
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.prove_retention_restore_replay_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prove_retention_restore_replay_v1() TO service_role;

-- Archive copies inherit a bounded, explicit expiry from their partition policy.
UPDATE public.partitioning_config
SET config = jsonb_set(COALESCE(config, '{}'::jsonb), '{archive_retention_days}', '30'::jsonb, TRUE),
    updated_at = now()
WHERE partition_strategy IN ('RANGE', 'HASH+RANGE');

SELECT cron.schedule('retention_backup_expiry_daily', '41 2 * * *',
  'SELECT public.expire_backup_metadata_v1(5000, now())');
SELECT cron.schedule('retention_archive_expiry_daily', '47 2 * * *',
  'SELECT public.expire_archive_partitions_v1(now())');

COMMIT;
