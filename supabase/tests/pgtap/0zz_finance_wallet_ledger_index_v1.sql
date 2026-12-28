-- Wallet reads find their ledger rows by organization, account and time, and the ledger stays append-only.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(14);

SELECT is(
  (SELECT regexp_replace(pg_get_indexdef(i.indexrelid), '^.* USING ', '') FROM pg_index i
   WHERE i.indexrelid = to_regclass('public.finance_events_perf_idx_org_account_occurred_v1') AND i.indisvalid),
  'btree (organization_id, account_type, account_id, occurred_at DESC) INCLUDE (event_type, direction, amount, currency)',
  'the wallet index has the reviewed columns and is valid');

CREATE FUNCTION pg_temp.partitions_without_index() RETURNS bigint LANGUAGE sql AS $$
  SELECT count(*) FROM pg_partition_tree('public.finance_events') p
  WHERE p.isleaf AND NOT EXISTS (
    SELECT 1 FROM pg_partition_tree('public.finance_events_perf_idx_org_account_occurred_v1') x
    JOIN pg_index i ON i.indexrelid = x.relid
    WHERE i.indrelid = p.relid AND i.indisvalid);
$$;
SELECT is(pg_temp.partitions_without_index(), 0::bigint, 'every ledger partition has the wallet index');
CREATE TABLE public.finance_events_2199_01_p0 PARTITION OF public.finance_events_p0
  FOR VALUES FROM ('2199-01-01') TO ('2199-02-01');
SELECT is(pg_temp.partitions_without_index(), 0::bigint, 'a new monthly partition gets the wallet index');

-- With this few rows the planner may cost the older account index the same. Drop it for this transaction only, so
-- the plan checks show that the wallet index can serve both reads. This runs before the inserts, because an index
-- cannot be dropped while its table has pending trigger events.
DROP INDEX IF EXISTS public.idx_finance_events_account;

-- One user id holds a wallet in two organizations. Other drivers make the wallet a small part of the ledger.
CREATE TEMP TABLE f AS SELECT gen_random_uuid() AS org, gen_random_uuid() AS other_org, gen_random_uuid() AS driver;
INSERT INTO public.organizations(id, name, slug)
  SELECT org, 'Wallet index fixture', 'pgt-wi-' || org FROM f
  UNION ALL SELECT other_org, 'Other wallet index fixture', 'pgt-wi-' || other_org FROM f;
INSERT INTO public.finance_events(organization_id, event_type, direction, amount, currency, account_type, account_id, occurred_at)
  SELECT e.org, e.event_type, e.direction, e.amount, e.currency, e.account_type, e.account_id, now()
  FROM f, LATERAL (
    SELECT org, 'driver_earning', 'in', 10.25, 'SAR', 'driver_wallet', driver FROM generate_series(1, 40)
    UNION ALL SELECT org, 'payout', 'out', 100, 'sar', 'driver_wallet', driver
    UNION ALL SELECT org, 'driver_earning', 'in', 7, 'USD', 'driver_wallet', driver
    UNION ALL SELECT org, 'cod_collected', 'in', 900, 'SAR', 'driver', driver
    UNION ALL SELECT other_org, 'driver_earning', 'in', 5000, 'SAR', 'driver_wallet', driver FROM generate_series(1, 40)
    UNION ALL SELECT org, 'driver_earning', 'in', 1, 'SAR', 'driver_wallet', md5(n::text)::uuid FROM generate_series(1, 3000) n
  ) e(org, event_type, direction, amount, currency, account_type, account_id);
ANALYZE public.finance_events;

-- The parent-table names of the indexes the plan reads in the partition that holds the fixture rows. An empty
-- partition costs the same through any index, so its choice says nothing.
CREATE FUNCTION pg_temp.ledger_indexes(p_sql text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_plan jsonb;
BEGIN
  EXECUTE 'EXPLAIN (FORMAT JSON, COSTS OFF) ' || p_sql INTO v_plan;
  RETURN (
    SELECT string_agg(DISTINCT pg_partition_root(i.indexrelid)::text, ', ')
    FROM jsonb_path_query(v_plan, 'strict $.**."Index Name"') n
    JOIN pg_index i ON i.indexrelid = to_regclass('public.' || quote_ident(n #>> '{}'))
    WHERE i.indrelid IN (SELECT e.tableoid FROM public.finance_events e JOIN f ON e.organization_id = f.org));
END;
$$;
SET LOCAL enable_seqscan = off;
SELECT is(pg_temp.ledger_indexes(format(
  $$SELECT sum(CASE direction WHEN 'in' THEN amount ELSE -amount END), sum(amount) FILTER (WHERE direction = 'out' AND event_type = 'payout')
    FROM public.finance_events WHERE organization_id = %L AND account_type = 'driver_wallet' AND account_id = %L AND upper(currency) = 'SAR'$$, org, driver)),
  'finance_events_perf_idx_org_account_occurred_v1', 'the wallet balance uses only the wallet index') FROM f;
SELECT is(pg_temp.ledger_indexes(format(
  $$SELECT event_type, metadata, amount FROM public.finance_events WHERE organization_id = %L AND account_type = 'driver_wallet'
    AND account_id = %L AND upper(currency) = 'SAR' AND occurred_at >= date_trunc('week', now())$$, org, driver)),
  'finance_events_perf_idx_org_account_occurred_v1', 'the week and day totals use only the wallet index') FROM f;
RESET enable_seqscan;

-- Same answers, for the caller's organization only.
SELECT is(public.compute_driver_wallet_summary_v1(org, driver, 'SAR') - 'organization_id' - 'driver_user_id',
  '{"currency":"SAR","balance":"310.00","remitted_payout":"100","reserved_withdrawal":"0","available":"310.00"}'::jsonb,
  'the balance counts this wallet, currency and organization only') FROM f;
SELECT is(public.compute_driver_wallet_summary_v1(other_org, driver, 'SAR')->>'balance', '200000',
  'the same user has a separate wallet in the other organization') FROM f;
SELECT is(public.compute_fieldops_wallet_summary_v1(org, driver, 'SAR') - 'breakdown',
  '{"currency":"SAR","ledger_balance_sar":310,"pending_withdrawal_sar":0,"available_sar":310,"week_to_date_sar":410}'::jsonb,
  'the driver app totals match the ledger') FROM f;

-- The ledger is still append-only and closed to browser roles.
SELECT throws_ok(format('UPDATE public.finance_events SET amount = 1 WHERE organization_id = %L', org), '2F003', NULL,
  'a posted row cannot be changed') FROM f;
SELECT throws_ok(format('DELETE FROM public.finance_events WHERE organization_id = %L', org), '2F003', NULL,
  'a posted row cannot be deleted') FROM f;
-- CASCADE gets past the foreign key check, so the append-only trigger is what refuses. The message must name the
-- ledger, because the settlement table that CASCADE also reaches has a guard with the same error code.
SELECT throws_ok('TRUNCATE public.finance_events CASCADE', '2F003',
  'finance_events is append-only (immutable); use the canonical write path to add a new row instead', 'the ledger cannot be emptied');
SELECT is((SELECT count(*) FROM pg_partition_tree('public.finance_events') p JOIN pg_class c ON c.oid = p.relid
  WHERE NOT c.relrowsecurity AND c.relname <> 'finance_events_2199_01_p0'), 0::bigint,
  'row security is on for the ledger and its partitions');
SELECT ok(NOT has_table_privilege('authenticated', 'public.finance_events', 'SELECT')
  AND NOT has_table_privilege('anon', 'public.finance_events', 'SELECT'), 'browser roles cannot read the ledger table');
SELECT ok(has_table_privilege('service_role', 'public.finance_events', 'SELECT')
  AND has_table_privilege('service_role', 'public.finance_events', 'INSERT')
  AND NOT has_table_privilege('service_role', 'public.finance_events', 'UPDATE')
  AND NOT has_table_privilege('service_role', 'public.finance_events', 'DELETE'), 'the service role can read and add rows, not change them');

SELECT * FROM finish();
ROLLBACK;
