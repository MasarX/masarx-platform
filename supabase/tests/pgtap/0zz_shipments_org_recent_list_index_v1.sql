-- The tenant shipments list filters on organization_id and sorts newest first. Keep one valid
-- index in that order on the partitioned table and on every partition.
BEGIN;
SET search_path TO public,pgtap,extensions,pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(3);

SELECT matches(
  (SELECT pg_get_indexdef(i.indexrelid)
     FROM pg_index i
    WHERE i.indexrelid = to_regclass('public.shipments_perf_idx_org_created')),
  '\(organization_id, created_at DESC\)$',
  'shipments list index is ordered by organization, then newest first, over all rows'
);

SELECT ok(
  (SELECT i.indisvalid FROM pg_index i
    WHERE i.indexrelid = to_regclass('public.shipments_perf_idx_org_created')),
  'shipments list index is valid on the partitioned table'
);

SELECT is(
  (SELECT count(*) FROM pg_inherits
    WHERE inhparent = to_regclass('public.shipments_perf_idx_org_created')),
  (SELECT count(*) FROM pg_inherits WHERE inhparent = 'public.shipments'::regclass),
  'every shipments partition carries the list index'
);

SELECT * FROM finish();
ROLLBACK;
