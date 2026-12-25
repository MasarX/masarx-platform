-- Migration: Harden FieldOps role-selection and UI event log writers
-- Purpose:
--   - Enforce deny-by-default server-side RBAC permission gates, caller/tenant
--     scope checks, and JWT organization_id claim consistency directly on:
--       1) public.submit_fieldops_role_set_v1(TEXT, UUID)
--       2) public.ui_set_fieldops_active_role_v1(UUID, UUID)
--       3) public.ui_log_events_v1(JSONB, TEXT)
--   - Prevent privilege escalation on role selection by requiring active RBAC
--     role assignments in the caller's own organization and bind idempotency
--     replays to the original actor and requested role.
--   - Enforce app- and scope-bound authorization plus event scope containment
--     on ui_log_events_v1 without breaking Console, Portal (client/sender), or
--     FieldOps (driver/loader/supervisor) telemetry.
--   - Preserve exact function signatures, parameter names, and return shapes
--     for rollback compatibility.

BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

-- ===========================================================================
-- 1) public.submit_fieldops_role_set_v1
-- ===========================================================================

CREATE OR REPLACE FUNCTION public.submit_fieldops_role_set_v1(
  p_role_id TEXT,
  p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_org UUID;
  v_role TEXT := lower(NULLIF(btrim(COALESCE(p_role_id, '')), ''));
  v_existing UUID;
  v_existing_inputs JSONB;
  v_decision_id UUID;
  v_role_row_id UUID;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_role_set_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  v_org := public.current_user_org_id();
  IF v_org IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR public.current_user_scope_id() IS DISTINCT FROM v_org
     OR (auth.jwt() ? 'organization_id'
         AND (
           jsonb_typeof(auth.jwt()->'organization_id') IS DISTINCT FROM 'string'
           OR lower(auth.jwt()->>'organization_id') IS DISTINCT FROM v_org::text
         )) THEN
    RAISE EXCEPTION 'submit_fieldops_role_set_v1 requires organization context'
      USING ERRCODE = '42501';
  END IF;

  IF NOT (
    public.user_has_permission_v1('tasks.read', v_org) IS TRUE
    OR public.user_has_permission_v1('fieldops_approvals.decide', v_org) IS TRUE
  ) THEN
    RAISE EXCEPTION 'submit_fieldops_role_set_v1 requires FieldOps role permission'
      USING ERRCODE = '42501';
  END IF;

  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_role_set_v1 requires idempotency_key'
      USING ERRCODE = '22023';
  END IF;
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_role_set_v1 requires role_id'
      USING ERRCODE = '22023';
  END IF;

  -- Caller may only activate a role actively assigned to them in their own org.
  IF NOT EXISTS (
    SELECT 1
      FROM public.rbac_user_role_assignments ura
      JOIN public.rbac_roles r
        ON r.id = ura.role_id
       AND r.organization_id = ura.organization_id
       AND r.is_active = TRUE
     WHERE ura.organization_id = v_org
       AND ura.user_id = v_user_id
       AND ura.revoked_at IS NULL
       AND (
         lower(r.key) = v_role
         OR lower(NULLIF(btrim(r.metadata->>'mobile_v2_role'), '')) = v_role
         OR r.id::text = v_role
       )
  ) THEN
    RAISE EXCEPTION 'submit_fieldops_role_set_v1 role is not eligible'
      USING ERRCODE = '42501';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended(v_org::text || ':fieldops_role_set:' || p_idempotency_key::text, 0)
  );
  v_existing := public.fieldops_v2_existing_decision_v1(v_org, 'fieldops_role_set', p_idempotency_key);
  IF v_existing IS NOT NULL THEN
    SELECT dl.decision_inputs
      INTO v_existing_inputs
      FROM public.decision_log dl
     WHERE dl.organization_id = v_org
       AND dl.id = v_existing;

    IF v_existing_inputs IS NULL
       OR v_existing_inputs->>'actor_user_id' IS DISTINCT FROM v_user_id::text THEN
      RAISE EXCEPTION 'submit_fieldops_role_set_v1 idempotency actor mismatch'
        USING ERRCODE = '42501';
    END IF;

    IF lower(COALESCE(v_existing_inputs->>'role_id', '')) IS DISTINCT FROM v_role THEN
      RAISE EXCEPTION 'submit_fieldops_role_set_v1 idempotency conflict'
        USING ERRCODE = '22023';
    END IF;

    RETURN jsonb_build_object(
      'decision_log_id', v_existing,
      'ok', TRUE,
      'state', 'replayed',
      'role_id', v_role
    );
  END IF;

  UPDATE public.fieldops_user_roles
     SET is_active = FALSE,
         updated_at = now()
   WHERE organization_id = v_org
     AND user_id = v_user_id
     AND is_active = TRUE
     AND role_id <> v_role;

  INSERT INTO public.fieldops_user_roles (organization_id, user_id, role_id, is_active, metadata)
  VALUES (
    v_org,
    v_user_id,
    v_role,
    TRUE,
    jsonb_build_object('correlation_id', p_idempotency_key)
  )
  ON CONFLICT (organization_id, user_id, role_id) DO UPDATE
    SET is_active = TRUE,
        updated_at = now(),
        metadata = jsonb_set(
                     COALESCE(public.fieldops_user_roles.metadata, '{}'::jsonb),
                     '{correlation_id}',
                     to_jsonb(p_idempotency_key::text),
                     TRUE
                   )
  RETURNING id INTO v_role_row_id;

  v_decision_id := public.log_decision(
    p_organization_id := v_org,
    p_decision_category := 'fieldops_role_set',
    p_resource_type := 'fieldops_user_role',
    p_resource_id := v_role_row_id,
    p_decision_point := 'set_active_role',
    p_decision_outcome := v_role,
    p_performed_by_system := 'fieldops_mobile_v2',
    p_correlation_id := p_idempotency_key,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
                           'role_id', v_role,
                           'actor_user_id', v_user_id
                         )),
    p_decision_reason := NULL,
    p_settings_resolution_id := NULL
  );

  RETURN jsonb_build_object(
    'decision_log_id', v_decision_id,
    'ok', TRUE,
    'state', 'active',
    'role_id', v_role,
    'role_row_id', v_role_row_id
  );
END;
$$;

COMMENT ON FUNCTION public.submit_fieldops_role_set_v1(TEXT, UUID) IS
  'Mobile V2 role-select write. Requires tenant scope, JWT organization claim consistency, FieldOps RBAC permission, an active assigned role in the caller org, and actor+role bound idempotency.';

REVOKE ALL ON FUNCTION public.submit_fieldops_role_set_v1(TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_fieldops_role_set_v1(TEXT, UUID) TO authenticated, service_role;

REVOKE ALL ON FUNCTION api.submit_fieldops_role_set_v1(TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.submit_fieldops_role_set_v1(TEXT, UUID) TO authenticated, service_role;

-- ===========================================================================
-- 2) public.ui_set_fieldops_active_role_v1
-- ===========================================================================

CREATE OR REPLACE FUNCTION public.ui_set_fieldops_active_role_v1(p_device_id UUID, p_role_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_organization_id UUID := public.current_user_org_id();
BEGIN
  IF v_user_id IS NULL
     OR v_organization_id IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR public.current_user_scope_id() IS DISTINCT FROM v_organization_id
     OR (auth.jwt() ? 'organization_id'
         AND (
           jsonb_typeof(auth.jwt()->'organization_id') IS DISTINCT FROM 'string'
           OR lower(auth.jwt()->>'organization_id') IS DISTINCT FROM v_organization_id::text
         )) THEN
    RAISE EXCEPTION 'ui_set_fieldops_active_role_v1 requires authenticated tenant context'
      USING ERRCODE = '42501';
  END IF;

  IF NOT (
    public.user_has_permission_v1('tasks.read', v_organization_id) IS TRUE
    OR public.user_has_permission_v1('fieldops_approvals.decide', v_organization_id) IS TRUE
  ) THEN
    RAISE EXCEPTION 'ui_set_fieldops_active_role_v1 requires FieldOps role permission'
      USING ERRCODE = '42501';
  END IF;

  PERFORM 1
    FROM public.user_devices d
   WHERE d.id = p_device_id
     AND d.organization_id = v_organization_id
     AND d.user_id = v_user_id
     AND d.revoked_at IS NULL
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ui_set_fieldops_active_role_v1 device is not active and owned'
      USING ERRCODE = '42501';
  END IF;

  IF p_role_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
      FROM public.rbac_user_role_assignments a
      JOIN public.rbac_roles r
        ON r.id = a.role_id
       AND r.organization_id = a.organization_id
       AND r.is_active
     WHERE a.organization_id = v_organization_id
       AND a.user_id = v_user_id
       AND a.role_id = p_role_id
       AND a.revoked_at IS NULL
  ) THEN
    RAISE EXCEPTION 'ui_set_fieldops_active_role_v1 role is not eligible'
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.user_devices
     SET active_role_id = p_role_id,
         updated_at = now()
   WHERE id = p_device_id
     AND organization_id = v_organization_id
     AND user_id = v_user_id
     AND revoked_at IS NULL;

  RETURN public.ui_get_fieldops_active_role_v1(p_device_id);
END;
$function$;

COMMENT ON FUNCTION public.ui_set_fieldops_active_role_v1(UUID, UUID) IS
  'Sets or clears an owned device work-mode preference after tenant scope, JWT claim, FieldOps RBAC permission, device ownership, and active RBAC eligibility validation; grants no authority.';

REVOKE ALL ON FUNCTION public.ui_set_fieldops_active_role_v1(UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_set_fieldops_active_role_v1(UUID, UUID) TO authenticated, service_role;

REVOKE ALL ON FUNCTION api.ui_set_fieldops_active_role_v1(UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.ui_set_fieldops_active_role_v1(UUID, UUID) TO authenticated, service_role;

-- ===========================================================================
-- 3) public.ui_log_events_v1
-- ===========================================================================

CREATE OR REPLACE FUNCTION public.ui_log_events_v1(
  p_events JSONB,
  p_app TEXT
)
RETURNS INTEGER
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
SET row_security = on
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_org_id UUID;
  v_scope_type TEXT;
  v_scope_id UUID;
  v_app TEXT := lower(NULLIF(btrim(COALESCE(p_app, '')), ''));
  v_count INTEGER := 0;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized'
      USING ERRCODE = '42501';
  END IF;

  v_org_id := public.current_user_org_id();
  v_scope_type := lower(NULLIF(btrim(COALESCE(public.current_user_scope_type(), '')), ''));
  v_scope_id := public.current_user_scope_id();

  IF v_org_id IS NULL
     OR v_scope_type IS NULL
     OR v_scope_type NOT IN ('platform', 'tenant', 'client', 'sender')
     OR (v_scope_type IN ('tenant', 'client', 'sender') AND v_scope_id IS NULL)
     OR (v_scope_type = 'tenant' AND v_scope_id IS DISTINCT FROM v_org_id)
     OR (auth.jwt() ? 'organization_id'
         AND (
           jsonb_typeof(auth.jwt()->'organization_id') IS DISTINCT FROM 'string'
           OR lower(auth.jwt()->>'organization_id') IS DISTINCT FROM v_org_id::text
         )) THEN
    RAISE EXCEPTION 'Missing organization'
      USING ERRCODE = '42501';
  END IF;

  IF v_app IS NULL OR v_app NOT IN ('mobile', 'fieldops', 'console', 'console-v2', 'portal') THEN
    RAISE EXCEPTION 'ui_log_events_v1 invalid app'
      USING ERRCODE = '22023';
  END IF;

  IF v_scope_type = 'platform' THEN
    IF public.is_platform_user() IS NOT TRUE
       OR public.user_has_permission_v1('shipments.read', v_org_id) IS NOT TRUE THEN
      RAISE EXCEPTION 'ui_log_events_v1 requires platform authorization'
        USING ERRCODE = '42501';
    END IF;
  ELSIF v_scope_type = 'tenant' THEN
    IF v_app IN ('mobile', 'fieldops') THEN
      IF NOT (
        public.user_has_permission_v1('tasks.read', v_org_id) IS TRUE
        OR public.user_has_permission_v1('fieldops_approvals.decide', v_org_id) IS TRUE
      ) THEN
        RAISE EXCEPTION 'ui_log_events_v1 requires FieldOps role permission'
          USING ERRCODE = '42501';
      END IF;
    ELSIF v_app IN ('console', 'console-v2') THEN
      IF NOT (
        public.user_has_permission_v1('shipments.read', v_org_id) IS TRUE
        OR public.user_has_permission_v1('tasks.read', v_org_id) IS TRUE
        OR public.user_has_permission_v1('finance.read', v_org_id) IS TRUE
        OR public.user_has_permission_v1('agreements.read', v_org_id) IS TRUE
        OR public.user_has_permission_v1('fleet.read', v_org_id) IS TRUE
        OR public.user_has_permission_v1('settings.read', v_org_id) IS TRUE
        OR public.user_has_permission_v1('console_metadata.read', v_org_id) IS TRUE
        OR public.user_has_permission_v1('fieldops_approvals.decide', v_org_id) IS TRUE
      ) THEN
        RAISE EXCEPTION 'ui_log_events_v1 requires Console role permission'
          USING ERRCODE = '42501';
      END IF;
    ELSE
      IF public.user_has_permission_v1('shipments.read', v_org_id) IS NOT TRUE THEN
        RAISE EXCEPTION 'ui_log_events_v1 requires Portal permission'
          USING ERRCODE = '42501';
      END IF;
    END IF;
  ELSIF v_scope_type IN ('client', 'sender') THEN
    IF v_app <> 'portal' THEN
      RAISE EXCEPTION 'ui_log_events_v1 app is outside caller scope'
        USING ERRCODE = '42501';
    END IF;

    IF v_scope_type = 'client' AND NOT EXISTS (
      SELECT 1
        FROM public.clients c
       WHERE c.id = v_scope_id
         AND c.organization_id = v_org_id
    ) THEN
      RAISE EXCEPTION 'Missing organization'
        USING ERRCODE = '42501';
    END IF;

    IF v_scope_type = 'sender' AND NOT EXISTS (
      SELECT 1
        FROM public.senders s
        JOIN public.clients c ON c.id = s.client_id
       WHERE s.id = v_scope_id
         AND c.organization_id = v_org_id
    ) THEN
      RAISE EXCEPTION 'Missing organization'
        USING ERRCODE = '42501';
    END IF;

    IF NOT (
      public.user_has_permission_v1('shipments.read', v_org_id) IS TRUE
      OR public.user_has_capability_v1('shipments.read', v_scope_type, v_scope_id) IS TRUE
    ) THEN
      RAISE EXCEPTION 'ui_log_events_v1 requires Portal permission'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF jsonb_typeof(p_events) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'p_events must be a JSON array'
      USING ERRCODE = '22023';
  END IF;

  IF jsonb_array_length(p_events) > 200 THEN
    RAISE EXCEPTION 'ui_log_events_v1 accepts at most 200 events per call'
      USING ERRCODE = '22023';
  END IF;

  -- Reject any event metadata claiming a scope outside the caller's authorized boundary.
  IF v_scope_type <> 'platform' AND EXISTS (
    SELECT 1
      FROM jsonb_array_elements(p_events) AS event
     CROSS JOIN LATERAL (
       SELECT
         NULLIF(trim(COALESCE(event->>'type', event->>'event_type')), '') AS event_type,
         COALESCE(event->'meta', event->'metadata', '{}'::jsonb) AS meta
     ) AS normalized
     CROSS JOIN LATERAL (
       SELECT
         lower(NULLIF(trim(normalized.meta->>'scopeType'), '')) AS ev_scope_type,
         CASE
           WHEN (normalized.meta->>'scopeId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
             THEN (normalized.meta->>'scopeId')::uuid
           ELSE NULL
         END AS ev_scope_id
     ) AS ev_scope
     WHERE jsonb_typeof(event) = 'object'
       AND normalized.event_type IS NOT NULL
       AND (
         ev_scope.ev_scope_type = 'platform'
         OR (ev_scope.ev_scope_type IS NULL AND ev_scope.ev_scope_id IS NOT NULL)
         OR (
           v_scope_type = 'tenant'
           AND ev_scope.ev_scope_type IS NOT NULL
           AND (
             ev_scope.ev_scope_type NOT IN ('tenant', 'client', 'sender', 'branch', 'global')
             OR (ev_scope.ev_scope_type = 'global' AND ev_scope.ev_scope_id IS NOT NULL)
             OR (ev_scope.ev_scope_type = 'tenant' AND ev_scope.ev_scope_id IS NOT NULL AND ev_scope.ev_scope_id IS DISTINCT FROM v_org_id)
             OR (
               ev_scope.ev_scope_type = 'client'
               AND ev_scope.ev_scope_id IS NOT NULL
               AND NOT EXISTS (
                 SELECT 1 FROM public.clients c
                  WHERE c.id = ev_scope.ev_scope_id
                    AND c.organization_id = v_org_id
               )
             )
             OR (
               ev_scope.ev_scope_type = 'sender'
               AND ev_scope.ev_scope_id IS NOT NULL
               AND NOT EXISTS (
                 SELECT 1
                   FROM public.senders s
                   JOIN public.clients c ON c.id = s.client_id
                  WHERE s.id = ev_scope.ev_scope_id
                    AND c.organization_id = v_org_id
               )
             )
             OR (
               ev_scope.ev_scope_type = 'branch'
               AND ev_scope.ev_scope_id IS NOT NULL
               AND NOT EXISTS (
                 SELECT 1 FROM public.branches b
                  WHERE b.id = ev_scope.ev_scope_id
                    AND b.organization_id = v_org_id
               )
             )
           )
         )
         OR (
           v_scope_type = 'client'
           AND ev_scope.ev_scope_type IS NOT NULL
           AND (
             ev_scope.ev_scope_type NOT IN ('client', 'sender')
             OR (ev_scope.ev_scope_type = 'client' AND ev_scope.ev_scope_id IS NOT NULL AND ev_scope.ev_scope_id IS DISTINCT FROM v_scope_id)
             OR (
               ev_scope.ev_scope_type = 'sender'
               AND (
                 ev_scope.ev_scope_id IS NULL
                 OR NOT EXISTS (
                   SELECT 1 FROM public.senders s
                    WHERE s.id = ev_scope.ev_scope_id
                      AND s.client_id = v_scope_id
                 )
               )
             )
           )
         )
         OR (
           v_scope_type = 'sender'
           AND ev_scope.ev_scope_type IS NOT NULL
           AND (
             ev_scope.ev_scope_type <> 'sender'
             OR (ev_scope.ev_scope_id IS NOT NULL AND ev_scope.ev_scope_id IS DISTINCT FROM v_scope_id)
           )
         )
       )
  ) THEN
    RAISE EXCEPTION 'ui_log_events_v1 event scope is outside caller scope'
      USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.ui_event_log (
    organization_id,
    user_id,
    app,
    event_type,
    event_context,
    event_name,
    event_message,
    settings_resolution_id,
    scope_type,
    scope_id,
    meta,
    digest
  )
  SELECT
    v_org_id,
    v_user_id,
    v_app,
    normalized.event_type,
    NULLIF(trim(event->>'context'), ''),
    NULLIF(trim(event->>'name'), ''),
    NULLIF(trim(event->>'message'), ''),
    CASE
      WHEN (normalized.meta->>'settingsResolutionId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN (normalized.meta->>'settingsResolutionId')::uuid
      ELSE NULL
    END,
    NULLIF(trim(normalized.meta->>'scopeType'), ''),
    CASE
      WHEN (normalized.meta->>'scopeId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN (normalized.meta->>'scopeId')::uuid
      ELSE NULL
    END,
    normalized.meta,
    NULLIF(trim(event->>'digest'), '')
  FROM jsonb_array_elements(p_events) AS event
  CROSS JOIN LATERAL (
    SELECT
      NULLIF(trim(COALESCE(event->>'type', event->>'event_type')), '') AS event_type,
      COALESCE(event->'meta', event->'metadata', '{}'::jsonb) AS meta
  ) AS normalized
  WHERE jsonb_typeof(event) = 'object'
    AND normalized.event_type IS NOT NULL;

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

COMMENT ON FUNCTION public.ui_log_events_v1(JSONB, TEXT) IS
  'Logs bounded batches of UI telemetry events into ui_event_log after enforcing active org/scope, JWT organization claim consistency, app- and scope-bound RBAC/policy authorization, and event scope containment.';

REVOKE ALL ON FUNCTION public.ui_log_events_v1(JSONB, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_log_events_v1(JSONB, TEXT) TO authenticated, service_role;

REVOKE ALL ON FUNCTION api.ui_log_events_v1(JSONB, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.ui_log_events_v1(JSONB, TEXT) TO authenticated, service_role;

COMMIT;
