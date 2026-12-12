-- Plan a DEV fixture ledger rewrite, either read-only or again under the apply transaction's locks.
\set ON_ERROR_STOP 1
SET client_connection_check_interval = '10s';
SET lock_timeout = '2s';
SET statement_timeout = :'stmt';
SET search_path = pg_catalog;
SET TIME ZONE 'UTC';
\if :apply
-- Supabase can leave default_transaction_read_only enabled after disk usage drops below its limit.
-- https://supabase.com/docs/guides/platform/database-size#disabling-read-only-mode
-- https://www.postgresql.org/docs/current/sql-set-transaction.html
BEGIN READ WRITE;
SET LOCAL transaction_timeout = :'stmt';
SET LOCAL synchronous_commit = on;
-- Keep deleted fixture tenants absent and all audit rows stable from classification through commit.
LOCK TABLE public.organizations IN SHARE MODE;
LOCK TABLE public.clients, public.webhook_sources, public.senders, public.settings, public.settings_versions,
  public.settings_cache, public.api_route_packs, public.scope_type_registry IN SHARE MODE;
LOCK TABLE public.providers, public.feature_flags, public.scope_ladder_edges, public.scope_type_aliases IN SHARE MODE;
LOCK TABLE public.shipments IN SHARE MODE;
LOCK TABLE public.canonical_cities, public.rbac_roles, public.users IN SHARE MODE;
LOCK TABLE public.audit_table_changes IN ACCESS EXCLUSIVE MODE;
\else
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
\if :{?cutoff}
\else
SELECT floor(extract(epoch FROM now() - interval '1 hour'))::bigint AS cutoff
\gset
\endif
\endif
-- Managed postgres may lack SET on temp_file_limit. The query shape bounds spill even then.
SET LOCAL row_security = off;
SET LOCAL work_mem = :'work_mem';
SET LOCAL maintenance_work_mem = :'maintenance_work_mem';
SET LOCAL max_parallel_workers_per_gather = 0;
SET LOCAL max_parallel_maintenance_workers = 0;
SET LOCAL enable_mergejoin = off;
SET LOCAL enable_hashjoin = off;
SET LOCAL temp_tablespaces = '';
SELECT has_parameter_privilege('temp_file_limit', 'SET') AS can_set_spill_limit,
  to_timestamp(:cutoff) <= now() - interval '1 hour' AS cutoff_eligible
\gset
\if :cutoff_eligible
\else
\echo '{"section":"stop","reason":"purge-cutoff-too-recent"}'
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'DEV purge refused'; END $$;
\endif
\if :can_set_spill_limit
SET LOCAL temp_file_limit = :'spill_limit';
\endif
\ir dev-database-purge-scope.sql

-- Each leaf uses a scalar aggregate on a heap scan. Keep the plan proportional to the
-- number of leaves. Row versions, their physical relation and their disposition pin the
-- locked plan even if a concurrent update leaves every preview count and size unchanged.
WITH tree AS MATERIALIZED (
  SELECT relid FROM pg_partition_tree('public.audit_table_changes'::regclass)
  WHERE isleaf LIMIT :max_leaves + 1
)
SELECT count(*) BETWEEN 1 AND :max_leaves AS leaves_complete,
  string_agg(format($scan$
    SELECT %s::oid AS leaf, count(*) FILTER (WHERE remove) AS matched,
      count(*) FILTER (WHERE NOT remove) AS kept,
      coalesce(sum(greatest(pg_column_size(audit_row), octet_length(audit_row::text)))
        FILTER (WHERE NOT remove), 0) AS payload,
      coalesce(max(greatest(pg_column_size(audit_row), octet_length(audit_row::text)))
        FILTER (WHERE NOT remove), 0) AS largest_row,
      min(created_at) FILTER (WHERE remove) AS oldest, max(created_at) FILTER (WHERE remove) AS newest,
      bit_xor(('x' || encode(sha256(convert_to(ROW(tid, xid, remove)::text, 'UTF8')), 'hex'))::bit(256)) AS versions
    FROM (SELECT ROW(a.*) AS audit_row, (%s) IS TRUE AS remove, a.ctid AS tid,
                 a.xmin AS xid, a.created_at FROM ONLY %s a) AS classified
  $scan$, relid::oid, :'fixture_match', relid), ' UNION ALL ') AS leaf_scan
FROM tree
\gset
\if :leaves_complete
\else
\echo '{"section":"stop","reason":"audit-leaf-limit"}'
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'DEV purge refused'; END $$;
\endif

WITH leaves AS MATERIALIZED (:leaf_scan), sized AS (
  SELECT leaf, matched, kept, largest_row, oldest, newest, versions,
    2 * payload + :row_overhead * kept + :leaf_overhead AS bytes,
    (SELECT jsonb_agg(indexrelid ORDER BY indexrelid) FROM pg_index WHERE indrelid = leaf) AS index_oids,
    -- Reserve eight pages per index, plus heap and TOAST, for full-page images,
    -- splits and row metadata. The next guard also budgets the payload and a WAL segment.
    ((SELECT count(*) FROM pg_index WHERE indrelid = leaf) + 2)
      * 8 * current_setting('block_size')::bigint AS wal_row_overhead
  FROM leaves WHERE matched > 0
)
-- An event on a leaf with no removals can change the ownership proof.
-- Bind every scanned leaf, without adding it to the write or copy budget.
SELECT coalesce(jsonb_agg(jsonb_build_object('oid', leaf, 'matched', matched, 'kept', kept, 'bytes', bytes,
    'batch_rows', least(:batch_rows, :batch_payload_limit / greatest(largest_row, 1),
      greatest(1, pg_size_bytes(current_setting('wal_segment_size')) / (4 * largest_row + wal_row_overhead))),
    'wal_row_overhead', wal_row_overhead, 'filenode', pg_relation_filenode(leaf), 'index_oids', index_oids,
    'versions', versions, 'oldest', oldest, 'newest', newest) ORDER BY leaf), '[]'::jsonb) AS rewrites,
  (SELECT jsonb_agg(ROW(leaf, pg_relation_filenode(leaf), versions) ORDER BY leaf)
        FROM leaves) AS ledger_versions,
  coalesce(sum(matched), 0) AS matched, coalesce(sum(bytes), 0) AS copy_bytes,
  coalesce(max(largest_row), 0) <= :batch_payload_limit AS payload_eligible,
  coalesce(min(oldest), '-infinity') AS oldest, coalesce(max(newest), '-infinity') AS newest
FROM sized
\gset
\if :payload_eligible
\else
\echo '{"section":"stop","reason":"rewrite-survivor-payload-limit"}'
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'DEV purge refused'; END $$;
\endif

SELECT NOT EXISTS (
    SELECT 1 FROM pg_partition_tree('public.audit_table_changes'::regclass) t
    JOIN pg_class c ON c.oid = t.relid JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_publication_tables p ON p.schemaname = n.nspname AND p.tablename = c.relname
  ) AS unpublished,
  -- Four fixed guards per leaf, one per restore batch, then receipt and commit.
  phases.phase_count, phases.phase_count <= :phase_limit AS evidence_fits,
  NOT EXISTS (
    SELECT 1 FROM jsonb_to_recordset(:'rewrites'::jsonb) AS x(oid oid)
    JOIN pg_class c ON c.oid = x.oid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind <> 'r' OR n.nspname <> 'public' OR c.reltablespace <> 0
      OR NOT has_table_privilege(c.oid, 'INSERT') OR NOT has_table_privilege(c.oid, 'TRUNCATE')
      OR EXISTS (SELECT 1 FROM pg_trigger g WHERE g.tgrelid = c.oid)
      OR EXISTS (
        SELECT 1 FROM pg_index i JOIN pg_class idx ON idx.oid = i.indexrelid
        JOIN pg_am am ON am.oid = idx.relam
        WHERE i.indrelid = c.oid AND (am.amname <> 'btree' OR idx.reltablespace <> 0
          OR i.indexprs IS NOT NULL OR i.indpred IS NOT NULL OR NOT i.indisvalid)
      )
      OR EXISTS (SELECT 1 FROM pg_rewrite r WHERE r.ev_class = c.oid)
      OR EXISTS (SELECT 1 FROM pg_constraint k WHERE k.confrelid = c.oid AND k.contype = 'f')
      OR NOT EXISTS (SELECT 1 FROM pg_partition_tree('public.audit_table_changes'::regclass) t
        WHERE t.relid = x.oid::regclass AND t.isleaf)
      OR NOT EXISTS (SELECT 1 FROM pg_index i
        WHERE i.indrelid = c.oid AND i.indisprimary AND i.indisvalid AND i.indnkeyatts = 3
          AND pg_get_indexdef(i.indexrelid, 1, true) = 'id'
          AND pg_get_indexdef(i.indexrelid, 2, true) = 'organization_id'
          AND pg_get_indexdef(i.indexrelid, 3, true) = 'created_at')
  ) AND NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'public.audit_table_changes'::regclass AND attnum > 0 AND NOT attisdropped
      AND (attgenerated <> '' OR attidentity <> '')
  ) AS leaf_eligible,
  has_schema_privilege('archive', 'USAGE')
    AND has_table_privilege('archive.dev_fixture_purge_receipts', 'SELECT')
    AND has_table_privilege('archive.dev_fixture_purge_receipts', 'INSERT')
    AND has_database_privilege(current_database(), 'TEMP')
    AND (SELECT t.spcname = 'pg_default' FROM pg_database d JOIN pg_tablespace t ON t.oid = d.dattablespace
      WHERE d.datname = current_database()) AS writer_eligible,
  encode(sha256(convert_to(ROW(:cutoff, :removed_fixture_tenants, :'ownership_digest', :'ledger_versions'::jsonb, :'rewrites'::jsonb)::text, 'UTF8')), 'hex') AS plan_id,
  (SELECT string_agg(format('%I', attname), ', ' ORDER BY attnum)
    FROM pg_attribute
    WHERE attrelid = 'public.audit_table_changes'::regclass AND attnum > 0 AND NOT attisdropped) AS audit_columns
FROM (SELECT 2 + coalesce(sum(4 + ceil(kept::numeric / batch_rows)), 0) AS phase_count
  FROM jsonb_to_recordset(:'rewrites'::jsonb) AS x(kept bigint, batch_rows integer)) phases
\gset
\if :unpublished
\else
\echo '{"section":"stop","reason":"rewrite-published"}'
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'DEV purge refused'; END $$;
\endif
\if :leaf_eligible
\else
\echo '{"section":"stop","reason":"rewrite-leaf-ineligible"}'
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'DEV purge refused'; END $$;
\endif
\if :writer_eligible
\else
\echo '{"section":"stop","reason":"rewrite-writer-ineligible"}'
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'DEV purge refused'; END $$;
\endif

\if :evidence_fits
\else
\echo '{"section":"stop","reason":"rewrite-phase-limit"}'
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'DEV purge refused'; END $$;
\endif
\if :apply
\ir dev-database-purge-rewrite.sql
\else
SELECT jsonb_build_object(
  'section', 'preview',
  'plan_id', :'plan_id',
  'phase_count', :phase_count,
  'read_only_default', current_setting('default_transaction_read_only') = 'on',
  'cutoff_epoch', :cutoff,
  'removed_fixture_tenants', :removed_fixture_tenants,
  'matched', :matched,
  'leaves', jsonb_array_length(:'rewrites'::jsonb),
  'oldest', nullif(:'oldest', '-infinity')::timestamptz,
  'newest', nullif(:'newest', '-infinity')::timestamptz,
  'copy_bytes', :copy_bytes,
  'database_bytes', pg_database_size(current_database()),
  'wal_bytes', (SELECT coalesce(sum(size), 0) FROM pg_ls_waldir()),
  'wal_insert_bytes', pg_wal_lsn_diff(pg_current_wal_insert_lsn(), '0/0'),
  'wal_segment_bytes', pg_size_bytes(current_setting('wal_segment_size'))
)::text;
ROLLBACK;
\endif
