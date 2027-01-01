-- BEFORE INSERT runs even for a rejected ON CONFLICT candidate. Capture only
-- the operation PostgreSQL actually performed, after all BEFORE writers.
BEGIN;
SET LOCAL lock_timeout = '30s';

-- Keep catalog inspection read-only. The reconciler receives typed state,
-- never SQL definitions. This invoker query can inline for per-table rechecks.
CREATE FUNCTION public.audit_trigger_inventory_v1()
RETURNS TABLE (
  relid oid, trigger_name name, event_mask smallint, managed boolean,
  is_clone boolean, unrestricted boolean, always_enabled boolean
)
LANGUAGE sql STABLE SECURITY INVOKER
AS $$
  SELECT g.tgrelid, g.tgname, g.tgtype,
    g.tgfoid = 'public.audit_capture_row_change()'::regprocedure
      AND NOT g.tgisinternal AND g.tgconstraint = 0,
    g.tgparentid <> 0,
    g.tgenabled IN ('O', 'A') AND g.tgqual IS NULL
      AND g.tgnargs = 0 AND pg_catalog.cardinality(g.tgattr) = 0,
    g.tgenabled = 'A'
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
  v_existing record;
BEGIN
  -- Exact catalog joins skip stale registry entries, views and partition
  -- children. PostgreSQL clones the row trigger from the parent itself.
  FOR r IN
    -- tgtype: ROW | INSERT | DELETE | UPDATE = 29, statement TRUNCATE = 32.
    SELECT tc.table_name, tc.audit_enabled, c.oid AS relid, c.relkind,
      array_agg(expected.name ORDER BY expected.name) FILTER (
        WHERE CASE WHEN tc.audit_enabled THEN
          g.relid IS NULL OR NOT g.managed OR g.event_mask <> expected.mask OR NOT g.unrestricted
        ELSE
          g.managed
        END
      ) AS repairs
    FROM public.table_contracts tc
    JOIN pg_namespace n ON n.nspname = tc.table_schema
    JOIN pg_class c ON c.relnamespace = n.oid AND c.relname::text = tc.table_name
    CROSS JOIN (VALUES ('audit_row_change', 29), ('audit_truncate_change', 32)) AS expected(name, mask)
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
      SELECT g.* INTO v_existing FROM public.audit_trigger_inventory_v1() g
      WHERE g.relid = r.relid AND g.trigger_name = v_name;
      IF to_regclass(format('public.%I', r.table_name)) IS DISTINCT FROM r.relid
        OR (FOUND AND (NOT v_existing.managed OR v_existing.is_clone))
        OR (r.relkind = 'p' AND v_name = 'audit_row_change' AND EXISTS (
          SELECT FROM pg_partition_tree(r.relid) p
          JOIN public.audit_trigger_inventory_v1() g ON g.relid = p.relid AND g.trigger_name = v_name
          WHERE p.level > 0 AND (NOT g.is_clone OR NOT g.managed)
        ))
      THEN
        RAISE EXCEPTION 'Cannot safely reconcile % on public.%', v_name, r.table_name;
      END IF;

      IF NOT r.audit_enabled THEN
        EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', v_name, r.table_name);
        CONTINUE;
      END IF;

      IF v_name = 'audit_row_change' THEN
        EXECUTE format(
          'CREATE OR REPLACE TRIGGER audit_row_change AFTER INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.audit_capture_row_change()',
          r.table_name
        );
        created_row_trigger := true;
      ELSE
        EXECUTE format(
          'CREATE OR REPLACE TRIGGER audit_truncate_change AFTER TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.audit_capture_row_change()',
          r.table_name
        );
        created_truncate_trigger := true;
      END IF;

      -- CREATE OR REPLACE defaults to origin mode even for an ALWAYS trigger.
      IF v_existing.always_enabled THEN
        EXECUTE format('ALTER TABLE public.%I ENABLE ALWAYS TRIGGER %I', r.table_name, v_name);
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
