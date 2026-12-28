-- Find one wallet's ledger rows by organization, account and time.
--
-- compute_driver_wallet_summary_v1 adds up a driver's whole history. compute_fieldops_wallet_summary_v1 calls it
-- and then reads the same wallet twice more, from the start of the week and of the day. The withdrawals list
-- calls it for every open request. The only matching index was (account_type, account_id), so each call
-- fetched every table row of the wallet, and driver earnings now add one row per finished stop.
--
-- The key matches the filters of those reads, with the organization first. The included columns let the balance
-- be added up from the index alone.
--
-- Compatibility: an index only. Rows, results, functions, row policies, grants and the append-only triggers on
-- finance_events do not change, and the previous release works with or without it. Partitions created later get
-- the index from the parent table. idx_finance_events_account stays, because the previous release uses it.
--
-- Locking: a partitioned table cannot build an index concurrently, so ledger inserts wait while this runs.
-- Reads continue. If the lock is not free within 10 seconds the migration fails without changing anything.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE INDEX finance_events_perf_idx_org_account_occurred_v1
  ON public.finance_events (organization_id, account_type, account_id, occurred_at DESC)
  INCLUDE (event_type, direction, amount, currency);

COMMENT ON INDEX public.finance_events_perf_idx_org_account_occurred_v1 IS
  'Wallet and account balance reads: one account of one organization, newest first, with the summed columns included.';

COMMIT;
