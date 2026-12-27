-- Apply trusted executor policy rewrites only when a policy is out of date.
-- The landed list-read migration remains byte-for-byte unchanged. This isolated,
-- idempotent pass avoids taking AccessExclusive locks for already-correct policies.
BEGIN;
SET LOCAL lock_timeout = '30s';

DO $trusted_executor_policies$
DECLARE
  policy_row RECORD;
  desired_using CONSTANT text := '((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()))';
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
     ORDER BY n.nspname, c.relname
  LOOP
    IF policy_row.using_expression IS DISTINCT FROM desired_using THEN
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
