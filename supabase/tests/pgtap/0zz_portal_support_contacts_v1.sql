-- pgTAP: the Portal shows each person the support contacts of their own sender, client or organization, and nothing else.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(21);

SELECT ok(
  NOT has_function_privilege('anon', 'public.ui_support_contacts_v1()', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'api.ui_support_contacts_v1()', 'EXECUTE'),
  'signed-out visitors cannot read the contacts'
);
SELECT ok(has_function_privilege('authenticated', 'api.ui_support_contacts_v1()', 'EXECUTE'), 'signed-in people can');
SELECT is(
  (SELECT count(*)::INT FROM public.settings WHERE category = 'support_policy' AND scope_type = 'global' AND cached_value ? 'portal_contacts'),
  0, 'no contact ships with the product'
);

-- The registered schema accepts old values and empty contacts, and refuses the rest.
CREATE FUNCTION pg_temp.pattern(p_kind TEXT) RETURNS TEXT LANGUAGE sql AS $$
  SELECT schema #>> ARRAY['properties', 'portal_contacts', 'properties', p_kind, 'pattern']
    FROM public.schema_registry WHERE category = 'support_policy' AND is_active;
$$;
SELECT ok(
  NOT (SELECT schema->'required' ? 'portal_contacts' FROM public.schema_registry WHERE category = 'support_policy' AND is_active),
  'settings saved before the contacts existed stay valid'
);
SELECT ok('+966 50 000 0001' ~ pg_temp.pattern('whatsapp') AND '' ~ pg_temp.pattern('whatsapp') AND '0500000001' !~ pg_temp.pattern('whatsapp'), 'WhatsApp needs the country code or stays empty');
SELECT ok('920000001' ~ pg_temp.pattern('phone') AND '' ~ pg_temp.pattern('phone') AND 'call us' !~ pg_temp.pattern('phone'), 'phone takes a number or stays empty');
SELECT ok('help@example.invalid' ~ pg_temp.pattern('email') AND '' ~ pg_temp.pattern('email') AND 'help' !~ pg_temp.pattern('email'), 'email takes an address or stays empty');

CREATE TEMP TABLE ids AS
SELECT gen_random_uuid() AS org, gen_random_uuid() AS other_org, gen_random_uuid() AS client, gen_random_uuid() AS sibling_client,
       gen_random_uuid() AS sender, gen_random_uuid() AS sibling_sender, gen_random_uuid() AS sender_user, gen_random_uuid() AS sibling_user,
       gen_random_uuid() AS client_user, gen_random_uuid() AS operator, gen_random_uuid() AS other_operator, gen_random_uuid() AS platform_user,
       gen_random_uuid() AS driver;
GRANT SELECT ON ids TO authenticated;

INSERT INTO public.organizations (id, name, slug)
SELECT id, 'Support contacts fixture', 'support-contacts-' || id FROM ids, unnest(ARRAY[org, other_org]) AS o(id);
INSERT INTO public.clients (id, organization_id, name, slug, status)
SELECT id, org, 'Client', 'support-contacts-' || id, 'active' FROM ids, unnest(ARRAY[client, sibling_client]) AS c(id);
INSERT INTO public.senders (id, client_id, name, status)
SELECT sender, client, 'Sender', 'active' FROM ids UNION ALL SELECT sibling_sender, sibling_client, 'Sibling sender', 'active' FROM ids;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
SELECT u.id, u.org, u.id || '@example.invalid', 'Fixture user', u.user_type, 'active', u.scope_type, u.scope_id
  FROM ids i CROSS JOIN LATERAL (VALUES
    (i.sender_user, i.org, 'sender_user', 'sender', i.sender),
    (i.sibling_user, i.org, 'sender_user', 'sender', i.sibling_sender),
    (i.client_user, i.org, 'client_admin', 'client', i.client),
    (i.operator, i.org, 'ops_admin', 'tenant', NULL::UUID),
    (i.other_operator, i.other_org, 'ops_admin', 'tenant', NULL::UUID),
    (i.platform_user, i.org, 'super_admin', 'platform', NULL::UUID),
    (i.driver, i.org, 'driver', 'tenant', NULL::UUID)
  ) AS u(id, org, user_type, scope_type, scope_id);

CREATE FUNCTION pg_temp.act_as(p_user UUID) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', COALESCE(p_user::TEXT, ''), TRUE);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', p_user, 'role', 'authenticated'))::TEXT, TRUE);
END;
$$;
CREATE FUNCTION pg_temp.contacts_of(p_user UUID) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE v_result JSONB;
BEGIN
  PERFORM pg_temp.act_as(p_user);
  SET LOCAL ROLE authenticated;
  v_result := api.ui_support_contacts_v1();
  RESET ROLE;
  RETURN v_result;
END;
$$;
-- The way an approved change is stored: the scope's whole support_policy value.
CREATE FUNCTION pg_temp.save(p_scope_type TEXT, p_scope_id UUID, p_contacts JSONB) RETURNS VOID LANGUAGE sql AS $$
  INSERT INTO public.settings (category, scope_type, scope_id, scope_hash, settings_version_id, cached_value)
  VALUES ('support_policy', p_scope_type, p_scope_id, p_scope_id, gen_random_uuid(),
          '{"recent_shipments_limit": 6, "recent_decisions_limit": 5}'::jsonb || COALESCE(jsonb_build_object('portal_contacts', p_contacts), '{}'))
  ON CONFLICT (category, scope_type, scope_hash) DO UPDATE SET cached_value = EXCLUDED.cached_value;
$$;

SELECT is(pg_temp.contacts_of(sender_user), '{}'::jsonb, 'nothing is returned before a contact is set') FROM ids;

SELECT pg_temp.save('tenant', org, '{"whatsapp": "+966500000001", "phone": " 920000001 ", "email": "", "note": "private"}') FROM ids;
SELECT is(pg_temp.contacts_of(operator), '{"whatsapp": "+966500000001", "phone": "920000001"}'::jsonb, 'only the filled contacts come back, trimmed, and no other key') FROM ids;
SELECT is(pg_temp.contacts_of(platform_user), '{"whatsapp": "+966500000001", "phone": "920000001"}'::jsonb, 'a platform user sees the organization they work in') FROM ids;
SELECT is(pg_temp.contacts_of(driver), '{}'::jsonb, 'a role without console_metadata.read gets nothing') FROM ids;
SELECT is(pg_temp.contacts_of(other_operator), '{}'::jsonb, 'another organization does not see them') FROM ids;

SELECT pg_temp.save('client', client, NULL) FROM ids;
SELECT pg_temp.save('sender', sender, '{"whatsapp": "", "phone": "", "email": " "}') FROM ids;
SELECT is(pg_temp.contacts_of(sender_user) ->> 'phone', '920000001', 'a client or sender copy without contacts does not hide the organization''s') FROM ids;

SELECT pg_temp.save('client', client, '{"email": "client@example.invalid"}') FROM ids;
SELECT is(pg_temp.contacts_of(client_user), '{"email": "client@example.invalid"}'::jsonb, 'a client''s own contacts replace the organization''s') FROM ids;
SELECT is(pg_temp.contacts_of(sender_user), '{"email": "client@example.invalid"}'::jsonb, 'its senders see them too') FROM ids;
SELECT is(pg_temp.contacts_of(sibling_user) ->> 'phone', '920000001', 'another client''s sender does not') FROM ids;

SELECT pg_temp.save('sender', sender, '{"phone": "920000002"}') FROM ids;
SELECT is(pg_temp.contacts_of(sender_user), '{"phone": "920000002"}'::jsonb, 'a sender''s own contacts come first') FROM ids;

SELECT throws_ok(format('SELECT pg_temp.contacts_of(%L)', gen_random_uuid()), '42501', NULL, 'a session without a user is refused');

-- Who may change them.
SELECT pg_temp.act_as(client_user) FROM ids;
SET LOCAL ROLE authenticated;
SELECT throws_ok(
  format('SELECT * FROM api.request_settings_change_v1(''support_policy'', ''client'', %L, ''{"recent_shipments_limit": 6, "recent_decisions_limit": 5}'')', client),
  NULL, NULL, 'a client admin cannot ask for a change') FROM ids;
RESET ROLE;
SELECT pg_temp.act_as(operator) FROM ids;
SET LOCAL ROLE authenticated;
SELECT lives_ok(
  format('SELECT * FROM api.request_settings_change_v1(''support_policy'', ''tenant'', %L, ''{"recent_shipments_limit": 6, "recent_decisions_limit": 5, "portal_contacts": {"phone": "920000003"}}'')', org),
  'an operations admin can ask for a change') FROM ids;
RESET ROLE;
SELECT is(pg_temp.contacts_of(operator) ->> 'phone', '920000001', 'the change does not show before it is approved') FROM ids;

SELECT * FROM finish();
ROLLBACK;
