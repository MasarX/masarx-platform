-- The shipments list (ui_list_resource_v1, resource "shipments") reads one organization's rows,
-- newest first. organization_id and created_at were only indexed separately, so PostgreSQL either
-- sorted all of an organization's shipments to show one page, or walked every organization's
-- shipments by date and discarded the others.
--
-- Index only: rows, access rules and grants do not change, and the previous release works with it.
-- public.shipments is partitioned, so the index cannot be built CONCURRENTLY. Writes to shipments
-- wait while it builds; reads continue.

BEGIN;
SET LOCAL lock_timeout = '30s';

CREATE INDEX IF NOT EXISTS shipments_perf_idx_org_created
  ON public.shipments (organization_id, created_at DESC);

COMMIT;
