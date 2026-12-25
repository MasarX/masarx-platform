-- Driver breaks for FieldOps.
--
-- A break is an off_duty segment in public.driver_hours_of_service, the duty
-- ledger the Console already reads, tied to the driver's own open shift.
-- mobile_break_policy (tenant over global) sets the lengths a driver may pick
-- and how long a shift may run before a break is due.
--
-- Compatibility: only adds a settings category, new API functions and one
-- trigger that acts on shifts holding a running break. The previous release
-- starts no breaks, so nothing changes for it.

BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

-- requires_global_default is FALSE because TRUE also makes the category a required
-- tenant default, which would turn every existing tenant's onboarding readiness
-- to blocked. The global row below still applies to every tenant.
INSERT INTO public.settings_category_registry (
  category, description, requires_schema, requires_global_default,
  side_effecting, safe_missing_behavior, allowed_scopes
) VALUES (
  'mobile_break_policy', 'Break lengths a driver may choose and when a break is due.',
  TRUE, FALSE, FALSE, 'return_null', '["global","tenant"]'::jsonb
);

INSERT INTO public.schema_registry (category, version, schema, description, examples, is_active)
VALUES (
  'mobile_break_policy', 1,
  '{
    "$schema": "http://json-schema.org/draft-07/schema#",
    "title": "Mobile Break Policy",
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "version": {"const": 1},
      "enabled": {"type": "boolean"},
      "duration_options_min": {
        "type": "array", "minItems": 1, "maxItems": 4, "uniqueItems": true,
        "items": {"type": "integer", "minimum": 5, "maximum": 180}
      },
      "default_duration_min": {"type": "integer", "minimum": 5, "maximum": 180},
      "mandatory_after_min": {"type": "integer", "minimum": 60, "maximum": 1440}
    },
    "required": ["version", "enabled", "duration_options_min", "default_duration_min", "mandatory_after_min"]
  }'::jsonb,
  'Break lengths and the time on shift after which a break is due.',
  '[{"version":1,"enabled":true,"duration_options_min":[15,30,45],"default_duration_min":30,"mandatory_after_min":300}]'::jsonb,
  TRUE
);

-- 300 minutes: Saudi Labor Law allows at most five hours of work without a break.
WITH inserted AS (
  INSERT INTO public.settings_versions (category, scope_type, scope_id, version, value, schema_version, created_at)
  VALUES (
    'mobile_break_policy', 'global', NULL, 1,
    '{"version":1,"enabled":true,"duration_options_min":[15,30,45],"default_duration_min":30,"mandatory_after_min":300}'::jsonb,
    1, clock_timestamp()
  )
  RETURNING id, value
)
INSERT INTO public.settings (category, scope_type, scope_id, settings_version_id, cached_value, last_updated)
SELECT 'mobile_break_policy', 'global', NULL, id, value, clock_timestamp() FROM inserted;

-------------------------------------------------------------------------------
-- Read
-------------------------------------------------------------------------------

CREATE FUNCTION api.read_fieldops_break_v1(p_ops_session_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user UUID := auth.uid();
  v_org UUID := public.current_user_org_id();
  v_session public.ops_sessions%ROWTYPE;
  v_policy JSONB;
  v_break RECORD;
  v_last_break_end TIMESTAMPTZ;
BEGIN
  IF v_user IS NULL OR v_org IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR NOT public.user_has_permission_v1('tasks.complete', v_org) THEN
    RAISE EXCEPTION 'read_fieldops_break_v1 requires a tenant user with tasks.complete' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_session
    FROM public.ops_sessions s
   WHERE s.id = p_ops_session_id
     AND s.organization_id = v_org
     AND s.actor_user_id = v_user
     AND s.session_type = 'driver_shift';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'read_fieldops_break_v1 requires the caller''s own shift' USING ERRCODE = '42501';
  END IF;

  SELECT p.value INTO v_policy
    FROM public.resolve_fieldops_policy_row_v1('mobile_break_policy', '{}'::jsonb) AS p;
  IF v_policy IS NULL THEN
    RAISE EXCEPTION 'read_fieldops_break_v1 requires mobile_break_policy' USING ERRCODE = '22023';
  END IF;

  SELECT h.segment_start, (h.metadata->>'planned_minutes')::INT AS planned_minutes INTO v_break
    FROM public.driver_hours_of_service h
    JOIN public.driver_profiles dp ON dp.id = h.driver_id AND dp.user_id = v_user
   WHERE h.organization_id = v_org
     AND h.segment_end IS NULL
     AND h.metadata->>'kind' = 'break'
     AND h.metadata->>'ops_session_id' = v_session.id::text
   ORDER BY h.segment_start DESC
   LIMIT 1;

  -- A break shorter than the shortest policy length does not reset the limit.
  SELECT max(h.segment_end) INTO v_last_break_end
    FROM public.driver_hours_of_service h
    JOIN public.driver_profiles dp ON dp.id = h.driver_id AND dp.user_id = v_user
   WHERE h.organization_id = v_org
     AND h.metadata->>'kind' = 'break'
     AND h.metadata->>'ops_session_id' = v_session.id::text
     AND h.segment_end - h.segment_start >= make_interval(mins => (
       SELECT min(option.value::INT)
         FROM jsonb_array_elements_text(v_policy->'duration_options_min') AS option(value)
     ));

  RETURN jsonb_build_object(
    'ops_session_id', v_session.id,
    'shift_open', v_session.status = 'open' AND v_session.closed_at IS NULL,
    'enabled', v_policy->'enabled',
    'duration_options_min', v_policy->'duration_options_min',
    'default_duration_min', v_policy->'default_duration_min',
    'mandatory_after_min', v_policy->'mandatory_after_min',
    'server_now', clock_timestamp(),
    'due_at', COALESCE(v_last_break_end, v_session.opened_at)
      + make_interval(mins => (v_policy->>'mandatory_after_min')::INT),
    'break', CASE WHEN v_break.segment_start IS NULL THEN NULL ELSE jsonb_build_object(
      'started_at', v_break.segment_start,
      'duration_min', v_break.planned_minutes
    ) END
  );
END;
$function$;

COMMENT ON FUNCTION api.read_fieldops_break_v1(UUID) IS
  'The caller''s break on their own shift: the running break, when the next one is due, and the mobile_break_policy choices.';

-------------------------------------------------------------------------------
-- Start
-------------------------------------------------------------------------------

CREATE FUNCTION api.start_fieldops_break_v1(p_ops_session_id UUID, p_minutes INTEGER)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user UUID := auth.uid();
  v_org UUID := public.current_user_org_id();
  v_driver UUID;
  v_policy RECORD;
  v_resolution_id UUID;
  v_correlation UUID := gen_random_uuid();
  v_segment UUID := gen_random_uuid();
  v_now TIMESTAMPTZ := now();
  v_resume_status TEXT;
BEGIN
  IF v_user IS NULL OR v_org IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR NOT public.user_has_permission_v1('tasks.complete', v_org) THEN
    RAISE EXCEPTION 'start_fieldops_break_v1 requires a tenant user with tasks.complete' USING ERRCODE = '42501';
  END IF;

  -- The shift row lock keeps two taps, or a tap and a shift end, in order.
  PERFORM 1
    FROM public.ops_sessions s
   WHERE s.id = p_ops_session_id
     AND s.organization_id = v_org
     AND s.actor_user_id = v_user
     AND s.session_type = 'driver_shift'
     AND s.status = 'open'
     AND s.closed_at IS NULL
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'start_fieldops_break_v1 requires the caller''s own open shift' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_policy
    FROM public.resolve_fieldops_policy_row_v1('mobile_break_policy', '{}'::jsonb);
  IF v_policy.value IS NULL OR (v_policy.value->>'enabled')::BOOLEAN IS NOT TRUE THEN
    RAISE EXCEPTION 'start_fieldops_break_v1: breaks are turned off for this tenant' USING ERRCODE = '22023';
  END IF;
  IF p_minutes IS NULL OR NOT v_policy.value->'duration_options_min' @> to_jsonb(p_minutes) THEN
    RAISE EXCEPTION 'start_fieldops_break_v1: length is not allowed by mobile_break_policy' USING ERRCODE = '22023';
  END IF;

  SELECT dp.id INTO v_driver
    FROM public.driver_profiles dp
   WHERE dp.organization_id = v_org AND dp.user_id = v_user
   ORDER BY dp.created_at
   LIMIT 1;
  IF v_driver IS NULL THEN
    RAISE EXCEPTION 'start_fieldops_break_v1 requires a driver profile' USING ERRCODE = 'P0002';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.driver_hours_of_service h
     WHERE h.organization_id = v_org AND h.driver_id = v_driver AND h.segment_end IS NULL
       AND h.metadata->>'kind' = 'break'
       AND h.metadata->>'ops_session_id' = p_ops_session_id::text
  ) THEN
    RETURN api.read_fieldops_break_v1(p_ops_session_id);
  END IF;

  SELECT h.duty_status INTO v_resume_status
    FROM public.driver_hours_of_service h
   WHERE h.organization_id = v_org AND h.driver_id = v_driver AND h.segment_end IS NULL
     AND h.duty_status IN ('driving', 'on_duty')
   ORDER BY h.segment_start DESC
   LIMIT 1;

  UPDATE public.driver_hours_of_service h
     SET segment_end = GREATEST(h.segment_start, v_now),
         metadata = h.metadata || jsonb_build_object(
           'closed_by', 'start_fieldops_break_v1', 'closed_for_new_segment', v_segment)
   WHERE h.organization_id = v_org AND h.driver_id = v_driver AND h.segment_end IS NULL;

  v_resolution_id := public.log_settings_resolution(
    p_organization_id => v_org,
    p_category => 'mobile_break_policy',
    p_winning_scope_type => v_policy.scope_type,
    p_winning_scope_id => v_policy.scope_id,
    p_winning_settings_id => v_policy.settings_id,
    p_winning_settings_version_id => v_policy.settings_version_id,
    p_winning_version => v_policy.version,
    p_scope_path => COALESCE(v_policy.scope_path, '[]'::jsonb),
    p_inputs => jsonb_build_object('action', 'start_break', 'minutes', p_minutes)
  );

  INSERT INTO public.driver_hours_of_service (
    id, organization_id, driver_id, segment_start, duty_status, metadata, recorded_by_user_id, recorded_via_system
  ) VALUES (
    v_segment, v_org, v_driver, v_now, 'off_duty',
    jsonb_strip_nulls(jsonb_build_object(
      'kind', 'break',
      'ops_session_id', p_ops_session_id,
      'planned_minutes', p_minutes,
      'resume_duty_status', v_resume_status,
      'correlation_id', v_correlation
    )),
    v_user, 'start_fieldops_break_v1'
  );

  PERFORM public.enqueue_domain_event(
    v_org, 'fleet.hours_of_service_recorded', 'driver_hours_of_service', v_segment,
    jsonb_build_object(
      'driver_profile_id', v_driver, 'driver_user_id', v_user, 'duty_status', 'off_duty',
      'segment_start', v_now, 'kind', 'break', 'planned_minutes', p_minutes, 'requested_by', v_user
    ),
    v_correlation
  );
  PERFORM public.log_decision(
    p_organization_id => v_org,
    p_decision_category => 'fleet.hours_of_service_recorded',
    p_resource_type => 'driver_hours_of_service',
    p_resource_id => v_segment,
    p_decision_point => 'start_break',
    p_decision_outcome => 'started',
    p_performed_by_system => 'fieldops_mobile_v2',
    p_correlation_id => v_correlation,
    p_decision_inputs => jsonb_build_object(
      'actor_user_id', v_user, 'ops_session_id', p_ops_session_id, 'minutes', p_minutes
    ),
    p_settings_resolution_id => v_resolution_id
  );

  RETURN api.read_fieldops_break_v1(p_ops_session_id);
END;
$function$;

COMMENT ON FUNCTION api.start_fieldops_break_v1(UUID, INTEGER) IS
  'Starts a policy-length break on the caller''s own open shift as an off_duty hours-of-service segment. A running break is returned unchanged.';

-------------------------------------------------------------------------------
-- End
-------------------------------------------------------------------------------

CREATE FUNCTION api.end_fieldops_break_v1(p_ops_session_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user UUID := auth.uid();
  v_org UUID := public.current_user_org_id();
  v_break public.driver_hours_of_service%ROWTYPE;
  v_now TIMESTAMPTZ := now();
  v_correlation UUID := gen_random_uuid();
BEGIN
  IF v_user IS NULL OR v_org IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR NOT public.user_has_permission_v1('tasks.complete', v_org) THEN
    RAISE EXCEPTION 'end_fieldops_break_v1 requires a tenant user with tasks.complete' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
    FROM public.ops_sessions s
   WHERE s.id = p_ops_session_id
     AND s.organization_id = v_org
     AND s.actor_user_id = v_user
     AND s.session_type = 'driver_shift'
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'end_fieldops_break_v1 requires the caller''s own shift' USING ERRCODE = '42501';
  END IF;

  UPDATE public.driver_hours_of_service h
     SET segment_end = GREATEST(h.segment_start, v_now),
         metadata = h.metadata || jsonb_build_object('closed_by', 'end_fieldops_break_v1')
    FROM public.driver_profiles dp
   WHERE dp.id = h.driver_id AND dp.user_id = v_user
     AND h.organization_id = v_org
     AND h.segment_end IS NULL
     AND h.metadata->>'kind' = 'break'
     AND h.metadata->>'ops_session_id' = p_ops_session_id::text
  RETURNING h.* INTO v_break;

  -- Nothing running (a repeated tap, or dispatch already changed the duty status).
  IF v_break.id IS NULL THEN
    RETURN api.read_fieldops_break_v1(p_ops_session_id);
  END IF;

  IF v_break.metadata ? 'resume_duty_status' THEN
    INSERT INTO public.driver_hours_of_service (
      organization_id, driver_id, segment_start, duty_status, metadata, recorded_by_user_id, recorded_via_system
    ) VALUES (
      v_org, v_break.driver_id, v_break.segment_end, v_break.metadata->>'resume_duty_status',
      jsonb_build_object('resumed_after_break', v_break.id, 'correlation_id', v_correlation),
      v_user, 'end_fieldops_break_v1'
    );
  END IF;

  PERFORM public.enqueue_domain_event(
    v_org, 'fleet.hours_of_service_recorded', 'driver_hours_of_service', v_break.id,
    jsonb_build_object(
      'driver_profile_id', v_break.driver_id, 'driver_user_id', v_user, 'duty_status', 'off_duty',
      'segment_start', v_break.segment_start, 'segment_end', v_break.segment_end,
      'kind', 'break', 'requested_by', v_user
    ),
    v_correlation
  );
  PERFORM public.log_decision(
    p_organization_id => v_org,
    p_decision_category => 'fleet.hours_of_service_recorded',
    p_resource_type => 'driver_hours_of_service',
    p_resource_id => v_break.id,
    p_decision_point => 'end_break',
    p_decision_outcome => 'ended',
    p_performed_by_system => 'fieldops_mobile_v2',
    p_correlation_id => v_correlation,
    p_decision_inputs => jsonb_build_object(
      'actor_user_id', v_user, 'ops_session_id', p_ops_session_id,
      'planned_minutes', v_break.metadata->'planned_minutes'
    ),
    p_settings_resolution_id => NULL
  );

  RETURN api.read_fieldops_break_v1(p_ops_session_id);
END;
$function$;

COMMENT ON FUNCTION api.end_fieldops_break_v1(UUID) IS
  'Ends the running break on the caller''s own shift and resumes the duty status the break interrupted. Repeating it changes nothing.';

REVOKE ALL ON FUNCTION api.read_fieldops_break_v1(UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.start_fieldops_break_v1(UUID, INTEGER) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.end_fieldops_break_v1(UUID) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.read_fieldops_break_v1(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION api.start_fieldops_break_v1(UUID, INTEGER) TO authenticated;
GRANT EXECUTE ON FUNCTION api.end_fieldops_break_v1(UUID) TO authenticated;

-------------------------------------------------------------------------------
-- A shift that closes takes its running break with it
-------------------------------------------------------------------------------

CREATE FUNCTION public.close_driver_break_on_shift_end_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  UPDATE public.driver_hours_of_service h
     SET segment_end = GREATEST(h.segment_start, LEAST(NEW.closed_at, now())),
         metadata = h.metadata || jsonb_build_object('closed_by', 'close_driver_break_on_shift_end_v1')
    FROM public.driver_profiles dp
   WHERE dp.id = h.driver_id AND dp.user_id = NEW.actor_user_id
     AND h.organization_id = NEW.organization_id
     AND h.segment_end IS NULL
     AND h.metadata->>'kind' = 'break'
     AND h.metadata->>'ops_session_id' = NEW.id::text;
  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.close_driver_break_on_shift_end_v1() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER trg_ops_sessions_close_driver_break
  AFTER UPDATE OF closed_at ON public.ops_sessions
  FOR EACH ROW
  WHEN (NEW.session_type = 'driver_shift' AND OLD.closed_at IS NULL AND NEW.closed_at IS NOT NULL)
  EXECUTE FUNCTION public.close_driver_break_on_shift_end_v1();

COMMIT;
