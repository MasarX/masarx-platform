BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();

SELECT ok(has_function_privilege('authenticated', fn, 'EXECUTE') AND NOT has_function_privilege('anon', fn, 'EXECUTE'),
  fn || ' is for signed-in users only')
FROM unnest(ARRAY['api.tenant_export_manifest_v1()', 'api.tenant_export_page_v2(text,text,integer)']) fn;
SELECT ok(prosecdef AND provolatile = 's' AND NOT EXISTS (
  SELECT FROM unnest(ARRAY['anon','authenticated','service_role']) role_name WHERE has_function_privilege(role_name, oid, 'EXECUTE')),
  'only the audited wrapper can expose the stable account core to callers')
FROM pg_proc WHERE oid = 'public.ui_tenant_account_core_v1()'::regprocedure;
SELECT is(provolatile::text, 'v', oid::regprocedure || ' remains volatile for read audits')
FROM pg_proc WHERE oid IN ('public.ui_tenant_account_v1()'::regprocedure, 'api.ui_tenant_account_v1()'::regprocedure);

SELECT ok(to_regclass('public.tenant_export_registry_v1') IS NOT NULL, 'tenant export registry exists');
SELECT ok((SELECT count(*) FROM public.tenant_export_registry_v1 WHERE enabled) > 12,
  'manifest covers more than the legacy twelve datasets');
SELECT ok((SELECT count(*) FROM public.tenant_export_registry_v1 WHERE scope_mode = 'storage_path') = 1,
  'manifest includes tenant-owned Storage objects');
SELECT ok(EXISTS (SELECT FROM public.tenant_export_registry_v1 WHERE dataset_key = k AND enabled), k || ' is registered')
FROM unnest(ARRAY['settings','workflow_templates','integration_connections','webhook_sources','audit_events','decision_log',
  'mapping_configs','rate_limits','provider_pricing','provider_health_metrics','circuit_breaker_state']) k;
SELECT is((SELECT scope_mode FROM public.tenant_export_registry_v1 WHERE dataset_key = k), 'relation', k || ' follows provider ownership')
FROM unnest(ARRAY['provider_auth_configs','operation_templates']) k;
SELECT ok((SELECT 'runtime_auth_config_id' <> ALL(redacted_columns)
  FROM public.tenant_export_registry_v1 WHERE dataset_key = 'integration_connections'),
  'integration connection credential references remain in the export graph');

SELECT ok(NOT has_table_privilege(role_name, 'public.tenant_export_registry_v1', 'SELECT,INSERT,UPDATE,DELETE')
  AND NOT has_function_privilege(role_name, 'public.tenant_export_rows_v1(uuid,text,uuid,integer)', 'EXECUTE')
  AND NOT has_function_privilege(role_name, 'public.tenant_export_manifest_v1(uuid)', 'EXECUTE')
  AND NOT has_function_privilege(role_name, 'public.tenant_export_slice_v1(uuid,text,text,integer,boolean)', 'EXECUTE')
  AND NOT has_function_privilege(role_name, 'public.tenant_export_result_v1(uuid,text,text,integer,boolean)', 'EXECUTE')
  AND NOT has_function_privilege(role_name, 'public.tenant_export_checksum_v1()', 'EXECUTE'),
  role_name || ' has no direct registry or helper access')
FROM unnest(ARRAY['anon','authenticated','service_role']) role_name;
SELECT ok(NOT has_table_privilege(r, 'public.tenant_export_counters', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),
  r || ' cannot read or advance tenant counters') FROM unnest(ARRAY['anon','authenticated','service_role','ui_rpc_executor']) r;
SELECT ok(relrowsecurity AND NOT EXISTS (SELECT FROM public.tenant_export_registry_v1 WHERE source_table = relname),
  'counter state is RLS protected and excluded from exports') FROM pg_class WHERE oid = 'public.tenant_export_counters'::regclass;
SELECT is_empty($$
  SELECT c.relname FROM pg_class c
  JOIN pg_attribute i ON i.attrelid = c.oid AND i.attname = 'id' AND i.atttypid = 'uuid'::regtype
  JOIN pg_attribute o ON o.attrelid = c.oid AND o.attname = 'organization_id' AND o.atttypid = 'uuid'::regtype
  WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p') AND NOT c.relispartition
    AND NOT EXISTS (SELECT 1 FROM public.tenant_export_registry_v1 r
      WHERE r.source_table = c.relname AND r.enabled
        AND r.source_schema = CASE WHEN c.relname IN ('webhook_destinations', 'webhook_subscriptions',
          'webhook_destination_state_transitions', 'webhook_test_events') THEN 'api' ELSE 'public' END)
$$, 'all tenant-owned UUID tables are registered, including partition roots');

CREATE TEMP TABLE export_orgs (id uuid PRIMARY KEY, peer uuid, client_id uuid, sender_id uuid);
WITH ids AS (SELECT gen_random_uuid() a, gen_random_uuid() b)
INSERT INTO export_orgs SELECT a, b, gen_random_uuid(), gen_random_uuid() FROM ids
UNION ALL SELECT b, a, gen_random_uuid(), gen_random_uuid() FROM ids;
SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO public.organizations (id, name, slug)
SELECT id, 'Export QA ' || id, 'export-qa-' || id FROM export_orgs;
SELECT set_config('app.organization_onboarding_source', '', true);
INSERT INTO public.clients (id, organization_id, name, slug, status)
SELECT client_id, id, 'Export Client', 'export-' || client_id, 'active' FROM export_orgs;
INSERT INTO public.senders (id, client_id, name, status)
SELECT sender_id, client_id, 'Export Sender', 'active' FROM export_orgs;

CREATE TEMP TABLE export_provider_rows AS
SELECT id organization_id, gen_random_uuid() provider_id, gen_random_uuid() auth_id, gen_random_uuid() foreign_auth_id,
  gen_random_uuid() mapping_id, gen_random_uuid() unreferenced_mapping_id, gen_random_uuid() rate_limit_id,
  gen_random_uuid() pricing_id, gen_random_uuid() health_id, gen_random_uuid() breaker_id FROM export_orgs;
INSERT INTO public.providers (id, organization_id, name, provider_type, metadata)
SELECT provider_id, organization_id, 'Export Provider ' || provider_id, 'delivery',
  '{"nested":{"api_key":"provider-secret","keep":true}}'::jsonb
FROM export_provider_rows;
INSERT INTO public.provider_auth_configs (id, provider_id, auth_type, credentials, owner_organization_id)
SELECT auth_id, provider_id, 'api_key', '{"apiKey":"synthetic-secret"}'::jsonb, organization_id
FROM export_provider_rows;
INSERT INTO public.provider_auth_configs (id, provider_id, auth_type, credentials, owner_organization_id)
SELECT e.foreign_auth_id, e.provider_id, 'api_key', '{}'::jsonb, o.peer
FROM export_provider_rows e JOIN export_orgs o ON o.id = e.organization_id;
INSERT INTO public.mapping_configs (id, organization_id, mapping_type, mapping_key, mapping_config)
SELECT m.id, e.organization_id, 'provider_response', 'tenant-export-' || m.id, '{"rules":[]}'::jsonb
FROM export_provider_rows e CROSS JOIN LATERAL (VALUES (e.mapping_id), (e.unreferenced_mapping_id)) m(id);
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

INSERT INTO public.settings_category_registry (category, description, requires_schema, allowed_scopes)
VALUES ('tenant_export_redaction', 'Synthetic nested credentials', false, '["tenant"]');
CREATE TEMP TABLE export_settings AS SELECT id organization_id, gen_random_uuid() version_id, gen_random_uuid() setting_id FROM export_orgs;
INSERT INTO public.settings_versions (id, category, scope_type, scope_id, version, value, approved_at)
SELECT version_id, 'tenant_export_redaction', 'tenant', organization_id, 1,
  '{"nested":{"api_key":"secret","password":"hidden"}}'::jsonb, statement_timestamp() FROM export_settings;
INSERT INTO public.settings (id, category, scope_type, scope_id, settings_version_id, cached_value)
SELECT setting_id, 'tenant_export_redaction', 'tenant', organization_id, version_id,
  '{"nested":{"api_key":"secret","token":"hidden"}}'::jsonb FROM export_settings;

-- Model persisted historical rows before the insert trigger normalized the organization.
CREATE TEMP TABLE export_workflows AS
SELECT o.id org, o.peer, w.*, gen_random_uuid() template_id, gen_random_uuid() template_step_id,
  gen_random_uuid() run_id, gen_random_uuid() step_id
FROM export_orgs o CROSS JOIN LATERAL (VALUES
  ('current', 'global', NULL::uuid, jsonb_build_object('organization_id', o.id), true),
  ('legacy', 'global', NULL, jsonb_build_object('payload', jsonb_build_object('organization_id', o.id)), true),
  ('tenant', 'tenant', o.id, '{}'::jsonb, true),
  ('client', 'client', o.client_id, '{}'::jsonb, true),
  ('sender', 'sender', o.sender_id, '{}'::jsonb, true),
  ('client context', 'global', NULL, jsonb_build_object('client_id', o.client_id), true),
  ('unowned', 'global', NULL, '{}'::jsonb, false),
  ('conflicting contexts', 'global', NULL, jsonb_build_object('organization_id', o.id,
    'payload', jsonb_build_object('organization_id', o.peer)), false),
  ('conflicting template', 'tenant', o.id, jsonb_build_object('organization_id', o.peer), false),
  ('conflicting payload', 'client', o.client_id, jsonb_build_object('payload', jsonb_build_object('organization_id', o.peer)), false),
  ('conflicting label', 'tenant', o.id, jsonb_build_object('label_print', jsonb_build_object('organization_id', o.peer)), false),
  ('conflicting client', 'global', NULL, jsonb_build_object('organization_id', o.peer, 'client_id', o.client_id), false)
) w(scenario, scope_type, scope_id, context, owned);
SET LOCAL session_replication_role = replica;
-- Historical unowned rows predate ownership enforcement. Explicit owners override references.
CREATE TEMP TABLE export_mappings AS
SELECT gen_random_uuid() mapping_id, gen_random_uuid() revision_id, m.*
FROM export_orgs o CROSS JOIN LATERAL (VALUES
  ('single tenant', NULL::uuid, ARRAY[o.id], o.id),
  ('unreferenced', NULL, ARRAY[]::uuid[], NULL),
  ('multiple tenants', NULL, ARRAY[o.id, o.peer], NULL),
  ('explicit with foreign reference', o.id, ARRAY[o.peer], o.id),
  ('explicit without references', o.id, ARRAY[]::uuid[], o.id)
) m(scenario, explicit_owner, referenced_by, expected_owner);
INSERT INTO public.mapping_configs (id, organization_id, mapping_type, mapping_key, mapping_config)
SELECT mapping_id, explicit_owner, 'provider_response', 'export-' || mapping_id, '{"rules":[]}' FROM export_mappings;
INSERT INTO public.operation_templates (provider_id, operation_name, method, url_template, mapping_config_id)
SELECT e.provider_id, 'export_' || m.mapping_id, 'POST', 'https://example.invalid/export', m.mapping_id
FROM export_mappings m JOIN export_provider_rows e ON e.organization_id = ANY(m.referenced_by);
INSERT INTO public.mapping_config_revisions (id, mapping_config_id, revision, promoted_to_version)
SELECT revision_id, mapping_id, 1, 2 FROM export_mappings;

INSERT INTO public.workflow_templates (id, name, version, status, scope_type, scope_id)
SELECT template_id, 'export-' || template_id, 1, 'active', scope_type, scope_id FROM export_workflows;
INSERT INTO public.workflow_template_steps (id, workflow_template_id, sequence_order, operation_name, transition_condition, handler_key, handler_version)
SELECT template_step_id, template_id, 1, 'export', 'always', 'workflow_control', 'v1' FROM export_workflows;
INSERT INTO public.workflow_runs (id, workflow_template_id, workflow_template_version, entry_point, workflow_status, context)
SELECT run_id, template_id, 1, 'manual', 'pending', context FROM export_workflows;
INSERT INTO public.workflow_run_steps (id, workflow_run_id, workflow_template_step_id, sequence_order, step_status, operation_name, max_retries, handler_key, handler_version)
SELECT step_id, run_id, template_step_id, 1, 'pending', 'export', 3, 'workflow_control', 'v1' FROM export_workflows;
CREATE TEMP TABLE export_calls AS
SELECT w.org, w.owned, gen_random_uuid() call_id, gen_random_uuid() attempt_id, w.step_id, w.scenario
FROM export_workflows w;
INSERT INTO export_calls
SELECT org, false, gen_random_uuid(), gen_random_uuid(), step_id, 'conflicting call' FROM export_workflows WHERE scenario = 'current';
INSERT INTO public.outbound_calls (id, call_type, target_type, target_id, method, url, headers, workflow_run_step_id, context)
SELECT c.call_id, 'provider_api', 'provider', e.provider_id, 'POST', 'https://example.invalid', '{"X-Api-Key":"synthetic"}', step_id,
  CASE WHEN c.scenario = 'conflicting call' THEN jsonb_build_object('organization_id', o.peer) ELSE '{}'::jsonb END
FROM export_calls c JOIN export_provider_rows e ON e.organization_id = c.org JOIN export_orgs o ON o.id = c.org;
INSERT INTO public.comms_attempts (id, outbound_call_id, provider_id, attempt_number, status)
SELECT attempt_id, call_id, e.provider_id, 1, 'sent' FROM export_calls c JOIN export_provider_rows e ON e.organization_id = c.org;
INSERT INTO storage.objects (bucket_id, name)
SELECT 'fieldops-evidence', id || '/pod/export.jpg' FROM export_orgs;
INSERT INTO public.artifacts (organization_id, storage_bucket, storage_key)
SELECT peer, 'fieldops-evidence', id || '/pod/export.jpg' FROM export_orgs;
CREATE TEMP TABLE export_shared AS SELECT 'shared-' || gen_random_uuid() || '.csv' name;
INSERT INTO storage.objects (bucket_id, name) SELECT 'tabular-imports', name FROM export_shared;
INSERT INTO public.artifacts (organization_id, storage_bucket, storage_key)
SELECT id, 'tabular-imports', name FROM export_orgs CROSS JOIN export_shared;

CREATE TEMP TABLE export_related AS SELECT id org, gen_random_uuid() profile, gen_random_uuid() verification,
  gen_random_uuid() capability, gen_random_uuid() revision FROM export_orgs;
INSERT INTO public.mapping_config_revisions (id, mapping_config_id, revision, promoted_to_version, after_value)
SELECT a.revision, e.mapping_id, 1, 2, jsonb_build_object('files', jsonb_build_array(
  jsonb_build_object('signed_url', 'synthetic', 'download', 'https://example.test/file?X-Amz-Signature=' || gen_random_uuid(),
    'signedUrl', 'synthetic', 'keep', 7))) FROM export_related a JOIN export_provider_rows e ON e.organization_id = a.org;
INSERT INTO public.marketplace_participant_profiles (id, organization_id, participant_type_key, display_name)
SELECT profile, org, 'provider_tenant', 'Export Provider' FROM export_related;
INSERT INTO public.marketplace_verification_records (id, participant_profile_id, document_type_key)
SELECT verification, profile, 'licence' FROM export_related;
INSERT INTO public.marketplace_participant_capabilities (id, participant_profile_id, capability_key)
SELECT capability, profile, 'delivery' FROM export_related;
SET LOCAL session_replication_role = origin;

-- Exact membership for each tenant, including denial to BOTH parties on conflicting run ownership.
CREATE TEMP TABLE export_results AS
SELECT o.id org, d.dataset_key, r.id, r.row_data
FROM export_orgs o CROSS JOIN public.tenant_export_registry_v1 d
CROSS JOIN LATERAL public.tenant_export_rows_v1(o.id, d.dataset_key, NULL, 1000) r
WHERE d.enabled;
SELECT is(EXISTS (SELECT FROM export_results r WHERE r.org = o.id AND r.dataset_key = f.dataset AND r.id = f.id),
  m.expected_owner IS NOT DISTINCT FROM o.id, f.dataset || ' / ' || m.scenario ||
  CASE WHEN m.expected_owner = o.id THEN ' owner' ELSE ' excluded' END)
FROM export_mappings m CROSS JOIN export_orgs o CROSS JOIN LATERAL (VALUES
  ('mapping_configs', m.mapping_id), ('mapping_config_revisions', m.revision_id)
) f(dataset, id);
SELECT is(EXISTS (SELECT FROM export_results r WHERE r.org = o.id AND r.dataset_key = f.dataset AND r.id = f.id),
  f.visible AND w.org = o.id, f.dataset || ' / ' || w.scenario || CASE WHEN w.org = o.id THEN ' owner' ELSE ' peer' END)
FROM export_workflows w CROSS JOIN export_orgs o CROSS JOIN LATERAL (VALUES
  ('workflow_runs', w.run_id, w.owned), ('workflow_run_steps', w.step_id, w.owned),
  ('workflow_templates', w.template_id, w.scope_type <> 'global'),
  ('workflow_template_steps', w.template_step_id, w.scope_type <> 'global')
) f(dataset, id, visible);

SELECT is(EXISTS (SELECT FROM export_results r WHERE r.org = o.id AND r.dataset_key = f.dataset AND r.id = f.id),
  c.owned AND c.org = o.id, f.dataset || ' inherits workflow ownership / ' || c.scenario)
FROM export_calls c CROSS JOIN export_orgs o CROSS JOIN LATERAL (VALUES
  ('outbound_calls', c.call_id), ('comms_attempts', c.attempt_id)
) f(dataset, id);
SELECT is_empty($$SELECT id FROM export_results WHERE dataset_key = 'outbound_calls'
  AND row_data ?| ARRAY['headers','response_headers','url']$$, 'calls omit raw headers and potentially signed URLs');

SELECT is_empty($$SELECT id FROM export_results WHERE dataset_key = 'storage_objects'
  AND row_data->>'name' = (SELECT name FROM export_shared)$$, 'neither tenant can export a shared unprefixed key');
SELECT is(EXISTS (SELECT FROM export_results r WHERE r.org = o.id AND r.dataset_key = f.dataset AND r.id = f.id),
  a.org = o.id, f.dataset || ' follows its tenant-owned parent')
FROM export_related a CROSS JOIN export_orgs o CROSS JOIN LATERAL (VALUES
  ('mapping_config_revisions', a.revision), ('marketplace_verification_records', a.verification),
  ('marketplace_participant_capabilities', a.capability)
) f(dataset, id);
SELECT is(r.row_data #> '{after_value,files,0}', '{"signed_url":"[REDACTED]","signedUrl":"[REDACTED]","download":"[REDACTED]","keep":7}'::jsonb,
  'signed URLs are scrubbed by key and by value inside arrays') FROM export_related a
LEFT JOIN export_results r ON r.org = a.org AND r.dataset_key = 'mapping_config_revisions' AND r.id = a.revision;
SELECT is((SELECT array_agg(r.row_data->>'name') FROM export_results r WHERE r.org = o.id AND r.dataset_key = 'storage_objects'),
  ARRAY[o.id || '/pod/export.jpg'], 'a foreign artifact reference cannot claim the tenant folder') FROM export_orgs o;
SELECT is((SELECT array_agg(r.id) FROM export_results r WHERE r.org = o.id AND r.dataset_key = 'organization'),
  ARRAY[o.id], 'each organization exports only itself') FROM export_orgs o;
CREATE TEMP TABLE export_manifests AS SELECT id, public.tenant_export_manifest_v1(id) manifest FROM export_orgs;
SELECT is(manifest->>'manifest_version', '1', 'manifest version is explicit') FROM export_manifests;
SELECT is((SELECT count(*) FROM export_results r WHERE r.org = m.id AND r.dataset_key = d->>'key'),
  (d->>'rows')::bigint, 'manifest count agrees with exported ' || (d->>'key'))
FROM export_manifests m CROSS JOIN LATERAL jsonb_array_elements(m.manifest->'datasets') d;
SELECT ok(manifest->>'manifest_checksum' ~ '^[0-9a-f]{64}$'
  AND manifest->>'manifest_checksum' = public.tenant_export_checksum_v1(), 'manifest checksum is a deterministic SHA-256 digest')
FROM export_manifests;
SELECT is(public.tenant_export_redact_jsonb_v1(
  '{"api_key":"secret","apiKey":"secret","api-key":"secret","privateKey":"secret","nested":{"password":"hidden","keep":1},"items":[{"token":"hidden","keep":true}]}'::jsonb),
  '{"api_key":"[REDACTED]","apiKey":"[REDACTED]","api-key":"[REDACTED]","privateKey":"[REDACTED]","nested":{"password":"[REDACTED]","keep":1},"items":[{"token":"[REDACTED]","keep":true}]}'::jsonb,
  'credential-shaped keys are recursively redacted in JSONB');
SELECT is(r.row_data #>> '{cached_value,nested,api_key}', '[REDACTED]', 'settings redact nested cached credentials')
FROM export_settings s LEFT JOIN export_results r ON r.org = s.organization_id AND r.id = s.setting_id AND r.dataset_key = 'settings';
SELECT is(r.row_data #>> '{value,nested,password}', '[REDACTED]', 'settings versions redact nested credentials')
FROM export_settings s LEFT JOIN export_results r ON r.org = s.organization_id AND r.id = s.version_id AND r.dataset_key = 'settings_versions';
SELECT is(r.row_data #> '{metadata,nested}', '{"api_key":"[REDACTED]","keep":true}'::jsonb, 'provider metadata retains safe values')
FROM export_provider_rows e LEFT JOIN export_results r ON r.org = e.organization_id AND r.id = e.provider_id AND r.dataset_key = 'providers';
SELECT is(EXISTS (SELECT FROM export_results r WHERE r.org = o.id AND r.dataset_key = f.dataset AND r.id = f.id),
  f.owner_id = o.id, f.dataset || ' follows only its owner')
FROM export_provider_rows e JOIN export_orgs p ON p.id = e.organization_id CROSS JOIN export_orgs o
CROSS JOIN LATERAL (VALUES
  ('provider_auth_configs', e.auth_id, p.id), ('provider_auth_configs', e.foreign_auth_id, p.peer),
  ('mapping_configs', e.mapping_id, p.id), ('mapping_configs', e.unreferenced_mapping_id, p.id),
  ('rate_limits', e.rate_limit_id, p.id), ('provider_pricing', e.pricing_id, p.id),
  ('provider_health_metrics', e.health_id, p.id), ('circuit_breaker_state', e.breaker_id, p.id)
) f(dataset, id, owner_id);
SELECT is((SELECT count(*) FROM export_results r WHERE r.org = o.id AND r.dataset_key = 'operation_templates'
  AND r.row_data->>'operation_name' = 'tenant_export_operation' AND r.row_data->>'provider_id' = e.provider_id::text),
  CASE WHEN o.id = e.organization_id THEN 1 ELSE 0 END::bigint, 'operation template follows its provider')
FROM export_provider_rows e CROSS JOIN export_orgs o;
SELECT is_empty($$SELECT id FROM export_results WHERE dataset_key = 'provider_auth_configs'
  AND row_data ?| ARRAY['credentials','credentials_vault_id']$$, 'credential material and Vault references are omitted');

UPDATE public.tenant_export_registry_v1 SET redacted_columns = array_append(redacted_columns, 'metadata') WHERE dataset_key = 'providers';
SELECT isnt(public.tenant_export_checksum_v1(), manifest->>'manifest_checksum', 'changing redactions changes the registry checksum')
FROM export_manifests;
UPDATE export_manifests SET manifest = jsonb_build_object('manifest_checksum', public.tenant_export_checksum_v1());
UPDATE public.tenant_export_registry_v1 SET transform = 'plain' WHERE dataset_key = 'addresses';
SELECT isnt(public.tenant_export_checksum_v1(), manifest->>'manifest_checksum', 'changing transforms changes the registry checksum')
FROM export_manifests;

SELECT * FROM finish();
ROLLBACK;
