BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT plan(13);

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

CREATE TEMP TABLE export_orgs (id uuid PRIMARY KEY);
INSERT INTO export_orgs VALUES (gen_random_uuid()), (gen_random_uuid());
SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO public.organizations (id, name, slug)
SELECT id, 'Export QA ' || id, 'export-qa-' || id FROM export_orgs;
SELECT set_config('app.organization_onboarding_source', '', true);

SELECT is((SELECT id FROM public.tenant_export_rows_v1((SELECT id FROM export_orgs LIMIT 1), 'organization', NULL, 10)),
  (SELECT id FROM export_orgs LIMIT 1), 'keyset export returns the requested tenant row');
SELECT is((SELECT count(*) FROM public.tenant_export_rows_v1((SELECT id FROM export_orgs OFFSET 1 LIMIT 1), 'organization', NULL, 10)), 1::bigint,
  'a second tenant can only export its own organization row');
SELECT is((public.tenant_export_manifest_v1((SELECT id FROM export_orgs LIMIT 1))) ->> 'manifest_version', '1',
  'manifest version is explicit');
SELECT ok(length((public.tenant_export_manifest_v1((SELECT id FROM export_orgs LIMIT 1))) ->> 'manifest_checksum') = 64,
  'manifest checksum is a deterministic SHA-256 digest');
SELECT is(public.tenant_export_redact_jsonb_v1(
  '{"api_key":"secret","nested":{"password":"hidden","keep":1},"items":[{"token":"hidden","keep":true}]}'::jsonb),
  '{"api_key":"[REDACTED]","nested":{"password":"[REDACTED]","keep":1},"items":[{"token":"[REDACTED]","keep":true}]}'::jsonb,
  'credential-shaped keys are recursively redacted in JSONB');
SELECT ok(position('public.artifacts' IN public.tenant_export_scope_sql_v1(
  (SELECT e FROM public.tenant_export_registry_v1 e WHERE dataset_key = 'storage_objects'), 't')) > 0
  AND position('marketplace_participant_requests' IN public.tenant_export_scope_sql_v1(
  (SELECT e FROM public.tenant_export_registry_v1 e WHERE dataset_key = 'storage_objects'), 't')) > 0,
  'Storage scope includes canonical artifacts and driver application objects');
SELECT ok(position('redacted_columns' IN pg_get_functiondef('public.tenant_export_manifest_v1(uuid)'::regprocedure)) > 0
  AND position('transform' IN pg_get_functiondef('public.tenant_export_manifest_v1(uuid)'::regprocedure)) > 0,
  'manifest checksum binds redaction and transform metadata');

SELECT * FROM finish();
ROLLBACK;
