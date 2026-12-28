-- Mapping Studio reads the resolved source policy under the authenticated role.
-- Restore that reviewed direct-caller contract after the broad ACL reconciliation.
BEGIN;
SET LOCAL search_path TO pg_catalog, public, extensions;
SET LOCAL lock_timeout = '30s';

GRANT EXECUTE ON FUNCTION public.resolve_webhook_ingest_policy(uuid) TO authenticated;

COMMIT;
