BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT plan(41);

SELECT has_function('public', 'portal_audit_client_id_v1', ARRAY['public.audit_events'], 'client resolver exists');
SELECT has_function('public', 'portal_client_audit_actor_v1', ARRAY[]::text[], 'client actor guard exists');
SELECT has_function('public', 'ui_portal_client_audit_v1', ARRAY['jsonb', 'integer', 'jsonb'], 'client list RPC exists');
SELECT has_function('public', 'ui_export_portal_client_audit_v1', ARRAY['jsonb'], 'client export RPC exists');
SELECT has_index('public', 'audit_events', 'audit_events_org_created_idx', 'audit trail remains indexed by tenant and time');
SELECT results_eq(
  $$SELECT p.prosecdef FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'ui_portal_client_audit_v1'$$,
  ARRAY[true], 'client audit list is security definer');

-- A matching metadata client alone must never cross the organization boundary.
CREATE TEMP TABLE audit_fx AS SELECT gen_random_uuid() AS org_id, gen_random_uuid() AS client_id,
  gen_random_uuid() AS person_id, gen_random_uuid() AS other_client, gen_random_uuid() AS other_org;
INSERT INTO public.organizations (id, name, slug)
  SELECT org_id, 'Audit fixture', 'audit-' || org_id FROM audit_fx;
INSERT INTO public.clients (id, organization_id, name, slug, status)
  SELECT client_id, org_id, 'Audit fixture', 'audit-' || client_id, 'active' FROM audit_fx;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  SELECT person_id, org_id, person_id || '@example.test', 'Audit fixture', 'client_admin', 'active', 'client', client_id
  FROM audit_fx;
INSERT INTO public.audit_events (organization_id, category, action, outcome, actor_type, resource_type, metadata)
  SELECT v.org_id, 'fixture', v.action, 'success', 'user', 'client', jsonb_build_object('client_id', v.client_id)
  FROM audit_fx f, LATERAL (VALUES (f.org_id, f.client_id, 'fixture.visible'),
    (f.org_id, f.other_client, 'fixture.sibling'), (f.other_org, f.client_id, 'fixture.foreign')) v(org_id, client_id, action);
SELECT set_config('request.jwt.claim.role', 'authenticated', true),
  set_config('request.jwt.claim.sub', person_id::text, true),
  set_config('request.jwt.claims', jsonb_build_object('sub', person_id, 'role', 'authenticated')::text, true) FROM audit_fx;
SELECT results_eq(
  $$SELECT event->>'action' FROM public.portal_client_audit_page_v1(
    (SELECT client_id FROM audit_fx), '{"category":"fixture"}', 10)$$,
  ARRAY['fixture.visible'], 'only the matching tenant and client are visible');
SELECT ok(NOT has_function_privilege('authenticated',
  'public.portal_client_audit_page_v1(uuid,jsonb,integer,timestamptz,uuid)', 'EXECUTE'),
  'callers cannot select a client directly');
SELECT ok(NOT has_function_privilege('anon', 'api.ui_export_portal_client_audit_v1(jsonb)', 'EXECUTE'),
  'anonymous callers cannot export client audit events');

-- The same timestamp forces paging to use the UUID tie-breaker.
INSERT INTO public.audit_events (organization_id, category, action, outcome, actor_type, resource_type, metadata)
  SELECT org_id, 'bulk', 'bulk.visible', 'success', 'user', 'client', jsonb_build_object('client_id', client_id)
  FROM audit_fx CROSS JOIN generate_series(1, 10001);
WITH first_page AS (SELECT api.ui_portal_client_audit_v1('{"category":"bulk"}', 100) AS page),
  second_page AS (SELECT api.ui_portal_client_audit_v1('{"category":"bulk"}', 100, page->'next_cursor') AS page FROM first_page)
SELECT is((SELECT count(DISTINCT item->>'id') FROM (SELECT page FROM first_page UNION ALL SELECT page FROM second_page) pages,
  jsonb_array_elements(page->'rows') item), 200::bigint, 'two pages have no missing or repeated rows');

SELECT ok(NOT has_function_privilege('authenticated',
  'public.portal_client_audit_scoped_page_v1(uuid,uuid,jsonb,integer,timestamptz,uuid)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.audit_export_fetch_v1(uuid,uuid,uuid)', 'EXECUTE'),
  'only internal functions accept a scope');
SELECT throws_ok($$SELECT api.ui_create_portal_audit_export_v1('{"client_id":"other"}','csv')$$,
  '22023', NULL, 'cannot inject a client');
SELECT throws_ok($$SELECT api.ui_create_portal_audit_export_v1('{"resource_id":"ignored"}','csv')$$,
  '22023', NULL, 'tenant-only filters cannot silently broaden the export');
INSERT INTO public.audit_events (organization_id, category, action, outcome, actor_type, actor_user_id, resource_type, resource_label, metadata)
  SELECT org_id, 'masked', 'fixture.masked', 'success', 'platform', person_id, 'client', ' =1+2',
    jsonb_build_object('client_id', client_id) FROM audit_fx;
CREATE TEMP TABLE legacy_request AS SELECT api.ui_export_portal_client_audit_v1('{"category":"bulk"}') AS receipt;
SELECT ok(receipt->>'status' = 'queued' AND receipt->>'format' = 'jsonl'
  AND NOT (receipt ? 'rows') AND receipt->>'content' IS NULL AND receipt->>'manifest' IS NULL,
  'legacy RPC returns only a queued job, never synchronous rows or a file') FROM legacy_request;
CREATE TEMP TABLE jobs AS SELECT
  (receipt->>'id')::uuid AS bulk,
  (api.ui_create_portal_audit_export_v1('{"category":"fixture"}','jsonl')->>'id')::uuid AS one,
  (api.ui_create_portal_audit_export_v1('{"q":"=1+2"}','csv')->>'id')::uuid AS csv,
  gen_random_uuid() AS peer FROM legacy_request;
SELECT is(api.ui_get_portal_audit_export_v1(one)->>'status', 'queued', 'request returns before the worker') FROM jobs;
SELECT throws_ok($$UPDATE public.audit_export_jobs SET client_id = NULL WHERE id = (SELECT one FROM jobs)$$,
  '23514', NULL, 'client scope cannot be removed');
SELECT throws_ok($$SELECT api.ui_create_audit_export_v1('{}','csv')$$, '42501', NULL, 'clients cannot queue tenant exports');

-- Revoke a second requester's capability while the job is waiting. Put that job
-- first so the assertion also proves that the worker continues to healthy jobs.
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  SELECT peer, org_id, peer || '@example.test', 'Peer fixture', 'client_admin', 'active', 'client', client_id FROM audit_fx, jobs;
CREATE FUNCTION pg_temp.act(uid UUID) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.role','authenticated',true), set_config('request.jwt.claim.sub',uid::text,true),
    set_config('request.jwt.claims', jsonb_build_object('role','authenticated','sub',uid)::text,true);
END $$;
SELECT pg_temp.act(peer) FROM jobs;
CREATE TEMP TABLE revoked AS SELECT (api.ui_create_portal_audit_export_v1('{"category":"fixture"}','jsonl')->>'id')::uuid AS job_id;
UPDATE public.audit_export_jobs SET created_at = now() - interval '1 minute' FROM revoked WHERE id = job_id;
UPDATE public.users SET user_type = 'driver' FROM jobs WHERE id = peer;
SELECT is(public.user_has_capability_v1('client_audit.read', 'client', client_id), false,
  'queued requester lost client audit read access') FROM audit_fx;

-- Run without the original user or organization in the service session.
SELECT set_config('request.jwt.claim.role','service_role',true), set_config('request.jwt.claim.sub','',true),
  set_config('request.jwt.claims','{"role":"service_role"}',true);
SELECT vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'audit_export_signing_key') IS NOT NULL;
SET LOCAL ROLE service_role;
SELECT is(public.process_audit_export_jobs_v1(4), 3, 'worker skips the revoked request and completes all three healthy jobs');
RESET ROLE;
SELECT ok(j.status = 'failed' AND j.error_code = 'access_revoked' AND j.row_count = 0 AND j.content IS NULL
  AND j.checksum_sha256 IS NULL AND j.manifest IS NULL AND j.downloaded_at IS NULL,
  'revoked job has no signed or partial artifact') FROM public.audit_export_jobs j, revoked WHERE j.id = job_id;
SELECT results_eq($$SELECT action FROM public.audit_events, revoked WHERE resource_id = job_id::text AND outcome = 'success'$$,
  ARRAY['audit.export_requested'], 'revocation leaves only the original request success, never a completion or download');
SELECT is((SELECT count(DISTINCT line::jsonb->>'id') FROM jobs, public.audit_export_jobs j,
  LATERAL unnest(string_to_array(j.content, chr(10))) line WHERE j.id = bulk),
  10001::bigint, 'all rows beyond the old synchronous cap are present exactly once');
SELECT ok(row_count = 1 AND strpos(content, ','' =1+2,') > 0 AND strpos(content, f.person_id::text) = 0
  AND strpos(content, 'organization_id') = 0, 'CSV preserves masking and guards whitespace formulas')
  FROM public.audit_export_jobs j, jobs, audit_fx f WHERE j.id = csv;
INSERT INTO public.clients (id, organization_id, name, slug, status)
  SELECT other_client, org_id, 'Sibling fixture', 'audit-' || other_client, 'active' FROM audit_fx;
UPDATE public.users SET user_type = 'client_admin' FROM jobs WHERE id = peer;
SELECT pg_temp.act(peer) FROM jobs;
SELECT is(api.ui_get_portal_audit_export_v1(job_id)->>'status', 'failed',
  'restoring access does not resurrect a revoked job') FROM revoked;
SELECT throws_ok($$SELECT api.ui_get_portal_audit_export_v1(one) FROM jobs$$, '22023', NULL, 'same-client peer denied');
SELECT pg_temp.act(person_id) FROM audit_fx;
UPDATE public.users SET access_scope_id = other_client FROM audit_fx WHERE id = person_id;
SELECT throws_ok($$SELECT api.ui_get_portal_audit_export_v1(one) FROM jobs$$, '22023', NULL, 'reassigned requester denied');
UPDATE public.users SET access_scope_id = audit_fx.client_id, user_type = 'driver' FROM audit_fx WHERE id = person_id;
SELECT throws_ok($$SELECT api.ui_get_portal_audit_export_v1(one) FROM jobs$$, '42501', NULL, 'capability revoked before download');
SELECT throws_ok($$SELECT api.ui_create_portal_audit_export_v1('{}','csv')$$, '42501', NULL, 'capability required at request');
UPDATE public.users SET access_scope_type = 'tenant', access_scope_id = NULL, user_type = 'ops_admin'
  FROM audit_fx WHERE id = person_id;
SELECT throws_ok($$SELECT api.ui_get_audit_export_v1(one) FROM jobs$$, '22023', NULL, 'tenant endpoint rejects own former client job');
CREATE TEMP TABLE tenant_job AS SELECT (api.ui_create_audit_export_v1('{"category":"fixture"}','jsonl')->>'id')::uuid AS tid;
SELECT is(public.process_audit_export_jobs_v1(1), 1, 'tenant worker path still completes');
SELECT is(api.ui_get_audit_export_v1(tid)->>'row_count', '2', 'tenant job includes both clients but excludes foreign events') FROM tenant_job;
UPDATE public.users SET access_scope_type = 'client', access_scope_id = f.client_id, user_type = 'client_admin'
  FROM audit_fx f WHERE id = f.person_id;
SELECT throws_ok($$SELECT api.ui_get_portal_audit_export_v1(tid) FROM tenant_job$$, '22023', NULL, 'client endpoint rejects own former tenant job');
SELECT throws_ok($$SELECT api.ui_get_audit_export_v1(tid) FROM tenant_job$$, '42501', NULL, 'tenant endpoint rejects current client');
SELECT is((api.ui_get_portal_audit_export_v1(one)->>'content')::jsonb,
  api.ui_portal_client_audit_v1('{"category":"fixture"}') #> '{rows,0}', 'JSONL is exactly the filtered Explorer projection') FROM jobs;
SELECT is(api.ui_get_portal_audit_export_v1(one) #>> '{manifest,client_id}', client_id::text, 'signed client scope') FROM jobs, audit_fx;
SELECT results_eq($$SELECT action FROM public.audit_events, jobs, audit_fx WHERE resource_id = one::text
  AND metadata->>'client_id' = client_id::text AND outcome = 'success' ORDER BY action$$,
  ARRAY['audit.export_completed','audit.export_downloaded','audit.export_requested'], 'request, completion and first download recorded once');
UPDATE public.audit_export_jobs SET manifest = manifest - 'signature' WHERE id = (SELECT bulk FROM jobs);
SELECT throws_ok($$SELECT api.ui_get_portal_audit_export_v1(bulk) FROM jobs$$, 'PAX02', NULL, 'unsigned content is never returned');
UPDATE public.users SET status = 'suspended' FROM audit_fx WHERE id = person_id;
SELECT throws_ok($$SELECT api.ui_get_portal_audit_export_v1(one) FROM jobs$$, '42501', NULL, 'inactive requester denied');
UPDATE public.users SET status = 'active' FROM audit_fx WHERE id = person_id;
UPDATE public.audit_export_jobs SET content = 'partial' WHERE id = (SELECT csv FROM jobs);
SELECT throws_ok($$SELECT api.ui_get_portal_audit_export_v1(csv) FROM jobs$$, 'PAX02', NULL, 'tampered bytes fail closed');
UPDATE public.audit_export_jobs SET expires_at = now() WHERE id = (SELECT one FROM jobs);
SELECT is(api.ui_get_portal_audit_export_v1(one)->>'status', 'expired', 'expiry enforced before cron') FROM jobs;
SELECT ok(content IS NULL AND manifest IS NULL, 'expired bytes and manifest erased') FROM public.audit_export_jobs, jobs WHERE id = one;

SELECT * FROM finish();
ROLLBACK;
