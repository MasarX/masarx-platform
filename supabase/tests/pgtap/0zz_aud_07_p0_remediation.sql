BEGIN;
SET LOCAL search_path TO pg_catalog, public, extensions, pgtap, pg_temp;

SELECT plan(11);

SELECT ok(NOT EXISTS (
    SELECT 1 FROM pg_proc p, LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl
    WHERE p.oid = 'public.audit_delivery_enqueue_trigger_v1()'::regprocedure
      AND acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
  ),
  'trigger enqueue helper is not executable by PUBLIC');
SELECT ok(NOT has_function_privilege('anon', 'public.audit_delivery_enqueue_trigger_v1()', 'EXECUTE'),
  'trigger enqueue helper is not executable by anon');
SELECT ok(NOT has_function_privilege('authenticated', 'public.audit_delivery_enqueue_trigger_v1()', 'EXECUTE'),
  'trigger enqueue helper is not executable by authenticated');
SELECT ok(NOT has_function_privilege('service_role', 'public.audit_delivery_enqueue_trigger_v1()', 'EXECUTE'),
  'trigger enqueue helper is not executable by service_role');
SELECT ok(position('FOR UPDATE' IN pg_get_functiondef('public.create_audit_legal_hold_v1(uuid,jsonb,text,timestamptz)'::regprocedure)) > 0,
  'legal-hold creation locks its organization audit head');
SELECT ok(position('clock_timestamp()' IN pg_get_functiondef('public.create_audit_legal_hold_v1(uuid,jsonb,text,timestamptz)'::regprocedure)) > 0,
  'legal-hold creation uses the server clock after lock acquisition');
SELECT ok(position('payload_retention_until > clock_timestamp()' IN pg_get_functiondef('public.sign_audit_delivery_v1(uuid,text)'::regprocedure)) > 0,
  'delivery signing rejects expired payload retention');
SELECT ok(position('FROM public.audit_trail_heads' IN pg_get_functiondef('public.purge_audit_events_v1()'::regprocedure)) > 0,
  'purge retains the organization-head serialization boundary');
SELECT ok(to_regprocedure('public.audit_event_on_legal_hold_at_v1(public.audit_events,timestamptz)') IS NOT NULL,
  'audit-event legal-hold predicate accepts an explicit as-of timestamp');
SELECT ok(to_regprocedure('public.audit_delivery_on_legal_hold_at_v1(public.audit_delivery_outbox,timestamptz)') IS NOT NULL,
  'delivery legal-hold predicate accepts an explicit as-of timestamp');
SELECT ok(position('audit_event_on_legal_hold_at_v1' IN pg_get_functiondef('public.purge_audit_events_v1()'::regprocedure)) > 0
    AND position('audit_delivery_on_legal_hold_at_v1' IN pg_get_functiondef('public.purge_audit_events_v1()'::regprocedure)) > 0,
  'purge evaluates both legal-hold predicates with its post-lock timestamp');

SELECT * FROM finish();
ROLLBACK;
