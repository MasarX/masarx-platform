-- OPS-01. Only the database custodian can import provider and restore evidence.
-- No scheduled destruction, remote calls, or credentials in the database.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, public, pg_temp;

-- A timestamp assigned before COMMIT cannot establish snapshot visibility.
-- Do not backfill old events with the migration transaction's identity.
ALTER TABLE public.retention_erasure_replay ADD COLUMN origin_xid xid8;
ALTER TABLE public.retention_erasure_replay ALTER COLUMN origin_xid SET DEFAULT pg_current_xact_id();

CREATE TABLE public.retention_backup_expiry (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL CHECK (btrim(provider) <> ''),
  source_kind text NOT NULL CHECK (source_kind IN ('database_snapshot','point_in_time','object_copy','export')),
  source_id text NOT NULL CHECK (btrim(source_id) <> ''),
  organization_id uuid,
  created_at timestamptz NOT NULL CHECK (isfinite(created_at)),
  expires_at timestamptz NOT NULL CHECK (expires_at BETWEEN created_at AND created_at + interval '720 hours'),
  visibility pg_snapshot,
  inventory_ref text NOT NULL CHECK (btrim(inventory_ref) <> ''),
  registered_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  destroyed_at timestamptz,
  absence_ref text UNIQUE,
  restore_points_ref text UNIQUE,
  UNIQUE (provider, source_kind, source_id),
  CHECK (created_at <= registered_at),
  CHECK (num_nonnulls(destroyed_at, absence_ref, restore_points_ref) IN (0,3))
);
CREATE TABLE public.retention_backup_inventory (
  backup_id uuid PRIMARY KEY REFERENCES public.retention_backup_expiry
);

CREATE TABLE public.retention_restore_sessions (
  restore_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  backup_id uuid NOT NULL REFERENCES public.retention_backup_expiry,
  isolation_ref text NOT NULL UNIQUE CHECK (btrim(isolation_ref) <> ''),
  outbound_disabled_ref text NOT NULL UNIQUE CHECK (btrim(outbound_disabled_ref) <> ''),
  started_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
CREATE TABLE public.retention_restore_replays (
  restore_id uuid NOT NULL REFERENCES public.retention_restore_sessions,
  erasure_id uuid NOT NULL REFERENCES public.retention_erasure_replay,
  rows_deleted bigint NOT NULL CHECK (rows_deleted >= 0),
  replayed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  manifest bytea NOT NULL,
  PRIMARY KEY (restore_id, erasure_id)
);

-- archiving_history is service-writable. Preserve a separate, owner-only binding
-- at the point where archive_old_partitions has moved the physical table.
CREATE TABLE public.retention_archive_copies (
  history_id uuid PRIMARY KEY,
  root_name text NOT NULL,
  leaf_name text NOT NULL,
  root_oid oid NOT NULL,
  leaf_oid oid NOT NULL,
  partition_end timestamptz NOT NULL CHECK (isfinite(partition_end)),
  archived_at timestamptz NOT NULL,
  expiry_rule text,
  approval jsonb,
  dropped_at timestamptz
);
CREATE UNIQUE INDEX retention_archive_current_leaf
  ON public.retention_archive_copies(leaf_name) WHERE dropped_at IS NULL;

SELECT public.enforce_service_only_rls_v1('public.retention_backup_expiry');
SELECT public.enforce_service_only_rls_v1('public.retention_backup_inventory');
SELECT public.enforce_service_only_rls_v1('public.retention_restore_sessions');
SELECT public.enforce_service_only_rls_v1('public.retention_restore_replays');
SELECT public.enforce_service_only_rls_v1('public.retention_archive_copies');
REVOKE ALL ON TABLE public.retention_backup_expiry, public.retention_backup_inventory,
  public.retention_restore_sessions, public.retention_restore_replays,
  public.retention_archive_copies FROM service_role;

CREATE FUNCTION public.register_backup_expiry_v1(
  p_provider text, p_kind text, p_source text, p_created timestamptz,
  p_expires timestamptz, p_inventory_ref text, p_org uuid DEFAULT NULL, p_visibility pg_snapshot DEFAULT NULL
) RETURNS uuid LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_id uuid;
BEGIN
  INSERT INTO public.retention_backup_expiry
    (provider, source_kind, source_id, created_at, expires_at, inventory_ref, organization_id, visibility)
  VALUES (p_provider, p_kind, p_source, p_created, p_expires, p_inventory_ref, p_org, p_visibility)
  ON CONFLICT (provider, source_kind, source_id) DO NOTHING RETURNING id INTO v_id;
  IF FOUND THEN
    INSERT INTO public.retention_backup_inventory VALUES (v_id);
  ELSE
    SELECT b.id INTO v_id FROM public.retention_backup_expiry b
    JOIN public.retention_backup_inventory i ON i.backup_id = b.id
    WHERE (b.provider, b.source_kind, b.source_id) = (p_provider, p_kind, p_source)
      AND (b.created_at, b.expires_at, b.inventory_ref) = (p_created, p_expires, p_inventory_ref)
      AND b.visibility::text IS NOT DISTINCT FROM p_visibility::text
      AND b.organization_id IS NOT DISTINCT FROM p_org AND b.destroyed_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Conflicting or incomplete provider inventory' USING ERRCODE = '22023';
    END IF;
  END IF;
  RETURN v_id;
END;
$$;

-- One exact provider copy per receipt. The observed time is never a caller's
-- substitute for the server clock when checking expiry or current holds.
CREATE FUNCTION public.expire_backup_metadata_v1(
  p_backup uuid, p_observed timestamptz, p_absence_ref text, p_restore_points_ref text
) RETURNS integer LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE b public.retention_backup_expiry;
BEGIN
  LOCK TABLE public.retention_legal_holds IN SHARE MODE;
  SELECT * INTO b FROM public.retention_backup_expiry WHERE id = p_backup FOR UPDATE;
  IF NOT FOUND OR p_observed IS NULL OR p_observed NOT BETWEEN b.expires_at AND statement_timestamp()
     OR nullif(btrim(p_absence_ref),'') IS NULL OR nullif(btrim(p_restore_points_ref),'') IS NULL
     OR p_absence_ref = p_restore_points_ref OR b.inventory_ref IN (p_absence_ref, p_restore_points_ref) THEN
    RAISE EXCEPTION 'Missing or invalid provider absence evidence' USING ERRCODE = '22023';
  END IF;
  IF b.destroyed_at IS NOT NULL THEN
    IF (b.destroyed_at, b.absence_ref, b.restore_points_ref) = (p_observed, p_absence_ref, p_restore_points_ref)
       AND NOT EXISTS (SELECT FROM public.retention_backup_inventory WHERE backup_id = b.id) THEN
      RETURN 0;
    END IF;
    RAISE EXCEPTION 'Conflicting destruction receipt' USING ERRCODE = '22023';
  END IF;
  IF public.retention_is_held_v1('public.retention_backup_expiry', b.id, b.organization_id, statement_timestamp())
     OR public.retention_is_held_v1('public.retention_backup_expiry', b.id, b.organization_id, p_observed) THEN
    RAISE EXCEPTION 'Held backup requires investigation' USING ERRCODE = '55000';
  END IF;
  DELETE FROM public.retention_backup_inventory WHERE backup_id = b.id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing provider inventory' USING ERRCODE = 'XX001'; END IF;
  UPDATE public.retention_backup_expiry SET destroyed_at = p_observed,
    absence_ref = p_absence_ref, restore_points_ref = p_restore_points_ref WHERE id = b.id;
  RETURN 1;
END;
$$;

CREATE FUNCTION public.capture_retention_archive_v1() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF current_setting('role') IN ('none', current_user) AND current_user = pg_get_userbyid((SELECT relowner FROM pg_class
       WHERE oid = 'public.retention_archive_copies'::regclass))
     AND NEW.policy = 'archive' AND isfinite(NEW.partition_end) AND NEW.partition_end <= NEW.executed_at
     AND NEW.executed_at <= statement_timestamp()
     AND NEW.table_name ~ '^[a-z][a-z0-9_]{0,62}$' AND NEW.partition_name ~ '^[a-z][a-z0-9_]{0,62}$' THEN
    INSERT INTO public.retention_archive_copies
      (history_id, root_name, leaf_name, root_oid, leaf_oid, partition_end, archived_at)
    SELECT NEW.id, NEW.table_name, NEW.partition_name, r.oid, l.oid, NEW.partition_end, NEW.executed_at
    FROM pg_class r, pg_class l
    WHERE r.oid = to_regclass('public.' || NEW.table_name) AND r.relkind = 'p'
      AND l.oid = to_regclass('archive.' || NEW.partition_name) AND l.relkind = 'r'
      AND NOT l.relispartition AND l.relowner = r.relowner
      AND NOT EXISTS (SELECT FROM public.retention_archive_copies a
        WHERE a.leaf_name = NEW.partition_name AND a.dropped_at IS NULL);
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER capture_retention_archive AFTER INSERT ON public.archiving_history
  FOR EACH ROW WHEN (NEW.action = 'archive' AND NEW.outcome = 'success')
  EXECUTE FUNCTION public.capture_retention_archive_v1();

-- Only an approved time-based policy can expire a copy. Drain bounded batches
-- into the same durable ledger as the live worker before dropping an empty leaf.
CREATE FUNCTION public.expire_archive_partitions_v1(
  p_history uuid, p_rule text, p_limit integer DEFAULT 1000
) RETURNS text LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
SET timezone = 'UTC'
SET lock_timeout = '5s'
AS $$
DECLARE
  a public.retention_archive_copies;
  r public.retention_policy_rules;
  v_approval jsonb;
  v_remaining boolean;
  v_count integer;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Archive expiry requires fresh custody reads' USING ERRCODE = '25000';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50000 THEN
    RAISE EXCEPTION 'Invalid archive batch' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO a FROM public.retention_archive_copies WHERE history_id = p_history FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing archive provenance' USING ERRCODE = '22023'; END IF;
  IF a.dropped_at IS NOT NULL THEN RETURN 'already_expired'; END IF;
  SELECT * INTO r FROM public.retention_policy_rules
    WHERE rule_key = p_rule AND relation_name = 'public.' || a.root_name AND enabled
      AND state_column IS NULL FOR SHARE;
  IF FOUND THEN
    PERFORM public.assert_retention_batch_target_v1(r.rule_key, r.relation_name, r.config);
    PERFORM public.assert_retention_batch_target_v1(r.rule_key, 'public.' || a.leaf_name, r.config);
  END IF;
  v_approval := r.config->'archive_approval';
  IF NOT coalesce(jsonb_typeof(v_approval->'reference') = 'string' AND btrim(v_approval->>'reference') <> ''
      AND v_approval->'days' = to_jsonb(r.retention_days)
      AND v_approval->>'column' = r.timestamp_column AND r.retention_days > 0, false)
     OR (a.approval IS NOT NULL AND (a.expiry_rule, a.approval) IS DISTINCT FROM (p_rule, v_approval)) THEN
    RAISE EXCEPTION 'Missing or stale archive approval' USING ERRCODE = '22023';
  END IF;
  IF a.partition_end + make_interval(days => r.retention_days) > statement_timestamp() THEN
    RETURN 'within_archive_window';
  END IF;
  LOCK TABLE public.retention_legal_holds IN SHARE MODE;
  EXECUTE format('LOCK TABLE ONLY archive.%I IN ACCESS EXCLUSIVE MODE', a.leaf_name);
  IF to_regclass(r.relation_name) IS DISTINCT FROM a.root_oid::regclass
     OR to_regclass('archive.' || a.leaf_name) IS DISTINCT FROM a.leaf_oid::regclass
     OR to_regclass('public.' || a.leaf_name) IS NOT NULL
     OR EXISTS (SELECT FROM pg_inherits WHERE inhrelid = a.leaf_oid OR inhparent = a.leaf_oid)
     OR EXISTS (SELECT FROM pg_trigger WHERE tgrelid = a.leaf_oid AND NOT tgisinternal)
     OR EXISTS (SELECT FROM pg_constraint WHERE contype = 'f' AND confrelid IN (a.root_oid,a.leaf_oid))
     OR NOT EXISTS (SELECT FROM public.archiving_history h
       WHERE h.id = a.history_id AND h.table_name = a.root_name AND h.partition_name = a.leaf_name
         AND h.action = 'archive' AND h.outcome = 'success' AND h.policy = 'archive'
         AND h.partition_end = a.partition_end AND h.executed_at = a.archived_at) THEN
    RAISE EXCEPTION 'Archive identity or dependency check failed' USING ERRCODE = '55000';
  END IF;
  -- Check holds at statement start and once more after both locks, without advancing the cutoff.
  EXECUTE format($q$
    WITH candidates AS MATERIALIZED (
      SELECT t.ctid, t.id FROM ONLY archive.%1$I t
      WHERE t.%2$I < $1 AND NOT public.retention_is_shared_v1($2, t.id)
        AND NOT EXISTS (SELECT FROM unnest(ARRAY[$4, $5, $6]) h(rel)
          WHERE public.retention_is_held_v1(h.rel, t.id, (to_jsonb(t)->>'organization_id')::uuid, $7))
      ORDER BY t.%2$I, t.id LIMIT $3
    ), erased AS (
      DELETE FROM ONLY archive.%1$I t USING candidates c WHERE t.ctid = c.ctid
      RETURNING t.id, (to_jsonb(t)->>'organization_id')::uuid AS org,
                public.retention_record_key_v1($2, to_jsonb(t)) AS record_key
    )
    INSERT INTO public.retention_erasure_replay
      (root_relation_name, relation_name, record_id, organization_id, record_key)
    SELECT $4, $5, id, org, record_key FROM erased
  $q$, a.leaf_name, r.timestamp_column)
  USING a.partition_end, a.root_oid::regclass, p_limit, r.relation_name,
        'archive.' || a.leaf_name, 'public.' || a.leaf_name, clock_timestamp();
  GET DIAGNOSTICS v_count = ROW_COUNT;
  UPDATE public.retention_archive_copies SET expiry_rule = p_rule, approval = v_approval WHERE history_id = p_history;
  EXECUTE format('SELECT EXISTS (SELECT FROM ONLY archive.%I)', a.leaf_name) INTO v_remaining;
  IF v_remaining THEN RETURN CASE WHEN v_count = 0 THEN 'blocked' ELSE 'pending' END; END IF;
  EXECUTE format('DROP TABLE archive.%I RESTRICT', a.leaf_name);
  UPDATE public.retention_archive_copies SET dropped_at = statement_timestamp() WHERE history_id = p_history;
  INSERT INTO public.archiving_history(table_name, partition_name, action, outcome, policy, partition_end)
  VALUES (a.root_name, a.leaf_name, 'delete', 'success', 'archive', a.partition_end);
  RETURN 'expired';
END;
$$;

CREATE FUNCTION public.start_retention_restore_v1(
  p_backup uuid, p_isolation_ref text, p_outbound_disabled_ref text
) RETURNS uuid LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_id uuid;
BEGIN
  PERFORM FROM public.retention_backup_expiry b JOIN public.retention_backup_inventory i ON i.backup_id = b.id
    WHERE b.id = p_backup AND b.source_kind IN ('database_snapshot','point_in_time')
      AND b.visibility IS NOT NULL AND b.organization_id IS NULL AND b.destroyed_at IS NULL AND b.expires_at > statement_timestamp()
      AND p_isolation_ref <> p_outbound_disabled_ref FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Invalid restore source or isolation evidence' USING ERRCODE = '22023'; END IF;
  INSERT INTO public.retention_restore_sessions(backup_id, isolation_ref, outbound_disabled_ref)
    VALUES (p_backup, p_isolation_ref, p_outbound_disabled_ref) RETURNING restore_id INTO v_id;
  RETURN v_id;
END;
$$;

-- Compute on the authoritative source, using the consistent backup's own
-- pg_current_snapshot(). Include in-flight and later top-level transactions.
CREATE FUNCTION public.retention_replay_manifest_v1(p_snapshot pg_snapshot, p_limit integer DEFAULT 50000)
RETURNS bytea LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, pg_temp
SET timezone = 'UTC'
AS $$
DECLARE v_digest bytea;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50000 OR p_snapshot IS NULL
     OR EXISTS (SELECT FROM public.retention_erasure_replay WHERE origin_xid IS NULL) THEN
    RAISE EXCEPTION 'Invalid replay bounds or missing transaction provenance' USING ERRCODE = '22023';
  END IF;
  SELECT sha256(convert_to(jsonb_build_array(p_snapshot::text,
    (SELECT jsonb_agg(to_jsonb(h) ORDER BY h.id) FROM public.retention_legal_holds h),
    (SELECT jsonb_agg(to_jsonb(r) - 'updated_at' ORDER BY r.rule_key) FROM public.retention_policy_rules r),
    jsonb_agg(to_jsonb(events) ORDER BY events.erased_at, events.id))::text, 'UTF8'))
  INTO v_digest FROM (
    SELECT e.* FROM public.retention_erasure_replay e
    WHERE NOT pg_visible_in_snapshot(e.origin_xid, p_snapshot) LIMIT p_limit + 1
  ) events HAVING count(*) BETWEEN 1 AND p_limit AND max(events.erased_at) <= statement_timestamp();
  IF v_digest IS NULL THEN
    RAISE EXCEPTION 'Missing, future or oversized erasure ledger' USING ERRCODE = '22023';
  END IF;
  RETURN v_digest;
END;
$$;

-- One locked, bounded proof. Never turn a partial pass or an old receipt into
-- a verified result. Re-check all targets after every deletion trigger has run.
CREATE FUNCTION public.replay_erasure_after_restore_v1(
  p_restore_id uuid, p_manifest bytea, p_limit integer DEFAULT 50000
) RETURNS jsonb LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
SET timezone = 'UTC'
SET lock_timeout = '5s'
AS $$
DECLARE
  v_snapshot pg_snapshot;
  v_group record;
  v_schema text;
  v_root regclass;
  v_leaf regclass;
  v_scan regclass;
  v_eligible uuid[];
  v_rule public.retention_policy_rules;
  v_invalid boolean;
  v_seen integer := 0;
  v_deleted bigint;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Replay requires fresh custody reads' USING ERRCODE = '25000';
  END IF;
  SELECT b.visibility INTO v_snapshot
  FROM public.retention_restore_sessions s
  JOIN public.retention_backup_expiry b ON b.id = s.backup_id
  JOIN public.retention_backup_inventory i ON i.backup_id = b.id
  WHERE s.restore_id = p_restore_id AND b.destroyed_at IS NULL AND b.expires_at > statement_timestamp()
  FOR UPDATE OF s FOR SHARE OF b, i;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing active restore source' USING ERRCODE = '22023'; END IF;
  LOCK TABLE public.retention_erasure_replay, public.retention_legal_holds,
    public.retention_policy_rules, public.retention_archive_copies, public.archiving_history IN SHARE MODE;
  IF p_manifest IS DISTINCT FROM public.retention_replay_manifest_v1(v_snapshot, p_limit) THEN
    RAISE EXCEPTION 'Erasure ledger or protections do not match external manifest' USING ERRCODE = 'XX001';
  END IF;
  IF EXISTS (
    SELECT FROM public.retention_erasure_replay e WHERE NOT pg_visible_in_snapshot(e.origin_xid, v_snapshot)
    GROUP BY e.root_relation_name, e.organization_id, e.record_key
    HAVING count(DISTINCT split_part(e.relation_name,'.',2)) > 1
  ) THEN RAISE EXCEPTION 'Ambiguous erasure placement' USING ERRCODE = '22023'; END IF;
  FOR v_group IN
    SELECT e.root_relation_name AS root_name, split_part(e.relation_name,'.',2) AS leaf_name,
           bool_and(e.relation_name ~ '^(public|archive)\.[a-z][a-z0-9_]{0,62}$') AS qualified,
           array_agg(e.id) AS ids
    FROM public.retention_erasure_replay e WHERE NOT pg_visible_in_snapshot(e.origin_xid, v_snapshot)
    GROUP BY 1,2 ORDER BY 1,2
  LOOP
    IF NOT v_group.qualified OR v_group.root_name !~ '^public\.[a-z][a-z0-9_]{0,62}$' THEN
      RAISE EXCEPTION 'Unsupported restore target' USING ERRCODE = '22023';
    END IF;
    -- Restored policies may predate validation. Recheck every enabled alias
    -- and the original public leaf even after a move to the archive schema.
    PERFORM public.assert_retention_batch_target_v1(r.rule_key, r.relation_name, r.config),
            public.assert_retention_batch_target_v1(r.rule_key, 'public.' || v_group.leaf_name, r.config)
      FROM public.retention_policy_rules r WHERE r.relation_name = v_group.root_name AND r.enabled;
    IF NOT FOUND THEN RAISE EXCEPTION 'Unsupported restore target' USING ERRCODE = '22023'; END IF;
    v_root := to_regclass(v_group.root_name);
    IF v_root IS NULL THEN RAISE EXCEPTION 'Missing restore root' USING ERRCODE = '22023'; END IF;
    EXECUTE format('LOCK TABLE %s IN SHARE ROW EXCLUSIVE MODE', v_root);
    IF EXISTS (SELECT FROM public.archiving_history h WHERE h.action='archive' AND h.outcome='success'
      AND h.table_name IN (v_group.root_name, split_part(v_group.root_name,'.',2))
      AND NOT EXISTS (SELECT FROM public.retention_archive_copies a WHERE a.history_id=h.id
        AND 'public.' || a.root_name=v_group.root_name AND a.leaf_name=h.partition_name)) THEN
      RAISE EXCEPTION 'Unbound archive history' USING ERRCODE = '55000';
    END IF;
    FOR v_scan IN SELECT a.leaf_oid::regclass FROM public.retention_archive_copies a
      WHERE 'public.' || a.root_name = v_group.root_name AND a.dropped_at IS NULL
    LOOP
      EXECUTE format('LOCK TABLE %s IN SHARE ROW EXCLUSIVE MODE', v_scan);
      IF NOT EXISTS (SELECT FROM public.retention_archive_copies a
        WHERE a.leaf_oid = v_scan AND a.root_oid = v_root AND a.dropped_at IS NULL
          AND to_regclass('archive.' || a.leaf_name) = v_scan) THEN
        RAISE EXCEPTION 'Unproven detached copy' USING ERRCODE = '55000';
      END IF;
    END LOOP;
    -- A restored snapshot can predate or follow a partition move. Never
    -- guess between a detached copy and a new public table of the same name.
    IF to_regclass('public.' || v_group.leaf_name) IS NOT NULL
       AND to_regclass('archive.' || v_group.leaf_name) IS NOT NULL THEN
      RAISE EXCEPTION 'Ambiguous restore target' USING ERRCODE = '22023';
    END IF;
    SELECT n.nspname, c.oid INTO v_schema, v_leaf
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relname = v_group.leaf_name AND c.relkind = 'r' AND (
      (n.nspname = 'public' AND coalesce(pg_partition_root(c.oid), c.oid) = v_root)
      OR (n.nspname = 'archive' AND NOT c.relispartition AND EXISTS (
        SELECT FROM public.retention_archive_copies a
        WHERE a.root_oid = v_root AND a.leaf_oid = c.oid AND a.leaf_name = c.relname
          AND 'public.' || a.root_name = v_group.root_name AND a.dropped_at IS NULL
      )));
    IF NOT FOUND THEN RAISE EXCEPTION 'Missing or unproven restore target' USING ERRCODE = '22023'; END IF;
    -- The shared reference helper resolves id-based FKs only. Do not let
    -- CASCADE or SET NULL operate through an alternate unique key.
    IF EXISTS (SELECT FROM pg_constraint f WHERE f.contype = 'f'
      AND f.confrelid IN (v_root, v_leaf) AND NOT EXISTS (
        SELECT FROM pg_attribute a WHERE a.attrelid = f.confrelid
          AND a.attnum = ANY(f.confkey) AND a.attname = 'id')) THEN
      RAISE EXCEPTION 'Unsupported alternate-key dependency' USING ERRCODE = '55000';
    END IF;
    IF v_root = 'public.marketplace_disputes'::regclass THEN
      -- The UUID primary key omits both parties. Never infer either party
      -- from a restored row or accept a single-tenant event for disputes.
      SELECT EXISTS (
        SELECT FROM public.retention_erasure_replay e
        CROSS JOIN LATERAL jsonb_to_record(e.record_key)
          AS k(opened_by_organization_id uuid, counterparty_organization_id uuid)
        WHERE e.id = ANY(v_group.ids) AND (
          e.organization_id IS NOT NULL OR k.opened_by_organization_id IS NULL
          OR k.counterparty_organization_id IS NULL
          OR k.opened_by_organization_id = k.counterparty_organization_id
          OR e.record_key <> jsonb_build_object('id', e.record_id,
            'opened_by_organization_id', k.opened_by_organization_id,
            'counterparty_organization_id', k.counterparty_organization_id)
        )
      ) INTO v_invalid;
    ELSE
      -- Round-trip through the actual column types to reject incomplete,
      -- non-UTC, malformed and extended keys even when no row is present.
      EXECUTE format($q$
        SELECT EXISTS (SELECT FROM public.retention_erasure_replay e WHERE e.id = ANY($1) AND (
          public.retention_record_key_v1($2, to_jsonb(jsonb_populate_record(NULL::%I.%I, e.record_key)))
            IS DISTINCT FROM e.record_key
          OR (e.record_key ? 'organization_id' AND e.record_key->>'organization_id'
                IS DISTINCT FROM e.organization_id::text)))
      $q$, v_schema, v_group.leaf_name) INTO v_invalid USING v_group.ids, v_root;
    END IF;
    IF v_invalid THEN RAISE EXCEPTION 'Invalid composite erasure key' USING ERRCODE = '22023'; END IF;

    v_eligible := NULL;
    IF v_root IN ('public.bank_accounts'::regclass, 'public.marketplace_disputes'::regclass) THEN
      -- Only the shared financial worker can establish related custody. An
      -- older restore without that contract cannot authorize any deletion.
      v_eligible := '{}';
      IF EXISTS (SELECT FROM public.retention_archive_copies a WHERE a.dropped_at IS NULL
          AND (a.root_name = 'finance_events' OR a.root_oid = 'public.finance_events'::regclass))
        OR EXISTS (
          -- A legacy ledger partition may have neither its original name
          -- nor a history row. Its polymorphic reference columns still matter.
          SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          JOIN pg_attribute a ON a.attrelid=c.oid AND NOT a.attisdropped
          WHERE n.nspname='archive' AND c.relkind IN ('r','p','f')
            AND a.attname IN ('account_id','subject_id','occurred_at')
          GROUP BY c.oid HAVING count(*)=3
        ) THEN
        RAISE EXCEPTION 'Unreconciled finance archive' USING ERRCODE = '55000';
      END IF;
      IF to_regprocedure('public.retention_financial_candidates_v1(text,timestamptz,integer,integer)') IS NOT NULL
         AND to_regprocedure('public.retention_finance_history_missing_v1()') IS NOT NULL THEN
        SELECT * INTO STRICT v_rule FROM public.retention_policy_rules
          WHERE relation_name = v_group.root_name AND enabled;
        IF NOT public.retention_finance_history_missing_v1() THEN
          SELECT ARRAY(SELECT c.id FROM public.retention_financial_candidates_v1(
            v_group.root_name, statement_timestamp(), v_rule.retention_days,
            (v_rule.config->>'retention_months')::integer) c
            JOIN public.retention_erasure_replay e ON c.id = e.record_id WHERE e.id = ANY(v_group.ids))
          INTO v_eligible;
        END IF;
      END IF;
    END IF;

    -- Attribute a physical deletion to the latest event exactly once.
    -- Every historical event still receives its own durable receipt.
    EXECUTE format($q$
      WITH events AS MATERIALIZED (
        SELECT e.*, row_number() OVER (PARTITION BY e.organization_id, e.record_key
          ORDER BY e.erased_at DESC, e.id DESC) AS ordinal
        FROM public.retention_erasure_replay e WHERE e.id = ANY($1)
      ), erased AS (
        DELETE FROM ONLY %1$I.%2$I t USING events e
        WHERE e.ordinal = 1 AND t.id = e.record_id AND ($8 IS NULL OR t.id = ANY($8))
          AND (to_jsonb(t)->>'organization_id')::uuid IS NOT DISTINCT FROM e.organization_id
          AND CASE WHEN $2 = 'public.marketplace_disputes'::regclass THEN
            -- Only the validated, role-specific three-field key is accepted.
            to_jsonb(t) @> e.record_key AND NOT EXISTS (
              SELECT FROM unnest(ARRAY[(e.record_key->>'opened_by_organization_id')::uuid,
                                       (e.record_key->>'counterparty_organization_id')::uuid]) party(id)
              WHERE public.retention_is_held_v1('public.organizations', party.id, party.id, statement_timestamp())
            )
          ELSE public.retention_record_key_v1($2, to_jsonb(t)) = e.record_key END
          AND NOT public.retention_is_held_v1(e.root_relation_name, t.id, e.organization_id, statement_timestamp())
          AND NOT public.retention_is_held_v1($3, t.id, e.organization_id, statement_timestamp())
          AND NOT public.retention_is_held_v1($4, t.id, e.organization_id, statement_timestamp())
          AND NOT public.retention_is_shared_v1($2, t.id)
          AND ($2 = $5 OR NOT public.retention_is_shared_v1($5, t.id))
        RETURNING e.id
      )
      INSERT INTO public.retention_restore_replays AS rr (restore_id, erasure_id, rows_deleted, manifest)
      SELECT $6, e.id, count(d.id), $7 FROM events e LEFT JOIN erased d USING (id) GROUP BY e.id
      ON CONFLICT (restore_id, erasure_id) DO UPDATE SET
        rows_deleted = rr.rows_deleted + excluded.rows_deleted,
        manifest = excluded.manifest, replayed_at = excluded.replayed_at
      WHERE excluded.rows_deleted > 0 OR rr.manifest IS DISTINCT FROM excluded.manifest
    $q$, v_schema, v_group.leaf_name)
    USING v_group.ids, v_root, 'public.' || v_group.leaf_name, 'archive.' || v_group.leaf_name,
          v_leaf, p_restore_id, p_manifest, v_eligible;
    v_seen := v_seen + cardinality(v_group.ids);
  END LOOP;

  -- DETACH loses parentage. Every replay key includes id, so even a renamed
  -- archive with no history must have a current binding before proving absence.
  IF EXISTS (
    SELECT FROM pg_class c JOIN pg_attribute k ON k.attrelid = c.oid AND k.attname = 'id' AND NOT k.attisdropped
    WHERE c.relnamespace = 'archive'::regnamespace AND c.relkind IN ('r','p','f','m')
      AND NOT EXISTS (SELECT FROM public.retention_archive_copies a
        WHERE a.leaf_oid = c.oid AND a.leaf_name = c.relname AND a.dropped_at IS NULL
          AND a.root_oid = to_regclass('public.' || a.root_name))
  ) THEN RAISE EXCEPTION 'Unproven detached copy' USING ERRCODE = '55000'; END IF;

  -- A receipt never proves absence. Scan every live descendant and all
  -- bound detached copies, once per root, even after late partition routing.
  FOR v_group IN
    SELECT e.root_relation_name AS root_name, array_agg(e.id) AS ids
    FROM public.retention_erasure_replay e WHERE NOT pg_visible_in_snapshot(e.origin_xid, v_snapshot)
    GROUP BY 1
  LOOP
    v_root := v_group.root_name::regclass;
    FOR v_scan IN
      SELECT v_root UNION ALL SELECT a.leaf_oid::regclass FROM public.retention_archive_copies a
      WHERE 'public.' || a.root_name = v_group.root_name AND a.dropped_at IS NULL
    LOOP
      EXECUTE format($q$
        SELECT EXISTS (SELECT FROM %s t JOIN public.retention_erasure_replay e ON t.id = e.record_id
          WHERE e.id = ANY($1) AND ($2 = 'public.marketplace_disputes'::regclass
            OR public.retention_record_key_v1($2, to_jsonb(t)) = e.record_key))
      $q$, v_scan) INTO v_invalid USING v_group.ids, v_root;
      IF v_invalid THEN RAISE EXCEPTION 'Erasure replay incomplete' USING ERRCODE = 'XX001'; END IF;
    END LOOP;
  END LOOP;
  SELECT sum(rows_deleted) INTO v_deleted FROM public.retention_restore_replays
    WHERE restore_id = p_restore_id HAVING count(*) = v_seen AND bool_and(manifest = p_manifest);
  IF v_deleted IS NULL OR public.retention_replay_manifest_v1(v_snapshot, p_limit) IS DISTINCT FROM p_manifest THEN
    RAISE EXCEPTION 'Incomplete replay receipts or changed ledger' USING ERRCODE = 'XX001';
  END IF;
  RETURN jsonb_build_object('restore_id', p_restore_id, 'events_seen', v_seen,
    'rows_deleted', v_deleted, 'status', 'verified');
END;
$$;

REVOKE ALL ON FUNCTION
  public.register_backup_expiry_v1(text,text,text,timestamptz,timestamptz,text,uuid,pg_snapshot),
  public.expire_backup_metadata_v1(uuid,timestamptz,text,text),
  public.capture_retention_archive_v1(),
  public.expire_archive_partitions_v1(uuid,text,integer),
  public.start_retention_restore_v1(uuid,text,text),
  public.retention_replay_manifest_v1(pg_snapshot,integer),
  public.replay_erasure_after_restore_v1(uuid,bytea,integer)
FROM PUBLIC, anon, authenticated, service_role;
COMMIT;
