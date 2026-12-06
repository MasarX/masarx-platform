// Onboarding routes hold provider references, and plugin bindings identify which routes the fixture owns.
export const deleteFixtureOrganization = `
  WITH deleted_routes AS (
    DELETE FROM public.api_routes AS route
    USING public.integration_plugin_bindings AS binding
     WHERE binding.organization_id = $1::uuid
       AND binding.binding_type = 'api_route'
       AND binding.runtime_resource_type = 'api_routes'
       AND binding.runtime_resource_id = route.id
       AND binding.scope_type = route.scope_type
       AND binding.scope_id = route.scope_id
       AND route.managed_by = 'integration_plugin'
    RETURNING route.id, route.pack_id
  ), deleted_route_packs AS (
    DELETE FROM public.api_route_packs AS pack
     WHERE pack.managed_by = 'integration_plugin'
       AND pack.id IN (SELECT pack_id FROM deleted_routes)
       AND NOT EXISTS (
         SELECT 1 FROM public.api_routes AS route
          WHERE route.pack_id = pack.id
            AND route.id NOT IN (SELECT id FROM deleted_routes)
       )
  ), deleted_sources AS (
    DELETE FROM public.webhook_sources
     WHERE organization_id = $1::uuid AND managed_by = 'integration_plugin'
  ), deleted_mappings AS (
    DELETE FROM public.mapping_configs
     WHERE organization_id = $1::uuid AND managed_by = 'integration_plugin'
  ), deleted_providers AS (
    DELETE FROM public.providers
     WHERE organization_id = $1::uuid
       AND (metadata @> '{"onboarding":{"auto_provisioned":true}}'::jsonb
         OR metadata->>'managed_by' = 'integration_plugin')
  )
  DELETE FROM public.organizations WHERE id = $1::uuid
  RETURNING id::text
`;
