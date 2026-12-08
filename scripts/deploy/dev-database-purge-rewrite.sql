-- Included only after the fresh, bounded plan has been read under the apply locks.
SELECT :copy_bytes <= :copy_limit
  AND NOT EXISTS (
    SELECT 1 FROM pg_partition_tree('public.audit_table_changes'::regclass) t
    JOIN pg_class c ON c.oid = t.relid JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_publication_tables p ON p.schemaname = n.nspname AND p.tablename = c.relname
  ) AS apply_eligible,
  (SELECT string_agg(format('%I', attname), ', ' ORDER BY attnum)
    FROM pg_attribute
    WHERE attrelid = 'public.audit_table_changes'::regclass AND attnum > 0 AND NOT attisdropped) AS audit_columns
\gset
\if :apply_eligible
\else
\echo '{"section":"stop","reason":"rewrite-plan-changed-or-published"}'
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'DEV purge refused'; END $$;
\endif

\set scratch_done 0
\set durable_done 0
-- The local file holds only plan OIDs and numeric bounds. psql includes it on the same connection
-- so every guarded phase stays in the original transaction, even across fresh metrics requests.
SELECT format(E'\\set leaf_oid %s\n\\set leaf_kept %s\n\\set leaf_limit %s\n\\i scripts/deploy/dev-database-purge-leaf.sql',
  oid, kept, bytes)
FROM jsonb_to_recordset(:'rewrites'::jsonb) AS x(oid oid, matched bigint, kept bigint, bytes bigint)
\g :leaf_script
\i :leaf_script

\set scratch_now 0
\set durable_now 0
\ir dev-database-purge-guard.sql
COMMIT;
SELECT jsonb_build_object('section', 'rewrite', 'deleted', :matched,
  'leaves', jsonb_array_length(:'rewrites'::jsonb))::text;
