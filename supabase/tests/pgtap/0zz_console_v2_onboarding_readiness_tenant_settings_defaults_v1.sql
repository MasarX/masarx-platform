-- pgTAP: Console V2 onboarding readiness tenant settings defaults.
-- Proves newly required settings categories are in force for tenants, own or inherited.

SET search_path TO public, pgtap, extensions, pg_temp;

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(7);

SELECT has_function(
  'public',
  'onboarding_readiness_snapshot_v1',
  ARRAY['text', 'uuid'],
  'public.onboarding_readiness_snapshot_v1 exists'
);

CREATE TEMP TABLE pg_temp.tenant_settings_readiness_subject AS
SELECT gen_random_uuid() AS id;

-- A new organization inherits the platform settings.
INSERT INTO public.organizations (id, name, slug)
SELECT id, 'Tenant Settings Readiness Test', 'tenant-settings-readiness-' || id::text
FROM pg_temp.tenant_settings_readiness_subject;

SELECT ok(
  EXISTS (
    SELECT 1
    FROM public.settings_category_registry
    WHERE category = 'support_policy'
      AND requires_global_default IS TRUE
      AND allowed_scopes ? 'tenant'
  ),
  'support_policy is a tenant-allowed required settings default'
);

SELECT ok(
  EXISTS (
    SELECT 1
    FROM public.settings_category_registry
    WHERE category = 'workflow_binding_defaults'
      AND requires_global_default IS TRUE
      AND allowed_scopes ? 'tenant'
  ),
  'workflow_binding_defaults is a tenant-allowed required settings default'
);

SELECT ok(
  NOT EXISTS (
    SELECT 1
    FROM public.organizations o
    CROSS JOIN (
      VALUES
        ('support_policy'),
        ('workflow_binding_defaults')
    ) AS required(category)
    WHERE o.id <> '00000000-0000-0000-0000-000000000000'::uuid
      AND public.resolve_settings(required.category, 'tenant', o.id) IS NULL
  ),
  'support and workflow defaults are in force for all existing organizations'
);

SELECT is(
  public.resolve_settings('support_policy', 'tenant', id)->>'recent_decisions_limit',
  '5',
  'tenant support_policy resolves with the expected decision limit'
)
FROM pg_temp.tenant_settings_readiness_subject;

SELECT is(
  public.resolve_settings('workflow_binding_defaults', 'tenant', id)->>'default_scope_type',
  'tenant',
  'tenant workflow_binding_defaults resolves tenant default scope'
)
FROM pg_temp.tenant_settings_readiness_subject;

WITH readiness AS MATERIALIZED (
  SELECT public.onboarding_readiness_snapshot_v1('tenant', id)
         #> '{settings_defaults,missing_categories}' AS missing_categories
  FROM pg_temp.tenant_settings_readiness_subject
)
SELECT ok(
  jsonb_typeof(missing_categories) = 'array'
  AND NOT (missing_categories ?| ARRAY['support_policy', 'workflow_binding_defaults']),
  'new tenant onboarding readiness reports neither support nor workflow defaults missing'
)
FROM readiness;

SELECT * FROM finish();

ROLLBACK;
