-- AUD-02: support attribution is part of the audit contract and remains queryable by tenant RPCs.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT plan(21);

SELECT has_column('public', 'audit_events', 'on_behalf_of_user_id', 'audit events retain the represented tenant identity');
SELECT has_column('public', 'audit_events', 'support_session_id', 'audit events retain the support visit');
SELECT has_column('public', 'audit_events', 'authorization_mode', 'audit events retain the authorization mode');
SELECT has_column('public', 'audit_events', 'allow_changes', 'audit events retain write permission');
SELECT has_column('public', 'tenant_support_sessions', 'on_behalf_of_user_id', 'support sessions retain the represented tenant identity');
SELECT has_index('public', 'audit_events', 'audit_events_org_support_session_idx', 'support-session history is indexed by tenant and time');
SELECT has_function('public', 'audit_append_attributed_v1', ARRAY['uuid','text','text','text','text','text','jsonb','jsonb','text','uuid','uuid','uuid','text','boolean'], 'attributed append boundary exists');
SELECT has_function('public', 'audit_support_read_v1', ARRAY['uuid','text','uuid'], 'governed read audit helper exists');
SELECT has_function('public', 'audit_support_denied_v1', ARRAY['uuid','text','uuid','text','text'], 'denied audit helper exists');

CREATE TEMP TABLE support_fx AS SELECT gen_random_uuid() AS org, gen_random_uuid() AS staff,
  gen_random_uuid() AS represented, gen_random_uuid() AS session;
INSERT INTO public.organizations (id, name, slug) SELECT org, 'Support audit fixture', 'support-audit-' || org FROM support_fx;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT staff, org, staff || '@example.test', 'Support Agent', 'super_admin', 'active', 'platform' FROM support_fx
  UNION ALL
  SELECT represented, org, represented || '@example.test', 'Represented Tenant User', 'ops_admin', 'active', 'tenant' FROM support_fx;
SELECT set_config('request.jwt.claims', jsonb_build_object('sub', staff, 'role', 'authenticated')::text, true) FROM support_fx;
INSERT INTO public.tenant_support_sessions (id, organization_id, staff_user_id, on_behalf_of_user_id, reason, allow_changes, expires_at)
  SELECT session, org, staff, represented, 'Synthetic support audit', true, now() + interval '1 hour' FROM support_fx;
SELECT public.audit_append_attributed_v1(org, 'tenant_support_sessions.written', 'success', 'tenant_support_sessions', session::text,
  NULL, NULL, '{}'::jsonb, 'Synthetic support audit', staff, represented, session, 'support_session', true) FROM support_fx;
SELECT is((SELECT event->>'actor_name' FROM public.audit_events_page_v1((SELECT org FROM support_fx), true, '{}', 10, NULL, NULL)
  WHERE event->>'action' = 'tenant_support_sessions.written' LIMIT 1), 'Support Agent', 'support actor remains visible');
SELECT is((SELECT event->>'on_behalf_of_name' FROM public.audit_events_page_v1((SELECT org FROM support_fx), true, '{}', 10, NULL, NULL)
  WHERE event->>'action' = 'tenant_support_sessions.written' LIMIT 1), 'Represented Tenant User', 'represented tenant identity remains visible');
SELECT is((SELECT event->>'authorization_mode' FROM public.audit_events_page_v1((SELECT org FROM support_fx), true, '{}', 10, NULL, NULL)
  WHERE event->>'action' = 'tenant_support_sessions.written' LIMIT 1), 'support_session', 'support authorization remains visible');
SELECT is((SELECT event->>'allow_changes' FROM public.audit_events_page_v1((SELECT org FROM support_fx), true, '{}', 10, NULL, NULL)
  WHERE event->>'action' = 'tenant_support_sessions.written' LIMIT 1), 'true', 'write permission remains visible');

SELECT is((SELECT public.support_session_json_v1(s, true)->>'on_behalf_of_user_id'
  FROM public.tenant_support_sessions s JOIN support_fx f ON s.id = f.session),
  (SELECT represented::text FROM support_fx), 'the support visit identifies the represented tenant user');
SELECT ok((SELECT public.support_session_json_v1(s, true) @> jsonb_build_object(
  'requested_resource_scopes', to_jsonb(s)->'requested_resource_scopes')
  FROM public.tenant_support_sessions s JOIN support_fx f ON s.id = f.session), 'the visit preserves requested scopes');
SELECT is((SELECT count(*) FROM pg_proc WHERE oid IN ('public.ui_tenant_account_v1()'::regprocedure,
  'api.ui_tenant_account_v1()'::regprocedure) AND provolatile = 'v'), 2::bigint, 'both account RPCs can record reads');
SELECT public.audit_support_read_v1(org, 'organization_lifecycle', org) FROM support_fx;
SELECT ok(EXISTS (SELECT 1 FROM public.audit_events e JOIN support_fx f ON e.organization_id = f.org
  WHERE e.action = 'organization_lifecycle.read' AND e.actor_user_id = f.staff AND e.support_session_id = f.session
    AND e.on_behalf_of_user_id = f.represented AND e.allow_changes), 'a read inherits the active support attribution');
SELECT is((SELECT count(*) FROM public.audit_events_page_v1((SELECT org FROM support_fx), false,
  jsonb_build_object('correlation_id', gen_random_uuid()), 10, NULL, NULL)), 0::bigint, 'unrelated traces stay excluded');
SELECT public.audit_support_denied_v1(org, 'tenant_support_sessions', session, 'reason_required',
  'tenant_support_sessions.denied') FROM support_fx;
SELECT ok(EXISTS (SELECT 1 FROM public.audit_events e JOIN support_fx f ON e.support_session_id = f.session
  WHERE e.action = 'tenant_support_sessions.denied' AND e.outcome = 'denied' AND e.reason = 'reason_required'),
  'denied events include the support context and reason code');
UPDATE public.tenant_support_sessions SET expires_at = now() - interval '1 minute' WHERE id = (SELECT session FROM support_fx);
UPDATE public.tenant_support_sessions SET ended_at = expires_at WHERE id = (SELECT session FROM support_fx);
SELECT ok(EXISTS (SELECT 1 FROM public.audit_events e JOIN support_fx f ON e.support_session_id = f.session
  WHERE e.action = 'tenant_support_sessions.expired' AND e.on_behalf_of_user_id = f.represented),
  'expiry retains the represented identity');
SELECT public.audit_support_read_v1(org, 'tenant_support_sessions', org) FROM support_fx;
SELECT ok(EXISTS (SELECT 1 FROM public.audit_events e JOIN support_fx f ON e.organization_id = f.org
  WHERE e.action = 'tenant_support_sessions.read' AND e.support_session_id IS NULL AND e.on_behalf_of_user_id IS NULL),
  'later reads do not inherit expired authorization');

SELECT * FROM finish();
ROLLBACK;
