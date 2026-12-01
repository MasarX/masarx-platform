BEGIN;
SET LOCAL TIME ZONE 'UTC';

-- Capture the expected windows once so creation and verification share the build clock.
CREATE TEMP TABLE partition_lookback ON COMMIT DROP AS
SELECT parent.relname AS parent_name, root.relname AS table_name,
       cfg.partition_interval,
       CASE cfg.partition_interval
         WHEN 'weekly' THEN date_trunc('week', now()) - interval '1 week'
         WHEN 'monthly' THEN date_trunc('month', now()) - interval '1 month'
       END AS start_at,
       CASE cfg.partition_interval
         WHEN 'weekly' THEN date_trunc('week', now())
         WHEN 'monthly' THEN date_trunc('month', now())
       END AS end_at
FROM pg_partitioned_table p
JOIN pg_class parent ON parent.oid = p.partrelid
JOIN pg_class root ON root.oid = pg_partition_root(parent.oid)
LEFT JOIN public.partitioning_config cfg ON cfg.table_name = root.relname
WHERE p.partstrat = 'r' AND parent.relnamespace = 'public'::regnamespace;

-- create_next_partitions() covers the forward window. Seed the prior period
-- in the disposable database with the same naming, index and security helpers.
DO $seed$
DECLARE
  target record;
  leaf_name text;
BEGIN
  FOR target IN
    SELECT * FROM partition_lookback expected
    WHERE NOT EXISTS (
      SELECT 1 FROM public.partition_inventory leaf
      WHERE leaf.parent_name = expected.parent_name
        AND leaf.start_at <= expected.start_at AND leaf.end_at >= expected.end_at
    )
    ORDER BY parent_name
  LOOP
    IF target.start_at IS NULL THEN
      RAISE EXCEPTION 'Missing weekly or monthly partition configuration for %', target.parent_name;
    END IF;

    leaf_name := CASE target.partition_interval
      WHEN 'weekly' THEN public.generate_partition_name_range_weekly(target.table_name, target.start_at)
      WHEN 'monthly' THEN public.generate_partition_name_range_monthly(target.table_name, target.start_at)
    END;
    IF target.parent_name <> target.table_name THEN
      leaf_name := leaf_name || COALESCE(substring(target.parent_name from '_p[0-9]+$'), '_p0');
    END IF;

    EXECUTE format('CREATE TABLE public.%I PARTITION OF public.%I FOR VALUES FROM (%L) TO (%L)',
                   leaf_name, target.parent_name, target.start_at, target.end_at);
    PERFORM public.ensure_range_partition_indexes(target.table_name, leaf_name);
    PERFORM public.enforce_service_only_rls_v1(format('public.%I', leaf_name)::regclass);
  END LOOP;
END;
$seed$;

DO $verify$
DECLARE
  missing text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM partition_lookback) THEN
    RAISE EXCEPTION 'No public range-partitioned parents found in the test database';
  END IF;

  SELECT string_agg(expected.parent_name::text, ', ' ORDER BY expected.parent_name) INTO missing
  FROM partition_lookback expected
  WHERE NOT EXISTS (
    SELECT 1 FROM public.partition_inventory leaf
    WHERE leaf.parent_name = expected.parent_name
      AND leaf.start_at <= expected.start_at AND leaf.end_at >= expected.end_at
  );
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'Previous period partition coverage missing for %', missing;
  END IF;
END;
$verify$;

COMMIT;
