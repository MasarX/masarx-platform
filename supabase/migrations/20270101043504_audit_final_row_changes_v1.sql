-- BEFORE INSERT runs even for a rejected ON CONFLICT candidate. Capture only
-- the operation PostgreSQL actually performed, after all BEFORE writers.
BEGIN;
SET LOCAL lock_timeout = '30s';

-- Keep catalog inspection read-only. The reconciler receives typed state,
-- never SQL definitions. This invoker query can inline for per-table rechecks.
CREATE FUNCTION public.audit_trigger_inventory_v1()
RETURNS TABLE (
  relid oid, trigger_name name, firing_mode "char", managed boolean,
  is_clone boolean, correct_definition boolean
)
LANGUAGE sql STABLE SECURITY INVOKER
AS $$
  SELECT g.tgrelid, g.tgname, g.tgenabled,
    g.tgfoid = 'public.audit_capture_row_change()'::regprocedure
      AND NOT g.tgisinternal AND g.tgconstraint = 0,
    g.tgparentid <> 0,
    -- tgtype: AFTER ROW | INSERT | DELETE | UPDATE = 29, AFTER STATEMENT TRUNCATE = 32.
    g.tgtype = CASE g.tgname WHEN 'audit_row_change' THEN 29 ELSE 32 END
      AND g.tgqual IS NULL AND g.tgnargs = 0 AND pg_catalog.cardinality(g.tgattr) = 0
  FROM pg_catalog.pg_trigger g
  WHERE g.tgname IN ('audit_row_change', 'audit_truncate_change')
$$;
REVOKE EXECUTE ON FUNCTION public.audit_trigger_inventory_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.audit_trigger_inventory_v1() TO postgres;

CREATE OR REPLACE FUNCTION public.ensure_audit_triggers()
RETURNS TABLE (
  table_name text,
  created_row_trigger boolean,
  created_truncate_trigger boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  r record;
  v_name text;
  v_targets oid[];
  v_replica oid[];
  v_unsafe boolean;
  v_rebuild boolean;
  v_change record;
BEGIN
  -- Exact catalog joins skip stale registry entries, views and partition
  -- children. PostgreSQL clones the row trigger from the parent itself.
  FOR r IN
    SELECT tc.table_name, tc.audit_enabled, c.oid AS relid, c.relkind,
      array_agg(expected.name ORDER BY expected.name) FILTER (
        WHERE CASE WHEN tc.audit_enabled THEN
          g.relid IS NULL OR NOT g.managed OR NOT g.correct_definition
          OR g.firing_mode NOT IN ('O', 'A')
          OR (c.relkind = 'p' AND expected.name = 'audit_row_change' AND c.oid IN (
            SELECT pg_partition_root(child.relid) FROM public.audit_trigger_inventory_v1() child
            WHERE child.trigger_name = 'audit_row_change' AND child.is_clone
              AND child.firing_mode NOT IN ('O', 'A')
          ))
        ELSE
          g.managed
        END
      ) AS repairs
    FROM public.table_contracts tc
    JOIN pg_namespace n ON n.nspname = tc.table_schema
    JOIN pg_class c ON c.relnamespace = n.oid AND c.relname::text = tc.table_name
    CROSS JOIN (VALUES ('audit_row_change'), ('audit_truncate_change')) AS expected(name)
    LEFT JOIN public.audit_trigger_inventory_v1() g ON g.relid = c.oid AND g.trigger_name = expected.name
    WHERE tc.table_schema = 'public'
      AND tc.table_name NOT LIKE 'audit_table_changes%'
      AND c.relkind IN ('r', 'p') AND NOT c.relispartition
    GROUP BY tc.table_name, tc.audit_enabled, c.oid, c.relkind
    ORDER BY tc.table_name
  LOOP
    table_name := r.table_name;
    created_row_trigger := false;
    created_truncate_trigger := false;
    IF r.repairs IS NULL THEN
      RETURN NEXT;
      CONTINUE;
    END IF;

    -- Only changed targets need DDL locks. Recheck trigger ownership under
    -- lock because OR REPLACE also recurses into existing partitions.
    EXECUTE format('LOCK TABLE public.%I IN SHARE ROW EXCLUSIVE MODE', r.table_name);
    FOREACH v_name IN ARRAY r.repairs LOOP
      v_targets := ARRAY[r.relid];
      IF r.relkind = 'p' AND v_name = 'audit_row_change' THEN
        v_targets := ARRAY(SELECT p.relid::oid FROM pg_partition_tree(r.relid) p);
      END IF;

      -- Snapshot firing coverage before replacing a parent resets every clone.
      -- A local child trigger with the same name is never ours to replace.
      SELECT bool_or(NOT g.managed OR g.is_clone <> (target.relid <> r.relid)),
        bool_or(g.relid IS NULL OR NOT g.correct_definition),
        coalesce(array_agg(target.relid) FILTER (WHERE g.firing_mode IN ('A', 'R')), '{}'::oid[])
      INTO v_unsafe, v_rebuild, v_replica
      FROM unnest(v_targets) target(relid)
      LEFT JOIN public.audit_trigger_inventory_v1() g ON g.relid = target.relid AND g.trigger_name = v_name;
      IF to_regclass(format('public.%I', r.table_name)) IS DISTINCT FROM r.relid
        OR NOT (r.relid = ANY(v_targets)) OR v_unsafe
      THEN
        RAISE EXCEPTION 'Cannot safely reconcile % on public.%', v_name, r.table_name;
      END IF;

      IF NOT r.audit_enabled THEN
        EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', v_name, r.table_name);
        CONTINUE;
      END IF;

      IF v_rebuild THEN
        IF v_name = 'audit_row_change' THEN
          EXECUTE format(
            'CREATE OR REPLACE TRIGGER audit_row_change AFTER INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.audit_capture_row_change()',
            r.table_name
          );
        ELSE
          EXECUTE format(
            'CREATE OR REPLACE TRIGGER audit_truncate_change AFTER TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.audit_capture_row_change()',
            r.table_name
          );
        END IF;
      END IF;

      -- ONLY keeps a parent's mode from overriding its children. Replica-only
      -- becomes ALWAYS because an enabled contract also requires origin writes.
      FOR v_change IN
        SELECT n.nspname, c.relname, g.relid = ANY(v_replica) AS replica
        FROM public.audit_trigger_inventory_v1() g
        JOIN pg_class c ON c.oid = g.relid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE g.relid = ANY(v_targets) AND g.trigger_name = v_name
          AND (g.firing_mode NOT IN ('O', 'A') OR (g.firing_mode = 'O' AND g.relid = ANY(v_replica)))
      LOOP
        EXECUTE format('ALTER TABLE ONLY %I.%I ENABLE %s TRIGGER %I',
          v_change.nspname, v_change.relname, CASE WHEN v_change.replica THEN 'ALWAYS' ELSE '' END, v_name);
      END LOOP;

      IF EXISTS (
        SELECT FROM unnest(v_targets) target(relid)
        LEFT JOIN public.audit_trigger_inventory_v1() g ON g.relid = target.relid AND g.trigger_name = v_name
        WHERE g.relid IS NULL OR NOT g.managed OR NOT g.correct_definition
          OR g.is_clone <> (target.relid <> r.relid)
          OR g.firing_mode NOT IN ('O', 'A') OR (g.firing_mode = 'A') <> (target.relid = ANY(v_replica))
      ) THEN
        RAISE EXCEPTION 'Cannot restore audit coverage for % on public.%', v_name, r.table_name;
      END IF;
      IF v_name = 'audit_row_change' THEN
        created_row_trigger := true;
      ELSE
        created_truncate_trigger := true;
      END IF;
    END LOOP;
    RETURN NEXT;
  END LOOP;
END;
$$;

-- Keep the scheduler ACL and all existing deployment-specific grants.
REVOKE EXECUTE ON FUNCTION public.ensure_audit_triggers() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_audit_triggers() TO postgres;
COMMENT ON FUNCTION public.ensure_audit_triggers()
  IS 'Reconciles public table contracts with AFTER row and statement TRUNCATE audit triggers. Creation flags include repairs.';

-- Upgrade existing installations in the same transaction as the reconciler.
SELECT count(*) FROM public.ensure_audit_triggers();
COMMIT;
