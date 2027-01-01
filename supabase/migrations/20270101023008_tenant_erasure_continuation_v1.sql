BEGIN;
SET LOCAL lock_timeout = '10s';

-- Keep the queue and the authorization on the same closure. An existing
-- enqueue, a closure, or an old erase cursor alone never grants permission.
ALTER TABLE public.tenant_storage_requests_v1
  ADD COLUMN requested_by uuid,
  ADD COLUMN request_reason text,
  ADD COLUMN next_run_at timestamptz,
  ADD COLUMN last_failure text,
  ADD CONSTRAINT tenant_erasure_request_pair CHECK (
    (requested_by IS NULL AND request_reason IS NULL AND next_run_at IS NULL)
    OR (requested_by IS NOT NULL AND NULLIF(btrim(request_reason),'') IS NOT NULL)
  );
CREATE INDEX tenant_erasure_due_v1 ON public.tenant_storage_requests_v1(next_run_at,organization_id)
  WHERE next_run_at IS NOT NULL;

-- A valid, authenticated Edge claim proves the dispatcher reached this
-- project. It says nothing about deletion or whether a tenant is ready.
CREATE TABLE public.tenant_erasure_worker_v1 (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  last_claim_at timestamptz NOT NULL
);
ALTER TABLE public.tenant_erasure_worker_v1 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tenant_erasure_worker_v1 FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT SELECT,INSERT,UPDATE ON public.tenant_erasure_worker_v1 TO postgres;
CREATE POLICY tenant_erasure_worker_internal ON public.tenant_erasure_worker_v1
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);

CREATE FUNCTION public.tenant_erasure_enabled_v1()
RETURNS boolean LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT to_regclass('public.retention_legal_holds') IS NOT NULL
    AND to_regprocedure('public.retention_is_held_v1(text,uuid,uuid,timestamptz)') IS NOT NULL
    AND to_regprocedure('public.tenant_assert_erasure_unheld_v1(uuid)') IS NOT NULL
    AND EXISTS (SELECT FROM cron.job WHERE jobname = 'tenant_erasure_tick' AND active
      AND username = current_user AND database = current_database()
      AND command = 'SELECT public.tenant_erasure_tick_v1()');
$$;

CREATE FUNCTION public.tenant_erasure_available_v1()
RETURNS boolean LANGUAGE sql VOLATILE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT public.tenant_erasure_enabled_v1()
    AND EXISTS (SELECT FROM public.tenant_erasure_worker_v1
      WHERE last_claim_at BETWEEN clock_timestamp() - interval '2 minutes' AND clock_timestamp());
$$;

-- The relational migration can replay separately. Resolve its private
-- guard only after proving the dependencies exist, including on resumes.
CREATE FUNCTION public.tenant_erasure_preflight_v1(p_org uuid)
RETURNS void LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  IF public.tenant_erasure_available_v1() IS NOT TRUE THEN
    RAISE EXCEPTION 'tenant_erasure_unavailable' USING ERRCODE = '55000';
  END IF;
  IF public.tenant_storage_clear_v1(p_org) IS NOT TRUE THEN
    RAISE EXCEPTION 'tenant_erasure_legal_hold' USING ERRCODE = '55000';
  END IF;
  EXECUTE 'SELECT public.tenant_assert_erasure_unheld_v1($1)' USING p_org;
END;
$$;

-- Only the scheduler and the staff RPC may enqueue. The worker can only
-- claim, request a one-use permit and acknowledge it through the api schema.
REVOKE ALL ON FUNCTION public.tenant_storage_enqueue_v1(uuid,integer),
  public.tenant_storage_claim_deletions_v1(integer), public.tenant_storage_authorize_deletion_v1(uuid,uuid)
  FROM service_role;
CREATE OR REPLACE FUNCTION api.tenant_storage_claim_deletions_v1(p_limit integer DEFAULT 100)
RETURNS TABLE(id uuid, organization_id uuid, bucket_id text, object_name text, attempts integer, lease_token uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  IF NOT public.tenant_erasure_enabled_v1() THEN RETURN; END IF;
  INSERT INTO public.tenant_erasure_worker_v1(last_claim_at) VALUES (clock_timestamp())
    ON CONFLICT (singleton) DO UPDATE SET last_claim_at = EXCLUDED.last_claim_at;
  RETURN QUERY SELECT * FROM public.tenant_storage_claim_deletions_v1(p_limit);
END;
$$;

CREATE OR REPLACE FUNCTION api.tenant_storage_authorize_deletion_v1(p_id uuid,p_lease_token uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE v_org uuid;
BEGIN
  -- Check the lease under the queue's normal lock order first. No permit
  -- crosses the service boundary unless the original request is still live.
  IF public.tenant_storage_authorize_deletion_v1(p_id,p_lease_token) IS NOT TRUE THEN RETURN false; END IF;
  SELECT d.organization_id INTO v_org FROM public.tenant_storage_deletion_ledger_v1 d
    JOIN public.tenant_storage_requests_v1 r USING (organization_id)
    WHERE d.id = p_id AND r.requested_by IS NOT NULL AND r.next_run_at IS NOT NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'tenant_erasure_not_authorized' USING ERRCODE = '42501';
  END IF;
  PERFORM public.tenant_erasure_preflight_v1(v_org);
  RETURN true;
END;
$$;

-- No file list survives in the browser contract. The old policy predicate
-- stays callable by restrictive policies during rollout but can never match.
CREATE OR REPLACE FUNCTION public.tenant_files_to_erase_v1()
RETURNS jsonb LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT NULL::jsonb;
$$;

CREATE OR REPLACE FUNCTION public.tenant_lifecycle_change_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_action text := p_args ->> 'action';
  v_org uuid := NULLIF(p_args ->> 'organization_id', '')::uuid;
  v_reason text := NULLIF(btrim(p_args ->> 'reason'), '');
  v_staff boolean := COALESCE(public.is_platform_user(), FALSE);
  v_name text;
  v_before public.organization_lifecycle;
  v_status text;
  v_scheduled timestamptz;
  v_request public.tenant_storage_requests_v1;
BEGIN
  IF v_staff THEN
    PERFORM public.assert_platform_staff_v1('organizations.write');
    IF v_org IS NOT DISTINCT FROM public.current_user_org_id() THEN
      RAISE EXCEPTION 'own_organization' USING ERRCODE = '22023';
    END IF;
  ELSE
    -- A customer may only plan or withdraw the closure of its own organization.
    IF public.assert_own_tenant_v1('organizations.write') IS DISTINCT FROM v_org
       OR COALESCE(v_action, '') NOT IN ('schedule_closure', 'cancel_closure') THEN
      RAISE EXCEPTION 'platform_staff_required: organizations.write' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- An old client would keep resubmitting 'erase' while done=false.
  -- The new action also fails closed on pre-upgrade databases.
  IF v_action = 'erase' THEN
    RAISE EXCEPTION 'tenant_erasure_client_upgrade_required' USING ERRCODE = '22023';
  END IF;
  IF v_action = 'request_erase' THEN v_action := 'erase'; END IF;

  -- The organization row serializes changes, also before a lifecycle row exists.
  SELECT o.name INTO v_name FROM public.organizations o
  WHERE o.id = v_org AND o.id <> '00000000-0000-0000-0000-000000000000' FOR UPDATE;
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'tenant_not_found' USING ERRCODE = 'P0002';
  END IF;
  SELECT * INTO v_before FROM public.organization_lifecycle WHERE organization_id = v_org;
  v_status := COALESCE(v_before.status, 'active');
  v_scheduled := v_before.closure_scheduled_for;

  IF v_action IS NULL OR v_action = 'support_access'
     OR NOT (v_action = ANY (public.tenant_allowed_actions_v1(v_status, v_scheduled))) THEN
    RAISE EXCEPTION 'tenant_action_not_allowed' USING ERRCODE = '22023',
      DETAIL = format('%s is not possible while the tenant is %s', COALESCE(v_action, 'This action'), v_status);
  END IF;
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023';
  END IF;
  IF (v_action IN ('close', 'erase') OR (v_action = 'schedule_closure' AND NOT v_staff))
     AND btrim(COALESCE(p_args ->> 'confirm_name', '')) IS DISTINCT FROM btrim(v_name) THEN
    RAISE EXCEPTION 'confirm_name_mismatch' USING ERRCODE = '22023';
  END IF;

  CASE v_action
    WHEN 'suspend' THEN v_status := 'suspended';
    WHEN 'reactivate' THEN v_status := CASE WHEN v_scheduled IS NULL THEN 'active' ELSE 'closing' END;
    WHEN 'schedule_closure' THEN
      v_scheduled := statement_timestamp() + make_interval(days => public.tenant_lifecycle_policy_v1('closure_notice_days'));
      v_status := CASE WHEN v_status = 'suspended' THEN v_status ELSE 'closing' END;
    WHEN 'cancel_closure' THEN
      v_scheduled := NULL;
      v_status := CASE WHEN v_status = 'suspended' THEN v_status ELSE 'active' END;
    WHEN 'close' THEN v_status := 'closed';
    WHEN 'erase' THEN
      PERFORM public.tenant_erasure_preflight_v1(v_org);
      SELECT * INTO v_request FROM public.tenant_storage_requests_v1 WHERE organization_id = v_org;
      IF v_request.requested_by IS NULL THEN
        PERFORM public.tenant_storage_enqueue_v1(v_org,500);
        UPDATE public.tenant_storage_requests_v1 SET requested_by = v_actor, request_reason = v_reason,
          requested_at = clock_timestamp(), next_run_at = clock_timestamp() WHERE organization_id = v_org;
        UPDATE public.organization_lifecycle SET erase_files = NULL WHERE organization_id = v_org;
        PERFORM public.log_decision(v_org,'tenant_lifecycle','organization',v_org,'request_erase','queued',
          'tenant_lifecycle_change_v1',public.current_correlation_id(),
          jsonb_build_object('actor_user_id',v_actor,'from',v_status),v_reason);
      ELSIF v_request.closed_at IS DISTINCT FROM v_before.changed_at OR v_request.next_run_at IS NULL THEN
        RAISE EXCEPTION 'storage_closure_changed' USING ERRCODE = '22023';
      END IF;
      RETURN jsonb_build_object('ok',true,'organization_id',v_org,'action',v_action,
        'lifecycle_status',v_status,'closure_scheduled_for',v_scheduled,'done',false,'erase_pending',true);
  END CASE;

  INSERT INTO public.organization_lifecycle (organization_id, status, reason, closure_scheduled_for, changed_by)
  VALUES (v_org, v_status, v_reason, v_scheduled, v_actor)
  ON CONFLICT (organization_id) DO UPDATE
  SET status = EXCLUDED.status, reason = EXCLUDED.reason, closure_scheduled_for = EXCLUDED.closure_scheduled_for,
      changed_by = EXCLUDED.changed_by, changed_at = statement_timestamp();
  IF v_status = 'closed' THEN
    UPDATE public.tenant_support_sessions SET ended_at = LEAST(statement_timestamp(), expires_at), ended_by = v_actor
    WHERE organization_id = v_org AND ended_at IS NULL;
  END IF;
  PERFORM public.log_decision(v_org, 'tenant_lifecycle', 'organization', v_org, v_action, v_status,
    'tenant_lifecycle_change_v1', public.current_correlation_id(),
    jsonb_build_object('actor_user_id', v_actor, 'from', COALESCE(v_before.status, 'active'), 'closure_scheduled_for', v_scheduled),
    v_reason);

  RETURN jsonb_build_object('ok',true,'organization_id',v_org,'action',v_action,
    'lifecycle_status',v_status,'closure_scheduled_for',v_scheduled,'done',true);
END;
$function$;

CREATE OR REPLACE FUNCTION public.platform_tenant_rows_v1(p_organization_id uuid, p_own_organization_id uuid)
RETURNS SETOF jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
  WITH people AS (
    SELECT u.organization_id, count(*) FILTER (WHERE lower(u.status) = 'active') AS active_users,
      max(u.last_login_at) AS last_login_at
    FROM public.users u
    WHERE p_organization_id IS NULL OR u.organization_id = p_organization_id
    GROUP BY 1
  ), volume AS (
    SELECT s.organization_id, count(*) FILTER (WHERE s.created_at > now() - interval '30 days') AS recent,
      count(*) FILTER (WHERE s.created_at <= now() - interval '30 days') AS previous, max(s.created_at) AS last_at
    FROM public.shipments s
    WHERE s.created_at > now() - interval '60 days'
      AND (p_organization_id IS NULL OR s.organization_id = p_organization_id)
    GROUP BY 1
  ), exceptions AS (
    SELECT t.organization_id, count(*) AS open
    FROM public.manual_review_tasks t
    WHERE t.resolved_at IS NULL AND (p_organization_id IS NULL OR t.organization_id = p_organization_id)
    GROUP BY 1
  ), webhooks AS (
    SELECT w.organization_id, count(*) AS failed
    FROM public.webhook_inbox w
    WHERE w.created_at > now() - interval '7 days' AND w.processing_status = 'failed'
      AND (p_organization_id IS NULL OR w.organization_id = p_organization_id)
    GROUP BY 1
  ), runs AS (
    SELECT lower(COALESCE(r.context ->> 'organization_id', r.context #>> '{payload,organization_id}')) AS organization_id,
      count(*) AS failed
    FROM public.workflow_runs r
    WHERE r.created_at > now() - interval '7 days' AND r.workflow_status = 'failed'
    GROUP BY 1
  )
  SELECT jsonb_build_object(
    'id', o.id, 'name', o.name, 'slug', o.slug,
    'lifecycle_status', COALESCE(l.status, 'active'),
    'erase_pending', COALESCE(l.status = 'closed' AND q.requested_by IS NOT NULL, false),
    'lifecycle_reason', l.reason,
    'lifecycle_changed_at', l.changed_at,
    'closure_scheduled_for', l.closure_scheduled_for,
    'billing_status', o.billing_status,
    'created_at', o.created_at,
    'is_own_organization', o.id = p_own_organization_id,
    'active_users', COALESCE(p.active_users, 0),
    'last_activity_at', GREATEST(p.last_login_at, v.last_at),
    'shipments_30d', COALESCE(v.recent, 0),
    'shipments_prev_30d', COALESCE(v.previous, 0),
    'open_exceptions', COALESCE(e.open, 0),
    'failed_webhooks_7d', COALESCE(w.failed, 0),
    'failed_runs_7d', COALESCE(r.failed, 0),
    'health', CASE
      WHEN NOT public.organization_access_open_v1(o.id) THEN 'blocked'
      WHEN COALESCE(w.failed, 0) + COALESCE(r.failed, 0) >= public.tenant_lifecycle_policy_v1('attention_failed_work_7d')
        OR (COALESCE(v.previous, 0) > 0 AND COALESCE(v.recent, 0) = 0) THEN 'attention'
      ELSE 'good' END,
    'support_session_active', EXISTS (
      SELECT 1 FROM public.tenant_support_sessions s
      WHERE s.organization_id = o.id AND s.ended_at IS NULL AND s.expires_at > statement_timestamp()))
  FROM public.organizations o
  LEFT JOIN public.organization_lifecycle l ON l.organization_id = o.id
  LEFT JOIN public.tenant_storage_requests_v1 q ON q.organization_id = o.id
  LEFT JOIN people p ON p.organization_id = o.id
  LEFT JOIN volume v ON v.organization_id = o.id
  LEFT JOIN exceptions e ON e.organization_id = o.id
  LEFT JOIN webhooks w ON w.organization_id = o.id
  LEFT JOIN runs r ON r.organization_id = o.id::text
  -- The all-zero organization owns shared records. It is not a tenant.
  WHERE o.id <> '00000000-0000-0000-0000-000000000000' AND (p_organization_id IS NULL OR o.id = p_organization_id)
  ORDER BY lower(o.name), o.id;
$function$;

CREATE OR REPLACE FUNCTION public.ui_platform_tenant_detail_v1(p_organization_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_tenant jsonb;
  v_can_write boolean;
BEGIN
  PERFORM public.assert_platform_staff_v1('organizations.read');
  v_can_write := public.user_has_capability_v1('organizations.write');
  SELECT t INTO v_tenant FROM public.platform_tenant_rows_v1(p_organization_id, public.current_user_org_id()) AS t
  WHERE p_organization_id IS NOT NULL;
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'tenant_not_found' USING ERRCODE = 'P0002';
  END IF;

  RETURN jsonb_build_object(
    'tenant', v_tenant,
    -- Staff cannot lock themselves out of their own organization.
    'allowed_actions', CASE WHEN v_can_write AND NOT (v_tenant ->> 'is_own_organization')::boolean
      AND NOT (v_tenant ->> 'erase_pending')::boolean
      AND (v_tenant ->> 'lifecycle_status' <> 'closed' OR public.tenant_erasure_available_v1())
      THEN to_jsonb(public.tenant_allowed_actions_v1(v_tenant ->> 'lifecycle_status', (v_tenant ->> 'closure_scheduled_for')::timestamptz))
      ELSE '[]'::jsonb END,
    'history', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', h.id, 'at', h.at, 'action', h.action, 'reason', h.reason,
        'actor_name', (SELECT u.full_name FROM public.users u WHERE u.id = h.actor)) ORDER BY h.at DESC)
      FROM (
        SELECT d.id, d.timestamp AS at, d.decision_point AS action, d.decision_reason AS reason,
          (d.decision_inputs ->> 'actor_user_id')::uuid AS actor
        FROM public.decision_log d
        WHERE d.organization_id = p_organization_id AND d.decision_category = 'tenant_lifecycle'
        ORDER BY d.timestamp DESC LIMIT 100
      ) h), '[]'::jsonb),
    'sessions', public.support_sessions_json_v1(p_organization_id, v_can_write),
    'support_session_max_minutes', public.tenant_lifecycle_policy_v1('support_session_max_minutes'),
    'admins', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('name', a.full_name, 'email', a.email) ORDER BY a.full_name)
      FROM (
        SELECT u.full_name, u.email FROM public.users u
        WHERE u.organization_id = p_organization_id AND u.user_type = 'ops_admin' AND lower(u.status) = 'active'
          AND u.access_scope_type = 'tenant'
        ORDER BY u.created_at LIMIT 10
      ) a), '[]'::jsonb));
END;
$function$;

-- Process one request per transaction. Rotate even a blocked or broken
-- tenant behind its peers. The original batch owns step zero (including
-- credential erasure), the saved cursor and all relational/audit steps.
CREATE FUNCTION public.tenant_erasure_tick_v1()
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
SET lock_timeout TO '2s' AS $$
DECLARE
  r public.tenant_storage_requests_v1;
  v_org uuid;
  v_scheduled timestamptz;
  v_now timestamptz := clock_timestamp();
BEGIN
  IF public.tenant_erasure_available_v1() IS NOT TRUE THEN RETURN; END IF;
  SELECT q.* INTO r FROM public.tenant_storage_requests_v1 q
    JOIN public.organizations o ON o.id = q.organization_id
    WHERE q.next_run_at <= v_now AND q.requested_by IS NOT NULL
    ORDER BY q.next_run_at,q.organization_id LIMIT 1 FOR UPDATE OF o,q SKIP LOCKED;
  IF NOT FOUND THEN RETURN; END IF;
  v_org := r.organization_id;
  UPDATE public.tenant_storage_requests_v1 SET next_run_at = clock_timestamp(), last_failure = NULL
    WHERE organization_id = v_org;
  BEGIN
    SELECT closure_scheduled_for INTO v_scheduled FROM public.organization_lifecycle
      WHERE organization_id = v_org AND status = 'closed' AND changed_at = r.closed_at FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'storage_closure_changed' USING ERRCODE = '22023'; END IF;
    IF public.tenant_storage_clear_v1(v_org) IS NOT TRUE THEN RETURN; END IF;
    PERFORM public.tenant_erasure_preflight_v1(v_org);
    PERFORM public.tenant_storage_enqueue_v1(v_org,500);
    IF public.tenant_storage_ready_v1(v_org) IS NOT TRUE THEN RETURN; END IF;
    IF public.tenant_erase_batch_v1(v_org,500) IS NOT TRUE THEN RETURN; END IF;
    IF public.tenant_storage_ready_v1(v_org) IS NOT TRUE THEN RETURN; END IF;
    PERFORM public.tenant_erasure_preflight_v1(v_org);
    IF public.tenant_erase_logs_v1(v_org) IS NOT TRUE THEN RETURN; END IF;
    IF public.tenant_storage_ready_v1(v_org) IS NOT TRUE THEN RETURN; END IF;
    PERFORM public.tenant_erasure_preflight_v1(v_org);
    UPDATE public.organization_lifecycle SET status = 'erased', changed_at = statement_timestamp(),
      reason = r.request_reason, changed_by = r.requested_by, erase_files = NULL
      WHERE organization_id = v_org AND status = 'closed' AND changed_at = r.closed_at;
    IF NOT FOUND THEN RAISE EXCEPTION 'storage_closure_changed' USING ERRCODE = '22023'; END IF;
    UPDATE public.tenant_storage_requests_v1 SET next_run_at = NULL WHERE organization_id = v_org;
    PERFORM public.log_decision(v_org,'tenant_lifecycle','organization',v_org,'erase','erased',
      'tenant_erasure_tick_v1',public.current_correlation_id(),
      jsonb_build_object('actor_user_id',r.requested_by,'from','closed','closure_scheduled_for',v_scheduled),
      r.request_reason);
  EXCEPTION WHEN OTHERS THEN
    UPDATE public.tenant_storage_requests_v1 SET last_failure = SQLSTATE,
      next_run_at = clock_timestamp() + interval '5 minutes' WHERE organization_id = v_org;
    RAISE WARNING 'tenant_erasure_tick_failed organization_id=% sqlstate=%', v_org, SQLSTATE;
  END;
END;
$$;
REVOKE ALL ON FUNCTION public.tenant_erasure_enabled_v1(), public.tenant_erasure_available_v1(),
  public.tenant_erasure_preflight_v1(uuid), public.tenant_erasure_tick_v1() FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;

GRANT EXECUTE ON FUNCTION public.tenant_erasure_enabled_v1(), public.tenant_erasure_available_v1(),
  public.tenant_erasure_preflight_v1(uuid), public.tenant_erasure_tick_v1() TO postgres;
REVOKE ALL ON FUNCTION api.tenant_storage_claim_deletions_v1(integer),
  api.tenant_storage_authorize_deletion_v1(uuid,uuid), public.platform_tenant_rows_v1(uuid,uuid),
  public.ui_platform_tenant_detail_v1(uuid), public.tenant_lifecycle_change_v1(jsonb)
  FROM PUBLIC,anon,authenticated,service_role,ui_rpc_executor;
GRANT EXECUTE ON FUNCTION api.tenant_storage_claim_deletions_v1(integer),
  api.tenant_storage_authorize_deletion_v1(uuid,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.platform_tenant_rows_v1(uuid,uuid) TO postgres;
GRANT EXECUTE ON FUNCTION public.ui_platform_tenant_detail_v1(uuid),
  public.tenant_lifecycle_change_v1(jsonb) TO authenticated;

-- Explicit operator activation only, after all dependencies are installed.
SELECT cron.alter_job(cron.schedule('tenant_erasure_tick','* * * * *',
  'SELECT public.tenant_erasure_tick_v1()'), active := false);
COMMIT;
