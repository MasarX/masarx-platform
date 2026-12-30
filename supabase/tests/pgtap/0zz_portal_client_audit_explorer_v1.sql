BEGIN;
SELECT plan(6);

SELECT has_function('public', 'portal_audit_client_id_v1', ARRAY['public.audit_events'], 'client resolver exists');
SELECT has_function('public', 'portal_client_audit_actor_v1', ARRAY[]::text[], 'client actor guard exists');
SELECT has_function('public', 'ui_portal_client_audit_v1', ARRAY['jsonb', 'integer', 'jsonb'], 'client list RPC exists');
SELECT has_function('public', 'ui_export_portal_client_audit_v1', ARRAY['jsonb'], 'client export RPC exists');
SELECT has_index('public', 'audit_events', 'audit_events_org_created_idx', 'audit trail remains indexed by tenant and time');
SELECT results_eq(
  $$SELECT p.prosecdef FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'ui_portal_client_audit_v1'$$,
  ARRAY[true], 'client audit list is security definer');

SELECT * FROM finish();
ROLLBACK;
