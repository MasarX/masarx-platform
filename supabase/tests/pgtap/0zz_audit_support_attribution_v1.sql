-- AUD-02: support attribution is part of the audit contract and remains queryable by tenant RPCs.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT plan(13);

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

SELECT * FROM finish();
ROLLBACK;
