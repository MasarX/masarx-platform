-- Import runs and their rows are written only by the import functions. Signed-in users keep reading them.
--
-- Callers checked: resource-import-studio, Console and Portal prepare, start, read and cancel runs through
-- tabular_import_prepare_v1, ui_start_tabular_import_run_v1, ui_get_tabular_import_run_v1 and
-- ui_cancel_tabular_import_run_v1. All are SECURITY DEFINER and keep their grants, so the prior release keeps working.
--
-- Effective access on tabular_import_runs and tabular_import_run_rows, in public and api: authenticated SELECT only, under
-- the same select policies. service_role and ui_rpc_executor do not change. The write policies stay by name and deny all,
-- as on domain_events, so a later grant does not open the tables again.
BEGIN;
SET LOCAL lock_timeout = '10s';

REVOKE ALL ON TABLE public.tabular_import_runs FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.tabular_import_runs TO authenticated;
REVOKE ALL ON TABLE public.tabular_import_run_rows FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.tabular_import_run_rows TO authenticated;
REVOKE ALL ON TABLE api.tabular_import_runs FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE api.tabular_import_runs TO authenticated;
REVOKE ALL ON TABLE api.tabular_import_run_rows FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE api.tabular_import_run_rows TO authenticated;

ALTER POLICY tabular_import_runs_insert ON public.tabular_import_runs WITH CHECK (false);
ALTER POLICY tabular_import_runs_update ON public.tabular_import_runs USING (false) WITH CHECK (false);
ALTER POLICY tabular_import_run_rows_insert ON public.tabular_import_run_rows WITH CHECK (false);
ALTER POLICY tabular_import_run_rows_update ON public.tabular_import_run_rows USING (false) WITH CHECK (false);

COMMIT;
