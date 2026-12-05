-- The probe creates one relay job per run. Require its tagged fixture owner as well as its context.
WITH bounds AS (
  SELECT statement_timestamp() AS observed_at,
    statement_timestamp() - interval '1 hour' AS window_start
), candidates AS (
  SELECT o.id, o.status, o.created_at, o.scheduled_at, o.lease_expires_at, o.completed_at,
    o.edge_lease_token IS NOT NULL AS has_lease
  FROM public.outbound_calls o
  JOIN public.providers p ON o.target_type = 'provider' AND o.target_id = p.id
  JOIN public.organizations org ON org.id = p.organization_id
  CROSS JOIN bounds b
  WHERE o.created_at BETWEEN b.window_start AND b.observed_at
    AND org.slug = 'dev-outbound-probe-' || :'probe_run'
    AND p.name = 'dev-outbound-probe'
    AND o.context @> jsonb_build_object('probe_marker', 'dev-outbound-probe',
      'probe_run', :'probe_run', 'probe_lane', 'relay', 'organization_id', org.id)
  LIMIT 2
), job AS (
  SELECT id, status, created_at, scheduled_at, lease_expires_at, completed_at, has_lease
  FROM candidates WHERE (SELECT count(*) FROM candidates) = 1
), transitions AS (
  SELECT a.created_at, a.id AS audit_id, a.row_old->>'status' AS prior_status,
    a.row_new->>'status' AS status,
    (a.row_old->>'scheduled_at')::timestamptz AS prior_scheduled_at,
    a.row_old->>'edge_lease_token' IS NOT NULL AS had_lease,
    a.row_new->>'edge_lease_token' IS NOT NULL AS has_lease
  FROM job j
  JOIN public.audit_table_changes a ON a.pk->>'id' = j.id::text
  CROSS JOIN bounds b
  WHERE a.schema_name = 'public' AND a.table_name = 'outbound_calls' AND a.op = 'UPDATE'
    AND a.created_at BETWEEN GREATEST(b.window_start, j.created_at) AND b.observed_at
    AND (a.row_old->>'status' IS DISTINCT FROM a.row_new->>'status'
      OR a.row_old->>'edge_lease_token' IS DISTINCT FROM a.row_new->>'edge_lease_token'
      OR a.row_old->>'lease_expires_at' IS DISTINCT FROM a.row_new->>'lease_expires_at')
  ORDER BY a.created_at, a.id
  LIMIT 51
)
SELECT jsonb_build_object(
  'window_start', b.window_start,
  'observed_at', b.observed_at,
  'scheduler', (
    SELECT jsonb_build_object('enabled', enabled, 'interval_seconds', interval_seconds, 'last_run_at', last_run_at)
    FROM public.cron_config WHERE worker_name = 'outbound_wake_relay'
  ),
  'matching_jobs', (SELECT count(*) FROM candidates),
  'job', (SELECT to_jsonb(j) - 'id' FROM job j),
  'transitions', COALESCE((
    SELECT jsonb_agg(to_jsonb(t) - 'audit_id' ORDER BY created_at, audit_id) FROM transitions t
  ), '[]'::jsonb)
) AS outbound_wake_readback_report
FROM bounds b
\gset
