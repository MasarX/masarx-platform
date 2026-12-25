-- Ask for a webhook token change, and have a second person agree to it.
--
-- The policy has carried token_rotation.request, .approve and .read for ops_admin, but nothing used the first two.
-- This adds the request, the answer and the record that the token was changed. It follows capability grant
-- requests, the approval that already works this way, and adds that a person cannot answer their own request.
-- It does not go through manual_review_tasks: anyone with manual_review.resolve could then approve a token change
-- without token_rotation.approve.
--
-- Approving changes no token. A person with webhooks.write changes it with ui_rotate_webhook_source_token_v1, which
-- shows the new token once, and the request can be marked done only when the token really changed after the approval.
-- No token, hash or part of one is stored or returned here. Changing a token without a request still works as before.
--
-- Who may: organization and platform accounts with the named capability, within their own organization. Client and
-- sender accounts are refused. No role gains a capability.
--
-- Effective grants: the table is closed to PUBLIC, anon, authenticated and service_role. EXECUTE on the four
-- functions, in public and api, goes to authenticated and service_role. A service caller has no user and is refused.
BEGIN;
SET LOCAL lock_timeout = '10s';

INSERT INTO public.lookup_definitions (category, description, owner_role, approval_policy, is_mutable)
VALUES ('token_rotation_request_status', 'Where a request to change a token stands.', 'engineering', 'tier_1', FALSE)
ON CONFLICT (category) DO NOTHING;
INSERT INTO public.lookup_values (lookup_definition_id, value, label, description, sort_order, status)
SELECT ld.id, v.value, v.label, v.description, v.sort_order, 'active'
FROM public.lookup_definitions ld
JOIN (VALUES
  ('token_rotation_request_status', 'pending', 'Waiting', NULL, 10),
  ('token_rotation_request_status', 'approved', 'Approved', NULL, 20),
  ('token_rotation_request_status', 'refused', 'Refused', NULL, 30),
  ('token_rotation_request_status', 'completed', 'Done', NULL, 40),
  ('decision_category', 'webhooks.token_rotation_request', 'Token change request',
   'A webhook token change was asked for, answered or marked done.', NULL)
) AS v(category, value, label, description, sort_order) ON v.category = ld.category
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

CREATE TABLE public.token_rotation_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  webhook_source_id uuid NOT NULL REFERENCES public.webhook_sources(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending',
  reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 500),
  requested_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  reviewed_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  review_note text CHECK (char_length(review_note) <= 500),
  completed_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT token_rotation_requests_two_people_ck CHECK (requested_by IS DISTINCT FROM reviewed_by OR reviewed_by IS NULL)
);
-- One open request a source.
CREATE UNIQUE INDEX token_rotation_requests_open_idx
  ON public.token_rotation_requests (webhook_source_id) WHERE completed_at IS NULL AND status <> 'refused';
CREATE INDEX token_rotation_requests_org_idx ON public.token_rotation_requests (organization_id, created_at DESC);
CREATE INDEX idx_token_rotation_requests__webhook_source_id__fk ON public.token_rotation_requests (webhook_source_id);
CREATE INDEX idx_token_rotation_requests__requested_by__fk ON public.token_rotation_requests (requested_by);
CREATE INDEX idx_token_rotation_requests__reviewed_by__fk ON public.token_rotation_requests (reviewed_by);
CREATE INDEX idx_token_rotation_requests__completed_by__fk ON public.token_rotation_requests (completed_by);

INSERT INTO public.lookup_column_contracts (table_schema, table_name, column_name, lookup_category)
VALUES ('public', 'token_rotation_requests', 'status', 'token_rotation_request_status')
ON CONFLICT ON CONSTRAINT lookup_column_contracts_unique DO NOTHING;
CREATE TRIGGER trg_lookup_contract_b287c577d14b BEFORE INSERT OR UPDATE OF status ON public.token_rotation_requests
  FOR EACH ROW EXECUTE FUNCTION public.enforce_lookup_column_contracts();
CREATE TRIGGER trg_token_rotation_requests_set_updated_at BEFORE UPDATE ON public.token_rotation_requests
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE TRIGGER audit_row_change BEFORE INSERT OR DELETE OR UPDATE ON public.token_rotation_requests
  FOR EACH ROW EXECUTE FUNCTION public.audit_capture_row_change();
CREATE TRIGGER audit_truncate_change AFTER TRUNCATE ON public.token_rotation_requests
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_capture_row_change();
INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES ('public', 'token_rotation_requests', TRUE, TRUE, TRUE,
  'Requests to change a webhook token and who answered them. Never holds a token.');

ALTER TABLE public.token_rotation_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.token_rotation_requests FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.token_rotation_requests TO postgres;
-- The browser has no grant on the table. The policy states the read rule of the functions below.
CREATE POLICY token_rotation_requests_read ON public.token_rotation_requests FOR SELECT TO authenticated, ui_rpc_executor
  USING (organization_id = (SELECT public.current_user_org_id())
    AND (SELECT public.current_user_scope_type()) = 'tenant'
    AND (SELECT public.user_has_capability_v1('token_rotation.read')));
-- Server jobs keep the usual row access. They have no grant on the table either.
CREATE POLICY token_rotation_requests_service ON public.token_rotation_requests FOR ALL TO service_role
  USING (true) WITH CHECK (true);

-- Checks the caller's own reach and the capability for one organization. The organization always comes from a stored row.
CREATE FUNCTION public.token_rotation_assert_v1(p_capability text, p_organization_id uuid)
RETURNS void LANGUAGE plpgsql STABLE SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  IF auth.uid() IS NULL OR public.current_user_org_id() IS NULL THEN
    RAISE EXCEPTION 'token_rotation_sign_in_required' USING ERRCODE = '42501';
  END IF;
  IF NOT public.is_platform_user()
     AND (public.current_user_scope_type() IS DISTINCT FROM 'tenant'
       OR p_organization_id IS DISTINCT FROM public.current_user_org_id()) THEN
    -- The same answer as for a row that does not exist.
    RAISE EXCEPTION 'token_rotation_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT public.user_has_capability_v1(p_capability, 'tenant', p_organization_id) THEN
    RAISE EXCEPTION 'Capability denied: %', p_capability USING ERRCODE = '42501';
  END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.token_rotation_assert_v1(text, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.token_rotation_assert_v1(text, uuid) TO postgres;

CREATE FUNCTION public.token_rotation_request_json_v1(p_row public.token_rotation_requests)
RETURNS jsonb LANGUAGE sql STABLE SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT jsonb_build_object(
    'id', p_row.id,
    'organization_id', p_row.organization_id,
    'source_id', p_row.webhook_source_id,
    'source_name', (SELECT s.name FROM public.webhook_sources s WHERE s.id = p_row.webhook_source_id),
    'status', p_row.status,
    'reason', p_row.reason,
    'requested_at', p_row.created_at,
    'requested_by_name', (SELECT u.full_name FROM public.users u WHERE u.id = p_row.requested_by),
    'is_own', p_row.requested_by IS NOT DISTINCT FROM auth.uid(),
    'reviewed_at', p_row.reviewed_at,
    'reviewed_by_name', (SELECT u.full_name FROM public.users u WHERE u.id = p_row.reviewed_by),
    'review_note', p_row.review_note,
    'completed_at', p_row.completed_at,
    'completed_by_name', (SELECT u.full_name FROM public.users u WHERE u.id = p_row.completed_by),
    -- True once the token changed after the approval, so only the last step is left.
    'token_changed', p_row.status = 'approved' AND EXISTS (
      SELECT 1 FROM public.webhook_source_token_history h
       WHERE h.source_id = p_row.webhook_source_id AND h.retired_reason = 'rotated' AND h.retired_at >= p_row.reviewed_at)
  );
$function$;
REVOKE ALL ON FUNCTION public.token_rotation_request_json_v1(public.token_rotation_requests)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.token_rotation_request_json_v1(public.token_rotation_requests) TO postgres;

-- p_args: source_id, organization_id (platform accounts only), limit, offset. Newest first, open requests before the rest.
CREATE FUNCTION public.ui_token_rotation_requests_v1(p_args jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_args jsonb := COALESCE(p_args, '{}'::jsonb);
  v_org uuid := public.current_user_org_id();
  v_platform boolean := COALESCE(public.is_platform_user(), FALSE);
  v_source uuid := NULLIF(v_args->>'source_id', '')::uuid;
  v_limit integer := LEAST(GREATEST(COALESCE((v_args->>'limit')::integer, 100), 1), 200);
  v_offset integer := GREATEST(COALESCE((v_args->>'offset')::integer, 0), 0);
  v_rows jsonb;
  v_total bigint;
BEGIN
  PERFORM public.token_rotation_assert_v1('token_rotation.read', v_org);
  IF v_platform THEN
    v_org := NULLIF(v_args->>'organization_id', '')::uuid;
  END IF;
  SELECT count(*) INTO v_total FROM public.token_rotation_requests r
   WHERE (r.organization_id = v_org OR (v_platform AND v_org IS NULL))
     AND (v_source IS NULL OR r.webhook_source_id = v_source);
  SELECT COALESCE(jsonb_agg(public.token_rotation_request_json_v1(p.r) ORDER BY p.position), '[]') INTO v_rows
    FROM (
      SELECT r, row_number() OVER (ORDER BY (r.completed_at IS NULL AND r.status <> 'refused') DESC, r.created_at DESC, r.id) AS position
        FROM public.token_rotation_requests r
       WHERE (r.organization_id = v_org OR (v_platform AND v_org IS NULL))
         AND (v_source IS NULL OR r.webhook_source_id = v_source)
       ORDER BY 2 LIMIT v_limit OFFSET v_offset
    ) p;
  RETURN jsonb_build_object('items', v_rows, 'total', v_total);
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_token_rotation_requests_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_token_rotation_requests_v1(jsonb) TO authenticated, service_role;

-- p_args: source_id, reason. A source with an open request returns that one.
CREATE FUNCTION public.ui_request_token_rotation_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_reason text := NULLIF(btrim(p_args->>'reason'), '');
  v_source public.webhook_sources%ROWTYPE;
  v_row public.token_rotation_requests%ROWTYPE;
BEGIN
  -- The lock makes two requests for one source take turns.
  SELECT * INTO v_source FROM public.webhook_sources s
   WHERE s.id = NULLIF(p_args->>'source_id', '')::uuid FOR NO KEY UPDATE;
  PERFORM public.token_rotation_assert_v1('token_rotation.request', v_source.organization_id);
  IF v_source.id IS NULL THEN
    RAISE EXCEPTION 'token_rotation_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_reason IS NULL OR char_length(v_reason) > 500 THEN
    RAISE EXCEPTION 'token_rotation_reason_required' USING ERRCODE = '22023';
  END IF;
  IF public.webhook_source_metadata_is_archived_v1(v_source.managed_metadata) THEN
    RAISE EXCEPTION 'token_rotation_source_archived' USING ERRCODE = '23514';
  END IF;

  SELECT * INTO v_row FROM public.token_rotation_requests r
   WHERE r.webhook_source_id = v_source.id AND r.completed_at IS NULL AND r.status <> 'refused';
  IF FOUND THEN
    RETURN jsonb_build_object('ok', TRUE, 'already_open', TRUE, 'request', public.token_rotation_request_json_v1(v_row));
  END IF;

  INSERT INTO public.token_rotation_requests (organization_id, webhook_source_id, reason, requested_by)
  VALUES (v_source.organization_id, v_source.id, v_reason, auth.uid())
  RETURNING * INTO v_row;
  PERFORM public.log_decision(
    p_organization_id := v_row.organization_id,
    p_decision_category := 'webhooks.token_rotation_request',
    p_resource_type := 'token_rotation_request',
    p_resource_id := v_row.id,
    p_decision_point := 'request',
    p_decision_outcome := 'pending',
    p_performed_by_system := 'ui_request_token_rotation_v1',
    p_decision_inputs := jsonb_build_object('webhook_source_id', v_source.id, 'actor_user_id', auth.uid()),
    p_decision_reason := v_reason
  );
  RETURN jsonb_build_object('ok', TRUE, 'already_open', FALSE, 'request', public.token_rotation_request_json_v1(v_row));
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_request_token_rotation_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_request_token_rotation_v1(jsonb) TO authenticated, service_role;

-- p_args: request_id, decision (approve or refuse), note (needed to refuse).
CREATE FUNCTION public.ui_review_token_rotation_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_status text := CASE p_args->>'decision' WHEN 'approve' THEN 'approved' WHEN 'refuse' THEN 'refused' END;
  v_note text := NULLIF(btrim(p_args->>'note'), '');
  v_row public.token_rotation_requests%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.token_rotation_requests r
   WHERE r.id = NULLIF(p_args->>'request_id', '')::uuid FOR UPDATE;
  PERFORM public.token_rotation_assert_v1('token_rotation.approve', v_row.organization_id);
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'token_rotation_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_status IS NULL THEN
    RAISE EXCEPTION 'token_rotation_decision_invalid' USING ERRCODE = '22023';
  END IF;
  -- A request whose author left has nobody to compare with, so it cannot be approved.
  IF v_row.requested_by = auth.uid() OR (v_row.requested_by IS NULL AND v_status = 'approved') THEN
    RAISE EXCEPTION 'token_rotation_own_request' USING ERRCODE = '42501';
  END IF;
  IF (v_status = 'refused' AND v_note IS NULL) OR char_length(v_note) > 500 THEN
    RAISE EXCEPTION 'token_rotation_reason_required' USING ERRCODE = '22023';
  END IF;
  IF v_row.status = v_status AND v_row.reviewed_by = auth.uid() THEN
    RETURN jsonb_build_object('ok', TRUE, 'request', public.token_rotation_request_json_v1(v_row));
  END IF;
  IF v_row.status <> 'pending' THEN
    RAISE EXCEPTION 'token_rotation_already_answered' USING ERRCODE = '55000';
  END IF;

  UPDATE public.token_rotation_requests r
     SET status = v_status, reviewed_by = auth.uid(), reviewed_at = clock_timestamp(), review_note = v_note
   WHERE r.id = v_row.id RETURNING * INTO v_row;
  PERFORM public.log_decision(
    p_organization_id := v_row.organization_id,
    p_decision_category := 'webhooks.token_rotation_request',
    p_resource_type := 'token_rotation_request',
    p_resource_id := v_row.id,
    p_decision_point := 'review',
    p_decision_outcome := v_status,
    p_performed_by_system := 'ui_review_token_rotation_v1',
    p_decision_inputs := jsonb_build_object('webhook_source_id', v_row.webhook_source_id, 'actor_user_id', auth.uid()),
    p_decision_reason := v_note
  );
  RETURN jsonb_build_object('ok', TRUE, 'request', public.token_rotation_request_json_v1(v_row));
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_review_token_rotation_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_review_token_rotation_v1(jsonb) TO authenticated, service_role;

-- p_args: request_id. Works only after the token changed.
CREATE FUNCTION public.ui_complete_token_rotation_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_row public.token_rotation_requests%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.token_rotation_requests r
   WHERE r.id = NULLIF(p_args->>'request_id', '')::uuid FOR UPDATE;
  PERFORM public.token_rotation_assert_v1('webhooks.write', v_row.organization_id);
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'token_rotation_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_row.status = 'completed' THEN
    RETURN jsonb_build_object('ok', TRUE, 'request', public.token_rotation_request_json_v1(v_row));
  END IF;
  IF v_row.status <> 'approved' THEN
    RAISE EXCEPTION 'token_rotation_not_approved' USING ERRCODE = '55000';
  END IF;
  IF NOT (public.token_rotation_request_json_v1(v_row)->>'token_changed')::boolean THEN
    RAISE EXCEPTION 'token_rotation_token_unchanged' USING ERRCODE = '55000';
  END IF;

  UPDATE public.token_rotation_requests r
     SET status = 'completed', completed_by = auth.uid(), completed_at = clock_timestamp()
   WHERE r.id = v_row.id RETURNING * INTO v_row;
  PERFORM public.log_decision(
    p_organization_id := v_row.organization_id,
    p_decision_category := 'webhooks.token_rotation_request',
    p_resource_type := 'token_rotation_request',
    p_resource_id := v_row.id,
    p_decision_point := 'complete',
    p_decision_outcome := 'completed',
    p_performed_by_system := 'ui_complete_token_rotation_v1',
    p_decision_inputs := jsonb_build_object('webhook_source_id', v_row.webhook_source_id, 'actor_user_id', auth.uid())
  );
  RETURN jsonb_build_object('ok', TRUE, 'request', public.token_rotation_request_json_v1(v_row));
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_complete_token_rotation_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_complete_token_rotation_v1(jsonb) TO authenticated, service_role;

CREATE FUNCTION api.ui_token_rotation_requests_v1(p_args jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb LANGUAGE sql STABLE SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.ui_token_rotation_requests_v1($1); $function$;
CREATE FUNCTION api.ui_request_token_rotation_v1(p_args jsonb)
RETURNS jsonb LANGUAGE sql SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.ui_request_token_rotation_v1($1); $function$;
CREATE FUNCTION api.ui_review_token_rotation_v1(p_args jsonb)
RETURNS jsonb LANGUAGE sql SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.ui_review_token_rotation_v1($1); $function$;
CREATE FUNCTION api.ui_complete_token_rotation_v1(p_args jsonb)
RETURNS jsonb LANGUAGE sql SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.ui_complete_token_rotation_v1($1); $function$;
REVOKE ALL ON FUNCTION api.ui_token_rotation_requests_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.ui_request_token_rotation_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.ui_review_token_rotation_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.ui_complete_token_rotation_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_token_rotation_requests_v1(jsonb) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_request_token_rotation_v1(jsonb) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_review_token_rotation_v1(jsonb) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_complete_token_rotation_v1(jsonb) TO authenticated, service_role;

COMMIT;
