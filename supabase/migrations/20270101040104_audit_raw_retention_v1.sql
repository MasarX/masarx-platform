-- Raw audit retention is independent of sealing. No data is purged on install.
BEGIN;
SET LOCAL lock_timeout TO '10s';
SET LOCAL search_path TO pg_catalog, pg_temp;

-- Refuse a partial install before changing privileges or installing triggers.
SELECT 'public.retention_legal_holds'::regclass,
       'public.retention_erasure_replay'::regclass,
       'public.archiving_history'::regclass,
       'public.retention_is_held_v1(text,uuid,uuid,timestamptz)'::regprocedure,
       'public.retention_record_key_v1(regclass,jsonb)'::regprocedure,
       'public.tenant_assert_erasure_unheld_v1(uuid)'::regprocedure;

-- A missing root requires a record-first lookup. The existing index leads
-- with relation_name, which is exactly what we cannot assume in that case.
CREATE INDEX retention_legal_holds_record_idx ON public.retention_legal_holds (record_id);

-- Pin qualification and quoting for both hold names and replay events.
-- A nil tenant is the audit writer's unknown-scope sentinel. As in the tenant
-- erasure preflight, any scoped hold on that identity must then protect it.
CREATE FUNCTION public.audit_raw_held_v1(
  p_row public.audit_table_changes, p_leaf regclass, p_now timestamptz
) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp SET quote_all_identifiers TO off AS $$
DECLARE
  scope_id uuid := nullif(p_row.organization_id, '00000000-0000-0000-0000-000000000000'::uuid);
  source_name text;
  source_root regclass;
  source_id uuid;
BEGIN
  IF p_row.id IS NULL OR p_row.organization_id IS NULL OR p_now IS NULL
     OR pg_partition_root(p_leaf) IS DISTINCT FROM 'public.audit_table_changes'::regclass
     OR NOT EXISTS (SELECT FROM pg_class WHERE oid = p_leaf AND relkind = 'r') THEN
    RAISE EXCEPTION 'Invalid raw audit retention identity' USING ERRCODE = '22023';
  END IF;

  IF public.retention_is_held_v1('public.audit_table_changes', p_row.id, scope_id, p_now) IS NOT FALSE
     OR public.retention_is_held_v1(p_leaf::text, p_row.id, scope_id, p_now) IS NOT FALSE
     OR public.retention_is_held_v1('public.organizations', p_row.organization_id, scope_id, p_now) IS NOT FALSE
     OR public.retention_is_held_v1('public.organization_lifecycle', p_row.organization_id, scope_id, p_now) IS NOT FALSE THEN
    RETURN true;
  END IF;

  -- The source may have disappeared. Its captured identity still matters.
  -- Some audited tables have composite or non-UUID keys without a holdable id.
  IF pg_input_is_valid(p_row.pk->>'id', 'uuid') IS NOT TRUE THEN RETURN false; END IF;
  source_id := (p_row.pk->>'id')::uuid;
  source_name := format('%I.%I', p_row.schema_name, p_row.table_name);
  IF public.retention_is_held_v1(source_name, source_id, scope_id, p_now) IS NOT FALSE THEN
    RETURN true;
  END IF;
  source_root := pg_partition_root(to_regclass(source_name));
  IF source_root IS NOT NULL AND source_root::text <> source_name
     AND public.retention_is_held_v1(source_root::text, source_id, scope_id, p_now) IS NOT FALSE THEN
    RETURN true;
  END IF;

  -- A detached leaf looks like a standalone table. Without a provable root,
  -- conservatively honor every in-scope hold on this UUID. A reused partition
  -- name can also have a different live root, so retain prior archive roots.
  RETURN EXISTS (
    SELECT FROM public.retention_legal_holds h
    WHERE h.record_id = source_id
      AND (source_root IS NULL OR source_root::text = source_name OR EXISTS (
        SELECT FROM public.archiving_history a
        WHERE p_row.schema_name = 'public' AND a.partition_name = p_row.table_name
          AND a.action IN ('archive', 'delete') AND a.outcome = 'success'
          AND format('public.%I', a.table_name) = h.relation_name
      ))
      AND public.retention_is_held_v1(h.relation_name, source_id, scope_id, p_now) IS NOT FALSE
  );
END $$;
REVOKE ALL ON FUNCTION public.audit_raw_held_v1(public.audit_table_changes,regclass,timestamptz)
  FROM PUBLIC, anon, authenticated, service_role;

-- Only the owner can retire this interlock, atomically with the installation
-- of the trusted prefix guard. A session setting cannot turn it off.
CREATE FUNCTION public.audit_raw_delete_paused_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'Raw audit deletion requires active prefix enforcement' USING ERRCODE = '55000';
END $$;
REVOKE ALL ON FUNCTION public.audit_raw_delete_paused_v1() FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.audit_raw_hold_guard_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  audit_row public.audit_table_changes := OLD;
BEGIN
  -- A fixed transaction snapshot can miss a hold committed while waiting.
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION 'Raw audit deletion requires a current snapshot' USING ERRCODE = '55000';
  END IF;
  LOCK TABLE public.retention_legal_holds IN SHARE MODE;
  IF public.audit_raw_held_v1(audit_row, TG_RELID, clock_timestamp()) IS NOT FALSE THEN
    RAISE EXCEPTION 'Raw audit record is held' USING ERRCODE = '55000';
  END IF;
  RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION public.audit_raw_hold_guard_v1() FROM PUBLIC, anon, authenticated, service_role;

-- A transition table loses tableoid. Row triggers retain the exact physical
-- partition, including for direct leaf statements, without copying snapshots.
CREATE FUNCTION public.audit_raw_replay_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog, pg_temp
SET quote_all_identifiers TO off SET timezone TO 'UTC' AS $$
BEGIN
  INSERT INTO public.retention_erasure_replay
    (relation_name, record_id, organization_id, root_relation_name, record_key)
  VALUES (TG_RELID::regclass::text, OLD.id, OLD.organization_id, 'public.audit_table_changes',
    public.retention_record_key_v1('public.audit_table_changes'::regclass,
      jsonb_build_object('id', OLD.id, 'organization_id', OLD.organization_id, 'created_at', OLD.created_at)));
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Raw audit replay event missing' USING ERRCODE = '55000';
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.audit_raw_replay_v1() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER audit_raw_delete_paused BEFORE DELETE ON public.audit_table_changes
  FOR EACH ROW EXECUTE FUNCTION public.audit_raw_delete_paused_v1();
CREATE TRIGGER audit_raw_hold_guard BEFORE DELETE ON public.audit_table_changes
  FOR EACH ROW EXECUTE FUNCTION public.audit_raw_hold_guard_v1();
CREATE TRIGGER audit_raw_replay AFTER DELETE ON public.audit_table_changes
  FOR EACH ROW EXECUTE FUNCTION public.audit_raw_replay_v1();

-- TRUNCATE has no row triggers. Its statement trigger must be installed on
-- every relation, including new leaves created by partition maintenance.
CREATE FUNCTION public.audit_raw_block_truncate_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'Raw audit history cannot be truncated' USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION public.audit_raw_block_truncate_v1() FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.audit_raw_guard_partition_v1(p_rel regclass) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  IF pg_partition_root(p_rel) IS DISTINCT FROM 'public.audit_table_changes'::regclass THEN
    RAISE EXCEPTION 'Expected a raw audit partition' USING ERRCODE = '22023';
  END IF;
  EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC, anon, authenticated, service_role', p_rel);
  EXECUTE format('GRANT SELECT, INSERT ON TABLE %s TO service_role', p_rel);
  EXECUTE format('CREATE OR REPLACE TRIGGER audit_table_changes_guard_truncate
    BEFORE TRUNCATE ON %s FOR EACH STATEMENT EXECUTE FUNCTION public.audit_raw_block_truncate_v1()', p_rel);
END $$;
REVOKE ALL ON FUNCTION public.audit_raw_guard_partition_v1(regclass) FROM PUBLIC, anon, authenticated, service_role;

SELECT public.audit_raw_guard_partition_v1(relid)
FROM pg_partition_tree('public.audit_table_changes'::regclass);

-- Preserve the partition helper from 20261121022928, adding only the raw tree branch.
CREATE OR REPLACE FUNCTION public.enforce_service_only_rls_v1(p_rel regclass)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $$
DECLARE
  v_schema TEXT;
  v_relname TEXT;
  v_policy TEXT;
  v_is_leaf BOOLEAN;
  v_is_finance_tree BOOLEAN;
BEGIN
  SELECT n.nspname, c.relname, c.relkind = 'r'
    INTO v_schema, v_relname, v_is_leaf
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE c.oid = p_rel;

  IF v_schema IS NULL OR v_relname IS NULL THEN
    RAISE EXCEPTION 'enforce_service_only_rls_v1: relation not found (%).', p_rel;
  END IF;

  EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', v_schema, v_relname);

  EXECUTE format('REVOKE ALL ON TABLE %I.%I FROM PUBLIC', v_schema, v_relname);
  EXECUTE format('REVOKE ALL ON TABLE %I.%I FROM anon', v_schema, v_relname);
  EXECUTE format('REVOKE ALL ON TABLE %I.%I FROM authenticated', v_schema, v_relname);
  v_is_finance_tree := pg_partition_root(p_rel) = to_regclass('public.finance_events');
  IF v_is_finance_tree OR p_rel IN (
    to_regclass('public.finance_event_dedupe'),
    to_regclass('public.settlement_events'),
    to_regclass('public.settlement_batch_finance_events'),
    to_regclass('public.billing_invoice_events')
  ) THEN
    EXECUTE format('REVOKE ALL ON TABLE %I.%I FROM service_role', v_schema, v_relname);
    EXECUTE format('GRANT SELECT, INSERT ON TABLE %I.%I TO service_role', v_schema, v_relname);

    -- Install local triggers so detaching a partition preserves its ledger guard.
    IF v_is_finance_tree AND v_is_leaf THEN
      EXECUTE format(
        'CREATE OR REPLACE TRIGGER trg_ledger_immutable_rows_v1
           BEFORE UPDATE OR DELETE ON %I.%I FOR EACH ROW
           EXECUTE FUNCTION public.immutable_ledger_block_mutation_trg_v1(''finance_events'')',
        v_schema, v_relname
      );
      EXECUTE format(
        'CREATE OR REPLACE TRIGGER trg_ledger_immutable_truncate_v1
           BEFORE TRUNCATE ON %I.%I FOR EACH STATEMENT
           EXECUTE FUNCTION public.immutable_ledger_block_mutation_trg_v1(''finance_events'')',
        v_schema, v_relname
      );
    END IF;
  ELSIF pg_partition_root(p_rel) = 'public.audit_table_changes'::regclass THEN
    PERFORM public.audit_raw_guard_partition_v1(p_rel);
  ELSE
    EXECUTE format('GRANT ALL ON TABLE %I.%I TO service_role', v_schema, v_relname);
  END IF;

  v_policy := v_relname || '_service_policy';
  IF NOT EXISTS (
    SELECT 1
    FROM pg_policies
    WHERE schemaname = v_schema
      AND tablename = v_relname
      AND policyname = v_policy
  ) THEN
    EXECUTE format(
      'CREATE POLICY %I ON %I.%I FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE)',
      v_policy, v_schema, v_relname
    );
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.enforce_service_only_rls_v1(regclass) FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
