-- 202601202320 seeded this contract after 202512291305 retired the queue.
BEGIN;

DELETE FROM public.lookup_column_contracts
WHERE table_schema = 'public'
  AND table_name = 'settings_approval_queue'
  AND column_name = 'status'
  AND lookup_category = 'approval_status'
  AND to_regclass('public.settings_approval_queue') IS NULL;

COMMIT;
