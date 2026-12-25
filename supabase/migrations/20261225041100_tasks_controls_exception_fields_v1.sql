-- Console V2 resolves delivery exceptions from the tasks read, which hides task metadata.
-- Expose only the four fields its Exceptions screen needs, on exception review tasks alone.
-- Also restore the task type column and filter. 20261026190000 removed the filter because its
-- name contains "key", so every task list by type silently returned tasks of all types.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

-- Same view with four columns appended; replacing it keeps its existing grants.
CREATE OR REPLACE VIEW api.tasks_controls_v1 WITH (security_invoker = true) AS
WITH task_projection AS (
 SELECT
   t.*,
   CASE
     WHEN t.resource_type = 'route_stop' AND stop_rr.id IS NOT NULL
       THEN rs.planned_window_start_at
     WHEN t.resource_type = 'route_run' AND direct_rr.id IS NOT NULL
       THEN direct_rr.planned_start_at
     ELSE NULL
   END AS planned_at,
   COALESCE(
     NULLIF(t.metadata->>'area', ''),
     NULLIF(t.metadata#>>'{address,district}', ''),
     NULLIF(t.metadata#>>'{address,city}', ''),
     NULLIF(t.metadata->>'city', ''),
     ''
   ) AS area,
   COALESCE(
     NULLIF(t.metadata->>'reference', ''),
     NULLIF(t.metadata#>>'{customer,reference}', ''),
     t.id::text
   ) AS sort_code
 FROM public.tasks t
 LEFT JOIN public.route_stops rs
   ON t.resource_type = 'route_stop'
  AND t.resource_id = rs.id
  AND t.organization_id = rs.organization_id
  AND (t.client_id IS NULL OR t.client_id = rs.client_id)
 LEFT JOIN public.route_runs stop_rr
   ON t.resource_type = 'route_stop'
  AND stop_rr.id = rs.route_run_id
  AND stop_rr.organization_id = rs.organization_id
  AND public.route_run_actor_can_read_v1(stop_rr.organization_id, stop_rr.id, stop_rr.driver_user_id)
 LEFT JOIN public.route_runs direct_rr
   ON t.resource_type = 'route_run'
  AND t.resource_id = direct_rr.id
  AND t.organization_id = direct_rr.organization_id
  AND public.route_run_actor_can_read_v1(direct_rr.organization_id, direct_rr.id, direct_rr.driver_user_id)
 WHERE auth.role() = 'service_role'
    OR (
      public.user_has_capability_v1(
        'tasks.read',
        public.current_user_scope_type(),
        public.current_user_scope_id()
      )
      AND (
        public.is_platform_user()
        OR (
          public.current_user_scope_type() = 'tenant'
          AND t.organization_id = public.current_user_org_id()
        )
        OR (
          public.current_user_scope_type() = 'client'
          AND t.client_id = public.current_user_client_id()
        )
        OR (
          public.current_user_scope_type() = 'sender'
          AND t.sender_id = public.current_user_sender_id()
        )
      )
    )
), classified AS (
 SELECT task_projection.*,
   CASE
     WHEN planned_at IS NULL THEN 'later'
     WHEN planned_at <= statement_timestamp() + INTERVAL '60 minutes' THEN 'now'
     WHEN planned_at::date = CURRENT_DATE THEN 'today'
     ELSE 'later'
   END AS urgency
 FROM task_projection
)
SELECT classified.*,
 CASE classified.urgency WHEN 'now' THEN 0 WHEN 'today' THEN 1 ELSE 2 END AS urgency_order,
 jsonb_build_array(CASE classified.urgency WHEN 'now' THEN 0 WHEN 'today' THEN 1 ELSE 2 END,
   -classified.priority::numeric, CASE WHEN classified.planned_at IS NULL THEN 1 ELSE 0 END,
   COALESCE(extract(epoch FROM classified.planned_at),0), classified.sort_code, classified.id::text) AS smart_order,
 jsonb_build_array(-classified.priority::numeric, classified.sort_code, classified.id::text) AS sort_priority,
 jsonb_build_array(CASE WHEN classified.planned_at IS NULL THEN 1 ELSE 0 END,
   COALESCE(extract(epoch FROM classified.planned_at),0), classified.sort_code, classified.id::text) AS sort_eta,
 jsonb_build_array(classified.area, classified.sort_code, classified.id::text) AS sort_area,
 CASE WHEN classified.urgency = 'now' THEN 1 ELSE 0 END AS urgency_now,
 CASE WHEN classified.urgency = 'today' THEN 1 ELSE 0 END AS urgency_today,
 CASE WHEN classified.urgency = 'later' THEN 1 ELSE 0 END AS urgency_later,
 NULLIF(btrim(COALESCE(classified.metadata->>'reference', classified.metadata#>>'{customer,reference}', '')), '') AS reference,
 CASE
   WHEN classified.resource_type = 'route_stop' AND exposed_rr.id IS NOT NULL
     THEN exposed_rs.stop_kind
   ELSE NULL
 END AS stop_kind,
 CASE WHEN classified.task_type_key = 'dispatch_exception_review'
   THEN NULLIF(btrim(classified.metadata->>'subject'), '') END AS subject,
 CASE WHEN classified.task_type_key = 'dispatch_exception_review'
   THEN NULLIF(btrim(classified.metadata->>'dispatch_exception_reason'), '') END AS dispatch_exception_reason,
 CASE WHEN classified.task_type_key = 'dispatch_exception_review'
     AND jsonb_typeof(classified.metadata->'allowed_ndr_actions') = 'array'
   THEN classified.metadata->'allowed_ndr_actions' END AS allowed_actions,
 CASE WHEN classified.task_type_key = 'dispatch_exception_review'
     AND jsonb_typeof(classified.metadata->'evidence_required') = 'boolean'
   THEN (classified.metadata->>'evidence_required')::boolean END AS evidence_required
FROM classified
LEFT JOIN public.route_stops exposed_rs
  ON classified.resource_type = 'route_stop'
 AND classified.resource_id = exposed_rs.id
 AND classified.organization_id = exposed_rs.organization_id
 AND (classified.client_id IS NULL OR classified.client_id = exposed_rs.client_id)
LEFT JOIN public.route_runs exposed_rr
  ON classified.resource_type = 'route_stop'
 AND exposed_rr.id = exposed_rs.route_run_id
 AND exposed_rr.organization_id = exposed_rs.organization_id
 AND public.route_run_actor_can_read_v1(exposed_rr.organization_id, exposed_rr.id, exposed_rr.driver_user_id);

COMMENT ON VIEW api.tasks_controls_v1 IS
  'Actor-scoped task read model with canonical route timing, control sorting, urgency metrics, narrow display reference, actor-visible route-stop kind, and delivery exception review fields.';

DO $registry$
DECLARE
  v_setting record;
  v_next jsonb;
BEGIN
  SELECT s.scope_type, s.scope_id, sv.value, sv.schema_version INTO STRICT v_setting
  FROM public.settings s
  JOIN public.settings_versions sv ON sv.id = s.settings_version_id
    AND sv.category = s.category AND sv.scope_hash = s.scope_hash AND sv.value = s.cached_value
  WHERE s.category = 'ui_read_registry' AND s.scope_type = public.get_root_scope_type_key_v1()
    AND s.scope_id IS NULL AND sv.approved_at IS NOT NULL AND sv.effective_until IS NULL
  FOR UPDATE OF s, sv;

  IF (SELECT count(*) FROM jsonb_array_elements(v_setting.value->'resources') r
       WHERE r->>'key' = 'tasks'
         AND r->>'read_relation' = 'api.tasks_controls_v1'
         AND r->>'capability_read' = 'tasks.read') <> 1 THEN
    RAISE EXCEPTION 'Exception fields require the canonical tasks read resource';
  END IF;

  SELECT jsonb_agg(CASE WHEN resource->>'key' = 'tasks'
      THEN resource || jsonb_build_object(
        'select', ((resource->'select') - 'task_type_key')
          || '["task_type_key","subject","dispatch_exception_reason","allowed_actions","evidence_required"]'::jsonb,
        'filters', (SELECT COALESCE(jsonb_agg(f ORDER BY ord), '[]'::jsonb)
            FROM jsonb_array_elements(resource->'filters') WITH ORDINALITY AS existing(f, ord)
            WHERE f->>'key' IS DISTINCT FROM 'task_type_key')
          || '[{"key":"task_type_key","column":"task_type_key","op":"eq"}]'::jsonb)
      ELSE resource END ORDER BY ordinal)
    INTO v_next
    FROM jsonb_array_elements(v_setting.value->'resources') WITH ORDINALITY AS resources(resource, ordinal);

  PERFORM public.upsert_settings_value_v1('ui_read_registry', v_setting.scope_type, v_setting.scope_id,
    jsonb_set(v_setting.value, '{resources}', v_next),
    'migration:20261225041100_tasks_controls_exception_fields_v1.sql', v_setting.schema_version,
    'Expose delivery exception review fields and the task type filter on the tasks read');
  DELETE FROM public.settings_cache WHERE cache_key LIKE 'ui_read_registry:%';
END;
$registry$;

COMMIT;
