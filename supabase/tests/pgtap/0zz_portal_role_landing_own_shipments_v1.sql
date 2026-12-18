-- #2264: each Portal role's landing comes from ui_dashboard_config, the stored navigation is unchanged for rollback,
-- and the shipment list a Portal role lands on returns only that role's own shipments, enforced by
-- ui_list_resource_v1 on the server.

SET search_path TO public, pgtap, extensions, pg_temp;

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(20);

CREATE OR REPLACE FUNCTION pg_temp.test_portal_role_landing_own_shipments_v1()
RETURNS SETOF TEXT
LANGUAGE plpgsql
AS $function$
DECLARE
  v_org UUID := gen_random_uuid();
  v_other_org UUID := gen_random_uuid();
  v_client UUID := gen_random_uuid();
  v_peer_client UUID := gen_random_uuid();
  v_other_client UUID := gen_random_uuid();
  v_sender UUID := gen_random_uuid();
  v_peer_sender UUID := gen_random_uuid();
  v_peer_client_sender UUID := gen_random_uuid();
  v_other_sender UUID := gen_random_uuid();
  v_sender_user UUID := gen_random_uuid();
  v_client_admin UUID := gen_random_uuid();
  v_recipient UUID := gen_random_uuid();
  v_peer_client_recipient UUID := gen_random_uuid();
  v_other_recipient UUID := gen_random_uuid();
  v_own UUID := gen_random_uuid();
  v_peer_sender_shipment UUID := gen_random_uuid();
  v_peer_client_shipment UUID := gen_random_uuid();
  v_other_shipment UUID := gen_random_uuid();
  v_tag TEXT := upper(left(v_own::text, 8));
  v_list JSONB;
  v_config JSONB;
  v_ids UUID[];
BEGIN
  EXECUTE 'SET LOCAL ROLE postgres';

  RETURN NEXT ok(
    EXISTS (
      SELECT 1 FROM public.schema_registry
       WHERE category = 'ui_dashboard_config' AND is_active
         AND schema #> '{properties,landing,additionalProperties,items,required}' = '["user_types","path"]'::jsonb
    ),
    'the active dashboard config schema describes landing rules of role keys and a path'
  );

  SELECT s.cached_value
    INTO v_config
    FROM public.settings s
   WHERE s.category = 'ui_dashboard_config'
     AND s.scope_type = public.get_root_scope_type_key_v1()
     AND s.scope_id IS NULL;
  RETURN NEXT is(
    v_config #> '{landing,portal}',
    '[{"user_types":["sender_user"],"path":"/resources/shipments"}]'::jsonb,
    'the platform default lands only the sender role on the Portal shipment list'
  );
  RETURN NEXT ok(
    EXISTS (
      SELECT 1 FROM public.settings_versions
       WHERE category = 'ui_dashboard_config'
         AND scope_type = public.get_root_scope_type_key_v1()
         AND scope_id IS NULL
         AND system_actor = 'migration:20261217094503_portal_role_landing_v1.sql'
         AND value #> '{landing,portal}' = '[{"user_types":["sender_user"],"path":"/resources/shipments"}]'::jsonb
    ),
    'the landing default is a versioned setting attributed to its migration'
  );
  RETURN NEXT is(
    (SELECT migrated.value - 'landing'
       FROM public.settings_versions migrated
      WHERE migrated.category = 'ui_dashboard_config'
        AND migrated.scope_type = public.get_root_scope_type_key_v1()
        AND migrated.scope_id IS NULL
        AND migrated.system_actor = 'migration:20261217094503_portal_role_landing_v1.sql'),
    (SELECT prior.value
       FROM public.settings_versions migrated
       JOIN public.settings_versions prior
         ON prior.category = migrated.category
        AND prior.scope_type = migrated.scope_type
        AND prior.scope_id IS NOT DISTINCT FROM migrated.scope_id
        AND prior.scope_hash = migrated.scope_hash
        AND prior.version = (
          SELECT max(earlier.version) FROM public.settings_versions earlier
           WHERE earlier.category = migrated.category
             AND earlier.scope_type = migrated.scope_type
             AND earlier.scope_id IS NOT DISTINCT FROM migrated.scope_id
             AND earlier.scope_hash = migrated.scope_hash
             AND earlier.version < migrated.version)
      WHERE migrated.category = 'ui_dashboard_config'
        AND migrated.scope_type = public.get_root_scope_type_key_v1()
        AND migrated.scope_id IS NULL
        AND migrated.system_actor = 'migration:20261217094503_portal_role_landing_v1.sql'),
    'the landing write keeps every other key of the root value it replaced, such as shipment_reporting'
  );
  RETURN NEXT ok(
    EXISTS (
      SELECT 1
        FROM public.settings s
        CROSS JOIN LATERAL jsonb_array_elements(s.cached_value #> '{apps,portal,sections}') AS section(value)
        CROSS JOIN LATERAL jsonb_array_elements(section.value->'items') AS item(value)
       WHERE s.category = 'ui_navigation'
         AND s.scope_type = public.get_root_scope_type_key_v1()
         AND s.scope_id IS NULL
         AND item.value->>'id' = 'portal-home'
         AND item.value->>'href' = '/portal'
    ),
    'the stored Portal Overview item keeps its /portal href, so the prior release still works on rollback'
  );

  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug) VALUES
    (v_org, 'Landing Org', 'landing-' || lower(v_tag)),
    (v_other_org, 'Landing Other Org', 'landing-other-' || lower(v_tag));
  INSERT INTO public.clients (id, organization_id, name, slug, sla_tier, status) VALUES
    (v_client, v_org, 'Landing Client', 'landing-client-' || lower(v_tag), 'standard', 'active'),
    (v_peer_client, v_org, 'Landing Peer Client', 'landing-peer-client-' || lower(v_tag), 'standard', 'active'),
    (v_other_client, v_other_org, 'Landing Other Client', 'landing-other-client-' || lower(v_tag), 'standard', 'active');
  INSERT INTO public.senders (id, client_id, name, status) VALUES
    (v_sender, v_client, 'Landing Sender', 'active'),
    (v_peer_sender, v_client, 'Landing Peer Sender', 'active'),
    (v_peer_client_sender, v_peer_client, 'Landing Peer Client Sender', 'active'),
    (v_other_sender, v_other_client, 'Landing Other Sender', 'active');
  PERFORM set_config('app.organization_onboarding_source', '', true);
  PERFORM public.bootstrap_tenant_onboarding_v1(v_org, 'pgtap:portal-role-landing-fixture-bootstrap');

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type, access_scope_id) VALUES
    (v_sender_user, v_org, 'landing-sender-' || lower(v_tag) || '@example.com', 'Landing Sender User',
      'sender_user', 'sender', v_sender),
    (v_client_admin, v_org, 'landing-client-' || lower(v_tag) || '@example.com', 'Landing Client Admin',
      'client_admin', 'client', v_client);

  -- Synthetic recipient phones generated at run time; the fixture never commits a phone-shaped literal.
  INSERT INTO public.recipients (id, organization_id, client_id, name, phone_number, phone_number_normalized, preferred_language)
  SELECT fixture.id, fixture.organization_id, fixture.client_id, fixture.name,
         fixture.phone, public.normalize_phone_number(fixture.phone), 'en'
    FROM (
      SELECT recipient.*, '+' || '966' || (55 * 10 ^ 7 + floor(random() * 10 ^ 7))::bigint::text AS phone
        FROM (VALUES
          (v_recipient, v_org, v_client, 'Landing Recipient'),
          (v_peer_client_recipient, v_org, v_peer_client, 'Landing Peer Recipient'),
          (v_other_recipient, v_other_org, v_other_client, 'Landing Other Recipient')
        ) AS recipient(id, organization_id, client_id, name)
    ) AS fixture;

  INSERT INTO public.shipments (id, organization_id, client_id, sender_id, service_type, tracking_number, status, recipient_id, box_count)
  VALUES
    (v_own, v_org, v_client, v_sender, 'delivery', 'LAND-OWN-' || v_tag, 'pending', v_recipient, 1),
    (v_peer_sender_shipment, v_org, v_client, v_peer_sender, 'delivery', 'LAND-PEER-SENDER-' || v_tag, 'pending', v_recipient, 1),
    (v_peer_client_shipment, v_org, v_peer_client, v_peer_client_sender, 'delivery', 'LAND-PEER-CLIENT-' || v_tag, 'pending',
      v_peer_client_recipient, 1),
    (v_other_shipment, v_other_org, v_other_client, v_other_sender, 'delivery', 'LAND-OTHER-' || v_tag, 'pending', v_other_recipient, 1);

  -- sender_user: lands on the list and sees only its own sender's shipments.
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claim.sub', v_sender_user::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_sender_user::text, 'role', 'authenticated')::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  v_config := public.ui_dashboard_config_v1();
  RETURN NEXT ok(
    v_config #> '{landing,portal}' @> '[{"user_types":["sender_user"],"path":"/resources/shipments"}]'::jsonb,
    'sender_user reads its Portal landing through the scope-resolved dashboard config'
  );
  v_list := public.ui_list_resource_v1('shipments', '{}'::jsonb, 50, 0, NULL);
  RETURN NEXT is((v_list->>'total')::int, 1, 'sender_user unfiltered list counts only its own shipment');
  SELECT COALESCE(array_agg((item->>'id')::uuid ORDER BY (item->>'id')::uuid), ARRAY[]::uuid[]) INTO v_ids
    FROM jsonb_array_elements(COALESCE(v_list->'items', '[]'::jsonb)) AS item;
  RETURN NEXT is(v_ids, ARRAY[v_own], 'sender_user unfiltered list returns only its own shipment');
  v_list := public.ui_list_resource_v1('shipments', jsonb_build_object('identifier', 'LAND-OWN-' || v_tag), 50, 0, NULL);
  SELECT COALESCE(array_agg((item->>'id')::uuid ORDER BY (item->>'id')::uuid), ARRAY[]::uuid[]) INTO v_ids
    FROM jsonb_array_elements(COALESCE(v_list->'items', '[]'::jsonb)) AS item;
  RETURN NEXT is(v_ids, ARRAY[v_own], 'sender_user search finds its own shipment');
  v_list := public.ui_list_resource_v1('shipments', jsonb_build_object('identifier', 'LAND-PEER-SENDER-' || v_tag), 50, 0, NULL);
  RETURN NEXT is((v_list->>'total')::int, 0, 'sender_user search cannot reach another sender of the same client');
  v_list := public.ui_list_resource_v1('shipments', jsonb_build_object('identifier', 'LAND-PEER-CLIENT-' || v_tag), 50, 0, NULL);
  RETURN NEXT is((v_list->>'total')::int, 0, 'sender_user search cannot reach another client of the same tenant');
  v_list := public.ui_list_resource_v1('shipments', jsonb_build_object('identifier', 'LAND-OTHER-' || v_tag), 50, 0, NULL);
  RETURN NEXT is((v_list->>'total')::int, 0, 'sender_user search cannot reach another tenant');
  v_list := public.ui_list_resource_v1('shipments', jsonb_build_object('op', 'and', 'rules', jsonb_build_array(
    jsonb_build_object('key', 'tracking_number', 'op', 'eq', 'value', 'LAND-PEER-SENDER-' || v_tag))), 50, 0, NULL);
  RETURN NEXT is((v_list->>'total')::int, 0, 'sender_user exact filter cannot widen past its sender scope');

  -- client_admin: keeps the dashboard and sees only its own client's shipments.
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claim.sub', v_client_admin::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_client_admin::text, 'role', 'authenticated')::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  v_config := public.ui_dashboard_config_v1();
  RETURN NEXT ok(
    NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(COALESCE(v_config #> '{landing,portal}', '[]'::jsonb)) AS rule(value)
       WHERE rule.value->'user_types' ? 'client_admin'
    ),
    'client_admin has no Portal landing rule, so it keeps the dashboard'
  );
  v_list := public.ui_list_resource_v1('shipments', '{}'::jsonb, 50, 0, NULL);
  RETURN NEXT is((v_list->>'total')::int, 2, 'client_admin unfiltered list counts only its own client''s shipments');
  SELECT COALESCE(array_agg((item->>'id')::uuid ORDER BY (item->>'id')::uuid), ARRAY[]::uuid[]) INTO v_ids
    FROM jsonb_array_elements(COALESCE(v_list->'items', '[]'::jsonb)) AS item;
  RETURN NEXT is(
    v_ids,
    (SELECT array_agg(id ORDER BY id) FROM unnest(ARRAY[v_own, v_peer_sender_shipment]) AS id),
    'client_admin unfiltered list returns both senders of its client and nothing else'
  );
  v_list := public.ui_list_resource_v1('shipments', jsonb_build_object('identifier', 'LAND-PEER-SENDER-' || v_tag), 50, 0, NULL);
  SELECT COALESCE(array_agg((item->>'id')::uuid ORDER BY (item->>'id')::uuid), ARRAY[]::uuid[]) INTO v_ids
    FROM jsonb_array_elements(COALESCE(v_list->'items', '[]'::jsonb)) AS item;
  RETURN NEXT is(v_ids, ARRAY[v_peer_sender_shipment], 'client_admin search finds a shipment of its client');
  v_list := public.ui_list_resource_v1('shipments', jsonb_build_object('identifier', 'LAND-PEER-CLIENT-' || v_tag), 50, 0, NULL);
  RETURN NEXT is((v_list->>'total')::int, 0, 'client_admin search cannot reach another client of the same tenant');
  v_list := public.ui_list_resource_v1('shipments', jsonb_build_object('identifier', 'LAND-OTHER-' || v_tag), 50, 0, NULL);
  RETURN NEXT is((v_list->>'total')::int, 0, 'client_admin search cannot reach another tenant');
  v_list := public.ui_list_resource_v1('shipments', jsonb_build_object('op', 'and', 'rules', jsonb_build_array(
    jsonb_build_object('key', 'tracking_number', 'op', 'eq', 'value', 'LAND-PEER-CLIENT-' || v_tag))), 50, 0, NULL);
  RETURN NEXT is((v_list->>'total')::int, 0, 'client_admin exact filter cannot widen past its client scope');

  EXECUTE 'RESET ROLE';
END;
$function$;

SELECT * FROM pg_temp.test_portal_role_landing_own_shipments_v1();

SELECT * FROM finish();

ROLLBACK;
