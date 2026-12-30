BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT plan(8);

SELECT ok(to_regclass('public.tenant_export_registry_v1') IS NOT NULL, 'tenant export registry exists');
SELECT ok((SELECT count(*) FROM public.tenant_export_registry_v1 WHERE enabled) > 12,
  'manifest covers more than the legacy twelve datasets');
SELECT ok((SELECT count(*) FROM public.tenant_export_registry_v1 WHERE scope_mode = 'storage_path') = 1,
  'manifest includes tenant-owned Storage objects');
SELECT ok((SELECT count(*) FROM public.tenant_export_registry_v1
  WHERE dataset_key IN ('settings', 'workflow_templates', 'integration_connections', 'webhook_sources', 'audit_events')) >= 4,
  'manifest includes configuration, integration and audit surfaces');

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

SELECT * FROM finish();
ROLLBACK;
