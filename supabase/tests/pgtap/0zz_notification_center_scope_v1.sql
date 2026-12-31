-- pgTAP: notification projection and read mutations stay tenant/user scoped.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(8);

CREATE TEMP TABLE ids (name text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO ids(name) VALUES ('org_a'), ('org_b'), ('user_a'), ('user_b'), ('alert_a'), ('alert_b');
GRANT SELECT ON ids TO authenticated;
CREATE FUNCTION pg_temp.i(text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM ids WHERE name = $1 $$;

SET LOCAL ROLE postgres;
INSERT INTO public.organizations(id, name, slug)
SELECT pg_temp.i('org_' || x), 'Notification ' || x, 'notification-' || x || '-' || left(pg_temp.i('org_' || x)::text, 8)
FROM unnest(ARRAY['a', 'b']) x
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.users(id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT pg_temp.i('user_' || x), pg_temp.i('org_' || x), 'notification-' || x || '@example.test', 'Notification ' || x, 'ops_admin', 'active', 'tenant'
FROM unnest(ARRAY['a', 'b']) x
ON CONFLICT (id) DO NOTHING;
SELECT public.provision_rbac_roles_from_templates_v1(pg_temp.i('org_' || x), ARRAY['ops_admin'], pg_temp.i('user_' || x))
FROM unnest(ARRAY['a', 'b']) x;
INSERT INTO public.ops_alerts(id, organization_id, alert_type, severity, message, created_at)
VALUES
  (pg_temp.i('alert_a'), pg_temp.i('org_a'), 'notification_scope_a', 'warning', 'tenant A only', now()),
  (pg_temp.i('alert_b'), pg_temp.i('org_b'), 'notification_scope_b', 'warning', 'tenant B only', now());
RESET ROLE;

SELECT set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.i('user_a'), 'role', 'authenticated')::text, true);
SELECT set_config('request.jwt.claim.sub', pg_temp.i('user_a')::text, true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SET LOCAL ROLE authenticated;
SELECT ok((api.list_notifications_v1('{}')->'items')::text LIKE '%' || pg_temp.i('alert_a')::text || '%', 'tenant A sees its own alert');
SELECT ok(NOT ((api.list_notifications_v1('{}')->'items')::text LIKE '%' || pg_temp.i('alert_b')::text || '%'), 'tenant A cannot see tenant B alert');
SELECT is((api.mark_notification_read_v1('ops_alert:' || pg_temp.i('alert_a')::text)->>'ok')::boolean, true, 'user A can mark own scoped notification read');
SELECT ok((SELECT item->>'read_at' FROM jsonb_array_elements(api.list_notifications_v1('{}')->'items') item WHERE item->>'id' = 'ops_alert:' || pg_temp.i('alert_a')) IS NOT NULL, 'read state is persisted for the caller');
SELECT is((api.mark_all_notifications_read_v1()->>'ok')::boolean, true, 'mark all read succeeds for user A');
SELECT is((api.list_notifications_v1('{}')->>'unread_count')::integer, 0, 'mark all read clears the scoped unread count');
RESET ROLE;

SELECT set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.i('user_b'), 'role', 'authenticated')::text, true);
SELECT set_config('request.jwt.claim.sub', pg_temp.i('user_b')::text, true);
SET LOCAL ROLE authenticated;
SELECT ok((api.list_notifications_v1('{}')->'items')::text LIKE '%' || pg_temp.i('alert_b')::text || '%', 'tenant B sees its own alert');
SELECT ok(NOT ((api.list_notifications_v1('{}')->'items')::text LIKE '%' || pg_temp.i('alert_a')::text || '%'), 'tenant B cannot see tenant A alert');

SELECT * FROM finish();
ROLLBACK;
