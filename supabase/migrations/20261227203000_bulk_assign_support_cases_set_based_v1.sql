-- Assign many support cases to one person with a fixed number of statements instead of the whole single-case RPC per case.
--
--   * The caller and the assignee are checked once. Cases the caller may assign are locked in id order and written
--     by one statement: case, case event, domain event and decision.
--   * The winning support_case_policy is resolved once per organization, client and sender, and recorded once per
--     winner. Every decision still points at the record of the policy that applied to it.
--   * Every other id goes to assign_support_case_v1, so its checks and messages stay the only ones. If the shared
--     write fails, all of it is undone and each case is tried alone: one bad case never stops the others.
--   * A call takes at most 500 ids. A repeated id is changed once and then reported as already_processed.
--   * A failed item no longer repeats the version of the case before it.
--
-- The signature, result keys and grants are unchanged, so the prior release keeps working.
BEGIN;
SET LOCAL lock_timeout = '30s';

CREATE OR REPLACE FUNCTION public.bulk_assign_support_cases_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  c_max_cases CONSTANT INT := 500;
  v_args JSONB := COALESCE(p_args, '{}'::jsonb);
  v_user_id UUID := auth.uid();
  v_org_id UUID := public.current_user_org_id();
  v_is_platform BOOLEAN := COALESCE(public.is_platform_user(), FALSE);
  v_assignee UUID;
  v_assignee_org UUID;
  v_unassign BOOLEAN := FALSE;
  v_event_type TEXT;
  v_ids JSONB;
  v_case_ids UUID[];
  v_done JSONB := '[]'::jsonb;
  v_row RECORD;
  v_case_id UUID;
  v_correlation_id UUID;
  v_result JSONB;
  v_items JSONB := '[]'::jsonb;
  v_count INT := 0;
  v_success INT := 0;
  v_failure INT := 0;
  v_already INT := 0;
  v_item_status TEXT;
  v_item_error JSONB;
BEGIN
  -- 1) Who may call.
  PERFORM public.assert_capability_v1('support.write');
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'bulk_assign_support_cases_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;
  IF public.support_case_write_scope_v1(v_org_id, NULL, NULL) IS DISTINCT FROM 'operator' THEN
    RAISE EXCEPTION 'bulk_assign_support_cases_v1: support_case_scope_denied' USING ERRCODE = '42501';
  END IF;

  -- 2) Arguments.
  v_ids := COALESCE(v_args->'support_case_ids', '[]'::jsonb);
  IF jsonb_typeof(v_ids) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'bulk_assign_support_cases_v1 requires support_case_ids array'
      USING ERRCODE = '23502';
  END IF;
  IF jsonb_array_length(v_ids) = 0 THEN
    RAISE EXCEPTION 'bulk_assign_support_cases_v1: support_case_ids must be non-empty'
      USING ERRCODE = '23514';
  END IF;
  IF jsonb_array_length(v_ids) > c_max_cases THEN
    RAISE EXCEPTION 'bulk_assign_support_cases_v1 accepts at most % support_case_ids', c_max_cases
      USING ERRCODE = '23514';
  END IF;

  IF NOT (v_args ? 'assigned_to') THEN
    RAISE EXCEPTION 'bulk_assign_support_cases_v1 requires assigned_to (null to unassign)'
      USING ERRCODE = '23502';
  END IF;
  IF v_args->>'assigned_to' IS NULL OR btrim(v_args->>'assigned_to') = '' THEN
    v_unassign := TRUE;
  ELSE
    BEGIN v_assignee := (v_args->>'assigned_to')::UUID;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'bulk_assign_support_cases_v1: invalid assigned_to uuid' USING ERRCODE = '22P02';
    END;
    SELECT u.organization_id INTO v_assignee_org FROM public.users u WHERE u.id = v_assignee;
  END IF;
  v_event_type := CASE WHEN v_unassign THEN 'support_case.unassigned' ELSE 'support_case.assigned' END;

  BEGIN v_correlation_id := NULLIF(v_args->>'correlation_id', '')::UUID;
  EXCEPTION WHEN others THEN v_correlation_id := NULL; END;
  IF v_correlation_id IS NULL THEN v_correlation_id := gen_random_uuid(); END IF;

  SELECT array_agg(DISTINCT btrim(t.id_text)::uuid) INTO v_case_ids
    FROM jsonb_array_elements_text(v_ids) AS t(id_text)
   WHERE pg_input_is_valid(btrim(t.id_text), 'uuid');

  -- 3) The cases this caller may give to this assignee, in one write.
  BEGIN
    PERFORM 1
       FROM public.support_cases c
      WHERE c.id = ANY (v_case_ids)
        AND (v_is_platform OR c.organization_id = v_org_id)
        AND (v_unassign OR c.organization_id = v_assignee_org)
      ORDER BY c.id
        FOR NO KEY UPDATE;

    WITH eligible AS MATERIALIZED (
      SELECT c.id, c.organization_id, c.status, c.version, c.assigned_to AS previous_assignee,
             c.assigned_to IS DISTINCT FROM v_assignee AS changed,
             jsonb_strip_nulls(jsonb_build_object(
               'organization_id', c.organization_id,
               'tenant_id', c.organization_id,
               'client_id', c.client_id,
               'sender_id', c.sender_id
             )) AS context
        FROM public.support_cases c
       WHERE c.id = ANY (v_case_ids)
         AND (v_is_platform OR c.organization_id = v_org_id)
         AND (v_unassign OR c.organization_id = v_assignee_org)
    ), policies AS MATERIALIZED (
      SELECT k.context, k.organization_id, p.settings_id, p.settings_version_id, p.scope_type, p.scope_id,
             p.version, COALESCE(p.scope_path, '[]'::jsonb) AS scope_path
        FROM (SELECT DISTINCT e.context, e.organization_id FROM eligible e WHERE e.changed) k
        CROSS JOIN LATERAL public.resolve_settings_row_from_context('support_case_policy', k.context) p
       WHERE p.settings_id IS NOT NULL
    ), resolutions AS MATERIALIZED (
      SELECT w.*, public.log_settings_resolution(
               p_organization_id => w.organization_id,
               p_category => 'support_case_policy',
               p_winning_scope_type => w.scope_type,
               p_winning_scope_id => w.scope_id,
               p_winning_settings_id => w.settings_id,
               p_winning_settings_version_id => w.settings_version_id,
               p_winning_version => w.version,
               p_scope_path => w.scope_path,
               p_inputs => jsonb_build_object('action', CASE WHEN v_unassign THEN 'unassign' ELSE 'assign' END)
             ) AS settings_resolution_id
        FROM (SELECT DISTINCT p.organization_id, p.settings_id, p.settings_version_id, p.scope_type, p.scope_id,
                     p.version, p.scope_path
                FROM policies p) w
    ), changes AS MATERIALIZED (
      SELECT e.id, e.organization_id, e.status, e.version + 1 AS new_version, r.settings_resolution_id,
             jsonb_strip_nulls(jsonb_build_object(
               'previous_assignee', e.previous_assignee,
               'assigned_to', v_assignee
             )) AS payload
        FROM eligible e
        LEFT JOIN policies p ON p.context = e.context
        LEFT JOIN resolutions r
          ON r.organization_id = p.organization_id
         AND r.settings_id = p.settings_id
         AND r.settings_version_id IS NOT DISTINCT FROM p.settings_version_id
         AND r.scope_type IS NOT DISTINCT FROM p.scope_type
         AND r.scope_id IS NOT DISTINCT FROM p.scope_id
         AND r.version IS NOT DISTINCT FROM p.version
         AND r.scope_path = p.scope_path
       WHERE e.changed
    ), updated AS (
      UPDATE public.support_cases c
         SET assigned_to = v_assignee,
             assigned_at = CASE WHEN v_unassign THEN NULL ELSE now() END,
             version = ch.new_version,
             updated_at = now()
        FROM changes ch
       WHERE c.id = ch.id
      RETURNING c.id, c.version
    ), case_events AS (
      INSERT INTO public.support_case_events (
        support_case_id, organization_id, event_type, from_status, to_status,
        actor_user_id, payload, case_version, settings_resolution_id
      )
      SELECT ch.id, ch.organization_id, v_event_type, ch.status, ch.status,
             v_user_id, ch.payload, ch.new_version, ch.settings_resolution_id
        FROM changes ch
    ), queued_events AS (
      INSERT INTO public.domain_events (
        organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
      )
      SELECT ch.organization_id, v_event_type, 'support_case', ch.id,
             ch.payload || jsonb_build_object('support_case_id', ch.id), v_correlation_id, 'pending'
        FROM changes ch
    ), decisions AS (
      INSERT INTO public.decision_log (
        id, organization_id, decision_category, resource_type, resource_id, decision_point, decision_outcome,
        decision_inputs, performed_by_system, correlation_id, settings_resolution_id, timestamp
      )
      SELECT gen_random_uuid(), ch.organization_id, 'support_case.assign', 'support_case', ch.id, 'assign',
             CASE WHEN v_unassign THEN 'unassigned' ELSE 'assigned' END,
             ch.payload, 'assign_support_case_v1', v_correlation_id, ch.settings_resolution_id, statement_timestamp()
        FROM changes ch
    )
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'id', e.id, 'version', COALESCE(u.version, e.version), 'changed', e.changed)), '[]'::jsonb)
      INTO v_done
      FROM eligible e
      LEFT JOIN updated u ON u.id = e.id;
  EXCEPTION WHEN others THEN
    RAISE WARNING 'bulk_assign_support_cases_v1: shared write undone, assigning one by one: %', SQLSTATE;
    v_done := '[]'::jsonb;
  END;

  -- 4) One result per given id, in the given order.
  FOR v_row IN
    SELECT t.id_text, d.version, d.id IS NOT NULL AS done,
           d.changed AND row_number() OVER (PARTITION BY d.id ORDER BY t.position) = 1 AS changed
      FROM jsonb_array_elements_text(v_ids) WITH ORDINALITY AS t(id_text, position)
      LEFT JOIN jsonb_to_recordset(v_done) AS d(id UUID, version INT, changed BOOLEAN)
        ON d.id = CASE WHEN pg_input_is_valid(btrim(t.id_text), 'uuid') THEN btrim(t.id_text)::uuid END
     ORDER BY t.position
  LOOP
    v_count := v_count + 1;
    v_item_status := NULL;
    v_item_error := NULL;
    v_result := NULL;
    BEGIN
      v_case_id := NULLIF(btrim(v_row.id_text), '')::UUID;
    EXCEPTION WHEN others THEN
      v_failure := v_failure + 1;
      v_items := v_items || jsonb_build_array(jsonb_build_object(
        'ok', FALSE,
        'support_case_id', NULL,
        'status', 'invalid_id',
        'error', jsonb_build_object('code', 'invalid_support_case_id', 'value', v_row.id_text)
      ));
      CONTINUE;
    END;

    BEGIN
      IF v_row.done THEN
        v_result := jsonb_build_object('ok', TRUE, 'version', v_row.version, 'already_processed', NOT v_row.changed);
      ELSE
        v_result := public.assign_support_case_v1(jsonb_build_object(
          'support_case_id', v_case_id,
          'assigned_to', v_assignee,
          'correlation_id', v_correlation_id
        ));
      END IF;

      IF COALESCE((v_result->>'already_processed')::boolean, FALSE) THEN
        v_already := v_already + 1;
        v_item_status := 'already_processed';
      ELSIF COALESCE((v_result->>'ok')::boolean, FALSE) THEN
        v_success := v_success + 1;
        v_item_status := CASE WHEN v_unassign THEN 'unassigned' ELSE 'assigned' END;
      ELSE
        v_failure := v_failure + 1;
        v_item_status := 'failed';
        v_item_error := jsonb_build_object('code', 'assign_failed');
      END IF;
    EXCEPTION WHEN others THEN
      v_failure := v_failure + 1;
      v_item_status := 'failed';
      v_item_error := jsonb_build_object('code', 'assign_failed', 'message', SQLERRM, 'sqlstate', SQLSTATE);
    END;

    v_items := v_items || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
      'support_case_id', v_case_id,
      'ok', v_item_status IN ('assigned', 'unassigned', 'already_processed'),
      'status', v_item_status,
      'version', v_result->>'version',
      'error', v_item_error
    )));
  END LOOP;

  RETURN jsonb_build_object(
    'ok', v_failure = 0,
    'count', v_count,
    'success_count', v_success,
    'failure_count', v_failure,
    'already_processed_count', v_already,
    'correlation_id', v_correlation_id,
    'items', v_items
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.bulk_assign_support_cases_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bulk_assign_support_cases_v1(jsonb) TO authenticated, service_role;

COMMIT;
