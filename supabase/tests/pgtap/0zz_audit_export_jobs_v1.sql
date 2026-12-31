BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT plan(24);
SELECT has_table('public', 'audit_export_jobs', 'audit export jobs table exists');
SELECT has_column('public', 'audit_export_jobs', 'filters_snapshot', 'jobs keep the exact filter snapshot');
SELECT has_column('public', 'audit_export_jobs', 'manifest', 'jobs keep the signed manifest');
SELECT has_column('public', 'audit_export_jobs', 'checksum_sha256', 'jobs keep a SHA-256 checksum');
SELECT col_type_is('public', 'audit_export_jobs', 'expires_at', 'timestamp with time zone', 'jobs expire at an instant');
SELECT has_function('public', 'audit_export_signature_v1', ARRAY['text','text'], 'manifests have a signing helper');
SELECT has_function('public', 'ui_create_audit_export_v1', ARRAY['jsonb','text','uuid','integer'], 'clients can queue exports');
SELECT has_function('public', 'ui_get_audit_export_v1', ARRAY['uuid','uuid'], 'clients can read export state');
SELECT has_function('public', 'process_audit_export_jobs_v1', ARRAY['integer'], 'workers can process exports');
SELECT ok(has_function_privilege('service_role', 'public.process_audit_export_jobs_v1(integer)', 'EXECUTE'), 'only service role can run the worker');
SELECT ok(has_function_privilege('authenticated', 'public.ui_create_audit_export_v1(jsonb,text,uuid,integer)', 'EXECUTE'), 'authenticated users can request exports');
SELECT ok(has_function_privilege('authenticated', 'public.ui_get_audit_export_v1(uuid,uuid)', 'EXECUTE'), 'authenticated users can read their exports');
SELECT ok(NOT has_table_privilege('authenticated', 'public.audit_export_jobs', 'SELECT'), 'job rows are never directly readable');

CREATE TEMP TABLE export_fx (org_id UUID, user_id UUID, malformed_id UUID, valid_id UUID);
INSERT INTO export_fx VALUES (gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid());
SELECT set_config('request.jwt.claim.role', 'service_role', true);
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);
INSERT INTO public.organizations (id, name, slug)
  SELECT org_id, 'Audit export worker fixture', 'pgt-audit-export-' || org_id FROM export_fx;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT user_id, org_id, user_id || '@example.test', 'Audit export worker', 'ops_admin', 'active', 'tenant' FROM export_fx;
INSERT INTO public.audit_export_jobs (id, organization_id, requested_by, format, filters_snapshot, created_at)
  SELECT malformed_id, org_id, user_id, 'jsonl', '[1]'::jsonb, now() - interval '1 minute' FROM export_fx
  UNION ALL
  SELECT valid_id, org_id, user_id, 'jsonl', '{}'::jsonb, now() FROM export_fx;
SELECT ok(NOT has_function_privilege('authenticated', 'public.process_audit_export_jobs_v1(integer)', 'EXECUTE'),
  'a reader cannot process the queue');
SELECT set_config('app.audit_export_signing_key', gen_random_uuid()::text, true) IS NOT NULL;
SET LOCAL ROLE service_role;
SELECT is(public.process_audit_export_jobs_v1(2), 1, 'one malformed job fails while the following job completes');
RESET ROLE;
SELECT is((SELECT status FROM public.audit_export_jobs, export_fx WHERE id = malformed_id), 'failed', 'malformed worker snapshot is marked failed');
SELECT is((SELECT error_code FROM public.audit_export_jobs, export_fx WHERE id = malformed_id), 'invalid_filter', 'malformed worker snapshot has a safe diagnostic');
SELECT is((SELECT status FROM public.audit_export_jobs, export_fx WHERE id = valid_id), 'ready', 'a valid job is not poisoned by a preceding malformed job');
SELECT ok((SELECT content IS NOT NULL FROM public.audit_export_jobs, export_fx WHERE id = valid_id), 'valid job produces an artifact after the malformed job');
SELECT is(manifest->>'checksum_sha256', encode(extensions.digest(convert_to(content, 'UTF8'), 'sha256'), 'hex'),
  'the manifest verifies the downloaded bytes') FROM public.audit_export_jobs, export_fx WHERE id = valid_id;
SELECT public.seal_audit_events_v1();
SELECT is(manifest->>'signature_algorithm', 'HMAC-SHA256', 'the configured signing key is used')
  FROM public.audit_export_jobs, export_fx WHERE id = valid_id;
SELECT is(manifest->>'signature',
  encode(extensions.hmac(convert_to((manifest - 'signature' - 'signature_algorithm')::text || '|' ||
    (manifest->>'chain_hash'), 'UTF8'), convert_to(current_setting('app.audit_export_signing_key'), 'UTF8'), 'sha256'), 'hex'),
  'the signature can be checked after the chain advances') FROM public.audit_export_jobs, export_fx WHERE id = valid_id;
INSERT INTO public.audit_events (organization_id, category, action, outcome, actor_type, resource_type, resource_label)
  SELECT org_id, 'fixture', 'fixture.csv', 'success', 'service', 'test', '=unsafe' FROM export_fx;
INSERT INTO public.audit_export_jobs (organization_id, requested_by, format, filters_snapshot)
  SELECT org_id, user_id, 'csv', '{"action":"fixture.csv"}'::jsonb FROM export_fx;
SELECT is(public.process_audit_export_jobs_v1(1), 1, 'CSV work completes after a failed job');
SELECT ok(row_count = 1 AND starts_with(content, chr(65279) || 'created_at,category,action,')
  AND strpos(content, '"''=unsafe"') > 0, 'CSV includes the header and escapes formula cells')
  FROM public.audit_export_jobs, export_fx WHERE organization_id = org_id AND format = 'csv';
SELECT * FROM finish();
ROLLBACK;
