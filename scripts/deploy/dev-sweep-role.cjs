function ensureTenantRole(query, organizationId, key, capabilities, previousCapabilities = null) {
  // Add or upgrade the role only on the synthetic tenant and preserve inherited policy.
  const patch = JSON.stringify([{ key, capability_keys: capabilities }]);
  const previousRole = previousCapabilities && JSON.stringify({ key, capability_keys: previousCapabilities });
  return query(`
    WITH role_patch AS (
      SELECT COALESCE(scoped.cached_value, '{}'::jsonb)
          || CASE WHEN scoped.cached_value ? 'roles' THEN '{}'::jsonb
                  ELSE '{"roles__merge_strategy":"append"}'::jsonb END
          || jsonb_build_object('roles', CASE WHEN previous.role_index IS NULL
            THEN COALESCE(scoped.cached_value->'roles', '[]'::jsonb) || $2::jsonb
            ELSE jsonb_set(scoped.cached_value->'roles', ARRAY[previous.role_index], $2::jsonb->0)
          END) AS value,
        inherited.schema_version
      FROM public.resolve_access_control_policy_v1('tenant', $1::uuid, false) AS effective
      JOIN public.settings_versions inherited ON inherited.id = effective.settings_version_id
      LEFT JOIN public.settings scoped ON scoped.category = 'access_control_policy'
        AND scoped.scope_type = 'tenant' AND scoped.scope_id = $1::uuid
      LEFT JOIN LATERAL (
        SELECT (min(ordinal) - 1)::text AS role_index
        FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(scoped.cached_value->'roles') = 'array'
            THEN scoped.cached_value->'roles' ELSE '[]'::jsonb END
        ) WITH ORDINALITY AS scoped_role(entry, ordinal)
        WHERE entry->>'key' = $3
        HAVING count(*) = 1 AND bool_and(entry = $4::jsonb)
      ) previous ON true
      WHERE jsonb_typeof(effective.policy->'roles') = 'array'
        AND COALESCE(jsonb_typeof(scoped.cached_value), 'object') = 'object'
        AND COALESCE(jsonb_typeof(scoped.cached_value->'roles'), 'array') = 'array'
        AND (
          SELECT COALESCE(jsonb_agg(entry), '[]'::jsonb)
          FROM jsonb_array_elements(effective.policy->'roles') AS existing(entry)
          WHERE entry->>'key' = $3
        ) = CASE WHEN previous.role_index IS NULL THEN '[]'::jsonb ELSE jsonb_build_array($4::jsonb) END
    )
    SELECT saved.settings_id FROM role_patch
    CROSS JOIN LATERAL public.upsert_settings_value_v1(
      'access_control_policy', 'tenant', $1::uuid, role_patch.value,
      role_patch.schema_version, 'Provision synthetic DEV sweep reader'
    ) AS saved`, [organizationId, patch, key, previousRole], 'tenant_role_write');
}

module.exports = { ensureTenantRole };
