// Onboarding creates provider defaults and plugin resources with non-cascading organization references.
export const deleteFixtureOrganization = `
  WITH deleted_sources AS (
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
