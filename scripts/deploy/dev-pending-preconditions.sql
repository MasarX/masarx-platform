-- Read what the pending migrations depend on. Run in a read-only transaction.
-- The report has names, counts and hashes only. Compare the hashes with a from-zero build that
-- stops at the same applied revision.
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path = pg_catalog;

\ir webhook-receipt-delta.sql

WITH functions AS (
  SELECT p.oid::regprocedure::text AS name, md5(replace(pg_get_functiondef(p.oid), E'\r\n', E'\n')) AS hash
  FROM pg_proc p
  WHERE p.pronamespace::regnamespace::text IN ('public', 'api', 'workflow_handlers') AND p.prokind IN ('f', 'p')
    AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
), relations AS (
  SELECT c.oid::regclass::text AS name, md5(concat_ws('|', c.relkind, c.relrowsecurity, c.relforcerowsecurity,
    (SELECT string_agg(concat_ws(' ', a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull,
        pg_get_expr(d.adbin, d.adrelid)), ',' ORDER BY a.attname)
      FROM pg_attribute a LEFT JOIN pg_attrdef d ON (d.adrelid, d.adnum) = (a.attrelid, a.attnum)
      WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped),
    (SELECT string_agg(k.conname || ' ' || pg_get_constraintdef(k.oid), ',' ORDER BY k.conname)
      FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype <> 'n' AND k.conparentid = 0),
    (SELECT string_agg(pg_get_indexdef(i.indexrelid), ',' ORDER BY i.indexrelid::regclass::text)
      FROM pg_index i WHERE i.indrelid = c.oid),
    (SELECT string_agg(concat_ws(' ', p.polname, p.polcmd, pg_get_expr(p.polqual, p.polrelid),
        pg_get_expr(p.polwithcheck, p.polrelid)), ',' ORDER BY p.polname) FROM pg_policy p WHERE p.polrelid = c.oid),
    (SELECT string_agg(pg_get_triggerdef(t.oid), ',' ORDER BY t.tgname)
      FROM pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal),
    CASE WHEN c.relkind = 'v' THEN pg_get_viewdef(c.oid) END)) AS hash
  FROM pg_class c
  WHERE c.relnamespace::regnamespace::text IN ('public', 'api') AND c.relkind IN ('r', 'p', 'v', 'm')
    AND NOT c.relispartition
), objects AS (
  -- One row for each part of a table, so a relation hash that differs can be traced to its part.
  SELECT kind, c.oid::regclass::text || ' ' || part.name AS name, md5(definition) AS hash
  FROM pg_class c CROSS JOIN LATERAL (
    SELECT 'column', a.attname::text, concat_ws(' ', format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid))
      FROM pg_attribute a LEFT JOIN pg_attrdef d ON (d.adrelid, d.adnum) = (a.attrelid, a.attnum)
      WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    UNION ALL SELECT 'constraint', k.conname, pg_get_constraintdef(k.oid)
      FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype <> 'n' AND k.conparentid = 0
    UNION ALL SELECT 'index', i.indexrelid::regclass::text, pg_get_indexdef(i.indexrelid)
      FROM pg_index i WHERE i.indrelid = c.oid
    UNION ALL SELECT 'policy', p.polname, concat_ws(' ', p.polcmd, p.polroles::regrole[]::text,
        pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid))
      FROM pg_policy p WHERE p.polrelid = c.oid
    UNION ALL SELECT 'trigger', t.tgname, pg_get_triggerdef(t.oid)
      FROM pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal
  ) part(kind, name, definition)
  WHERE c.relnamespace::regnamespace::text IN ('public', 'api') AND c.relkind IN ('r', 'p') AND NOT c.relispartition
), partitions AS (
  SELECT c.oid::regclass::text AS name, md5((SELECT string_agg(p.polname, ',' ORDER BY p.polname)
    FROM pg_policy p WHERE p.polrelid = c.oid)) AS hash
  FROM pg_class c WHERE c.relispartition AND c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
), settings AS (
  SELECT concat_ws(' ', s.category, s.scope_type, row_number() OVER (PARTITION BY s.category, s.scope_type
      ORDER BY md5(s.cached_value::text))) AS name, md5(s.cached_value::text) AS hash
  FROM public.settings s
), setting_keys AS (
  SELECT concat_ws(' ', s.category, entry.key) AS name, md5(entry.value::text) AS hash
  FROM public.settings s CROSS JOIN LATERAL jsonb_each(s.cached_value) entry
  WHERE s.scope_type = 'global' AND jsonb_typeof(s.cached_value) = 'object'
), schemas AS (
  SELECT concat_ws(' ', category, version, is_active) AS name, md5(schema::text) AS hash FROM public.schema_registry
), lookups AS (
  SELECT d.category AS name, md5(string_agg(concat_ws(' ', v.value, v.status), ',' ORDER BY v.value)) AS hash
  FROM public.lookup_definitions d LEFT JOIN public.lookup_values v ON v.lookup_definition_id = d.id GROUP BY d.category
), report(kind, name, hash) AS (
  SELECT 'function', * FROM functions
  UNION ALL SELECT 'relation', * FROM relations
  UNION ALL SELECT * FROM objects
  UNION ALL SELECT 'partition', * FROM partitions
  UNION ALL SELECT 'setting', * FROM settings
  UNION ALL SELECT 'setting_key', * FROM setting_keys
  UNION ALL SELECT 'schema', * FROM schemas
  UNION ALL SELECT 'lookup', * FROM lookups
)
SELECT concat_ws(E'\t', kind, left(hash, 12), name) FROM report ORDER BY kind, name;

SELECT concat_ws(E'\t', 'count', name, value) FROM (VALUES
  ('applied_revision', (SELECT max(version) FROM supabase_migrations.schema_migrations)),
  ('shipments_with_two_ratings', (SELECT count(*)::text FROM (
    SELECT FROM public.feedback_events WHERE shipment_id IS NOT NULL AND rating IS NOT NULL
    GROUP BY organization_id, shipment_id HAVING count(*) > 1) duplicate)),
  ('route_plans', (SELECT count(*)::text FROM public.route_plans)),
  ('recipients', (SELECT count(*)::text FROM public.recipients)),
  ('outbound_jobs_due', (SELECT count(*)::text FROM public.outbound_calls
    WHERE status IN ('pending_edge', 'failed') AND scheduled_at <= now()
      AND (lease_expires_at IS NULL OR lease_expires_at < now())
      AND (status <> 'failed' OR retry_count < max_retries))),
  ('outbound_wake_age_seconds', (SELECT round(extract(epoch FROM now() - max(last_run_at)))::text
    FROM public.cron_config WHERE worker_name = 'outbound_wake_relay')),
  ('outbound_wake_alerts_last_day', (SELECT count(*)::text FROM public.ops_alerts
    WHERE alert_type LIKE 'outbound_wake%' AND created_at >= now() - interval '1 day'))
) counts(name, value) ORDER BY name;
