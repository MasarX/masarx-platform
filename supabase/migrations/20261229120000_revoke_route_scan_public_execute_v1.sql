-- The guarded api wrapper is the authenticated route-scan entry point.
-- Keep the implementation helper available to service workflows only.
BEGIN;
SET LOCAL search_path TO pg_catalog, public, extensions, pg_temp;
SET LOCAL lock_timeout TO '30s';

REVOKE EXECUTE ON FUNCTION public.route_run_scan_out_reconciliation_v1(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.route_run_scan_out_reconciliation_v1(uuid)
  TO service_role;

COMMIT;
