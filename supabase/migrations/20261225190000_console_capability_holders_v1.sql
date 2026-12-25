-- Give each capability a Console screen asks for a role that holds it, or point the screen's action at the
-- capability its server function already checks.
--
-- Capability changes (role definitions in the global access policy and in every copy that still has the role):
--   ops_admin        + automation_marketplace.read, .publish, .install, .upgrade, .manage_connections
--                      The functions keep every one of them inside the caller's own organization. Deciding a
--                      review of a public listing stays with platform staff: ops_admin does not get .review.
--   ops_admin        + comms.write: queue a message about a shipment of the own organization. The
--                      organization must also allow it (communication_policy.allow_operator_initiated_send,
--                      off by default).
--   account_manager  + marketplace.read: the page that holds the marketplace lists this role already reads.
-- fleet_manager holds no marketplace capability and gets none.
-- insights.read and comms.write join the list of known capabilities; insights.read already belongs to ops_admin.
--
-- A role gains a capability only where it still holds the ones named beside it below, so a role that an
-- organization cut down stays as it is, and denials keep winning.
--
-- marketplace.write and settings.write are not held by any role and no function asks for marketplace.write.
-- The eight Console commands that named them now name what the server checks.
--
-- No table, function, policy or grant changes.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path TO public, extensions, pg_temp;

INSERT INTO public.lookup_values (lookup_definition_id, value, label, description, status, metadata)
SELECT ld.id, added.key, added.label, added.description, 'active', added.metadata
  FROM public.lookup_definitions ld
 CROSS JOIN (VALUES
   ('comms.write', 'Comms Write',
    'Queue a message to a shipment''s recipient when the organization allows messages sent by staff.',
    '{"resource":"comms","action":"write"}'::jsonb),
   ('requests.write', 'Requests Write', 'Cancel a waiting background request or try a failed one again.',
    '{"resource":"requests","action":"write"}'::jsonb)
 ) AS added(key, label, description, metadata)
 WHERE ld.category = 'rbac_permission'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

INSERT INTO public.rbac_role_template_permissions (role_template_id, permission_id, metadata)
SELECT template.id, permission.id, jsonb_build_object('seed', TRUE, 'source', 'console_capability_holders_v1')
  FROM public.rbac_role_templates template
  JOIN public.lookup_definitions definition ON definition.category = 'rbac_permission'
  JOIN public.lookup_values permission ON permission.lookup_definition_id = definition.id
   AND permission.organization_id IS NULL AND permission.value IN ('comms.write', 'requests.write')
 WHERE template.key = 'super_admin'
ON CONFLICT (role_template_id, permission_id) DO NOTHING;

DO $grants$
DECLARE
  v_grants CONSTANT jsonb := $json$[
    {"role": "ops_admin", "holds": ["integration_plugins.activate", "workflows.write"],
     "add": ["automation_marketplace.read", "automation_marketplace.publish", "automation_marketplace.install",
             "automation_marketplace.upgrade", "automation_marketplace.manage_connections"]},
    {"role": "ops_admin", "holds": ["shipments.write"], "add": ["comms.write"]},
    {"role": "account_manager", "holds": ["marketplace_requests.read", "marketplace_participants.read"],
     "add": ["marketplace.read"]}
  ]$json$::jsonb;
  v_known CONSTANT jsonb := $json$[
    {"key": "insights.read", "label": "Insights read"},
    {"key": "comms.write", "label": "Comms write"},
    {"key": "requests.write", "label": "Requests write"}
  ]$json$::jsonb;
  v_policy record;
BEGIN
  FOR v_policy IN
    SELECT s.scope_type, s.scope_id, sv.schema_version, sv.value AS old_value,
      jsonb_set(
        sv.value || CASE WHEN jsonb_typeof(sv.value->'capabilities') = 'array' THEN jsonb_build_object(
          'capabilities', (sv.value->'capabilities') || COALESCE((
            SELECT jsonb_agg(known ORDER BY position)
            FROM jsonb_array_elements(v_known) WITH ORDINALITY AS k(known, position)
            WHERE NOT (sv.value->'capabilities') @> jsonb_build_array(jsonb_build_object('key', known->>'key'))
          ), '[]'::jsonb)) ELSE '{}'::jsonb END,
        '{roles}', revised.roles) AS value
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
    CROSS JOIN LATERAL (
      SELECT jsonb_agg(
        CASE WHEN jsonb_typeof(role->'capability_keys') = 'array' THEN jsonb_set(role, '{capability_keys}',
          (role->'capability_keys') || COALESCE((
            SELECT jsonb_agg(capability ORDER BY g.position, a.position)
            FROM jsonb_array_elements(v_grants) WITH ORDINALITY AS g(entry, position)
            CROSS JOIN LATERAL jsonb_array_elements(entry->'add') WITH ORDINALITY AS a(capability, position)
            WHERE entry->>'role' = role->>'key'
              AND (role->'capability_keys') @> (entry->'holds')
              AND NOT (role->'capability_keys') @> capability
          ), '[]'::jsonb)) ELSE role END
        ORDER BY ordinal) AS roles
      FROM jsonb_array_elements(sv.value->'roles') WITH ORDINALITY AS items(role, ordinal)
    ) revised
    WHERE s.category = 'access_control_policy'
      AND jsonb_typeof(sv.value->'roles') = 'array'
      AND revised.roles IS NOT NULL
    ORDER BY s.scope_type, s.scope_id
  LOOP
    IF v_policy.value IS DISTINCT FROM v_policy.old_value THEN
      PERFORM public.upsert_settings_value_v1('access_control_policy', v_policy.scope_type, v_policy.scope_id,
        v_policy.value, 'migration:20261225190000_console_capability_holders_v1.sql', v_policy.schema_version,
        'Give the automation marketplace, staff messages and marketplace pages a role that can use them');
    END IF;
  END LOOP;
END;
$grants$;

DO $commands$
DECLARE
  v_checked CONSTANT jsonb := $json${
    "marketplace.award_offer": ["marketplace.write", "marketplace_awards.write"],
    "marketplace.cancel_award": ["marketplace.write", "marketplace_awards.write"],
    "marketplace.activate_contract": ["marketplace.write", "marketplace_awards.write"],
    "marketplace.renegotiate_contract": ["marketplace.write", "marketplace_awards.write"],
    "marketplace.terminate_contract": ["marketplace.write", "marketplace_awards.write"],
    "marketplace.create_request": ["marketplace.write", "marketplace_requests.write"],
    "marketplace.refresh_reputation": ["marketplace.write", "marketplace_participants.write"],
    "settings.request_change": ["settings.write", "settings.request"]
  }$json$::jsonb;
  v_setting record;
BEGIN
  FOR v_setting IN
    SELECT s.scope_type, s.scope_id, sv.schema_version, sv.value AS old_value,
      jsonb_set(sv.value, '{commands}', (
        SELECT jsonb_agg(CASE WHEN command->>'capability' = v_checked#>>ARRAY[command->>'key', '0']
          THEN jsonb_set(command, '{capability}', v_checked#>ARRAY[command->>'key', '1'])
          ELSE command END ORDER BY ordinal)
        FROM jsonb_array_elements(sv.value->'commands') WITH ORDINALITY AS items(command, ordinal))) AS value
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
    WHERE s.category = 'ui_command_registry'
      AND jsonb_typeof(sv.value->'commands') = 'array' AND jsonb_array_length(sv.value->'commands') > 0
    ORDER BY s.scope_type, s.scope_id
  LOOP
    IF v_setting.value IS DISTINCT FROM v_setting.old_value THEN
      PERFORM public.upsert_settings_value_v1('ui_command_registry', v_setting.scope_type, v_setting.scope_id,
        v_setting.value, 'migration:20261225190000_console_capability_holders_v1.sql', v_setting.schema_version,
        'Name the capability the server checks for eight Console commands');
    END IF;
  END LOOP;
END;
$commands$;

DELETE FROM public.settings_cache
 WHERE cache_key LIKE 'access_control_policy:%' OR cache_key LIKE 'ui_command_registry:%';

COMMIT;
