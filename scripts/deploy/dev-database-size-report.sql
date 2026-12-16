-- Read-only DEV database size report. Each output line is one JSON object with a "section" key.
-- psql variables: stmt (statement limit), full (true or false) and growth_since (YYYY-MM-DD, UTC).
-- Catalog sections read only file sizes and statistics. Only full=true adds the per-day growth counts and the audit
-- ledger scan, so the daily check stays cheap. Prints catalog names and counts only, never row values.
\set ON_ERROR_STOP 1
-- The server cancels the running statement soon after the client disconnects.
SET client_connection_check_interval = '10s';
BEGIN READ ONLY;
SET LOCAL statement_timeout = :'stmt';
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog;
SET LOCAL TIME ZONE 'UTC';

SELECT jsonb_build_object('section', 'report', 'full', :full)::text;

SELECT jsonb_build_object(
  'section', 'database',
  'database_bytes', pg_database_size(current_database()),
  'wal_bytes', CASE WHEN has_function_privilege('pg_ls_waldir()', 'EXECUTE')
    THEN (SELECT COALESCE(sum(size), 0) FROM pg_ls_waldir()) END,
  'schemas', (
    SELECT jsonb_agg(jsonb_build_object('schema', schema_name, 'bytes', bytes) ORDER BY bytes DESC)
    FROM (
      SELECT n.nspname AS schema_name, sum(pg_total_relation_size(c.oid))::bigint AS bytes
      FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'm')
      GROUP BY n.nspname
    ) AS s
  )
)::text;

-- Top 25 leaf tables and partitions by total size (heap, indexes and TOAST). Kept in a psql variable so the growth
-- queries below read the same list without writing to the read-only transaction.
SELECT jsonb_build_object('section', 'tables', 'rows', COALESCE(jsonb_agg(to_jsonb(l) ORDER BY l.total_bytes DESC), '[]'::jsonb))::text
  AS tables_report
FROM (
  SELECT format('%I.%I', n.nspname, c.relname) AS relation,
    (SELECT format('%I.%I', pn.nspname, p.relname)
       FROM pg_partition_ancestors(c.oid) AS a(relid)
       JOIN pg_class AS p ON p.oid = a.relid JOIN pg_namespace AS pn ON pn.oid = p.relnamespace
      WHERE a.relid <> c.oid AND NOT p.relispartition) AS partition_root,
    pg_total_relation_size(c.oid) AS total_bytes,
    pg_relation_size(c.oid) AS table_bytes,
    pg_indexes_size(c.oid) AS index_bytes,
    CASE WHEN c.reltoastrelid <> 0 THEN pg_total_relation_size(c.reltoastrelid) ELSE 0 END AS toast_bytes,
    s.n_live_tup AS live_rows_estimate,
    s.n_dead_tup AS dead_rows,
    s.last_vacuum, s.last_autovacuum, s.last_analyze, s.last_autoanalyze
  FROM pg_class AS c
  JOIN pg_namespace AS n ON n.oid = c.relnamespace
  LEFT JOIN pg_stat_all_tables AS s ON s.relid = c.oid
  WHERE c.relkind IN ('r', 'm')
  ORDER BY pg_total_relation_size(c.oid) DESC
  LIMIT 25
) AS l
\gset
\echo :tables_report

SELECT jsonb_build_object('section', 'partitioned', 'rows', COALESCE(jsonb_agg(jsonb_build_object(
  'relation', relation, 'partitions', partitions, 'total_bytes', total_bytes) ORDER BY total_bytes DESC), '[]'::jsonb))::text
FROM (
  SELECT format('%I.%I', n.nspname, c.relname) AS relation,
    count(*) FILTER (WHERE t.isleaf) AS partitions,
    sum(pg_total_relation_size(t.relid)) FILTER (WHERE t.isleaf)::bigint AS total_bytes
  FROM pg_class AS c
  JOIN pg_namespace AS n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL pg_partition_tree(c.oid) AS t
  WHERE c.relkind = 'p' AND NOT c.relispartition
  GROUP BY 1
  ORDER BY 3 DESC NULLS LAST
  LIMIT 25
) AS r;

SELECT jsonb_build_object('section', 'indexes', 'rows', COALESCE(jsonb_agg(jsonb_build_object(
  'index', index_name, 'relation', relation, 'bytes', bytes) ORDER BY bytes DESC), '[]'::jsonb))::text
FROM (
  SELECT format('%I.%I', n.nspname, i.relname) AS index_name, format('%I.%I', n.nspname, t.relname) AS relation,
    pg_relation_size(i.oid) AS bytes
  FROM pg_index AS x
  JOIN pg_class AS i ON i.oid = x.indexrelid
  JOIN pg_class AS t ON t.oid = x.indrelid
  JOIN pg_namespace AS n ON n.oid = i.relnamespace
  WHERE i.relkind = 'i'
  ORDER BY pg_relation_size(i.oid) DESC
  LIMIT 25
) AS r;

\if :full
-- Rows per UTC day since growth_since for each top table with a creation timestamp column.
SELECT format($q$
  SELECT jsonb_build_object('section', 'growth', 'relation', %L, 'column', %L,
    'days', COALESCE(jsonb_agg(jsonb_build_object('day', day, 'rows', n) ORDER BY day), '[]'::jsonb))::text
  FROM (SELECT date_trunc('day', %I)::date AS day, count(*) AS n FROM %s
        WHERE %I >= %L::timestamptz GROUP BY 1) AS d
$q$, l.relation, col.attname, col.attname, l.relation::regclass, col.attname, :'growth_since')
FROM jsonb_to_recordset(:'tables_report'::jsonb -> 'rows') AS l(relation text, total_bytes bigint)
CROSS JOIN LATERAL (
  SELECT a.attname FROM pg_attribute AS a
  WHERE a.attrelid = l.relation::regclass AND NOT a.attisdropped AND a.attnum > 0
    AND a.atttypid IN ('timestamptz'::regtype, 'timestamp'::regtype, 'date'::regtype)
    AND a.attname IN ('created_at', 'inserted_at', 'start_time', 'started_at', 'created', 'occurred_at', 'recorded_at')
  ORDER BY array_position(ARRAY['created_at', 'inserted_at', 'start_time', 'started_at', 'created', 'occurred_at',
    'recorded_at']::name[], a.attname)
  LIMIT 1
) AS col
ORDER BY l.total_bytes DESC
\gexec

-- Audit ledger writers since growth_since: which tables and operations produce the rows, and their stored size.
SELECT jsonb_build_object('section', 'audit_writers', 'rows', COALESCE(jsonb_agg(jsonb_build_object(
  'table', table_name, 'op', op, 'rows', n, 'stored_bytes', stored_bytes) ORDER BY n DESC), '[]'::jsonb))::text
FROM (
  SELECT table_name, op, count(*) AS n,
    sum(COALESCE(pg_column_size(row_old), 0) + COALESCE(pg_column_size(row_new), 0))::bigint AS stored_bytes
  FROM public.audit_table_changes
  WHERE created_at >= :'growth_since'::timestamptz
  GROUP BY 1, 2
  ORDER BY 3 DESC
  LIMIT 25
) AS w;
\endif

ROLLBACK;
