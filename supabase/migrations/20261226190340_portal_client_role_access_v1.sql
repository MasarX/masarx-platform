-- What the default client and sender roles may do in the Portal, now that every function behind it is scoped.
-- Each key is limited by its functions to the caller's own client or sender. No role gains a staff capability:
-- cod.read, settlements.read, billing.read, shipments.write and customer_shipment_changes.write stay with staff.
-- The prior release keeps working: it never reads the new keys, and support.* only opens screens it already has.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

INSERT INTO public.lookup_values (lookup_definition_id, value, label, description, status, metadata)
SELECT ld.id, permission.value, permission.label, permission.description, 'active', permission.metadata
  FROM public.lookup_definitions ld
 CROSS JOIN (VALUES
   ('client_statements.read', 'Client Statements Read',
    'See cash collected and payout statements of the caller''s own client or sender.',
    '{"resource":"client_statements","action":"read"}'::jsonb),
   ('client_invoices.read', 'Client Invoices Read',
    'See invoices issued to the caller''s own client or sender. Drafts are not included.',
    '{"resource":"client_invoices","action":"read"}'::jsonb),
   ('pickups.request', 'Pickups Request',
    'Ask for a pickup and change its time in the caller''s own client or sender scope.',
    '{"resource":"pickups","action":"request"}'::jsonb)
 ) AS permission(value, label, description, metadata)
 WHERE ld.category = 'rbac_permission'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

INSERT INTO public.rbac_role_template_permissions (role_template_id, permission_id, metadata)
SELECT template.id, permission.id, jsonb_build_object('seed', TRUE, 'source', 'portal_client_role_access_v1')
  FROM public.rbac_role_templates template
  JOIN public.lookup_definitions definition ON definition.category = 'rbac_permission'
  JOIN public.lookup_values permission ON permission.lookup_definition_id = definition.id
   AND permission.organization_id IS NULL
   AND permission.value IN ('client_statements.read', 'client_invoices.read', 'pickups.request')
 WHERE template.key = 'super_admin'
ON CONFLICT (role_template_id, permission_id) DO NOTHING;

DO $grant_portal_access$
DECLARE
  v_actor CONSTANT TEXT := 'migration:20261226190340_portal_client_role_access_v1.sql';
  v_shared CONSTANT JSONB := '["support.read","support.write","client_statements.read","client_invoices.read","pickups.request"]';
  v_labels CONSTANT JSONB := '{"client_statements.read":"Client statements read","client_invoices.read":"Client invoices read","pickups.request":"Pickups request"}';
  v_row RECORD;
  v_value JSONB;
  v_entry JSONB;
  v_keys JSONB;
  v_key TEXT;
  v_label TEXT;
  v_next_roles JSONB;
BEGIN
  FOR v_row IN
    SELECT s.scope_type, s.scope_id, sv.value, COALESCE(sv.schema_version, 1) AS schema_version
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id
     WHERE s.category = 'access_control_policy'
       AND jsonb_typeof(sv.value) = 'object'
     ORDER BY s.scope_type, s.scope_id
  LOOP
    v_value := v_row.value;
    -- Only rows that define one of these roles carry its capability list.
    IF jsonb_typeof(v_value->'roles') IS DISTINCT FROM 'array' OR NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_value->'roles') AS role_item
       WHERE role_item->>'key' IN ('sender_user', 'client_admin')
    ) THEN
      CONTINUE;
    END IF;

    v_next_roles := '[]'::jsonb;
    FOR v_entry IN SELECT role_item FROM jsonb_array_elements(v_value->'roles') AS role_item LOOP
      IF v_entry->>'key' IN ('sender_user', 'client_admin') THEN
        v_keys := CASE
          WHEN jsonb_typeof(v_entry->'capability_keys') = 'array' THEN v_entry->'capability_keys'
          ELSE '[]'::jsonb
        END;
        FOR v_key IN SELECT jsonb_array_elements_text(
          v_shared || CASE WHEN v_entry->>'key' = 'client_admin' THEN '["customer_shipment_changes.request"]'::jsonb ELSE '[]'::jsonb END
        ) LOOP
          IF NOT (v_keys ? v_key) THEN
            v_keys := v_keys || to_jsonb(v_key);
          END IF;
        END LOOP;
        v_entry := jsonb_set(v_entry, '{capability_keys}', v_keys, TRUE);
      END IF;
      v_next_roles := v_next_roles || jsonb_build_array(v_entry);
    END LOOP;
    v_value := jsonb_set(v_value, '{roles}', v_next_roles, TRUE);

    IF jsonb_typeof(v_value->'capabilities') = 'array' THEN
      FOR v_key, v_label IN SELECT * FROM jsonb_each_text(v_labels) LOOP
        IF NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(v_value->'capabilities') AS item WHERE item->>'key' = v_key
        ) THEN
          v_value := jsonb_set(v_value, '{capabilities}',
            v_value->'capabilities' || jsonb_build_array(jsonb_build_object('key', v_key, 'label', v_label)), TRUE);
        END IF;
      END LOOP;
    END IF;

    IF v_value IS DISTINCT FROM v_row.value THEN
      PERFORM public.upsert_settings_value_v1(
        'access_control_policy', v_row.scope_type, v_row.scope_id, v_value, v_actor, v_row.schema_version,
        'Give clients and senders their own support cases, statements, invoices, pickups and change requests'
      );
    END IF;
  END LOOP;
END;
$grant_portal_access$;

COMMIT;
