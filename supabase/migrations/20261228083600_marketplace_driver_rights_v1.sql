-- A company's own drivers could answer awards, bid, change the company's marketplace profile and create work packages,
-- because the driver role held the marketplace write rights. Those rights exist for independent drivers: an approved
-- freelancer_driver application makes the applicant the only user of their own organization, as user type driver.
--
-- The write rights move to a new role, independent_driver. Only a driver whose approved application created their
-- place in their current organization gets it. Read rights stay with driver.
--
-- Rollback: put back resolve_role_keys_v1 from 202601022113, which runs with the caller's rights, then its EXECUTE grants
-- to anon and authenticated, and the previous access_control_policy versions.
BEGIN;
SET LOCAL lock_timeout = '30s';

CREATE OR REPLACE FUNCTION public.resolve_role_keys_v1(p_policy jsonb, p_user_id uuid, p_user_type text)
 RETURNS text[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 STABLE
 SET search_path = public, extensions, pg_temp
AS $function$
DECLARE
  v_roles JSONB;
  v_keys TEXT[] := ARRAY[]::text[];
BEGIN
  IF p_policy IS NULL OR p_user_id IS NULL THEN
    RETURN v_keys;
  END IF;

  v_roles := p_policy #> ARRAY['assignments','user_id', p_user_id::text];
  IF v_roles IS NULL OR jsonb_typeof(v_roles) <> 'array' THEN
    v_roles := p_policy #> ARRAY['assignments','user_type', COALESCE(p_user_type, '')];
  END IF;

  IF v_roles IS NOT NULL AND jsonb_typeof(v_roles) = 'array' THEN
    SELECT COALESCE(array_agg(DISTINCT value), ARRAY[]::text[]) INTO v_keys
    FROM jsonb_array_elements_text(v_roles);
  ELSIF p_user_type IS NOT NULL AND btrim(p_user_type) <> '' THEN
    v_keys := ARRAY[p_user_type];
  END IF;

  IF p_user_type = 'driver' AND 'driver' = ANY (v_keys) AND NOT ('independent_driver' = ANY (v_keys)) AND EXISTS (
    SELECT 1
      FROM public.marketplace_participant_requests r
      JOIN public.users u ON u.id = r.approved_user_id AND u.organization_id = r.approved_organization_id
     WHERE r.approved_user_id = p_user_id
       AND r.requested_participant_type_key = 'freelancer_driver'
       AND r.status = 'approved'
       AND NOT EXISTS (SELECT 1 FROM public.users other_user WHERE other_user.organization_id = r.approved_organization_id AND other_user.id <> r.approved_user_id)
  ) THEN
    v_keys := v_keys || 'independent_driver'::text;
  END IF;

  RETURN v_keys;
END;
$function$;

-- The function now reads as its owner and checks no caller. Only checked definer functions and service_role call it.
REVOKE EXECUTE ON FUNCTION public.resolve_role_keys_v1(jsonb, uuid, text) FROM anon, authenticated;

-- The platform policy, and every stored copy whose driver role still holds all four rights as shipped. A copy where
-- someone already changed them stays as it is.
DO $move_marketplace_rights$
DECLARE
  v_rights CONSTANT TEXT[] := ARRAY['marketplace_awards.write', 'marketplace_offers.write',
    'marketplace_participants.write', 'marketplace_work_packages.write'];
  v_policy RECORD;
BEGIN
  FOR v_policy IN
    SELECT s.scope_type, s.scope_id, COALESCE(sv.schema_version, 1) AS schema_version,
           jsonb_set(sv.value, '{roles}', revised.roles || CASE
             WHEN sv.value->'roles' @> '[{"key":"independent_driver"}]' THEN '[]'::jsonb
             ELSE jsonb_build_array(jsonb_build_object(
               'key', 'independent_driver', 'label', 'Independent driver', 'capability_keys', to_jsonb(v_rights)))
           END) AS value
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
      CROSS JOIN LATERAL (
        SELECT jsonb_agg(CASE WHEN role->>'key' = 'driver'
                 THEN jsonb_set(role, '{capability_keys}', (role->'capability_keys') - v_rights)
                 ELSE role END ORDER BY position) AS roles
          FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(sv.value->'roles') = 'array' THEN sv.value->'roles' ELSE '[]'::jsonb END
          ) WITH ORDINALITY AS items(role, position)
      ) revised
     WHERE s.category = 'access_control_policy'
       AND EXISTS (
         SELECT 1 FROM jsonb_array_elements(
           CASE WHEN jsonb_typeof(sv.value->'roles') = 'array' THEN sv.value->'roles' ELSE '[]'::jsonb END) role
          WHERE role->>'key' = 'driver' AND role->'capability_keys' ?& v_rights)
     ORDER BY s.scope_type, s.scope_id
  LOOP
    PERFORM public.upsert_settings_value_v1(
      'access_control_policy', v_policy.scope_type, v_policy.scope_id, v_policy.value,
      'migration:20261228083600_marketplace_driver_rights_v1.sql', v_policy.schema_version,
      'Move marketplace write rights from drivers to independent drivers');
  END LOOP;
END;
$move_marketplace_rights$;

DELETE FROM public.settings_cache WHERE cache_key LIKE 'access_control_policy:%';

COMMIT;
