-- pgTAP: technical logs are deleted after 90 days, their old partitions are dropped, and the erasure of an organization reaches the
-- logs that stay longer, also in the archive. The logs of another organization stay.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(32);

CREATE TEMP TABLE lpr(key text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO lpr(key) VALUES ('org_a'), ('org_b'), ('staff'), ('provider'), ('provider_a'), ('provider_b');
CREATE FUNCTION pg_temp.i(text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM lpr WHERE key = $1 $$;
SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO organizations(id, name, slug) SELECT id, 'Logs ' || key, 'lpr-' || id FROM lpr WHERE key LIKE 'org%';
SELECT set_config('app.organization_onboarding_source', '', true);
INSERT INTO providers(id, organization_id, name, provider_type, enabled, metadata)
SELECT pg_temp.i('provider_' || k), pg_temp.i('org_' || k), 'Logs provider ' || k, 'comms', TRUE, '{"base_url":"https://example.test"}' FROM unnest(ARRAY['a', 'b']) k;
INSERT INTO users(id, organization_id, email, full_name, user_type, status, access_scope_type)
VALUES (pg_temp.i('staff'), '00000000-0000-0000-0000-000000000000', 'staff-' || pg_temp.i('staff') || '@example.test', 'Staff', 'super_admin', 'active', 'platform');

-- One row of each log per organization, at any time.
CREATE FUNCTION pg_temp.log(p_table text, p_at timestamptz) RETURNS void LANGUAGE plpgsql AS $$
DECLARE o text;
BEGIN
  SET LOCAL session_replication_role = replica;
  FOREACH o IN ARRAY ARRAY['org_a', 'org_b'] LOOP
    CASE p_table
      WHEN 'api_call_log' THEN INSERT INTO api_call_log(id, organization_id, operation, method, url, "timestamp") VALUES (gen_random_uuid(), pg_temp.i(o), 'x', 'GET', 'https://example.test', p_at);
      WHEN 'webhook_log' THEN INSERT INTO webhook_log(id, organization_id, direction, method, url, retry_count, "timestamp") VALUES (gen_random_uuid(), pg_temp.i(o), 'in', 'POST', 'https://example.test', 0, p_at);
      WHEN 'ops_alerts' THEN INSERT INTO ops_alerts(id, organization_id, alert_type, severity, created_at) VALUES (gen_random_uuid(), pg_temp.i(o), 'x', 'warning', p_at);
      WHEN 'provider_health_logs' THEN INSERT INTO provider_health_logs(id, organization_id, provider_id, status, created_at) VALUES (gen_random_uuid(), pg_temp.i(o), pg_temp.i('provider'), 'healthy', p_at);
      WHEN 'settings_resolution_log' THEN INSERT INTO settings_resolution_log(id, organization_id, category, scope_path, winning_scope_type, inputs, resolved_at) VALUES (gen_random_uuid(), pg_temp.i(o), 'x', '[]', 'global', '{"recipient":"synthetic"}', p_at);
      WHEN 'decision_log' THEN INSERT INTO decision_log(id, organization_id, decision_category, resource_type, resource_id, decision_point, decision_outcome, decision_reason, "timestamp")
        VALUES (gen_random_uuid(), pg_temp.i(o), 'x', 'x', gen_random_uuid(), 'x', 'x', 'synthetic', p_at);
      WHEN 'audit_table_changes' THEN INSERT INTO audit_table_changes(id, organization_id, schema_name, table_name, op, pk, created_at)
        VALUES (gen_random_uuid(), pg_temp.i(o), 'public', 'shipments', 'INSERT', '{}'::jsonb, p_at);
      WHEN 'finance_events' THEN EXECUTE format('INSERT INTO %s(organization_id) VALUES (%L)', 'archive.finance_events_lpr', pg_temp.i(o));
    END CASE;
  END LOOP;
  SET LOCAL session_replication_role = origin;
END $$;
CREATE FUNCTION pg_temp.left(p_table text, o text) RETURNS int LANGUAGE plpgsql AS $$
DECLARE n int;
BEGIN
  EXECUTE format('SELECT count(*) FROM %s WHERE organization_id = $1', p_table) INTO n USING pg_temp.i(o);
  RETURN n;
END $$;
CREATE TEMP TABLE lpr_table(name text, stays boolean);
INSERT INTO lpr_table VALUES ('api_call_log', false), ('webhook_log', false), ('ops_alerts', false), ('provider_health_logs', false), ('settings_resolution_log', false), ('decision_log', true), ('audit_table_changes', true);

-- A partition around the limit of 90 days, with a row on each side of it.
SELECT format('CREATE TABLE public.%I PARTITION OF public.%I FOR VALUES FROM (%L) TO (%L)', name || '_lpr_limit', name || '_p0', date_trunc('day', now()) - interval '95 days', date_trunc('day', now()) - interval '85 days')
  FROM lpr_table WHERE name NOT IN ('settings_resolution_log', 'decision_log', 'audit_table_changes') \gexec
SELECT pg_temp.log(name, now() - a) FROM lpr_table, unnest(ARRAY['90 days 1 minute', '89 days 23 hours']::interval[]) a WHERE name NOT IN ('settings_resolution_log', 'decision_log', 'audit_table_changes');
CREATE TEMP TABLE lpr_purge AS SELECT purge_log_retention_v1() AS result;
SELECT is(pg_temp.left(name || '_lpr_limit', 'org_a') || ' ' || (result->('public.' || name)->'errors')::text, '1 []', name || ': the purge deletes the row that is older than 90 days, and no other')
  FROM lpr_table, lpr_purge WHERE name NOT IN ('settings_resolution_log', 'decision_log', 'audit_table_changes');

-- Partitions whose period is over.
SELECT ok(
  COALESCE('lock_timeout=10s' = ANY(proconfig), false),
  'archive_old_partitions bounds lock waits with lock_timeout=10s'
) FROM pg_proc WHERE oid = 'public.archive_old_partitions()'::regprocedure;
SELECT format('CREATE TABLE public.%I PARTITION OF public.%I FOR VALUES FROM (%L) TO (%L)', name || '_lpr_old', name || '_p0', '1990-01-01', '1990-02-01') FROM lpr_table \gexec
SELECT pg_temp.log(name, '1990-01-15') FROM lpr_table;
CREATE TEMP TABLE lpr_archive AS SELECT * FROM archive_old_partitions();
SELECT is((SELECT archived_to FROM lpr_archive a WHERE a.partition_name = t.name || '_lpr_old'), CASE WHEN stays THEN 'archive.' || name || '_lpr_old' ELSE 'deleted' END, name || CASE WHEN stays THEN ': an old partition goes to the archive' ELSE ': an old partition is dropped' END) FROM lpr_table t;
SELECT is((SELECT count(*)::int FROM lpr_archive WHERE table_name = 'settings_resolution_log' AND partition_name <> 'settings_resolution_log_lpr_old'), 0, 'settings resolutions of the last 12 months stay');

-- Earlier partitions that are in the archive already, and one of the finance ledger, which has its own period.
CREATE TABLE archive.api_call_log_lpr_archived (LIKE public.api_call_log);
INSERT INTO archive.api_call_log_lpr_archived(id, organization_id, operation, method, url, "timestamp") SELECT gen_random_uuid(), pg_temp.i(o), 'x', 'GET', 'https://example.test', '1990-01-15' FROM unnest(ARRAY['org_a', 'org_b']) o, generate_series(1, 3);
CREATE TABLE archive.provider_health_logs_lpr_archived (LIKE public.provider_health_logs);
INSERT INTO archive.provider_health_logs_lpr_archived(id, organization_id, provider_id, status, error_message, created_at)
SELECT gen_random_uuid(), NULL, pg_temp.i('provider_' || k), 'unhealthy', 'synthetic', '1990-01-15' FROM unnest(ARRAY['a', 'b']) k;
CREATE TABLE archive.finance_events_lpr (organization_id uuid);
SELECT pg_temp.log('finance_events', now());
SELECT pg_temp.log(name, now()) FROM lpr_table WHERE name IN ('settings_resolution_log', 'provider_health_logs');
INSERT INTO public.provider_health_logs(id, organization_id, provider_id, status, error_message, created_at)
SELECT gen_random_uuid(), NULL, pg_temp.i('provider_' || k), 'unhealthy', 'synthetic', now() FROM unnest(ARRAY['a', 'b']) k;

SELECT throws_ok(format('SELECT tenant_erase_logs_v1(%L, 0)', pg_temp.i('org_a')), '22023', 'p_batch must be >= 1', 'p_batch < 1 is rejected');
SELECT throws_ok(format('SELECT tenant_erase_logs_v1(%L)', pg_temp.i('org_a')), '22023', 'tenant_not_closed', 'the logs of an open organization are not erased');
SELECT ok(NOT has_function_privilege(r, 'public.tenant_erase_logs_v1(uuid,integer)', 'EXECUTE'), r || ' cannot erase logs directly') FROM unnest(ARRAY['authenticated', 'service_role']) r;
INSERT INTO organization_lifecycle(organization_id, status) VALUES (pg_temp.i('org_a'), 'closed') ON CONFLICT (organization_id) DO UPDATE SET status = 'closed';
SELECT set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.i('staff'), 'role', 'authenticated')::text, true), set_config('request.jwt.claim.sub', pg_temp.i('staff')::text, true), set_config('request.jwt.claim.role', 'authenticated', true);
\ir ../helpers/tenant_storage_fixture.psql
\ir ../helpers/tenant_erasure_fixture.psql
-- A mixed export can lose its cleanup proof between phases. Keep the real
-- storage readiness check and vary only the private export response.
CREATE TABLE IF NOT EXISTS public.platform_export_job_tenants (organization_id uuid);
CREATE TEMP TABLE export_proof(remaining integer);
INSERT INTO export_proof VALUES (0);
CREATE OR REPLACE FUNCTION public.platform_export_erasure_ready_v1(p_organization_id uuid)
RETURNS boolean LANGUAGE sql VOLATILE AS $$
  UPDATE pg_temp.export_proof SET remaining = remaining - 1
    WHERE p_organization_id = pg_temp.i('org_a') RETURNING remaining >= 0;
$$;
REVOKE ALL ON FUNCTION public.platform_export_erasure_ready_v1(uuid) FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
CREATE FUNCTION pg_temp.erase() RETURNS SETOF text LANGUAGE plpgsql AS $$
DECLARE state text;
BEGIN
  PERFORM api.tenant_storage_claim_deletions_v1(1);
  PERFORM api.tenant_lifecycle_change_v1(jsonb_build_object('organization_id', pg_temp.i('org_a'),
    'action', 'request_erase', 'reason', 'Requested', 'confirm_name', 'Logs org_a'));
  FOR phase IN 1..3 LOOP
    FOR n IN 1..40 LOOP
      UPDATE pg_temp.export_proof SET remaining = phase - 1;
      PERFORM public.tenant_erasure_tick_v1();
      EXIT WHEN (SELECT remaining < 0 FROM pg_temp.export_proof);
    END LOOP;
    RETURN NEXT ok((SELECT remaining = -1 FROM pg_temp.export_proof) AND EXISTS (
      SELECT FROM organization_lifecycle WHERE organization_id = pg_temp.i('org_a') AND status = 'closed'
        AND (phase <> 1 OR erase_step = 0))
      AND pg_temp.left('archive.api_call_log_lpr_archived','org_a') = CASE WHEN phase < 3 THEN 3 ELSE 0 END,
      (ARRAY['pending export blocks relational work','in-flight cleanup blocks log deletion',
             'late upload blocks final completion'])[phase]);
  END LOOP;
  UPDATE pg_temp.export_proof SET remaining = 120;
  FOR n IN 1..40 LOOP
    PERFORM public.tenant_erasure_tick_v1();
    SELECT status INTO state FROM public.organization_lifecycle WHERE organization_id = pg_temp.i('org_a');
    EXIT WHEN state = 'erased';
  END LOOP;
  RETURN NEXT is(state, 'erased', 'confirmed cleanup lets the server finish');
END $$;
SELECT * FROM pg_temp.erase();
CREATE TEMP TABLE lpr_place(name text, a int, b int);
INSERT INTO lpr_place VALUES ('archive.decision_log_lpr_old', 0, 1), ('archive.api_call_log_lpr_archived', 0, 3), ('archive.audit_table_changes_lpr_old', 1, 1), ('archive.finance_events_lpr', 1, 1);
SELECT is(ARRAY[pg_temp.left(name, 'org_a'), pg_temp.left(name, 'org_b')], ARRAY[a, b], name || CASE a WHEN 0 THEN ': its rows are gone, those of the other one stay' ELSE ' stays as it was' END) FROM lpr_place;
SELECT is((SELECT string_agg(name || ' ' || pg_temp.left(name, 'org_a') || ' ' || (pg_temp.left(name, 'org_b') > 0), ', ' ORDER BY name) FROM lpr_table WHERE name IN ('settings_resolution_log', 'provider_health_logs')),
  'provider_health_logs 0 true, settings_resolution_log 0 true', 'so are its settings resolutions and provider health records');
SELECT is(
  ARRAY[
    (SELECT count(*)::int FROM public.provider_health_logs WHERE provider_id = pg_temp.i('provider_a')),
    (SELECT count(*)::int FROM public.provider_health_logs WHERE provider_id = pg_temp.i('provider_b'))
  ],
  ARRAY[0, 1],
  'public.provider_health_logs rows with NULL organization_id owned via provider_id are erased for org_a only'
);
SELECT is(
  ARRAY[
    (SELECT count(*)::int FROM archive.provider_health_logs_lpr_archived WHERE provider_id = pg_temp.i('provider_a')),
    (SELECT count(*)::int FROM archive.provider_health_logs_lpr_archived WHERE provider_id = pg_temp.i('provider_b'))
  ],
  ARRAY[0, 1],
  'archive.provider_health_logs rows with NULL organization_id owned via provider_id are erased for org_a only'
);

-- What the log of settings resolutions keeps.
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true), set_config('request.jwt.claim.sub', '', true), set_config('request.jwt.claim.role', 'service_role', true);
CREATE TEMP TABLE lpr_input(name text, given jsonb, kept jsonb);
INSERT INTO lpr_input VALUES
  ('a message reply without its recipient', '{"client_id":"c","message_id":"m","recipient":"synthetic"}', '{"client_id":"c","message_id":"m"}'),
  ('a workflow step without the content of its task', '{"stage_key":"s","context":{"client_id":"c","binding_payload":{"task":{"metadata":{"email":"synthetic"}}}}}', '{"stage_key":"s","context":{"client_id":"c"}}'),
  ('a value that is no object as it is', '["x"]', '["x"]');
CREATE TEMP TABLE lpr_kept AS SELECT name, kept, log_settings_resolution(pg_temp.i('org_b'), 'lpr', 'global', NULL, NULL, NULL, 1, '[]', given, NULL) AS id FROM lpr_input;
SELECT is((SELECT inputs FROM settings_resolution_log l WHERE l.id = k.id), k.kept, 'the log keeps ' || k.name) FROM lpr_kept k;
SELECT marketing_lead_request_create_v1(p_email => 'lpr-lead@example.test', p_company => 'Synthetic', p_notes => 'lpr synthetic note', p_turnstile_verified => true) \g /dev/null
SELECT is((SELECT count(*)::int FROM tasks WHERE metadata->>'email' = 'lpr-lead@example.test') || ' ' || (SELECT count(*)::int FROM settings_resolution_log WHERE inputs::text ~ 'lpr-lead|lpr synthetic'), '1 0', 'a lead gets its task, and the log does not hold its contact');

SELECT * FROM finish();
ROLLBACK;
