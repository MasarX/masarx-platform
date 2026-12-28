-- Reconcile the trusted executor policies after the large list-read migration.
-- The earlier migration remains immutable. This pass is catalog-driven so it can
-- repair a failed apply without carrying another 400-table lock list.
-- PostgreSQL 17 deparses equivalent initplan expressions with formatting differences.
-- Normalize whitespace and optional public qualification before comparing, otherwise
-- equivalent policies would be rewritten and reacquire AccessExclusive locks,
-- recreating the migration deadlock.
BEGIN;
SET LOCAL lock_timeout = '30s';

DO $trusted_executor_policies$
DECLARE
  policy_row RECORD;
  desired_using CONSTANT text := '((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()))';
  desired_normalized CONSTANT text := regexp_replace(regexp_replace(desired_using, '\s+', '', 'g'), 'public\.', '', 'g');
BEGIN
  FOR policy_row IN
    SELECT n.nspname AS schema_name,
           c.relname AS relation_name,
           p.polname AS policy_name,
           pg_get_expr(p.polqual, p.polrelid) AS using_expression
      FROM pg_policy p
      JOIN pg_class c ON c.oid = p.polrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND p.polname = 'ui_rpc_executor_trusted'
       AND p.polqual IS NOT NULL
     ORDER BY c.oid
  LOOP
    IF regexp_replace(regexp_replace(policy_row.using_expression, '\s+', '', 'g'), 'public\.', '', 'g') IS DISTINCT FROM desired_normalized THEN
      EXECUTE format(
        'ALTER POLICY %I ON %I.%I USING %s',
        policy_row.policy_name,
        policy_row.schema_name,
        policy_row.relation_name,
        desired_using
      );
    END IF;
  END LOOP;
END;
$trusted_executor_policies$;

COMMIT;
