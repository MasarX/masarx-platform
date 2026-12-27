-- pgTAP: inside one organization a client reads its own geocoding rows, a sender those of its own addresses, and neither
-- reads the staff's sorting work lists. Organization accounts keep every row of their organization.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(28);

CREATE TEMP TABLE ocs(key text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO ocs(key) SELECT unnest(ARRAY['org', 'org2', 'client1', 'client2', 'sender1', 'sender1b', 'sender2',
  'ops', 'ops2', 'client1_user', 'client2_user', 'sender1_user', 'platform', 'zone']);
-- One shipment, address and row of each table for every sender.
CREATE TEMP TABLE ocs_rows(label text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO ocs_rows(label) VALUES ('sender1'), ('sender1b'), ('sender2');
GRANT SELECT ON ocs, ocs_rows TO authenticated;
CREATE FUNCTION pg_temp.i(text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM ocs WHERE key = $1 $$;

CREATE FUNCTION pg_temp.build() RETURNS void LANGUAGE plpgsql AS $build$
DECLARE v_row record; v_basket uuid; v_item uuid;
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO organizations(id, name, slug) SELECT id, 'Rows ' || key, 'ocs-' || id FROM ocs WHERE key IN ('org', 'org2');
  PERFORM set_config('app.organization_onboarding_source', '', true);
  INSERT INTO clients(id, organization_id, name, slug, status)
  SELECT id, pg_temp.i('org'), key, 'ocs-' || id, 'active' FROM ocs WHERE key IN ('client1', 'client2');
  INSERT INTO senders(id, client_id, name, status)
  SELECT pg_temp.i(k), pg_temp.i(c), k, 'active' FROM (VALUES ('sender1', 'client1'), ('sender1b', 'client1'), ('sender2', 'client2')) v(k, c);
  INSERT INTO users(id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  SELECT pg_temp.i(k), pg_temp.i(o), pg_temp.i(k) || '@example.test', k, t, 'active', s, pg_temp.i(sid)
    FROM (VALUES
      ('ops', 'org', 'ops_admin', 'tenant', NULL), ('ops2', 'org2', 'ops_admin', 'tenant', NULL),
      ('client1_user', 'org', 'client_admin', 'client', 'client1'), ('client2_user', 'org', 'client_admin', 'client', 'client2'),
      ('sender1_user', 'org', 'sender_user', 'sender', 'sender1'), ('platform', 'org', 'super_admin', 'platform', NULL)) v(k, o, t, s, sid);
  INSERT INTO zones(id, organization_id, name, slug) VALUES (pg_temp.i('zone'), pg_temp.i('org'), 'Zone', 'ocs-zone');

  FOR v_row IN
    SELECT r.label, r.id, s.client_id, s.id AS sender_id FROM ocs_rows r JOIN senders s ON s.id = pg_temp.i(r.label)
  LOOP
    INSERT INTO recipients(id, organization_id, client_id, name, phone_number)
    VALUES (v_row.id, pg_temp.i('org'), v_row.client_id, 'Recipient ' || v_row.label,
      CASE v_row.label WHEN 'sender1b' THEN '+966500000002' ELSE '+966500000001' END);
    INSERT INTO addresses(id, organization_id, client_id, raw_input, city, province, validation_status)
    VALUES (v_row.id, pg_temp.i('org'), v_row.client_id, 'ocs ' || v_row.label, 'Riyadh', 'Riyadh', 'pending');
    INSERT INTO shipments(id, organization_id, client_id, sender_id, recipient_id, destination_address_id, service_type, tracking_number, status)
    VALUES (v_row.id, pg_temp.i('org'), v_row.client_id, v_row.sender_id, v_row.id, v_row.id, 'delivery', 'OCS' || upper(left(v_row.id::text, 8)), 'created');
    INSERT INTO geocoding_attempts(id, organization_id, client_id, address_id, provider_name, attempt_order, attempt_type, status)
    VALUES (v_row.id, pg_temp.i('org'), v_row.client_id, v_row.id, 'pgtap', 1, 'primary', 'failed');
    INSERT INTO geocoding_alias_audit(id, organization_id, client_id, address_id) VALUES (v_row.id, pg_temp.i('org'), v_row.client_id, v_row.id);
    INSERT INTO baskets(organization_id, basket_type, state, sort_route_key, current_count)
    VALUES (pg_temp.i('org'), 'zone_based', 'forming', 'route-a', 0) RETURNING id INTO v_basket;
    INSERT INTO basket_items(basket_id, shipment_id, shipment_client_id) VALUES (v_basket, v_row.id, v_row.client_id) RETURNING id INTO v_item;
    DELETE FROM mis_sort_exceptions WHERE shipment_id = v_row.id;
    INSERT INTO mis_sort_exceptions(id, organization_id, shipment_id, shipment_client_id, basket_item_id, basket_id, exception_reason)
    VALUES (v_row.id, pg_temp.i('org'), v_row.id, v_row.client_id, v_item, v_basket, 'wrong_zone');
    INSERT INTO zone_override_requests(id, organization_id, shipment_id, shipment_client_id, source_exception_id, requested_zone_id, request_reason)
    VALUES (v_row.id, pg_temp.i('org'), v_row.id, v_row.client_id, v_row.id, pg_temp.i('zone'), 'staff note');
  END LOOP;
END;
$build$;
SELECT pg_temp.build();

CREATE FUNCTION pg_temp.seen(p_user text, p_relation text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_seen text;
BEGIN
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.i(p_user), 'role', 'authenticated')::text, true),
          set_config('request.jwt.claim.sub', pg_temp.i(p_user)::text, true), set_config('request.jwt.claim.role', 'authenticated', true);
  SET LOCAL ROLE authenticated;
  EXECUTE format('SELECT COALESCE(string_agg(r.label, '','' ORDER BY r.label), '''') FROM ocs_rows r JOIN %s t ON t.id = r.id', p_relation) INTO v_seen;
  RESET ROLE;
  RETURN v_seen;
END;
$$;

SELECT is(pg_temp.seen(u.usr, t.relation), CASE WHEN t.staff_only AND u.usr NOT IN ('ops', 'platform') THEN '' ELSE u.expected END,
  format('%s sees its rows of %s', u.usr, t.relation))
  FROM (VALUES ('api.geocoding_attempts', false), ('api.geocoding_alias_audit', false), ('api.mis_sort_exceptions', true),
    ('api.zone_override_requests', true)) t(relation, staff_only)
 CROSS JOIN (VALUES ('ops', 'sender1,sender1b,sender2'), ('platform', 'sender1,sender1b,sender2'), ('client1_user', 'sender1,sender1b'),
    ('client2_user', 'sender2'), ('sender1_user', 'sender1'), ('ops2', '')) u(usr, expected);

-- The addresses behind the rows follow the same rule, so the two geocoding tables never show more than the address does.
SELECT is(pg_temp.seen(u, 'api.geocoding_attempts'), pg_temp.seen(u, 'api.addresses'), u || ' sees the attempts of the addresses it can see')
  FROM unnest(ARRAY['ops', 'client1_user', 'client2_user', 'sender1_user']) u;

SELECT * FROM finish();
ROLLBACK;
