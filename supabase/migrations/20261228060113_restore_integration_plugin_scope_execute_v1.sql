-- Authenticated RLS policies call this tenant-bound predicate directly.
-- Restore its reviewed helper contract after the broad ACL reconciliation.
BEGIN;
SET LOCAL search_path TO pg_catalog, public, extensions;
SET LOCAL lock_timeout = '30s';

GRANT EXECUTE ON FUNCTION public.integration_plugin_scope_belongs_org_v1(text,uuid,uuid) TO authenticated;

COMMIT;
