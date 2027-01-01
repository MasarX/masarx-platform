BEGIN;
SET LOCAL lock_timeout = '10s';

-- Claims (before LIMIT), permits and Storage itself all require scan_complete.
-- Only a confirmed request may pass that gate, including after an upgrade.
UPDATE public.tenant_storage_requests_v1 SET scan_complete = false WHERE scan_complete;
ALTER TABLE public.tenant_storage_requests_v1
  ADD COLUMN requested_by uuid,
  ADD COLUMN request_reason text,
  ADD COLUMN next_run_at timestamptz,
  ADD COLUMN last_failure text,
  ADD COLUMN failure_count integer NOT NULL DEFAULT 0,
  ADD CONSTRAINT tenant_erasure_request_pair CHECK (
    (requested_by IS NULL AND request_reason IS NULL AND next_run_at IS NULL AND NOT scan_complete)
    OR (requested_by IS NOT NULL AND request_reason IS NOT NULL AND request_reason ~ '[^[:space:]]'
      AND (next_run_at IS NOT NULL OR NOT scan_complete))
  );
CREATE INDEX tenant_erasure_due_v1 ON public.tenant_storage_requests_v1(next_run_at,organization_id)
  WHERE next_run_at IS NOT NULL;

-- Check confirmation and retry state before the claim limit and at each use of a lease.
CREATE OR REPLACE FUNCTION public.tenant_storage_dispatchable_v1(r public.tenant_storage_requests_v1)
RETURNS boolean LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT r.scan_complete AND r.requested_by IS NOT NULL AND r.next_run_at IS NOT NULL AND r.failure_count = 0;
$$;
REVOKE ALL ON FUNCTION public.tenant_storage_dispatchable_v1(public.tenant_storage_requests_v1)
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor, edge_api_caller_role;

-- Authenticated claims establish worker liveness only.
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
  SELECT to_regprocedure('public.audit_support_read_v1(uuid,text,uuid)') IS NOT NULL
    AND EXISTS (SELECT FROM pg_proc WHERE oid = to_regprocedure('public.audit_support_denied_v1(uuid,text,uuid,text,text)')
      AND prorettype = 'jsonb'::regtype)
    AND to_regclass('public.retention_legal_holds') IS NOT NULL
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

-- Only the scheduler and the staff RPC may enqueue.
REVOKE ALL ON FUNCTION public.tenant_storage_enqueue_v1(uuid,integer), public.tenant_storage_orphan_scan_v1(uuid,integer),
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
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT CASE WHEN public.tenant_erasure_available_v1() THEN public.tenant_storage_authorize_deletion_v1(p_id,p_lease_token) ELSE false END;
$$;

-- Restrictive policies still call this until the following migration.
CREATE OR REPLACE FUNCTION public.tenant_files_to_erase_v1()
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog, pg_temp AS $$ SELECT NULL::jsonb $$;

-- Audit owns the RPCs. On a pre-audit schema only, temporarily give the
-- unwrapped implementations the core names and restore them below.
DO $$
BEGIN
  IF to_regprocedure('public.tenant_lifecycle_change_core_v1(jsonb)') IS NULL THEN
    ALTER FUNCTION public.tenant_lifecycle_change_v1(jsonb) RENAME TO tenant_lifecycle_change_core_v1;
    ALTER FUNCTION public.ui_platform_tenant_detail_v1(uuid) RENAME TO ui_platform_tenant_detail_core_v1;
  END IF;
END $$;
CREATE OR REPLACE FUNCTION public.tenant_lifecycle_change_core_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_action text := p_args ->> 'action';
  v_org uuid := NULLIF(p_args ->> 'organization_id', '')::uuid;
  v_reason text := CASE WHEN jsonb_typeof(p_args->'reason') = 'string' AND p_args->>'reason' ~ '[^[:space:]]'
    THEN btrim(p_args->>'reason') END;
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
  ELSIF public.assert_own_tenant_v1('organizations.write') IS DISTINCT FROM v_org
     OR COALESCE(v_action, '') NOT IN ('schedule_closure', 'cancel_closure') THEN
    RAISE EXCEPTION 'platform_staff_required: organizations.write' USING ERRCODE = '42501';
  END IF;

  -- Distinct actions keep mixed-version clients from resubmitting indefinitely.
  IF v_action = 'erase' THEN RAISE EXCEPTION 'tenant_erasure_client_upgrade_required' USING ERRCODE = '22023'; END IF;
  IF v_action = 'request_erase' THEN v_action := 'erase'; END IF;

  SELECT o.name INTO v_name FROM public.organizations o WHERE o.id = v_org AND o.id <> '00000000-0000-0000-0000-000000000000' FOR UPDATE;
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'tenant_not_found' USING ERRCODE = 'P0002';
  END IF;
  SELECT * INTO v_before FROM public.organization_lifecycle WHERE organization_id = v_org FOR UPDATE;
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
      IF public.tenant_erasure_available_v1() IS NOT TRUE THEN RAISE EXCEPTION 'tenant_erasure_unavailable' USING ERRCODE = '55000'; END IF;
      IF public.tenant_storage_clear_v1(v_org) IS NOT TRUE THEN RAISE EXCEPTION 'tenant_erasure_legal_hold' USING ERRCODE = '55000'; END IF;
      SELECT * INTO v_request FROM public.tenant_storage_requests_v1 WHERE organization_id = v_org;
      IF v_request.requested_by IS NULL THEN
        INSERT INTO public.tenant_storage_requests_v1(organization_id, closed_at, requested_by, request_reason, next_run_at)
          VALUES (v_org, v_before.changed_at, v_actor, v_reason, clock_timestamp())
          ON CONFLICT (organization_id) DO UPDATE SET requested_by = v_actor, request_reason = v_reason,
            requested_at = EXCLUDED.requested_at, next_run_at = EXCLUDED.next_run_at;
        -- All prior scans were invalidated on upgrade. Retire their leases before rescanning.
        UPDATE public.tenant_storage_deletion_ledger_v1 SET status = 'pending', attempts = 0, lease_token = NULL,
          lease_until = NULL, delete_authorized_at = NULL, next_attempt_at = clock_timestamp()
          WHERE organization_id = v_org AND status = 'processing';
        PERFORM public.tenant_storage_enqueue_v1(v_org,500);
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

-- Preserve the installed health projection, ordering and page bounds.
DO $$
BEGIN
  IF to_regprocedure('public.platform_tenant_batch_v1(uuid[],uuid)') IS NOT NULL THEN
    ALTER FUNCTION public.platform_tenant_batch_v1(uuid[],uuid) RENAME TO platform_tenant_batch_core_v1;
    CREATE FUNCTION public.platform_tenant_batch_v1(p_ids uuid[], p_own_organization_id uuid)
    RETURNS SETOF jsonb LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $page$
      SELECT t.item || jsonb_build_object('erase_pending', t.item->>'lifecycle_status' = 'closed' AND q.requested_by IS NOT NULL)
      FROM public.platform_tenant_batch_core_v1(p_ids,p_own_organization_id) WITH ORDINALITY t(item,pos)
      LEFT JOIN public.tenant_storage_requests_v1 q ON q.organization_id = (t.item->>'id')::uuid ORDER BY t.pos;
    $page$;
    REVOKE ALL ON FUNCTION public.platform_tenant_batch_v1(uuid[],uuid), public.platform_tenant_batch_core_v1(uuid[],uuid)
      FROM PUBLIC,anon,authenticated,service_role,ui_rpc_executor,edge_api_caller_role;
    GRANT EXECUTE ON FUNCTION public.platform_tenant_batch_v1(uuid[],uuid) TO postgres;
  ELSE
    ALTER FUNCTION public.platform_tenant_rows_v1(uuid,uuid) RENAME TO platform_tenant_rows_core_v1;
    CREATE FUNCTION public.platform_tenant_rows_v1(p_organization_id uuid, p_own_organization_id uuid)
    RETURNS SETOF jsonb LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $rows$
      SELECT t.item || jsonb_build_object('erase_pending', t.item->>'lifecycle_status' = 'closed' AND q.requested_by IS NOT NULL)
      FROM public.platform_tenant_rows_core_v1(p_organization_id,p_own_organization_id) WITH ORDINALITY t(item,pos)
      LEFT JOIN public.tenant_storage_requests_v1 q ON q.organization_id = (t.item->>'id')::uuid ORDER BY t.pos;
    $rows$;
    REVOKE ALL ON FUNCTION public.platform_tenant_rows_v1(uuid,uuid), public.platform_tenant_rows_core_v1(uuid,uuid)
      FROM PUBLIC,anon,authenticated,service_role,ui_rpc_executor,edge_api_caller_role;
    GRANT EXECUTE ON FUNCTION public.platform_tenant_rows_v1(uuid,uuid) TO postgres;
  END IF;
END $$;

ALTER FUNCTION public.ui_platform_tenant_detail_core_v1(uuid) RENAME TO ui_platform_tenant_detail_base_v1;
CREATE FUNCTION public.ui_platform_tenant_detail_core_v1(p_organization_id uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE result jsonb := public.ui_platform_tenant_detail_base_v1(p_organization_id);
BEGIN
  IF result #>> '{tenant,lifecycle_status}' = 'closed' AND
     (result #>> '{tenant,erase_pending}' IS DISTINCT FROM 'false' OR NOT public.tenant_erasure_available_v1()) THEN
    RETURN result || '{"allowed_actions":[]}'::jsonb;
  END IF;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.ui_platform_tenant_detail_base_v1(uuid), public.ui_platform_tenant_detail_core_v1(uuid),
  public.tenant_lifecycle_change_core_v1(jsonb) FROM PUBLIC,anon,authenticated,service_role,ui_rpc_executor,edge_api_caller_role;
GRANT EXECUTE ON FUNCTION public.ui_platform_tenant_detail_core_v1(uuid), public.tenant_lifecycle_change_core_v1(jsonb) TO postgres;
DO $$
BEGIN
  IF to_regprocedure('public.tenant_lifecycle_change_v1(jsonb)') IS NULL THEN
    ALTER FUNCTION public.tenant_lifecycle_change_core_v1(jsonb) RENAME TO tenant_lifecycle_change_v1;
    ALTER FUNCTION public.ui_platform_tenant_detail_core_v1(uuid) RENAME TO ui_platform_tenant_detail_v1;
    ALTER FUNCTION api.ui_platform_tenant_detail_v1(uuid) VOLATILE;
    GRANT EXECUTE ON FUNCTION public.ui_platform_tenant_detail_v1(uuid), public.tenant_lifecycle_change_v1(jsonb) TO authenticated;
  END IF;
END $$;

CREATE FUNCTION public.tenant_erasure_ready_v1(p_org uuid)
RETURNS boolean LANGUAGE sql VOLATILE SET search_path TO pg_catalog, pg_temp AS $$
  -- Storage locks the closure and checks fresh mixed-export proof on each call.
  SELECT public.tenant_storage_ready_v1(p_org) IS TRUE;
$$;

-- Process one request per transaction and rotate blocked tenants behind peers.
CREATE FUNCTION public.tenant_erasure_tick_v1()
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
SET lock_timeout TO '2s' AS $$
DECLARE
  r public.tenant_storage_requests_v1;
  v_scheduled timestamptz;
BEGIN
  IF public.tenant_erasure_available_v1() IS NOT TRUE THEN RETURN; END IF;
  SELECT q.* INTO r FROM public.tenant_storage_requests_v1 q
    JOIN public.organizations o ON o.id = q.organization_id
    WHERE q.next_run_at <= clock_timestamp() AND q.requested_by IS NOT NULL
    ORDER BY q.next_run_at,q.organization_id LIMIT 1 FOR UPDATE OF o,q SKIP LOCKED;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE public.tenant_storage_requests_v1 SET next_run_at = clock_timestamp()
    WHERE organization_id = r.organization_id;
  BEGIN
    SELECT closure_scheduled_for INTO v_scheduled FROM public.organization_lifecycle
      WHERE organization_id = r.organization_id AND status = 'closed' AND changed_at = r.closed_at FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'storage_closure_changed' USING ERRCODE = '22023'; END IF;
    IF public.tenant_storage_clear_v1(r.organization_id) IS NOT TRUE THEN RETURN; END IF;
    UPDATE public.tenant_storage_requests_v1 SET failure_count = 0, last_failure = NULL WHERE organization_id = r.organization_id;
    PERFORM public.tenant_storage_enqueue_v1(r.organization_id,500);
    IF public.tenant_erasure_ready_v1(r.organization_id) IS NOT TRUE THEN RETURN; END IF;
    IF public.tenant_erase_batch_v1(r.organization_id,500) IS NOT TRUE THEN RETURN; END IF;
    IF public.tenant_erasure_ready_v1(r.organization_id) IS NOT TRUE THEN RETURN; END IF;
    IF public.tenant_erase_logs_v1(r.organization_id) IS NOT TRUE THEN RETURN; END IF;
    IF public.tenant_erasure_ready_v1(r.organization_id) IS NOT TRUE THEN RETURN; END IF;
    UPDATE public.organization_lifecycle SET status = 'erased', changed_at = statement_timestamp(),
      reason = r.request_reason, changed_by = r.requested_by, erase_files = NULL
      WHERE organization_id = r.organization_id AND status = 'closed' AND changed_at = r.closed_at;
    IF NOT FOUND THEN RAISE EXCEPTION 'storage_closure_changed' USING ERRCODE = '22023'; END IF;
    UPDATE public.tenant_storage_requests_v1 SET next_run_at = NULL, scan_complete = false WHERE organization_id = r.organization_id;
    PERFORM public.log_decision(r.organization_id,'tenant_lifecycle','organization',r.organization_id,'erase','erased',
      'tenant_erasure_tick_v1',public.current_correlation_id(),
      jsonb_build_object('actor_user_id',r.requested_by,'from','closed','closure_scheduled_for',v_scheduled),
      r.request_reason);
  EXCEPTION WHEN OTHERS THEN
    UPDATE public.tenant_storage_requests_v1 SET last_failure = SQLSTATE, failure_count = r.failure_count + 1, scan_complete = false,
      next_run_at = CASE WHEN r.failure_count < 2 THEN clock_timestamp() + interval '5 minutes' END
      WHERE organization_id = r.organization_id;
    RAISE WARNING 'tenant_erasure_tick_failed organization_id=% sqlstate=%', r.organization_id, SQLSTATE;
  END;
END;
$$;
REVOKE ALL ON FUNCTION public.tenant_erasure_enabled_v1(), public.tenant_erasure_available_v1(),
  public.tenant_erasure_ready_v1(uuid), public.tenant_erasure_tick_v1() FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;

GRANT EXECUTE ON FUNCTION public.tenant_erasure_enabled_v1(), public.tenant_erasure_available_v1(),
  public.tenant_erasure_ready_v1(uuid), public.tenant_erasure_tick_v1() TO postgres;
REVOKE ALL ON FUNCTION api.tenant_storage_claim_deletions_v1(integer),
  api.tenant_storage_authorize_deletion_v1(uuid,uuid)
  FROM PUBLIC,anon,authenticated,service_role,ui_rpc_executor,edge_api_caller_role;
GRANT EXECUTE ON FUNCTION api.tenant_storage_claim_deletions_v1(integer),
  api.tenant_storage_authorize_deletion_v1(uuid,uuid) TO service_role;
-- Explicit operator activation only, after all dependencies are installed.
SELECT cron.alter_job(cron.schedule('tenant_erasure_tick','* * * * *',
  'SELECT public.tenant_erasure_tick_v1()'), active := false);
COMMIT;
