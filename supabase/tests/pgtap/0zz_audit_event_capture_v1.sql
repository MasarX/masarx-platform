-- Important table changes reach the audit trail of the right organization, without private values.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT plan(18);

CREATE TEMP TABLE fx AS SELECT gen_random_uuid() AS org, gen_random_uuid() AS admin, gen_random_uuid() AS person,
  gen_random_uuid() AS client, gen_random_uuid() AS sender, gen_random_uuid() AS flag;
CREATE FUNCTION pg_temp.ev(p_action TEXT, p_id UUID) RETURNS SETOF public.audit_events LANGUAGE sql AS $$
  SELECT * FROM public.audit_events WHERE action = p_action AND resource_id = p_id::text ORDER BY created_at DESC $$;

-- A typo in a trigger's column list would silently record nothing.
SELECT is_empty($$
  SELECT t.tgrelid::regclass, a.arg FROM pg_trigger t
  CROSS JOIN LATERAL unnest(string_to_array(encode(t.tgargs, 'escape'), '\000')) WITH ORDINALITY a(arg, n)
  WHERE t.tgfoid = 'public.audit_capture_event_v1()'::regprocedure AND a.n >= 3 AND a.arg <> ''
    AND NOT EXISTS (SELECT 1 FROM pg_attribute c WHERE c.attrelid = t.tgrelid AND c.attname = ltrim(a.arg, '!') AND NOT c.attisdropped)
$$, 'every recorded column exists');
SELECT ok(NOT has_function_privilege(r, 'public.audit_capture_event_v1()', 'EXECUTE'), r || ' cannot call the capture function')
  FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r;

INSERT INTO public.organizations (id, name, slug) SELECT org, 'Capture fixture', 'pgt-capture-' || org FROM fx;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT v.id, org, v.id || '@example.test', 'Fixture Person', 'ops_admin', 'active', 'tenant'
  FROM fx, LATERAL (VALUES (admin), (person)) v(id);
SELECT set_config('request.jwt.claims', jsonb_build_object('sub', admin, 'role', 'authenticated')::text, true) FROM fx;

SELECT is((SELECT organization_id FROM pg_temp.ev('organization.organization_created', (SELECT org FROM fx))),
  (SELECT org FROM fx), 'an organization''s own row is in its trail');
SELECT ok((SELECT count(*) FROM public.audit_events e, fx WHERE e.organization_id = fx.org) < 10,
  'the defaults copied into a new organization do not flood its trail');
SELECT ok(NOT EXISTS (SELECT 1 FROM public.audit_events e, fx WHERE e.organization_id = fx.org AND to_jsonb(e)::text LIKE '%@example.test%'),
  'email addresses are not copied into the trail');

UPDATE public.users SET status = 'suspended', email = 'new@example.test' WHERE id = (SELECT person FROM fx);
SELECT is((SELECT changes FROM pg_temp.ev('access.user_updated', (SELECT person FROM fx))),
  '{"status":{"from":"active","to":"suspended"},"email":{"hidden":true}}'::jsonb, 'an update records before and after, and hides contact details');
SELECT is((SELECT actor_user_id FROM pg_temp.ev('access.user_updated', (SELECT person FROM fx))), (SELECT admin FROM fx),
  'the signed-in person is the actor');
UPDATE public.users SET last_login_at = now(), status = 'suspended' WHERE id = (SELECT person FROM fx);
SELECT is((SELECT count(*) FROM pg_temp.ev('access.user_updated', (SELECT person FROM fx))), 1::bigint, 'a write that changes nothing recorded adds nothing');

INSERT INTO public.clients (id, organization_id, name, slug, status)
  SELECT client, org, 'Capture client', 'pgt-capture-' || client, 'active' FROM fx;
INSERT INTO public.senders (id, client_id, name, status) SELECT sender, client, 'Capture sender', 'active' FROM fx;
SELECT is((SELECT organization_id FROM pg_temp.ev('customers.sender_created', (SELECT sender FROM fx))), (SELECT org FROM fx),
  'a sender''s event reaches the organization through its client');
SELECT is((SELECT resource_label FROM pg_temp.ev('customers.sender_created', (SELECT sender FROM fx))), 'Capture sender', 'records carry a readable name');

CREATE TEMP TABLE granted AS SELECT gen_random_uuid() AS id, gen_random_uuid() AS role, 'Capture role'::text AS name;
INSERT INTO public.rbac_roles (id, organization_id, key, name) SELECT role, org, 'pgt_capture_role', name FROM granted, fx;
INSERT INTO public.rbac_user_role_assignments (id, user_id, role_id, organization_id) SELECT g.id, person, role, org FROM granted g, fx;
SELECT is((SELECT resource_label FROM pg_temp.ev('access.user_role_created', (SELECT id FROM granted))), (SELECT name FROM granted),
  'a role grant names the role');

INSERT INTO public.feature_flags (id, name, scope_type, scope_id, enabled) SELECT flag, 'pgt_capture_' || flag, 'client', client, false FROM fx;
SELECT is((SELECT organization_id FROM pg_temp.ev('settings.feature_flag_created', (SELECT flag FROM fx))), (SELECT org FROM fx),
  'a client-scoped record reaches its organization');
DELETE FROM public.feature_flags WHERE id = (SELECT flag FROM fx);
SELECT is((SELECT changes->'enabled' FROM pg_temp.ev('settings.feature_flag_deleted', (SELECT flag FROM fx))),
  '{"from":false,"to":null}'::jsonb, 'a deletion keeps what was there');

SELECT * FROM public.upsert_settings_value_v1('access_control_policy', 'tenant', (SELECT org FROM fx),
  public.resolve_settings_merged('access_control_policy', 'tenant', (SELECT org FROM fx)),
  (SELECT version FROM public.schema_registry WHERE category = 'access_control_policy' AND is_active ORDER BY version DESC LIMIT 1),
  'Capture fixture');
SELECT is((SELECT count(*) FROM public.audit_events e, fx WHERE e.organization_id = fx.org AND e.resource_type = 'setting'
  AND e.resource_label = 'access_control_policy'), 1::bigint, 'a settings change is one event');
SELECT is((SELECT array_agg(k) FROM public.audit_events e, fx, jsonb_object_keys(e.changes) k
  WHERE e.organization_id = fx.org AND e.resource_type = 'setting'), ARRAY['version'], 'it names the version and never the value');
SELECT is((SELECT reason FROM public.audit_events e, fx WHERE e.organization_id = fx.org AND e.resource_type = 'setting'),
  'Capture fixture', 'and keeps the stated reason');

SELECT * FROM finish();
ROLLBACK;
