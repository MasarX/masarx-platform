BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT plan(16);

CREATE TEMP TABLE fx AS SELECT gen_random_uuid() org_a, gen_random_uuid() org_b,
  gen_random_uuid() client_a, gen_random_uuid() sender_a,
  gen_random_uuid() client_user, gen_random_uuid() sender_user, gen_random_uuid() tenant_user;
GRANT SELECT ON fx TO authenticated;
INSERT INTO public.organizations (id, name, slug)
  SELECT o, 'Browser export fixture', 'pgt-export-' || o FROM fx, unnest(ARRAY[org_a, org_b]) o;
INSERT INTO public.clients (id, organization_id, name, slug, status)
  SELECT client_a, org_a, 'Client', 'pgt-export-' || client_a, 'active' FROM fx;
INSERT INTO public.senders (id, client_id, name, status)
  SELECT sender_a, client_a, 'Sender', 'active' FROM fx;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  SELECT v.id, v.org, v.id || '@example.test', 'Fixture', v.kind, 'active', v.scope, v.scope_id
  FROM fx, LATERAL (VALUES
    (client_user, org_a, 'client_admin', 'client', client_a),
    (sender_user, org_a, 'sender_user', 'sender', sender_a),
    (tenant_user, org_b, 'ops_admin', 'tenant', NULL)) v(id, org, kind, scope, scope_id);

CREATE FUNCTION pg_temp.act(p_user uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', COALESCE(p_user::text, ''), true);
  PERFORM set_config('request.jwt.claims',
    jsonb_strip_nulls(jsonb_build_object('sub', p_user, 'role', 'authenticated'))::text, true);
END $$;

SELECT ok(NOT has_function_privilege('anon', 'api.request_browser_export_v1(text)', 'EXECUTE'),
  'anonymous requests cannot write export events');
SELECT ok(NOT has_function_privilege('authenticated', 'api.audit_sensitive_access_v1(text,text,text,jsonb,uuid)', 'EXECUTE'),
  'the generic audit sink remains private');
SELECT is((SELECT provolatile::text FROM pg_proc WHERE oid = 'api.request_browser_export_v1(text)'::regprocedure),
  'v', 'the request runs in a writable POST transaction');

SET LOCAL ROLE authenticated;
SELECT pg_temp.act(NULL);
SELECT throws_ok($$SELECT api.request_browser_export_v1('ledger_csv')$$, '42501', NULL, 'requires an actor');
SELECT pg_temp.act((SELECT client_user FROM fx));
SELECT throws_ok($$SELECT api.request_browser_export_v1(NULL)$$, '22023', NULL, 'requires a kind');
SELECT throws_ok($$SELECT api.request_browser_export_v1('table_visible_csv:fixture.csv')$$, '22023', NULL,
  'arbitrary metadata cannot be smuggled through the kind');
SELECT throws_ok($$SELECT api.request_browser_export_v1('ledger_csv', (SELECT org_b FROM fx))$$, '42883', NULL,
  'no caller-supplied scope parameter exists');
SELECT is(api.request_browser_export_v1('table_selected_csv'), true, 'client request acknowledged');
SELECT pg_temp.act((SELECT sender_user FROM fx));
SELECT is(api.request_browser_export_v1('import_errors_csv'), true, 'sender request acknowledged');
SELECT pg_temp.act((SELECT tenant_user FROM fx));
SELECT is(api.request_browser_export_v1('ledger_csv'), true, 'tenant request acknowledged');
RESET ROLE;

SELECT pg_temp.act(NULL);
UPDATE public.senders SET status = 'suspended' WHERE id = (SELECT sender_a FROM fx);
SET LOCAL ROLE authenticated;
SELECT pg_temp.act((SELECT sender_user FROM fx));
SELECT throws_ok($$SELECT api.request_browser_export_v1('table_visible_csv')$$, '42501', NULL,
  'a suspended sender cannot record another export under the active client');
RESET ROLE;
SELECT pg_temp.act(NULL);
UPDATE public.clients SET status = 'suspended' WHERE id = (SELECT client_a FROM fx);
SET LOCAL ROLE authenticated;
SELECT pg_temp.act((SELECT client_user FROM fx));
SELECT throws_ok($$SELECT api.request_browser_export_v1('table_selected_csv')$$, '42501', NULL,
  'a suspended client cannot record another export');
RESET ROLE;

CREATE TEMP VIEW recorded AS
  SELECT e.* FROM public.audit_events e, fx WHERE e.actor_user_id IN (client_user, sender_user, tenant_user)
    AND e.action = 'security.sensitive_exported';
SELECT is((SELECT count(*) FROM recorded), 3::bigint, 'one event per accepted request and none for refusals');
SELECT ok(EXISTS (SELECT FROM recorded, fx WHERE actor_user_id = client_user AND organization_id = org_a
  AND resource_type = 'browser_export_request' AND resource_id IS NULL AND resource_label IS NULL
  AND metadata - 'correlation_id' = jsonb_build_object('access_kind', 'export', 'phase', 'requested',
    'client_id', client_a, 'export_kind', 'table_selected_csv')), 'only constrained request metadata and session scope');
SELECT ok(EXISTS (SELECT FROM recorded, fx WHERE actor_user_id = sender_user AND organization_id = org_a
  AND metadata->>'client_id' = client_a::text AND metadata->>'export_kind' = 'import_errors_csv'),
  'sender events carry their parent client');
SELECT ok(EXISTS (SELECT FROM recorded, fx WHERE actor_user_id = tenant_user AND organization_id = org_b
  AND NOT metadata ? 'client_id' AND metadata->>'export_kind' = 'ledger_csv'), 'no client bleeds into another tenant');

SELECT * FROM finish();
ROLLBACK;
