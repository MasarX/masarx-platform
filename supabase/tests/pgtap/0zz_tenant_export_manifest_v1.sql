BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT plan(35);

SELECT ok(to_regclass('public.tenant_export_registry_v1') IS NOT NULL, 'tenant export registry exists');
SELECT ok((SELECT count(*) FROM public.tenant_export_registry_v1 WHERE enabled) > 12,
  'manifest covers more than the legacy twelve datasets');
SELECT ok((SELECT count(*) FROM public.tenant_export_registry_v1 WHERE scope_mode = 'storage_path') = 1,
  'manifest includes tenant-owned Storage objects');
SELECT ok((SELECT count(*) FROM public.tenant_export_registry_v1
  WHERE dataset_key IN ('settings', 'workflow_templates', 'integration_connections', 'webhook_sources', 'audit_events')) >= 4,
  'manifest includes configuration, integration and audit surfaces');
SELECT ok((SELECT scope_mode FROM public.tenant_export_registry_v1 WHERE dataset_key = 'provider_auth_configs') = 'relation',
  'provider credentials follow owner organization or provider organization scope');
SELECT ok((SELECT 'runtime_auth_config_id' <> ALL(redacted_columns)
  FROM public.tenant_export_registry_v1 WHERE dataset_key = 'integration_connections'),
  'integration connection credential references remain in the export graph');
SELECT ok((SELECT scope_mode FROM public.tenant_export_registry_v1 WHERE dataset_key = 'operation_templates') = 'relation',
  'operation templates are registered through provider ownership');
SELECT ok((SELECT count(*) FROM public.tenant_export_registry_v1
  WHERE dataset_key IN ('mapping_configs', 'rate_limits', 'provider_pricing', 'provider_health_metrics', 'circuit_breaker_state')) = 5,
  'provider-owned configuration and runtime tables are registered');

CREATE TEMP TABLE export_orgs (id uuid PRIMARY KEY);
INSERT INTO export_orgs VALUES (gen_random_uuid()), (gen_random_uuid());
SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO public.organizations (id, name, slug)
SELECT id, 'Export QA ' || id, 'export-qa-' || id FROM export_orgs;
SELECT set_config('app.organization_onboarding_source', '', true);

CREATE TEMP TABLE export_provider_rows (
  organization_id uuid,
  provider_id uuid,
  auth_id uuid,
  foreign_auth_id uuid,
  mapping_id uuid,
  unreferenced_mapping_id uuid,
  rate_limit_id uuid,
  pricing_id uuid,
  health_id uuid,
  breaker_id uuid
);
INSERT INTO export_provider_rows
SELECT id, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid()
FROM export_orgs;
INSERT INTO public.providers (id, organization_id, name, provider_type, metadata)
SELECT provider_id, organization_id, 'Export Provider ' || provider_id, 'delivery',
  '{"nested":{"api_key":"provider-secret","keep":true}}'::jsonb
FROM export_provider_rows;
INSERT INTO public.provider_auth_configs (id, provider_id, auth_type, credentials, owner_organization_id)
SELECT auth_id, provider_id, 'api_key', '{"apiKey":"synthetic-secret"}'::jsonb, organization_id
FROM export_provider_rows;
INSERT INTO public.provider_auth_configs (id, provider_id, auth_type, credentials, owner_organization_id)
SELECT foreign_auth_id, provider_id, 'api_key', '{"apiKey":"foreign-owner-secret"}'::jsonb,
  (SELECT id FROM export_orgs OFFSET 1 LIMIT 1)
FROM export_provider_rows LIMIT 1;
INSERT INTO public.mapping_configs (id, mapping_type, mapping_key, mapping_config)
SELECT mapping_id, 'provider_response', 'tenant-export-' || mapping_id, '{"rules":[]}'::jsonb
FROM export_provider_rows
UNION ALL
SELECT unreferenced_mapping_id, 'provider_response', 'tenant-export-unreferenced-' || unreferenced_mapping_id, '{"rules":[]}'::jsonb
FROM export_provider_rows;
UPDATE public.mapping_configs mc
SET organization_id = e.organization_id
FROM export_provider_rows e
WHERE mc.id IN (e.mapping_id, e.unreferenced_mapping_id);
INSERT INTO public.operation_templates (provider_id, operation_name, method, url_template, mapping_config_id)
SELECT provider_id, 'tenant_export_operation', 'POST', 'https://example.invalid/export', mapping_id
FROM export_provider_rows;
INSERT INTO public.rate_limits (id, provider_id, window_type, window_size, max_requests, backoff_strategy)
SELECT rate_limit_id, provider_id, 'minute', 1, 10, 'linear' FROM export_provider_rows;
INSERT INTO public.provider_pricing (id, provider_id, operation_name, unit_type, cost_per_unit_sar, effective_from)
SELECT pricing_id, provider_id, 'tenant_export_operation', 'api_call', 1.0, current_date FROM export_provider_rows;
INSERT INTO public.provider_health_metrics (id, provider_id, operation_name, time_bucket)
SELECT health_id, provider_id, 'tenant_export_operation', statement_timestamp() FROM export_provider_rows;
INSERT INTO public.circuit_breaker_state (id, provider_id, operation_name)
SELECT breaker_id, provider_id, 'tenant_export_operation' FROM export_provider_rows;

CREATE TEMP TABLE export_settings (organization_id uuid, version_id uuid, setting_id uuid);
INSERT INTO export_settings VALUES ((SELECT id FROM export_orgs LIMIT 1), gen_random_uuid(), gen_random_uuid());
INSERT INTO public.settings_versions (id, category, scope_type, scope_id, version, value, approved_at)
SELECT version_id, 'tenant_export_redaction', 'tenant', organization_id, 1,
  '{"nested":{"api_key":"secret","password":"hidden"}}'::jsonb, statement_timestamp()
FROM export_settings;
INSERT INTO public.settings (id, category, scope_type, scope_id, settings_version_id, cached_value)
SELECT setting_id, 'tenant_export_redaction', 'tenant', organization_id, version_id,
  '{"nested":{"api_key":"secret","token":"hidden"}}'::jsonb
FROM export_settings;

-- Workflow runs can identify their tenant in the current context shape, the legacy
-- payload shape, or only through the tenant/client/sender scope of their template.
CREATE TEMP TABLE export_workflow_rows (
  organization_id uuid NOT NULL,
  client_id uuid NOT NULL,
  sender_id uuid NOT NULL,
  direct_template_id uuid NOT NULL,
  client_template_id uuid NOT NULL,
  sender_template_id uuid NOT NULL,
  direct_run_id uuid NOT NULL,
  legacy_run_id uuid NOT NULL,
  tenant_template_run_id uuid NOT NULL,
  client_template_run_id uuid NOT NULL,
  sender_template_run_id uuid NOT NULL
);
INSERT INTO export_workflow_rows
SELECT o.id, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
  gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid()
FROM export_orgs o;
INSERT INTO public.clients (id, organization_id, name, slug, status)
SELECT client_id, organization_id, 'Workflow Export Client ' || client_id, 'workflow-export-' || client_id, 'active'
FROM export_workflow_rows;
INSERT INTO public.senders (id, client_id, name, status)
SELECT sender_id, client_id, 'Workflow Export Sender ' || sender_id, 'active'
FROM export_workflow_rows;
CREATE TEMP TABLE export_workflow_global_template (id uuid PRIMARY KEY);
INSERT INTO export_workflow_global_template VALUES (gen_random_uuid());
INSERT INTO public.workflow_templates (id, name, version, status, scope_type, scope_id)
SELECT id, 'workflow-export-global', 1, 'active', 'global', NULL
FROM export_workflow_global_template
UNION ALL
SELECT direct_template_id, 'workflow-export-tenant-' || organization_id, 1, 'active', 'tenant', organization_id
FROM export_workflow_rows
UNION ALL
SELECT client_template_id, 'workflow-export-client-' || client_id, 1, 'active', 'client', client_id
FROM export_workflow_rows
UNION ALL
SELECT sender_template_id, 'workflow-export-sender-' || sender_id, 1, 'active', 'sender', sender_id
FROM export_workflow_rows;
INSERT INTO public.workflow_runs (id, workflow_template_id, workflow_template_version, entry_point, workflow_status, context)
SELECT direct_run_id, (SELECT id FROM export_workflow_global_template), 1, 'manual', 'pending', jsonb_build_object('organization_id', organization_id)
FROM export_workflow_rows
UNION ALL
SELECT legacy_run_id, (SELECT id FROM export_workflow_global_template), 1, 'manual', 'pending', jsonb_build_object('payload', jsonb_build_object('organization_id', organization_id))
FROM export_workflow_rows
UNION ALL
SELECT tenant_template_run_id, direct_template_id, 1, 'manual', 'pending', '{}'::jsonb
FROM export_workflow_rows
UNION ALL
SELECT client_template_run_id, client_template_id, 1, 'manual', 'pending', '{}'::jsonb
FROM export_workflow_rows
UNION ALL
SELECT sender_template_run_id, sender_template_id, 1, 'manual', 'pending', '{}'::jsonb
FROM export_workflow_rows;

SELECT is((SELECT id FROM public.tenant_export_rows_v1((SELECT id FROM export_orgs LIMIT 1), 'organization', NULL, 10)),
  (SELECT id FROM export_orgs LIMIT 1), 'keyset export returns the requested tenant row');
SELECT is((SELECT count(*) FROM public.tenant_export_rows_v1((SELECT id FROM export_orgs OFFSET 1 LIMIT 1), 'organization', NULL, 10)), 1::bigint,
  'a second tenant can only export its own organization row');
SELECT is((public.tenant_export_manifest_v1((SELECT id FROM export_orgs LIMIT 1))) ->> 'manifest_version', '1',
  'manifest version is explicit');
SELECT ok(length((public.tenant_export_manifest_v1((SELECT id FROM export_orgs LIMIT 1))) ->> 'manifest_checksum') = 64,
  'manifest checksum is a deterministic SHA-256 digest');
SELECT is(public.tenant_export_redact_jsonb_v1(
  '{"api_key":"secret","apiKey":"secret","api-key":"secret","privateKey":"secret","nested":{"password":"hidden","keep":1},"items":[{"token":"hidden","keep":true}]}'::jsonb),
  '{"api_key":"[REDACTED]","apiKey":"[REDACTED]","api-key":"[REDACTED]","privateKey":"[REDACTED]","nested":{"password":"[REDACTED]","keep":1},"items":[{"token":"[REDACTED]","keep":true}]}'::jsonb,
  'credential-shaped keys are recursively redacted in JSONB');
SELECT ok(position('public.artifacts' IN public.tenant_export_scope_sql_v1(
  (SELECT e FROM public.tenant_export_registry_v1 e WHERE dataset_key = 'storage_objects'), 't')) > 0
  AND position('marketplace_participant_requests' IN public.tenant_export_scope_sql_v1(
  (SELECT e FROM public.tenant_export_registry_v1 e WHERE dataset_key = 'storage_objects'), 't')) > 0,
  'Storage scope includes canonical artifacts and driver application objects');
SELECT is((SELECT r.row_data #>> '{cached_value,nested,api_key}'
  FROM public.tenant_export_rows_v1((SELECT organization_id FROM export_settings), 'settings', NULL, 10) r
  WHERE r.id = (SELECT setting_id FROM export_settings)), '[REDACTED]',
  'authorized settings export succeeds and redacts nested cached credentials');
SELECT is((SELECT r.row_data #>> '{value,nested,password}'
  FROM public.tenant_export_rows_v1((SELECT organization_id FROM export_settings), 'settings_versions', NULL, 10) r
  WHERE r.id = (SELECT version_id FROM export_settings)), '[REDACTED]',
  'settings version export redacts nested credential values');
SELECT ok(position('parent.scope_type = ''client''' IN public.tenant_export_scope_sql_v1(
  (SELECT e FROM public.tenant_export_registry_v1 e WHERE dataset_key = 'workflow_template_steps'), 't')) > 0
  AND position('parent.scope_type = ''sender''' IN public.tenant_export_scope_sql_v1(
  (SELECT e FROM public.tenant_export_registry_v1 e WHERE dataset_key = 'workflow_template_steps'), 't')) > 0,
  'workflow step export follows client and sender workflow parents');
SELECT ok(position('payload,organization_id' IN public.tenant_export_scope_sql_v1(
  (SELECT e FROM public.tenant_export_registry_v1 e WHERE dataset_key = 'workflow_runs'), 't')) > 0
  AND position('organization_id' IN public.tenant_export_scope_sql_v1(
    (SELECT e FROM public.tenant_export_registry_v1 e WHERE dataset_key = 'workflow_runs'), 't')) > 0
  AND position('workflow_templates' IN public.tenant_export_scope_sql_v1(
  (SELECT e FROM public.tenant_export_registry_v1 e WHERE dataset_key = 'workflow_runs'), 't')) > 0,
  'workflow run export follows legacy payload and template ownership');
SELECT is((SELECT count(*) FROM public.tenant_export_rows_v1((SELECT organization_id FROM export_workflow_rows LIMIT 1), 'workflow_runs', NULL, 100)
  WHERE id IN ((SELECT direct_run_id FROM export_workflow_rows LIMIT 1),
              (SELECT legacy_run_id FROM export_workflow_rows LIMIT 1))), 2::bigint,
  'workflow runs with direct and legacy context ownership export for their tenant');
SELECT is((SELECT count(*) FROM public.tenant_export_rows_v1((SELECT organization_id FROM export_workflow_rows LIMIT 1), 'workflow_runs', NULL, 100)
  WHERE id IN ((SELECT tenant_template_run_id FROM export_workflow_rows LIMIT 1),
              (SELECT client_template_run_id FROM export_workflow_rows LIMIT 1),
              (SELECT sender_template_run_id FROM export_workflow_rows LIMIT 1))), 3::bigint,
  'workflow runs with tenant, client and sender template ownership export for their tenant');
SELECT is((SELECT count(*) FROM public.tenant_export_rows_v1((SELECT organization_id FROM export_workflow_rows LIMIT 1), 'workflow_runs', NULL, 100)
  WHERE id IN ((SELECT direct_run_id FROM export_workflow_rows OFFSET 1 LIMIT 1),
              (SELECT legacy_run_id FROM export_workflow_rows OFFSET 1 LIMIT 1),
              (SELECT tenant_template_run_id FROM export_workflow_rows OFFSET 1 LIMIT 1),
              (SELECT client_template_run_id FROM export_workflow_rows OFFSET 1 LIMIT 1),
              (SELECT sender_template_run_id FROM export_workflow_rows OFFSET 1 LIMIT 1))), 0::bigint,
  'workflow runs owned by another tenant stay out of the export');
SELECT ok(position('public.providers' IN public.tenant_export_scope_sql_v1(
  (SELECT e FROM public.tenant_export_registry_v1 e WHERE dataset_key = 'operation_templates'), 't')) > 0,
  'operation template export follows provider integration ownership');
SELECT ok(position('public.operation_templates' IN public.tenant_export_scope_sql_v1(
  (SELECT e FROM public.tenant_export_registry_v1 e WHERE dataset_key = 'mapping_configs'), 't')) > 0,
  'mapping config export follows provider operation ownership');
SELECT is((SELECT r.row_data #>> '{metadata,nested,api_key}'
  FROM public.tenant_export_rows_v1((SELECT organization_id FROM export_provider_rows LIMIT 1), 'providers', NULL, 10) r
  WHERE r.id = (SELECT provider_id FROM export_provider_rows LIMIT 1)), '[REDACTED]',
  'tenant export recursively redacts credential keys in general JSONB columns');
SELECT is((SELECT count(*) FROM public.tenant_export_rows_v1((SELECT organization_id FROM export_provider_rows LIMIT 1), 'provider_auth_configs', NULL, 10)
  WHERE id = (SELECT auth_id FROM export_provider_rows LIMIT 1)), 1::bigint,
  'provider credentials export for their explicit owner');
SELECT is((SELECT count(*) FROM public.tenant_export_rows_v1((SELECT organization_id FROM export_provider_rows OFFSET 1 LIMIT 1), 'provider_auth_configs', NULL, 10)
  WHERE id = (SELECT auth_id FROM export_provider_rows LIMIT 1)), 0::bigint,
  'provider credentials never export to a different provider tenant');
SELECT is((SELECT count(*) FROM public.tenant_export_rows_v1((SELECT organization_id FROM export_provider_rows LIMIT 1), 'provider_auth_configs', NULL, 10)
  WHERE id = (SELECT foreign_auth_id FROM export_provider_rows LIMIT 1)), 0::bigint,
  'provider credentials owned by another tenant stay out of the provider tenant export');
SELECT is((SELECT count(*) FROM public.tenant_export_rows_v1((SELECT organization_id FROM export_provider_rows OFFSET 1 LIMIT 1), 'provider_auth_configs', NULL, 10)
  WHERE id = (SELECT foreign_auth_id FROM export_provider_rows LIMIT 1)), 1::bigint,
  'provider credentials export to their explicit owner tenant');
SELECT ok(
  (SELECT count(*) FROM public.tenant_export_rows_v1((SELECT organization_id FROM export_provider_rows LIMIT 1), 'rate_limits', NULL, 10)
    WHERE id = (SELECT rate_limit_id FROM export_provider_rows LIMIT 1)) = 1
  AND (SELECT count(*) FROM public.tenant_export_rows_v1((SELECT organization_id FROM export_provider_rows OFFSET 1 LIMIT 1), 'rate_limits', NULL, 10)
    WHERE id = (SELECT rate_limit_id FROM export_provider_rows LIMIT 1)) = 0,
  'rate limit export is tenant-isolated through providers');
SELECT ok(
  (SELECT count(*) FROM public.tenant_export_rows_v1((SELECT organization_id FROM export_provider_rows LIMIT 1), 'provider_pricing', NULL, 10)
    WHERE id = (SELECT pricing_id FROM export_provider_rows LIMIT 1)) = 1
  AND (SELECT count(*) FROM public.tenant_export_rows_v1((SELECT organization_id FROM export_provider_rows OFFSET 1 LIMIT 1), 'provider_pricing', NULL, 10)
    WHERE id = (SELECT pricing_id FROM export_provider_rows LIMIT 1)) = 0,
  'provider pricing export is tenant-isolated through providers');
SELECT ok(
  (SELECT count(*) FROM public.tenant_export_rows_v1((SELECT organization_id FROM export_provider_rows LIMIT 1), 'provider_health_metrics', NULL, 10)
    WHERE id = (SELECT health_id FROM export_provider_rows LIMIT 1)) = 1
  AND (SELECT count(*) FROM public.tenant_export_rows_v1((SELECT organization_id FROM export_provider_rows OFFSET 1 LIMIT 1), 'provider_health_metrics', NULL, 10)
    WHERE id = (SELECT health_id FROM export_provider_rows LIMIT 1)) = 0,
  'provider health export is tenant-isolated through providers');
SELECT ok(
  (SELECT count(*) FROM public.tenant_export_rows_v1((SELECT organization_id FROM export_provider_rows LIMIT 1), 'circuit_breaker_state', NULL, 10)
    WHERE id = (SELECT breaker_id FROM export_provider_rows LIMIT 1)) = 1
  AND (SELECT count(*) FROM public.tenant_export_rows_v1((SELECT organization_id FROM export_provider_rows OFFSET 1 LIMIT 1), 'circuit_breaker_state', NULL, 10)
    WHERE id = (SELECT breaker_id FROM export_provider_rows LIMIT 1)) = 0,
  'circuit breaker export is tenant-isolated through providers');
SELECT ok(
  (SELECT count(*) FROM public.tenant_export_rows_v1((SELECT organization_id FROM export_provider_rows LIMIT 1), 'mapping_configs', NULL, 10)
    WHERE id = (SELECT mapping_id FROM export_provider_rows LIMIT 1)) = 1
  AND (SELECT count(*) FROM public.tenant_export_rows_v1((SELECT organization_id FROM export_provider_rows OFFSET 1 LIMIT 1), 'mapping_configs', NULL, 10)
    WHERE id = (SELECT mapping_id FROM export_provider_rows LIMIT 1)) = 0,
  'mapping config export is tenant-isolated through provider relationships');
SELECT ok(
  (SELECT count(*) FROM public.tenant_export_rows_v1((SELECT organization_id FROM export_provider_rows LIMIT 1), 'mapping_configs', NULL, 10)
    WHERE id = (SELECT unreferenced_mapping_id FROM export_provider_rows LIMIT 1)) = 1
  AND (SELECT count(*) FROM public.tenant_export_rows_v1((SELECT organization_id FROM export_provider_rows OFFSET 1 LIMIT 1), 'mapping_configs', NULL, 10)
    WHERE id = (SELECT unreferenced_mapping_id FROM export_provider_rows LIMIT 1)) = 0,
  'directly owned unreferenced mapping configs remain tenant-isolated');
SELECT ok(position('redacted_columns' IN pg_get_functiondef('public.tenant_export_manifest_v1(uuid)'::regprocedure)) > 0
  AND position('transform' IN pg_get_functiondef('public.tenant_export_manifest_v1(uuid)'::regprocedure)) > 0,
  'manifest checksum binds redaction and transform metadata');

SELECT * FROM finish();
ROLLBACK;
