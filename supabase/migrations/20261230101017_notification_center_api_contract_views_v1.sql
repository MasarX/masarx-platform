-- Reconcile API contract views after the notification read-state tables are granted.
-- The notification projection migration lands after the last global refresh, so
-- the dynamic user-facing inventory needs one append-only refresh here.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

SELECT public.refresh_api_contract_views_v1();

COMMIT;
