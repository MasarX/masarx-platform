-- Migration: domain_events client write revoke
--
-- Purpose:
--   Application writes use SECURITY DEFINER functions, workers or service_role.
--   Client roles inherited table privileges and EXECUTE on enqueue_domain_event.
--   The domain_events_authenticated_insert policy checked only the organization.
--
--   This migration removes direct writes and the enqueue helper from client
--   roles. Signed-in users keep SELECT, filtered by
--   domain_events_authenticated_select, for request history.
--
-- Callers checked (replayed migrations, edge functions, apps, tests):
--   - Plugin Studio uses the SECURITY DEFINER functions
--     integration_plugin_generate_draft_v1 and ui_create_mapping_operation_report_v1.
--     The lineage triggers use the invoking role's privileges. The authenticated
--     role retains INSERT and UPDATE on integration_plugin_versions and
--     mapping_operation_reports under RLS.
--     A direct client write that makes a trigger insert or update a domain
--     event will fail.
--   - The generic UI RPCs run as ui_rpc_executor, which has its own grants
--     and policies; this migration does not change them.
--   - No edge function or app writes domain_events (directly or through the
--     api.domain_events contract view) or calls enqueue_domain_event. Console
--     reads domain_events through the generic UI read RPCs.
--
-- Compatibility (AGENTS.md rule 3):
--   No column, function body, function signature or SELECT path changes. The
--   previous release enqueues through the same definer functions and reads
--   through the same select policy, so it keeps working after this migration.
--   anon also loses SELECT; it has no select policy, so it could read no rows
--   before.
--
--   domain_events_authenticated_insert is kept as a deny-all policy instead of
--   being dropped: the ui_rpc_executor rollback (supabase/rollback/
--   20261027030000_ui_rpc_executor_role_v1.sql) restores recorded policy role
--   lists by name.
--
-- Grants:
--   public.domain_events: REVOKE ALL FROM PUBLIC, anon, authenticated;
--     GRANT SELECT TO authenticated. service_role and ui_rpc_executor unchanged.
--   public.enqueue_domain_event(uuid,text,text,uuid,jsonb,uuid): REVOKE ALL
--     FROM PUBLIC, anon, authenticated; GRANT EXECUTE TO service_role.
--   api.domain_events (contract view, when present): REVOKE INSERT, UPDATE,
--     DELETE FROM PUBLIC, anon, authenticated. SELECT and service_role unchanged.
-- Policy: domain_events_authenticated_insert ON public.domain_events, FOR INSERT,
--   roles unchanged, WITH CHECK (false).

BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

REVOKE ALL ON TABLE public.domain_events FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.domain_events TO authenticated;

ALTER POLICY domain_events_authenticated_insert ON public.domain_events
  WITH CHECK (false);

COMMENT ON POLICY domain_events_authenticated_insert ON public.domain_events IS
  'Deny-all. Client roles have no INSERT on domain_events; events are written by SECURITY DEFINER functions, workers and service_role.';

REVOKE ALL ON FUNCTION public.enqueue_domain_event(UUID, TEXT, TEXT, UUID, JSONB, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_domain_event(UUID, TEXT, TEXT, UUID, JSONB, UUID)
  TO service_role;

-- The api contract view mirrors the base table's authenticated privileges
-- (see 202606042010_api_contract_views_user_facing_late_reconcile_v1.sql).
-- Keep it in step: SELECT only.
DO $api_view$
BEGIN
  IF to_regclass('api.domain_events') IS NOT NULL THEN
    REVOKE INSERT, UPDATE, DELETE ON api.domain_events FROM PUBLIC, anon, authenticated;
  END IF;
END;
$api_view$;

COMMIT;
