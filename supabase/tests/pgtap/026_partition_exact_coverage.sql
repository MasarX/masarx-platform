-- Test file: 026_partition_exact_coverage.sql
-- Purpose: Ensure each configured table has exactly partitions_ahead RANGE partitions
--          within the forward window per parent (hash parent or base)

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(4);

-- Seed the leaves that were in the window before each rollover.
DO $$
DECLARE
  fixture record;
  window_start timestamptz;
BEGIN
  FOR fixture IN
    SELECT * FROM (VALUES
      ('pgtap_week_rollover', 'weekly', 'week', interval '1 week'),
      ('pgtap_month_rollover', 'monthly', 'month', interval '1 month')
    ) AS fixtures(table_name, partition_interval, trunc_unit, step)
  LOOP
    window_start := date_trunc(fixture.trunc_unit, now());

    EXECUTE format('CREATE TABLE public.%I (created_at timestamptz) PARTITION BY RANGE (created_at)',
                   fixture.table_name);
    EXECUTE format('CREATE TABLE public.%I PARTITION OF public.%I FOR VALUES FROM (%L) TO (%L)',
                   fixture.table_name || '_previous', fixture.table_name,
                   window_start - fixture.step, window_start);

    INSERT INTO public.partitioning_config (
      table_name, partition_strategy, partition_key, partition_interval, partitions_ahead
    ) VALUES (fixture.table_name, 'RANGE', 'created_at', fixture.partition_interval, 1);
  END LOOP;
END $$;

-- Maintenance and the inventory checks share this transaction's now().
CREATE TEMP TABLE pgtap_026_maintenance AS
SELECT * FROM public.create_next_partitions();

SELECT is(
  (SELECT COUNT(DISTINCT table_name)
   FROM pgtap_026_maintenance
   WHERE created AND table_name IN ('pgtap_week_rollover', 'pgtap_month_rollover')),
  2::bigint,
  'Maintenance creates a partition after both weekly and monthly rollover'
);

-- One rollover after the build leaves only each parent's final window leaf missing.
-- Limit: a same-period build missing only its newest leaf looks like one rollover.
SELECT ok(
  NOT EXISTS (
    SELECT 1
    FROM pgtap_026_maintenance m
    WHERE m.created
      AND m.table_name NOT IN ('pgtap_week_rollover', 'pgtap_month_rollover')
      AND m.partition_end < (SELECT MAX(m2.partition_end)
                             FROM pgtap_026_maintenance m2
                             WHERE m2.table_name = m.table_name)
  ),
  'Migrations leave every configured parent short of at most its newest window leaf'
);

-- Weekly exact coverage per parent
WITH weekly_tables AS (
  SELECT table_name,
         COALESCE(
           partitions_ahead,
           NULLIF((resolve_settings('partition_defaults','global', NULL)->>'partitions_ahead')::int, 0),
           4
         ) AS ahead,
         partition_strategy
  FROM partitioning_config
  WHERE partition_strategy IN ('RANGE','HASH+RANGE')
    AND partition_interval = 'weekly'
), hash_parents AS (
  SELECT wt.table_name, c.relname AS parent_name, wt.ahead
  FROM weekly_tables wt
  JOIN pg_inherits i ON TRUE
  JOIN pg_class c ON c.oid = i.inhrelid
  JOIN pg_class p ON p.oid = i.inhparent
  WHERE wt.partition_strategy = 'HASH+RANGE'
    AND p.relname = wt.table_name
), range_parents AS (
  SELECT wt.table_name, wt.table_name AS parent_name, wt.ahead
  FROM weekly_tables wt
  WHERE wt.partition_strategy = 'RANGE'
), parent_rows AS (
  SELECT * FROM hash_parents
  UNION ALL
  SELECT * FROM range_parents
), counts AS (
  SELECT pr.table_name, pr.parent_name, pr.ahead,
         COUNT(pi.end_at) AS cnt
  FROM parent_rows pr
  LEFT JOIN partition_inventory pi
    ON pi.table_name = pr.table_name
   AND pi.parent_name = pr.parent_name
   AND pi.end_at IS NOT NULL
   AND pi.end_at > date_trunc('week', now())
   AND pi.end_at <= date_trunc('week', now()) + (pr.ahead || ' weeks')::interval
  GROUP BY pr.table_name, pr.parent_name, pr.ahead
)
SELECT ok(
  NOT EXISTS (
    SELECT 1 FROM counts WHERE cnt <> ahead
  ),
  'Weekly tables have exactly partitions_ahead partitions in the window per parent'
);

-- Monthly exact coverage per parent
WITH monthly_tables AS (
  SELECT table_name,
         COALESCE(
           partitions_ahead,
           NULLIF((resolve_settings('partition_defaults','global', NULL)->>'partitions_ahead')::int, 0),
           4
         ) AS ahead,
         partition_strategy
  FROM partitioning_config
  WHERE partition_strategy IN ('RANGE','HASH+RANGE')
    AND partition_interval = 'monthly'
), hash_parents AS (
  SELECT mt.table_name, c.relname AS parent_name, mt.ahead
  FROM monthly_tables mt
  JOIN pg_inherits i ON TRUE
  JOIN pg_class c ON c.oid = i.inhrelid
  JOIN pg_class p ON p.oid = i.inhparent
  WHERE mt.partition_strategy = 'HASH+RANGE'
    AND p.relname = mt.table_name
), range_parents AS (
  SELECT mt.table_name, mt.table_name AS parent_name, mt.ahead
  FROM monthly_tables mt
  WHERE mt.partition_strategy = 'RANGE'
), parent_rows AS (
  SELECT * FROM hash_parents
  UNION ALL
  SELECT * FROM range_parents
), counts AS (
  SELECT pr.table_name, pr.parent_name, pr.ahead,
         COUNT(pi.end_at) AS cnt
  FROM parent_rows pr
  LEFT JOIN partition_inventory pi
    ON pi.table_name = pr.table_name
   AND pi.parent_name = pr.parent_name
   AND pi.end_at IS NOT NULL
   AND pi.end_at > date_trunc('month', now())
   AND pi.end_at <= date_trunc('month', now()) + (pr.ahead || ' months')::interval
  GROUP BY pr.table_name, pr.parent_name, pr.ahead
)
SELECT ok(
  NOT EXISTS (
    SELECT 1 FROM counts WHERE cnt <> ahead
  ),
  'Monthly tables have exactly partitions_ahead partitions in the window per parent'
);

SELECT finish();

ROLLBACK;
