-- Track 5 PR 5B: Console V2 System Owner SLO dashboard read contract.
-- Probe and alert rows are platform-wide. The invoker views and executor RLS
-- policy keep the read boundary in the database while allowing only platform
-- users with observability.read to inspect the redacted operational signals.
BEGIN;

SET LOCAL lock_timeout = '10s';

CREATE VIEW api.ops_probe_samples
WITH (security_invoker = true) AS
SELECT id, service_id, sampled_at, success, status_code, latency_ms, failure_code
FROM public.ops_probe_samples;

CREATE VIEW api.ops_slo_alert_events
WITH (security_invoker = true) AS
SELECT DISTINCT ON (service_id, alert_kind) id, service_id, alert_kind, event_type, state, burn_rate, short_burn_rate,
       long_samples, short_samples, occurred_at
FROM public.ops_slo_alert_events
WHERE occurred_at <= statement_timestamp()
ORDER BY service_id, alert_kind, occurred_at DESC;

REVOKE ALL ON api.ops_probe_samples, api.ops_slo_alert_events FROM PUBLIC, anon, ui_rpc_executor;
GRANT SELECT ON api.ops_probe_samples, api.ops_slo_alert_events TO authenticated, service_role, ui_rpc_executor;

-- ui_list_resource_v1 is owned by ui_rpc_executor. The API views stay
-- security-invoker, so the executor needs only read access to these two
-- redacted source tables and their existing RLS policies remain effective.
REVOKE ALL ON public.ops_probe_samples, public.ops_slo_alert_events
  FROM PUBLIC, anon, authenticated, ui_rpc_executor;
GRANT SELECT ON public.ops_probe_samples, public.ops_slo_alert_events TO ui_rpc_executor;

-- The registry executor is restricted to six entrypoints. Keep this reader
-- relation-free and subject to the same probe RLS as the registry.
CREATE ROLE slo_window_reader NOLOGIN NOINHERIT NOBYPASSRLS;
GRANT USAGE ON SCHEMA public, api TO slo_window_reader;
GRANT EXECUTE ON FUNCTION public.is_platform_user(), public.user_has_capability_v1(text,text,uuid) TO slo_window_reader;
GRANT SELECT ON api.ops_probe_samples TO slo_window_reader;
GRANT SELECT (id, service_id, sampled_at, success, status_code, latency_ms, failure_code)
  ON public.ops_probe_samples TO slo_window_reader;
CREATE POLICY ops_probe_samples_console_read ON public.ops_probe_samples
  FOR SELECT TO ui_rpc_executor, slo_window_reader
  USING ((SELECT public.is_platform_user()) AND (SELECT public.user_has_capability_v1('observability.read', 'platform', NULL)));

CREATE POLICY ops_slo_alert_events_console_read ON public.ops_slo_alert_events
  FOR SELECT TO ui_rpc_executor
  USING ((SELECT public.is_platform_user()) AND (SELECT public.user_has_capability_v1('observability.read', 'platform', NULL)));

CREATE FUNCTION public.ui_slo_windows_v1(p_services jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (public.is_platform_user() AND public.user_has_capability_v1('observability.read','platform',NULL)) IS NOT TRUE THEN
    RAISE EXCEPTION 'Platform telemetry access required' USING ERRCODE = '42501';
  END IF;
  IF (jsonb_array_length(p_services) BETWEEN 1 AND 64) IS NOT TRUE OR EXISTS (
    SELECT FROM jsonb_to_recordset(p_services) s(id text, step integer, spans integer[])
    WHERE (length(id) BETWEEN 1 AND 128 AND step > 0 AND cardinality(spans) BETWEEN 1 AND 5) IS NOT TRUE
       OR EXISTS (SELECT FROM unnest(spans) n WHERE (n BETWEEN 1 AND 31622400 AND n % nullif(step, 0) = 0) IS NOT TRUE)
  ) THEN
    RAISE EXCEPTION 'Invalid SLO windows' USING ERRCODE = '22023';
  END IF;
  -- The unique (service_id, sampled_at) index makes aligned counts exact.
  -- Null means a gap in that span, independently of every other span.
  RETURN (
    SELECT jsonb_agg(jsonb_build_object('service_id', id, 'failures', (
      SELECT jsonb_object_agg(span, CASE WHEN n * step = span THEN failures END)
      FROM unnest(spans) span
      CROSS JOIN LATERAL (
        SELECT count(*) n, count(*) FILTER (WHERE NOT success) failures
        FROM api.ops_probe_samples
        WHERE service_id = s.id AND sampled_at > tick - make_interval(secs => span)
          AND sampled_at <= tick AND mod(extract(epoch FROM sampled_at), step) = 0
      ) stats
    ), 'samples', COALESCE((
      SELECT jsonb_agg(history ORDER BY sampled_at DESC) FROM (
        SELECT id, sampled_at, success, latency_ms, failure_code FROM api.ops_probe_samples
        WHERE service_id = s.id AND sampled_at <= tick AND mod(extract(epoch FROM sampled_at), step) = 0
        ORDER BY sampled_at DESC LIMIT 12
      ) history
    ), '[]')) ORDER BY s.id)
    FROM jsonb_to_recordset(p_services) s(id text, step integer, spans integer[])
    CROSS JOIN LATERAL (SELECT date_bin(make_interval(secs => step), statement_timestamp(), 'epoch') tick) t
  );
END $$;
REVOKE ALL ON FUNCTION public.ui_slo_windows_v1(jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.ui_slo_windows_v1(jsonb) TO authenticated;
GRANT slo_window_reader TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
GRANT CREATE ON SCHEMA public TO slo_window_reader;
ALTER FUNCTION public.ui_slo_windows_v1(jsonb) OWNER TO slo_window_reader;
REVOKE CREATE ON SCHEMA public FROM slo_window_reader;
REVOKE slo_window_reader FROM CURRENT_USER;
CREATE FUNCTION api.ui_slo_windows_v1(p_services jsonb) RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp
AS $$ SELECT public.ui_slo_windows_v1(p_services) $$;
REVOKE ALL ON FUNCTION api.ui_slo_windows_v1(jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.ui_slo_windows_v1(jsonb) TO authenticated;

DO $$
DECLARE
  v_setting RECORD;
  v_add JSONB;
  v_path text[];
  v_item constant jsonb := '{
    "id":"platform-slo","key":"platform-slo","href":"/platform/slo","route":"/platform/slo",
    "label":"SLO error budget","label_ar":"اتفاقيات مستوى الخدمة وميزانية الأخطاء","icon":"gauge",
    "capability":"observability.read","required_scope_type":"platform"
  }'::jsonb;
  v_access constant jsonb := '{
    "allow_view_relation":true,"id_column":"id","scope":"global",
    "read_scope_types":["platform"],"capability_read":"observability.read"
  }';
  v_new JSONB := jsonb_build_array(
    v_access || '{
      "key":"ops_probe_samples","relation":"api.ops_probe_samples",
      "select":["id","service_id","sampled_at","success","status_code","latency_ms","failure_code"],
      "filters":[{"key":"after","column":"sampled_at","op":"gt"},{"key":"through","column":"sampled_at","op":"lte"}],
      "columns":[
        {"key":"service_id","label":"Service","sortable":true,"filterable":true},
        {"key":"sampled_at","label":"Sampled","format":"datetime","sortable":true},
        {"key":"success","label":"Success","sortable":true,"filterable":true},
        {"key":"status_code","label":"Status code","sortable":true,"type":"number"},
        {"key":"latency_ms","label":"Latency","sortable":true,"type":"number"},
        {"key":"failure_code","label":"Failure code","sortable":true,"filterable":true}
      ]}'::jsonb,
    v_access || '{
      "key":"ops_slo_alert_events","relation":"api.ops_slo_alert_events",
      "select":["id","service_id","alert_kind","event_type","state","burn_rate","short_burn_rate","long_samples","short_samples","occurred_at"],
      "columns":[
        {"key":"service_id","label":"Service","sortable":true,"filterable":true},
        {"key":"alert_kind","label":"Alert","sortable":true,"filterable":true},
        {"key":"event_type","label":"Event","sortable":true,"filterable":true},
        {"key":"state","label":"State","sortable":true,"filterable":true},
        {"key":"burn_rate","label":"Burn rate","sortable":true,"type":"number"},
        {"key":"short_burn_rate","label":"Short burn rate","sortable":true,"type":"number"},
        {"key":"long_samples","label":"Long samples","sortable":true,"type":"number"},
        {"key":"short_samples","label":"Short samples","sortable":true,"type":"number"},
        {"key":"occurred_at","label":"Occurred","format":"datetime","sortable":true}
      ]}'::jsonb);
BEGIN
  FOR v_setting IN
    SELECT s.scope_type, s.scope_id, sv.value, sv.schema_version
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id
      AND sv.category = s.category AND sv.scope_hash = s.scope_hash
    WHERE s.category = 'ui_read_registry'
      AND s.scope_type IN ('global', 'platform')
      AND jsonb_typeof(sv.value->'resources') = 'array'
    ORDER BY s.scope_type, s.scope_id
    FOR UPDATE OF s, sv
  LOOP
    SELECT jsonb_agg(item) INTO v_add FROM jsonb_array_elements(v_new) item
     WHERE NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(v_setting.value->'resources') resource
       WHERE resource->>'key' = item->>'key'
     );
    IF v_add IS NOT NULL THEN
      PERFORM public.upsert_settings_value_v1(
        'ui_read_registry', v_setting.scope_type, v_setting.scope_id,
        jsonb_set(v_setting.value, '{resources}', v_setting.value->'resources' || v_add),
        'migration:20261231165215_track5_slo_dashboard_contract_v1.sql', v_setting.schema_version,
        'Register Track 5 SLO dashboard telemetry reads');
    END IF;
  END LOOP;
  FOR v_setting IN
    SELECT s.scope_type, s.scope_id, sv.value, sv.schema_version
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
     WHERE s.category = 'ui_navigation' AND s.scope_type IN ('global', 'platform')
       AND jsonb_typeof(sv.value#>'{apps,console,sections}') = 'array'
       AND NOT jsonb_path_exists(sv.value, '$.apps.console.sections[*].items[*] ? (@.route == "/platform/slo" || @.href == "/platform/slo")')
     FOR UPDATE OF s, sv
  LOOP
    SELECT ARRAY['apps','console','sections',(ordinality - 1)::text,'items'] INTO v_path
      FROM jsonb_array_elements(v_setting.value#>'{apps,console,sections}') WITH ORDINALITY
     WHERE value->>'id' = 'platform' AND jsonb_typeof(value->'items') = 'array' LIMIT 1;
    CONTINUE WHEN v_path IS NULL;
    PERFORM public.upsert_settings_value_v1('ui_navigation', v_setting.scope_type, v_setting.scope_id,
      jsonb_set(v_setting.value, v_path, (v_setting.value#>v_path) || jsonb_build_array(v_item)),
      'migration:20261231165215_track5_slo_dashboard_contract_v1.sql', v_setting.schema_version,
      'Add the SLO dashboard to the platform menu');
  END LOOP;
  DELETE FROM public.settings_cache WHERE cache_key LIKE 'ui_read_registry:%' OR cache_key LIKE 'ui_navigation:%';
END $$;

COMMIT;
