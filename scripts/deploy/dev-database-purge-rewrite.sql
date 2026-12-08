-- Included only in the guarded apply transaction. Switch each affected leaf to new storage
-- with TRUNCATE RESTRICT, preserving table and index OIDs, ACLs, policies and partition bounds.
-- PostgreSQL keeps the old files until commit and restores them on rollback.
SELECT set_config('dev_purge.rewrite', jsonb_build_object(
  'plan', :'rewrites'::jsonb,
  'predicate', :'fixture_match',
  'copy_bytes', :copy_bytes,
  'copy_limit', :copy_limit,
  'wal_bytes', :wal_bytes,
  'wal_insert_bytes', :wal_insert_bytes,
  'wal_limit', :wal_limit,
  'batch_rows', :batch_rows,
  'batch_payload_limit', :batch_payload_limit
)::text, true) AS rewrite_parameters
\gset

DO $rewrite$
DECLARE
  parameters jsonb := current_setting('dev_purge.rewrite')::jsonb;
  leaf record;
  relation regclass;
  audit_columns text;
  rows_written bigint;
  copy_written bigint := 0;
  scratch_written bigint := 0;
  first_row bigint;
  batch_payload bigint;
  copy_limit bigint := (parameters ->> 'copy_limit')::bigint;
  wal_limit bigint := (parameters ->> 'wal_limit')::bigint;
  wal_bytes bigint := (parameters ->> 'wal_bytes')::bigint;
  wal_insert_bytes bigint := (parameters ->> 'wal_insert_bytes')::bigint;
  batch_rows int := (parameters ->> 'batch_rows')::int;
  batch_payload_limit bigint := (parameters ->> 'batch_payload_limit')::bigint;
BEGIN
  IF (parameters ->> 'copy_bytes')::bigint > copy_limit OR greatest(
    (SELECT coalesce(sum(size), 0) FROM pg_ls_waldir()) - wal_bytes,
    pg_wal_lsn_diff(pg_current_wal_insert_lsn(), '0/0') - wal_insert_bytes
  ) >= wal_limit THEN
    RAISE EXCEPTION 'purge plan or WAL changed since the disk check';
  END IF;
  -- A downstream consumer would observe TRUNCATE and INSERT instead of fixture-only removal.
  IF EXISTS (
    SELECT 1 FROM pg_partition_tree('public.audit_table_changes'::regclass) t
    JOIN pg_class c ON c.oid = t.relid JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_publication_tables p ON p.schemaname = n.nspname AND p.tablename = c.relname
  ) THEN
    RAISE EXCEPTION 'audit ledger is logically published';
  END IF;

  SELECT string_agg(format('%I', attname), ', ' ORDER BY attnum) INTO audit_columns
  FROM pg_attribute
  WHERE attrelid = 'public.audit_table_changes'::regclass AND attnum > 0 AND NOT attisdropped;

  FOR leaf IN SELECT * FROM jsonb_to_recordset(parameters -> 'plan')
    AS x(oid oid, matched bigint, kept bigint)
  LOOP
    SELECT t.relid INTO STRICT relation
    FROM pg_partition_tree('public.audit_table_changes'::regclass) t
    JOIN pg_class c ON c.oid = t.relid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE t.relid = leaf.oid AND t.isleaf AND c.relkind = 'r' AND n.nspname = 'public'
      AND NOT EXISTS (SELECT 1 FROM pg_trigger g WHERE g.tgrelid = c.oid AND NOT g.tgisinternal);
    IF pg_wal_lsn_diff(pg_current_wal_insert_lsn(), '0/0') - wal_insert_bytes >= wal_limit THEN
      RAISE EXCEPTION 'purge WAL budget used';
    END IF;

    -- Only survivors enter temporary storage. No history leaves the database.
    EXECUTE format('CREATE TEMP TABLE dev_purge_survivors ON COMMIT DROP AS
      SELECT row_number() OVER () AS row_no, ROW(%s)::public.audit_table_changes AS audit_row
      FROM ONLY %s a WHERE (%s) IS NOT TRUE', audit_columns, relation, parameters ->> 'predicate');
    CREATE INDEX ON pg_temp.dev_purge_survivors (row_no);
    SELECT count(*) INTO rows_written FROM pg_temp.dev_purge_survivors;
    -- Storage dropped in this transaction can remain allocated until commit.
    scratch_written := scratch_written + pg_total_relation_size('pg_temp.dev_purge_survivors'::regclass);
    IF rows_written <> leaf.kept OR scratch_written > copy_limit
      OR pg_wal_lsn_diff(pg_current_wal_insert_lsn(), '0/0') - wal_insert_bytes >= wal_limit THEN
      RAISE EXCEPTION 'purge survivor count, storage or WAL exceeded the plan';
    END IF;

    EXECUTE format('TRUNCATE TABLE ONLY %s CONTINUE IDENTITY RESTRICT', relation);
    first_row := 1;
    WHILE first_row <= leaf.kept LOOP
      SELECT coalesce(sum(octet_length(audit_row::text)), 0) INTO batch_payload
      FROM pg_temp.dev_purge_survivors WHERE row_no >= first_row AND row_no < first_row + batch_rows;
      IF batch_payload > batch_payload_limit
        OR pg_wal_lsn_diff(pg_current_wal_insert_lsn(), '0/0') - wal_insert_bytes >= wal_limit THEN
        RAISE EXCEPTION 'purge batch payload or WAL budget used';
      END IF;
      EXECUTE format('INSERT INTO %s (%s) SELECT (audit_row).* FROM pg_temp.dev_purge_survivors
        WHERE row_no >= $1 AND row_no < $1 + $2', relation, audit_columns) USING first_row, batch_rows;
      GET DIAGNOSTICS rows_written = ROW_COUNT;
      IF rows_written <> least(batch_rows, leaf.kept - first_row + 1)
        OR copy_written + pg_total_relation_size(relation) > copy_limit THEN
        RAISE EXCEPTION 'purge restore count or size exceeded the plan';
      END IF;
      first_row := first_row + batch_rows;
    END LOOP;
    copy_written := copy_written + pg_total_relation_size(relation);
    DROP TABLE pg_temp.dev_purge_survivors;
  END LOOP;

  IF pg_wal_lsn_diff(pg_current_wal_insert_lsn(), '0/0') - wal_insert_bytes >= wal_limit THEN
    RAISE EXCEPTION 'purge WAL budget used';
  END IF;
END;
$rewrite$;

COMMIT;
SELECT jsonb_build_object('section', 'rewrite', 'deleted', :matched,
  'leaves', jsonb_array_length(:'rewrites'::jsonb))::text;
